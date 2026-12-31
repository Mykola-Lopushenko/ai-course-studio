import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dbError, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

/**
 * Application services read the default Prisma singleton. This suite routes that singleton, PER ASYNC CALL CHAIN, to an explicit single-connection session client
 * (AsyncLocalStorage), so two concurrent application calls run on two independent PostgreSQL sessions. Outside `as(client, ...)` the singleton throws.
 */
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
import { archiveCourse, restoreCourse } from "../src/modules/courses/courses.service";
import { addLinkSourceMaterial, addNoteSourceMaterial, deleteSourceMaterial } from "../src/modules/sources/sources.service";
import { staleDependentsForScriptVersions } from "../src/modules/lifecycle/downstreamStaleness";
import { approveSlideDeckVersion } from "../src/modules/slides/slides.service";
import { approveAudioVersion } from "../src/modules/voice/voice.service";
import { approveVideoVersion } from "../src/modules/video/video.service";
import { deleteScriptVersion } from "../src/modules/scripts/scripts.service";
import { handleOutlineModuleSuccess } from "../src/modules/outline/outline.service";

/**
 * UX-3C.5A.4B.2 REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED exactly like the other committed-fixture suites (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database
 * matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ with the full migration history applied. Fixtures are COMMITTED and removed by exact id in afterAll.
 *
 * SYNCHRONIZATION: barriers (Gates) pause a holder transaction INSIDE its critical section; "the other session is blocked" is OBSERVED via pg_stat_activity on an
 * independent probe session (bounded polling that only observes). No sleep proves ordering. The one intrinsic wait is the 3 s lock_timeout case.
 *
 * Outcome classification (never "any failure = deadlock"): OK | FK_REJECTION (23503 / P2003 / P2014) | LOCK_TIMEOUT (55P03) | STATEMENT_TIMEOUT (57014) | DEADLOCK (40P01) | OTHER.
 * A session that is merely BLOCKED proves nothing about a cycle: a cycle needs two sessions each waiting on the other, which PostgreSQL reports as 40P01.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.2", setup);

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

type Outcome = "OK" | "FK_REJECTION" | "LOCK_TIMEOUT" | "STATEMENT_TIMEOUT" | "DEADLOCK" | "OTHER";
function classify(e: unknown): Outcome {
  const { code, text } = dbError(e);
  const prismaCode = (e as { code?: string } | null)?.code;
  if (code === "40P01" || /deadlock detected/i.test(text) || prismaCode === "P2034") return "DEADLOCK";
  if (code === "55P03" || /lock timeout/i.test(text) || (e as { errorCode?: string } | null)?.errorCode === "INTAKE_BUSY") return "LOCK_TIMEOUT";
  if (code === "57014" || /statement timeout|canceling statement due to statement timeout/i.test(text)) return "STATEMENT_TIMEOUT";
  if (code === "23503" || prismaCode === "P2003" || prismaCode === "P2014") return "FK_REJECTION";
  return "OTHER";
}
const settle = async <T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; outcome: Outcome; error: unknown }> =>
  p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, outcome: classify(error), error }));

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.2 dependency synchronization (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = [];
  let admin: PrismaClient;
  let probe: PrismaClient;
  const created = { users: [] as string[], workspaces: [] as string[], courses: [] as string[] };

  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    clients.push(c);
    return c;
  };
  const as = <T>(client: PrismaClient, fn: () => Promise<T>): Promise<T> => routing.run(client as unknown as Record<string | symbol, unknown>, fn);
  /**
   * The backend PID of a single-connection session client. MUST be AWAITED BEFORE the operation that will occupy that session starts (F19/F21): the client has exactly ONE
   * connection (connection_limit=1), and an interactive transaction (or any query) holds it until it ends, so a PID query issued concurrently queues behind the operation it
   * was meant to identify - it either resolves only after that operation finished (the blocked state is then gone and can never be observed) or exhausts the pool wait.
   * Always: `const pid = await pidOf(client);` first, THEN start the operation. Lock observation itself always uses the independent `probe` client, never the session.
   */
  const pidOf = async (c: PrismaClient): Promise<number> => (await c.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  /**
   * Every started concurrent operation is tracked: a rejection handler is attached the moment it starts (so an operation that fails while the test is still awaiting something
   * else is never an unhandled rejection), while the returned promise still carries its original outcome for the test's explicit assertions. afterEach settles all of them.
   */
  const inflight: Promise<unknown>[] = [];
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.push(p.then(() => undefined, () => undefined));
    return p;
  };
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
    // 1. release every barrier so no holder stays parked; 2. wait for EVERY started operation to settle (all are bounded: lock_timeout 3 s, statement/transaction timeouts);
    // only then may fixtures be cleaned up and clients disconnected (afterAll). Outcomes were already asserted (or the test already failed); nothing is swallowed here.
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
    await run("videos", () => admin.videoVersion.deleteMany({ where: { courseId: ids } }));
    await run("audio", () => admin.audioVersion.deleteMany({ where: { courseId: ids } }));
    await run("decks", () => admin.slideDeckVersion.deleteMany({ where: { courseId: ids } }));
    await run("lesson pointers", () => admin.lesson.updateMany({ where: { courseId: ids }, data: { approvedScriptVersionId: null, currentScriptVersionId: null } }));
    await run("scripts", () => admin.scriptVersion.deleteMany({ where: { courseId: ids } }));
    await run("lessons", () => admin.lesson.deleteMany({ where: { courseId: ids } }));
    await run("modules", () => admin.module.deleteMany({ where: { courseId: ids } }));
    await run("outlines", () => admin.outlineVersion.deleteMany({ where: { courseId: ids } }));
    await run("canonicals", () => admin.canonicalBriefVersion.deleteMany({ where: { courseId: ids } }));
    await run("sources", () => admin.sourceMaterial.deleteMany({ where: { courseId: ids } }));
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

  interface Fx { userId: string; wsId: string; courseId: string }
  async function fixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `a4b2-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `a4b2-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `a4b2-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    return { userId: user.id, wsId: ws.id, courseId: course.id };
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

  /** A start-now handle: Prisma promises are lazy, so the call is wrapped in a real Promise that is started immediately. */
  const start = <T>(fn: () => Promise<T>): Promise<T> => track(new Promise<T>((resolve, reject) => void fn().then(resolve, reject)));

  // ---------------------------------------------------------------- SourceMaterial writers

  it("source note/link/delete queue behind an existing Course-lock holder and complete after it releases (no lost write)", async () => {
    const fx = await fixture();
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sNote = session();
    const sLink = session();
    const pNote = await pidOf(sNote); // BEFORE the writer occupies the session's only connection
    const pLink = await pidOf(sLink);
    const note = start(() => as(sNote, () => addNoteSourceMaterial(fx.wsId, fx.courseId, { noteText: "queued note", title: "n" }, sNote)));
    await waitBlocked(pNote, "note writer");
    const link = start(() => as(sLink, () => addLinkSourceMaterial(fx.wsId, fx.courseId, { url: "https://example.com/queued" } as never, sLink)));
    await waitBlocked(pLink, "link writer");
    expect(await admin.sourceMaterial.count({ where: { courseId: fx.courseId } })).toBe(0); // nothing written while the lock is held
    holder.release();
    const [n, l] = await Promise.all([note, link]);
    await holder.done;
    expect(await admin.sourceMaterial.count({ where: { courseId: fx.courseId } })).toBe(2);
    expect(n.id).not.toBe(l.id);

    const holder2 = holdCourseLock(session(), fx);
    await holder2.locked;
    const sDel = session();
    const pDel = await pidOf(sDel);
    const del = start(() => as(sDel, () => deleteSourceMaterial(fx.wsId, fx.courseId, n.id, sDel)));
    await waitBlocked(pDel, "delete writer");
    expect(await admin.sourceMaterial.findUnique({ where: { id: n.id } })).not.toBeNull(); // still there while blocked
    holder2.release();
    await del;
    await holder2.done;
    expect(await admin.sourceMaterial.findUnique({ where: { id: n.id } })).toBeNull();
    expect(await admin.sourceMaterial.findUnique({ where: { id: l.id } })).not.toBeNull();
  }, 60_000);

  it("a source writer behind a Course lock held longer than lock_timeout fails with 503 INTAKE_BUSY and writes nothing (the intrinsic ~3 s wait)", async () => {
    const fx = await fixture();
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const s = session();
    const r = await settle(as(s, () => addNoteSourceMaterial(fx.wsId, fx.courseId, { noteText: "late" }, s)));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.outcome).toBe("LOCK_TIMEOUT");
      expect(r.error).toMatchObject({ status: 503, errorCode: "INTAKE_BUSY" });
    }
    holder.release();
    await holder.done;
    expect(await admin.sourceMaterial.count({ where: { courseId: fx.courseId } })).toBe(0);
  }, 60_000);

  it("concurrent source mutations on one course both commit, serialized by the Course lock (distinct rows, no deadlock)", async () => {
    const fx = await fixture();
    const a = session();
    const b = session();
    const results = await Promise.all([
      settle(as(a, () => addNoteSourceMaterial(fx.wsId, fx.courseId, { noteText: "a" }, a))),
      settle(as(b, () => addNoteSourceMaterial(fx.wsId, fx.courseId, { noteText: "b" }, b))),
    ]);
    expect(results.map((r) => (r.ok ? "OK" : r.outcome))).toEqual(["OK", "OK"]);
    expect(await admin.sourceMaterial.count({ where: { courseId: fx.courseId } })).toBe(2);
  }, 60_000);

  // ---------------------------------------------------------------- archive vs restore

  it("archive and restore queued behind the Course lock both complete and leave an internally consistent course (status ARCHIVED iff archivedAt is set)", async () => {
    const fx = await fixture();
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sA = session();
    const sR = session();
    // F19: the PIDs are read BEFORE either transaction starts. archiveCourse/restoreCourse open their transaction immediately (no pre-transaction read like the source
    // writers have), so a concurrently-issued PID query lost the race for the single connection, resolved only after the 3 s lock_timeout had already rolled the
    // archive back, and the blocked state it was meant to observe no longer existed.
    const pA = await pidOf(sA);
    const pR = await pidOf(sR);
    const arch = start(() => as(sA, () => archiveCourse(fx.wsId, fx.courseId, sA)));
    await waitBlocked(pA, "archive");
    const rest = start(() => as(sR, () => restoreCourse(fx.wsId, fx.courseId, sR)));
    await waitBlocked(pR, "restore");
    holder.release();
    const results = await Promise.all([settle(arch), settle(rest)]);
    await holder.done;
    expect(results.map((r) => (r.ok ? "OK" : r.outcome))).toEqual(["OK", "OK"]);
    const row = await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } });
    expect(row.status === "ARCHIVED").toBe(row.archivedAt !== null); // never a torn mix of the two writers
  }, 60_000);

  // ---------------------------------------------------------------- cascade

  interface Chain { lessonId: string; moduleId: string; outlineId: string; scriptId: string; deckId: string; audioId: string; videoId: string }
  async function chain(fx: Fx, o: { withExtraScript?: boolean } = {}): Promise<Chain & { extraScriptId?: string }> {
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: (await admin.courseBriefVersion.create({ data: { courseId: fx.courseId, version: Math.floor(Math.random() * 1e6), dataJson: {} } })).id, contentJson: {} } });
    const outline = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o", status: "IN_REVIEW" } });
    const mod = await admin.module.create({ data: { courseId: fx.courseId, outlineVersionId: outline.id, order: 1, title: "m" } });
    const lesson = await admin.lesson.create({ data: { courseId: fx.courseId, moduleId: mod.id, order: 1, title: "l" } });
    const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: fx.courseId, outlineVersionId: outline.id, version: 1, status: "APPROVED", contentJson: { keep: true } } });
    const extra = o.withExtraScript ? await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: fx.courseId, outlineVersionId: outline.id, version: 2, status: "STALE", contentJson: {} } }) : null;
    const deck = await admin.slideDeckVersion.create({ data: { lessonId: lesson.id, courseId: fx.courseId, scriptVersionId: script.id, version: 1, status: "APPROVED", slideJson: { slides: [] } } });
    const audio = await admin.audioVersion.create({ data: { lessonId: lesson.id, courseId: fx.courseId, scriptVersionId: script.id, version: 1, status: "APPROVED" } });
    const video = await admin.videoVersion.create({ data: { lessonId: lesson.id, courseId: fx.courseId, deckVersionId: deck.id, audioVersionId: audio.id, version: 1, status: "APPROVED" } });
    await admin.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, approvedSlideDeckVersionId: deck.id, approvedAudioVersionId: audio.id, approvedVideoVersionId: video.id } });
    return { lessonId: lesson.id, moduleId: mod.id, outlineId: outline.id, scriptId: script.id, deckId: deck.id, audioId: audio.id, videoId: video.id, extraScriptId: extra?.id };
  }
  const statuses = async (c: Chain) => ({
    deck: (await admin.slideDeckVersion.findUniqueOrThrow({ where: { id: c.deckId } })).status,
    audio: (await admin.audioVersion.findUniqueOrThrow({ where: { id: c.audioId } })).status,
    video: (await admin.videoVersion.findUniqueOrThrow({ where: { id: c.videoId } })).status,
  });

  it("the cascade stales deck, audio and the pinned video in one transaction; a failure after it rolls ALL of it back (atomic)", async () => {
    const fx = await fixture();
    const c = await chain(fx);
    const s = session();
    await expect(
      s.$transaction(async (tx) => {
        await staleDependentsForScriptVersions(tx, fx.courseId, [c.scriptId]);
        throw new Error("rollback me");
      }),
    ).rejects.toThrow("rollback me");
    expect(await statuses(c)).toEqual({ deck: "APPROVED", audio: "APPROVED", video: "APPROVED" });
    await s.$transaction(async (tx) => staleDependentsForScriptVersions(tx, fx.courseId, [c.scriptId]));
    expect(await statuses(c)).toEqual({ deck: "STALE", audio: "STALE", video: "STALE" });
    // Idempotent on the real database, and content / pointers / artifacts untouched.
    await s.$transaction(async (tx) => staleDependentsForScriptVersions(tx, fx.courseId, [c.scriptId]));
    expect(await statuses(c)).toEqual({ deck: "STALE", audio: "STALE", video: "STALE" });
    const lesson = await admin.lesson.findUniqueOrThrow({ where: { id: c.lessonId } });
    expect([lesson.approvedSlideDeckVersionId, lesson.approvedAudioVersionId, lesson.approvedVideoVersionId]).toEqual([c.deckId, c.audioId, c.videoId]);
    expect((await admin.scriptVersion.findUniqueOrThrow({ where: { id: c.scriptId } })).contentJson).toEqual({ keep: true });
  }, 60_000);

  /** Adds one more version of a kind to an existing chain's lesson (committed by the admin session). */
  async function addDeck(fx: Fx, c: Chain, status: "IN_REVIEW" | "APPROVED", version: number) {
    return admin.slideDeckVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, scriptVersionId: c.scriptId, version, status, slideJson: { slides: [] } } });
  }
  async function addAudio(fx: Fx, c: Chain, status: "IN_REVIEW" | "APPROVED", version: number) {
    return admin.audioVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, scriptVersionId: c.scriptId, version, status } });
  }
  async function addVideo(fx: Fx, c: Chain, deckId: string, audioId: string, version: number, status: "APPROVED" | "IN_REVIEW" = "APPROVED") {
    return admin.videoVersion.create({ data: { lessonId: c.lessonId, courseId: fx.courseId, deckVersionId: deckId, audioVersionId: audioId, version, status } });
  }
  const vStatus = async (id: string) => (await admin.videoVersion.findUniqueOrThrow({ where: { id } })).status;
  const pointerRow = (c: Chain) => admin.lesson.findUniqueOrThrow({ where: { id: c.lessonId } });

  it("F11: a cascade that stales a deck and is still UNCOMMITTED blocks the approval's fenced UPDATE; once it commits the approval is REJECTED (409), the deck stays STALE and the Lesson pointer is unchanged", async () => {
    const fx = await fixture();
    const c = await chain(fx);
    const candidate = await addDeck(fx, c, "IN_REVIEW", 2);
    const paused = new Gate();
    const release = new Gate();
    const sCascade = session();
    const cascade = start(() =>
      sCascade.$transaction(async (tx) => {
        await staleDependentsForScriptVersions(tx, fx.courseId, [c.scriptId]);
        paused.open();
        await release.promise;
      }, { timeout: 60_000, maxWait: 10_000 }),
    );
    await paused.promise;
    const sApprove = session();
    const pApprove = await pidOf(sApprove);
    // The approval's pre-transaction read still sees the committed (live) status, so it enters its transaction and meets the cascade's row lock.
    const approve = start(() => as(sApprove, () => approveSlideDeckVersion(fx.wsId, fx.courseId, c.lessonId, candidate.id)));
    await waitBlocked(pApprove, "deck approval fence behind the uncommitted cascade");
    release.open();
    await cascade;
    const r = await settle(approve);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ status: 409 });
    expect((await admin.slideDeckVersion.findUniqueOrThrow({ where: { id: candidate.id } })).status).toBe("STALE");
    expect((await pointerRow(c)).approvedSlideDeckVersionId).toBe(c.deckId); // unchanged
    expect(await vStatus(c.videoId)).toBe("STALE"); // the cascade (committed) staled it; the REJECTED approval changed nothing else
  }, 60_000);

  it("F11: the approval commits FIRST, then the cascade invalidates the approved deck (serialization in the other order)", async () => {
    const fx = await fixture();
    const c = await chain(fx);
    const candidate = await addDeck(fx, c, "IN_REVIEW", 2);
    const s = session();
    await as(s, () => approveSlideDeckVersion(fx.wsId, fx.courseId, c.lessonId, candidate.id));
    expect((await pointerRow(c)).approvedSlideDeckVersionId).toBe(candidate.id);
    await s.$transaction(async (tx) => staleDependentsForScriptVersions(tx, fx.courseId, [c.scriptId]));
    expect((await admin.slideDeckVersion.findUniqueOrThrow({ where: { id: candidate.id } })).status).toBe("STALE");
  }, 60_000);

  it("F11: two concurrent deck approvals serialize through the pointer compare-and-set: no deadlock, the final pointer is one of them, and EVERY superseded deck's video is stale", async () => {
    const fx = await fixture();
    const c = await chain(fx);
    const d2 = await addDeck(fx, c, "IN_REVIEW", 2);
    const d3 = await addDeck(fx, c, "IN_REVIEW", 3);
    const v2 = await addVideo(fx, c, d2.id, c.audioId, 2);
    const v3 = await addVideo(fx, c, d3.id, c.audioId, 3);
    const a = session();
    const b = session();
    const results = await Promise.all([
      settle(as(a, () => approveSlideDeckVersion(fx.wsId, fx.courseId, c.lessonId, d2.id))),
      settle(as(b, () => approveSlideDeckVersion(fx.wsId, fx.courseId, c.lessonId, d3.id))),
    ]);
    for (const r of results) if (!r.ok) expect(r.outcome).not.toBe("DEADLOCK");
    expect(results.filter((r) => r.ok).length).toBeGreaterThanOrEqual(1);
    const finalDeck = (await pointerRow(c)).approvedSlideDeckVersionId;
    expect([d2.id, d3.id]).toContain(finalDeck);
    expect((await admin.slideDeckVersion.findUniqueOrThrow({ where: { id: finalDeck! } })).status).toBe("APPROVED");
    expect(await vStatus(c.videoId)).toBe("STALE"); // pinned to the original deck
    const loser = finalDeck === d2.id ? v3.id : v2.id;
    const winner = finalDeck === d2.id ? v2.id : v3.id;
    if (results.every((r) => r.ok)) expect(await vStatus(loser)).toBe("STALE"); // both committed in some serial order: the intermediate deck's video was invalidated by the second
    expect(await vStatus(winner)).toBe("APPROVED");
  }, 60_000);

  it("F11: two concurrent audio approvals serialize the same way (no deadlock, consistent pointer)", async () => {
    const fx = await fixture();
    const c = await chain(fx);
    const a2 = await addAudio(fx, c, "IN_REVIEW", 2);
    const a3 = await addAudio(fx, c, "IN_REVIEW", 3);
    const a = session();
    const b = session();
    const results = await Promise.all([
      settle(as(a, () => approveAudioVersion(fx.wsId, fx.courseId, c.lessonId, a2.id))),
      settle(as(b, () => approveAudioVersion(fx.wsId, fx.courseId, c.lessonId, a3.id))),
    ]);
    for (const r of results) if (!r.ok) expect(r.outcome).not.toBe("DEADLOCK");
    const finalAudio = (await pointerRow(c)).approvedAudioVersionId;
    expect([a2.id, a3.id]).toContain(finalAudio);
    expect((await admin.audioVersion.findUniqueOrThrow({ where: { id: finalAudio! } })).status).toBe("APPROVED");
  }, 60_000);

  it.each([
    ["deck", "approve the video while a NEW deck is approved (Deck -> Video -> Lesson vs Video -> Lesson)"],
    ["audio", "approve the video while a NEW audio is approved (Audio -> Video -> Lesson vs Video -> Lesson)"],
  ] as const)("F12: concurrent %s/video approval - %s - finishes without deadlock and ends with the old video STALE (3 rounds, both start orders)", async (which) => {
    for (let round = 0; round < 3; round += 1) {
      const fx = await fixture();
      const c = await chain(fx);
      const sUp = session();
      const sVideo = session();
      const upstream = which === "deck" ? await addDeck(fx, c, "IN_REVIEW", 2) : await addAudio(fx, c, "IN_REVIEW", 2);
      const runUp = () => as(sUp, () => (which === "deck" ? approveSlideDeckVersion : approveAudioVersion)(fx.wsId, fx.courseId, c.lessonId, upstream.id));
      const runVideo = () => as(sVideo, () => approveVideoVersion(fx.wsId, fx.courseId, c.lessonId, c.videoId));
      const results = await Promise.all(round % 2 === 0 ? [settle(runUp()), settle(runVideo())] : [settle(runVideo()), settle(runUp())]);
      for (const r of results) if (!r.ok) expect(r.outcome).not.toBe("DEADLOCK");
      // Serial order 1: video approved, then staled by the upstream approval. Serial order 2: staled first, the video approval is rejected (409). Either way:
      expect(await vStatus(c.videoId)).toBe("STALE");
      const failed = results.filter((r) => !r.ok);
      for (const r of failed) expect((r as { error: unknown }).error).toMatchObject({ status: 409 });
    }
  }, 120_000);

  // ---------------------------------------------------------------- financial non-interference

  it("source writers, archive and the cascade change no GenerationJob, ledger or balance row", async () => {
    const fx = await fixture();
    const quote = await admin.generationQuote.create({ data: { workspaceId: fx.wsId, courseId: fx.courseId, stage: "brief_analysis", estimatedCredits: 5, costDriversJson: {}, expiresAt: new Date(Date.now() + 3_600_000) } });
    const job = await admin.generationJob.create({ data: { courseId: fx.courseId, userId: fx.userId, stage: "brief_analysis", quoteId: quote.id, idempotencyKey: `a4b2-${randomUUID()}`, inputSnapshot: { frozen: true } } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: fx.wsId, availableCredits: 10, reservedCredits: 5 } });
    await admin.creditLedgerEntry.create({ data: { workspaceId: fx.wsId, type: "RESERVE", amount: 5, jobId: job.id } });
    const read = async () => JSON.stringify({
      jobs: await admin.generationJob.findMany({ where: { courseId: fx.courseId }, orderBy: { id: "asc" } }),
      ledger: await admin.creditLedgerEntry.findMany({ where: { workspaceId: fx.wsId }, orderBy: { id: "asc" } }),
      balance: await admin.workspaceCreditBalance.findMany({ where: { workspaceId: fx.wsId } }),
    });
    const before = await read();
    const c = await chain(fx);
    const s = session();
    await as(s, () => addNoteSourceMaterial(fx.wsId, fx.courseId, { noteText: "x" }, s));
    await as(s, () => archiveCourse(fx.wsId, fx.courseId, s));
    await as(s, () => restoreCourse(fx.wsId, fx.courseId, s));
    await s.$transaction(async (tx) => staleDependentsForScriptVersions(tx, fx.courseId, [c.scriptId]));
    expect(await read()).toBe(before);
  }, 60_000);

  // ---------------------------------------------------------------- P1 (F6, corrected in Fix1): ScriptVersion delete vs Lesson delete / outline regeneration
  //
  // A session that is merely BLOCKED proves nothing about a cycle. The outcome of the waiting session is determined by whether the competing ScriptVersion deletion COMMITS
  // or ROLLS BACK, and the test asserts exactly that. 40P01 requires two sessions each waiting on the other; a deleteScriptVersion-style holder takes no second lock, so none
  // is expected - the order-B test checks that assumption instead of presuming it.

  const moduleJob = (fx: Fx, moduleId: string) => ({ courseId: fx.courseId, stage: "outline_module", inputSnapshot: { stageInput: { moduleId } } }) as never;
  const moduleResult = { output: { title: "regenerated", lessons: [{ title: "new lesson", topics: [] }] } } as never;

  /** A module whose ONLY lesson has ONE historical STALE script and NO approval pointer: the FK scan of the lesson delete can only meet that one row. */
  async function lonely(fx: Fx) {
    const canonical = await admin.canonicalBriefVersion.create({ data: { courseId: fx.courseId, version: Math.floor(Math.random() * 1e6), basisBriefVersionId: (await admin.courseBriefVersion.create({ data: { courseId: fx.courseId, version: Math.floor(Math.random() * 1e6), dataJson: {} } })).id, contentJson: {} } });
    const outline = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: canonical.id, version: Math.floor(Math.random() * 1e6), title: "o", status: "IN_REVIEW" } });
    const mod = await admin.module.create({ data: { courseId: fx.courseId, outlineVersionId: outline.id, order: 1, title: "original module" } });
    const lesson = await admin.lesson.create({ data: { courseId: fx.courseId, moduleId: mod.id, order: 1, title: "original lesson" } });
    const script = await admin.scriptVersion.create({ data: { lessonId: lesson.id, courseId: fx.courseId, outlineVersionId: outline.id, version: 1, status: "STALE", contentJson: {} } });
    return { moduleId: mod.id, lessonId: lesson.id, scriptId: script.id };
  }

  /** Starts a holder that issues the exact DELETE deleteScriptVersion issues, keeps it uncommitted, and later COMMITS or ROLLS BACK. Always settles (gates are opened in afterEach). */
  function holdScriptDelete(scriptId: string) {
    const holder = session();
    const locked = new Gate();
    const release = new Gate();
    const marker = new Error("holder rollback");
    let finish: "commit" | "rollback" = "commit";
    const raw = start(() =>
      holder.$transaction(async (tx) => {
        await tx.scriptVersion.delete({ where: { id: scriptId } });
        locked.open();
        await release.promise;
        if (finish === "rollback") throw marker;
      }, { timeout: 60_000, maxWait: 10_000 }),
    );
    const done = track(raw.then(() => "committed" as const, (e: unknown) => (e === marker ? ("rolled-back" as const) : Promise.reject(e))));
    // Bounded barrier: if the holder transaction fails BEFORE it holds the delete, the barrier rejects with that error instead of hanging until the test timeout.
    const ready = Promise.race([locked.promise, raw.then(() => Promise.reject(new Error("holder transaction ended before it held the delete")))]);
    return { locked: ready, finish: (how: "commit" | "rollback") => { finish = how; release.open(); }, done };
  }

  /** F21: async - the session's backend PID is read BEFORE the transaction that will occupy its only connection exists, so there is no PID query to starve (pool timeout 30 / limit 1). */
  const regenerate = async (fx: Fx, moduleId: string, setLocal?: string) => {
    const regen = session();
    const pid = await pidOf(regen);
    return {
      pid,
      run: () =>
        start(() =>
          as(regen, () =>
            regen.$transaction(async (tx) => {
              if (setLocal) await tx.$executeRawUnsafe(setLocal);
              return handleOutlineModuleSuccess(tx, moduleJob(fx, moduleId), moduleResult);
            }, { timeout: 30_000 }),
          ),
        ),
    };
  };

  it("P1 / order A, the competing ScriptVersion delete COMMITS: the lesson delete waits, then SUCCEEDS (successful serialization); no 40P01", async () => {
    const fx = await fixture();
    const c = await lonely(fx);
    const holder = holdScriptDelete(c.scriptId);
    await holder.locked;
    const regen = await regenerate(fx, c.moduleId);
    const op = settle(regen.run());
    await waitBlocked(regen.pid, "lesson delete waiting for the in-flight ScriptVersion delete"); // one candidate row only, so the wait is deterministic
    holder.finish("commit");
    expect(await holder.done).toBe("committed");
    const r = await op;
    expect(r.ok, r.ok ? "" : `unexpected outcome ${r.outcome}`).toBe(true);
    expect(await admin.scriptVersion.findUnique({ where: { id: c.scriptId } })).toBeNull();
    expect(await admin.lesson.findUnique({ where: { id: c.lessonId } })).toBeNull();
    expect((await admin.module.findUniqueOrThrow({ where: { id: c.moduleId } })).title).toBe("regenerated");
    expect(await admin.lesson.count({ where: { moduleId: c.moduleId } })).toBe(1);
  }, 60_000);

  it("P1 / order A, the competing ScriptVersion delete ROLLS BACK: the lesson delete is REJECTED by the foreign key and the regeneration rolls back completely", async () => {
    const fx = await fixture();
    const c = await lonely(fx);
    const holder = holdScriptDelete(c.scriptId);
    await holder.locked;
    const regen = await regenerate(fx, c.moduleId);
    const op = settle(regen.run());
    await waitBlocked(regen.pid, "lesson delete waiting for the in-flight ScriptVersion delete");
    holder.finish("rollback");
    expect(await holder.done).toBe("rolled-back");
    const r = await op;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.outcome).toBe("FK_REJECTION");
    // Rollback integrity: nothing of the regeneration survived.
    expect(await admin.scriptVersion.findUnique({ where: { id: c.scriptId } })).not.toBeNull();
    expect(await admin.lesson.findUnique({ where: { id: c.lessonId } })).not.toBeNull();
    expect((await admin.module.findUniqueOrThrow({ where: { id: c.moduleId } })).title).toBe("original module");
    expect(await admin.lesson.count({ where: { moduleId: c.moduleId } })).toBe(1);
  }, 60_000);

  it.each([
    ["LOCK_TIMEOUT", "SET LOCAL lock_timeout = '1500ms'"],
    ["STATEMENT_TIMEOUT", "SET LOCAL statement_timeout = '1500ms'"],
  ] as const)("P1 / order A, the holder never finishes in time: the waiter fails with %s (bounded), and the holder's later rollback leaves everything intact", async (expected, setLocal) => {
    const fx = await fixture();
    const c = await lonely(fx);
    const holder = holdScriptDelete(c.scriptId);
    await holder.locked;
    const regen = await regenerate(fx, c.moduleId, setLocal);
    const r = await settle(regen.run());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.outcome).toBe(expected); // not DEADLOCK, not an FK error
    holder.finish("rollback");
    expect(await holder.done).toBe("rolled-back");
    expect(await admin.scriptVersion.findUnique({ where: { id: c.scriptId } })).not.toBeNull();
    expect((await admin.module.findUniqueOrThrow({ where: { id: c.moduleId } })).title).toBe("original module");
  }, 60_000);

  it("P1 / order B (Lesson row lock held FIRST, as a lesson delete holds it): the real deleteScriptVersion does NOT wait for the Lesson row", async () => {
    const fx = await fixture();
    const c = await chain(fx, { withExtraScript: true });
    const holder = session();
    const locked = new Gate();
    const release = new Gate();
    const holding = start(() =>
      holder.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Lesson" WHERE id = ${c.lessonId} FOR UPDATE`; // the lock level DELETE of the lesson row takes
        locked.open();
        await release.promise;
      }, { timeout: 60_000, maxWait: 10_000 }),
    );
    await Promise.race([locked.promise, holding.then(() => Promise.reject(new Error("holder transaction ended before it held the Lesson row")))]);
    const del = session();
    const pDel = await pidOf(del);
    const deletion = start(() => as(del, () => deleteScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.extraScriptId!)));
    const first = await Promise.race([settle(deletion), sleep(5_000).then(() => "still-running" as const)]);
    const blocked = first === "still-running" && (await isBlocked(pDel));
    // A BLOCKED delete alone is NOT a deadlock. It would establish one more wait edge (ScriptVersion delete -> Lesson row); together with order A's edge (Lesson delete -> ScriptVersion
    // row) a cycle would then be constructible, and P1 would need a separately reviewed fix. This assertion states that finding precisely instead of presuming it.
    expect(blocked, "deleteScriptVersion waited for the Lesson row held by another session: the wait edge ScriptVersion-delete -> Lesson EXISTS (not yet a deadlock)").toBe(false);
    release.open();
    await holding;
    const final = first === "still-running" ? await settle(deletion) : first;
    expect(final.ok).toBe(true);
    expect(await admin.scriptVersion.findUnique({ where: { id: c.extraScriptId! } })).toBeNull();
  }, 60_000);

  it("P1 / unsynchronised concurrent run of the two real application paths: only OK, FK_REJECTION or LOCK_TIMEOUT are acceptable; DEADLOCK (40P01) fails the test; the approved script always survives", async () => {
    for (let round = 0; round < 3; round += 1) {
      const fx = await fixture();
      const c = await chain(fx, { withExtraScript: true });
      const sDel = session();
      const sRegen = session();
      const run = {
        del: () => as(sDel, () => deleteScriptVersion(fx.wsId, fx.courseId, c.lessonId, c.extraScriptId!)),
        regen: () => as(sRegen, () => sRegen.$transaction((tx) => handleOutlineModuleSuccess(tx, moduleJob(fx, c.moduleId), moduleResult), { timeout: 30_000 })),
      };
      const results = await Promise.all(round % 2 === 0 ? [settle(run.del()), settle(run.regen())] : [settle(run.regen()), settle(run.del())]);
      for (const r of results) if (!r.ok) expect(["FK_REJECTION", "LOCK_TIMEOUT"]).toContain(r.outcome);
      expect(await admin.lesson.findUnique({ where: { id: c.lessonId } })).not.toBeNull();
      expect(await admin.scriptVersion.findUnique({ where: { id: c.scriptId } })).not.toBeNull();
    }
  }, 120_000);
});
