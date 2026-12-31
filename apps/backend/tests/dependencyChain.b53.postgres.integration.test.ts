import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dbError, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

/** Application services read the default Prisma singleton; it is routed PER ASYNC CALL CHAIN to an explicit single-connection session client (same technique as A.4B.2 / A.4B.3). */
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
import { createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { approveScriptVersion } from "../src/modules/scripts/scripts.service";
import { approveSlideDeckVersion } from "../src/modules/slides/slides.service";
import { approveAudioVersion } from "../src/modules/voice/voice.service";

/**
 * UX-3C.5A.4B.5.3 REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ with the full migration
 * history applied. Fixtures are committed and removed by exact id in afterAll.
 *
 * SYNCHRONIZATION: (1) a session's backend PID is read BEFORE any operation occupies its only connection; (2) "blocked" is OBSERVED on an independent probe session (pg_stat_activity), never
 * inferred from time; (3) every started operation gets its rejection handler at start (track) and ALL operations are settled, after every gate is released, before fixtures are removed.
 * The ONE intrinsic wait is the bounded-contention case (the 3 s transaction-local lock_timeout). Concurrent-order assertions state INVARIANTS (never "this one must win"): PostgreSQL does not
 * promise a grant order between two waiters, so the two strict orders are covered SEQUENTIALLY and the concurrent case asserts that either order is consistent.
 *
 * This file does NOT prove global deadlock freedom: it proves the listed paths do not deadlock (SQLSTATE 40P01 always fails).
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.3", setup);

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

type Outcome = "OK" | "SUPERSEDED" | "PARENT_SUPERSEDED" | "BUSY" | "STALE_BASE" | "DEADLOCK" | "OTHER";
function classify(e: unknown): Outcome {
  const { code, text } = dbError(e);
  const err = e as { code?: string; errorCode?: string; status?: number; message?: string } | null;
  if (code === "40P01" || /deadlock detected/i.test(text) || err?.code === "P2034") return "DEADLOCK";
  if (err?.errorCode === "QUOTE_BASIS_SUPERSEDED") return "SUPERSEDED";
  if (err?.errorCode === "APPROVAL_PARENT_SUPERSEDED") return "PARENT_SUPERSEDED";
  if (err?.errorCode === "INTAKE_BUSY" || code === "55P03") return "BUSY";
  if (err?.status === 409) return "STALE_BASE";
  return "OTHER";
}
const settle = async <T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; outcome: Outcome; error: unknown }> =>
  p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, outcome: classify(error), error }));

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.3 dependency validators and Course-first approvals (real Postgres, prepared; not run by the implementer)", () => {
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
    await run("pointers", () => admin.lesson.updateMany({ where: { courseId: ids }, data: { approvedScriptVersionId: null, currentScriptVersionId: null, approvedSlideDeckVersionId: null, approvedAudioVersionId: null, approvedVideoVersionId: null } }));
    await run("ledger", () => admin.creditLedgerEntry.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("jobs", () => admin.generationJob.deleteMany({ where: { courseId: ids } }));
    await run("quotes", () => admin.generationQuote.deleteMany({ where: { courseId: ids } }));
    await run("balances", () => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: { in: created.workspaces } } }));
    await run("videos", () => admin.videoVersion.deleteMany({ where: { courseId: ids } }));
    await run("audio", () => admin.audioVersion.deleteMany({ where: { courseId: ids } }));
    await run("decks", () => admin.slideDeckVersion.deleteMany({ where: { courseId: ids } }));
    await run("scripts", () => admin.scriptVersion.deleteMany({ where: { courseId: ids } }));
    await run("lessons", () => admin.lesson.deleteMany({ where: { courseId: ids } }));
    await run("modules", () => admin.module.deleteMany({ where: { courseId: ids } }));
    await run("outlines", () => admin.outlineVersion.deleteMany({ where: { courseId: ids } }));
    await run("canonicals", () => admin.canonicalBriefVersion.deleteMany({ where: { courseId: ids } }));
    await run("snapshots", () => admin.courseBriefVersion.deleteMany({ where: { courseId: ids } }));
    await run("courses", () => admin.course.deleteMany({ where: { id: ids } }));
    await run("workspaces", () => admin.workspace.deleteMany({ where: { id: { in: created.workspaces } } }));
    await run("users", () => admin.user.deleteMany({ where: { id: { in: created.users } } }));
    const results = await Promise.allSettled(clients.map((c) => c.$disconnect()));
    results.forEach((r, i) => r.status === "rejected" && problems.push(`client #${i} did not disconnect cleanly`));
    if (problems.length > 0) throw new Error(`afterAll cleanup problems: ${problems.join("; ")}`);
  }, 60_000);

  interface Fx { userId: string; wsId: string; courseId: string }
  interface Chain { lessonId: string; scriptId: string; script2Id: string; deckId: string; audioId: string }

  /** A course with a complete, APPROVED script -> deck -> audio chain on one lesson, a second IN_REVIEW script (the approval target) and a funded workspace. */
  async function fixture(): Promise<{ fx: Fx; c: Chain }> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `b53-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `b53-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `b53-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o", status: "APPROVED" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const content = { lessonTitle: "l", content: "Narration text for the dependency tests.", sections: [], sourceReferences: [] };
    const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", contentJson: content } });
    const script2 = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 2, status: "IN_REVIEW", contentJson: content } });
    const deck = await admin.slideDeckVersion.create({ data: { lessonId: lesson.id, courseId: course.id, scriptVersionId: script.id, version: 1, status: "APPROVED", slideJson: { slides: [] } } });
    const audio = await admin.audioVersion.create({ data: { lessonId: lesson.id, courseId: course.id, scriptVersionId: script.id, version: 1, status: "APPROVED" } });
    await admin.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, approvedSlideDeckVersionId: deck.id, approvedAudioVersionId: audio.id, lastScriptVersionNumber: 2 } });
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline.id } });
    return { fx: { userId: user.id, wsId: ws.id, courseId: course.id }, c: { lessonId: lesson.id, scriptId: script.id, script2Id: script2.id, deckId: deck.id, audioId: audio.id } };
  }

  /** Holds the REAL Course lock (the shared helper) until release(). */
  function holdCourseLock(c: PrismaClient, fx: Fx) {
    const locked = new Gate();
    const release = new Gate();
    const done = track(c.$transaction(async (tx) => {
      await lockCourseForWrite(tx, fx.courseId, fx.wsId);
      locked.open();
      await release.promise;
    }, { timeout: 60_000, maxWait: 10_000 }));
    return { locked: locked.promise, release: () => release.open(), done };
  }

  const voiceQuote = (s: PrismaClient, fx: Fx, c: Chain) => as(s, () => createGenerationQuote(fx.wsId, fx.courseId, "voice", { lessonId: c.lessonId, voiceId: "mock-voice-alex" }));
  const accept = (s: PrismaClient, fx: Fx, quoteId: string, key: string) => as(s, () => createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId, idempotencyKey: key }));
  const money = async (fx: Fx) => ({
    jobs: await admin.generationJob.count({ where: { courseId: fx.courseId } }),
    reserves: await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId } }),
    balance: await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }).then((b) => [b.availableCredits, b.reservedCredits]),
  });
  const pointers = async (c: Chain) => {
    const l = await admin.lesson.findUniqueOrThrow({ where: { id: c.lessonId } });
    return { script: l.approvedScriptVersionId, deck: l.approvedSlideDeckVersionId, audio: l.approvedAudioVersionId };
  };

  // ---- valid chain / strict orders (sequential, deterministic) ----

  it("a valid current chain is accepted: one job, one reservation", async () => {
    const { fx, c } = await fixture();
    const s = session();
    const quote = await voiceQuote(s, fx, c);
    const job = await accept(s, fx, quote.id, "ok-1");
    expect(job.stage).toBe("voice");
    const m = await money(fx);
    expect(m.jobs).toBe(1);
    expect(m.reserves).toBe(1);
    expect(m.balance[1]).toBeGreaterThan(0);
  }, 60_000);

  it("ORDER 1 (approval first): after the script approval commits, accepting the earlier quote is refused with exact financial invariants and the quote stays unconsumed", async () => {
    const { fx, c } = await fixture();
    const s = session();
    const quote = await voiceQuote(s, fx, c);
    const before = await money(fx);
    await as(s, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id));
    const r = await settle(accept(s, fx, quote.id, "order1"));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.outcome).toBe("SUPERSEDED");
    expect(await money(fx)).toEqual(before);
    expect(await admin.generationJob.count({ where: { quoteId: quote.id } })).toBe(0);
  }, 60_000);

  it("ORDER 2 (acceptance first): the job keeps its immutable snapshot and a later approval does not change it", async () => {
    const { fx, c } = await fixture();
    const s = session();
    const quote = await voiceQuote(s, fx, c);
    const job = await accept(s, fx, quote.id, "order2");
    const frozen = (await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).inputSnapshot;
    await as(s, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id));
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).inputSnapshot).toEqual(frozen);
    expect((await money(fx)).jobs).toBe(1);
  }, 60_000);

  it("replay-first idempotency is preserved: the same key returns the same job even after the chain was superseded", async () => {
    const { fx, c } = await fixture();
    const s = session();
    const quote = await voiceQuote(s, fx, c);
    const job = await accept(s, fx, quote.id, "replay-1");
    await as(s, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id));
    const again = await accept(s, fx, quote.id, "replay-1");
    expect(again.id).toBe(job.id);
    const m = await money(fx);
    expect(m.jobs).toBe(1);
    expect(m.reserves).toBe(1);
  }, 60_000);

  it("a deck or audio built from a script that is no longer approved cannot be approved, and nothing moves", async () => {
    const { fx, c } = await fixture();
    const s = session();
    await as(s, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)); // stales deck + audio of script 1 and moves the pointer
    const oldDeck = await admin.slideDeckVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, scriptVersionId: c.scriptId, version: 2, status: "IN_REVIEW", slideJson: { slides: [] } } });
    const oldAudio = await admin.audioVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, scriptVersionId: c.scriptId, version: 2, status: "IN_REVIEW" } });
    const before = await pointers(c);
    const d = await settle(as(s, () => approveSlideDeckVersion(fx.wsId, fx.courseId, c.lessonId, oldDeck.id)));
    const a = await settle(as(s, () => approveAudioVersion(fx.wsId, fx.courseId, c.lessonId, oldAudio.id)));
    expect(!d.ok && d.outcome).toBe("PARENT_SUPERSEDED");
    expect(!a.ok && a.outcome).toBe("PARENT_SUPERSEDED");
    expect(await pointers(c)).toEqual(before);
    expect((await admin.slideDeckVersion.findUniqueOrThrow({ where: { id: oldDeck.id } })).status).toBe("IN_REVIEW");
  }, 60_000);

  // ---- concurrency ----

  it("approval and acceptance queued behind the Course lock both complete without deadlock, and the outcome is internally consistent either way", async () => {
    const { fx, c } = await fixture();
    const quoteSession = session();
    const quote = await voiceQuote(quoteSession, fx, c);
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sApprove = session();
    const sAccept = session();
    const pApprove = await pidOf(sApprove);
    const pAccept = await pidOf(sAccept);
    const approval = start(() => as(sApprove, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)));
    await waitBlocked(pApprove, "approval behind the Course lock");
    const acceptance = start(() => as(sAccept, () => accept(sAccept, fx, quote.id, "race-1")));
    await waitBlocked(pAccept, "acceptance behind the Course lock");
    holder.release();
    const [ra, rj] = await Promise.all([settle(approval), settle(acceptance)]);
    await holder.done;
    expect([ra.ok ? "OK" : ra.outcome, rj.ok ? "OK" : rj.outcome].some((o) => o === "DEADLOCK" || o === "OTHER")).toBe(false);
    expect(ra.ok).toBe(true);
    const m = await money(fx);
    // INVARIANT: a job exists iff acceptance succeeded, and a refused acceptance changed no financial row.
    expect(m.jobs).toBe(rj.ok ? 1 : 0);
    expect(m.reserves).toBe(rj.ok ? 1 : 0);
    if (!rj.ok) expect(rj.outcome).toBe("SUPERSEDED");
  }, 90_000);

  it("two concurrent script approvals serialize behind the Course lock: no deadlock, exactly one approved pointer", async () => {
    const { fx, c } = await fixture();
    const extra = await admin.scriptVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, outlineVersionId: (await admin.scriptVersion.findUniqueOrThrow({ where: { id: c.scriptId } })).outlineVersionId, version: 3, status: "IN_REVIEW", contentJson: {} } });
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const s1 = session();
    const s2 = session();
    const p1 = await pidOf(s1);
    const p2 = await pidOf(s2);
    const a1 = start(() => as(s1, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)));
    await waitBlocked(p1, "first approval");
    const a2 = start(() => as(s2, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, extra.id)));
    await waitBlocked(p2, "second approval");
    holder.release();
    const results = await Promise.all([settle(a1), settle(a2)]);
    await holder.done;
    expect(results.every((r) => r.ok)).toBe(true);
    const final = (await pointers(c)).script;
    expect([c.script2Id, extra.id]).toContain(final);
    expect((await admin.scriptVersion.count({ where: { lessonId: c.lessonId, status: "APPROVED" } }))).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("Slide Plan lock compatibility: an approval waits behind a ScriptVersion SHARE + Lesson SHARE holder (the plan-creation lock set) and completes after it, without deadlock", async () => {
    const { fx, c } = await fixture();
    const planSession = session();
    const lockedGate = new Gate();
    const releaseGate = new Gate();
    const plan = track(planSession.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ScriptVersion" WHERE "id" = ${c.scriptId} FOR SHARE`;
      await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${c.lessonId} FOR SHARE`;
      lockedGate.open();
      await releaseGate.promise;
    }, { timeout: 60_000, maxWait: 10_000 }));
    await lockedGate.promise;
    const sApprove = session();
    const pApprove = await pidOf(sApprove);
    const approval = start(() => as(sApprove, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)));
    await waitBlocked(pApprove, "approval behind the Slide Plan SHARE locks");
    releaseGate.open();
    await plan;
    expect((await settle(approval)).ok).toBe(true);
    expect((await pointers(c)).script).toBe(c.script2Id);
  }, 90_000);

  it("bounded contention: an approval behind a long Course-lock holder is refused with the existing 503 INTAKE_BUSY after the 3 s lock timeout and changes nothing", async () => {
    const { fx, c } = await fixture();
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const before = await pointers(c);
    const s = session();
    const r = await settle(as(s, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)));
    expect(!r.ok && r.outcome).toBe("BUSY");
    expect(await pointers(c)).toEqual(before);
    holder.release();
    await holder.done;
  }, 60_000);
});
