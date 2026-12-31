import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dbError, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

/** Application services read the default Prisma singleton; it is routed PER ASYNC CALL CHAIN to an explicit single-connection session client (same technique as A.4B.2 / A.4B.3 / B5.3). */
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
import { approveScriptVersion, editScriptVersion } from "../src/modules/scripts/scripts.service";
import { approveSlideDeckVersion } from "../src/modules/slides/slides.service";
import { approveStrategyVersion } from "../src/modules/strategy/strategy.service";
import { approveVideoVersion } from "../src/modules/video/video.service";

/**
 * UX-3C.5A.4B.5.3-Fix1 (D24) REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ with the full migration
 * history applied. Fixtures are committed and removed by exact id in afterAll.
 *
 * SYNCHRONIZATION. (1) a session's backend PID is read BEFORE any operation occupies its only connection; (2) "blocked" is OBSERVED on an independent probe session (pg_stat_activity), never
 * inferred from time; (3) every started operation gets its rejection handler at start (track) and ALL operations are settled, after every gate is released, before fixtures are removed.
 * The ONE intrinsic wait is the bounded-contention case (the 3 s transaction-local lock_timeout).
 *
 * ORDERS. PostgreSQL does not promise a grant order between two waiters, so BOTH strict orders are exercised in two deterministic ways: (a) SEQUENTIALLY through the real service paths, and
 * (b) where one side can be parked deterministically MID-TRANSACTION, by an external session holding a row lock that the real writer needs LATE (its Lesson UPDATE), so the writer provably
 * holds its earlier locks while the other side is observed blocked. The concurrent queue case asserts INVARIANTS (never "this one must win").
 *
 * SLIDE PLAN. The real Slide Plan approval path (slidePlans.approval.service.ts) takes ScriptVersion FOR SHARE then Lesson FOR UPDATE; that exact lock set is replayed by raw SQL here
 * (the Slide Plan fixtures and availability gates are not reproduced). It is checked against the REAL script approval writer in both orders; SHARE/SHARE compatibility alone is not claimed.
 *
 * This file does NOT prove global deadlock freedom: it proves the listed paths do not deadlock (SQLSTATE 40P01 always fails).
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.5.3-Fix1", setup);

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

type Outcome = "OK" | "SUPERSEDED" | "PARENT_SUPERSEDED" | "BUSY" | "CONFLICT" | "DEADLOCK" | "OTHER";
function classify(e: unknown): Outcome {
  const { code, text } = dbError(e);
  const err = e as { code?: string; errorCode?: string; status?: number } | null;
  if (code === "40P01" || /deadlock detected/i.test(text) || err?.code === "P2034") return "DEADLOCK";
  if (err?.errorCode === "QUOTE_BASIS_SUPERSEDED") return "SUPERSEDED";
  if (err?.errorCode === "APPROVAL_PARENT_SUPERSEDED") return "PARENT_SUPERSEDED";
  if (err?.errorCode === "INTAKE_BUSY" || code === "55P03") return "BUSY";
  if (err?.status === 409) return "CONFLICT";
  return "OTHER";
}
const settle = async <T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; outcome: Outcome; error: unknown }> =>
  p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, outcome: classify(error), error }));
const outcomeOf = (r: { ok: true } | { ok: false; outcome: Outcome }): Outcome => (r.ok ? "OK" : r.outcome);

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.3-Fix1 dependency chain completeness (real Postgres, prepared; not run by the implementer)", () => {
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
    await run("pointers", () =>
      admin.lesson.updateMany({
        where: { courseId: ids },
        data: { approvedScriptVersionId: null, currentScriptVersionId: null, approvedSlideDeckVersionId: null, approvedAudioVersionId: null, approvedVideoVersionId: null },
      }),
    );
    await run("course pointers", () => admin.course.updateMany({ where: { id: ids }, data: { approvedStrategyVersionId: null, approvedOutlineVersionId: null } }));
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
    await run("strategy selections", () => admin.strategyVersion.updateMany({ where: { courseId: ids }, data: { selectedOptionId: null } }));
    await run("strategy options", () => admin.strategyOption.deleteMany({ where: { strategyVersion: { courseId: ids } } }));
    await run("strategies", () => admin.strategyVersion.deleteMany({ where: { courseId: ids } }));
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
  interface Chain { lessonId: string; scriptId: string; script2Id: string; deckId: string; deck2Id: string; audioId: string; videoId: string; strategyA: string; strategyB: string }

  /**
   * A funded course with: canonical -> strategy A (APPROVED, the course pointer) -> outline (APPROVED, strategy A) -> lesson with an APPROVED script (current), an IN_REVIEW second script,
   * an APPROVED deck + audio on script 1, an IN_REVIEW video pinned to them, an IN_REVIEW second deck on script 1, and an IN_REVIEW strategy B (option selected) ready to replace A.
   */
  async function fixture(): Promise<{ fx: Fx; c: Chain }> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `b53f1-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `b53f1-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `b53f1-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    const snapshot = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), dataJson: {} } });
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: snapshot.id, contentJson: {}, status: "APPROVED" } });
    const stratA = await admin.strategyVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: 1, strategyJson: {}, approvalStatus: "APPROVED", approvedAt: new Date() } });
    const stratB = await admin.strategyVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, version: 2, strategyJson: {}, approvalStatus: "IN_REVIEW" } });
    const optB = await admin.strategyOption.create({ data: { strategyVersionId: stratB.id, label: "b", generatedContentJson: {} } });
    await admin.strategyVersion.update({ where: { id: stratB.id }, data: { selectedOptionId: optB.id } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canonical.id, strategyVersionId: stratA.id, version: Math.floor(Math.random() * 1e6), title: "o", status: "APPROVED" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const content = { lessonTitle: "l", content: "Narration text for the dependency tests.", sections: [], sourceReferences: [] };
    const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", contentJson: content } });
    const script2 = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 2, status: "IN_REVIEW", contentJson: content } });
    const deck = await admin.slideDeckVersion.create({ data: { lessonId: lesson.id, courseId: course.id, scriptVersionId: script.id, version: 1, status: "APPROVED", slideJson: { slides: [] } } });
    const deck2 = await admin.slideDeckVersion.create({ data: { lessonId: lesson.id, courseId: course.id, scriptVersionId: script.id, version: 2, status: "IN_REVIEW", slideJson: { slides: [] } } });
    const audio = await admin.audioVersion.create({ data: { lessonId: lesson.id, courseId: course.id, scriptVersionId: script.id, version: 1, status: "APPROVED" } });
    const video = await admin.videoVersion.create({ data: { lessonId: lesson.id, courseId: course.id, deckVersionId: deck.id, audioVersionId: audio.id, version: 1, status: "IN_REVIEW" } });
    await admin.lesson.update({
      where: { id: lesson.id },
      data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, approvedSlideDeckVersionId: deck.id, approvedAudioVersionId: audio.id, lastScriptVersionNumber: 2 },
    });
    await admin.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline.id, approvedStrategyVersionId: stratA.id } });
    return {
      fx: { userId: user.id, wsId: ws.id, courseId: course.id },
      c: { lessonId: lesson.id, scriptId: script.id, script2Id: script2.id, deckId: deck.id, deck2Id: deck2.id, audioId: audio.id, videoId: video.id, strategyA: stratA.id, strategyB: stratB.id },
    };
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
  /** Holds a row lock the real approval writers need LATE (the Lesson UPDATE), so a started approval provably holds its earlier locks while parked. */
  function holdLessonForUpdate(c: PrismaClient, lessonId: string) {
    const locked = new Gate();
    const release = new Gate();
    const done = track(c.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${lessonId} FOR UPDATE`;
      locked.open();
      await release.promise;
    }, { timeout: 60_000, maxWait: 10_000 }));
    return { locked: locked.promise, release: () => release.open(), done };
  }
  /** The Slide Plan approval lock set (slidePlans.approval.service.ts): ScriptVersion FOR SHARE, then Lesson FOR UPDATE. Returns the final observed script/pointer state. */
  function slidePlanLockSet(c: PrismaClient, ch: Chain) {
    const holdingScript = new Gate();
    const holding = new Gate();
    const release = new Gate();
    const done = track(c.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ScriptVersion" WHERE "id" = ${ch.scriptId} FOR SHARE`;
      holdingScript.open();
      await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${ch.lessonId} FOR UPDATE`;
      holding.open();
      await release.promise;
      const pointer = (await tx.lesson.findUniqueOrThrow({ where: { id: ch.lessonId } })).approvedScriptVersionId;
      const script2 = (await tx.scriptVersion.findUniqueOrThrow({ where: { id: ch.script2Id } })).status;
      return { pointer, script2 };
    }, { timeout: 60_000, maxWait: 10_000 }));
    return { holdingScript: holdingScript.promise, holding: holding.promise, release: () => release.open(), done };
  }

  const voiceQuote = (s: PrismaClient, fx: Fx, c: Chain) => as(s, () => createGenerationQuote(fx.wsId, fx.courseId, "voice", { lessonId: c.lessonId, voiceId: "mock-voice-alex" }));
  const accept = (s: PrismaClient, fx: Fx, quoteId: string, key: string) => as(s, () => createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId, idempotencyKey: key }));
  const edit = (s: PrismaClient, fx: Fx, c: Chain, baseVersionId: string, content: string) =>
    as(s, () => editScriptVersion(fx.wsId, fx.courseId, c.lessonId, { content, baseVersionId } as never));
  const money = async (fx: Fx) => ({
    jobs: await admin.generationJob.count({ where: { courseId: fx.courseId } }),
    reserves: await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId } }),
    balance: await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }).then((b) => [b.availableCredits, b.reservedCredits]),
  });
  const lessonState = async (c: Chain) => {
    const l = await admin.lesson.findUniqueOrThrow({ where: { id: c.lessonId } });
    return { approvedScript: l.approvedScriptVersionId, currentScript: l.currentScriptVersionId, deck: l.approvedSlideDeckVersionId, audio: l.approvedAudioVersionId, video: l.approvedVideoVersionId };
  };
  const scriptCount = (c: Chain) => admin.scriptVersion.count({ where: { lessonId: c.lessonId } });
  const noBadOutcome = (...rs: Outcome[]) => expect(rs.some((o) => o === "DEADLOCK" || o === "OTHER")).toBe(false);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // 1. Script-edit proposal application vs script approval (both orders)
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------

  it("EDIT-vs-APPROVAL order 1 (edit first, sequential): the edit applies on its current base, then the approval still succeeds; dependency state is consistent", async () => {
    const { fx, c } = await fixture();
    const s = session();
    const edited = await edit(s, fx, c, c.scriptId, "Edited narration one.");
    const approved = await as(s, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id));
    expect(approved.id).toBe(c.script2Id);
    const st = await lessonState(c);
    expect(st.approvedScript).toBe(c.script2Id);
    expect(st.currentScript).toBe(edited.id);
    expect(await scriptCount(c)).toBe(3);
    expect((await admin.slideDeckVersion.findUniqueOrThrow({ where: { id: c.deckId } })).status).toBe("STALE"); // the approval staled the old script's dependents
  }, 60_000);

  it("EDIT-vs-APPROVAL order 2 (approval first, sequential): the approval commits, then the edit on the still-current base applies; no lost update, same final state", async () => {
    const { fx, c } = await fixture();
    const s = session();
    await as(s, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id));
    const edited = await edit(s, fx, c, c.scriptId, "Edited narration two.");
    const st = await lessonState(c);
    expect(st.approvedScript).toBe(c.script2Id);
    expect(st.currentScript).toBe(edited.id);
    expect(await scriptCount(c)).toBe(3);
  }, 60_000);

  it("EDIT-vs-APPROVAL mid-transaction: an approval parked on its late Lesson UPDATE holds the Course lock, so the edit is observed BLOCKED behind it, then applies; no deadlock, bounded", async () => {
    const { fx, c } = await fixture();
    const lessonHolder = holdLessonForUpdate(session(), c.lessonId);
    await lessonHolder.locked;
    const sApprove = session();
    const sEdit = session();
    const pApprove = await pidOf(sApprove);
    const pEdit = await pidOf(sEdit);
    const approval = start(() => as(sApprove, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)));
    await waitBlocked(pApprove, "approval parked on the Lesson row (already holds the Course lock)");
    const editing = start(() => edit(sEdit, fx, c, c.scriptId, "Edited narration three."));
    await waitBlocked(pEdit, "edit waiting for the Course lock held by the parked approval");
    lessonHolder.release();
    const [ra, re] = await Promise.all([settle(approval), settle(editing)]);
    await lessonHolder.done;
    noBadOutcome(outcomeOf(ra), outcomeOf(re));
    expect(ra.ok && re.ok).toBe(true);
    const st = await lessonState(c);
    expect(st.approvedScript).toBe(c.script2Id);
    expect(st.currentScript).toBe(re.ok ? (re.value as { id: string }).id : null);
  }, 90_000);

  it("EDIT-vs-APPROVAL mid-transaction reversed: an edit holding the Course lock is observed blocking the approval, which then succeeds", async () => {
    const { fx, c } = await fixture();
    const holder = holdCourseLock(session(), fx); // stands in for the edit transaction's Course lock
    await holder.locked;
    const sApprove = session();
    const pApprove = await pidOf(sApprove);
    const approval = start(() => as(sApprove, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)));
    await waitBlocked(pApprove, "approval behind the Course lock");
    holder.release();
    expect((await settle(approval)).ok).toBe(true);
    await holder.done;
  }, 60_000);

  it("SUPERSEDED BASIS: a script-edit proposal whose base was approved under strategy A is refused after strategy B replaced A: 409, no new live version, pointers untouched", async () => {
    const { fx, c } = await fixture();
    const s = session();
    await as(s, () => approveStrategyVersion(fx.wsId, fx.courseId, c.strategyB));
    const before = { state: await lessonState(c), count: await scriptCount(c) };
    const r = await settle(edit(s, fx, c, c.scriptId, "Edit on a superseded strategy."));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.outcome).toBe("CONFLICT");
    expect({ state: await lessonState(c), count: await scriptCount(c) }).toEqual(before);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // 2. Slide Plan script locks vs the REAL script approval writer (both orders)
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------

  it("SLIDE PLAN order A (plan lock set first): the real script approval is observed blocked behind ScriptVersion SHARE + Lesson FOR UPDATE and completes after release; no deadlock", async () => {
    const { fx, c } = await fixture();
    const plan = slidePlanLockSet(session(), c);
    await plan.holding;
    const sApprove = session();
    const pApprove = await pidOf(sApprove);
    const approval = start(() => as(sApprove, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)));
    await waitBlocked(pApprove, "approval behind the Slide Plan lock set");
    plan.release();
    const seenByPlan = await plan.done;
    expect(seenByPlan.pointer).toBe(c.scriptId); // the plan transaction saw the OLD pointer for its whole lifetime (no approval slipped between its locks and its reads)
    expect((await settle(approval)).ok).toBe(true);
    expect((await lessonState(c)).approvedScript).toBe(c.script2Id);
  }, 90_000);

  it("SLIDE PLAN order B (approval first, parked mid-transaction): the plan's ScriptVersion SHARE is observed blocked behind the approval's script row update; after commit the plan sees the NEW pointer", async () => {
    const { fx, c } = await fixture();
    const lessonHolder = holdLessonForUpdate(session(), c.lessonId);
    await lessonHolder.locked;
    const sApprove = session();
    const pApprove = await pidOf(sApprove);
    const approval = start(() => as(sApprove, () => approveScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.script2Id)));
    await waitBlocked(pApprove, "approval parked on the Lesson row after updating the script row");
    const sPlan = session();
    const pPlan = await pidOf(sPlan);
    const planSession = sPlan;
    const plan = slidePlanLockSet(planSession, { ...c, scriptId: c.script2Id }); // SHARE on the very row the approval has updated
    await waitBlocked(pPlan, "plan SHARE behind the approval's script row lock");
    lessonHolder.release();
    expect((await settle(approval)).ok).toBe(true);
    await lessonHolder.done;
    await plan.holding;
    plan.release();
    const seenByPlan = await plan.done;
    expect(seenByPlan.pointer).toBe(c.script2Id);
    expect(seenByPlan.script2).toBe("APPROVED");
  }, 90_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // 3. Strategy replacement vs dependent paid job acceptance
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------

  it("STRATEGY-vs-ACCEPTANCE order 1 (replacement first): acceptance of the earlier quote is refused QUOTE_BASIS_SUPERSEDED; exact financial invariants; quote unconsumed", async () => {
    const { fx, c } = await fixture();
    const s = session();
    const quote = await voiceQuote(s, fx, c);
    const before = await money(fx);
    await as(s, () => approveStrategyVersion(fx.wsId, fx.courseId, c.strategyB));
    const r = await settle(accept(s, fx, quote.id, "strat-1"));
    expect(!r.ok && r.outcome).toBe("SUPERSEDED");
    expect(await money(fx)).toEqual(before);
    expect(await admin.generationJob.count({ where: { quoteId: quote.id } })).toBe(0);
    expect(await admin.generationQuote.count({ where: { id: quote.id } })).toBe(1); // quote consumption IS the job row (GenerationJob.quoteId @unique): none exists, so it is unconsumed
  }, 60_000);

  it("STRATEGY-vs-ACCEPTANCE order 2 (acceptance first): the job keeps its immutable snapshot; the later replacement changes nothing financial; replay returns the same job", async () => {
    const { fx, c } = await fixture();
    const s = session();
    const quote = await voiceQuote(s, fx, c);
    const job = await accept(s, fx, quote.id, "strat-2");
    const frozen = (await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).inputSnapshot;
    const afterAccept = await money(fx);
    await as(s, () => approveStrategyVersion(fx.wsId, fx.courseId, c.strategyB));
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).inputSnapshot).toEqual(frozen);
    expect(await money(fx)).toEqual(afterAccept);
    expect((await accept(s, fx, quote.id, "strat-2")).id).toBe(job.id);
    expect(await money(fx)).toEqual(afterAccept);
  }, 60_000);

  it("STRATEGY-vs-ACCEPTANCE queued behind the Course lock: no deadlock; a job exists iff acceptance succeeded, and a refused acceptance changed no financial row", async () => {
    const { fx, c } = await fixture();
    const quote = await voiceQuote(session(), fx, c);
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sStrat = session();
    const sAccept = session();
    const pStrat = await pidOf(sStrat);
    const pAccept = await pidOf(sAccept);
    const replacing = start(() => as(sStrat, () => approveStrategyVersion(fx.wsId, fx.courseId, c.strategyB)));
    await waitBlocked(pStrat, "strategy replacement behind the Course lock");
    const accepting = start(() => accept(sAccept, fx, quote.id, "strat-race"));
    await waitBlocked(pAccept, "acceptance behind the Course lock");
    holder.release();
    const [rs, ra] = await Promise.all([settle(replacing), settle(accepting)]);
    await holder.done;
    noBadOutcome(outcomeOf(rs), outcomeOf(ra));
    expect(rs.ok).toBe(true);
    const m = await money(fx);
    expect(m.jobs).toBe(ra.ok ? 1 : 0);
    expect(m.reserves).toBe(ra.ok ? 1 : 0);
    if (!ra.ok) expect(ra.outcome).toBe("SUPERSEDED");
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).approvedStrategyVersionId).toBe(c.strategyB);
  }, 90_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // 4. Video approval vs deck / audio supersession
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------

  it("VIDEO APPROVAL with a valid pinned chain succeeds and moves the pointer", async () => {
    const { fx, c } = await fixture();
    await as(session(), () => approveVideoVersion(fx.wsId, fx.courseId, c.lessonId, c.videoId));
    expect((await lessonState(c)).video).toBe(c.videoId);
  }, 60_000);

  it("VIDEO APPROVAL after the deck pointer moved away from the pinned deck (video still live): refused APPROVAL_PARENT_SUPERSEDED before the fence; nothing moves", async () => {
    const { fx, c } = await fixture();
    await admin.lesson.update({ where: { id: c.lessonId }, data: { approvedSlideDeckVersionId: c.deck2Id } }); // pointer drift without the cascade: the fence alone would NOT catch this
    const before = await lessonState(c);
    const r = await settle(as(session(), () => approveVideoVersion(fx.wsId, fx.courseId, c.lessonId, c.videoId)));
    expect(!r.ok && r.outcome).toBe("PARENT_SUPERSEDED");
    expect(await lessonState(c)).toEqual(before);
    expect((await admin.videoVersion.findUniqueOrThrow({ where: { id: c.videoId } })).status).toBe("IN_REVIEW");
  }, 60_000);

  it("VIDEO APPROVAL vs REAL deck approval, queued behind the Course lock: no deadlock; every outcome is consistent (approved video never survives on a superseded deck)", async () => {
    const { fx, c } = await fixture();
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sVideo = session();
    const sDeck = session();
    const pVideo = await pidOf(sVideo);
    const pDeck = await pidOf(sDeck);
    const approvingVideo = start(() => as(sVideo, () => approveVideoVersion(fx.wsId, fx.courseId, c.lessonId, c.videoId)));
    await waitBlocked(pVideo, "video approval behind the Course lock");
    const approvingDeck = start(() => as(sDeck, () => approveSlideDeckVersion(fx.wsId, fx.courseId, c.lessonId, c.deck2Id)));
    await waitBlocked(pDeck, "deck approval behind the Course lock");
    holder.release();
    const [rv, rd] = await Promise.all([settle(approvingVideo), settle(approvingDeck)]);
    await holder.done;
    noBadOutcome(outcomeOf(rv), outcomeOf(rd));
    expect(rd.ok).toBe(true);
    const st = await lessonState(c);
    expect(st.deck).toBe(c.deck2Id);
    const video = await admin.videoVersion.findUniqueOrThrow({ where: { id: c.videoId } });
    // Either order ends with the pinned-to-old-deck video no longer live-approved: it was refused / staled, or approved first and then staled by the deck approval cascade.
    expect(video.status).not.toBe("APPROVED");
    if (!rv.ok) expect(["PARENT_SUPERSEDED", "CONFLICT"]).toContain(rv.outcome);
  }, 90_000);

  it("VIDEO APPROVAL vs deck approval, deck FIRST (sequential): the cascade stales the video, so the existing STALE fence message is preserved (error precedence unchanged)", async () => {
    const { fx, c } = await fixture();
    const s = session();
    await as(s, () => approveSlideDeckVersion(fx.wsId, fx.courseId, c.lessonId, c.deck2Id));
    const r = await settle(as(s, () => approveVideoVersion(fx.wsId, fx.courseId, c.lessonId, c.videoId)));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.outcome).toBe("CONFLICT"); // the fence's stale 409, NOT APPROVAL_PARENT_SUPERSEDED
    expect((await admin.videoVersion.findUniqueOrThrow({ where: { id: c.videoId } })).status).toBe("STALE");
  }, 60_000);

  it("bounded contention: a video approval behind a long Course-lock holder is refused 503 INTAKE_BUSY after the 3 s lock timeout and changes nothing", async () => {
    const { fx, c } = await fixture();
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const before = await lessonState(c);
    const r = await settle(as(session(), () => approveVideoVersion(fx.wsId, fx.courseId, c.lessonId, c.videoId)));
    expect(!r.ok && r.outcome).toBe("BUSY");
    expect(await lessonState(c)).toEqual(before);
    holder.release();
    await holder.done;
  }, 60_000);
});
