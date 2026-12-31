import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

// The services under test import the `prisma` singleton. This suite points that singleton at ONE multi-connection client created in beforeAll.
const holder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("../src/lib/prisma", () => ({
  prisma: new Proxy({}, {
    get: (_t, prop) => {
      if (!holder.client) throw new Error("the service client is not initialised (suite not enabled?)");
      const target = holder.client as Record<string | symbol, unknown>;
      const v = target[prop];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }),
}));

import { projectLiveIntake } from "@ai-course-builder/shared";
import { cancelGenerationJob, createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { claimNextJob, notDueManagedPublicationFilter, recoverStaleRunningJobOutcome, runClaimedJob } from "../src/modules/generation/generation.worker";
import { persistBriefAnalysisCheckpoint } from "../src/modules/generation/briefAnalysisCheckpoint";
import { drivePublication } from "../src/modules/generation/briefAnalysisPublication";
import { defaultManagedRunDeps, runCheckpointManagedBriefAnalysis, type ManagedRunDeps } from "../src/modules/generation/briefAnalysisExecution";
import { newEpisodeLockedBy, isEpisodeOwner, resetEnteredEpisodesForTests } from "../src/modules/generation/briefAnalysisOwnership";
import { isBriefAnalysisCheckpointExecutionReady, resetBriefAnalysisCheckpointExecutionGateForTests, setBriefAnalysisCheckpointExecutionReadyForTests } from "../src/modules/generation/briefAnalysisGate";
import { mockAiProvider } from "../src/providers/ai/mockProvider";
import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";

/**
 * UX-3C.5A.4A.P2.2 REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/
 * with the full migration history applied. Fixtures are COMMITTED and removed by exact scope in afterAll. Every fixture row is VALID under the real constraints
 * (no impossible NULL, no invalid checkpoint lifecycle shape); jobs and reservations are created through the real services.
 *
 * Time is never waited for: tests that need a retry delay to elapse replace the delay with a deterministic database write that makes the checkpoint due.
 * The claim tests use claimNextJob, which takes the oldest QUEUED job of the (dedicated) database: they loop until THEIR job is claimed.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4A.P2.2", setup);

const liveGates: Gate[] = [];
class Gate {
  readonly promise: Promise<void>;
  open!: () => void;
  constructor() {
    this.promise = new Promise<void>((resolve) => {
      this.open = resolve;
    });
    liveGates.push(this);
  }
}
const sleepPoll = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleepPoll(20);
  }
}
async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
const settle = <T>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (reason: unknown) => ({ ok: false as const, reason: reason as { status?: number; errorCode?: string; message?: string } }));

const T = 60_000;

describe.skipIf(!setup.enabled)("UX-3C.5A.4A.P2.2 durable publication, recovery, protected cancellation and completion consistency (real Postgres, prepared; not run by the implementer)", () => {
  let admin: PrismaClient;
  let probe: PrismaClient;
  let service: PrismaClient;
  const testClients: PrismaClient[] = [];
  const pending: Promise<unknown>[] = [];
  const scope = { users: [] as string[], workspaces: [] as string[], courses: [] as string[] };

  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    testClients.push(c);
    return c;
  };
  const waitForBlockedOn = (holderPid: number, what: string) =>
    waitUntil(
      async () => (await probe.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))`)[0]!.n > 0n,
      `a session blocked behind holder ${holderPid} (${what})`,
      INTAKE_TRANSACTION_OPTIONS.timeout - 2_000,
    );
  const start = <P>(p: Promise<P>): Promise<P> => {
    pending.push(p.catch(() => undefined));
    return p;
  };

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    const u = new URL(setup.url);
    u.searchParams.set("connection_limit", "8");
    u.searchParams.set("pool_timeout", "30");
    service = new PrismaClient({ datasources: { db: { url: u.toString() } } });
    holder.client = service;
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
    await assertConnectedToExpectedDb(service, setup.dbName);
  });

  afterEach(async () => {
    resetBriefAnalysisCheckpointExecutionGateForTests();
    resetEnteredEpisodesForTests();
    vi.restoreAllMocks();
    for (const g of liveGates.splice(0)) g.open();
    await withTimeout(Promise.all(pending.splice(0)), 30_000, "started operations to settle");
    await Promise.allSettled(testClients.splice(0).map((c) => withTimeout(c.$disconnect(), 10_000, "client disconnect")));
  }, 60_000);

  afterAll(async () => {
    const run = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        console.error("p22 cleanup:", (e as Error).message.split("\n")[0]);
      }
    };
    const courseIn = { courseId: { in: scope.courses } };
    await run(() => admin.briefAnalysisResultCheckpoint.deleteMany({ where: { job: courseIn } }));
    await run(() => admin.creditLedgerEntry.deleteMany({ where: { workspaceId: { in: scope.workspaces } } }));
    await run(() => admin.generationJob.deleteMany({ where: courseIn }));
    await run(() => admin.generationQuote.deleteMany({ where: courseIn }));
    await run(() => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: { in: scope.workspaces } } }));
    await run(() => admin.course.updateMany({ where: { id: { in: scope.courses } }, data: { approvedStrategyVersionId: null, approvedOutlineVersionId: null } }));
    await run(() => admin.approval.deleteMany({ where: { userId: { in: scope.users } } }));
    await run(() => admin.topic.deleteMany({ where: { lesson: courseIn } }));
    await run(() => admin.lesson.deleteMany({ where: courseIn }));
    await run(() => admin.module.deleteMany({ where: courseIn }));
    await run(() => admin.outlineVersion.deleteMany({ where: courseIn }));
    await run(() => admin.strategyVersion.updateMany({ where: courseIn, data: { selectedOptionId: null } }));
    await run(() => admin.strategyOption.deleteMany({ where: { strategyVersion: courseIn } }));
    await run(() => admin.strategyVersion.deleteMany({ where: courseIn }));
    await run(() => admin.claim.deleteMany({ where: { researchRun: courseIn } }));
    await run(() => admin.researchRun.deleteMany({ where: courseIn }));
    await run(() => admin.recommendationDecision.deleteMany({ where: { canonicalBriefVersion: courseIn } }));
    await run(() => admin.clarificationQuestion.deleteMany({ where: { canonicalBriefVersion: courseIn } }));
    await run(() => admin.canonicalBriefVersion.deleteMany({ where: courseIn }));
    await run(() => admin.courseBriefVersion.deleteMany({ where: courseIn }));
    await run(() => admin.course.deleteMany({ where: { id: { in: scope.courses } } }));
    await run(() => admin.workspace.deleteMany({ where: { id: { in: scope.workspaces } } }));
    await run(() => admin.user.deleteMany({ where: { id: { in: scope.users } } }));
    await Promise.allSettled([...testClients.splice(0), admin, probe, service].map((c) => c.$disconnect()));
  }, 60_000);

  // ---- fixtures ------------------------------------------------------------------------------------------------------------------------------
  interface Fx { userId: string; wsId: string; courseId: string; snapId: string; canonicalId: string | null }
  /** A COMPLETED course with an in-sync intake snapshot v1 and (optionally) an APPROVED canonical v1 analysed from it. */
  async function createFixture(o: { canonical?: boolean } = {}): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `p22-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `p22-${n}` } });
    const course = await admin.course.create({
      data: { workspaceId: ws.id, title: "P22", language: "en", estimatedLengthHours: 10, destinationPlatform: "udemy", status: "IN_PROGRESS", intakeCompletedAt: new Date() },
    });
    scope.users.push(user.id);
    scope.workspaces.push(ws.id);
    scope.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    const live = projectLiveIntake(course);
    if (!live.ok) throw new Error("fixture: live intake unreadable");
    const snap = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: live.value as unknown as Prisma.InputJsonValue } });
    const canonical = o.canonical
      ? await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: snap.id, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } })
      : null;
    return { userId: user.id, wsId: ws.id, courseId: course.id, snapId: snap.id, canonicalId: canonical?.id ?? null };
  }
  async function addSyncedSnapshot(fx: Fx, version: number) {
    const course = await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } });
    const live = projectLiveIntake(course);
    if (!live.ok) throw new Error("fixture: live intake unreadable");
    return admin.courseBriefVersion.create({ data: { courseId: fx.courseId, version, dataJson: live.value as unknown as Prisma.InputJsonValue } });
  }
  /** A real quote + job + reservation through the services. */
  async function createJob(fx: Fx, stage: string, stageInput?: Record<string, unknown>) {
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, stage, stageInput);
    const wire = await createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` });
    return admin.generationJob.findUniqueOrThrow({ where: { id: wire.id } });
  }
  const createBriefJob = (fx: Fx) => createJob(fx, "brief_analysis");
  /** Puts a QUEUED job into a fresh checkpoint-managed ownership episode (first episode unless `reclaim`). */
  async function claimAsEpisode(jobId: string, o: { reclaim?: boolean } = {}) {
    const prev = await admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
    const now = new Date();
    const claimedAt = prev.claimedAt && now.getTime() <= prev.claimedAt.getTime() ? new Date(prev.claimedAt.getTime() + 1) : now;
    return admin.generationJob.update({
      where: { id: jobId },
      data: { status: "RUNNING", lockedBy: newEpisodeLockedBy("p22"), claimedAt, ...(o.reclaim ? {} : { startedAt: claimedAt }) },
    });
  }
  const tokenOf = (j: { id: string; lockedBy: string | null; claimedAt: Date | null }) => ({ jobId: j.id, lockedBy: j.lockedBy!, claimedAt: j.claimedAt! });
  const OUTPUT = { recommendations: [], clarificationQuestions: [] };
  const GOOD_USAGE = { model: "m", inputTokens: 3, outputTokens: 2 };
  async function persist(job: { id: string; lockedBy: string | null; claimedAt: Date | null }, o: { usage?: unknown; credits?: number } = {}) {
    const out = await persistBriefAnalysisCheckpoint(service, { token: tokenOf(job), output: OUTPUT, actualCreditsUsed: o.credits ?? 5, usageMetadata: "usage" in o ? o.usage : GOOD_USAGE });
    expect(out.kind).toBe("CREATED");
  }
  /** A deps object whose "sleep" makes the checkpoint DUE instead of waiting (deterministic). */
  function fastDeps(jobId: string): ManagedRunDeps {
    return {
      ...defaultManagedRunDeps(),
      sleep: async () => {
        await admin.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "nextPublishAt" = now() - interval '1 second' WHERE "jobId" = ${jobId} AND "state" = 'PENDING_PUBLICATION'`;
      },
    };
  }
  const ledgerOf = async (fx: Fx) => {
    const rows = await admin.creditLedgerEntry.findMany({ where: { workspaceId: fx.wsId } });
    const count = (t: string) => rows.filter((r) => r.type === t).length;
    const balance = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } });
    return { reserve: count("RESERVE"), charge: count("CHARGE"), release: count("RELEASE"), available: balance.availableCredits, reserved: balance.reservedCredits };
  };
  /**
   * Success settlement contract (billing.reconcileJobSuccess): CHARGE = min(actual, reserved) exactly once; the unused part (reserved - charged) is returned by ONE
   * PARTIAL release when positive; never a full-reservation failure release. Final balance: available = start - charged, reserved = 0. `mock` = the mock provider's
   * actual usage, round(0.8 * estimated credits).
   */
  const expectSettledOnce = async (fx: Fx, actual: number | "mock") => {
    const entries = await admin.creditLedgerEntry.findMany({ where: { workspaceId: fx.wsId } });
    const reserve = entries.filter((e) => e.type === "RESERVE");
    expect(reserve).toHaveLength(1);
    const reserved = reserve[0]!.amount;
    const charged = Math.min(actual === "mock" ? Math.round(reserved * 0.8) : actual, reserved);
    const released = reserved - charged;
    expect(entries.filter((e) => e.type === "CHARGE").map((e) => e.amount)).toEqual([charged]);
    expect(entries.filter((e) => e.type === "RELEASE").map((e) => e.amount)).toEqual(released > 0 ? [released] : []);
    if (charged > 0) expect(released).toBeLessThan(reserved); // never the whole reservation
    const balance = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } });
    expect(balance).toMatchObject({ availableCredits: 1000 - charged, reservedCredits: 0 });
  };
  const canonicalStatuses = async (fx: Fx) => (await admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } })).map((v) => `${v.version}:${v.status}`);
  const checkpointOf = (jobId: string) => admin.briefAnalysisResultCheckpoint.findUniqueOrThrow({ where: { jobId } });

  // ---- publication ---------------------------------------------------------------------------------------------------------------------------
  it("a first-episode managed run publishes ONCE: provider called once, checkpoint PUBLISHED with the duplicate payload purged, one canonical draft, exactly one CHARGE, job SUCCEEDED", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    const generate = vi.spyOn(mockAiProvider, "generate");
    await runClaimedJob(job);
    expect(generate).toHaveBeenCalledTimes(1);
    const after = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(after).toMatchObject({ status: "SUCCEEDED", targetType: "CanonicalBriefVersion" });
    expect(await canonicalStatuses(fx)).toEqual(["1:IN_REVIEW"]);
    const cp = await checkpointOf(job.id);
    expect(cp).toMatchObject({ state: "PUBLISHED", resultJson: null, nextPublishAt: null, abandonedAt: null, payloadPurgedAt: null, publishAttempts: 1 });
    expect(cp.publishedAt).not.toBeNull();
    const l = await ledgerOf(fx);
    expect(l.charge).toBe(1);
    expect(l.release).toBeLessThanOrEqual(1);
    expect(l.reserved).toBe(0);
    expect(after.actualCreditsUsed).not.toBeNull();
  });

  // UX-3C.5A.4B.3-Fix1 (D8, approved Option A). The previous test of this slot used an ARCHIVED course as its failure injector ("publication is refused while the course is
  // archived"). That restriction is the behaviour D8 removes, so the injector is gone; the durable-attempt accounting it also covered (three attempts consumed across rolled-back
  // transactions, REQUEUED with a backoff, nothing charged or published, a later episode publishing as the 4th durable attempt) remains covered by the F41 Course-lock-contention test.
  const archive = (fx: Fx) => admin.course.update({ where: { id: fx.courseId }, data: { status: "ARCHIVED", archivedAt: new Date() } }); // what archiveCourse commits

  it("D8: an ACCEPTED brief_analysis job whose course is archived AFTER its checkpoint publishes and settles exactly once, the canonical draft is CURRENT (IN_REVIEW, not STALE), and the provider is never called again", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await archive(fx);
    const generate = vi.spyOn(mockAiProvider, "generate");
    const out = await drivePublication(fastDeps(job.id), tokenOf(job), 0);
    expect(out).toEqual({ kind: "PUBLISHED" });
    expect(generate).not.toHaveBeenCalled(); // checkpoint recovery never reaches the provider
    expect(await canonicalStatuses(fx)).toEqual(["1:IN_REVIEW"]); // archived alone is NOT a reason to be STALE
    const cp = await checkpointOf(job.id);
    expect(cp).toMatchObject({ state: "PUBLISHED", resultJson: null, publishAttempts: 1 });
    await expectSettledOnce(fx, 5);
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).status).toBe("ARCHIVED"); // publication did not restore, touch or un-archive the course
    expect(await fresh(job.id)).toMatchObject({ status: "SUCCEEDED" });
  });

  it("D8: the existing stale policy is unchanged for an archived course - a genuinely superseded intake basis still publishes STALE on arrival, settled once", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await addSyncedSnapshot(fx, 2); // a newer intake snapshot: the job's basis is genuinely superseded
    await archive(fx);
    const out = await drivePublication(fastDeps(job.id), tokenOf(job), 0);
    expect(out).toEqual({ kind: "PUBLISHED" });
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE"]);
    await expectSettledOnce(fx, 5);
  });

  it("the 21st attempt can never begin: with 20 durable attempts used the result is terminally abandoned (payload retained), one RELEASE, no CHARGE, no canonical, counter stays 20", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await admin.briefAnalysisResultCheckpoint.update({ where: { jobId: job.id }, data: { publishAttempts: 20 } });
    const out = await drivePublication(defaultManagedRunDeps(), tokenOf(job), 20);
    expect(out).toEqual({ kind: "TERMINAL_FAILED", errorCode: "BRIEF_ANALYSIS_PUBLICATION_EXHAUSTED" });
    const cp = await checkpointOf(job.id);
    expect(cp).toMatchObject({ state: "ABANDONED", publishAttempts: 20, payloadPurgedAt: null, nextPublishAt: null });
    expect(cp.abandonedAt).not.toBeNull();
    expect(cp.resultJson).not.toBeNull();
    expect(await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "FAILED", errorCode: "BRIEF_ANALYSIS_PUBLICATION_EXHAUSTED" });
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1, reserved: 0, available: 1000 });
    expect(await canonicalStatuses(fx)).toEqual([]);
  });

  it("the 24 h publication deadline (from checkpoint creation) ends in the same atomic terminal outcome; attempts are not consumed", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await admin.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "createdAt" = now() - interval '25 hours' WHERE "jobId" = ${job.id}`;
    expect(await drivePublication(defaultManagedRunDeps(), tokenOf(job), 0)).toEqual({ kind: "TERMINAL_FAILED", errorCode: "BRIEF_ANALYSIS_PUBLICATION_EXHAUSTED" });
    expect(await checkpointOf(job.id)).toMatchObject({ state: "ABANDONED", publishAttempts: 0 });
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1, reserved: 0 });
  });

  it("an expired lease is not a retry bypass: a held attempt whose lease lapsed publishes nothing and the next acquisition consumes a NEW durable attempt", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    // A crashed attempt: counter 1, lease already expired. It stays consumed; a fresh acquisition makes it 2 and then publishes.
    await admin.briefAnalysisResultCheckpoint.update({ where: { jobId: job.id }, data: { publishAttempts: 1, nextPublishAt: new Date(Date.now() - 5_000) } });
    expect(await drivePublication(defaultManagedRunDeps(), tokenOf(job), 1)).toEqual({ kind: "PUBLISHED" });
    expect((await checkpointOf(job.id)).publishAttempts).toBe(2);
    expect((await ledgerOf(fx)).charge).toBe(1);
  });

  it("ineligible usage evidence (missing) is preserved but never published or charged: ABANDONED with the payload retained, one RELEASE, job FAILED, no canonical", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job, { usage: undefined });
    expect(await drivePublication(defaultManagedRunDeps(), tokenOf(job), 0)).toEqual({ kind: "TERMINAL_FAILED", errorCode: "BRIEF_ANALYSIS_USAGE_INELIGIBLE" });
    expect(await checkpointOf(job.id)).toMatchObject({ state: "ABANDONED", payloadPurgedAt: null });
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1, reserved: 0 });
    expect(await canonicalStatuses(fx)).toEqual([]);
  });

  it("strict N1: publishing v2 stales the older IN_REVIEW draft (history kept); the approved canonical is untouched", { timeout: T }, async () => {
    const fx = await createFixture({ canonical: true });
    await admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 2, basisBriefVersionId: fx.snapId, contentJson: {}, status: "IN_REVIEW" } });
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    expect(await drivePublication(defaultManagedRunDeps(), tokenOf(job), 0)).toEqual({ kind: "PUBLISHED" });
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED", "2:STALE", "3:IN_REVIEW"]);
  });

  it("an analysis whose intake snapshot is no longer the latest arrives STALE and does not stale existing drafts; it is still settled once", { timeout: T }, async () => {
    const fx = await createFixture({ canonical: true });
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await addSyncedSnapshot(fx, 2); // the intake moved on while the analysis was being produced
    expect(await drivePublication(defaultManagedRunDeps(), tokenOf(job), 0)).toEqual({ kind: "PUBLISHED" });
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED", "2:STALE"]);
    expect((await ledgerOf(fx)).charge).toBe(1);
  });

  /** The Course-lock holder used by both Course-first cases below: it takes the REAL Course lock, optionally writes through that transaction, and keeps the lock until released. */
  function holdCourseLockFor(fx: Fx, write?: (tx: Prisma.TransactionClient) => Promise<void>) {
    const c = session();
    const locked = new Gate();
    const release = new Gate();
    let pid = 0;
    const done = start(
      c.$transaction(
        async (tx) => {
          await lockCourseForWrite(tx, fx.courseId, fx.wsId);
          pid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
          await write?.(tx);
          locked.open();
          await release.promise;
        },
        { timeout: 60_000, maxWait: 10_000 },
      ),
    );
    return { locked: locked.promise, pid: () => pid, release: () => release.open(), done };
  }

  // UX-3C.5CD (D-N3). This job was accepted when the course had NO seed predecessor (the quote froze `seedPredecessor: null`). The Course-lock holder then commits a live IN_REVIEW draft - which
  // IS a seed predecessor (selectSeedPredecessor: IN_REVIEW, APPROVED or WAIVED) - before the waiting publication gets the lock. A predecessor that appeared after acceptance is never silently
  // adopted and the user's newer draft is never superseded: the new analysis is allocated the NEXT version, is born STALE with provenance "mismatch", and the draft is left exactly as it was.
  // (Before the contract existed this scenario ended ["1:STALE","2:IN_REVIEW"]: the publication staled the draft that appeared while it waited. That is now precisely what must NOT happen.)
  it("Course-first: a publication waits behind a Course-lock holder that commits a draft after acceptance, then allocates the NEXT version born STALE (predecessor mismatch) and leaves that draft IN_REVIEW and unchanged; no duplicate version, one CHARGE", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    expect((job.inputSnapshot as { stageInput?: { seedPredecessor?: unknown } }).stageInput?.seedPredecessor).toBeNull(); // the fixture really froze "no predecessor" at acceptance
    await persist(job);
    const holder = holdCourseLockFor(fx, async (tx) => void (await tx.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 1, basisBriefVersionId: fx.snapId, contentJson: {}, status: "IN_REVIEW" } })));
    await holder.locked;
    const op = start(drivePublication(defaultManagedRunDeps(), tokenOf(job), 0));
    await waitForBlockedOn(holder.pid(), "publication vs Course holder");
    expect(await canonicalStatuses(fx)).toEqual([]); // nothing of the holder or of the publication is committed while the publication waits
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("RUNNING");
    holder.release();
    await holder.done;
    expect(await op).toEqual({ kind: "PUBLISHED" });

    expect(await canonicalStatuses(fx)).toEqual(["1:IN_REVIEW", "2:STALE"]); // sequential allocation, no duplicate number; the user's draft is NOT superseded
    const [draft, published] = await admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } });
    expect(draft).toMatchObject({ status: "IN_REVIEW", revision: 1, seedProvenanceJson: null, discardedAt: null, confirmedAt: null }); // untouched
    expect(draft!.contentJson).toEqual({}); // the content is byte-for-byte what the holder committed
    expect(published).toMatchObject({ status: "STALE", confirmedAt: null, discardedAt: null, basisBriefVersionId: fx.snapId });
    expect(published!.seedProvenanceJson).toMatchObject({
      v: 1,
      source: "analysis",
      analysedBasisId: fx.snapId,
      predecessor: null, // the frozen evidence was "none"; the appeared draft is never recorded as the predecessor
      predecessorCheck: "mismatch",
      outcomes: { decision: "predecessor_changed", conflict: null, resolution: null },
    });
    expect(await checkpointOf(job.id)).toMatchObject({ state: "PUBLISHED", resultJson: null });
    expect(await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "SUCCEEDED", targetType: "CanonicalBriefVersion", targetId: published!.id });
    await expectSettledOnce(fx, 5); // exactly one CHARGE (the actual credits), one partial RELEASE of the unused reservation, nothing reserved afterwards
    expect((await ledgerOf(fx)).charge).toBe(1);
  });

  // The same Course-lock contention with an UNCHANGED predecessor: the draft already existed when the job was accepted (so the quote froze it) and the holder only holds the lock. The publication
  // verifies the frozen evidence under the lock, allocates the NEXT version IN_REVIEW and stales the older draft (strict N1) - the original supersession behaviour, still correct when verified.
  it("Course-first with a VERIFIED predecessor: a publication waits behind a lock holder that changes nothing, then allocates the NEXT version IN_REVIEW and stales the frozen draft; one CHARGE", { timeout: T }, async () => {
    const fx = await createFixture();
    await admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 1, basisBriefVersionId: fx.snapId, contentJson: {}, status: "IN_REVIEW" } });
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    expect((job.inputSnapshot as { stageInput?: { seedPredecessor?: unknown } }).stageInput?.seedPredecessor).not.toBeNull(); // the draft was frozen as the predecessor
    await persist(job);
    const holder = holdCourseLockFor(fx);
    await holder.locked;
    const op = start(drivePublication(defaultManagedRunDeps(), tokenOf(job), 0));
    await waitForBlockedOn(holder.pid(), "publication vs Course holder");
    expect(await canonicalStatuses(fx)).toEqual(["1:IN_REVIEW"]); // nothing is published while the lock is held
    holder.release();
    await holder.done;
    expect(await op).toEqual({ kind: "PUBLISHED" });
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE", "2:IN_REVIEW"]);
    const published = (await admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } }))[1]!;
    expect(published.seedProvenanceJson).toMatchObject({ v: 1, source: "analysis", analysedBasisId: fx.snapId, predecessorCheck: "verified" });
    expect((published.seedProvenanceJson as { predecessor: unknown }).predecessor).not.toBeNull();
    expect(await checkpointOf(job.id)).toMatchObject({ state: "PUBLISHED" });
    await expectSettledOnce(fx, 5);
  });

  // ---- claim episodes + gate -----------------------------------------------------------------------------------------------------------------
  /**
   * claimNextJob is a GLOBAL queue (oldest eligible QUEUED job of the whole database, window of 5) and this database is shared with other suites and leftovers. To make the
   * fixture job deterministically the first candidate - without claiming anybody else's work - its createdAt is moved far into the past (year 2000 + `rank` minutes; a
   * lower rank is older). The production claim predicates themselves are not bypassed in any way.
   */
  async function makeOldest(jobId: string, rank: number) {
    await admin.$executeRaw`UPDATE "GenerationJob" SET "createdAt" = timestamp '2000-01-01 00:00:00' + (${rank}::int * interval '1 minute') WHERE "id" = ${jobId}`;
  }

  async function claimMine(jobId: string, workerId: string) {
    for (let i = 0; i < 60; i += 1) {
      const j = await claimNextJob(workerId);
      if (!j) break;
      if (j.id === jobId) return j;
    }
    throw new Error("the claim loop never returned the fixture job (another QUEUED job in the dedicated database?)");
  }

  it("gate CLOSED: a never-started brief_analysis job is claimed by the unchanged legacy path (no episode marker)", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await createBriefJob(fx);
    await makeOldest(job.id, 1);
    const claimed = await claimMine(job.id, `legacy-${randomUUID().slice(0, 6)}`);
    expect(isEpisodeOwner(claimed.lockedBy)).toBe(false);
    expect(claimed.status).toBe("RUNNING");
  });

  it("gate OPEN: the first claim is an episode (unique lockedBy, startedAt === claimedAt); a managed requeue is reclaimed as an episode even with the gate CLOSED, strictly later, startedAt preserved", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await createBriefJob(fx);
    await makeOldest(job.id, 2);
    setBriefAnalysisCheckpointExecutionReadyForTests(true);
    const first = await claimMine(job.id, "p22-open");
    expect(isEpisodeOwner(first.lockedBy)).toBe(true);
    expect(first.startedAt!.getTime()).toBe(first.claimedAt!.getTime());
    await persist(first);
    await admin.generationJob.update({ where: { id: job.id }, data: { status: "QUEUED" } }); // what the recovery requeue does
    resetBriefAnalysisCheckpointExecutionGateForTests(); // gate CLOSED
    // Fixture state immediately before the reclaim: QUEUED, still carrying the first episode's marker and timestamps, with a PENDING checkpoint that is DUE (no schedule).
    const queued = await fresh(job.id);
    expect(queued).toMatchObject({ status: "QUEUED", lockedBy: first.lockedBy });
    expect(queued.claimedAt!.getTime()).toBe(first.claimedAt!.getTime());
    expect(await checkpointOf(job.id)).toMatchObject({ state: "PENDING_PUBLICATION", nextPublishAt: null, publishAttempts: 0 });
    expect(isBriefAnalysisCheckpointExecutionReady()).toBe(false);
    const second = await claimMine(job.id, "p22-closed");
    expect(isEpisodeOwner(second.lockedBy)).toBe(true);
    expect(second.lockedBy).not.toBe(first.lockedBy);
    expect(second.startedAt!.getTime()).toBe(first.startedAt!.getTime());
    expect(second.claimedAt!.getTime()).toBeGreaterThan(first.claimedAt!.getTime());
  });

  it("a QUEUED publication job whose checkpoint is not yet due is not claimable", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await admin.briefAnalysisResultCheckpoint.update({ where: { jobId: job.id }, data: { nextPublishAt: new Date(Date.now() + 600_000) } });
    await admin.generationJob.update({ where: { id: job.id }, data: { status: "QUEUED" } });
    for (let i = 0; i < 5; i += 1) {
      const j = await claimNextJob("p22-notdue");
      if (!j) break;
      expect(j.id).not.toBe(job.id);
    }
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("QUEUED");
  });

  // ---- recovery ------------------------------------------------------------------------------------------------------------------------------
  const FUTURE = () => new Date(Date.now() + 60_000);
  const fresh = (id: string) => admin.generationJob.findUniqueOrThrow({ where: { id } });

  it("recovery A: a managed job with NO durable checkpoint -> WORKER_ABANDONED, one RELEASE, no provider call", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    const generate = vi.spyOn(mockAiProvider, "generate");
    expect(await recoverStaleRunningJobOutcome(job, FUTURE())).toBe("RECOVERED");
    expect(generate).not.toHaveBeenCalled();
    expect(await fresh(job.id)).toMatchObject({ status: "FAILED", errorCode: "WORKER_ABANDONED" });
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1, reserved: 0 });
  });

  it("recovery B: a valid PENDING checkpoint -> REQUEUED for publication only; startedAt, attempts and reservation untouched; no provider call", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await admin.briefAnalysisResultCheckpoint.update({ where: { jobId: job.id }, data: { publishAttempts: 2 } });
    const before = await ledgerOf(fx);
    expect(await recoverStaleRunningJobOutcome(job, FUTURE())).toBe("RECOVERED");
    const after = await fresh(job.id);
    expect(after.status).toBe("QUEUED");
    expect(after.startedAt!.getTime()).toBe(job.startedAt!.getTime());
    expect((await checkpointOf(job.id)).publishAttempts).toBe(2);
    expect(await ledgerOf(fx)).toEqual(before);
  });

  it("recovery C/D/E: a PUBLISHED or ABANDONED checkpoint on a RUNNING job, and a corrupt checkpoint, are REFUSED for an operator: job stays RUNNING, nothing released", { timeout: T }, async () => {
    for (const mode of ["PUBLISHED", "ABANDONED", "CORRUPT"] as const) {
      const fx = await createFixture();
      const job = await claimAsEpisode((await createBriefJob(fx)).id);
      await persist(job);
      if (mode === "PUBLISHED") await admin.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "state" = 'PUBLISHED', "publishedAt" = now(), "resultJson" = NULL, "nextPublishAt" = NULL WHERE "jobId" = ${job.id}`;
      if (mode === "ABANDONED") await admin.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "state" = 'ABANDONED', "abandonedAt" = now() WHERE "jobId" = ${job.id}`;
      if (mode === "CORRUPT") await admin.briefAnalysisResultCheckpoint.update({ where: { jobId: job.id }, data: { resultSha256: "f".repeat(64) } });
      const before = await ledgerOf(fx);
      expect(await recoverStaleRunningJobOutcome(job, FUTURE()), mode).toBe("REFUSED");
      expect((await fresh(job.id)).status, mode).toBe("RUNNING");
      expect(await ledgerOf(fx), mode).toEqual(before);
    }
  });

  it("recovery: 20 durable attempts used -> the approved terminal policy (never another requeue); a legacy (non-managed) stale job keeps the unchanged generic WORKER_ABANDONED handling", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await admin.briefAnalysisResultCheckpoint.update({ where: { jobId: job.id }, data: { publishAttempts: 20 } });
    expect(await recoverStaleRunningJobOutcome(job, FUTURE())).toBe("RECOVERED");
    expect(await fresh(job.id)).toMatchObject({ status: "FAILED", errorCode: "BRIEF_ANALYSIS_PUBLICATION_EXHAUSTED" });
    expect(await checkpointOf(job.id)).toMatchObject({ state: "ABANDONED", publishAttempts: 20 });
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1 });

    const fx2 = await createFixture();
    const legacy = await admin.generationJob.update({ where: { id: (await createBriefJob(fx2)).id }, data: { status: "RUNNING", lockedBy: "worker-1", claimedAt: new Date(), startedAt: new Date() } });
    expect(await recoverStaleRunningJobOutcome(legacy, FUTURE())).toBe("RECOVERED");
    expect(await fresh(legacy.id)).toMatchObject({ status: "FAILED", errorCode: "WORKER_ABANDONED" });
  });

  // ---- cancellation --------------------------------------------------------------------------------------------------------------------------
  it("cancellation: a fresh never-started queued job cancels and releases once; a queued job with a checkpoint, or with prior execution evidence, is refused 409 and stays QUEUED with its reservation", { timeout: T }, async () => {
    const fx = await createFixture();
    const plain = await createBriefJob(fx);
    await cancelGenerationJob(fx.wsId, plain.id);
    expect((await fresh(plain.id)).status).toBe("CANCELLED");
    expect(await ledgerOf(fx)).toMatchObject({ release: 1, reserved: 0 });

    const fx2 = await createFixture();
    const withCp = await claimAsEpisode((await createBriefJob(fx2)).id);
    await persist(withCp);
    await admin.generationJob.update({ where: { id: withCp.id }, data: { status: "QUEUED" } });
    const r = await settle(cancelGenerationJob(fx2.wsId, withCp.id));
    expect(!r.ok && r.reason.status).toBe(409);
    expect((await fresh(withCp.id)).status).toBe("QUEUED");
    expect(await ledgerOf(fx2)).toMatchObject({ release: 0, charge: 0 });

    const fx3 = await createFixture();
    const started = await claimAsEpisode((await createBriefJob(fx3)).id);
    await admin.generationJob.update({ where: { id: started.id }, data: { status: "QUEUED" } });
    const r3 = await settle(cancelGenerationJob(fx3.wsId, started.id));
    expect(!r3.ok && r3.reason.status).toBe(409);
    expect((await fresh(started.id)).status).toBe("QUEUED");
  });

  // ---- B2 completion consistency ------------------------------------------------------------------------------------------------------------
  const markRunning = (jobId: string) => admin.generationJob.update({ where: { id: jobId }, data: { status: "RUNNING", lockedBy: "worker-1", claimedAt: new Date(), startedAt: new Date() } });

  it("B2: a strategy generated while the canonical was superseded arrives STALE (still charged once); the same flow with a current canonical stays IN_REVIEW", { timeout: T }, async () => {
    for (const supersede of [false, true]) {
      const fx = await createFixture({ canonical: true });
      const job = await createJob(fx, "strategy");
      if (supersede) {
        await admin.canonicalBriefVersion.update({ where: { id: fx.canonicalId! }, data: { status: "STALE" } });
        await admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 2, basisBriefVersionId: fx.snapId, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } });
      }
      await runClaimedJob(await markRunning(job.id));
      expect((await fresh(job.id)).status).toBe("SUCCEEDED");
      const sv = await admin.strategyVersion.findFirstOrThrow({ where: { courseId: fx.courseId } });
      expect(sv.approvalStatus).toBe(supersede ? "STALE" : "IN_REVIEW");
      expect((await ledgerOf(fx)).charge).toBe(1);
    }
  });

  async function outlineTree(fx: Fx) {
    const s1 = await admin.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId!, version: 1, strategyJson: {}, approvalStatus: "APPROVED" } });
    const opt = await admin.strategyOption.create({ data: { strategyVersionId: s1.id, label: "A", generatedContentJson: {} } });
    await admin.strategyVersion.update({ where: { id: s1.id }, data: { selectedOptionId: opt.id } });
    await admin.course.update({ where: { id: fx.courseId }, data: { approvedStrategyVersionId: s1.id } });
    const outline = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId!, strategyVersionId: s1.id, version: 1, title: "T", status: "IN_REVIEW" } });
    const mod = await admin.module.create({ data: { courseId: fx.courseId, outlineVersionId: outline.id, order: 1, title: "M" } });
    const lesson = await admin.lesson.create({ data: { courseId: fx.courseId, moduleId: mod.id, order: 1, title: "L" } });
    return { s1, outline, mod, lesson };
  }

  it("B2: module regeneration over a target edited during generation is REFUSED (COMPLETION_TARGET_CHANGED): module untouched, one RELEASE, no CHARGE; an unchanged target is applied", { timeout: T }, async () => {
    const fx = await createFixture({ canonical: true });
    const t = await outlineTree(fx);
    const job = await createJob(fx, "outline_module", { moduleId: t.mod.id });
    await admin.module.update({ where: { id: t.mod.id }, data: { title: "edited while generating" } });
    await runClaimedJob(await markRunning(job.id));
    expect(await fresh(job.id)).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "COMPLETION_TARGET_CHANGED" });
    expect((await admin.module.findUniqueOrThrow({ where: { id: t.mod.id } })).title).toBe("edited while generating");
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1, reserved: 0 });

    const fx2 = await createFixture({ canonical: true });
    const t2 = await outlineTree(fx2);
    const job2 = await createJob(fx2, "outline_module", { moduleId: t2.mod.id });
    await runClaimedJob(await markRunning(job2.id));
    expect((await fresh(job2.id)).status).toBe("SUCCEEDED");
    expect((await ledgerOf(fx2)).charge).toBe(1);
  });

  it("B2: a null / non-null Strategy basis difference, and an outline version that became APPROVED, are refused for lesson regeneration with fixed codes and one release", { timeout: T }, async () => {
    const fx = await createFixture({ canonical: true });
    const t = await outlineTree(fx);
    const job = await createJob(fx, "outline_lesson", { lessonId: t.lesson.id });
    await admin.outlineVersion.update({ where: { id: t.outline.id }, data: { strategyVersionId: null } });
    await runClaimedJob(await markRunning(job.id));
    expect(await fresh(job.id)).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "COMPLETION_STRATEGY_BASIS_MISMATCH" });
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1 });

    const fx2 = await createFixture({ canonical: true });
    const t2 = await outlineTree(fx2);
    const job2 = await createJob(fx2, "outline_lesson", { lessonId: t2.lesson.id });
    await admin.outlineVersion.update({ where: { id: t2.outline.id }, data: { status: "APPROVED" } });
    await runClaimedJob(await markRunning(job2.id));
    expect(await fresh(job2.id)).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "COMPLETION_TARGET_PROTECTED" });
    expect((await admin.lesson.findUniqueOrThrow({ where: { id: t2.lesson.id } })).title).toBe("L");
    expect(await ledgerOf(fx2)).toMatchObject({ charge: 0, release: 1 });
  });

  it("B2: a lesson re-parented to another outline version's module during generation is refused (COMPLETION_BASIS_SUPERSEDED); nothing is overwritten", { timeout: T }, async () => {
    const fx = await createFixture({ canonical: true });
    const t = await outlineTree(fx);
    const job = await createJob(fx, "outline_lesson", { lessonId: t.lesson.id });
    const o2 = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId!, strategyVersionId: t.s1.id, version: 2, title: "T2", status: "IN_REVIEW" } });
    const m2 = await admin.module.create({ data: { courseId: fx.courseId, outlineVersionId: o2.id, order: 1, title: "M2" } });
    await admin.lesson.update({ where: { id: t.lesson.id }, data: { moduleId: m2.id } });
    await runClaimedJob(await markRunning(job.id));
    expect(await fresh(job.id)).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "COMPLETION_BASIS_SUPERSEDED" });
    expect((await admin.lesson.findUniqueOrThrow({ where: { id: t.lesson.id } })).title).toBe("L");
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1 });
  });

  // ================================================================================================================================================
  // P2.2-Fix1
  // ================================================================================================================================================

  // ---- F38: live intake changing after provider execution WITHOUT a new snapshot -------------------------------------------------------------------
  it("F38: live intake edited after the analysis (no new snapshot) -> the draft is born STALE, the approved canonical and the existing draft are untouched, still settled once", { timeout: T }, async () => {
    const fx = await createFixture({ canonical: true });
    await admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 2, basisBriefVersionId: fx.snapId, contentJson: {}, status: "IN_REVIEW" } });
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await admin.course.update({ where: { id: fx.courseId }, data: { title: "edited after the provider ran" } });
    expect(await drivePublication(defaultManagedRunDeps(), tokenOf(job), 0)).toEqual({ kind: "PUBLISHED" });
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED", "2:IN_REVIEW", "3:STALE"]); // no strict N1 for a stale-born draft; nothing rebased
    expect(await admin.courseBriefVersion.count({ where: { courseId: fx.courseId } })).toBe(1);
    await expectSettledOnce(fx, 5);
  });

  it("F38: UNREADABLE live intake is never treated as current -> born STALE (settled once); an unreadable BASIS snapshot is incompatible evidence -> operator resolution, nothing settled", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await admin.course.update({ where: { id: fx.courseId }, data: { intakeDraft: "not-an-object" } });
    expect(await drivePublication(defaultManagedRunDeps(), tokenOf(job), 0)).toEqual({ kind: "PUBLISHED" });
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE"]);
    expect((await ledgerOf(fx)).charge).toBe(1);

    const fx2 = await createFixture();
    const job2 = await claimAsEpisode((await createBriefJob(fx2)).id);
    await persist(job2);
    await admin.courseBriefVersion.update({ where: { id: fx2.snapId }, data: { dataJson: [] } });
    const out = await drivePublication(defaultManagedRunDeps(), tokenOf(job2), 0);
    expect(out).toEqual({ kind: "OPERATOR_RESOLUTION", reason: "BASIS_SNAPSHOT_UNREADABLE" });
    expect((await fresh(job2.id)).status).toBe("RUNNING");
    expect(await checkpointOf(job2.id)).toMatchObject({ state: "PENDING_PUBLICATION" });
    expect((await checkpointOf(job2.id)).resultJson).not.toBeNull();
    expect(await ledgerOf(fx2)).toMatchObject({ charge: 0, release: 0, reserved: expect.any(Number) });
    expect(await canonicalStatuses(fx2)).toEqual([]);
  });

  // ---- F39: claim-window starvation ----------------------------------------------------------------------------------------------------------------
  it("F39: more than five NOT-DUE managed jobs created earlier than an eligible job do not occupy the candidate window: the eligible job is claimed, none of the not-due jobs is", { timeout: T }, async () => {
    const notDue: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const f = await createFixture();
      const j = await claimAsEpisode((await createBriefJob(f)).id);
      await persist(j);
      await admin.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "nextPublishAt" = now() + interval '10 minutes' WHERE "jobId" = ${j.id}`;
      await admin.$executeRaw`UPDATE "GenerationJob" SET "status" = 'QUEUED' WHERE "id" = ${j.id}`;
      await makeOldest(j.id, 10 + i); // all seven not-due jobs are OLDER than the eligible job (and than everything else)
      notDue.push(j.id);
    }
    const fx = await createFixture();
    const eligible = await createBriefJob(fx);
    await makeOldest(eligible.id, 100);
    const claimed = await claimMine(eligible.id, "p22-starve");
    expect(claimed.id).toBe(eligible.id);
    const rows = await admin.generationJob.findMany({ where: { id: { in: notDue } } });
    expect(rows.every((r) => r.status === "QUEUED")).toBe(true);
  });

  // ---- R3 Fix3 (F44): NULL-safe claim eligibility, proven on the REAL database for BOTH the candidate SELECT and the atomic UPDATE -------------------------------
  /**
   * PostgreSQL evaluated the earlier `NOT { stage, checkpoint is { nextPublishAt > now } }` through a LEFT JOIN in the candidate SELECT, where an existing checkpoint with
   * nextPublishAt = NULL made the comparison UNKNOWN (and NOT UNKNOWN is UNKNOWN), silently excluding a DUE job. This matrix pins every row shape against the SAME shared
   * predicate in both statements. The queue is never touched: the SELECT is restricted to the fixture ids and the UPDATE probe is ALWAYS rolled back.
   */
  class RollbackProbe extends Error {
    constructor(readonly affected: number) {
      super("ROLLBACK_PROBE");
    }
  }
  async function updateAffected(job: { id: string; claimedAt: Date | null; lockedBy: string | null }, filter: Prisma.GenerationJobWhereInput): Promise<number> {
    try {
      await service.$transaction(async (tx) => {
        const r = await tx.generationJob.updateMany({
          where: { id: job.id, status: "QUEUED", claimedAt: job.claimedAt, lockedBy: job.lockedBy, ...filter },
          data: { status: "RUNNING", lockedBy: "r3fix3-probe" },
        });
        throw new RollbackProbe(r.count);
      });
    } catch (e) {
      if (e instanceof RollbackProbe) return e.affected;
      throw e;
    }
    throw new Error("the rolled-back probe did not report");
  }

  it("R3 Fix3: claim eligibility is NULL-safe for no checkpoint / NULL / past / exactly-now / future schedules and for another stage, in the candidate SELECT AND the atomic UPDATE", { timeout: T }, async () => {
    const comparison = new Date(Date.now() + 3_600_000); // the supplied `now` of the predicate (a fixed instant, independent of the wall clock)
    const queuedManaged = async (next: Date | null) => {
      const fx = await createFixture();
      const job = await claimAsEpisode((await createBriefJob(fx)).id);
      await persist(job);
      if (next) await admin.briefAnalysisResultCheckpoint.update({ where: { jobId: job.id }, data: { nextPublishAt: next } });
      return admin.generationJob.update({ where: { id: job.id }, data: { status: "QUEUED" } });
    };
    const noCheckpoint = await createBriefJob(await createFixture());
    const nullSchedule = await queuedManaged(null);
    const past = await queuedManaged(new Date(comparison.getTime() - 60_000));
    const exactlyNow = await queuedManaged(new Date(comparison.getTime()));
    const future = await queuedManaged(new Date(comparison.getTime() + 60_000));
    const otherStage = await admin.generationJob.update({ where: { id: (await createBriefJob(await createFixture())).id }, data: { stage: "research" } });

    // The fixtures really have the shapes the matrix names.
    expect((await checkpointOf(nullSchedule.id)).nextPublishAt).toBeNull();
    expect((await checkpointOf(exactlyNow.id)).nextPublishAt!.getTime()).toBe(comparison.getTime());
    expect(await admin.briefAnalysisResultCheckpoint.count({ where: { jobId: { in: [noCheckpoint.id, otherStage.id] } } })).toBe(0);

    const cases: Array<[string, { id: string; claimedAt: Date | null; lockedBy: string | null }, boolean]> = [
      ["no checkpoint (legacy)", noCheckpoint, true],
      ["checkpoint with NULL nextPublishAt", nullSchedule, true],
      ["past nextPublishAt", past, true],
      ["nextPublishAt exactly equal to the supplied time", exactlyNow, true],
      ["future nextPublishAt", future, false],
      ["a non-brief_analysis job", otherStage, true],
    ];
    const filter = notDueManagedPublicationFilter(comparison);
    const selected = await service.generationJob.findMany({ where: { id: { in: cases.map((c) => c[1].id) }, status: "QUEUED", ...filter } });
    const selectedIds = new Set(selected.map((r) => r.id));
    for (const [label, job, eligible] of cases) {
      expect(selectedIds.has(job.id), `SELECT: ${label}`).toBe(eligible);
      expect(await updateAffected(job, filter), `UPDATE: ${label}`).toBe(eligible ? 1 : 0);
    }
    // The probes were rolled back: every fixture is still QUEUED and untouched.
    const after = await admin.generationJob.findMany({ where: { id: { in: cases.map((c) => c[1].id) } } });
    expect(after.every((r) => r.status === "QUEUED" && r.lockedBy !== "r3fix3-probe")).toBe(true);
  });

  it("R3 Fix3: a managed reclaim with the gate CLOSED (checkpoint with a NULL schedule) is claimed as a new episode and NEVER calls the provider again", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    await admin.generationJob.update({ where: { id: job.id }, data: { status: "QUEUED" } });
    await makeOldest(job.id, 3);
    expect(await checkpointOf(job.id)).toMatchObject({ state: "PENDING_PUBLICATION", nextPublishAt: null });
    expect(isBriefAnalysisCheckpointExecutionReady()).toBe(false);
    const generate = vi.spyOn(mockAiProvider, "generate");
    const reclaimed = await claimMine(job.id, "r3fix3-reclaim");
    expect(isEpisodeOwner(reclaimed.lockedBy)).toBe(true);
    expect(reclaimed.lockedBy).not.toBe(job.lockedBy);
    expect(reclaimed.claimedAt!.getTime()).toBeGreaterThan(job.claimedAt!.getTime());
    expect(reclaimed.startedAt!.getTime()).toBe(job.startedAt!.getTime());
    await runClaimedJob(reclaimed);
    expect(generate).not.toHaveBeenCalled();
    expect(await canonicalStatuses(fx)).toEqual(["1:IN_REVIEW"]);
    expect((await ledgerOf(fx)).charge).toBe(1);
  });

  // ---- ambiguity (REAL commits with a lost acknowledgement; no stubs of the database) -------------------------------------------------------------
  type Fault = "PASS" | "COMMIT_THEN_THROW" | "THROW_BEFORE";
  /** A database wrapper that injects faults per $transaction call: COMMIT_THEN_THROW commits for real and then loses the acknowledgement. */
  function faultyDeps(jobId: string, plan: (n: number) => Fault, afterCommit?: (n: number) => Promise<void>) {
    let n = 0;
    const db = new Proxy(service, {
      get(target, prop) {
        if (prop === "$transaction") {
          return async (fn: unknown, opts?: unknown) => {
            const i = n;
            n += 1;
            const f = plan(i);
            if (f === "THROW_BEFORE") throw new Error("injected: connection lost before the transaction began");
            const v = await (target.$transaction as unknown as (...a: unknown[]) => Promise<unknown>).call(target, fn, opts);
            if (f === "COMMIT_THEN_THROW") {
              if (afterCommit) await afterCommit(i);
              throw new Error("injected: connection lost after commit (acknowledgement lost)");
            }
            return v;
          };
        }
        const v = (target as unknown as Record<string | symbol, unknown>)[prop];
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const deps: ManagedRunDeps = { ...fastDeps(jobId), db: db as never };
    return { deps, transactions: () => n };
  }

  it("ambiguous ATTEMPT ACQUISITION (committed, acknowledgement lost): resolved by observation as the SAME attempt - exactly one durable attempt, one canonical, one CHARGE and only the contractual partial RELEASE, no provider call", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    const generate = vi.spyOn(mockAiProvider, "generate");
    const f = faultyDeps(job.id, (n) => (n === 0 ? "COMMIT_THEN_THROW" : "PASS"));
    expect(await drivePublication(f.deps, tokenOf(job), 0)).toEqual({ kind: "PUBLISHED" });
    expect((await checkpointOf(job.id)).publishAttempts).toBe(1);
    expect(await canonicalStatuses(fx)).toEqual(["1:IN_REVIEW"]);
    await expectSettledOnce(fx, 5);
    expect(generate).not.toHaveBeenCalled();
  });

  it("ambiguous PUBLICATION COMMIT (committed, acknowledgement lost): observed as PUBLISHED and NEVER repeated - one canonical, one CHARGE and only the contractual partial RELEASE, one durable attempt", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    const f = faultyDeps(job.id, (n) => (n === 1 ? "COMMIT_THEN_THROW" : "PASS"));
    expect(await drivePublication(f.deps, tokenOf(job), 0)).toEqual({ kind: "PUBLISHED" });
    expect(await checkpointOf(job.id)).toMatchObject({ state: "PUBLISHED", publishAttempts: 1, resultJson: null });
    expect(await canonicalStatuses(fx)).toEqual(["1:IN_REVIEW"]);
    await expectSettledOnce(fx, 5);
  });

  it("EXHAUSTED resolution budget after an ambiguous acquisition: bounded observations, UNRESOLVED, nothing published / charged / released, the committed attempt stays consumed (no 2nd attempt)", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    const f = faultyDeps(job.id, (n) => (n === 0 ? "COMMIT_THEN_THROW" : "THROW_BEFORE"));
    expect(await drivePublication(f.deps, tokenOf(job), 0)).toEqual({ kind: "UNRESOLVED", reason: "ATTEMPT_ACQUISITION_OUTCOME_UNKNOWN" });
    expect(f.transactions()).toBeLessThanOrEqual(4); // one acquisition + at most three observations
    expect((await checkpointOf(job.id)).publishAttempts).toBe(1);
    expect((await fresh(job.id)).status).toBe("RUNNING");
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 0 });
    expect(await canonicalStatuses(fx)).toEqual([]);
  });

  it("EXHAUSTED resolution budget after an ambiguous PUBLICATION: UNRESOLVED for this worker, while the durable truth is the single committed publication (no repeat, no release)", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    const f = faultyDeps(job.id, (n) => (n === 0 ? "PASS" : n === 1 ? "COMMIT_THEN_THROW" : "THROW_BEFORE"));
    expect(await drivePublication(f.deps, tokenOf(job), 0)).toEqual({ kind: "UNRESOLVED", reason: "PUBLICATION_COMMIT_OUTCOME_UNKNOWN" });
    expect(await canonicalStatuses(fx)).toEqual(["1:IN_REVIEW"]);
    await expectSettledOnce(fx, 5);
    expect((await fresh(job.id)).status).toBe("SUCCEEDED");
  });

  it("OWNERSHIP LOSS during resolution: another episode took the job after the ambiguous acquisition -> OWNERSHIP_LOST, no publication, no financial effect", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    const f = faultyDeps(
      job.id,
      (n) => (n === 0 ? "COMMIT_THEN_THROW" : "PASS"),
      async () => {
        await admin.generationJob.update({ where: { id: job.id }, data: { lockedBy: newEpisodeLockedBy("p22-other"), claimedAt: new Date(job.claimedAt!.getTime() + 5_000) } });
      },
    );
    const before = await ledgerOf(fx);
    const out = await drivePublication(f.deps, tokenOf(job), 0);
    // CONFIRMED ownership loss (durable evidence read under the job lock) is OWNERSHIP_LOST - never an anomaly / operator case.
    expect(out).toEqual({ kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" });
    // The replacement episode owns the job untouched; the previous episode wrote nothing further: no publication, no settlement, no termination.
    const after = await fresh(job.id);
    expect(after.status).toBe("RUNNING");
    expect(isEpisodeOwner(after.lockedBy)).toBe(true);
    expect(after.lockedBy).not.toBe(job.lockedBy);
    expect(after.claimedAt!.getTime()).toBe(job.claimedAt!.getTime() + 5_000);
    expect(await checkpointOf(job.id)).toMatchObject({ state: "PENDING_PUBLICATION", publishAttempts: 1, publishedAt: null, abandonedAt: null }); // only the committed acquisition
    expect((await checkpointOf(job.id)).resultJson).not.toBeNull();
    expect(f.transactions()).toBe(2); // the ambiguous acquisition and ONE observation: nothing else was attempted
    expect(await canonicalStatuses(fx)).toEqual([]);
    expect(await ledgerOf(fx)).toEqual(before);
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 0 });
  });

  it("ambiguous CHECKPOINT PERSISTENCE (committed, acknowledgement lost): resolved against the durable row - the provider ran exactly ONCE, one checkpoint, one canonical, one CHARGE; a confirmed ROLLBACK is retried with the SAME in-memory result (still one provider call)", { timeout: T }, async () => {
    for (const fault of ["COMMIT_THEN_THROW", "THROW_BEFORE"] as const) {
      const fx = await createFixture();
      const job = await claimAsEpisode((await createBriefJob(fx)).id);
      const generate = vi.spyOn(mockAiProvider, "generate");
      const f = faultyDeps(job.id, (n) => (n === 1 ? fault : "PASS")); // 0 = fenced inspection, 1 = the checkpoint persistence
      expect(await runCheckpointManagedBriefAnalysis(job, f.deps), fault).toEqual({ kind: "PUBLISHED" });
      expect(generate, fault).toHaveBeenCalledTimes(1);
      expect(await admin.briefAnalysisResultCheckpoint.count({ where: { jobId: job.id } }), fault).toBe(1);
      expect(await canonicalStatuses(fx), fault).toEqual(["1:IN_REVIEW"]);
      await expectSettledOnce(fx, "mock");
      generate.mockRestore();
    }
  });

  // ---- F41: Course-lock contention on the managed path ----------------------------------------------------------------------------------------
  it("F41: a Course lock held past the lock timeout never fails the paid result: the checkpoint and reservation are preserved, attempts are consumed and the episode is REQUEUED; a later episode publishes", { timeout: 90_000 }, async () => {
    const fx = await createFixture();
    const job = await claimAsEpisode((await createBriefJob(fx)).id);
    await persist(job);
    const c = session();
    const locked = new Gate();
    const release = new Gate();
    const holderDone = start(
      c.$transaction(
        async (tx) => {
          await lockCourseForWrite(tx, fx.courseId, fx.wsId);
          locked.open();
          await release.promise;
        },
        { timeout: 60_000, maxWait: 10_000 },
      ),
    );
    await locked.promise;
    const before = await ledgerOf(fx);
    const out = await drivePublication(fastDeps(job.id), tokenOf(job), 0);
    expect(out).toEqual({ kind: "REQUEUED" });
    const cp = await checkpointOf(job.id);
    expect(cp).toMatchObject({ state: "PENDING_PUBLICATION", publishAttempts: 3, lastErrorCode: "PUBLICATION_TRANSACTION_FAILED" });
    expect(cp.resultJson).not.toBeNull();
    expect((await fresh(job.id)).status).toBe("QUEUED");
    expect(await ledgerOf(fx)).toEqual(before); // no RELEASE, no CHARGE, reservation preserved
    expect(await canonicalStatuses(fx)).toEqual([]);

    release.open();
    await holderDone;
    await admin.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "nextPublishAt" = now() - interval '1 second' WHERE "jobId" = ${job.id}`;
    const generate = vi.spyOn(mockAiProvider, "generate");
    await runClaimedJob(await claimAsEpisode(job.id, { reclaim: true }));
    expect(generate).not.toHaveBeenCalled();
    expect((await fresh(job.id)).status).toBe("SUCCEEDED");
    expect((await ledgerOf(fx)).charge).toBe(1);
  });

  // ---- D11: bounded completion retries for the non-brief stages (real Course-lock contention) ---------------------------------------------------
  async function holdCourseLock(fx: Fx) {
    const c = session();
    const locked = new Gate();
    const release = new Gate();
    let pid = 0;
    const done = start(
      c.$transaction(
        async (tx) => {
          await lockCourseForWrite(tx, fx.courseId, fx.wsId);
          pid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
          locked.open();
          await release.promise;
        },
        { timeout: 90_000, maxWait: 10_000 },
      ),
    );
    await locked.promise;
    return { pid: () => pid, release: () => release.open(), done };
  }

  it("D11: a Course lock held past the 3 s lock timeout (but released within the retry budget) is survived: the provider ran ONCE, one strategy version, exactly one CHARGE (correct amount) and the contractual partial RELEASE only", { timeout: 90_000 }, async () => {
    const fx = await createFixture({ canonical: true });
    const job = await createJob(fx, "strategy");
    const holderLock = await holdCourseLock(fx);
    const generate = vi.spyOn(mockAiProvider, "generate");
    const op = start(runClaimedJob(await markRunning(job.id)));
    await waitForBlockedOn(holderLock.pid(), "completion vs Course holder");
    await sleepPoll(4_500); // the first attempt times out at ~3 s; a retry is then waiting when the lock is released
    holderLock.release();
    await holderLock.done;
    await op;
    expect(generate).toHaveBeenCalledTimes(1);
    expect((await fresh(job.id)).status).toBe("SUCCEEDED");
    expect(await admin.strategyVersion.count({ where: { courseId: fx.courseId } })).toBe(1);
    await expectSettledOnce(fx, "mock");
  });

  it("D11: contention that outlasts all six attempts fails the job with exactly one RELEASE, no CHARGE and no created output; the provider ran once", { timeout: 150_000 }, async () => {
    const fx = await createFixture({ canonical: true });
    const job = await createJob(fx, "strategy");
    const holderLock = await holdCourseLock(fx);
    const generate = vi.spyOn(mockAiProvider, "generate");
    await runClaimedJob(await markRunning(job.id)); // six ~3 s lock timeouts plus 0.5 / 1 / 2 / 4 / 8 s (+/-20 %) backoff
    holderLock.release();
    await holderLock.done;
    expect(generate).toHaveBeenCalledTimes(1);
    expect((await fresh(job.id)).status).toBe("FAILED");
    expect(await admin.strategyVersion.count({ where: { courseId: fx.courseId } })).toBe(0);
    expect(await ledgerOf(fx)).toMatchObject({ charge: 0, release: 1, reserved: 0, available: 1000 });
  });
});
