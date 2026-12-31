import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, failVisiblyIfRejected, newSessionClient, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { runClaimedJob } from "../src/modules/generation/generation.worker";
import { createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";

/**
 * UX-3C.5A.4B.5.6-Fix3 (H17). REAL-POSTGRES concurrency of a script_edit OPERATOR_HOLD against new quote ACCEPTANCE, through the REAL worker preflight (the hold writer: the fenced UPDATE INSIDE the Course-locked
 * transaction, parked right after the write with the Course lock still held) and the REAL `createGenerationJob` (the acceptance path: Course lock, then the held-job guard, then RESERVE). Blocking is
 * proven with pg_blocking_pids (the waiter's blocker set must contain the parked holder's backend), never by timing. NONZERO reservations; exact RESERVE / CHARGE / RELEASE assertions. No provider is
 * reachable from any scenario (the held job is refused before it; accepted jobs are never run). PREPARED, OPT-IN, NOT EXECUTED by the implementer.
 * Bounded waits: every parked transaction is released well inside the 3 s Course lock_timeout of the waiting transaction (waits are capped at 2.5 s).
 */

const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.6-Fix1 H17 script_edit hold vs acceptance", setup);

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
const MAX_TEMP_SESSIONS_PER_TEST = 3; // parked holder + competing session + one spare (admin and probe are suite-level)

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.6-Fix1 H17 script_edit hold vs acceptance (real Postgres, prepared; not run by the implementer)", () => {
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
  /** The waiter is blocked AND the holder's backend is in pg_blocking_pids(waiter): the interaction is the intended lock, not incidental waiting. */
  const waitBlockedBy = (waiter: number, holder: number, what: string) =>
    waitUntil(async () => (await probe.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE pid = ${waiter} AND wait_event_type = 'Lock' AND ${holder} = ANY(pg_blocking_pids(pid))`)[0]!.n > 0n, `session ${waiter} blocked BY session ${holder} (${what})`);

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

  const bindIf = (v: unknown, t: object) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v);
  /** Parks the session's first interactive transaction (once) right AFTER a statement matched: a raw query whose text includes `rawIncludes`, or a delegate call `delegate.method`. */
  const parkAt = (real: PrismaClient, parked: Gate, go: Gate, at: { rawIncludes?: string[]; call?: [string, string]; txPid?: { pid?: number } }): PrismaClient => {
    let done = false;
    // R3-Fix2 (F87): when requested, the backend PID is read FROM THE PARKED TRANSACTION ITSELF (`tx`, the interactive-transaction client), so it is by construction the physical connection that holds the Course lock.
    const park = async (tx: object) => {
      if (done) return;
      done = true;
      if (at.txPid) at.txPid.pid = (await (tx as unknown as PrismaClient).$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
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
              if (at.rawIncludes!.every((s) => text.includes(s))) await park(tx);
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
                  await park(tx);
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

  const RESERVED = 100;
  interface Fx { userId: string; wsId: string; courseId: string; lessonId: string; lesson2Id: string; baseId: string; base2Id: string; jobId: string; quoteId: string }
  const doc = { blocks: [{ type: "paragraph", runs: [{ text: "Hello there, this is the lesson script." }] }] };
  const sel = { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } };
  const editInput = (lessonId: string, baseScriptVersionId: string) => ({ lessonId, baseScriptVersionId, workingDoc: doc, selection: sel, command: "make_simpler" });

  async function fixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `b56h-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `b56h-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `b56h-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1_000_000, reservedCredits: RESERVED } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o1", status: "APPROVED" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const mk = async (order: number) => {
      const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order, title: `l${order}` } });
      const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { lessonTitle: `l${order}`, content: "narration", sections: [], sourceReferences: [] } } });
      await admin.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, lastScriptVersionNumber: 1 } });
      return { lessonId: lesson.id, scriptId: script.id };
    };
    const a = await mk(1);
    const b = await mk(2);
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline.id } });
    const stageInput = { lessonId: a.lessonId, baseScriptVersionId: a.scriptId, selection: sel, command: "make_simpler", instructions: null, selectedText: "Hello", surroundingContext: "Hello there" };
    const snapshotJson = { stageInput };
    const quote = await admin.generationQuote.create({ data: { workspaceId: ws.id, courseId: course.id, stage: "script_edit", estimatedCredits: RESERVED, costDriversJson: snapshotJson, expiresAt: new Date(Date.now() + 3_600_000) } });
    const job = await admin.generationJob.create({ data: { courseId: course.id, userId: user.id, stage: "script_edit", status: "RUNNING", inputSnapshot: snapshotJson, quoteId: quote.id, idempotencyKey: `b56h-${n}`, claimedAt: new Date(), provider: "mock" } });
    await admin.creditLedgerEntry.create({ data: { workspaceId: ws.id, type: "RESERVE", amount: RESERVED, jobId: job.id, quoteId: quote.id } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, lessonId: a.lessonId, lesson2Id: b.lessonId, baseId: a.scriptId, base2Id: b.scriptId, jobId: job.id, quoteId: quote.id };
  }

  const jobRow = (id: string) => admin.generationJob.findUniqueOrThrow({ where: { id } });
  const balance = async (fx: Fx) => {
    const b = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } });
    return { available: b.availableCredits, reserved: b.reservedCredits };
  };
  const ledgerOf = async (jobId: string) => (await admin.creditLedgerEntry.findMany({ where: { jobId } })).map((e) => `${e.type}:${e.amount}`).sort();
  const noMoneyOut = async (fx: Fx) => expect((await admin.creditLedgerEntry.findMany({ where: { workspaceId: fx.wsId, type: { in: ["CHARGE", "RELEASE"] } } })).length).toBe(0); // nothing charged or released anywhere
  const noDeadlock = (rs: PromiseSettledResult<unknown>[]) => {
    for (const r of rs) if (r.status === "rejected") expect(String((r.reason as { message?: string })?.message ?? r.reason)).not.toMatch(/deadlock detected|40P01/i);
  };
  /** UNCONFIRMED original evidence whose Lesson identity is still trustworthy (the frozen base row exists): the hold the REAL preflight writes. */
  const corruptEvidence = (fx: Fx) => admin.creditLedgerEntry.updateMany({ where: { jobId: fx.jobId }, data: { quoteId: null } });
  const quoteFor = (s: PrismaClient, fx: Fx, lessonId: string, base: string) => as(s, () => createGenerationQuote(fx.wsId, fx.courseId, "script_edit", editInput(lessonId, base)));
  const accept = (s: PrismaClient, fx: Fx, quoteId: string, key: string) => as(s, () => createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId, idempotencyKey: key }));
  /** The REAL worker preflight on the held-to-be job, its Course-locked transaction parked right AFTER the hold UPDATE (the lock is still held, the hold is uncommitted). */
  async function parkedHolder(fx: Fx) {
    const parked = new Gate();
    const go = new Gate();
    const holder = parkAt(session(), parked, go, { call: ["generationJob", "updateMany"] });
    const pid = await pidOf(holder);
    const running = track(as(holder, async () => runClaimedJob(await jobRow(fx.jobId))));
    return { parked, go, pid, running };
  }
  const refusalCode = (p: Promise<unknown>) => p.then(() => null, (e: { errorCode?: string }) => e?.errorCode ?? "UNCODED");

  it("HOLD FIRST: the REAL hold (parked after its write, Course lock held) queues the acceptance behind the Course lock (pg_blocking_pids); once committed the acceptance is REFUSED with GENERATION_HELD_FOR_REVIEW; no job, no RESERVE, no money", async () => {
    const fx = await fixture();
    const q = await quoteFor(session(), fx, fx.lessonId, fx.baseId); // quoted BEFORE any hold exists
    await corruptEvidence(fx);
    const h = await parkedHolder(fx);
    await h.parked.promise;
    expect((await jobRow(fx.jobId)).status).toBe("RUNNING"); // the hold is not visible while the transaction is parked
    const sB = session();
    const pidB = await pidOf(sB);
    const jobsBefore = await admin.generationJob.count({ where: { courseId: fx.courseId } });
    const accepting = track(accept(sB, fx, q.id, `h1-${randomUUID().slice(0, 6)}`));
    await waitBlockedBy(pidB, h.pid, "acceptance queued behind the parked hold's Course lock");
    h.go.open();
    const settled = await Promise.allSettled([h.running, accepting]);
    expect(settled[0]!.status).toBe("fulfilled");
    expect(settled[1]!.status).toBe("rejected");
    noDeadlock(settled);
    expect(await refusalCode(accepting)).toBe("GENERATION_HELD_FOR_REVIEW");
    const held = await jobRow(fx.jobId);
    expect([held.status, held.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_EVIDENCE_UNCONFIRMED"]);
    expect(await admin.generationJob.count({ where: { courseId: fx.courseId } })).toBe(jobsBefore); // no job was accepted
    expect(await balance(fx)).toEqual({ available: 1_000_000, reserved: RESERVED }); // the held reservation only: nothing new reserved
    expect(await ledgerOf(fx.jobId)).toEqual([`RESERVE:${RESERVED}`]);
    await noMoneyOut(fx);
  }, 90_000);

  it("ACCEPTANCE FIRST: the acceptance (parked after its Course lock) queues the REAL hold behind it; the accepted job is PRESERVED with its own RESERVE; the hold then commits; replay of the accepted key returns the same job (no conflict, no second reservation)", async () => {
    const fx = await fixture();
    const q = await quoteFor(session(), fx, fx.lessonId, fx.baseId);
    await corruptEvidence(fx);
    const parked = new Gate();
    const go = new Gate();
    const txA: { pid?: number } = {};
    const sA = parkAt(session(), parked, go, { rawIncludes: ["FOR NO KEY UPDATE"], txPid: txA });
    const key = `h2-${randomUUID().slice(0, 6)}`;
    const accepting = track(as(sA, () => createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q.id, idempotencyKey: key })));
    await parked.promise; // the acceptance owns the Course lock (and has not yet read the held set / inserted anything)
    const worker = session();
    const pidW = await pidOf(worker);
    // NOT `pidOf(sA)`: while the acceptance transaction is parked it occupies a pooled connection, so a query on `sA` would open a SECOND backend and the pg_blocking_pids check would look at the wrong session.
    const pidA = txA.pid!;
    expect(pidA).toEqual(expect.any(Number));
    const running = track(as(worker, async () => runClaimedJob(await jobRow(fx.jobId))));
    await waitBlockedBy(pidW, pidA, "the hold's preflight queued behind the parked acceptance's Course lock");
    go.open();
    const settled = await Promise.allSettled([accepting, running]);
    noDeadlock(settled);
    expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const accepted = (await accepting) as { id: string };
    const b = await jobRow(accepted.id);
    expect(["QUEUED", "RUNNING"]).toContain(b.status); // accepted before the hold existed: preserved
    expect(await ledgerOf(accepted.id)).toEqual([`RESERVE:${q.estimatedCredits}`]);
    const held = await jobRow(fx.jobId);
    expect([held.status, held.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_EVIDENCE_UNCONFIRMED"]);
    expect(await balance(fx)).toEqual({ available: 1_000_000 - q.estimatedCredits, reserved: RESERVED + q.estimatedCredits });
    await noMoneyOut(fx);
    const replay = (await accept(session(), fx, q.id, key)) as { id: string };
    expect(replay.id).toBe(accepted.id); // existing idempotent replay contract, despite the hold that now exists
    expect(await balance(fx)).toEqual({ available: 1_000_000 - q.estimatedCredits, reserved: RESERVED + q.estimatedCredits });
    expect(await ledgerOf(accepted.id)).toEqual([`RESERVE:${q.estimatedCredits}`]);
  }, 90_000);

  it("UNRELATED Lesson: an acceptance queued behind the parked hold still waits for the Course lock but is then ALLOWED (exactly one new RESERVE); the same-Lesson edit and an unrelated stage are decided by the committed hold", async () => {
    const fx = await fixture();
    const q2 = await quoteFor(session(), fx, fx.lesson2Id, fx.base2Id);
    await corruptEvidence(fx);
    const h = await parkedHolder(fx);
    await h.parked.promise;
    const sB = session();
    const pidB = await pidOf(sB);
    const accepting = track(accept(sB, fx, q2.id, `h3-${randomUUID().slice(0, 6)}`));
    await waitBlockedBy(pidB, h.pid, "unrelated-Lesson acceptance still serialized by the Course lock");
    h.go.open();
    const settled = await Promise.allSettled([h.running, accepting]);
    noDeadlock(settled);
    expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const accepted = (await accepting) as { id: string };
    expect(await ledgerOf(accepted.id)).toEqual([`RESERVE:${q2.estimatedCredits}`]);
    expect((await jobRow(fx.jobId)).status).toBe("OPERATOR_HOLD");
    const s = session();
    expect(await refusalCode(quoteFor(s, fx, fx.lessonId, fx.baseId))).toBe("GENERATION_HELD_FOR_REVIEW"); // same Lesson: refused
    const script = await as(s, () => createGenerationQuote(fx.wsId, fx.courseId, "script", { lessonId: fx.lessonId }));
    expect(script.stage).toBe("script"); // independent stage: allowed
    await noMoneyOut(fx);
  }, 90_000);

  it("MALFORMED held identity written by the REAL hold writer: the conservative course-wide same-stage protection refuses even an UNRELATED Lesson; an independent stage stays allowed", async () => {
    const fx = await fixture();
    const q2 = await quoteFor(session(), fx, fx.lesson2Id, fx.base2Id);
    await admin.generationJob.update({ where: { id: fx.jobId }, data: { inputSnapshot: { stageInput: { lessonId: fx.lessonId } } } }); // the frozen base identity is missing: CORRUPT snapshot
    const h = await parkedHolder(fx);
    await h.parked.promise;
    h.go.open();
    await h.running;
    const held = await jobRow(fx.jobId);
    expect([held.status, held.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_SNAPSHOT_INVALID"]);
    const s = session();
    expect(await refusalCode(accept(s, fx, q2.id, `h4-${randomUUID().slice(0, 6)}`))).toBe("GENERATION_HELD_FOR_REVIEW"); // unrelated Lesson, but the held scope is not trustworthy
    expect(await refusalCode(quoteFor(s, fx, fx.lesson2Id, fx.base2Id))).toBe("GENERATION_HELD_FOR_REVIEW");
    expect((await as(s, () => createGenerationQuote(fx.wsId, fx.courseId, "script", { lessonId: fx.lesson2Id }))).stage).toBe("script");
    expect(await balance(fx)).toEqual({ available: 1_000_000, reserved: RESERVED });
    await noMoneyOut(fx);
  }, 90_000);
});
