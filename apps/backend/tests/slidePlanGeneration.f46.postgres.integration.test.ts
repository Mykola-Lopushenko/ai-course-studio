import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { assertConnectedToExpectedDb, dbError, failVisiblyIfRejected, newSessionClient, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { mockApprovedScript } from "../src/lib/slides/mockSlidePlanner";
import { INTAKE_TRANSACTION_OPTIONS } from "../src/modules/courses/courses.intakeLock";
import { archiveCourse, restoreCourse } from "../src/modules/courses/courses.service";
import { createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { approveScriptVersion } from "../src/modules/scripts/scripts.service";

/**
 * UX-3C.5A.4B.5.5 (F46). REAL-POSTGRES concurrency tests for Course-first Slide Plan V2 quote creation and NEW job acceptance, using the REAL application services
 * (createGenerationQuote, createGenerationJob, archiveCourse, restoreCourse, approveScriptVersion). PREPARED, OPT-IN, NOT EXECUTED by the implementer.
 *
 * OPT-IN and DEDICATED: skipped unless SLIDE_PLAN_DB_TEST_URL is set; a supplied URL must pass the dedicated slide-plan database policy (slideplan_r<N>_c<M>_test[_suffix]) or the suite
 * fails visibly before any connection. The database must have every migration applied. This file never uses the provider-spend databases and never writes b54-named rows.
 *
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://postgres:<pw>@[::1]:5432/slideplan_r3_c3_test npx vitest run tests/slidePlanGeneration.f46.postgres.integration.test.ts
 *
 * DETERMINISM. An order is forced by PARKING one real transaction directly AFTER it acquired the Course lock (a gate inside the session's transaction wrapper, released explicitly) and
 * OBSERVING the other session waiting on that lock through pg_stat_activity (wait_event_type = 'Lock'). No sleep decides an order, no pointer or status is written by hand after the
 * fixture, and no provider is ever called. Direct SQL is used only for fixtures, observation and final assertions.
 *
 * CONNECTIONS (B5.4 lessons). Every per-test session is a single-connection client tracked in `temp`; afterEach opens every gate, awaits the tracked operations (bounded), disconnects THIS
 * test's clients, and reports (never swallows) every problem. Suite-level admin and probe clients live until afterAll. No pool limit or timeout is raised.
 */
const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.5 (F46)", setup);

/** The application services read the default Prisma singleton; it is routed PER ASYNC CALL CHAIN to an explicit single-connection session client. */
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
  const started = Date.now();
  while (!(await cond())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}
const isDeadlock = (e: unknown) => {
  const { code, text } = dbError(e);
  return code === "40P01" || /deadlock detected/i.test(text);
};

/** The MOST temporary sessions any one test holds at once: parked holder + one or two competing sessions + one spare = 4. admin and probe are suite-level and already counted. */
const MAX_TEMP_SESSIONS_PER_TEST = 4;

function describeError(e: unknown): string {
  const err = e as { code?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
  const cls = typeof err === "object" && err !== null && err.constructor && typeof err.constructor.name === "string" ? err.constructor.name : typeof e;
  const code = typeof err?.code === "string" ? err.code : typeof err?.meta?.code === "string" ? err.meta.code : "";
  const raw = typeof err?.message === "string" ? err.message : String(e ?? "");
  const line =
    raw
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !/^invalid `.*invocation/i.test(l) && !/^(?:[a-z]:\\|\/).*:\d+:\d+$/i.test(l) && !/^(?:→\s*)?\d+\s/.test(l) && !/^[→│]/.test(l)) ?? raw.trim().split("\n")[0] ?? "";
  const safe = line
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]+/gi, "[redacted-url]")
    .replace(/(password|passwd|pwd|secret|token)\s*[=:]\s*\S+/gi, "$1=[redacted]")
    .slice(0, 240);
  return `${cls}${code ? ` [${code}]` : ""}: ${safe || "(no message)"}`;
}

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.5 F46 Slide Plan V2 Course-first quote creation and acceptance (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = []; // suite-level: admin, probe
  const temp: PrismaClient[] = []; // per-test sessions, disconnected in afterEach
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
    temp.push(c);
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
    const [cap] = await admin.$queryRaw<{ max: number; reserved: number; used: number }[]>`
      SELECT current_setting('max_connections')::int AS max,
             current_setting('superuser_reserved_connections')::int AS reserved,
             (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type = 'client backend') AS used`;
    const free = cap!.max - cap!.reserved - cap!.used;
    if (free < MAX_TEMP_SESSIONS_PER_TEST) {
      throw new Error(
        `PostgreSQL connection capacity is insufficient for this suite: max_connections=${cap!.max}, superuser_reserved_connections=${cap!.reserved}, in use=${cap!.used}, free=${free}, ` +
          `required by the most demanding single test=${MAX_TEMP_SESSIONS_PER_TEST}. Close other database sessions and retry; nothing was created.`,
      );
    }
    await installAvailableSlidePlanForTests(); // controlled trusted availability input (no database access)
  });

  afterEach(async () => {
    const problems: string[] = [];
    let settled = true;
    try {
      for (const g of liveGates.splice(0)) g.open();
      const pending = Promise.allSettled(inflight.splice(0));
      const DEADLINE = Symbol("deadline");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([pending, new Promise<symbol>((r) => (timer = setTimeout(() => r(DEADLINE), 8_000)))]);
      if (timer) clearTimeout(timer);
      if (outcome === DEADLINE) {
        settled = false;
        problems.push("tracked operations were still running after 8 s; this test's clients were NOT disconnected (kept for the final cleanup)");
      }
    } catch (e) {
      settled = false;
      problems.push(`awaiting tracked operations failed: ${describeError(e)}`);
    }
    try {
      if (settled) {
        const batch = temp.splice(0);
        const results = await Promise.allSettled(batch.map((c) => c.$disconnect()));
        results.forEach((r, i) => {
          if (r.status === "rejected") problems.push(`temporary client #${i} did not disconnect: ${describeError(r.reason)}`);
        });
      }
    } catch (e) {
      problems.push(`disconnecting temporary clients failed: ${describeError(e)}`);
    } finally {
      try {
        vi.restoreAllMocks();
      } catch (e) {
        problems.push(`restoring mocks failed: ${describeError(e)}`);
      }
    }
    if (problems.length > 0) throw new Error(`afterEach cleanup problems: ${problems.join("; ")}`);
  });

  afterAll(async () => {
    const problems: string[] = [];
    const run = async (label: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        problems.push(`${label}: ${describeError(e)}`);
      }
    };
    const ids = { in: created.courses };
    await run("pointers", () => admin.lesson.updateMany({ where: { courseId: ids }, data: { approvedScriptVersionId: null, currentScriptVersionId: null } }));
    await run("course pointers", () => admin.course.updateMany({ where: { id: ids }, data: { approvedOutlineVersionId: null, approvedStrategyVersionId: null } }));
    await run("approvals", () => admin.approval.deleteMany({ where: { userId: { in: created.users } } }));
    await run("ledger", () => admin.creditLedgerEntry.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("scripts", () => admin.scriptVersion.deleteMany({ where: { courseId: ids } }));
    await run("jobs", () => admin.generationJob.deleteMany({ where: { courseId: ids } }));
    await run("quotes", () => admin.generationQuote.deleteMany({ where: { courseId: ids } }));
    await run("balances", () => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("lessons", () => admin.lesson.deleteMany({ where: { courseId: ids } }));
    await run("modules", () => admin.module.deleteMany({ where: { courseId: ids } }));
    await run("outlines", () => admin.outlineVersion.deleteMany({ where: { courseId: ids } }));
    await run("canonicals", () => admin.canonicalBriefVersion.deleteMany({ where: { courseId: ids } }));
    await run("snapshots", () => admin.courseBriefVersion.deleteMany({ where: { courseId: ids } }));
    await run("courses", () => admin.course.deleteMany({ where: { id: ids } }));
    await run("workspaces", () => admin.workspace.deleteMany({ where: { id: { in: created.workspaces } } }));
    await run("users", () => admin.user.deleteMany({ where: { id: { in: created.users } } }));
    const everything = [...temp.splice(0).map((c) => ({ label: "temporary client", c })), ...clients.map((c, i) => ({ label: i === 0 ? "admin client" : "probe client", c }))];
    const results = await Promise.allSettled(everything.map((x) => x.c.$disconnect()));
    results.forEach((r, i) => r.status === "rejected" && problems.push(`${everything[i]!.label} did not disconnect cleanly: ${describeError(r.reason)}`));
    if (problems.length > 0) throw new Error(`afterAll cleanup problems: ${problems.join("; ")}`);
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  // Fixture and observation helpers (direct SQL only here)
  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  const CREDITS = 1_000_000;
  interface Fx { userId: string; wsId: string; courseId: string; lessonId: string; scriptId: string; script2Id: string }

  /** User, workspace (funded), IN_PROGRESS course with an approved outline, one lesson with an APPROVED script (pointer set) and a second IN_REVIEW script ready for real approval. */
  async function fixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `f46-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `f46-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `f46-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: CREDITS, reservedCredits: 0 } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o", status: "APPROVED" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const content = { sections: mockApprovedScript().sections };
    const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: content } });
    const script2 = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 2, status: "IN_REVIEW", contentJson: content } });
    await admin.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, lastScriptVersionNumber: 2 } });
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline.id } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, lessonId: lesson.id, scriptId: script.id, script2Id: script2.id };
  }

  const counts = async (fx: Fx) => {
    const [jobs, quotes, reserve, other, bal, course] = await Promise.all([
      admin.generationJob.count({ where: { courseId: fx.courseId, stage: "slide_plan" } }),
      admin.generationQuote.count({ where: { courseId: fx.courseId, stage: "slide_plan" } }),
      admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId, type: "RESERVE" } }),
      admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId, type: { not: "RESERVE" } } }),
      admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }),
      admin.course.findUniqueOrThrow({ where: { id: fx.courseId } }),
    ]);
    return { jobs, quotes, reserve, other, available: bal.availableCredits, reserved: bal.reservedCredits, archived: course.archivedAt !== null };
  };
  const lessonPointer = async (fx: Fx) => (await admin.lesson.findUniqueOrThrow({ where: { id: fx.lessonId } })).approvedScriptVersionId;
  const jobRow = (id: string) => admin.generationJob.findUniqueOrThrow({ where: { id } });

  /** Real quote through the real service on the given session. */
  const quote = (client: PrismaClient, fx: Fx) => as(client, () => createGenerationQuote(fx.wsId, fx.courseId, "slide_plan", { lessonId: fx.lessonId }));
  /** Real acceptance through the real service on the given session. */
  const accept = (client: PrismaClient, fx: Fx, quoteId: string, key: string) => as(client, () => createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId, idempotencyKey: key }));
  const outcome = async (p: Promise<unknown>): Promise<{ ok: true; value: unknown } | { ok: false; status?: number; code?: string; error: unknown }> => {
    try {
      return { ok: true, value: await p };
    } catch (e) {
      const err = e as { status?: number; errorCode?: string };
      return { ok: false, status: err.status, code: err.errorCode, error: e };
    }
  };

  /** A session whose interactive transactions stop (once) right after the Course row lock statement returned, until `go` opens. Everything else passes through to the real database. */
  const parkAfterCourseLock = (real: PrismaClient, parked: Gate, go: Gate): PrismaClient => {
    let done = false;
    const bindIf = (v: unknown, t: object) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v);
    const wrapTx = (tx: object): object =>
      new Proxy(tx, {
        get: (t, k) => {
          const v = (t as Record<string | symbol, unknown>)[k];
          if (k !== "$queryRaw") return bindIf(v, t);
          return async (...args: unknown[]) => {
            const result = await (v as (...a: unknown[]) => Promise<unknown>).apply(t, args);
            const text = Array.isArray(args[0]) ? (args[0] as string[]).join("?") : "";
            if (!done && text.includes("FOR NO KEY UPDATE")) {
              done = true;
              parked.open(); // the Course lock is HELD by this transaction from here on
              await go.promise;
            }
            return result;
          };
        },
      });
    return new Proxy(real, {
      get: (target, key) => {
        if (key === "$transaction") {
          return (fn: (tx: object) => Promise<unknown>, opts?: unknown) => (target.$transaction as (f: unknown, p?: unknown) => Promise<unknown>)((tx: object) => fn(wrapTx(tx)), opts);
        }
        return bindIf((target as unknown as Record<string | symbol, unknown>)[key], target);
      },
    }) as PrismaClient;
  };
  /** A session whose transaction fails at the ledger insert (after the reservation and the job insert), to prove the whole transaction rolls back. */
  const failAtLedgerInsert = (real: PrismaClient): PrismaClient => {
    const bindIf = (v: unknown, t: object) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v);
    const wrapTx = (tx: object): object =>
      new Proxy(tx, {
        get: (t, k) => {
          const v = (t as Record<string | symbol, unknown>)[k];
          if (k === "creditLedgerEntry")
            return new Proxy(v as object, { get: (lt, lk) => (lk === "create" ? async () => { throw new Error("injected ledger failure"); } : bindIf((lt as Record<string | symbol, unknown>)[lk], lt)) });
          return bindIf(v, t);
        },
      });
    return new Proxy(real, {
      get: (target, key) => {
        if (key === "$transaction") {
          return (fn: (tx: object) => Promise<unknown>, opts?: unknown) => (target.$transaction as (f: unknown, p?: unknown) => Promise<unknown>)((tx: object) => fn(wrapTx(tx)), opts);
        }
        return bindIf((target as unknown as Record<string | symbol, unknown>)[key], target);
      },
    }) as PrismaClient;
  };
  const noDeadlock = (settled: PromiseSettledResult<unknown>[]) => {
    for (const r of settled) if (r.status === "rejected") expect(isDeadlock(r.reason), "PostgreSQL 40P01 is a test failure").toBe(false);
  };

  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  // Archive protection: quote creation
  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  it("A1. archive commits BEFORE quote creation: the new quote is refused with COURSE_ARCHIVED and nothing is stored", async () => {
    const fx = await fixture();
    await as(session(), () => archiveCourse(fx.wsId, fx.courseId));
    const r = await outcome(quote(session(), fx));
    expect(r).toMatchObject({ ok: false, status: 409, code: "COURSE_ARCHIVED" });
    expect(await counts(fx)).toMatchObject({ quotes: 0, jobs: 0, reserve: 0, other: 0, available: CREDITS, reserved: 0 });
  }, 60_000);

  it("A2. quote creation commits BEFORE archive: the quote exists, archive succeeds and cancels/settles nothing; the quote can no longer start a NEW job", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    await as(session(), () => archiveCourse(fx.wsId, fx.courseId));
    expect(await counts(fx)).toMatchObject({ quotes: 1, jobs: 0, archived: true });
    const r = await outcome(accept(session(), fx, q.id, "k1"));
    expect(r).toMatchObject({ ok: false, status: 409, code: "COURSE_ARCHIVED" });
    expect(await counts(fx)).toMatchObject({ jobs: 0, reserve: 0, other: 0, available: CREDITS, reserved: 0 });
  }, 60_000);

  it("A3. archive and quote creation QUEUED behind the Course lock: the quote waits (observed), then is refused after the archive commits; no quote row", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const archiver = parkAfterCourseLock(session(), parked, go);
    const quoter = session();
    const quoterPid = await pidOf(quoter);
    const archiving = start(() => as(archiver, () => archiveCourse(fx.wsId, fx.courseId)));
    await parked.promise;
    const quoting = start(() => outcome(quote(quoter, fx)));
    await waitBlocked(quoterPid, "slide_plan quote waits on the Course lock held by the parked archive");
    expect((await counts(fx)).quotes).toBe(0); // nothing was written while the lock was held
    go.open();
    const [, r] = await Promise.all([archiving, quoting]);
    expect(r).toMatchObject({ ok: false, status: 409, code: "COURSE_ARCHIVED" });
    expect(await counts(fx)).toMatchObject({ quotes: 0, jobs: 0, archived: true });
  }, 60_000);

  it("A4. restoring the course permits the otherwise valid quote and acceptance again: exactly one job and one RESERVE", async () => {
    const fx = await fixture();
    await as(session(), () => archiveCourse(fx.wsId, fx.courseId));
    expect(await outcome(quote(session(), fx))).toMatchObject({ ok: false, code: "COURSE_ARCHIVED" });
    await as(session(), () => restoreCourse(fx.wsId, fx.courseId));
    const q = await quote(session(), fx);
    const job = await accept(session(), fx, q.id, "k1");
    expect(await counts(fx)).toMatchObject({ quotes: 1, jobs: 1, reserve: 1, other: 0, available: CREDITS - q.estimatedCredits, reserved: q.estimatedCredits });
    expect((await jobRow(job.id)).status).toBe("QUEUED");
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  // Archive protection: acceptance
  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  it("B1. archive commits BEFORE a NEW acceptance: COURSE_ARCHIVED, no job, no ledger entry, balance unchanged", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    await as(session(), () => archiveCourse(fx.wsId, fx.courseId));
    const r = await outcome(accept(session(), fx, q.id, "k1"));
    expect(r).toMatchObject({ ok: false, status: 409, code: "COURSE_ARCHIVED" });
    expect(await counts(fx)).toMatchObject({ jobs: 0, reserve: 0, other: 0, available: CREDITS, reserved: 0 });
  }, 60_000);

  it("B2. acceptance commits BEFORE archive: the job and its reservation survive the archive untouched; the same request still REPLAYS the original job afterwards", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const job = await accept(session(), fx, q.id, "k1");
    const before = await jobRow(job.id);
    await as(session(), () => archiveCourse(fx.wsId, fx.courseId));
    const after = await jobRow(job.id);
    expect(after.status).toBe("QUEUED");
    expect(JSON.stringify(after.inputSnapshot)).toBe(JSON.stringify(before.inputSnapshot));
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, other: 0, available: CREDITS - q.estimatedCredits, reserved: q.estimatedCredits, archived: true });
    const replay = await accept(session(), fx, q.id, "k1"); // established replay semantics: no archive refusal, no new reservation
    expect(replay.id).toBe(job.id);
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, available: CREDITS - q.estimatedCredits });
  }, 60_000);

  it("B3. archive and acceptance QUEUED behind the Course lock, ORDER A: the archive holds the lock first; the acceptance waits (observed) and is refused after the archive commits", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const parked = new Gate();
    const go = new Gate();
    const archiver = parkAfterCourseLock(session(), parked, go);
    const acceptor = session();
    const acceptorPid = await pidOf(acceptor);
    const archiving = start(() => as(archiver, () => archiveCourse(fx.wsId, fx.courseId)));
    await parked.promise;
    const accepting = start(() => outcome(accept(acceptor, fx, q.id, "k1")));
    await waitBlocked(acceptorPid, "acceptance waits on the Course lock held by the parked archive");
    expect((await counts(fx)).jobs).toBe(0);
    go.open();
    const [, r] = await Promise.all([archiving, accepting]);
    expect(r).toMatchObject({ ok: false, status: 409, code: "COURSE_ARCHIVED" });
    expect(await counts(fx)).toMatchObject({ jobs: 0, reserve: 0, other: 0, available: CREDITS, reserved: 0, archived: true });
  }, 60_000);

  it("B4. archive and acceptance QUEUED behind the Course lock, ORDER B: the acceptance holds the lock first; the archive waits (observed), then commits; the accepted job is intact", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const parked = new Gate();
    const go = new Gate();
    const acceptor = parkAfterCourseLock(session(), parked, go);
    const archiver = session();
    const archiverPid = await pidOf(archiver);
    const accepting = start(() => accept(acceptor, fx, q.id, "k1"));
    await parked.promise;
    const archiving = start(() => as(archiver, () => archiveCourse(fx.wsId, fx.courseId)));
    await waitBlocked(archiverPid, "archive waits on the Course lock held by the parked acceptance");
    expect((await counts(fx)).archived).toBe(false); // the archive has not applied
    go.open();
    const settled = await Promise.allSettled([accepting, archiving]);
    noDeadlock(settled);
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    const job = (settled[0] as PromiseFulfilledResult<{ id: string }>).value;
    expect((await jobRow(job.id)).status).toBe("QUEUED");
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, other: 0, available: CREDITS - q.estimatedCredits, reserved: q.estimatedCredits, archived: true });
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  // Dependency protection with the REAL script approval
  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  it("C1. real script approval commits BEFORE a new acceptance: SCRIPT_CHANGED, nothing reserved, the quote stays unconsumed", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    await as(session(), () => approveScriptVersion(fx.wsId, fx.courseId, fx.lessonId, fx.script2Id));
    expect(await lessonPointer(fx)).toBe(fx.script2Id);
    const r = await outcome(accept(session(), fx, q.id, "k1"));
    expect(r).toMatchObject({ ok: false, status: 409, code: "SCRIPT_CHANGED" });
    expect(await counts(fx)).toMatchObject({ jobs: 0, reserve: 0, other: 0, available: CREDITS, reserved: 0 });
    expect(await admin.generationJob.count({ where: { quoteId: q.id } })).toBe(0);
  }, 60_000);

  it("C2. acceptance commits BEFORE real script approval: the job keeps its frozen snapshot and reservation; the approval is not blocked by the finished job and does not cancel it", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const job = await accept(session(), fx, q.id, "k1");
    const frozen = JSON.stringify((await jobRow(job.id)).inputSnapshot);
    await as(session(), () => approveScriptVersion(fx.wsId, fx.courseId, fx.lessonId, fx.script2Id));
    const row = await jobRow(job.id);
    expect(row.status).toBe("QUEUED");
    expect(JSON.stringify(row.inputSnapshot)).toBe(frozen);
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, other: 0, available: CREDITS - q.estimatedCredits, reserved: q.estimatedCredits });
  }, 60_000);

  it("C3. real script approval and acceptance QUEUED behind the Course lock, ORDER A: the approval holds the lock first; the acceptance waits (observed) and then detects the moved script", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const parked = new Gate();
    const go = new Gate();
    const approver = parkAfterCourseLock(session(), parked, go);
    const acceptor = session();
    const acceptorPid = await pidOf(acceptor);
    const approving = start(() => as(approver, () => approveScriptVersion(fx.wsId, fx.courseId, fx.lessonId, fx.script2Id)));
    await parked.promise;
    const accepting = start(() => outcome(accept(acceptor, fx, q.id, "k1")));
    await waitBlocked(acceptorPid, "acceptance waits on the Course lock held by the parked script approval");
    expect(await lessonPointer(fx)).toBe(fx.scriptId); // the approval has not applied yet
    go.open();
    const [, r] = await Promise.all([approving, accepting]);
    expect(r).toMatchObject({ ok: false, status: 409, code: "SCRIPT_CHANGED" });
    expect(await lessonPointer(fx)).toBe(fx.script2Id);
    expect(await counts(fx)).toMatchObject({ jobs: 0, reserve: 0, other: 0, available: CREDITS, reserved: 0 });
  }, 60_000);

  it("C4. real script approval and acceptance QUEUED behind the Course lock, ORDER B: the acceptance holds the lock first; the approval waits (observed) and applies after the job exists", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const parked = new Gate();
    const go = new Gate();
    const acceptor = parkAfterCourseLock(session(), parked, go);
    const approver = session();
    const approverPid = await pidOf(approver);
    const accepting = start(() => accept(acceptor, fx, q.id, "k1"));
    await parked.promise;
    const approving = start(() => as(approver, () => approveScriptVersion(fx.wsId, fx.courseId, fx.lessonId, fx.script2Id)));
    await waitBlocked(approverPid, "script approval waits on the Course lock held by the parked acceptance");
    expect(await lessonPointer(fx)).toBe(fx.scriptId);
    go.open();
    const settled = await Promise.allSettled([accepting, approving]);
    noDeadlock(settled);
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    const job = (settled[0] as PromiseFulfilledResult<{ id: string }>).value;
    expect(await lessonPointer(fx)).toBe(fx.script2Id);
    expect((await jobRow(job.id)).status).toBe("QUEUED"); // the accepted job is not invalidated by the later approval
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, other: 0, available: CREDITS - q.estimatedCredits, reserved: q.estimatedCredits });
  }, 60_000);

  it("C5. QUOTE creation revalidates the frozen script basis UNDER the lock: a real approval that commits while the quote waits for the Course lock makes it SCRIPT_CHANGED, and no quote row is written", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const approver = parkAfterCourseLock(session(), parked, go);
    const quoter = session();
    const quoterPid = await pidOf(quoter);
    const approving = start(() => as(approver, () => approveScriptVersion(fx.wsId, fx.courseId, fx.lessonId, fx.script2Id)));
    await parked.promise;
    const quoting = start(() => outcome(quote(quoter, fx))); // the quote body is built from script 1 (pointer not yet moved) and then waits for the lock
    await waitBlocked(quoterPid, "slide_plan quote waits on the Course lock held by the parked script approval");
    go.open();
    const [, r] = await Promise.all([approving, quoting]);
    expect(r).toMatchObject({ ok: false, status: 409, code: "SCRIPT_CHANGED" });
    expect((await counts(fx)).quotes).toBe(0);
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  // Idempotency, active-job and financial protection
  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  it("D1. concurrent acceptance with the SAME effective idempotency key: the second request waits behind the Course lock (observed) and then REPLAYS the first job; one job, one RESERVE", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const parked = new Gate();
    const go = new Gate();
    const first = parkAfterCourseLock(session(), parked, go);
    const second = session();
    const secondPid = await pidOf(second);
    const firstRun = start(() => accept(first, fx, q.id, "same-key"));
    await parked.promise;
    const secondRun = start(() => accept(second, fx, q.id, "same-key"));
    await waitBlocked(secondPid, "the same-key request waits on the Course lock held by the parked first acceptance");
    go.open();
    const settled = await Promise.allSettled([firstRun, secondRun]);
    noDeadlock(settled);
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    const [a, b] = settled.map((s) => (s as PromiseFulfilledResult<{ id: string }>).value);
    expect(b!.id).toBe(a!.id);
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, other: 0, available: CREDITS - q.estimatedCredits, reserved: q.estimatedCredits });
  }, 60_000);

  it("D2. concurrent acceptance with the same effective key but DIFFERENT quotes (same lesson, script and request id): still exactly one job and one reservation; both callers get that job", async () => {
    const fx = await fixture();
    const q1 = await quote(session(), fx);
    const q2 = await quote(session(), fx);
    const parked = new Gate();
    const go = new Gate();
    const first = parkAfterCourseLock(session(), parked, go);
    const second = session();
    const secondPid = await pidOf(second);
    const firstRun = start(() => accept(first, fx, q1.id, "same-key"));
    await parked.promise;
    const secondRun = start(() => accept(second, fx, q2.id, "same-key"));
    await waitBlocked(secondPid, "the second quote's request waits on the Course lock");
    go.open();
    const settled = await Promise.allSettled([firstRun, secondRun]);
    noDeadlock(settled);
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    const [a, b] = settled.map((s) => (s as PromiseFulfilledResult<{ id: string }>).value);
    expect(b!.id).toBe(a!.id);
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, other: 0, available: CREDITS - q1.estimatedCredits, reserved: q1.estimatedCredits });
  }, 60_000);

  it("D3. concurrent acceptance with DIFFERENT keys for the same lesson: the second waits (observed) and gets ACTIVE_JOB_EXISTS BEFORE anything is reserved; exactly one job and one reservation", async () => {
    const fx = await fixture();
    const q1 = await quote(session(), fx);
    const q2 = await quote(session(), fx);
    const parked = new Gate();
    const go = new Gate();
    const first = parkAfterCourseLock(session(), parked, go);
    const second = session();
    const secondPid = await pidOf(second);
    const firstRun = start(() => accept(first, fx, q1.id, "key-a"));
    await parked.promise;
    const secondRun = start(() => outcome(accept(second, fx, q2.id, "key-b")));
    await waitBlocked(secondPid, "the different-key request waits on the Course lock");
    go.open();
    const [a, r] = await Promise.all([firstRun, secondRun]);
    expect(r).toMatchObject({ ok: false, status: 409, code: "ACTIVE_JOB_EXISTS" });
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, other: 0, available: CREDITS - q1.estimatedCredits, reserved: q1.estimatedCredits });
    expect((await jobRow(a.id)).status).toBe("QUEUED");
  }, 60_000);

  it("D4. a transaction that fails at the ledger insert rolls EVERYTHING back (no job, no reservation, no ledger entry) and the quote stays usable", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const r = await outcome(accept(failAtLedgerInsert(session()), fx, q.id, "k1"));
    expect(r.ok).toBe(false);
    expect(String((r as { error: Error }).error.message)).toContain("injected ledger failure");
    expect(await counts(fx)).toMatchObject({ jobs: 0, reserve: 0, other: 0, available: CREDITS, reserved: 0 });
    const job = await accept(session(), fx, q.id, "k1"); // the rolled-back attempt consumed nothing
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1, available: CREDITS - q.estimatedCredits, reserved: q.estimatedCredits });
    expect((await jobRow(job.id)).quoteId).toBe(q.id);
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  // Lock timeout and rollback
  // -------------------------------------------------------------------------------------------------------------------------------------------------------
  it("E1. a Course lock held longer than the transaction-local lock_timeout (3 s) turns the ACCEPTANCE into 503 INTAKE_BUSY: nothing written, quote unconsumed, and the retry succeeds", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    const parked = new Gate();
    const go = new Gate();
    const holder = parkAfterCourseLock(session(), parked, go);
    const waiter = session();
    const holding = start(() => as(holder, () => restoreCourse(fx.wsId, fx.courseId)));
    await parked.promise;
    const r = await outcome(accept(waiter, fx, q.id, "k1")); // waits for the lock until lock_timeout expires; the holder stays parked the whole time
    expect(r).toMatchObject({ ok: false, status: 503, code: "INTAKE_BUSY" });
    expect(await counts(fx)).toMatchObject({ jobs: 0, reserve: 0, other: 0, available: CREDITS, reserved: 0 });
    go.open();
    await holding;
    const job = await accept(session(), fx, q.id, "k1");
    expect((await jobRow(job.id)).quoteId).toBe(q.id);
    expect(await counts(fx)).toMatchObject({ jobs: 1, reserve: 1 });
  }, 60_000);

  it("E2. a Course lock held longer than lock_timeout turns QUOTE creation into 503 INTAKE_BUSY and stores no quote", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const holder = parkAfterCourseLock(session(), parked, go);
    const waiter = session();
    const holding = start(() => as(holder, () => restoreCourse(fx.wsId, fx.courseId)));
    await parked.promise;
    const r = await outcome(quote(waiter, fx));
    expect(r).toMatchObject({ ok: false, status: 503, code: "INTAKE_BUSY" });
    expect((await counts(fx)).quotes).toBe(0);
    go.open();
    await holding;
  }, 60_000);

  it("F1. no provider call, spend attempt or provider-spend counter is created by quote creation or acceptance (they stay database-only)", async () => {
    const fx = await fixture();
    const q = await quote(session(), fx);
    await accept(session(), fx, q.id, "k1");
    expect(await admin.providerExecutionAttempt.count({ where: { workspaceId: fx.wsId } })).toBe(0);
  }, 60_000);
});
