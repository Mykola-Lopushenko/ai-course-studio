import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  assertConnectedToExpectedDb,
  createBaseFixture,
  dbError,
  dedicatedPgTestSetup,
  failVisiblyIfRejected,
  newSessionClient,
} from "./providerSpendPgTestKit";

// The default Prisma singleton must never be reachable from this suite: every call below passes an explicit session client.
vi.mock("../src/lib/prisma", () => ({
  prisma: new Proxy({}, { get: () => { throw new Error("the default Prisma singleton must not be used by this suite"); } }),
}));

import {
  buildPersistedIntakeDraft,
  completedIntakeRequestSchema,
  parseCompletedIntakeRevision,
  serializeCompletedIntakeSnapshot,
  type CompletedIntakeState,
} from "@ai-course-builder/shared";
import { getCourseDetailWithIntake, saveCompletedIntake, type CompletedIntakeTestHooks } from "../src/modules/courses/courses.completedIntake.service";
import { archiveCourse, completeCourseIntake, restoreCourse, updateCourseIntake } from "../src/modules/courses/courses.service";
import { INTAKE_TRANSACTION_OPTIONS, isLockTimeoutError, lockCourseForWrite, mapIntakeDbError } from "../src/modules/courses/courses.intakeLock";

/**
 * UX-3C.5A.3 REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED, exactly like the other committed-fixture suites (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback
 * database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ with the full migration history applied. The actual database name is verified after connecting.
 * Fixtures are COMMITTED (the concurrency scenarios need several independent sessions) and every row this run created is removed by exact id in afterAll.
 *
 * SYNCHRONIZATION: deterministic barriers only - a transaction is paused INSIDE its critical section (test seams CompletedIntakeTestHooks, or a holder
 * transaction that took the real lock helper), and "the other session is blocked on a lock" is OBSERVED through pg_stat_activity on an independent probe
 * session. Polling is bounded and only observes; no sleep is ever used as proof of ordering. The only intrinsic wait is the 3 s lock_timeout test, which is
 * the feature under test.
 *
 * Every client is a single-connection session (one pooled connection = one PostgreSQL backend). A session is never used for a second query while its own
 * interactive transaction is open.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.3", setup);

/** Every Gate ever created in the running test; afterEach opens them all, so no paused transaction can outlive a failed test. */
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
/**
 * The lock-observation deadline MUST stay below the interactive-transaction timeout used by the service (INTAKE_TRANSACTION_OPTIONS.timeout, 10 s).
 * A save paused inside its critical section is otherwise expired by Prisma (P2028) while the test is still polling, and its later continuation rejects
 * with "Transaction not found". A failed observation then reports the real problem (the other session never blocked) before the paused transaction expires.
 */
const LOCK_OBSERVATION_TIMEOUT_MS = INTAKE_TRANSACTION_OPTIONS.timeout - 2_000;
// This is a RELATIVE deadline: it makes a failed observation surface before a 10 s transaction normally expires. It does not guarantee a transaction can never expire.
/**
 * Cleanup bounds. A timeout here only STOPS WAITING; it never cancels the underlying operation (Promise.race has no cancellation, and Vitest's own hook timeout
 * is a Promise.race around the hook function, so an overrun hook keeps running in the background). The hook timeout must therefore exceed the sum of the internal
 * bounds, otherwise Vitest abandons the hook (default hookTimeout is 10 000 ms: vitest 2.1.9 resolveConfig) before the settlement report can be produced.
 */
const CLEANUP_SETTLE_TIMEOUT_MS = 30_000;
const CLEANUP_DISCONNECT_TIMEOUT_MS = 10_000;
const CLEANUP_HOOK_TIMEOUT_MS = 60_000;
const firstLine = (e: unknown): string => String((e as { message?: unknown } | null)?.message ?? e).split("\n")[0] ?? "";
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

function baseState(): CompletedIntakeState {
  return completedIntakeRequestSchema.parse({
    baseRevision: `v1.-.${"a".repeat(64)}`,
    mode: "save",
    state: {
      basics: { title: "API Basics", language: "en", estimatedLengthHours: 4, destinationPlatform: "udemy", destinationPlatformOther: null, format: null, description: "Intro to APIs" },
      audienceAndGoals: { targetAudience: "Junior developers", audienceExpertiseLevel: "beginner", learningOutcomes: ["Build a REST API", "Test it"], commercialGoal: null },
      styleAndConstraints: { teachingStyle: "Hands-on", constraints: null, prohibitedContent: null, knownCompetitors: [], userInstructions: null },
      researchAndSources: { includeMarketResearch: false, sourceLinks: ["https://example.com/a"], sourceNotes: null },
    },
  }).state;
}
function stateWith(mutate?: (s: CompletedIntakeState) => void): CompletedIntakeState {
  const s = JSON.parse(JSON.stringify(baseState())) as CompletedIntakeState;
  mutate?.(s);
  return s;
}
const titled = (title: string) => stateWith((s) => void (s.basics.title = title));

describe.skipIf(!setup.enabled)("UX-3C.5A.3 completed intake persistence (real Postgres, prepared; not run by the implementer)", () => {
  const persistent: PrismaClient[] = [];
  const testClients: PrismaClient[] = [];
  let admin: PrismaClient;
  let probe: PrismaClient;

  const created = {
    users: [] as string[],
    workspaces: [] as string[],
    courses: [] as string[],
    snapshots: [] as string[],
    canonicals: [] as string[],
    strategies: [] as string[],
    outlines: [] as string[],
    quotes: [] as string[],
    jobs: [] as string[],
    ledger: [] as string[],
    balances: [] as string[],
  };

  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    testClients.push(c);
    return c;
  };
  const pidOf = async (c: PrismaClient): Promise<number> => (await c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  const waitForLockWait = (pid: number, what: string) =>
    waitUntil(
      async () => (await probe.$queryRaw<{ t: string | null }[]>`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${pid}`)[0]?.t === "Lock",
      `session ${pid} blocked on a lock (${what})`,
      LOCK_OBSERVATION_TIMEOUT_MS,
    );

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    persistent.push(admin, probe);
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
  });

  interface StartedOperation {
    label: string;
    /** true once the TEST attached a consumer (await, then, catch, finally, Promise.all/allSettled, expect().rejects ...). */
    consumed: boolean;
    outcome?: { ok: true } | { ok: false; reason: unknown };
    /** Never rejects: settles when the operation has settled, whatever the outcome. The handler is attached IMMEDIATELY. */
    settled: Promise<void>;
  }
  const tracked: StartedOperation[] = [];
  /**
   * Registers a started operation and returns a thenable for the TEST to consume. It is the original operation's outcome - nothing is swallowed - plus a
   * record of whether the test ever looked at it. afterEach then fails the test for an operation that REJECTED and was NEVER consumed (unexpected / unobserved
   * failure), while a rejection the test consumed (an assertion such as expect(op).rejects..., or an awaited failure) is the test's own business.
   * A custom thenable is used on purpose: awaiting a native Promise does not call an overridden .then, so consumption could not be observed on one.
   */
  const track = <T>(op: Promise<T>, label = "operation"): Promise<T> => {
    const entry: StartedOperation = { label: `${label} #${tracked.length + 1}`, consumed: false, settled: Promise.resolve() };
    entry.settled = op.then(
      () => void (entry.outcome = { ok: true }),
      (reason: unknown) => void (entry.outcome = { ok: false, reason }),
    );
    tracked.push(entry);
    const view = {
      then: (onFulfilled?: unknown, onRejected?: unknown) => {
        entry.consumed = true;
        return op.then(onFulfilled as never, onRejected as never);
      },
      catch: (onRejected?: unknown) => {
        entry.consumed = true;
        return op.catch(onRejected as never);
      },
      finally: (onFinally?: unknown) => {
        entry.consumed = true;
        return op.finally(onFinally as never);
      },
      [Symbol.toStringTag]: "Promise",
    };
    return view as unknown as Promise<T>;
  };
  /**
   * Prisma's PrismaPromise is LAZY: it dispatches its query only when .then/.catch/.finally is called (runtime/library.js, the promise factory: the request
   * function runs inside i(), which only then/catch/finally/requestTransaction call). A bare `client.model.update(...)` that is merely awaited later never
   * reaches PostgreSQL while a test polls for it to block. dispatch() starts the query NOW and returns a tracked operation.
   */
  const dispatch = <T>(op: PromiseLike<T>, label = "dispatched query"): Promise<T> =>
    track(
      new Promise<T>((resolve, reject) => {
        op.then(resolve, reject);
      }),
      label,
    );

  afterEach(async () => {
    for (const gate of liveGates.splice(0)) gate.open(); // release every barrier, whatever happened in the test
    const ops = tracked.splice(0);
    const problems: string[] = [];
    try {
      await withTimeout(Promise.all(ops.map((o) => o.settled)), CLEANUP_SETTLE_TIMEOUT_MS, "started operations to settle");
    } catch {
      const pending = ops.filter((o) => o.outcome === undefined).map((o) => o.label);
      problems.push(
        `${pending.length} started operation(s) had not settled after ${CLEANUP_SETTLE_TIMEOUT_MS} ms and were NOT cancelled (the timeout only stops waiting; they may still hold a transaction or lock): ${pending.join(", ")}`,
      );
    }
    for (const o of ops) {
      if (o.outcome && !o.outcome.ok && !o.consumed) problems.push(`${o.label} rejected and the test never consumed it (unexpected rejection): ${firstLine(o.outcome.reason)}`);
    }
    // Disconnect is ALWAYS attempted, and its failure is a reported problem rather than an ignored result.
    const closing = testClients.splice(0);
    const disconnects = await Promise.allSettled(closing.map((c) => withTimeout(c.$disconnect(), CLEANUP_DISCONNECT_TIMEOUT_MS, "client disconnect")));
    disconnects.forEach((r, i) => {
      if (r.status === "rejected") problems.push(`session client #${i} did not disconnect cleanly: ${firstLine(r.reason)}`);
    });
    // Thrown from the hook: Vitest records it as an ADDITIONAL error of the test (failTask appends to result.errors), so an original test failure is preserved.
    if (problems.length > 0) throw new Error(`UX-3C.5A.3 PG test cleanup found ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  }, CLEANUP_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    const problems: string[] = [];
    const run = async (label: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        problems.push(`${label}: ${(e as Error).message.split("\n")[0]}`);
      }
    };
    const inList = (ids: string[]) => ({ in: ids });
    await run("ledger", () => admin.creditLedgerEntry.deleteMany({ where: { id: inList(created.ledger) } }));
    await run("jobs", () => admin.generationJob.deleteMany({ where: { id: inList(created.jobs) } }));
    await run("quotes", () => admin.generationQuote.deleteMany({ where: { id: inList(created.quotes) } }));
    await run("balances", () => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: inList(created.balances) } }));
    await run("course pointers", () => admin.course.updateMany({ where: { id: inList(created.courses) }, data: { approvedStrategyVersionId: null, approvedOutlineVersionId: null } }));
    await run("outlines", () => admin.outlineVersion.deleteMany({ where: { id: inList(created.outlines) } }));
    await run("strategies", () => admin.strategyVersion.deleteMany({ where: { id: inList(created.strategies) } }));
    await run("canonicals", () => admin.canonicalBriefVersion.deleteMany({ where: { id: inList(created.canonicals) } }));
    await run("snapshots", () => admin.courseBriefVersion.deleteMany({ where: { courseId: inList(created.courses) } }));
    await run("courses", () => admin.course.deleteMany({ where: { id: inList(created.courses) } }));
    await run("workspaces", () => admin.workspace.deleteMany({ where: { id: inList(created.workspaces) } }));
    await run("users", () => admin.user.deleteMany({ where: { id: inList(created.users) } }));
    const finalDisconnects = await Promise.allSettled([...testClients.splice(0), ...persistent].map((c) => withTimeout(c.$disconnect(), CLEANUP_DISCONNECT_TIMEOUT_MS, "client disconnect")));
    finalDisconnects.forEach((r, i) => {
      if (r.status === "rejected") problems.push(`client #${i} did not disconnect cleanly: ${firstLine(r.reason)}`);
    });
    if (problems.length > 0) throw new Error(`afterAll cleanup problems: ${problems.join("; ")}`);
  }, CLEANUP_HOOK_TIMEOUT_MS);

  interface Fx {
    userId: string;
    wsId: string;
    courseId: string;
    snapId: string | null;
  }
  async function createFixture(o: { snapshot?: boolean; archived?: boolean; completed?: boolean } = {}): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const state = baseState();
    const user = await admin.user.create({ data: { email: `a3-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `a3-${n}` } });
    const course = await admin.course.create({
      data: {
        workspaceId: ws.id,
        title: state.basics.title,
        language: state.basics.language,
        format: state.basics.format,
        description: state.basics.description,
        targetAudience: state.audienceAndGoals.targetAudience,
        estimatedLengthHours: state.basics.estimatedLengthHours,
        destinationPlatform: state.basics.destinationPlatform,
        intakeDraft: buildPersistedIntakeDraft(null, state) as Prisma.InputJsonValue,
        intakeCompletedAt: o.completed === false ? null : new Date(),
        status: o.archived ? "ARCHIVED" : "IN_PROGRESS",
        archivedAt: o.archived ? new Date() : null,
      },
    });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    let snapId: string | null = null;
    if (o.snapshot !== false) {
      const snap = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: serializeCompletedIntakeSnapshot(state) as Prisma.InputJsonValue } });
      created.snapshots.push(snap.id);
      snapId = snap.id;
    }
    return { userId: user.id, wsId: ws.id, courseId: course.id, snapId };
  }

  const detailOf = (c: PrismaClient, fx: Fx) => getCourseDetailWithIntake(fx.wsId, fx.courseId, { db: c });
  const revisionOf = async (c: PrismaClient, fx: Fx): Promise<string> => {
    const meta = (await detailOf(c, fx)).intake;
    if (!meta || meta.revision === null) throw new Error("fixture has no revision");
    return meta.revision;
  };
  const doSave = (c: PrismaClient, fx: Fx, baseRevision: string, state: CompletedIntakeState, mode: "save" | "reconcile" = "save", hooks?: CompletedIntakeTestHooks) =>
    track(saveCompletedIntake({ workspaceId: fx.wsId, courseId: fx.courseId, request: completedIntakeRequestSchema.parse({ baseRevision, mode, state }), db: c, hooks }));
  const snapshotVersions = async (fx: Fx) => (await admin.courseBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } })).map((s) => s.version);
  const courseRow = (fx: Fx) => admin.course.findUniqueOrThrow({ where: { id: fx.courseId } });

  /** Starts `holder` as a transaction that takes the REAL lock helper and keeps the lock until release() is called. */
  function holdLock(c: PrismaClient, fx: Fx, o: { forUpdate?: boolean; then?: (tx: Prisma.TransactionClient) => Promise<void> } = {}) {
    const locked = new Gate();
    const release = new Gate();
    const rawDone = c.$transaction(
      async (tx) => {
        if (o.forUpdate) await tx.$queryRaw`SELECT id FROM "Course" WHERE id = ${fx.courseId} FOR UPDATE`;
        else await lockCourseForWrite(tx, fx.courseId, fx.wsId);
        locked.open();
        await release.promise;
        await o.then?.(tx);
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    const done = track(rawDone, "holder transaction");
    return { locked: locked.promise, release: () => release.open(), done };
  }
  /** Starts a save that pauses INSIDE its critical section (lock held) until release() is called. */
  function pausedSave(c: PrismaClient, fx: Fx, baseRevision: string, state: CompletedIntakeState, mode: "save" | "reconcile" = "save") {
    const locked = new Gate();
    const release = new Gate();
    const result = doSave(c, fx, baseRevision, state, mode, {
      afterLock: async () => {
        locked.open();
        await release.promise;
      },
    });
    return { locked: locked.promise, release: () => release.open(), result };
  }

  const OPTS = { timeout: 90_000 };

  // -------------------------------------------------------------------------------------------------------------------------------------------
  it("1. two concurrent meaningful saves from the same revision: exactly one wins, the other gets a stale conflict, no lost update, one new snapshot", OPTS, async () => {
    const fx = await createFixture();
    const [sA, sB] = [session(), session()];
    const pidB = await pidOf(sB);
    const r0 = await revisionOf(sA, fx);
    const a = pausedSave(sA, fx, r0, titled("Writer A"));
    await a.locked;
    const b = doSave(sB, fx, r0, titled("Writer B"));
    try {
      await waitForLockWait(pidB, "B waits for A's Course lock");
    } finally {
      a.release();
    }
    const [ra, rb] = await Promise.allSettled([a.result, b]);
    expect(ra.status).toBe("fulfilled");
    expect(rb).toMatchObject({ status: "rejected", reason: { status: 409, errorCode: "INTAKE_REVISION_CONFLICT" } });
    expect((await courseRow(fx)).title).toBe("Writer A");
    expect(await snapshotVersions(fx)).toEqual([1, 2]);
  });

  it("2. two concurrent IDENTICAL saves: one saved, the other unchanged, exactly one new snapshot", OPTS, async () => {
    const fx = await createFixture();
    const [sA, sB] = [session(), session()];
    const pidB = await pidOf(sB);
    const r0 = await revisionOf(sA, fx);
    const a = pausedSave(sA, fx, r0, titled("Same"));
    await a.locked;
    const b = doSave(sB, fx, r0, titled("Same"));
    try {
      await waitForLockWait(pidB, "B waits");
    } finally {
      a.release();
    }
    const [ra, rb] = await Promise.all([a.result, b]);
    expect(ra.outcome).toBe("saved");
    expect(rb.outcome).toBe("unchanged");
    expect(rb.intake.revision).toBe(ra.intake.revision);
    expect(await snapshotVersions(fx)).toEqual([1, 2]);
  });

  it("3. concurrent reconciliation: one reconciles, the other is a stale conflict, exactly one new snapshot", OPTS, async () => {
    const fx = await createFixture();
    await admin.course.update({ where: { id: fx.courseId }, data: { title: "Drifted live title" } });
    const [sA, sB] = [session(), session()];
    const pidB = await pidOf(sB);
    const r0 = await revisionOf(sA, fx);
    const live = titled("Drifted live title");
    const a = pausedSave(sA, fx, r0, live, "reconcile");
    await a.locked;
    const b = doSave(sB, fx, r0, live, "reconcile");
    try {
      await waitForLockWait(pidB, "B waits");
    } finally {
      a.release();
    }
    const [ra, rb] = await Promise.allSettled([a.result, b]);
    expect(ra).toMatchObject({ status: "fulfilled", value: { outcome: "reconciled" } });
    expect(rb).toMatchObject({ status: "rejected", reason: { errorCode: "INTAKE_REVISION_CONFLICT" } });
    expect(await snapshotVersions(fx)).toEqual([1, 2]);
  });

  it("4. save versus legacy PATCH (A6): the legacy PATCH waits for the lock and is then REFUSED for the completed course; the save survives and nothing diverges", OPTS, async () => {
    const fx = await createFixture();
    const [sA, sB] = [session(), session()];
    const pidB = await pidOf(sB);
    const r0 = await revisionOf(sA, fx);
    const a = pausedSave(sA, fx, r0, stateWith((s) => void (s.audienceAndGoals.learningOutcomes = ["Only this"])));
    await a.locked;
    const b = track(updateCourseIntake(fx.wsId, fx.courseId, { description: "Legacy description", intakeDraft: { researchAndSources: { sourceNotes: "legacy notes" } } }, sB));
    const bOutcome = expect(b).rejects.toMatchObject({ errorCode: "INTAKE_ALREADY_COMPLETED" });
    try {
      await waitForLockWait(pidB, "legacy PATCH waits");
    } finally {
      a.release();
    }
    await a.result;
    await bOutcome;
    const row = await courseRow(fx);
    const draft = row.intakeDraft as Record<string, Record<string, unknown>>;
    expect(draft.audienceAndGoals!.learningOutcomes).toEqual(["Only this"]);
    expect(draft.researchAndSources!.sourceNotes).not.toBe("legacy notes");
    expect(row.description).toBe("Intro to APIs");
    expect((await detailOf(admin, fx)).intake).toMatchObject({ syncState: "in_sync" });
  });

  it("5. save versus legacy complete (A6): the completion sees the saved state after the lock; an equivalent completion is a no-op replay (no new snapshot)", OPTS, async () => {
    const fx = await createFixture();
    const [sA, sB] = [session(), session()];
    const pidB = await pidOf(sB);
    const r0 = await revisionOf(sA, fx);
    const a = pausedSave(sA, fx, r0, titled("Saved first"));
    await a.locked;
    const b = track(completeCourseIntake(fx.wsId, fx.courseId, {}, sB));
    try {
      await waitForLockWait(pidB, "legacy complete waits");
    } finally {
      a.release();
    }
    const saved = await a.result;
    await b;
    expect(await snapshotVersions(fx)).toEqual([1, 2]);
    expect((await courseRow(fx)).title).toBe("Saved first");
    expect(await revisionOf(admin, fx)).toBe(saved.intake.revision);
  });

  it("6 + 12. concurrent EQUIVALENT initial completions (A6, H4-A): all succeed, exactly one snapshot, and a later replay rewrites nothing", OPTS, async () => {
    const fx = await createFixture({ completed: false, snapshot: false });
    const [sH, sA, sB, sC] = [session(), session(), session(), session()];
    const pids = await Promise.all([pidOf(sA), pidOf(sB), pidOf(sC)]);
    const h = holdLock(sH, fx);
    await h.locked;
    const calls = [sA, sB, sC].map((c) => track(completeCourseIntake(fx.wsId, fx.courseId, {}, c)));
    try {
      await Promise.all(pids.map((pid) => waitForLockWait(pid, "legacy complete waits")));
    } finally {
      h.release();
    }
    await h.done;
    await Promise.all(calls);
    expect(await snapshotVersions(fx)).toEqual([1]);
    const completed = await courseRow(fx);
    expect(completed.intakeCompletedAt).not.toBeNull();
    await completeCourseIntake(fx.wsId, fx.courseId, {}, session());
    expect(JSON.stringify(await courseRow(fx))).toBe(JSON.stringify(completed));
    expect(await snapshotVersions(fx)).toEqual([1]);
    expect((await detailOf(admin, fx)).intake).toMatchObject({ syncState: "in_sync" });
  });

  it("7. save versus archive: the archive (a single UPDATE) waits for the save and both effects survive", OPTS, async () => {
    const fx = await createFixture();
    const [sA, sB] = [session(), session()];
    const pidB = await pidOf(sB);
    const r0 = await revisionOf(sA, fx);
    const a = pausedSave(sA, fx, r0, titled("Saved before archive"));
    await a.locked;
    const b = dispatch(sB.course.update({ where: { id: fx.courseId }, data: { status: "ARCHIVED", archivedAt: new Date() } })); // started NOW; a bare PrismaPromise would stay idle
    try {
      await waitForLockWait(pidB, "archive waits");
    } finally {
      a.release();
    }
    await Promise.all([a.result, b]);
    const row = await courseRow(fx);
    expect(row.title).toBe("Saved before archive");
    expect(row.status).toBe("ARCHIVED");
    const r1 = await revisionOf(admin, fx);
    await expect(doSave(sA, fx, r1, titled("After archive"))).rejects.toMatchObject({ errorCode: "COURSE_ARCHIVED" });
  });

  it("8. save versus restore: restore decides its status from intakeCompletedAt read AFTER the lock (the corrected race)", OPTS, async () => {
    const fx = await createFixture({ archived: true, completed: false, snapshot: false });
    const [sH, sB] = [session(), session()];
    const pidB = await pidOf(sB);
    const h = holdLock(sH, fx, { then: async (tx) => void (await tx.course.update({ where: { id: fx.courseId }, data: { intakeCompletedAt: new Date() } })) });
    await h.locked;
    const b = track(restoreCourse(fx.wsId, fx.courseId, sB));
    try {
      await waitForLockWait(pidB, "restore waits");
    } finally {
      h.release();
    }
    await h.done;
    const restored = await b;
    expect(restored.status).toBe("IN_PROGRESS"); // a stale unlocked read would have produced DRAFT
    expect(restored.archivedAt).toBeNull();
  });

  it("9. save versus delete: a delete holding the lock makes a waiting save fail with 404; a delete waiting behind a save fails on the snapshot foreign key", OPTS, async () => {
    // (a) delete wins. A completed course WITHOUT dependent rows can really be deleted.
    const gone = await createFixture({ snapshot: false });
    const [sH, sA] = [session(), session()];
    const pidA = await pidOf(sA);
    const r0 = await revisionOf(admin, gone);
    const h = holdLock(sH, gone, { forUpdate: true, then: async (tx) => void (await tx.course.delete({ where: { id: gone.courseId } })) });
    await h.locked;
    const save = doSave(sA, gone, r0, titled("Too late"), "reconcile");
    try {
      await waitForLockWait(pidA, "save waits for the delete");
    } finally {
      h.release();
    }
    await h.done;
    await expect(save).rejects.toMatchObject({ status: 404 });
    // (b) the save wins; the delete then fails on CourseBriefVersion's foreign key (no cascade) and the course survives.
    const kept = await createFixture();
    const [sB, sC] = [session(), session()];
    const pidC = await pidOf(sC);
    const rk = await revisionOf(sB, kept);
    const a = pausedSave(sB, kept, rk, titled("Kept"));
    await a.locked;
    const del = dispatch(sC.course.delete({ where: { id: kept.courseId } })); // started NOW; a bare PrismaPromise would stay idle
    try {
      await waitForLockWait(pidC, "delete waits for the save");
    } finally {
      a.release();
    }
    await a.result;
    // The delete must fail on CourseBriefVersion_courseId_fkey (ON DELETE RESTRICT, init migration). Prisma reports a foreign-key violation as P2003.
    const deleteError = (await del.then(
      () => undefined,
      (e: unknown) => e,
    )) as { code?: string; message?: string; meta?: unknown } | undefined;
    expect(deleteError, "the delete must be rejected by the snapshot foreign key").toBeDefined();
    expect(deleteError!.code).toBe("P2003");
    expect(`${deleteError!.message ?? ""} ${JSON.stringify(deleteError!.meta ?? {})}`).toContain("CourseBriefVersion_courseId_fkey");
    expect((await courseRow(kept)).title).toBe("Kept");
  });

  it.each([
    ["10. strategy approval pointer", "strategy"],
    ["11. outline approval pointer", "outline"],
  ] as const)("%s update versus save: no deadlock, both writes survive, in both lock orders", OPTS, async (_name, kind) => {
    const fx = await createFixture();
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: 1, basisBriefVersionId: fx.snapId!, contentJson: {} } });
    created.canonicals.push(canonical.id);
    const stage =
      kind === "strategy"
        ? await admin.strategyVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: canonical.id, version: 1, strategyJson: {} } })
        : await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: canonical.id, version: 1, title: "Outline" } });
    (kind === "strategy" ? created.strategies : created.outlines).push(stage.id);
    /** Mirrors the approval writers: stage row first, THEN a plain Course UPDATE of the pointer column (FOR NO KEY UPDATE). */
    const approve = (c: PrismaClient, gate: Gate | null, started: Gate) =>
      c.$transaction(
        async (tx) => {
          if (kind === "strategy") await tx.strategyVersion.update({ where: { id: stage.id }, data: { approvalStatus: "APPROVED", approvedAt: new Date() } });
          else await tx.outlineVersion.update({ where: { id: stage.id }, data: { status: "APPROVED" } });
          started.open();
          if (gate) await gate.promise;
          await tx.course.update({ where: { id: fx.courseId }, data: kind === "strategy" ? { approvedStrategyVersionId: stage.id } : { approvedOutlineVersionId: stage.id } });
        },
        { timeout: 60_000 },
      );
    const pointer = async () => {
      const c = await courseRow(fx);
      return kind === "strategy" ? c.approvedStrategyVersionId : c.approvedOutlineVersionId;
    };

    // Order 1: the save holds the Course lock; the approval (stage row first, Course second) must wait on the save, not the reverse.
    {
      const [sA, sB] = [session(), session()];
      const pidB = await pidOf(sB);
      const r0 = await revisionOf(sA, fx);
      const a = pausedSave(sA, fx, r0, titled(`${kind} order 1`));
      await a.locked;
      const started = new Gate();
      const b = track(approve(sB, null, started));
      try {
        await started.promise;
        await waitForLockWait(pidB, "approval waits for the save's Course lock");
      } finally {
        a.release();
      }
      await Promise.all([a.result, b]);
      expect(await pointer()).toBe(stage.id);
      expect((await courseRow(fx)).title).toBe(`${kind} order 1`);
    }
    // Order 2: the approval holds the Course row (uncommitted pointer UPDATE); the save waits and then succeeds on the committed row.
    {
      await admin.course.update({ where: { id: fx.courseId }, data: kind === "strategy" ? { approvedStrategyVersionId: null } : { approvedOutlineVersionId: null } });
      const [sA, sB] = [session(), session()];
      const pidA = await pidOf(sA);
      const r1 = await revisionOf(sB, fx);
      const gate = new Gate();
      const holdsCourse = new Gate();
      const rawB = sB.$transaction(
        async (tx) => {
          await tx.course.update({ where: { id: fx.courseId }, data: kind === "strategy" ? { approvedStrategyVersionId: stage.id } : { approvedOutlineVersionId: stage.id } });
          holdsCourse.open();
          await gate.promise;
        },
        { timeout: 60_000 },
      );
      const b = track(rawB, "approval holding the Course row");
      await holdsCourse.promise;
      const a = doSave(sA, fx, r1, titled(`${kind} order 2`));
      try {
        await waitForLockWait(pidA, "save waits for the approval's Course row lock");
      } finally {
        gate.open();
      }
      const [ra] = await Promise.all([a, b]);
      expect(ra.outcome).toBe("saved");
      expect(await pointer()).toBe(stage.id);
      expect((await courseRow(fx)).title).toBe(`${kind} order 2`);
    }
  });

  it("13. foreign-key inserts are NOT blocked by FOR NO KEY UPDATE (and ARE blocked by FOR UPDATE, which proves the probe is sensitive)", OPTS, async () => {
    const fx = await createFixture();
    const [sH, sB] = [session(), session()];
    const pidB = await pidOf(sB);
    const insert = (version: number) =>
      dispatch(sB.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version, basisBriefVersionId: fx.snapId!, contentJson: {} } }).then((row) => {
        created.canonicals.push(row.id);
        return row;
      }));

    const noKey = holdLock(sH, fx);
    await noKey.locked;
    try {
      await withTimeout(insert(1), 8_000, "FK insert while FOR NO KEY UPDATE is held");
    } finally {
      noKey.release();
    }
    await noKey.done;

    const strong = holdLock(sH, fx, { forUpdate: true });
    await strong.locked;
    const blocked = insert(2);
    try {
      await waitForLockWait(pidB, "FK insert waits behind FOR UPDATE");
    } finally {
      strong.release();
    }
    await strong.done;
    await blocked;
  });

  it("14. a failure after the snapshot insert rolls the whole save back (no partial write)", OPTS, async () => {
    const fx = await createFixture();
    const sA = session();
    const r0 = await revisionOf(sA, fx);
    const failingDb = {
      $transaction: ((fn: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: unknown) =>
        sA.$transaction(
          (tx) =>
            fn(
              new Proxy(tx, {
                get(target, prop, receiver) {
                  if (prop === "course") {
                    return new Proxy(Reflect.get(target, prop, receiver) as object, {
                      get(c, m, r) {
                        if (m === "update") return async () => { throw new Error("injected failure after the snapshot insert"); };
                        return Reflect.get(c, m, r);
                      },
                    });
                  }
                  return Reflect.get(target, prop, receiver);
                },
              }),
            ),
          options as never,
        )) as unknown as PrismaClient["$transaction"],
    };
    await expect(
      track(saveCompletedIntake({ workspaceId: fx.wsId, courseId: fx.courseId, request: completedIntakeRequestSchema.parse({ baseRevision: r0, mode: "save", state: titled("Never persisted") }), db: failingDb }), "failing save"),
    ).rejects.toThrow(/injected failure/);
    expect(await snapshotVersions(fx)).toEqual([1]);
    expect((await courseRow(fx)).title).toBe("API Basics");
  });

  it("15. the transaction-local lock timeout fires (INTAKE_BUSY), writes nothing and does not leak into the session", OPTS, async () => {
    const fx = await createFixture();
    const [sH, sA] = [session(), session()];
    const r0 = await revisionOf(sA, fx);
    const h = holdLock(sH, fx);
    await h.locked;
    const started = Date.now();
    const outcome = await doSave(sA, fx, r0, titled("Blocked")).catch((e: unknown) => e);
    const elapsed = Date.now() - started;
    h.release();
    await h.done;
    expect(outcome).toMatchObject({ status: 503, errorCode: "INTAKE_BUSY" });
    expect(elapsed).toBeGreaterThanOrEqual(2_500);
    expect(elapsed).toBeLessThan(9_000);
    expect(await snapshotVersions(fx)).toEqual([1]);
    const setting = await sA.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`;
    expect(setting[0]!.lock_timeout).toBe("0");
  });

  it("16. Prisma's real lock-timeout error is recognized (SQLSTATE 55P03); transaction timeouts and deadlocks are NOT mapped to INTAKE_BUSY", OPTS, async () => {
    const fx = await createFixture();
    const [sH, sA] = [session(), session()];
    const h = holdLock(sH, fx);
    await h.locked;
    const timeoutError = await track(sA
      .$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT set_config('lock_timeout', '300ms', true)`;
          await tx.$queryRaw`SELECT id FROM "Course" WHERE id = ${fx.courseId} FOR NO KEY UPDATE`;
        },
        { timeout: 20_000 },
      )
      .catch((e: unknown) => e), "lock-timeout transaction");
    h.release();
    await h.done;
    expect(dbError(timeoutError).code).toBe("55P03");
    expect(isLockTimeoutError(timeoutError)).toBe(true);
    expect(mapIntakeDbError(timeoutError)).toMatchObject({ status: 503, errorCode: "INTAKE_BUSY" });

    const txTimeout = await track(sA
      .$transaction(async (tx) => void (await tx.$queryRaw`SELECT pg_sleep(1)`), { timeout: 200, maxWait: 5_000 })
      .catch((e: unknown) => e), "transaction-timeout transaction");
    expect((txTimeout as { code?: string }).code).toBe("P2028");
    expect(isLockTimeoutError(txTimeout)).toBe(false);
    expect(mapIntakeDbError(txTimeout)).toBe(txTimeout);
  });

  it("17. bounded deadlock handling: PostgreSQL aborts exactly one victim, which is not mapped to INTAKE_BUSY", OPTS, async () => {
    const [f1, f2] = [await createFixture(), await createFixture()];
    const [sA, sB] = [session(), session()];
    const aFirst = new Gate();
    const bFirst = new Gate();
    const lockRow = (tx: Prisma.TransactionClient, fx: Fx) => tx.$queryRaw`SELECT id FROM "Course" WHERE id = ${fx.courseId} FOR UPDATE`;
    const a = track(sA.$transaction(async (tx) => { await lockRow(tx, f1); aFirst.open(); await bFirst.promise; await lockRow(tx, f2); }, { timeout: 30_000 }), "deadlock transaction A");
    const b = track(sB.$transaction(async (tx) => { await lockRow(tx, f2); bFirst.open(); await aFirst.promise; await lockRow(tx, f1); }, { timeout: 30_000 }), "deadlock transaction B");
    const results = await withTimeout(Promise.allSettled([a, b]), 20_000, "deadlock resolution");
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(failed).toHaveLength(1);
    expect(["40P01", ""].includes(dbError(failed[0]!.reason).code) || (failed[0]!.reason as { code?: string }).code === "P2034").toBe(true);
    expect(isLockTimeoutError(failed[0]!.reason)).toBe(false);
    expect(mapIntakeDbError(failed[0]!.reason)).toBe(failed[0]!.reason);
  });

  it("18. the response is the writer's OWN committed result: (1) a writer that committed before the lock is validated against; (2) a writer that commits right after is not substituted", OPTS, async () => {
    // (1) B commits BEFORE A acquires its lock; A (stale) must be validated against B's committed state.
    const fx1 = await createFixture();
    const [sA, sB] = [session(), session()];
    const r0 = await revisionOf(sA, fx1);
    const aAtLock = new Gate();
    const bDone = new Gate();
    const a1 = doSave(sA, fx1, r0, titled("A (late)"), "save", {
      beforeLock: async () => {
        aAtLock.open();
        await bDone.promise;
      },
    });
    await aAtLock.promise;
    await doSave(sB, fx1, r0, titled("B (early)"));
    bDone.open();
    await expect(a1).rejects.toMatchObject({ errorCode: "INTAKE_REVISION_CONFLICT" });
    expect((await courseRow(fx1)).title).toBe("B (early)");

    // (2) A commits, THEN B commits another state before A's caller receives the result; A must still get A's own transaction result.
    const fx2 = await createFixture();
    const [sC, sD] = [session(), session()];
    const rA = await revisionOf(sC, fx2);
    let bResult: Awaited<ReturnType<typeof doSave>> | undefined;
    const aResult = await doSave(sC, fx2, rA, titled("A's state"), "save", {
      afterCommit: async () => {
        const rNow = await revisionOf(sD, fx2);
        bResult = await doSave(sD, fx2, rNow, titled("B's state"));
      },
    });
    expect(aResult.outcome).toBe("saved");
    expect(aResult.course.title).toBe("A's state");
    expect(aResult.intake.snapshot.version).toBe(2);
    expect(bResult?.outcome).toBe("saved");
    expect(bResult?.intake.snapshot.version).toBe(3);
    expect(aResult.intake.revision).not.toBe(bResult?.intake.revision);
    expect((await courseRow(fx2)).title).toBe("B's state");
    expect(await snapshotVersions(fx2)).toEqual([1, 2, 3]);
  });

  it("19. coherent GET: a save committing between the Course read and the snapshot read is invisible to that GET (REPEATABLE READ)", OPTS, async () => {
    const fx = await createFixture();
    const [sGet, sSave] = [session(), session()];
    const r0 = await revisionOf(sSave, fx);
    const read = await getCourseDetailWithIntake(fx.wsId, fx.courseId, {
      db: sGet,
      hooks: {
        afterCourseRead: async () => {
          await doSave(sSave, fx, r0, titled("Saved during the GET"));
        },
      },
    });
    expect(read.title).toBe("API Basics");
    expect(read.intake).toMatchObject({ syncState: "in_sync", snapshot: { version: 1 }, revision: r0 });
    const fresh = await detailOf(admin, fx);
    expect(fresh.title).toBe("Saved during the GET");
    expect(fresh.intake).toMatchObject({ syncState: "in_sync", snapshot: { version: 2 } });
  });

  it("20. stale revision after a meaningful save and a revert; a legacy PATCH can no longer alter it (A6)", OPTS, async () => {
    const fx = await createFixture();
    const sA = session();
    const r0 = await revisionOf(sA, fx);
    const r1 = (await doSave(sA, fx, r0, titled("Temporary"))).intake.revision;
    const r2 = (await doSave(sA, fx, r1, baseState())).intake.revision;
    expect(new Set([r0, r1, r2]).size).toBe(3); // identical content again, but the snapshot identity advanced
    await expect(doSave(sA, fx, r0, titled("Based on the very first load"))).rejects.toMatchObject({ errorCode: "INTAKE_REVISION_CONFLICT" });
    expect((await doSave(sA, fx, r0, baseState())).outcome).toBe("unchanged"); // ambiguous-ack semantics: the requested state is persisted

    // A6: the legacy PATCH is refused for a completed course, so it can no longer change the live data behind the revision.
    const before = await revisionOf(sA, fx);
    await expect(updateCourseIntake(fx.wsId, fx.courseId, { title: "Legacy temporary" }, sA)).rejects.toMatchObject({ errorCode: "INTAKE_ALREADY_COMPLETED" });
    expect(await revisionOf(sA, fx)).toBe(before);
  });

  /** The sha256 segment of a revision token (the normalized-content part), as opposed to its snapshot-identity segment. */
  const contentHashOf = (revision: string): string => {
    const parsed = parseCompletedIntakeRevision(revision);
    if (parsed.kind !== "v1") throw new Error("expected a v1 revision");
    return parsed.hash;
  };
  const snapshotIds = async (fx: Fx) => (await admin.courseBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } })).map((s) => s.id);

  it("20A. completed-save ABA protection: A -> B -> A advances the snapshot identity and revision every time; R1 never authorizes a different candidate", OPTS, async () => {
    const fx = await createFixture();
    const sA = session();
    const R1 = await revisionOf(sA, fx);
    const resB = await doSave(sA, fx, R1, titled("State B"));
    const R2 = resB.intake.revision;
    const resA = await doSave(sA, fx, R2, baseState());
    const R3 = resA.intake.revision;
    expect([resB.outcome, resA.outcome]).toEqual(["saved", "saved"]);
    expect([resB.intake.snapshot.version, resA.intake.snapshot.version]).toEqual([2, 3]);
    expect(new Set(await snapshotIds(fx)).size).toBe(3); // S1, S2, S3 distinct
    expect(new Set([R1, R2, R3]).size).toBe(3); // R1, R2, R3 distinct
    expect(contentHashOf(R3)).toBe(contentHashOf(R1)); // identical normalized content for the two A states ...
    expect(contentHashOf(R2)).not.toBe(contentHashOf(R1));
    expect(R3).not.toBe(R1); // ... but a different snapshot identity, so a different revision
    await expect(doSave(sA, fx, R1, titled("A different meaningful candidate"))).rejects.toMatchObject({ errorCode: "INTAKE_REVISION_CONFLICT" });
    await expect(doSave(sA, fx, R1, baseState(), "reconcile")).rejects.toMatchObject({ errorCode: "INTAKE_REVISION_CONFLICT" });
    expect(await snapshotVersions(fx)).toEqual([1, 2, 3]); // rejected requests created no snapshot
    expect((await courseRow(fx)).title).toBe("API Basics");
  });

  it("20B. approved stale-equal exception after A -> B -> A: the old R1 with candidate A is 'unchanged' and mutates nothing (it does not prove an earlier request committed)", OPTS, async () => {
    const fx = await createFixture();
    const sA = session();
    const R1 = await revisionOf(sA, fx);
    const R2 = (await doSave(sA, fx, R1, titled("State B"))).intake.revision;
    const R3 = (await doSave(sA, fx, R2, baseState())).intake.revision;
    const rowsBefore = JSON.stringify({ course: await courseRow(fx), snapshots: await admin.courseBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } }) });
    const res = await doSave(sA, fx, R1, baseState());
    expect(res.outcome).toBe("unchanged");
    expect(res.intake.revision).toBe(R3); // describes the CURRENT authoritative state, not the revision the caller sent
    expect(res.intake.revision).not.toBe(R1);
    expect(res.intake.snapshot.version).toBe(3);
    const rowsAfter = JSON.stringify({ course: await courseRow(fx), snapshots: await admin.courseBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } }) });
    expect(rowsAfter).toBe(rowsBefore); // no new snapshot, no timestamp change (updatedAt included), no data mutation
  });

  it("20C. (A6) the legacy PATCH ABA limitation is CLOSED: change and revert through PATCH are both refused, so the revision, data and snapshots never move", OPTS, async () => {
    const fx = await createFixture();
    const sA = session();
    const before = await revisionOf(sA, fx);
    const rowBefore = JSON.stringify(await courseRow(fx));
    await expect(updateCourseIntake(fx.wsId, fx.courseId, { title: "Legacy temporary" }, sA)).rejects.toMatchObject({ errorCode: "INTAKE_ALREADY_COMPLETED" });
    await expect(updateCourseIntake(fx.wsId, fx.courseId, { title: "API Basics" }, sA)).rejects.toMatchObject({ errorCode: "INTAKE_ALREADY_COMPLETED" });
    expect(await revisionOf(sA, fx)).toBe(before);
    expect(JSON.stringify(await courseRow(fx))).toBe(rowBefore);
    expect(await snapshotVersions(fx)).toEqual([1]);
  });

  it("20D. explicit reconciliation advances identity: divergent live data reconciled back to the snapshot values gets a NEW snapshot and revision, and its stale token cannot be reused", OPTS, async () => {
    const fx = await createFixture();
    const sA = session();
    const R0 = await revisionOf(sA, fx);
    await admin.course.update({ where: { id: fx.courseId }, data: { title: "Drift" } });
    const rDiverged = await revisionOf(sA, fx);
    expect((await detailOf(sA, fx)).intake).toMatchObject({ syncState: "diverged" });
    const res = await doSave(sA, fx, rDiverged, baseState(), "reconcile"); // back to the previous snapshot's values
    expect(res.outcome).toBe("reconciled");
    expect(res.intake.snapshot.version).toBe(2);
    expect(res.intake.revision).not.toBe(R0); // same content as R0, new snapshot identity
    expect(res.intake.revision).not.toBe(rDiverged);
    expect(contentHashOf(res.intake.revision)).toBe(contentHashOf(R0));
    expect((await courseRow(fx)).title).toBe("API Basics");
    await expect(doSave(sA, fx, rDiverged, baseState(), "reconcile")).rejects.toMatchObject({ errorCode: "INTAKE_REVISION_CONFLICT" });
    await expect(doSave(sA, fx, R0, baseState(), "reconcile")).rejects.toMatchObject({ errorCode: "INTAKE_REVISION_CONFLICT" });
    expect(await snapshotVersions(fx)).toEqual([1, 2]);
  });

  it("21. a stale reconciliation after a successful reconciliation is rejected and creates no duplicate snapshot", OPTS, async () => {
    const fx = await createFixture();
    await admin.course.update({ where: { id: fx.courseId }, data: { title: "Diverged" } });
    const sA = session();
    const r0 = await revisionOf(sA, fx);
    const live = titled("Diverged");
    expect((await doSave(sA, fx, r0, live, "reconcile")).outcome).toBe("reconciled");
    await expect(doSave(sA, fx, r0, live, "reconcile")).rejects.toMatchObject({ errorCode: "INTAKE_REVISION_CONFLICT" });
    expect(await snapshotVersions(fx)).toEqual([1, 2]);
  });

  it("22. financial non-interference: save, no-op, reconcile and rejected writes change no quote, job, balance, ledger entry, provider attempt or spend counter", OPTS, async () => {
    const fx = await createFixture();
    const base = await createBaseFixture(admin, { stage: "brief_analysis", userId: fx.userId, wsId: fx.wsId, courseId: fx.courseId, withReserve: true });
    created.quotes.push(base.quoteId);
    created.jobs.push(base.jobId);
    const ledger = await admin.creditLedgerEntry.findMany({ where: { jobId: base.jobId } });
    created.ledger.push(...ledger.map((l) => l.id));
    await admin.workspaceCreditBalance.create({ data: { workspaceId: fx.wsId, availableCredits: 100, reservedCredits: 1 } });
    created.balances.push(fx.wsId);

    const image = async () => {
      const where = { workspaceId: fx.wsId };
      const rows = {
        quotes: await admin.generationQuote.findMany({ where, orderBy: { id: "asc" } }),
        jobs: await admin.generationJob.findMany({ where: { courseId: fx.courseId }, orderBy: { id: "asc" } }),
        balances: await admin.workspaceCreditBalance.findMany({ where, orderBy: { workspaceId: "asc" } }),
        ledger: await admin.creditLedgerEntry.findMany({ where, orderBy: { id: "asc" } }),
        attempts: await admin.providerExecutionAttempt.findMany({ where, orderBy: { id: "asc" } }),
        counters: await admin.providerSpendCounter.findMany({ orderBy: { id: "asc" } }),
        gates: await admin.providerSendGate.findMany({ orderBy: { id: "asc" } }),
      };
      return JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    };
    const before = await image();
    expect(JSON.parse(before).jobs).toHaveLength(1);

    const sA = session();
    let rev = await revisionOf(sA, fx);
    rev = (await doSave(sA, fx, rev, titled("Money-free save"))).intake.revision; // saved
    expect((await doSave(sA, fx, rev, titled("Money-free save"))).outcome).toBe("unchanged"); // no-op
    await admin.course.update({ where: { id: fx.courseId }, data: { title: "Drift" } });
    rev = await revisionOf(sA, fx);
    expect((await doSave(sA, fx, rev, titled("Drift"), "reconcile")).outcome).toBe("reconciled"); // reconcile
    await expect(doSave(sA, fx, `v1.-.${"d".repeat(64)}`, titled("Stale"))).rejects.toMatchObject({ errorCode: "INTAKE_REVISION_CONFLICT" }); // rejected
    const current = await revisionOf(sA, fx);
    await expect(doSave(sA, fx, current, titled("Not in sync"), "reconcile")).rejects.toMatchObject({ errorCode: "INTAKE_NOT_DIVERGED" }); // rejected
    await detailOf(sA, fx); // coherent GET

    expect(await image()).toBe(before);
  });

  // -------------------------------------------------------------------------------------------------------------------------------------------
  // UX-3C.5A.6 (H4): legacy writers versus each other, archive and the revision-checked PUT. Ordering is deterministic: a holder transaction owns the
  // Course lock, each contender is started in turn and OBSERVED blocked (pg_stat_activity) before the next starts, then the holder releases; PostgreSQL
  // grants the queued lock requests in arrival order. No sleep proves any ordering.
  // -------------------------------------------------------------------------------------------------------------------------------------------
  const A6 = "A6 H4";

  /** Starts each contender in order, waiting until it is observed blocked on the Course lock before starting the next. */
  async function queueInOrder(fx: Fx, contenders: Array<{ label: string; start: (c: PrismaClient) => Promise<unknown> }>) {
    const holderSession = session();
    const h = holdLock(holderSession, fx);
    await h.locked;
    const started: Array<Promise<unknown>> = [];
    for (const contender of contenders) {
      const c = session();
      const pid = await pidOf(c);
      started.push(contender.start(c));
      await waitForLockWait(pid, `${contender.label} waits`);
    }
    h.release();
    await h.done;
    return started;
  }

  it(`${A6}-B. concurrent DIFFERING initial completions: exactly one wins, the loser conflicts, one snapshot`, OPTS, async () => {
    const fx = await createFixture({ completed: false, snapshot: false });
    const [first, second] = await queueInOrder(fx, [
      { label: "complete One", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, { description: "Winner" }, c), "complete One") },
      { label: "complete Two", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, { description: "Loser" }, c), "complete Two") },
    ]);
    const settled = await Promise.allSettled([first, second]);
    expect(settled[0]!.status).toBe("fulfilled");
    expect(settled[1]).toMatchObject({ status: "rejected", reason: { errorCode: "INTAKE_ALREADY_COMPLETED" } });
    expect(await snapshotVersions(fx)).toEqual([1]);
    expect((await courseRow(fx)).description).toBe("Winner");
  });

  it(`${A6}-C1. archive versus complete, ARCHIVE first: the completion is refused, nothing is written after the archive`, OPTS, async () => {
    const fx = await createFixture({ completed: false, snapshot: false });
    const [archived, completion] = await queueInOrder(fx, [
      { label: "archive", start: async (c) => track(archiveCourse(fx.wsId, fx.courseId, c), "archive") },
      { label: "complete", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, {}, c), "complete") },
    ]);
    await archived;
    await expect(completion).rejects.toMatchObject({ errorCode: "COURSE_ARCHIVED" });
    const row = await courseRow(fx);
    expect(row.intakeCompletedAt).toBeNull();
    expect(row.status).toBe("ARCHIVED");
    expect(await snapshotVersions(fx)).toEqual([]);
  });

  it(`${A6}-C2. archive versus complete, COMPLETE first: the completed data survives the later archive`, OPTS, async () => {
    const fx = await createFixture({ completed: false, snapshot: false });
    const [completion, archived] = await queueInOrder(fx, [
      { label: "complete", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, {}, c), "complete") },
      { label: "archive", start: async (c) => track(archiveCourse(fx.wsId, fx.courseId, c), "archive") },
    ]);
    await Promise.all([completion, archived]);
    const row = await courseRow(fx);
    expect(row.intakeCompletedAt).not.toBeNull();
    expect(row.status).toBe("ARCHIVED");
    expect(await snapshotVersions(fx)).toEqual([1]);
    await expect(completeCourseIntake(fx.wsId, fx.courseId, {}, session())).rejects.toMatchObject({ errorCode: "COURSE_ARCHIVED" });
  });

  it(`${A6}-D1. PATCH versus complete, PATCH first (incomplete course): onboarding semantics hold, the completion snapshots the patched data`, OPTS, async () => {
    const fx = await createFixture({ completed: false, snapshot: false });
    const [patched, completion] = await queueInOrder(fx, [
      { label: "patch", start: async (c) => track(updateCourseIntake(fx.wsId, fx.courseId, { description: "Patched first" }, c), "patch") },
      { label: "complete", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, {}, c), "complete") },
    ]);
    await Promise.all([patched, completion]);
    expect(await snapshotVersions(fx)).toEqual([1]);
    expect((await courseRow(fx)).description).toBe("Patched first");
    expect((await detailOf(admin, fx)).intake).toMatchObject({ syncState: "in_sync" });
  });

  it(`${A6}-D2. PATCH versus complete, COMPLETE first: the later PATCH is refused and introduces no divergence`, OPTS, async () => {
    const fx = await createFixture({ completed: false, snapshot: false });
    const [completion, patched] = await queueInOrder(fx, [
      { label: "complete", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, {}, c), "complete") },
      { label: "patch", start: async (c) => track(updateCourseIntake(fx.wsId, fx.courseId, { description: "Too late" }, c), "patch") },
    ]);
    await completion;
    await expect(patched).rejects.toMatchObject({ errorCode: "INTAKE_ALREADY_COMPLETED" });
    expect((await courseRow(fx)).description).toBe("Intro to APIs");
    expect((await detailOf(admin, fx)).intake).toMatchObject({ syncState: "in_sync" });
    expect(await snapshotVersions(fx)).toEqual([1]);
  });

  it(`${A6}-E1. legacy complete versus a revision-checked PUT, PUT first: the OLD completion payload cannot overwrite the newer revision`, OPTS, async () => {
    const fx = await createFixture();
    const sA = session();
    const r0 = await revisionOf(sA, fx);
    const [saved, equivalent, old] = await queueInOrder(fx, [
      { label: "PUT", start: async (c) => doSave(c, fx, r0, titled("Newer edit")) },
      { label: "equivalent complete", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, { title: "Newer edit" }, c), "equivalent complete") },
      { label: "old complete", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, { title: "API Basics" }, c), "old complete") },
    ]);
    const result = (await saved) as { intake: { revision: string } };
    await equivalent; // equivalent to the CURRENT state: a no-op replay
    await expect(old).rejects.toMatchObject({ errorCode: "INTAKE_ALREADY_COMPLETED" }); // differs from the newer state: conflict
    expect((await courseRow(fx)).title).toBe("Newer edit");
    expect(await snapshotVersions(fx)).toEqual([1, 2]);
    expect(await revisionOf(admin, fx)).toBe(result.intake.revision);
  });

  it(`${A6}-E2. legacy complete versus a revision-checked PUT, COMPLETE first: the equivalent replay is a no-op, so the PUT's revision is still current`, OPTS, async () => {
    const fx = await createFixture();
    const sA = session();
    const r0 = await revisionOf(sA, fx);
    const rowBefore = JSON.stringify(await courseRow(fx));
    const [replay, saved] = await queueInOrder(fx, [
      { label: "complete", start: async (c) => track(completeCourseIntake(fx.wsId, fx.courseId, {}, c), "complete") },
      { label: "PUT", start: async (c) => doSave(c, fx, r0, titled("After the replay")) },
    ]);
    await replay;
    expect((await saved) as { outcome: string }).toMatchObject({ outcome: "saved" });
    expect(JSON.stringify(rowBefore)).not.toBe(JSON.stringify(await courseRow(fx))); // only the PUT changed anything
    expect(await snapshotVersions(fx)).toEqual([1, 2]);
    expect((await courseRow(fx)).title).toBe("After the replay");
  });
});
