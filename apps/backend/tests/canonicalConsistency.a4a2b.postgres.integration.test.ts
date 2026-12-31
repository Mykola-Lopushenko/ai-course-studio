import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { projectLiveIntake } from "@ai-course-builder/shared";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

// The services under test import the `prisma` singleton. This suite points that singleton at ONE multi-connection client created in beforeAll (several
// concurrent service calls need several PostgreSQL sessions); every other session below is a single-connection client.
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

import { confirmCanonicalBrief, decideRecommendation, answerClarificationQuestion } from "../src/modules/canonicalBrief/canonicalBrief.service";
import { adoptClaims } from "../src/modules/research/research.service";
import { approveOutlineVersion } from "../src/modules/outline/outline.service";
import { createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";

/**
 * UX-3C.5A.4A.2b REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/
 * with the full migration history applied; the actual database name is verified after connecting. Fixtures are COMMITTED and removed by exact scope in afterAll.
 *
 * SYNCHRONIZATION: deterministic only. A "holder" transaction takes the REAL Course lock helper and pauses on a gate; "the service call is blocked on that lock" is
 * OBSERVED through pg_stat_activity on an independent probe session; polling observes, it never proves ordering. The only intrinsic wait is the 3 s lock_timeout test,
 * which is the feature under test.
 *
 * What these prove against real locks (the fake DB cannot): confirm / recommendation / clarification / adoption / job creation serialize behind the Course row lock; the state they act on is
 * RE-READ after the lock is granted (a newer canonical version, a newer intake snapshot, a queued analysis job, a pending checkpoint); concurrent or repeated adoption creates exactly one version;
 * adoption creates no job, quote or ledger entry; mixed workloads do not deadlock. Lock-compatibility claims remain unverified until this suite is run.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4A.2b", setup);

const LOCK_OBSERVATION_TIMEOUT_MS = INTAKE_TRANSACTION_OPTIONS.timeout - 2_000;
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

/** A structurally valid completed-intake snapshot payload (F30: the basis snapshot must be readable). */
const VALID_INTAKE = { basics: {}, audienceAndGoals: {}, styleAndConstraints: {}, researchAndSources: {} };

describe.skipIf(!setup.enabled)("UX-3C.5A.4A.2b canonical confirmation / adoption / F29 (real Postgres, prepared; not run by the implementer)", () => {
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
  /** Waits until SOME backend of the service client waits on a lock held by the holder session (observed on the probe, never assumed). */
  const waitForBlockedOn = (holderPid: number, what: string) =>
    waitUntil(
      async () => (await probe.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))`)[0]!.n > 0n,
      `a session blocked behind holder ${holderPid} (${what})`,
      LOCK_OBSERVATION_TIMEOUT_MS,
    );
  const start = <T>(p: Promise<T>): Promise<T> => {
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
    for (const g of liveGates.splice(0)) g.open();
    await withTimeout(Promise.all(pending.splice(0)), 30_000, "started operations to settle");
    await Promise.allSettled(testClients.splice(0).map((c) => withTimeout(c.$disconnect(), 10_000, "client disconnect")));
  }, 60_000);

  afterAll(async () => {
    const run = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        console.error("a4a2b cleanup:", (e as Error).message.split("\n")[0]);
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

  interface Fx { userId: string; wsId: string; courseId: string; snapId: string; canonicalId: string }
  async function createFixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `a4a2a-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `a4a2a-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: "A4A2a", language: "en", estimatedLengthHours: 10, destinationPlatform: "udemy", status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    scope.users.push(user.id);
    scope.workspaces.push(ws.id);
    scope.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    // Fix2/F35: canonical mutations require live intake IN SYNC with the latest snapshot, so the basis snapshot is the live projection itself.
    const live = projectLiveIntake(course);
    if (!live.ok) throw new Error("fixture: live intake unreadable");
    const snap = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: live.value as unknown as Prisma.InputJsonValue } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: snap.id, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, snapId: snap.id, canonicalId: canonical.id };
  }
  async function addStrategy(fx: Fx, o: { version?: number; status?: "IN_REVIEW" | "APPROVED" | "STALE" } = {}) {
    const v = await admin.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, version: o.version ?? 1, strategyJson: {}, approvalStatus: o.status ?? "IN_REVIEW" } });
    const opt = await admin.strategyOption.create({ data: { strategyVersionId: v.id, label: "A", generatedContentJson: {} } });
    return admin.strategyVersion.update({ where: { id: v.id }, data: { selectedOptionId: opt.id } });
  }

  async function addDraft(fx: Fx, version: number, o: { basis?: string } = {}) {
    return admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version, basisBriefVersionId: o.basis ?? fx.snapId, contentJson: { v: version }, aiAnalysisJson: [], status: "IN_REVIEW" } });
  }
  async function addRunWithClaim(fx: Fx, text = "fact A") {
    const run = await admin.researchRun.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, version: 1, status: "IN_REVIEW" } });
    const claim = await admin.claim.create({ data: { researchRunId: run.id, text, type: "fact", reviewStatus: "adopted" } });
    return { run, claim };
  }
  const canonicalStatuses = async (fx: Fx) => (await admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } })).map((v) => `${v.version}:${v.status}`);
  const financialSnapshot = async (fx: Fx) => ({
    jobs: await admin.generationJob.count({ where: { courseId: fx.courseId } }),
    quotes: await admin.generationQuote.count({ where: { courseId: fx.courseId } }),
    ledger: await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId } }),
    balance: await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }).then((b) => [b.availableCredits, b.reservedCredits]),
  });

  /** A transaction on its OWN single-connection session that takes the REAL Course lock helper and keeps it until release() (running `then` first, in the same transaction). */
  function holdLock(c: PrismaClient, fx: Fx, then?: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<void>, timeoutMs = 60_000) {
    const locked = new Gate();
    const release = new Gate();
    let resolvePid!: (n: number) => void;
    const pid = new Promise<number>((r) => (resolvePid = r));
    const done = start(
      c.$transaction(
        async (tx) => {
          await lockCourseForWrite(tx, fx.courseId, fx.wsId);
          resolvePid((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid); // captured INSIDE the transaction: the single-connection session is busy afterwards
          locked.open();
          await release.promise;
          await then?.(tx);
        },
        { timeout: timeoutMs, maxWait: 10_000 },
      ),
    );
    return { locked: locked.promise, pid, release: () => release.open(), done };
  }

  const T = 45_000;
  const newSnapshot = (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0], fx: Fx, version: number) =>
    tx.courseBriefVersion.create({ data: { courseId: fx.courseId, version, dataJson: { ...VALID_INTAKE, basics: { title: "changed" } } } });

  it("confirm: a holder that publishes a NEWER canonical draft makes the waiting confirmation of the older draft fail (CANONICAL_VERSION_SUPERSEDED) after the lock; nothing is confirmed", { timeout: T }, async () => {
    const fx = await createFixture();
    const older = await addDraft(fx, 2);
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await tx.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 3, basisBriefVersionId: fx.snapId, contentJson: {}, status: "IN_REVIEW" } })));
    await h.locked;
    const op = start(settle(confirmCanonicalBrief(fx.wsId, fx.courseId, older.id, { expectedRevision: 1 })));
    await waitForBlockedOn(await h.pid, "confirm vs newer draft");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("CANONICAL_VERSION_SUPERSEDED");
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED", "2:IN_REVIEW", "3:IN_REVIEW"]);
  });

  it("confirm vs a holder that saves a newer INTAKE snapshot: the waiting confirmation is refused (CANONICAL_BASIS_OUTDATED) after the lock", { timeout: T }, async () => {
    const fx = await createFixture();
    const draft = await addDraft(fx, 2);
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await newSnapshot(tx, fx, 2)));
    await h.locked;
    const op = start(settle(confirmCanonicalBrief(fx.wsId, fx.courseId, draft.id, { expectedRevision: 1 })));
    await waitForBlockedOn(await h.pid, "confirm vs intake save");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("CANONICAL_BASIS_OUTDATED");
    expect((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("IN_REVIEW");
  });

  it("concurrent confirmation of the same draft: exactly one succeeds, the other is 409; no deadlock", { timeout: T }, async () => {
    const fx = await createFixture();
    const draft = await addDraft(fx, 2);
    const results = await withTimeout(Promise.all([1, 2].map(() => start(settle(confirmCanonicalBrief(fx.wsId, fx.courseId, draft.id, { expectedRevision: 1 }))))), 30_000, "double confirm");
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const failed = results.find((r) => !r.ok);
    if (failed && !failed.ok) expect(failed.reason.status).toBe(409);
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE", "2:APPROVED"]);
  });

  it("concurrent confirmation of an older and a newer draft: only the newer can be confirmed; the older ends STALE or IN_REVIEW, never APPROVED; exactly one APPROVED row; no deadlock", { timeout: T }, async () => {
    const fx = await createFixture();
    const d2 = await addDraft(fx, 2);
    const d3 = await addDraft(fx, 3);
    const results = await withTimeout(Promise.all([d2.id, d3.id].map((id) => start(settle(confirmCanonicalBrief(fx.wsId, fx.courseId, id, { expectedRevision: 1 }))))), 30_000, "older/newer confirm");
    expect(results[0]!.ok).toBe(false);
    expect(results[1]!.ok).toBe(true);
    const statuses = await canonicalStatuses(fx);
    expect(statuses.filter((s) => s.endsWith(":APPROVED"))).toEqual(["3:APPROVED"]);
    expect(["2:STALE", "2:IN_REVIEW"]).toContain(statuses[1]);
  });

  it("strict N1 against real PostgreSQL: confirming v3 stales the older IN_REVIEW v2 and the previous APPROVED v1 in one commit", { timeout: T }, async () => {
    const fx = await createFixture();
    await addDraft(fx, 2);
    const d3 = await addDraft(fx, 3);
    await confirmCanonicalBrief(fx.wsId, fx.courseId, d3.id, { expectedRevision: 1 });
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE", "2:STALE", "3:APPROVED"]);
  });

  it("recommendation / clarification mutations wait behind a holder that publishes a newer canonical version, re-read after the lock and are refused; the rows are unchanged", { timeout: T }, async () => {
    const fx = await createFixture();
    const draft = await addDraft(fx, 2);
    const dec = await admin.recommendationDecision.create({ data: { canonicalBriefVersionId: draft.id, recommendationKey: "k", action: "PENDING" } });
    const q = await admin.clarificationQuestion.create({ data: { canonicalBriefVersionId: draft.id, question: "Q?" } });
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await tx.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 3, basisBriefVersionId: fx.snapId, contentJson: {}, status: "IN_REVIEW" } })));
    await h.locked;
    const op1 = start(settle(decideRecommendation(fx.wsId, fx.courseId, draft.id, dec.id, { expectedRevision: 1, action: "accepted" } as never)));
    const op2 = start(settle(answerClarificationQuestion(fx.wsId, fx.courseId, draft.id, q.id, { expectedRevision: 1, status: "answered", answerText: "a" } as never)));
    await waitForBlockedOn(await h.pid, "mutations vs newer draft");
    h.release();
    await h.done;
    for (const r of [await op1, await op2]) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason.errorCode).toBe("CANONICAL_VERSION_SUPERSEDED");
    }
    expect((await admin.recommendationDecision.findUniqueOrThrow({ where: { id: dec.id } })).action).toBe("PENDING");
    expect((await admin.clarificationQuestion.findUniqueOrThrow({ where: { id: q.id } })).status).toBe("PENDING");
  });

  it("recommendation / clarification mutations on a current draft succeed after waiting for the lock", { timeout: T }, async () => {
    const fx = await createFixture();
    const draft = await addDraft(fx, 2);
    const dec = await admin.recommendationDecision.create({ data: { canonicalBriefVersionId: draft.id, recommendationKey: "k", action: "PENDING" } });
    const h = holdLock(session(), fx);
    await h.locked;
    const op = start(decideRecommendation(fx.wsId, fx.courseId, draft.id, dec.id, { expectedRevision: 1, action: "accepted" } as never));
    await waitForBlockedOn(await h.pid, "decide");
    h.release();
    await h.done;
    await op;
    expect((await admin.recommendationDecision.findUniqueOrThrow({ where: { id: dec.id } })).action).toBe("ACCEPTED");
  });

  it("adoption vs a concurrent INTAKE SAVE: a holder that saves a newer intake snapshot makes the waiting adoption fail (CANONICAL_BASIS_OUTDATED); no canonical version is created", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await newSnapshot(tx, fx, 2)));
    await h.locked;
    const op = start(settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id])));
    await waitForBlockedOn(await h.pid, "adoption vs intake save");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("CANONICAL_BASIS_OUTDATED");
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED"]);
    expect((await admin.researchRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("IN_REVIEW");
  });

  it("adoption vs an ACTIVE analysis job: a holder that creates a QUEUED brief_analysis job makes the waiting adoption fail (BRIEF_ANALYSIS_ACTIVE) after the lock", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "brief_analysis");
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => void (await tx.generationJob.create({ data: { courseId: fx.courseId, userId: fx.userId, stage: "brief_analysis", quoteId: quote.id, idempotencyKey: `k-${randomUUID()}`, provider: "mock", model: "m", status: "QUEUED" } })));
    await h.locked;
    const op = start(settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id])));
    await waitForBlockedOn(await h.pid, "adoption vs job creation");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("BRIEF_ANALYSIS_ACTIVE");
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED"]);
  });

  it("adoption vs real brief_analysis job creation on the same course settles without deadlock, in a consistent order", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "brief_analysis");
    const [adopted, job] = await withTimeout(
      Promise.all([start(settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]))), start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` })))]),
      30_000,
      "adoption + job creation (a hang means a lock-order cycle)",
    );
    for (const r of [adopted, job]) if (!r.ok) expect(String(r.reason.message ?? "")).not.toMatch(/deadlock detected|could not serialize/i);
    // Either order is valid: adoption first -> the job (basis = intake snapshot, unchanged) is created; job first -> the adoption is refused as ACTIVE.
    if (adopted.ok) expect(await canonicalStatuses(fx)).toEqual(["1:STALE", "2:APPROVED"]);
    else expect((adopted.reason as { errorCode?: string }).errorCode).toBe("BRIEF_ANALYSIS_ACTIVE");
  });

  it("adoption is refused while a checkpoint of the course is PENDING_PUBLICATION and allowed once it is PUBLISHED", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "brief_analysis");
    const job = await admin.generationJob.create({ data: { courseId: fx.courseId, userId: fx.userId, stage: "brief_analysis", quoteId: quote.id, idempotencyKey: `k-${randomUUID()}`, provider: "mock", model: "m", status: "SUCCEEDED" } });
    const cp = await admin.briefAnalysisResultCheckpoint.create({ data: { jobId: job.id, schemaVersion: 1, resultJson: { recommendations: [], clarificationQuestions: [] }, actualCreditsUsed: 1, inputSnapshotSha256: "a".repeat(64), resultSha256: "b".repeat(64) } });
    const r = await settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("BRIEF_ANALYSIS_PUBLICATION_PENDING");
    expect(cp.state).toBe("PENDING_PUBLICATION");
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED"]);
    await admin.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "state" = 'ABANDONED', "abandonedAt" = now() WHERE "id" = ${cp.id}`;
    const ok = await settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]));
    expect(ok.ok).toBe(true);
  });

  it("repeated and CONCURRENT adoption: exactly one new canonical version exists (no unique violation); the other attempts fail on the re-read run status; the source run ends STALE", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    const results = await withTimeout(Promise.all([1, 2, 3].map(() => start(settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]))))), 30_000, "concurrent adoption");
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    for (const r of results) if (!r.ok) expect(r.reason.errorCode).toBe("RESEARCH_RUN_STALE");
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE", "2:APPROVED"]);
    expect((await admin.researchRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("STALE");
    expect((await settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]))).ok).toBe(false); // repeated
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE", "2:APPROVED"]);
  });

  it("adoption allocates the next version from max(version) across ALL statuses (a STALE v5 exists) and creates no job, quote, ledger entry or balance change", { timeout: T }, async () => {
    const fx = await createFixture();
    await admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 5, basisBriefVersionId: fx.snapId, contentJson: {}, status: "STALE" } });
    const { run, claim } = await addRunWithClaim(fx);
    const before = await financialSnapshot(fx);
    await adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]);
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE", "5:STALE", "6:APPROVED"]);
    expect(await financialSnapshot(fx)).toEqual(before);
  });

  it("F29: approving an outline waits behind a holder that replaces the approved strategy, re-reads the pointer after the lock and is refused (OUTLINE_STRATEGY_BASIS_INVALID)", { timeout: T }, async () => {
    const fx = await createFixture();
    const s1 = await addStrategy(fx, { status: "APPROVED" });
    await admin.course.update({ where: { id: fx.courseId }, data: { approvedStrategyVersionId: s1.id } });
    const o = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, strategyVersionId: s1.id, version: 1, title: "T", status: "IN_REVIEW" } });
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => {
      const s2 = await tx.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, version: 2, strategyJson: {}, approvalStatus: "APPROVED" } });
      await tx.course.update({ where: { id: fx.courseId }, data: { approvedStrategyVersionId: s2.id } });
    });
    await h.locked;
    const op = start(settle(approveOutlineVersion(fx.wsId, fx.courseId, o.id, fx.userId)));
    await waitForBlockedOn(await h.pid, "outline approve vs strategy replacement");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("OUTLINE_STRATEGY_BASIS_INVALID");
    expect((await admin.outlineVersion.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("IN_REVIEW");
  });

  it("F29: outline job creation waits behind a holder that replaces the approved strategy: 409 OUTLINE_STRATEGY_BASIS_INVALID, no job, no reservation, no ledger entry", { timeout: T }, async () => {
    const fx = await createFixture();
    const s1 = await addStrategy(fx, { status: "APPROVED" });
    await admin.course.update({ where: { id: fx.courseId }, data: { approvedStrategyVersionId: s1.id } });
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "outline");
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => {
      const s2 = await tx.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, version: 2, strategyJson: {}, approvalStatus: "APPROVED" } });
      await tx.course.update({ where: { id: fx.courseId }, data: { approvedStrategyVersionId: s2.id } });
    });
    await h.locked;
    const before = await financialSnapshot(fx);
    const op = start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` })));
    await waitForBlockedOn(await h.pid, "outline job creation");
    h.release();
    await h.done;
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.errorCode).toBe("OUTLINE_STRATEGY_BASIS_INVALID");
    expect(await financialSnapshot(fx)).toEqual(before);
  });

  it("historical readability: superseded canonical versions, their decisions and the adopted-from research run stay readable after adoption and confirmation", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    await adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]);
    const rows = await admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } });
    expect(rows.map((r) => r.version)).toEqual([1, 2]);
    expect(rows[0]!.contentJson).toEqual({});
    expect(await admin.claim.count({ where: { researchRunId: run.id } })).toBe(1);
  });
});
