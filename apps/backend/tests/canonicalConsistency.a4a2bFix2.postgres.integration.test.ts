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
import { adoptClaims } from "../src/modules/research/research.service";
import { createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";

/**
 * UX-3C.5A.4A.2b-Fix2 REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/
 * with the full migration history applied; the actual database name is verified after connecting. Fixtures are COMMITTED and removed by exact scope in afterAll.
 *
 * SYNCHRONIZATION: deterministic only. A "holder" transaction takes the REAL Course lock helper and pauses on a gate; "the service call is blocked on that lock" is
 * OBSERVED through pg_stat_activity on an independent probe session; polling observes, it never proves ordering. The only intrinsic wait is the 3 s lock_timeout test,
 * which is the feature under test.
 *
 * What these prove against real PostgreSQL (the fake DB cannot): confirm / adoption / recommendation / clarification re-validate LIVE intake after the Course lock (an edit committed by a lock holder
 * is seen, not a stale pre-lock read); outline_module / outline_lesson job creation re-validates the OutlineVersion -> Module -> Lesson identity after the lock. Lock-compatibility claims remain
 * unverified until this suite is run.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4A.2b-Fix2", setup);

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

describe.skipIf(!setup.enabled)("UX-3C.5A.4A.2b-Fix2 F35 live-intake consistency + F36 regeneration target identity (real Postgres, prepared; not run by the implementer)", () => {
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
        console.error("a4a2bFix2 cleanup:", (e as Error).message.split("\n")[0]);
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
  async function addStrategy(fx: Fx, o: { version?: number; status?: "IN_REVIEW" | "APPROVED" | "STALE" } = {}) {
    const v = await admin.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, version: o.version ?? 1, strategyJson: {}, approvalStatus: o.status ?? "IN_REVIEW" } });
    const opt = await admin.strategyOption.create({ data: { strategyVersionId: v.id, label: "A", generatedContentJson: {} } });
    return admin.strategyVersion.update({ where: { id: v.id }, data: { selectedOptionId: opt.id } });
  }

  async function addDraft(fx: Fx, version: number, o: { basis?: string } = {}) {
    return admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version, basisBriefVersionId: o.basis ?? fx.snapId, contentJson: { v: version }, aiAnalysisJson: [], status: "IN_REVIEW" } });
  }
  async function addRunWithClaim(fx: Fx, text = "fact A") {
    // ResearchRun is unique on (courseId, version): allocate the next free version instead of assuming 1.
    const last = await admin.researchRun.aggregate({ where: { courseId: fx.courseId }, _max: { version: true } });
    const run = await admin.researchRun.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, version: (last._max.version ?? 0) + 1, status: "IN_REVIEW" } });
    const claim = await admin.claim.create({ data: { researchRunId: run.id, text, type: "fact", reviewStatus: "adopted" } });
    return { run, claim };
  }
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
  const world = async (fx: Fx) => ({
    canonicals: await admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } }),
    decisions: await admin.recommendationDecision.findMany({ where: { canonicalBriefVersion: { courseId: fx.courseId } }, orderBy: { id: "asc" } }),
    questions: await admin.clarificationQuestion.findMany({ where: { canonicalBriefVersion: { courseId: fx.courseId } }, orderBy: { id: "asc" } }),
    runs: await admin.researchRun.findMany({ where: { courseId: fx.courseId } }),
    claims: await admin.claim.findMany({ where: { researchRun: { courseId: fx.courseId } }, orderBy: { id: "asc" } }),
    fin: await financialSnapshot(fx),
  });

  // ---- F35 -----------------------------------------------------------------------------------------------------------------------------------
  async function prepareAll(fx: Fx) {
    const draft = await addDraft(fx, 2);
    const dec = await admin.recommendationDecision.create({ data: { canonicalBriefVersionId: draft.id, recommendationKey: "k", action: "PENDING" } });
    const q = await admin.clarificationQuestion.create({ data: { canonicalBriefVersionId: draft.id, question: "Q?" } });
    const { run, claim } = await addRunWithClaim(fx);
    return {
      draft,
      confirm: () => confirmCanonicalBrief(fx.wsId, fx.courseId, draft.id, { expectedRevision: 1 }),
      decide: () => decideRecommendation(fx.wsId, fx.courseId, draft.id, dec.id, { expectedRevision: 1, action: "accepted" } as never),
      answer: () => answerClarificationQuestion(fx.wsId, fx.courseId, draft.id, q.id, { expectedRevision: 1, status: "answered", answerText: "a" } as never),
      adopt: () => adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]),
    };
  }

  it("F35: live intake edited after the snapshot -> confirm, decide and answer are refused (INTAKE_RECONCILIATION_REQUIRED) and nothing is written", { timeout: T }, async () => {
    const fx = await createFixture();
    const ops = await prepareAll(fx);
    await admin.course.update({ where: { id: fx.courseId }, data: { title: "edited after the snapshot" } });
    const before = await world(fx);
    for (const op of [ops.confirm, ops.decide, ops.answer]) {
      const r = await settle(op());
      expect(!r.ok && r.reason.errorCode).toBe("INTAKE_RECONCILIATION_REQUIRED");
    }
    expect(await world(fx)).toEqual(before);
  });

  it("F35: research adoption with diverged live intake is refused (a canonical draft is not pending here) with no canonical version, no run / claim change and no financial effect", { timeout: T }, async () => {
    const fx = await createFixture();
    const { run, claim } = await addRunWithClaim(fx);
    await admin.course.update({ where: { id: fx.courseId }, data: { title: "edited after the snapshot" } });
    const before = await world(fx);
    const r = await settle(adoptClaims(fx.wsId, fx.courseId, run.id, [claim.id]));
    expect(!r.ok && r.reason.errorCode).toBe("INTAKE_RECONCILIATION_REQUIRED");
    expect(await world(fx)).toEqual(before);
  });

  it("F35: unreadable live intake is refused (INTAKE_LIVE_DATA_MALFORMED) for confirm, decide, answer and adoption, with no side effects", { timeout: T }, async () => {
    // Draft-bound mutations (confirm, decide, answer): a fixture with a canonical draft, recommendation and question.
    const fx = await createFixture();
    const ops = await prepareAll(fx);
    await admin.course.update({ where: { id: fx.courseId }, data: { intakeDraft: "not-an-object" } });
    const before = await world(fx);
    for (const op of [ops.confirm, ops.decide, ops.answer]) {
      const r = await settle(op());
      expect(!r.ok && r.reason.errorCode).toBe("INTAKE_LIVE_DATA_MALFORMED");
    }
    expect(await world(fx)).toEqual(before);

    // Research adoption: an INDEPENDENT fixture. prepareAll's IN_REVIEW draft is newer than the current canonical and (correctly) blocks adoption with CANONICAL_DRAFT_PENDING
    // before live intake is validated, so adoption needs its own course: current APPROVED canonical, valid basis, a run + claim built on it, and NO pending draft.
    const fa = await createFixture();
    const { run, claim } = await addRunWithClaim(fa);
    await admin.course.update({ where: { id: fa.courseId }, data: { intakeDraft: "not-an-object" } });
    const beforeAdopt = await world(fa);
    const adopt = await settle(adoptClaims(fa.wsId, fa.courseId, run.id, [claim.id]));
    expect(!adopt.ok && adopt.reason.errorCode).toBe("INTAKE_LIVE_DATA_MALFORMED");
    expect(await world(fa)).toEqual(beforeAdopt);
  });

  it("F35: a live edit committed by a Course-lock holder is seen after the lock: the waiting confirm / decide / answer are refused (INTAKE_RECONCILIATION_REQUIRED), rows unchanged", { timeout: T }, async () => {
    const fx = await createFixture();
    const ops = await prepareAll(fx);
    const before = await world(fx);
    const h = holdLock(session(), fx, async (tx) => void (await tx.course.update({ where: { id: fx.courseId }, data: { title: "edited by the holder" } })));
    await h.locked;
    const waiting = [start(settle(ops.confirm())), start(settle(ops.decide())), start(settle(ops.answer()))];
    await waitForBlockedOn(await h.pid, "canonical mutations vs live intake edit");
    h.release();
    await h.done;
    for (const r of await Promise.all(waiting)) expect(!r.ok && r.reason.errorCode).toBe("INTAKE_RECONCILIATION_REQUIRED");
    expect(await world(fx)).toEqual(before);
  });

  it("F35: with readable, in-sync live intake and a current basis the same operations still succeed after waiting for the lock", { timeout: T }, async () => {
    const fx = await createFixture();
    const ops = await prepareAll(fx);
    const h = holdLock(session(), fx);
    await h.locked;
    const op = start(ops.decide());
    await waitForBlockedOn(await h.pid, "decide (in sync)");
    h.release();
    await h.done;
    await op;
    expect((await admin.recommendationDecision.findFirstOrThrow({ where: { canonicalBriefVersionId: ops.draft.id } })).action).toBe("ACCEPTED");
  });

  // ---- F36 -----------------------------------------------------------------------------------------------------------------------------------
  async function outlineTree(fx: Fx) {
    const s1 = await addStrategy(fx, { status: "APPROVED" });
    await admin.course.update({ where: { id: fx.courseId }, data: { approvedStrategyVersionId: s1.id } });
    const outline = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, strategyVersionId: s1.id, version: 1, title: "T", status: "IN_REVIEW" } });
    const mod = await admin.module.create({ data: { courseId: fx.courseId, outlineVersionId: outline.id, order: 1, title: "M" } });
    const lesson = await admin.lesson.create({ data: { courseId: fx.courseId, moduleId: mod.id, order: 1, title: "L" } });
    return { s1, outline, mod, lesson };
  }
  const quoteOf = (fx: Fx, t: Awaited<ReturnType<typeof outlineTree>>, stage: "outline_module" | "outline_lesson") =>
    createGenerationQuote(fx.wsId, fx.courseId, stage, stage === "outline_module" ? { moduleId: t.mod.id } : { lessonId: t.lesson.id });
  const STAGES = ["outline_module", "outline_lesson"] as const;

  for (const stage of STAGES)
  it("F36: " + stage + " job creation waits behind a holder that creates a NEWER outline version and is refused (QUOTE_BASIS_SUPERSEDED) after the lock: no job, reservation or ledger entry", { timeout: T }, async () => {
    const fx = await createFixture();
    const t = await outlineTree(fx);
    const quote = await quoteOf(fx, t, stage);
    const h = holdLock(session(), fx, async (tx) => {
      await tx.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, strategyVersionId: t.s1.id, version: 2, title: "T2", status: "IN_REVIEW" } });
    });
    await h.locked;
    const before = await financialSnapshot(fx);
    const op = start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` })));
    await waitForBlockedOn(await h.pid, `${stage} job creation vs newer outline`);
    h.release();
    await h.done;
    const r = await op;
    expect(!r.ok && r.reason.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
    expect(await financialSnapshot(fx)).toEqual(before);
  });

  it("F36: outline_lesson job creation against the exact recorded identity succeeds after waiting for the lock; the quote recorded the outline version and the lesson's module", { timeout: T }, async () => {
    const fx = await createFixture();
    const t = await outlineTree(fx);
    const quote = await quoteOf(fx, t, "outline_lesson");
    const recorded = (await admin.generationQuote.findUniqueOrThrow({ where: { id: quote.id } })).costDriversJson as { stageInput: Record<string, unknown> };
    expect(recorded.stageInput.outlineVersionId).toBe(t.outline.id);
    expect(recorded.stageInput.moduleId).toBe(t.mod.id);
    const h = holdLock(session(), fx);
    await h.locked;
    const op = start(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` }));
    await waitForBlockedOn(await h.pid, "outline_lesson job creation (valid)");
    h.release();
    await h.done;
    expect((await op).status).toBe("queued");
  });

  it("F36: a lesson re-parented to a module of another outline version by a lock holder is refused (QUOTE_BASIS_SUPERSEDED)", { timeout: T }, async () => {
    const fx = await createFixture();
    const t = await outlineTree(fx);
    const quote = await quoteOf(fx, t, "outline_lesson");
    const h = holdLock(session(), fx, async (tx) => {
      const o2 = await tx.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.canonicalId, strategyVersionId: t.s1.id, version: 2, title: "T2", status: "IN_REVIEW" } });
      const m2 = await tx.module.create({ data: { courseId: fx.courseId, outlineVersionId: o2.id, order: 1, title: "M2" } });
      await tx.lesson.update({ where: { id: t.lesson.id }, data: { moduleId: m2.id } });
    });
    await h.locked;
    const op = start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.id, idempotencyKey: `k-${randomUUID()}` })));
    await waitForBlockedOn(await h.pid, "lesson re-parent");
    h.release();
    await h.done;
    const r = await op;
    expect(!r.ok && r.reason.errorCode).toBe("QUOTE_BASIS_SUPERSEDED");
  });
});
