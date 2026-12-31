import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dbError, failVisiblyIfRejected, newSessionClient, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { approveScriptVersion, deleteScriptVersion, restoreScriptVersion } from "../src/modules/scripts/scripts.service";
import { editSlideDeckVersion } from "../src/modules/slides/slides.service";

/**
 * UX-3C.5A.4B.5.6-Fix1 (H14, F49 / D70 and F44 / D68). REAL-POSTGRES concurrency regression for atomic ScriptVersion deletion and deck version allocation, using the REAL services.
 * PREPARED, OPT-IN, NOT EXECUTED by the implementer (no PostgreSQL was run in the authoring environment).
 *
 * Determinism (same kit and technique as the F70 files): one real transaction is PARKED right after an exact statement (a gate inside the session's transaction wrapper, released
 * explicitly); the competing session is then started and OBSERVED waiting on a lock through pg_stat_activity (wait_event_type = 'Lock'). No sleep decides an order. Every wait is bounded
 * (2.5 s, below the 3 s transaction-local lock_timeout of the intake lock), every gate is opened and every client disconnected in afterEach, even when an assertion fails.
 * OPT-IN and DEDICATED: SLIDE_PLAN_DB_TEST_URL must name slideplan_r<N>_c<M>_test[_suffix] on a loopback host with every migration applied. Rows are uniquely named (b56-<8hex>) and left behind in
 * the throwaway database.
 */

const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.6-Fix1 F49 / F44 script deletion and deck allocation", setup);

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
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = 2_500): Promise<void> {
  // 2.5 s: outline approval sets lock_timeout = 3 s for its whole transaction, so a parked approval must be released before that.
  const started = Date.now();
  while (!(await cond())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}
const isNowaitConflict = (e: unknown) => {
  const { code, text } = dbError(e);
  return code === "55P03" || /could not obtain lock/i.test(text);
};
const MAX_TEMP_SESSIONS_PER_TEST = 3; // parked holder + competing session + one spare (admin and probe are suite-level)

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.6-Fix1 F49 / F44 script deletion and deck allocation (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = [];
  const temp: PrismaClient[] = [];
  let admin: PrismaClient;
  let probe: PrismaClient;
  const inflight: Promise<unknown>[] = [];
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.push(p.then(() => undefined, () => undefined));
    return p;
  };
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    temp.push(c);
    return c;
  };
  const as = <T>(client: PrismaClient, fn: () => Promise<T>): Promise<T> => routing.run(client as unknown as Record<string | symbol, unknown>, fn);
  const pidOf = async (c: PrismaClient): Promise<number> => (await c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  const isBlocked = async (pid: number) => (await probe.$queryRaw<{ t: string | null }[]>`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${pid}`)[0]?.t === "Lock";
  const waitBlocked = (pid: number, what: string) => waitUntil(() => isBlocked(pid), `session ${pid} blocked on a lock (${what})`);

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    clients.push(admin, probe);
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
    const [cap] = await admin.$queryRaw<{ free: number }[]>`
      SELECT current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
             - (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type = 'client backend') AS free`;
    if (cap!.free < MAX_TEMP_SESSIONS_PER_TEST) throw new Error(`PostgreSQL connection capacity is insufficient: free=${cap!.free}, required=${MAX_TEMP_SESSIONS_PER_TEST}. Nothing was created.`);
  });

  afterEach(async () => {
    const problems: string[] = [];
    for (const g of liveGates.splice(0)) g.open();
    const DEADLINE = Symbol("deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([Promise.allSettled(inflight.splice(0)), new Promise<symbol>((r) => (timer = setTimeout(() => r(DEADLINE), 8_000)))]);
    if (timer) clearTimeout(timer);
    if (outcome === DEADLINE) problems.push("tracked operations were still running after 8 s; this test's clients were NOT disconnected");
    else {
      const results = await Promise.allSettled(temp.splice(0).map((c) => c.$disconnect()));
      results.forEach((r, i) => r.status === "rejected" && problems.push(`temporary client #${i} did not disconnect`));
    }
    vi.restoreAllMocks();
    if (problems.length > 0) throw new Error(`afterEach cleanup problems: ${problems.join("; ")}`);
  });

  afterAll(async () => {
    const results = await Promise.allSettled([...temp.splice(0), ...clients].map((c) => c.$disconnect()));
    const bad = results.filter((r) => r.status === "rejected").length;
    if (bad > 0) throw new Error(`afterAll: ${bad} client(s) did not disconnect cleanly`);
  }, 30_000);

  const settle = async (p: Promise<unknown>): Promise<{ ok: boolean; error?: unknown }> => {
    try {
      await p;
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  };

  const bindIf = (v: unknown, t: object) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v);
  /** Parks the session's first interactive transaction (once) right AFTER a statement matched: a raw query whose text includes `rawIncludes`, or a delegate call `delegate.method`. */
  const parkAt = (real: PrismaClient, parked: Gate, go: Gate, at: { rawIncludes?: string[]; call?: [string, string] }): PrismaClient => {
    let done = false;
    const park = async () => {
      if (done) return;
      done = true;
      parked.open();
      await go.promise;
    };
    const wrapTx = (tx: object): object =>
      new Proxy(tx, {
        get: (t, k) => {
          const v = (t as Record<string | symbol, unknown>)[k];
          if (k === "$queryRaw" && at.rawIncludes) {
            return async (...args: unknown[]) => {
              const result = await (v as (...a: unknown[]) => Promise<unknown>).apply(t, args);
              const text = Array.isArray(args[0]) ? (args[0] as string[]).join("?") : "";
              if (at.rawIncludes!.every((s) => text.includes(s))) await park();
              return result;
            };
          }
          if (at.call && k === at.call[0]) {
            return new Proxy(v as object, {
              get: (dt, dk) => {
                const f = (dt as Record<string | symbol, unknown>)[dk];
                if (dk !== at.call![1]) return bindIf(f, dt);
                return async (...args: unknown[]) => {
                  const result = await (f as (...a: unknown[]) => Promise<unknown>).apply(dt, args);
                  await park();
                  return result;
                };
              },
            });
          }
          return bindIf(v, t);
        },
      });
    return new Proxy(real, {
      get: (target, key) => {
        if (key === "$transaction") return (fn: (tx: object) => Promise<unknown>, opts?: unknown) => (target.$transaction as (f: unknown, p?: unknown) => Promise<unknown>)((tx: object) => fn(wrapTx(tx)), opts);
        return bindIf((target as unknown as Record<string | symbol, unknown>)[key], target);
      },
    }) as PrismaClient;
  };

  /** Observation: can ANOTHER session take FOR NO KEY UPDATE on the Course row right now? false means ANY writer lock is held. */
  const noKeyUpdateAvailable = async (courseId: string): Promise<boolean> => {
    try {
      await probe.$queryRaw`SELECT "id" FROM "Course" WHERE "id" = ${courseId} FOR NO KEY UPDATE NOWAIT`;
      return true;
    } catch (e) {
      if (isNowaitConflict(e)) return false;
      throw e;
    }
  };

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Fixture
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  interface Fx { userId: string; wsId: string; courseId: string; lessonId: string; otherLessonId: string; v1: string; v2: string; outlineId: string }

  /** Course with an APPROVED outline, lesson L with a deletable historical IN_REVIEW draft v1 and the current + approved script v2, and an unrelated lesson M. */
  async function fixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `b56-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `b56-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `b56-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1_000_000, reservedCredits: 0 } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o", status: "APPROVED" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const other = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 2, title: "unrelated" } });
    const content = { lessonTitle: "l", content: "narration", sections: [{ id: "sec", heading: "h", content: "c" }], sourceReferences: [] };
    const v1 = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "IN_REVIEW", contentJson: content } });
    const v2 = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 2, status: "APPROVED", approvedAt: new Date(), contentJson: content } });
    await admin.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: v2.id, currentScriptVersionId: v2.id, lastScriptVersionNumber: 2 } });
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline.id } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, lessonId: lesson.id, otherLessonId: other.id, v1: v1.id, v2: v2.id, outlineId: outline.id };
  }

  const del = (c: PrismaClient, fx: Fx, id = fx.v1) => as(c, () => deleteScriptVersion(fx.wsId, fx.courseId, fx.lessonId, id));
  const approveV = (c: PrismaClient, fx: Fx, id = fx.v1) => as(c, () => approveScriptVersion(fx.wsId, fx.courseId, fx.lessonId, id));
  const restoreV = (c: PrismaClient, fx: Fx, id = fx.v1) => as(c, () => restoreScriptVersion(fx.wsId, fx.courseId, fx.lessonId, id));
  const statusOf = (e: unknown) => (e as { status?: number } | undefined)?.status;
  const state = async (fx: Fx) => {
    const [lesson, v1] = await Promise.all([admin.lesson.findUniqueOrThrow({ where: { id: fx.lessonId } }), admin.scriptVersion.findUnique({ where: { id: fx.v1 } })]);
    return { approved: lesson.approvedScriptVersionId, current: lesson.currentScriptVersionId, v1Exists: v1 !== null, v1Status: v1?.status ?? null };
  };
  const deadlocks = async () => Number((await probe.$queryRaw<{ d: bigint }[]>`SELECT deadlocks AS d FROM pg_stat_database WHERE datname = current_database()`)[0]!.d);

  /** Starts `second` on its own session while `first` is parked after its Course lock, observes it BLOCKED, releases the first and settles both. */
  async function race(opts: { fx: Fx; first: (c: PrismaClient) => Promise<unknown>; second: (c: PrismaClient) => Promise<unknown> }) {
    const parked = new Gate();
    const go = new Gate();
    const firstClient = parkAt(session(), parked, go, { rawIncludes: ["FOR NO KEY UPDATE"] });
    const secondClient = session();
    const secondPid = await pidOf(secondClient);
    const before = await deadlocks();
    const firstOp = track(settle(opts.first(firstClient)));
    await parked.promise;
    const secondOp = track(settle(opts.second(secondClient)));
    await waitBlocked(secondPid, "second session waits for the Course row lock held by the first");
    go.open();
    const [a, b] = await Promise.all([firstOp, secondOp]);
    expect(await deadlocks()).toBe(before); // no deadlock in either order
    return { first: a, second: b };
  }

  it("a valid deletion removes exactly the target row; both Lesson pointers are untouched", async () => {
    const fx = await fixture();
    expect((await settle(del(session(), fx))).ok).toBe(true);
    expect(await state(fx)).toEqual({ approved: fx.v2, current: fx.v2, v1Exists: false, v1Status: null });
  }, 30_000);

  it("DELETE vs APPROVAL, approval first: approval commits, the delete then sees the approved pointer and is refused 409; nothing is deleted or nulled", async () => {
    const fx = await fixture();
    const r = await race({ fx, first: (c) => approveV(c, fx), second: (c) => del(c, fx) });
    expect(r.first.ok).toBe(true);
    expect(r.second.ok).toBe(false);
    expect(statusOf(r.second.error)).toBe(409);
    expect(await state(fx)).toEqual({ approved: fx.v1, current: fx.v2, v1Exists: true, v1Status: "APPROVED" });
  }, 30_000);

  it("DELETE vs APPROVAL, delete first: the delete commits, the approval is then refused; no pointer is nulled or left dangling", async () => {
    const fx = await fixture();
    const r = await race({ fx, first: (c) => del(c, fx), second: (c) => approveV(c, fx) });
    expect(r.first.ok).toBe(true);
    expect(r.second.ok).toBe(false);
    expect(await state(fx)).toEqual({ approved: fx.v2, current: fx.v2, v1Exists: false, v1Status: null });
  }, 30_000);

  it("DELETE vs RESTORE, restore first: restore commits (v1 becomes current), the delete is then refused 409", async () => {
    const fx = await fixture();
    const r = await race({ fx, first: (c) => restoreV(c, fx), second: (c) => del(c, fx) });
    expect(r.first.ok).toBe(true);
    expect(statusOf(r.second.error)).toBe(409);
    expect(await state(fx)).toMatchObject({ current: fx.v1, v1Exists: true });
  }, 30_000);

  it("DELETE vs RESTORE, delete first: the delete commits, the restore is then refused; the current pointer is not nulled", async () => {
    const fx = await fixture();
    const r = await race({ fx, first: (c) => del(c, fx), second: (c) => restoreV(c, fx) });
    expect(r.first.ok).toBe(true);
    expect(r.second.ok).toBe(false);
    expect(await state(fx)).toEqual({ approved: fx.v2, current: fx.v2, v1Exists: false, v1Status: null });
  }, 30_000);

  it("DELETE vs an UNLOCKED dependent insert (a deck row for v1 inserted without the Course lock): the DELETE waits on the foreign-key lock, then the exact FK violation is mapped to 409; the row survives", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const holder = session();
    const holderOp = track(
      holder.$transaction(async (tx) => {
        await tx.slideDeckVersion.create({ data: { lessonId: fx.lessonId, courseId: fx.courseId, scriptVersionId: fx.v1, version: 1, slideJson: { slides: [] }, status: "IN_REVIEW" } });
        parked.open();
        await go.promise;
      }),
    );
    await parked.promise;
    const deleter = session();
    const pid = await pidOf(deleter);
    const op = track(settle(del(deleter, fx)));
    await waitBlocked(pid, "the delete waits for the uncommitted referencing row (foreign-key share lock)");
    go.open();
    await holderOp;
    const res = await op;
    expect(res.ok).toBe(false);
    expect(statusOf(res.error)).toBe(409); // NOT a 500: only the four dependent-FK violations are mapped
    expect(await state(fx)).toMatchObject({ v1Exists: true });
  }, 30_000);

  it("DELETE vs Slide Plan publication's lock set (Course FOR KEY SHARE, ScriptVersion FOR SHARE): the delete is NOT blocked at the Course row, holds its own Course lock, and waits only on the ScriptVersion row until publication ends", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const holder = session();
    const holderOp = track(
      holder.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Course" WHERE "id" = ${fx.courseId} FOR KEY SHARE`;
        await tx.$queryRaw`SELECT "id" FROM "ScriptVersion" WHERE "id" = ${fx.v1} FOR SHARE`;
        parked.open();
        await go.promise;
      }),
    );
    await parked.promise;
    const deleter = session();
    const pid = await pidOf(deleter);
    const op = track(settle(del(deleter, fx)));
    await waitBlocked(pid, "the delete waits on the ScriptVersion row share lock");
    expect(await noKeyUpdateAvailable(fx.courseId)).toBe(false); // the deleter already holds Course FOR NO KEY UPDATE: it passed the Course lock while publication held KEY SHARE
    go.open();
    await holderOp;
    expect((await op).ok).toBe(true);
    expect((await state(fx)).v1Exists).toBe(false);
  }, 30_000);

  it("a refused deletion never nulls a Lesson pointer: approved pointer on an IN_REVIEW row and current pointer on a historical row are both preserved", async () => {
    const fx = await fixture();
    await admin.lesson.update({ where: { id: fx.lessonId }, data: { approvedScriptVersionId: fx.v1 } });
    expect(statusOf((await settle(del(session(), fx))).error)).toBe(409);
    expect(await state(fx)).toMatchObject({ approved: fx.v1, current: fx.v2, v1Exists: true });
    await admin.lesson.update({ where: { id: fx.lessonId }, data: { approvedScriptVersionId: fx.v2, currentScriptVersionId: fx.v1 } });
    expect(statusOf((await settle(del(session(), fx))).error)).toBe(409);
    expect(await state(fx)).toMatchObject({ approved: fx.v2, current: fx.v1, v1Exists: true });
  }, 30_000);

  it("a4b2 regression preserved: deletion does not wait for a row lock held on an UNRELATED Lesson of the same course", async () => {
    const fx = await fixture();
    const parked = new Gate();
    const go = new Gate();
    const holder = session();
    const holderOp = track(
      holder.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${fx.otherLessonId} FOR UPDATE`;
        parked.open();
        await go.promise;
      }),
    );
    await parked.promise;
    const res = await Promise.race([settle(del(session(), fx)), sleep(2_500).then(() => "TIMED_OUT" as const)]);
    expect(res).not.toBe("TIMED_OUT");
    expect((res as { ok: boolean }).ok).toBe(true);
    go.open();
    await holderOp;
  }, 30_000);

  it("F44 concurrent deck edits allocate DISTINCT consecutive versions under the Course lock (no unique violation, no duplicate)", async () => {
    const fx = await fixture();
    await admin.slideDeckVersion.create({ data: { lessonId: fx.lessonId, courseId: fx.courseId, scriptVersionId: fx.v2, version: 1, slideJson: { slides: [] }, status: "IN_REVIEW" } });
    const slides = [{ id: "s1", order: 1, title: "t", bullets: ["b"], mapping: { scriptVersionId: fx.v2, scriptSectionId: "sec" } }];
    const edit = (c: PrismaClient) => as(c, () => editSlideDeckVersion(fx.wsId, fx.courseId, fx.lessonId, { slides } as never));
    const r = await race({ fx, first: edit, second: edit });
    expect(r.first.ok).toBe(true);
    expect(r.second.ok).toBe(true);
    const versions = (await admin.slideDeckVersion.findMany({ where: { lessonId: fx.lessonId }, orderBy: { version: "asc" } })).map((d) => d.version);
    expect(versions).toEqual([1, 2, 3]);
  }, 30_000);
});
