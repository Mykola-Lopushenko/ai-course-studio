import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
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

import { projectLiveIntake } from "@ai-course-builder/shared";
import { confirmCanonicalBrief, decideRecommendation, answerClarificationQuestion } from "../src/modules/canonicalBrief/canonicalBrief.service";
import { getCanonicalBriefFreshness } from "../src/modules/canonicalBrief/canonicalBrief.freshness";
import { adoptClaims, decideClaim } from "../src/modules/research/research.service";
import { createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";

/**
 * UX-3C.5A.4A.2b-Fix1 REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/
 * with the full migration history applied; the actual database name is verified after connecting. Fixtures are COMMITTED and removed by exact scope in afterAll.
 *
 * SYNCHRONIZATION: deterministic only. A "holder" transaction takes the REAL Course lock helper and pauses on a gate; "the service call is blocked on that lock" is
 * OBSERVED through pg_stat_activity on an independent probe session; polling observes, it never proves ordering. The only intrinsic wait is the 3 s lock_timeout test,
 * which is the feature under test.
 *
 * What these prove against real PostgreSQL (the fake DB cannot): F31 recommendation/clarification and F33 claim decisions are re-validated after the Course lock; F32 outline_module job creation re-checks the
 * Strategy under the lock; the Freshness read uses ONE REPEATABLE READ snapshot (a change committed after the first read is invisible to that observation, visible to the next) and writes nothing.
 * Lock-compatibility and isolation claims remain unverified until this suite is run.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4A.2b-Fix1", setup);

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

describe.skipIf(!setup.enabled)("UX-3C.5A.4A.2b-Fix1 F30-F34 + Freshness (real Postgres, prepared; not run by the implementer)", () => {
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
        console.error("a4a2bFix1 cleanup:", (e as Error).message.split("\n")[0]);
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

  interface Fx { userId: string; wsId: string; courseId: string; snapId: string; canonicalId: string }
  /** A COMPLETED course whose latest intake snapshot is IN SYNC with its live intake, with an APPROVED canonical analysed from that snapshot. */
  async function createFixture(o: { completed?: boolean } = {}): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `a4a2bfix1-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `a4a2bfix1-${n}` } });
    const course = await admin.course.create({
      data: { workspaceId: ws.id, title: "A4A2bFix1", language: "en", estimatedLengthHours: 10, destinationPlatform: "udemy", status: "IN_PROGRESS", intakeCompletedAt: o.completed === false ? null : new Date() },
    });
    scope.users.push(user.id);
    scope.workspaces.push(ws.id);
    scope.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    const live = projectLiveIntake(course);
    if (!live.ok) throw new Error("fixture: live intake unreadable");
    const snap = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: live.value as unknown as Prisma.InputJsonValue } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: snap.id, contentJson: {}, status: "APPROVED", confirmedAt: new Date() } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, snapId: snap.id, canonicalId: canonical.id };
  }
  /** A snapshot in sync with the course's CURRENT live intake. */
  async function addSyncedSnapshot(fx: Fx, version: number) {
    const course = await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } });
    const live = projectLiveIntake(course);
    if (!live.ok) throw new Error("fixture: live intake unreadable");
    return admin.courseBriefVersion.create({ data: { courseId: fx.courseId, version, dataJson: live.value as unknown as Prisma.InputJsonValue } });
  }
  async function addQuote(fx: Fx, stage = "brief_analysis") {
    return admin.generationQuote.create({ data: { workspaceId: fx.wsId, courseId: fx.courseId, stage, estimatedCredits: 1, costDriversJson: {}, expiresAt: new Date(Date.now() + 3_600_000) } });
  }
  async function addJob(fx: Fx, o: { status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED"; target?: string; basis?: string }) {
    const quote = await addQuote(fx);
    return admin.generationJob.create({
      data: {
        courseId: fx.courseId, userId: fx.userId, stage: "brief_analysis", quoteId: quote.id, idempotencyKey: `k-${randomUUID()}`, provider: "mock", model: "m", status: o.status,
        ...(o.target ? { targetType: "CanonicalBriefVersion", targetId: o.target } : {}),
        ...(o.basis ? { inputSnapshot: { stageInput: { basisBriefVersionId: o.basis } } } : {}),
      },
    });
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
  const SNAPSHOT_CHANGE = async (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0], fx: Fx, version: number) => {
    const course = await tx.course.findUniqueOrThrow({ where: { id: fx.courseId } });
    const live = projectLiveIntake(course);
    if (!live.ok) throw new Error("fixture: live intake unreadable");
    await tx.courseBriefVersion.create({ data: { courseId: fx.courseId, version, dataJson: live.value as unknown as Prisma.InputJsonValue } });
  };

  // ---- F30 -----------------------------------------------------------------------------------------------------------------------------------
  // CanonicalBriefVersion.basisBriefVersionId is NOT NULL in the schema and in the 3B migration, so a NULL basis cannot be persisted: the CANONICAL_BASIS_MISSING branch is a defensive
  // check covered by the unit tests only. The persistable invalid bases (another course's snapshot, an unreadable snapshot) are exercised here against real PostgreSQL.
  it("F30: confirm of a draft whose recorded basis is ANOTHER course's snapshot fails closed (CANONICAL_BASIS_INCOMPATIBLE); an UNREADABLE basis snapshot fails closed (CANONICAL_BASIS_UNREADABLE); nothing changes", { timeout: T }, async () => {
    const fx = await createFixture();
    const other = await createFixture();
    const foreign = await addDraft(fx, 2, { basis: other.snapId });
    const r1 = await settle(confirmCanonicalBrief(fx.wsId, fx.courseId, foreign.id, { expectedRevision: 1 }));
    expect(!r1.ok && r1.reason.errorCode).toBe("CANONICAL_BASIS_INCOMPATIBLE");
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED", "2:IN_REVIEW"]);
    await admin.canonicalBriefVersion.delete({ where: { id: foreign.id } });
    const draft = await addDraft(fx, 3);
    await admin.courseBriefVersion.update({ where: { id: fx.snapId }, data: { dataJson: { basics: "garbage" } } });
    const r2 = await settle(confirmCanonicalBrief(fx.wsId, fx.courseId, draft.id, { expectedRevision: 1 }));
    expect(!r2.ok && r2.reason.errorCode).toBe("CANONICAL_BASIS_UNREADABLE");
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED", "3:IN_REVIEW"]);
  });

  it("F30: research adoption whose current canonical records ANOTHER course's snapshot as its basis fails closed (CANONICAL_BASIS_INCOMPATIBLE); no canonical version, claim change or financial effect", { timeout: T }, async () => {
    const fx = await createFixture();
    const other = await createFixture();
    await admin.canonicalBriefVersion.update({ where: { id: fx.canonicalId }, data: { basisBriefVersionId: other.snapId } });
    const { run, claim } = await addRunWithClaim(fx);
    const before = await financialSnapshot(fx);
    const r = await settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]));
    expect(!r.ok && r.reason.errorCode).toBe("CANONICAL_BASIS_INCOMPATIBLE");
    expect(await canonicalStatuses(fx)).toEqual(["1:APPROVED"]);
    expect((await admin.researchRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("IN_REVIEW");
    expect(await financialSnapshot(fx)).toEqual(before);
  });

  // ---- F31 -----------------------------------------------------------------------------------------------------------------------------------
  it("F31: recommendation and clarification mutations wait behind a holder that saves a newer completed-intake snapshot, re-validate after the lock and are refused (CANONICAL_BASIS_OUTDATED); rows unchanged", { timeout: T }, async () => {
    const fx = await createFixture();
    const draft = await addDraft(fx, 2);
    const dec = await admin.recommendationDecision.create({ data: { canonicalBriefVersionId: draft.id, recommendationKey: "k", action: "PENDING" } });
    const q = await admin.clarificationQuestion.create({ data: { canonicalBriefVersionId: draft.id, question: "Q?" } });
    const h = holdLock(session(), fx, async (tx) => SNAPSHOT_CHANGE(tx, fx, 2));
    await h.locked;
    const op1 = start(settle(decideRecommendation(fx.wsId, fx.courseId, draft.id, dec.id, { expectedRevision: 1, action: "accepted" } as never)));
    const op2 = start(settle(answerClarificationQuestion(fx.wsId, fx.courseId, draft.id, q.id, { expectedRevision: 1, status: "answered", answerText: "a" } as never)));
    await waitForBlockedOn(await h.pid, "mutations vs intake save");
    h.release();
    await h.done;
    for (const r of [await op1, await op2]) expect(!r.ok && r.reason.errorCode).toBe("CANONICAL_BASIS_OUTDATED");
    expect((await admin.recommendationDecision.findUniqueOrThrow({ where: { id: dec.id } })).action).toBe("PENDING");
    expect((await admin.clarificationQuestion.findUniqueOrThrow({ where: { id: q.id } })).status).toBe("PENDING");
  });

  it("F31: on a current draft with a valid basis both mutations still succeed after waiting for the lock", { timeout: T }, async () => {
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

  // ---- F32 -----------------------------------------------------------------------------------------------------------------------------------
  async function outlineTree(fx: Fx) {
    const s1 = await addStrategy(fx, { status: "APPROVED" });
    await admin.course.update({ where: { id: fx.courseId }, data: { approvedStrategyVersionId: s1.id } });
    const outline = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, strategyVersionId: s1.id, version: 1, title: "T", status: "IN_REVIEW" } });
    const mod = await admin.module.create({ data: { courseId: fx.courseId, outlineVersionId: outline.id, order: 1, title: "M" } });
    return { s1, outline, mod };
  }

  it("F32: outline_module job creation waits behind a holder that replaces the approved Strategy and is refused (OUTLINE_STRATEGY_BASIS_INVALID) after the lock: no job, no reservation, no ledger entry", { timeout: T }, async () => {
    const fx = await createFixture();
    const t = await outlineTree(fx);
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "outline_module", { moduleId: t.mod.id });
    const h = holdLock(session(), fx, async (tx) => {
      const s2 = await tx.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, version: 2, strategyJson: {}, approvalStatus: "APPROVED" } });
      await tx.course.update({ where: { id: fx.courseId }, data: { approvedStrategyVersionId: s2.id } });
    });
    await h.locked;
    const before = await financialSnapshot(fx);
    const op = start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` })));
    await waitForBlockedOn(await h.pid, "outline_module job creation");
    h.release();
    await h.done;
    const r = await op;
    expect(!r.ok && r.reason.errorCode).toBe("OUTLINE_STRATEGY_BASIS_INVALID");
    expect(await financialSnapshot(fx)).toEqual(before);
  });

  it("F32: outline_module job creation against a still-valid Strategy succeeds after waiting for the lock", { timeout: T }, async () => {
    const fx = await createFixture();
    const t = await outlineTree(fx);
    const quote = await createGenerationQuote(fx.wsId, fx.courseId, "outline_module", { moduleId: t.mod.id });
    const h = holdLock(session(), fx);
    await h.locked;
    const op = start(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` }));
    await waitForBlockedOn(await h.pid, "outline_module job creation (valid)");
    h.release();
    await h.done;
    expect((await op).status).toBe("queued");
  });

  // ---- F33 -----------------------------------------------------------------------------------------------------------------------------------
  it("F33: a claim decision that waits behind an adoption that stales the run is refused (RESEARCH_RUN_STALE) after the lock; the claim is unchanged", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    await admin.claim.update({ where: { id: claim.id }, data: { reviewStatus: "pending" } });
    const h = holdLock(session(), fx, async (tx) => void (await tx.researchRun.update({ where: { id: run.id }, data: { status: "STALE" } })));
    await h.locked;
    const op = start(settle(decideClaim(fx.wsId, fx.courseId, run.id, claim.id, "ignored")));
    await waitForBlockedOn(await h.pid, "claim decision vs adoption");
    h.release();
    await h.done;
    const r = await op;
    expect(!r.ok && r.reason.errorCode).toBe("RESEARCH_RUN_STALE");
    expect((await admin.claim.findUniqueOrThrow({ where: { id: claim.id } })).reviewStatus).toBe("pending");
  });

  it("F33: concurrent claim decision and adoption serialize in either order without deadlock: adoption wins exactly one new canonical; the decision succeeds before it or is refused after it", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    const [decision, adoption] = await withTimeout(
      Promise.all([start(settle(decideClaim(fx.wsId, fx.courseId, run.id, claim.id, "adopted"))), start(settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id])))]),
      30_000,
      "claim decision + adoption (a hang means a lock-order cycle)",
    );
    expect(adoption.ok).toBe(true);
    if (!decision.ok) expect(decision.reason.errorCode).toBe("RESEARCH_RUN_STALE");
    expect(await canonicalStatuses(fx)).toEqual(["1:STALE", "2:APPROVED"]);
    expect((await admin.researchRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("STALE");
  });

  // ---- Freshness -----------------------------------------------------------------------------------------------------------------------------
  it("Freshness: a healthy course is FRESH with VERIFIED provenance and no job / snapshot identifier in the response", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await addJob(fx, { status: "SUCCEEDED", target: fx.canonicalId, basis: fx.snapId });
    const out = await getCanonicalBriefFreshness(fx.wsId, fx.courseId);
    expect(out).toMatchObject({ schemaVersion: 1, status: "FRESH", reasons: [], provenance: { status: "VERIFIED", unknownReason: null }, analysis: { activeJobCount: 0, publicationPending: false }, anomalies: [] });
    expect(out.currentCanonical?.id).toBe(fx.canonicalId);
    expect(JSON.stringify(out)).not.toContain(job.id);
    expect(JSON.stringify(out)).not.toContain(fx.snapId);
  });

  it("Freshness: ownership isolation (404), incomplete intake (409 INTAKE_NOT_COMPLETED), archived course stays readable", { timeout: T }, async () => {
    const fx = await createFixture();
    const other = await createFixture();
    const foreign = await settle(getCanonicalBriefFreshness(other.wsId, fx.courseId));
    expect(!foreign.ok && foreign.reason.status).toBe(404);
    const incomplete = await createFixture({ completed: false });
    const r = await settle(getCanonicalBriefFreshness(incomplete.wsId, incomplete.courseId));
    expect(!r.ok && r.reason.errorCode).toBe("INTAKE_NOT_COMPLETED");
    await admin.course.update({ where: { id: fx.courseId }, data: { archivedAt: new Date(), status: "ARCHIVED" } });
    expect((await getCanonicalBriefFreshness(fx.wsId, fx.courseId)).status).toBe("FRESH");
  });

  it("Freshness: live divergence, outdated basis, unreadable live intake, active / multiple jobs and a pending checkpoint map to the approved statuses and reasons", { timeout: T }, async () => {
    const fx = await createFixture();
    await addJob(fx, { status: "SUCCEEDED", target: fx.canonicalId, basis: fx.snapId });
    await admin.course.update({ where: { id: fx.courseId }, data: { title: "edited after the snapshot" } });
    expect(await getCanonicalBriefFreshness(fx.wsId, fx.courseId)).toMatchObject({ status: "STALE", reasons: ["INTAKE_DIVERGED"] });
    await addSyncedSnapshot(fx, 2);
    expect(await getCanonicalBriefFreshness(fx.wsId, fx.courseId)).toMatchObject({ status: "STALE", reasons: ["INTAKE_OUTDATED"] });
    const active = await addJob(fx, { status: "QUEUED" });
    const single = await getCanonicalBriefFreshness(fx.wsId, fx.courseId);
    expect(single.reasons).toEqual(["INTAKE_OUTDATED", "ANALYSIS_ACTIVE"]);
    expect(single).toMatchObject({ status: "STALE", analysis: { activeJobCount: 1 }, anomalies: [] });
    // R2-era fixture, current schema (UX-3C.5A.4B.4, migration 20261213200000_ux3c5a4b4_active_brief_analysis_job_unique): a SECOND active brief_analysis job for the same course is now REJECTED by the
    // partial unique index, so the database can no longer produce the "multiple active jobs" state. The index is exercised here and left untouched; the original job must be unchanged. The defensive
    // MULTIPLE_ACTIVE_ANALYSIS_JOBS classification stays covered by the pure evaluator unit tests (canonicalConsistency.a4a2bFix1.test.ts: "multiple active jobs ..." and "several active jobs ...").
    const activeBefore = await admin.generationJob.findUniqueOrThrow({ where: { id: active.id } });
    const second = await addJob(fx, { status: "RUNNING" }).then(() => null, (e: { code?: string; message?: string; meta?: unknown }) => e);
    expect(second?.code).toBe("P2002");
    expect(`${second?.message ?? ""} ${JSON.stringify(second?.meta ?? {})}`).toMatch(/courseId|active_brief_analysis_per_course/);
    expect(await admin.generationJob.findUniqueOrThrow({ where: { id: active.id } })).toEqual(activeBefore); // the accepted active job is untouched
    expect(await admin.generationJob.count({ where: { courseId: fx.courseId, stage: "brief_analysis", status: { in: ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"] } } })).toBe(1);
    expect(await getCanonicalBriefFreshness(fx.wsId, fx.courseId)).toMatchObject({ status: "STALE", analysis: { activeJobCount: 1 }, anomalies: [] }); // the rejected insert changed nothing
    await admin.course.update({ where: { id: fx.courseId }, data: { intakeDraft: "not-an-object" } });
    expect(await getCanonicalBriefFreshness(fx.wsId, fx.courseId)).toMatchObject({ status: "UNKNOWN", reasons: ["INTAKE_UNREADABLE", "ANALYSIS_ACTIVE"] });
  });

  it("Freshness: PENDING_PUBLICATION checkpoint -> UPDATING / PUBLICATION_PENDING; an ABANDONED checkpoint does not count; the research-adopted canonical (no producing job) is FRESH with PROVENANCE_UNKNOWN", { timeout: T }, async () => {
    const fx = await createFixture();
    const job = await addJob(fx, { status: "SUCCEEDED" }); // unrelated brief_analysis job that owns the checkpoint (it does not target the canonical)
    const cp = await admin.briefAnalysisResultCheckpoint.create({
      data: { jobId: job.id, schemaVersion: 1, resultJson: { recommendations: [], clarificationQuestions: [] }, actualCreditsUsed: 1, inputSnapshotSha256: "a".repeat(64), resultSha256: "b".repeat(64) },
    });
    expect(await getCanonicalBriefFreshness(fx.wsId, fx.courseId)).toMatchObject({ status: "UPDATING", reasons: ["PUBLICATION_PENDING", "PROVENANCE_UNKNOWN"], analysis: { publicationPending: true }, provenance: { unknownReason: "NOT_RECORDED" } });
    await admin.$executeRaw`UPDATE "BriefAnalysisResultCheckpoint" SET "state" = 'ABANDONED', "abandonedAt" = now() WHERE "id" = ${cp.id}`;
    expect(await getCanonicalBriefFreshness(fx.wsId, fx.courseId)).toMatchObject({ status: "FRESH", reasons: ["PROVENANCE_UNKNOWN"] });
  });

  it("Freshness: ONE REPEATABLE READ snapshot - a newer snapshot, a queued job and a newer draft committed after the first read are invisible to that observation and visible to the next", { timeout: T }, async () => {
    const fx = await createFixture();
    await addJob(fx, { status: "SUCCEEDED", target: fx.canonicalId, basis: fx.snapId });
    const first = await getCanonicalBriefFreshness(fx.wsId, fx.courseId, {
      hooks: {
        afterCourseRead: async () => {
          await addSyncedSnapshot(fx, 2);
          await addJob(fx, { status: "QUEUED" });
          await addDraft(fx, 2);
        },
      },
    });
    expect(first).toMatchObject({ status: "FRESH", reasons: [], analysis: { activeJobCount: 0 } });
    const second = await getCanonicalBriefFreshness(fx.wsId, fx.courseId);
    expect(second.reasons).toEqual(["INTAKE_OUTDATED", "ANALYSIS_ACTIVE", "DRAFT_PENDING"]);
    expect(second.status).toBe("STALE");
  });

  it("Freshness: the read is side-effect free - no row of any evidence table is added, changed or removed, and no financial entry is made", { timeout: T }, async () => {
    const fx = await createFixture();
    await addJob(fx, { status: "QUEUED" });
    const snap = async () => ({
      fin: await financialSnapshot(fx),
      canonicals: await admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } }),
      snaps: await admin.courseBriefVersion.findMany({ where: { courseId: fx.courseId } }),
      jobs: await admin.generationJob.findMany({ where: { courseId: fx.courseId }, orderBy: { id: "asc" } }),
      course: await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } }),
    });
    const before = await snap();
    await getCanonicalBriefFreshness(fx.wsId, fx.courseId);
    expect(await snap()).toEqual(before);
  });
});
