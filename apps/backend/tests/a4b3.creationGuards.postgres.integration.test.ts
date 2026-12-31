import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, dbError, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

/** The application services read the default Prisma singleton; it is routed PER ASYNC CALL CHAIN to an explicit single-connection session client (same technique as A.4B.2). */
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
import { createGenerationJob, createGenerationQuote } from "../src/modules/generation/generation.service";
import { assertSourcesFresh } from "../src/modules/generation/creationGuards";
import { assertOutlineTargetEditable } from "../src/modules/generation/creationGuards";

/**
 * UX-3C.5A.4B.3 REAL-POSTGRES integration tests. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * OPT-IN and DEDICATED (providerSpendPgTestKit): skipped unless SLIDE_PLAN_DB_TEST_URL names a loopback database matching /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ with the full
 * migration history applied. Fixtures are committed and removed by exact id in afterAll.
 *
 * SYNCHRONIZATION RULES: (1) every session's backend PID is read BEFORE any transaction occupies that session's only connection; (2) blocking is OBSERVED on an independent probe
 * session (pg_stat_activity), never inferred from time; (3) every started operation gets its rejection handler at start (track) and ALL operations are settled, after every gate was
 * released, before fixtures are cleaned up and clients disconnect; (4) outcomes are classified (OK | CONFLICT | ARCHIVED | SOURCES_CHANGED | LOCK_TIMEOUT | STATEMENT_TIMEOUT |
 * POOL_TIMEOUT | DEADLOCK | OTHER) - a merely blocked session proves nothing, and 40P01 always fails.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5A.4B.3", setup);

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

type Outcome = "OK" | "CONFLICT" | "ARCHIVED" | "SOURCES_CHANGED" | "LOCK_TIMEOUT" | "STATEMENT_TIMEOUT" | "POOL_TIMEOUT" | "DEADLOCK" | "OTHER";
function classify(e: unknown): Outcome {
  const { code, text } = dbError(e);
  const err = e as { code?: string; errorCode?: string; message?: string } | null;
  if (code === "40P01" || /deadlock detected/i.test(text) || err?.code === "P2034") return "DEADLOCK";
  if (err?.errorCode === "COURSE_ARCHIVED") return "ARCHIVED";
  if (err?.errorCode === "IDEMPOTENCY_KEY_CONFLICT") return "CONFLICT";
  if (err?.errorCode === "QUOTE_SOURCES_CHANGED") return "SOURCES_CHANGED";
  if (code === "55P03" || err?.errorCode === "INTAKE_BUSY") return "LOCK_TIMEOUT";
  if (code === "57014") return "STATEMENT_TIMEOUT";
  if (err?.code === "P2024" || /Timed out fetching a new connection/i.test(String(err?.message ?? ""))) return "POOL_TIMEOUT";
  return "OTHER";
}
const settle = async <T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; outcome: Outcome; error: unknown }> =>
  p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, outcome: classify(error), error }));

const STAGE = "generic_infra_test_stage";

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.3 replay, frozen-input and archive guards (real Postgres, prepared; not run by the implementer)", () => {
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
    await run("sources", () => admin.sourceMaterial.deleteMany({ where: { courseId: ids } }));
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
  async function fixture(): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `a4b3-${n}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `a4b3-${n}` } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: `a4b3-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    created.users.push(user.id);
    created.workspaces.push(ws.id);
    created.courses.push(course.id);
    return { userId: user.id, wsId: ws.id, courseId: course.id };
  }
  const newQuote = (fx: Fx, o: { stage?: string; stageInput?: Record<string, unknown>; ttlMs?: number } = {}) =>
    admin.generationQuote.create({
      data: {
        workspaceId: fx.wsId,
        courseId: fx.courseId,
        stage: o.stage ?? STAGE,
        estimatedCredits: 100,
        costDriversJson: { model: "flat-rate-v0", baseCredits: 100, ...(o.stageInput ? { stageInput: o.stageInput } : {}) },
        expiresAt: new Date(Date.now() + (o.ttlMs ?? 3_600_000)),
      },
    });
  const money = async (fx: Fx) => ({
    jobs: await admin.generationJob.count({ where: { courseId: fx.courseId } }),
    reserves: await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId, type: "RESERVE" } }),
    balance: await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }).then((b) => [b.availableCredits, b.reservedCredits]),
  });

  /** Holds the REAL Course lock until release(); optionally mutates the course/sources INSIDE the held transaction before committing. */
  function holdCourseLock(c: PrismaClient, fx: Fx, mutate?: (tx: Prisma.TransactionClient) => Promise<void>) {
    const locked = new Gate();
    const release = new Gate();
    const raw = track(
      c.$transaction(async (tx) => {
        await lockCourseForWrite(tx, fx.courseId, fx.wsId);
        if (mutate) await mutate(tx);
        locked.open();
        await release.promise;
      }, { timeout: 60_000, maxWait: 10_000 }),
    );
    // Bounded barrier: a holder that fails before holding the lock rejects the barrier instead of hanging.
    const ready = Promise.race([locked.promise, raw.then(() => Promise.reject(new Error("holder ended before it held the Course lock")))]);
    return { locked: ready, release: () => release.open(), done: raw };
  }

  const jobFor = (fx: Fx, c: PrismaClient, quoteId: string, key: string) => start(() => as(c, () => createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId, idempotencyKey: key })));

  it("replay while WAITING for the Course lock: two sessions, same key and quote, both queued behind a holder -> the same single job, ONE reservation", async () => {
    const fx = await fixture();
    const q = await newQuote(fx);
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sA = session();
    const sB = session();
    const pA = await pidOf(sA);
    const pB = await pidOf(sB);
    const a = jobFor(fx, sA, q.id, "k");
    await waitBlocked(pA, "first request queued on the Course lock");
    const b = jobFor(fx, sB, q.id, "k");
    await waitBlocked(pB, "second request queued on the Course lock");
    holder.release();
    const [ra, rb] = await Promise.all([settle(a), settle(b)]);
    await holder.done;
    expect(ra.ok && rb.ok, `outcomes: ${ra.ok ? "OK" : ra.outcome} / ${rb.ok ? "OK" : rb.outcome}`).toBe(true);
    if (ra.ok && rb.ok) expect(ra.value.id).toBe(rb.value.id);
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
  }, 60_000);

  it("unsynchronised concurrent creation, same key + quote, 3 rounds: exactly one job and one reservation; the loser replays it; never a deadlock", async () => {
    for (let round = 0; round < 3; round += 1) {
      const fx = await fixture();
      const q = await newQuote(fx);
      const a = session();
      const b = session();
      const results = await Promise.all([settle(jobFor(fx, a, q.id, "k")), settle(jobFor(fx, b, q.id, "k"))]);
      for (const r of results) if (!r.ok) expect(r.outcome).not.toBe("DEADLOCK");
      expect(results.filter((r) => r.ok).length).toBeGreaterThanOrEqual(1);
      const ids = new Set(results.filter((r) => r.ok).map((r) => (r as { value: { id: string } }).value.id));
      expect(ids.size).toBe(1);
      expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
    }
  }, 120_000);

  it("same key with a DIFFERENT quote is a CONFLICT (409) against the real unique index and creates/reserves nothing more", async () => {
    const fx = await fixture();
    const q1 = await newQuote(fx);
    const q2 = await newQuote(fx);
    const s = session();
    await jobFor(fx, s, q1.id, "k");
    const r = await settle(jobFor(fx, s, q2.id, "k"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.outcome).toBe("CONFLICT");
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
  }, 60_000);

  it("archive wins the lock FIRST: a queued new job is refused 409 COURSE_ARCHIVED with no job, reservation or ledger row; the accepted-job replay is unaffected afterwards", async () => {
    const fx = await fixture();
    const qOld = await newQuote(fx);
    const sOld = session();
    const accepted = await jobFor(fx, sOld, qOld.id, "old");
    const q = await newQuote(fx);
    const before = await money(fx);
    const holder = holdCourseLock(session(), fx, async (tx) => {
      await tx.course.update({ where: { id: fx.courseId }, data: { status: "ARCHIVED", archivedAt: new Date() } }); // what archiveCourse commits, held uncommitted with the lock
    });
    await holder.locked;
    const s = session();
    const p = await pidOf(s);
    const create = jobFor(fx, s, q.id, "new");
    await waitBlocked(p, "new job waiting behind the archiving transaction");
    holder.release();
    const r = await settle(create);
    await holder.done;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.outcome).toBe("ARCHIVED");
    expect(await money(fx)).toEqual(before);
    const replay = await settle(jobFor(fx, session(), qOld.id, "old"));
    expect(replay.ok && replay.value.id).toBe(accepted.id);
  }, 60_000);

  it("the job wins the lock FIRST: it is created and reserved, and the queued archive then commits (archive cancels / refunds nothing)", async () => {
    const fx = await fixture();
    const q = await newQuote(fx);
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sJob = session();
    const sArchive = session();
    const pJob = await pidOf(sJob);
    const pArchive = await pidOf(sArchive);
    const create = jobFor(fx, sJob, q.id, "k");
    await waitBlocked(pJob, "job queued first");
    const archive = start(() => as(sArchive, () => archiveCourse(fx.wsId, fx.courseId, sArchive)));
    await waitBlocked(pArchive, "archive queued second");
    holder.release();
    const [rJob, rArchive] = await Promise.all([settle(create), settle(archive)]);
    await holder.done;
    expect(rJob.ok).toBe(true);
    expect(rArchive.ok).toBe(true);
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).status).toBe("ARCHIVED");
    const job = await admin.generationJob.findFirstOrThrow({ where: { courseId: fx.courseId } });
    expect(job.status).toBe("QUEUED"); // the archive did not cancel it
  }, 60_000);

  it("a meaningful SOURCE change committed under the Course lock refuses the queued brief_analysis job (QUOTE_SOURCES_CHANGED), reserving nothing; the frozen snapshot of the quote is untouched", async () => {
    const fx = await fixture();
    const bv = await admin.courseBriefVersion.create({ data: { courseId: fx.courseId, version: 1, dataJson: {} } });
    const note = await admin.sourceMaterial.create({ data: { courseId: fx.courseId, kind: "NOTE", title: "n", noteText: "original", status: "READY" } });
    const q = await newQuote(fx, {
      stage: "brief_analysis",
      stageInput: { seedPredecessor: null, basisBriefVersionId: bv.id, sourceMaterialIds: [note.id], sourceMaterials: [{ kind: "NOTE", title: "n", url: null, noteText: "original" }] }, // UX-3C.5CD: a brief_analysis quote must freeze its seed predecessor (null = none; this course has no canonical version) or acceptance fails closed
    });
    const holder = holdCourseLock(session(), fx, async (tx) => {
      await tx.sourceMaterial.update({ where: { id: note.id }, data: { noteText: "edited meaningfully" } });
    });
    await holder.locked;
    const s = session();
    const p = await pidOf(s);
    const create = jobFor(fx, s, q.id, "k");
    await waitBlocked(p, "job waiting behind the source writer");
    holder.release();
    const r = await settle(create);
    await holder.done;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.outcome).toBe("SOURCES_CHANGED");
    expect(await money(fx)).toEqual({ jobs: 0, reserves: 0, balance: [1000, 0] });
    expect((await admin.generationQuote.findUniqueOrThrow({ where: { id: q.id } })).costDriversJson).toEqual(q.costDriversJson);
  }, 60_000);

  it("an UNRELATED source change committed under the lock (a FAILED source) does NOT refuse the queued job; a whitespace-only edit of a frozen note DOES (the prompt carries it verbatim)", async () => {
    const fx = await fixture();
    const bv = await admin.courseBriefVersion.create({ data: { courseId: fx.courseId, version: 1, dataJson: {} } });
    const note = await admin.sourceMaterial.create({ data: { courseId: fx.courseId, kind: "NOTE", title: "n", noteText: "original", status: "READY" } });
    // UX-3C.5CD: `seedPredecessor: null` = the quote froze "no predecessor" (this course has no canonical version). A quote without the key fails closed (QUOTE_BASIS_SUPERSEDED) and would mask the freshness behaviour under test.
    const frozen = { seedPredecessor: null, basisBriefVersionId: bv.id, sourceMaterialIds: [note.id], sourceMaterials: [{ kind: "NOTE", title: "n", url: null, noteText: "original" }] };
    const qUnrelated = await newQuote(fx, { stage: "brief_analysis", stageInput: frozen });
    const qWhitespace = await newQuote(fx, { stage: "brief_analysis", stageInput: frozen });
    const holder = holdCourseLock(session(), fx, async (tx) => {
      await tx.sourceMaterial.create({ data: { courseId: fx.courseId, kind: "NOTE", title: "failed", noteText: "x", status: "FAILED" } });
    });
    await holder.locked;
    const s = session();
    const p = await pidOf(s);
    const unrelated = jobFor(fx, s, qUnrelated.id, "k1");
    await waitBlocked(p, "job waiting behind the source writer");
    holder.release();
    const r = await settle(unrelated);
    await holder.done;
    expect(r.ok, r.ok ? "" : `unexpected outcome ${r.outcome}`).toBe(true);
    await admin.sourceMaterial.update({ where: { id: note.id }, data: { noteText: "original \n" } });
    const refused = await settle(jobFor(fx, session(), qWhitespace.id, "k2"));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.outcome).toBe("SOURCES_CHANGED");
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
  }, 60_000);

  it("F26 script source evidence on REAL rows: physical read order (changed by UPDATEs) is irrelevant; exchanged labels, replacement with the same label, duplicate-label membership and empty-vs-whitespace labels are judged per frozen identity in frozen order; irrelevant fields never refuse", async () => {
    const fx = await fixture();
    const mk = (title: string | null, o: { status?: "READY" | "FAILED" } = {}) =>
      admin.sourceMaterial.create({ data: { courseId: fx.courseId, kind: "NOTE", title, noteText: "n", status: o.status ?? "READY" } });
    const a = await mk("Alpha");
    const b = await mk("Bravo");
    const c = await mk("Charlie");
    const quote = (...entries: [string, string][]) => ({ stage: "script", costDriversJson: { stageInput: { sourceMaterialKeys: entries.map(([id, label]) => ({ id, label })) } } as Prisma.JsonValue });
    const frozen = quote([c.id, "Charlie"], [a.id, "Alpha"], [b.id, "Bravo"]); // frozen order differs from insertion order
    const verdict = async (q: ReturnType<typeof quote>) => assertSourcesFresh(admin, fx.courseId, q).then(() => "FRESH", (e: { errorCode?: string }) => e.errorCode ?? "ERROR");
    expect(await verdict(frozen)).toBe("FRESH");
    // UPDATEs create new tuple versions, so an unordered read can return the rows in a different physical order; the verdict must not move.
    await admin.sourceMaterial.update({ where: { id: a.id }, data: { noteText: "edited note", url: "https://x.example" } }); // fields the script prompt never receives
    await admin.sourceMaterial.update({ where: { id: c.id }, data: { noteText: "edited too" } });
    expect(await verdict(frozen)).toBe("FRESH");
    await admin.sourceMaterial.update({ where: { id: a.id }, data: { title: "Bravo" } }); // labels exchanged between two existing ids
    await admin.sourceMaterial.update({ where: { id: b.id }, data: { title: "Alpha" } });
    expect(await verdict(frozen)).toBe("QUOTE_SOURCES_CHANGED");
    await admin.sourceMaterial.update({ where: { id: a.id }, data: { title: "Alpha" } });
    await admin.sourceMaterial.update({ where: { id: b.id }, data: { title: "Bravo" } });
    expect(await verdict(frozen)).toBe("FRESH");
    await admin.sourceMaterial.delete({ where: { id: b.id } }); // deleted and replaced by a different source with the same label
    const b2 = await mk("Bravo");
    expect(b2.id).not.toBe(b.id);
    expect(await verdict(frozen)).toBe("QUOTE_SOURCES_CHANGED");
    const dup = quote([a.id, "Dup"], [b2.id, "Dup"]); // distinct ids with duplicate labels
    await admin.sourceMaterial.update({ where: { id: a.id }, data: { title: "Dup" } });
    await admin.sourceMaterial.update({ where: { id: b2.id }, data: { title: "Dup" } });
    await admin.sourceMaterial.update({ where: { id: c.id }, data: { status: "FAILED" } });
    expect(await verdict(dup)).toBe("FRESH");
    await admin.sourceMaterial.delete({ where: { id: b2.id } });
    await mk("Dup");
    expect(await verdict(dup)).toBe("QUOTE_SOURCES_CHANGED");
    const e = await mk("");
    const emptyQ = quote([a.id, "Dup"], [e.id, ""]);
    await admin.sourceMaterial.deleteMany({ where: { courseId: fx.courseId, id: { notIn: [a.id, e.id] } } });
    expect(await verdict(emptyQ)).toBe("FRESH");
    await admin.sourceMaterial.update({ where: { id: e.id }, data: { title: " " } });
    expect(await verdict(emptyQ)).toBe("QUOTE_SOURCES_CHANGED");
  }, 60_000);

  const quoteFor = (fx: Fx, c: PrismaClient) => start(() => as(c, () => createGenerationQuote(fx.wsId, fx.courseId, STAGE)));
  const quoteCount = (fx: Fx) => admin.generationQuote.count({ where: { courseId: fx.courseId } });
  /** A competitor that "wins": creates the matching job inside the held Course-lock transaction (committed on release). No reservation is made: only the replay decision is under test. */
  const competitorJob = (fx: Fx, quoteId: string, key: string) => async (tx: Prisma.TransactionClient) => {
    await tx.generationJob.create({ data: { courseId: fx.courseId, userId: fx.userId, stage: STAGE, quoteId, idempotencyKey: key, status: "QUEUED" } });
  };

  // ---------------------------------------------------------------- F23: quote acceptance serialized with archive / restore

  it("F23 archive FIRST: a quote queued behind an uncommitted archive is refused 409 COURSE_ARCHIVED; no quote row, job, reservation or ledger row", async () => {
    const fx = await fixture();
    const before = await money(fx);
    const holder = holdCourseLock(session(), fx, async (tx) => {
      await tx.course.update({ where: { id: fx.courseId }, data: { status: "ARCHIVED", archivedAt: new Date() } });
    });
    await holder.locked;
    const s = session();
    const p = await pidOf(s);
    const create = quoteFor(fx, s);
    await waitBlocked(p, "quote waiting behind the archiving transaction"); // the early advisory read saw the course as live; only the lock decides
    holder.release();
    const r = await settle(create);
    await holder.done;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.outcome).toBe("ARCHIVED");
    expect(await quoteCount(fx)).toBe(0);
    expect(await money(fx)).toEqual(before);
  }, 60_000);

  it("F23 quote FIRST: the quote commits, the queued archive then completes; the stored quote is refused for a job while archived, and consumed after restore; archive and quote change no financial row", async () => {
    const fx = await fixture();
    const before = await money(fx);
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const sQuote = session();
    const sArchive = session();
    const pQuote = await pidOf(sQuote);
    const pArchive = await pidOf(sArchive);
    const quote = quoteFor(fx, sQuote);
    await waitBlocked(pQuote, "quote queued first");
    const archive = start(() => as(sArchive, () => archiveCourse(fx.wsId, fx.courseId, sArchive)));
    await waitBlocked(pArchive, "archive queued second");
    holder.release();
    const [rq, ra] = await Promise.all([settle(quote), settle(archive)]);
    await holder.done;
    expect(rq.ok && ra.ok, `quote ${rq.ok ? "OK" : rq.outcome} / archive ${ra.ok ? "OK" : ra.outcome}`).toBe(true);
    expect(await quoteCount(fx)).toBe(1);
    expect((await admin.course.findUniqueOrThrow({ where: { id: fx.courseId } })).status).toBe("ARCHIVED");
    expect(await money(fx)).toEqual(before);
    const quoteId = (rq as { value: { id: string } }).value.id;
    const refused = await settle(jobFor(fx, session(), quoteId, "k"));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.outcome).toBe("ARCHIVED");
    expect(await money(fx)).toEqual(before);
    const s = session();
    await as(s, () => restoreCourse(fx.wsId, fx.courseId, s));
    const accepted = await settle(jobFor(fx, session(), quoteId, "k"));
    expect(accepted.ok, accepted.ok ? "" : `unexpected outcome ${accepted.outcome}`).toBe(true);
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 1, balance: [900, 100] });
  }, 60_000);

  it("F23 restore then quote: an archived course refuses a new quote; after restore a valid quote is created", async () => {
    const fx = await fixture();
    await admin.course.update({ where: { id: fx.courseId }, data: { status: "ARCHIVED", archivedAt: new Date() } });
    const s = session();
    const refused = await settle(quoteFor(fx, s));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.outcome).toBe("ARCHIVED");
    expect(await quoteCount(fx)).toBe(0);
    await as(s, () => restoreCourse(fx.wsId, fx.courseId, s));
    const ok = await settle(quoteFor(fx, s));
    expect(ok.ok, ok.ok ? "" : `unexpected outcome ${ok.outcome}`).toBe(true);
    expect(await quoteCount(fx)).toBe(1);
  }, 60_000);

  // ---------------------------------------------------------------- F24: authoritative replay order

  /** Waits (bounded) for the intrinsic condition "the quote's own expiry instant has passed" - an observation of the clock the code under test reads, not a delay used as proof. */
  const waitQuoteExpired = (q: { expiresAt: Date }) => waitUntil(async () => Date.now() > q.expiresAt.getTime() + 50, "the quote to expire while the request is waiting", 2_500);

  it("F24 the quote EXPIRES while the request waits for the lock and the matching job was accepted meanwhile: the locked re-check returns that job (no 400), reserving nothing new", async () => {
    const fx = await fixture();
    const q = await newQuote(fx, { ttlMs: 1_500 });
    const holder = holdCourseLock(session(), fx, competitorJob(fx, q.id, "k"));
    await holder.locked;
    const s = session();
    const p = await pidOf(s);
    const req = jobFor(fx, s, q.id, "k"); // its fast lookup (outside the lock) misses: the competitor has not committed
    await waitBlocked(p, "request waiting for the Course lock");
    await waitQuoteExpired(q);
    holder.release();
    const r = await settle(req);
    await holder.done;
    expect(r.ok, r.ok ? "" : `unexpected outcome ${r.outcome}`).toBe(true);
    const only = await admin.generationJob.findFirstOrThrow({ where: { courseId: fx.courseId } });
    if (r.ok) expect(r.value.id).toBe(only.id);
    expect(await money(fx)).toEqual({ jobs: 1, reserves: 0, balance: [1000, 0] }); // the competitor made no reservation; the replay made none either
  }, 60_000);

  it("F24 the quote expires while waiting and NO matching job exists: the existing 400 expiry error, decided under the lock; nothing created or reserved", async () => {
    const fx = await fixture();
    const q = await newQuote(fx, { ttlMs: 1_500 });
    const holder = holdCourseLock(session(), fx);
    await holder.locked;
    const s = session();
    const p = await pidOf(s);
    const req = jobFor(fx, s, q.id, "k");
    await waitBlocked(p, "request waiting for the Course lock"); // proves the rejection below was NOT made before the lock
    await waitQuoteExpired(q);
    holder.release();
    const r = await settle(req);
    await holder.done;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ status: 400, message: "Quote has expired; request a new quote" });
    expect(await money(fx)).toEqual({ jobs: 0, reserves: 0, balance: [1000, 0] });
  }, 60_000);

  it("F24 the quote becomes CONSUMED while waiting: by the MATCHING job (same key) the request replays it; by a DIFFERENT job (another key) it is refused 409 'already been used'", async () => {
    const fx = await fixture();
    const q = await newQuote(fx);
    const holder = holdCourseLock(session(), fx, competitorJob(fx, q.id, "winner"));
    await holder.locked;
    const sSame = session();
    const sOther = session();
    const pSame = await pidOf(sSame);
    const pOther = await pidOf(sOther);
    const same = jobFor(fx, sSame, q.id, "winner");
    await waitBlocked(pSame, "matching request waiting");
    const other = jobFor(fx, sOther, q.id, "loser");
    await waitBlocked(pOther, "different-key request waiting");
    holder.release();
    const [rs, ro] = await Promise.all([settle(same), settle(other)]);
    await holder.done;
    expect(rs.ok, rs.ok ? "" : `unexpected outcome ${rs.outcome}`).toBe(true);
    expect(ro.ok).toBe(false);
    if (!ro.ok) expect(ro.error).toMatchObject({ status: 409, message: "This quote has already been used to create a job" });
    expect(await admin.generationJob.count({ where: { courseId: fx.courseId } })).toBe(1);
    expect((await money(fx)).reserves).toBe(0);
  }, 60_000);

  it("G-C on real rows: the outline target guard accepts an IN_REVIEW version and refuses APPROVED / STALE ones (409 OUTLINE_NOT_EDITABLE)", async () => {
    const fx = await fixture();
    const canonical = await admin.canonicalBriefVersion.create({
      data: { courseId: fx.courseId, version: 1, basisBriefVersionId: (await admin.courseBriefVersion.create({ data: { courseId: fx.courseId, version: 1, dataJson: {} } })).id, contentJson: {} },
    });
    const mk = (version: number, status: "IN_REVIEW" | "APPROVED" | "STALE") =>
      admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: canonical.id, version, title: "o", status } });
    const [review, approved, stale] = [await mk(1, "IN_REVIEW"), await mk(2, "APPROVED"), await mk(3, "STALE")];
    await expect(assertOutlineTargetEditable(admin, fx.courseId, "outline_module", { outlineVersionId: review.id })).resolves.toBeUndefined();
    for (const v of [approved, stale]) {
      await expect(assertOutlineTargetEditable(admin, fx.courseId, "outline_lesson", { outlineVersionId: v.id })).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_NOT_EDITABLE" });
    }
  }, 60_000);
});
