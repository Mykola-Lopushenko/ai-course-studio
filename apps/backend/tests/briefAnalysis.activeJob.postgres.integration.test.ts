import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dbError, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

/** The application services read the default Prisma singleton; it is routed PER ASYNC CALL CHAIN to an explicit single-connection session client (same technique as A.4B.2 / A.4B.3). */
const routing = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AsyncLocalStorage: ALS } = require("node:async_hooks") as typeof import("node:async_hooks");
  return new ALS<Record<string | symbol, unknown>>();
});
vi.mock("../src/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, key) => {
        const client = routing.getStore();
        if (!client) throw new Error("the default Prisma singleton must only be used inside as(client, ...)");
        const value = client[key];
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(client) : value;
      },
    },
  ),
}));

import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";
import { createGenerationJob } from "../src/modules/generation/generation.service";
import { ACTIVE_BRIEF_ANALYSIS_JOB_INDEX, isActiveBriefAnalysisIndexViolation } from "../src/modules/generation/briefAnalysisActiveJob";

/**
 * UX-3C.5A.4B.4 REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ with the FULL
 * migration history applied INCLUDING 20261213200000_ux3c5a4b4_active_brief_analysis_job_unique. Fixtures are committed and removed by exact id in afterAll. Nothing here drops, alters or
 * creates a shared database object: the duplicate-preflight test works on a session-private TEMP table that shadows "GenerationJob" for that one connection only.
 *
 * SYNCHRONIZATION RULES (as A.4B.3): (1) every session's backend PID is read BEFORE any transaction occupies that session's only connection; (2) blocking is OBSERVED on an independent
 * probe session (pg_stat_activity), never inferred from time; (3) every started operation gets its rejection handler at start (track) and ALL operations are settled, after every gate was
 * released, before fixtures are cleaned up and clients disconnect; (4) outcomes are classified (OK | CONFLICT | ACTIVE | LOCK_TIMEOUT | STATEMENT_TIMEOUT | POOL_TIMEOUT | DEADLOCK |
 * OTHER) - a merely blocked session proves nothing, and 40P01 always fails.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.4", setup);

const liveGates: Gate[] = [];
class Gate {
  readonly promise: Promise<void>;
  open!: () => void;
  constructor() {
    this.promise = new Promise<void>((resolve) => (this.open = resolve));
    liveGates.push(this);
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = INTAKE_TRANSACTION_OPTIONS.timeout - 2_000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}

type Outcome = "OK" | "CONFLICT" | "ACTIVE" | "LOCK_TIMEOUT" | "STATEMENT_TIMEOUT" | "POOL_TIMEOUT" | "DEADLOCK" | "OTHER";
function classify(e: unknown): Outcome {
  const { code, text } = dbError(e);
  const err = e as { code?: string; errorCode?: string; message?: string } | null;
  if (code === "40P01" || /deadlock detected/i.test(text) || err?.code === "P2034") return "DEADLOCK";
  if (err?.errorCode === "ACTIVE_JOB_EXISTS") return "ACTIVE";
  if (err?.errorCode === "IDEMPOTENCY_KEY_CONFLICT") return "CONFLICT";
  if (code === "55P03" || err?.errorCode === "INTAKE_BUSY") return "LOCK_TIMEOUT";
  if (code === "57014") return "STATEMENT_TIMEOUT";
  if (err?.code === "P2024" || /Timed out fetching a new connection/i.test(String(err?.message ?? ""))) return "POOL_TIMEOUT";
  return "OTHER";
}
const settle = async <T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; outcome: Outcome; error: unknown }> =>
  p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, outcome: classify(error), error }));

const BRIEF = "brief_analysis";
const GENERIC = "generic_infra_test_stage";
const ACTIVE_STATUSES = ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"] as const;
const TERMINAL_STATUSES = ["SUCCEEDED", "FAILED", "FAILED_VALIDATION", "CANCELLED"] as const;

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.4 active Brief Analysis job uniqueness (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = [];
  let admin: PrismaClient;
  let probe: PrismaClient;
  const created = { users: [] as string[], workspaces: [] as string[], courses: [] as string[] };
  const inflight: Promise<unknown>[] = [];
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.push(p.then(() => undefined, () => undefined));
    return p;
  };
  const start = <T>(fn: () => Promise<T>): Promise<T> => track(new Promise<T>((resolve, reject) => void fn().then(resolve, reject)));
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    clients.push(c);
    return c;
  };
  const as = <T>(client: PrismaClient, fn: () => Promise<T>): Promise<T> => routing.run(client as unknown as Record<string | symbol, unknown>, fn);
  /** MUST be awaited BEFORE the operation that will occupy this single-connection session starts. */
  const pidOf = async (c: PrismaClient): Promise<number> => (await c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  const isBlocked = async (pid: number) => (await probe.$queryRaw<{ t: string | null }[]>`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${pid}`)[0]?.t === "Lock";
  const waitBlocked = (pid: number, what: string) => waitUntil(() => isBlocked(pid), `session ${pid} blocked on a lock (${what})`);

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    clients.push(admin, probe);
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
  });
  afterEach(async () => {
    for (const g of liveGates.splice(0)) g.open();
    await Promise.allSettled(inflight.splice(0));
  });
  afterAll(async () => {
    const problems: string[] = [];
    const run = async (label: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        problems.push(`${label}: ${(e as Error).message.split("\n")[0]}`);
      }
    };
    const ids = { in: created.courses };
    await run("ledger", () => admin.creditLedgerEntry.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("jobs", () => admin.generationJob.deleteMany({ where: { courseId: ids } }));
    await run("quotes", () => admin.generationQuote.deleteMany({ where: { courseId: ids } }));
    await run("balances", () => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("snapshots", () => admin.courseBriefVersion.deleteMany({ where: { courseId: ids } }));
    await run("courses", () => admin.course.deleteMany({ where: { id: ids } }));
    await run("workspaces", () => admin.workspace.deleteMany({ where: { id: { in: created.workspaces } } }));
    await run("users", () => admin.user.deleteMany({ where: { id: { in: created.users } } }));
    const results = await Promise.allSettled(clients.map((c) => c.$disconnect()));
    results.forEach((r, i) => r.status === "rejected" && problems.push(`client #${i} did not disconnect cleanly`));
    if (problems.length > 0) throw new Error(`afterAll cleanup problems: ${problems.join("; ")}`);
  }, 60_000);

  interface Fx { userId: string; wsId: string; courseId: string; briefVersionId: string }
  async function fixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `a4b4-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `a4b4-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `a4b4-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    const bv = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    return { userId: user.id, wsId: ws.id, courseId: course.id, briefVersionId: bv.id };
  }
  const newQuote = (fx: Fx, stage = BRIEF) =>
    admin.generationQuote.create({
      data: {
        workspaceId: fx.wsId,
        courseId: fx.courseId,
        stage,
        estimatedCredits: 100,
        costDriversJson: {
          model: "flat-rate-v0",
          baseCredits: 100,
          ...(stage === BRIEF ? { stageInput: { basisBriefVersionId: fx.briefVersionId, sourceMaterialIds: [], sourceMaterials: [], seedPredecessor: null } } : {}),
        },
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
  const money = async (fx: Fx) => ({
    jobs: await admin.generationJob.count({ where: { courseId: fx.courseId } }),
    reserves: await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId, type: "RESERVE" } }),
    balance: await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }).then((b) => [b.availableCredits, b.reservedCredits]),
  });
  const jobFor = (fx: Fx, c: PrismaClient, quoteId: string, key: string) => start(() => as(c, () => createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId, idempotencyKey: key })));
  /** A direct insert that bypasses the application (and therefore the Course lock and the pre-check). */
  const rawJob = (db: Prisma.TransactionClient | PrismaClient, fx: Fx, quoteId: string, o: { stage?: string; status?: (typeof ACTIVE_STATUSES)[number] | (typeof TERMINAL_STATUSES)[number]; key?: string } = {}) =>
    db.generationJob.create({ data: { courseId: fx.courseId, userId: fx.userId, stage: o.stage ?? BRIEF, quoteId, idempotencyKey: o.key ?? randomUUID(), status: o.status ?? "QUEUED" } });
  const setStatus = (jobId: string, status: string) => admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "status" = '${status}'::"GenerationJobStatus" WHERE "id" = $1`, jobId);

  /** Holds the REAL Course lock until release(). */
  function holdCourseLock(c: PrismaClient, fx: Fx) {
    const locked = new Gate();
    const release = new Gate();
    const raw = track(
      c.$transaction(async (tx) => {
        await lockCourseForWrite(tx, fx.courseId, fx.wsId);
        locked.open();
        await release.promise;
      }, { timeout: 60_000, maxWait: 10_000 }),
    );
    const ready = Promise.race([locked.promise, raw.then(() => Promise.reject(new Error("holder ended before it held the Course lock")))]);
    return { locked: ready, release: () => release.open(), done: raw };
  }

  /**
   * A "rogue" writer: inserts an active brief_analysis job inside a transaction that does NOT take the Course lock, then holds it UNCOMMITTED until commit() / rollback().
   * It models any writer that bypasses the application's pre-check; the unique index is the only thing that can arbitrate against it.
   */
  function holdRogueInsert(c: PrismaClient, fx: Fx, quoteId: string) {
    const inserted = new Gate();
    const decision = new Gate();
    let rollback = false;
    const raw = track(
      c.$transaction(async (tx) => {
        await rawJob(tx, fx, quoteId, { key: `rogue-${randomUUID()}` });
        inserted.open();
        await decision.promise;
        if (rollback) throw new Error("rogue transaction rolled back on purpose");
      }, { timeout: 60_000, maxWait: 10_000 }),
    );
    const ready = Promise.race([inserted.promise, raw.then(() => Promise.reject(new Error("rogue writer ended before inserting")))]);
    return { inserted: ready, commit: () => decision.open(), rollback: () => { rollback = true; decision.open(); }, done: raw };
  }

  // ---------------------------------------------------------------- the index itself

  it("the migration created exactly the approved partial unique index (definition read back from pg_indexes), and the Slide Plan index is still present", async () => {
    const rows = await admin.$queryRaw<{ indexname: string; indexdef: string }[]>`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'GenerationJob' AND schemaname = current_schema()`;
    const def = rows.find((r) => r.indexname === ACTIVE_BRIEF_ANALYSIS_JOB_INDEX)?.indexdef ?? "";
    expect(def, "index missing: apply the A.4B.4 migration to the dedicated test database").not.toBe("");
    expect(def).toMatch(/CREATE UNIQUE INDEX/);
    expect(def).toMatch(/\("courseId"\)/);
    // PostgreSQL prints the predicate as `stage = 'brief_analysis'::text` (the cast is on the literal); older/other renderings cast the column: `(stage)::text = 'brief_analysis'::text`. Both pin the exact stage literal.
    expect(def, `index definition: ${def}`).toMatch(/\bstage\)?(::text)? = 'brief_analysis'(::text)?(\s|\)|$)/);
    for (const s of ACTIVE_STATUSES) expect(def).toContain(`'${s}'`);
    for (const s of TERMINAL_STATUSES) expect(def).not.toContain(`'${s}'`);
    expect(rows.map((r) => r.indexname)).toContain("GenerationJob_active_slide_plan_per_lesson_key"); // the Slide Plan per-lesson contract is untouched
  });

  type Shape = "INDEX_NAME" | "COLUMN_ONLY" | "MESSAGE_ONLY" | "UNKNOWN";
  const shapeOf = (err: unknown): Shape => {
    const e = err as { meta?: { target?: unknown }; message?: string };
    const t = Array.isArray(e.meta?.target) ? (e.meta!.target as unknown[]).map(String) : typeof e.meta?.target === "string" ? [e.meta.target] : [];
    if (t.includes(ACTIVE_BRIEF_ANALYSIS_JOB_INDEX)) return "INDEX_NAME";
    if (t.length === 1 && t[0] === "courseId") return "COLUMN_ONLY";
    if (t.length === 0 && String(e.message ?? "").includes(ACTIVE_BRIEF_ANALYSIS_JOB_INDEX)) return "MESSAGE_ONLY";
    return "UNKNOWN";
  };
  /** Provokes the REAL index violation once (memoized) and reports which metadata shape Prisma 5.22.0 / PostgreSQL actually produce. Used by the tests whose expectation depends on it. */
  let observed: Promise<{ shape: Shape; error: unknown }> | null = null;
  const observeIndexViolation = () =>
    (observed ??= (async () => {
      const fx = await fixture();
      const q1 = await newQuote(fx);
      const q2 = await newQuote(fx);
      await rawJob(admin, fx, q1.id);
      const error = await rawJob(admin, fx, q2.id).then(() => null, (e: unknown) => e);
      expect(error, "the second active brief_analysis insert must be refused by the index").not.toBeNull();
      return { shape: shapeOf(error), error };
    })());

  it("OBSERVED Prisma error metadata for the index violation (decides the pending column-only question): the classifier is TRUE exactly when the metadata carries the exact index name; the other two unique keys of GenerationJob are NOT misclassified", async () => {
    const fx = await fixture();
    const { shape, error: idx } = await observeIndexViolation();
    const meta = JSON.stringify({ code: (idx as { code?: string }).code, meta: (idx as { meta?: unknown }).meta, dbCode: dbError(idx).code });
    // Always printed (also on a passing run) so R3 evidence shows the real Prisma metadata and the classifier outcome.
    console.info(`[A.4B.4 F34 evidence] shape=${shape} classifier=${isActiveBriefAnalysisIndexViolation(idx)} prismaError=${meta} message=${JSON.stringify(String((idx as { message?: string }).message ?? ""))}`);
    expect((idx as { code?: string }).code, meta).toBe("P2002");
    // Evidence for R3: record the shape in the assertion message. COLUMN_ONLY means Prisma exposes no exact constraint identity: the violation is then (correctly, safely) NOT mapped and the
    // column-only compatibility decision stays pending; it must never be resolved by silently broadening the classifier.
    expect(["INDEX_NAME", "COLUMN_ONLY", "MESSAGE_ONLY"], `unrecognised metadata shape ${shape}: ${meta}`).toContain(shape);
    expect(isActiveBriefAnalysisIndexViolation(idx), `shape=${shape} meta=${meta}`).toBe(shape !== "COLUMN_ONLY");
    const q4 = await newQuote(fx, GENERIC);
    const q5 = await newQuote(fx, GENERIC);
    await rawJob(admin, fx, q4.id, { stage: GENERIC, key: "same-key" });
    const keyViolation = await rawJob(admin, fx, q5.id, { stage: GENERIC, key: "same-key" }).then(() => null, (e: unknown) => e);
    expect((keyViolation as { code?: string }).code).toBe("P2002");
    expect(isActiveBriefAnalysisIndexViolation(keyViolation), JSON.stringify((keyViolation as { meta?: unknown }).meta)).toBe(false);
    const quoteViolation = await rawJob(admin, fx, q4.id, { stage: GENERIC, key: "another-key" }).then(() => null, (e: unknown) => e);
    expect((quoteViolation as { code?: string }).code).toBe("P2002");
    expect(isActiveBriefAnalysisIndexViolation(quoteViolation), JSON.stringify((quoteViolation as { meta?: unknown }).meta)).toBe(false);
  }, 60_000);

  // ---------------------------------------------------------------- D1 behaviour through the real service

  it("every ACTIVE status refuses a different new brief_analysis job (409 ACTIVE_JOB_EXISTS, nothing reserved); every TERMINAL status permits one", async () => {
    const one = session(); // the requests below run strictly one after another, so one single-connection session is enough
    for (const status of ACTIVE_STATUSES) {
      const fx = await fixture();
      const qa = await newQuote(fx);
      const qb = await newQuote(fx);
      const first = await settle(jobFor(fx, one, qa.id, "ka"));
      expect(first.ok, first.ok ? "" : `first job failed with ${first.outcome}`).toBe(true);
      await setStatus((first as { value: { id: string } }).value.id, status);
      const refused = await settle(jobFor(fx, one, qb.id, "kb"));
      expect(refused.ok, `${status} must refuse`).toBe(false);
      if (!refused.ok) expect(refused.outcome, `${status}`).toBe("ACTIVE");
      expect(await money(fx), status).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
      expect(await admin.generationJob.count({ where: { quoteId: qb.id } }), `${status}: the refused quote stays unconsumed`).toBe(0);
    }
    for (const status of TERMINAL_STATUSES) {
      const fx = await fixture();
      const qa = await newQuote(fx);
      const qb = await newQuote(fx);
      const first = await settle(jobFor(fx, one, qa.id, "ka"));
      expect(first.ok).toBe(true);
      await setStatus((first as { value: { id: string } }).value.id, status);
      const second = await settle(jobFor(fx, one, qb.id, "kb"));
      expect(second.ok, `${status} must not block: ${second.ok ? "" : second.outcome}`).toBe(true);
      expect(await money(fx), status).toEqual({ jobs: 2, reserves: 2, balance: [800, 200] });
    }
  }, 120_000);

  it("same-key replay succeeds despite the active job and changes nothing; the same key with a different quote is the idempotency conflict", async () => {
    const fx = await fixture();
    const qa = await newQuote(fx);
    const qb = await newQuote(fx);
    const first = await settle(jobFor(fx, session(), qa.id, "ka"));
    expect(first.ok).toBe(true);
    const before = await money(fx);
    const replay = await settle(jobFor(fx, session(), qa.id, "ka"));
    expect(replay.ok && first.ok && replay.value.id === first.value.id).toBe(true);
    const conflict = await settle(jobFor(fx, session(), qb.id, "ka"));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.outcome).toBe("CONFLICT");
    expect(await money(fx)).toEqual(before);
  }, 60_000);

  it("DIFFERENT-key concurrent requests: both queue on the Course lock; exactly ONE job is accepted, the other is refused ACTIVE_JOB_EXISTS, and credits are reserved exactly once", async () => {
    const fx = await fixture();
    const qa = await newQuote(fx);
    const qb = await newQuote(fx);
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sA = session();
    const sB = session();
    const pA = await pidOf(sA);
    const pB = await pidOf(sB);
    const a = jobFor(fx, sA, qa.id, "ka");
    await waitBlocked(pA, "first request queued on the Course lock");
    const b = jobFor(fx, sB, qb.id, "kb");
    await waitBlocked(pB, "second request queued on the Course lock");
    holder.release();
    const [ra, rb] = await Promise.all([settle(a), settle(b)]);
    await holder.done;
    const outcomes = [ra, rb].map((r) => (r.ok ? "OK" : r.outcome)).sort();
    expect(outcomes, JSON.stringify(outcomes)).toEqual(["ACTIVE", "OK"]);
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
  }, 60_000);

  it("different Courses are independent: concurrent first requests for two Courses both succeed", async () => {
    const f1 = await fixture();
    const f2 = await fixture();
    const [r1, r2] = await Promise.all([
      settle(jobFor(f1, session(), (await newQuote(f1)).id, "k")),
      settle(jobFor(f2, session(), (await newQuote(f2)).id, "k")),
    ]);
    expect(r1.ok && r2.ok, `${r1.ok ? "OK" : r1.outcome} / ${r2.ok ? "OK" : r2.outcome}`).toBe(true);
    expect((await money(f1)).jobs + (await money(f2)).jobs).toBe(2);
  }, 60_000);

  it("other stages are unaffected: a generic stage holds several ACTIVE jobs on one Course, and an active brief_analysis job does not block it", async () => {
    const fx = await fixture();
    const [qb, q1, q2] = [await newQuote(fx), await newQuote(fx, GENERIC), await newQuote(fx, GENERIC)];
    const results = [await settle(jobFor(fx, session(), qb.id, "kb")), await settle(jobFor(fx, session(), q1.id, "g1")), await settle(jobFor(fx, session(), q2.id, "g2"))];
    expect(results.map((r) => (r.ok ? "OK" : r.outcome))).toEqual(["OK", "OK", "OK"]);
    expect(await money(fx)).toEqual({ jobs: 3, reserves: 3, balance: [700, 300] });
  }, 60_000);

  it("a managed checkpoint REQUEUE (RUNNING -> QUEUED, claim fields retained) keeps the slot: no index violation on the update, and a new request is still refused", async () => {
    const fx = await fixture();
    const qa = await newQuote(fx);
    const qb = await newQuote(fx);
    const first = await settle(jobFor(fx, session(), qa.id, "ka"));
    expect(first.ok).toBe(true);
    const id = (first as { value: { id: string } }).value.id;
    await setStatus(id, "RUNNING");
    await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "lockedBy" = 'w1', "claimedAt" = now(), "startedAt" = now() WHERE "id" = $1`, id);
    await setStatus(id, "QUEUED"); // exactly the managed requeue / publication-recovery write: it must NOT trip the index
    const refused = await settle(jobFor(fx, session(), qb.id, "kb"));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.outcome).toBe("ACTIVE");
  }, 60_000);

  it("the index also guards lifecycle writes: re-activating a TERMINAL job while another is active is refused by the database (and classified), never silently allowed", async () => {
    const fx = await fixture();
    const qa = await newQuote(fx);
    const qb = await newQuote(fx);
    const old = await rawJob(admin, fx, qa.id, { status: "FAILED" });
    await rawJob(admin, fx, qb.id, { status: "QUEUED" });
    const err = await setStatus(old.id, "QUEUED").then(() => null, (e: unknown) => e);
    expect(err, "re-queueing a terminal job next to an active one must violate the index").not.toBeNull();
    expect(dbError(err).code).toBe("23505");
  }, 60_000);

  // ---------------------------------------------------------------- the index is the final authority under races

  it("a writer that bypasses the pre-check and COMMITS first wins the slot: the application request blocks on the index and is refused after the commit (ACTIVE_JOB_EXISTS with exact index evidence; the unmapped original P2002 if Prisma reports the column only); its reservation rolls back", async () => {
    const fx = await fixture();
    const rogueQuote = await newQuote(fx);
    const qb = await newQuote(fx);
    const rogue = holdRogueInsert(session(), fx, rogueQuote.id);
    await rogue.inserted; // uncommitted: invisible to the pre-check
    const s = session();
    const p = await pidOf(s);
    const app = jobFor(fx, s, qb.id, "kb"); // takes the (free) Course lock, passes the pre-check, reserves, then blocks on the unique index
    await waitBlocked(p, "application insert waiting on the uncommitted rogue row in the unique index");
    rogue.commit();
    const r = await settle(app);
    await rogue.done;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const { shape } = await observeIndexViolation();
      const meta = JSON.stringify((r.error as { meta?: unknown })?.meta ?? String(r.error));
      // Exact index evidence -> 409 ACTIVE_JOB_EXISTS. Column-only metadata -> the original P2002 propagates unmapped (the safe, pending-decision behavior); either way the transaction rolled back.
      if (shape === "COLUMN_ONLY") {
        expect(r.outcome, meta).toBe("OTHER");
        expect((r.error as { code?: string }).code, meta).toBe("P2002");
      } else {
        expect(r.outcome, meta).toBe("ACTIVE");
      }
    }
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 0, balance: [1000, 0] }); // only the rogue job; the reservation made before the failed insert is rolled back
    expect(await admin.generationJob.count({ where: { quoteId: qb.id } })).toBe(0);
  }, 60_000);

  it("the rogue writer ROLLS BACK instead: the blocked application request then succeeds with exactly one job and one reservation", async () => {
    const fx = await fixture();
    const rogueQuote = await newQuote(fx);
    const qb = await newQuote(fx);
    const rogue = holdRogueInsert(session(), fx, rogueQuote.id);
    await rogue.inserted;
    const s = session();
    const p = await pidOf(s);
    const app = jobFor(fx, s, qb.id, "kb");
    await waitBlocked(p, "application insert waiting on the uncommitted rogue row");
    rogue.rollback();
    const r = await settle(app);
    await settle(rogue.done); // rejects on purpose (rollback marker); settled, not asserted as success
    expect(r.ok, r.ok ? "" : `unexpected outcome ${r.outcome}`).toBe(true);
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
  }, 60_000);

  it("concurrent SAME-key twins queued on the Course lock converge on ONE job and ONE reservation: a replay is never refused as ACTIVE_JOB_EXISTS", async () => {
    const fx = await fixture();
    const qa = await newQuote(fx);
    const sA = session();
    const sB = session();
    const pA = await pidOf(sA);
    const pB = await pidOf(sB);
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const a = jobFor(fx, sA, qa.id, "same");
    await waitBlocked(pA, "first twin queued");
    const b = jobFor(fx, sB, qa.id, "same");
    await waitBlocked(pB, "second twin queued");
    holder.release();
    const [ra, rb] = await Promise.all([settle(a), settle(b)]);
    await holder.done;
    expect(ra.ok && rb.ok, `${ra.ok ? "OK" : ra.outcome} / ${rb.ok ? "OK" : rb.outcome}`).toBe(true);
    expect(ra.ok && rb.ok && ra.value.id === rb.value.id).toBe(true);
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
  }, 60_000);

  it("D9 / F38: a rogue SAME-key twin that commits AFTER the locked replay and consumed-quote reads but BEFORE the active-job pre-check is returned as a replay, never refused as ACTIVE_JOB_EXISTS", async () => {
    const fx = await fixture();
    const q = await newQuote(fx);
    const s = session();
    const p = await pidOf(s);
    // Deterministic WITHOUT production hooks: the application reads "SourceMaterial" (the frozen-source check) AFTER its replay and consumed-quote reads and BEFORE the active-job pre-check.
    // A rogue session holds an ACCESS EXCLUSIVE lock on that table (bounded: released as soon as the application is observed blocked), inserts the same-key twin in the same transaction and
    // commits: the commit releases the lock and publishes the twin atomically, so the application's already-finished reads missed it and its pre-check (a new READ COMMITTED snapshot) sees it.
    // NOTE: the table lock is short and only touches this table; the rogue transaction is bounded by its own timeout.
    const locked = new Gate();
    const go = new Gate();
    const rogue = track(
      session().$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`LOCK TABLE "SourceMaterial" IN ACCESS EXCLUSIVE MODE`);
        locked.open();
        await go.promise;
        await rawJob(tx, fx, q.id, { key: "twin-key" });
      }, { timeout: 30_000, maxWait: 10_000 }),
    );
    await Promise.race([locked.promise, rogue.then(() => Promise.reject(new Error("rogue ended before locking")))]);
    const app = jobFor(fx, s, q.id, "twin-key");
    await waitBlocked(p, "application waiting on the frozen-source read, after its replay and consumed-quote reads");
    go.open();
    const r = await settle(app);
    await rogue;
    expect(r.ok, r.ok ? "" : `the same-key retry was refused with ${r.outcome} (${String((r.error as { message?: string }).message)})`).toBe(true);
    const twin = await admin.generationJob.findUniqueOrThrow({ where: { courseId_stage_idempotencyKey: { courseId: fx.courseId, stage: BRIEF, idempotencyKey: "twin-key" } } });
    expect(r.ok && r.value.id === twin.id).toBe(true);
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 0, balance: [1000, 0] }); // only the rogue job; nothing reserved by the replayed request
  }, 60_000);

  // ---------------------------------------------------------------- D2: duplicate preflight

  it("the duplicate PREFLIGHT reports exactly the Courses with more than one active brief_analysis job (course id, count, job ids and statuses) and mutates nothing; it runs read-only", async () => {
    const file = readFileSync(join(__dirname, "..", "prisma", "preflight", "active_brief_analysis_duplicates.sql"), "utf8");
    const inner = file.replace(/^\s*--.*$/gm, "").split(";").map((x) => x.trim()).filter(Boolean);
    expect(inner[0]).toBe("BEGIN READ ONLY");
    expect(inner[inner.length - 1]).toBe("ROLLBACK");
    const select = inner[1]!;
    // The session-private TEMP table shadows "GenerationJob" for THIS connection only (pg_temp precedes the schema in the search path): duplicates can exist there while the real index
    // protects the real table, and no shared object is ever locked, altered or written.
    await admin.$executeRawUnsafe(`CREATE TEMP TABLE "GenerationJob" ("id" text, "courseId" text, "stage" text, "status" text, "createdAt" timestamptz)`);
    try {
      const rows: [string, string, string, string, number][] = [
        ["a1", "course-A", "brief_analysis", "QUEUED", 1],
        ["a2", "course-A", "brief_analysis", "RUNNING", 2],
        ["a3", "course-A", "brief_analysis", "SUCCEEDED", 3], // terminal: not counted
        ["b1", "course-B", "brief_analysis", "QUEUED", 1], // a single active job: fine
        ["c1", "course-C", "brief_analysis", "PAUSED_FOR_CREDITS", 1],
        ["c2", "course-C", "brief_analysis", "CANCEL_REQUESTED", 2],
        ["c3", "course-C", "brief_analysis", "QUEUED", 3],
        ["d1", "course-D", "brief_analysis", "QUEUED", 1],
        ["d2", "course-D", "brief_analysis", "FAILED", 2], // terminal
        ["e1", "course-E", "research", "QUEUED", 1], // another stage: outside the invariant
        ["e2", "course-E", "research", "QUEUED", 2],
      ];
      for (const [id, courseId, stage, status, minute] of rows) {
        await admin.$executeRawUnsafe(`INSERT INTO "GenerationJob" ("id","courseId","stage","status","createdAt") VALUES ($1,$2,$3,$4, timestamptz '2026-01-01 00:00:00+00' + ($5 || ' minutes')::interval)`, id, courseId, stage, status, String(minute));
      }
      const countBefore = (await admin.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "GenerationJob"`))[0]!.n;
      await admin.$executeRawUnsafe(inner[0]!);
      let result: Array<{ courseId: string; activeBriefAnalysisJobs: number; jobIds: string[]; statuses: string[] }> = [];
      try {
        result = await admin.$queryRawUnsafe(select);
        // PostgreSQL still ALLOWS writes to TEMPORARY tables inside a READ ONLY transaction, so a write to the TEMP shadow above would prove nothing. Probe a PERSISTENT table instead,
        // addressed by its schema-qualified name (which bypasses the pg_temp shadow). "WHERE false" guarantees no row could be touched even if the guard did not fire; the read-only check
        // is made when the statement starts, independent of its predicate.
        const schema = (await admin.$queryRawUnsafe<{ s: string }[]>(`SELECT current_schema() AS s`))[0]!.s;
        const write = await admin.$executeRawUnsafe(`DELETE FROM "${schema}"."GenerationJob" WHERE false`).then(() => null, (e: unknown) => e);
        expect(dbError(write).code, "the READ ONLY wrapper must refuse a write to a persistent table (25006)").toBe("25006");
      } finally {
        await admin.$executeRawUnsafe("ROLLBACK");
      }
      expect(result).toEqual([
        { courseId: "course-A", activeBriefAnalysisJobs: 2, jobIds: ["a1", "a2"], statuses: ["QUEUED", "RUNNING"] },
        { courseId: "course-C", activeBriefAnalysisJobs: 3, jobIds: ["c1", "c2", "c3"], statuses: ["PAUSED_FOR_CREDITS", "CANCEL_REQUESTED", "QUEUED"] },
      ]);
      expect((await admin.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "GenerationJob"`))[0]!.n).toBe(countBefore); // nothing was mutated
    } finally {
      await admin.$executeRawUnsafe(`DROP TABLE IF EXISTS pg_temp."GenerationJob"`);
    }
    // After dropping the TEMP shadow, the real table is visible again and (with the index applied) contains no duplicate for any fixture Course.
    const real = await admin.$queryRawUnsafe<unknown[]>(select);
    expect(real.filter((r) => created.courses.includes((r as { courseId: string }).courseId))).toEqual([]);
  }, 60_000);
});
