import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { buildScriptPrompt } from "../src/providers/ai/prompts/script";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { createGenerationJob, createGenerationQuote } = await import("../src/modules/generation/generation.service");
const { archiveCourse, restoreCourse } = await import("../src/modules/courses/courses.service");
const guards = await import("../src/modules/generation/creationGuards");

/**
 * UX-3C.5A.4B.3 unit tests (fake-backed: they prove ORDER, error contracts and financial non-interference, NOT PostgreSQL locking/isolation - the opt-in PostgreSQL suite
 * a4b3.creationGuards.postgres.integration.test.ts covers the lock behaviour). PREPARED, NOT RUN by the implementer.
 */
const STAGE = "generic_infra_test_stage";
let seq = 0;

async function seed() {
  const app = createApp();
  const email = `a4b3-${(seq += 1)}-${Math.random().toString(36).slice(2)}@example.com`;
  const auth = await signInAsMock(app, email);
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "A.4B.3" });
  const courseId = res.body.course.id as string;
  const workspaceId = db.courses.find((c) => c.id === courseId)!.workspaceId;
  const userId = db.users.find((u) => u.email === email)!.id;
  await grantCredits(workspaceId, 1000);
  return { workspaceId, userId, courseId };
}

async function quoteRow(w: { workspaceId: string; courseId: string }, o: { stage?: string; stageInput?: Record<string, unknown>; ttlMs?: number } = {}) {
  return prisma.generationQuote.create({
    data: {
      workspaceId: w.workspaceId,
      courseId: w.courseId,
      stage: o.stage ?? STAGE,
      estimatedCredits: 100,
      costDriversJson: { model: "flat-rate-v0", baseCredits: 100, ...(o.stageInput ? { stageInput: o.stageInput } : {}) },
      expiresAt: new Date(Date.now() + (o.ttlMs ?? 3_600_000)),
    },
  });
}

/** Everything a replay or a refusal must not change. */
const financial = async (workspaceId: string) =>
  JSON.stringify({ jobs: db.generationJobs, ledger: db.creditLedgerEntries, balance: await getBalance(workspaceId) });

describe("A.4B.3 D3/F9 generic replay-first (fake-backed)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  it("same key + same quote after the quote EXPIRED: returns the existing job; no new job, reservation or ledger row", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const first = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" });
    (q as { expiresAt: Date }).expiresAt = new Date(Date.now() - 1_000); // the same stored row, now expired
    const before = await financial(w.workspaceId);
    const again = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" });
    expect(again.id).toBe(first.id);
    expect(await financial(w.workspaceId)).toBe(before);
    expect(db.generationJobs).toHaveLength(1);
    // The ledger holds the workspace's initial funding (seed() grants 1000 credits: one GRANT) PLUS the single reservation. Both are legitimate; what must hold is that the
    // replay added nothing and that exactly ONE RESERVE belongs to the accepted job.
    expect(db.creditLedgerEntries.map((e) => e.type).sort()).toEqual(["GRANT", "RESERVE"]);
    const reserves = db.creditLedgerEntries.filter((e) => e.type === "RESERVE");
    expect(reserves).toHaveLength(1);
    expect(reserves[0]).toMatchObject({ workspaceId: w.workspaceId, jobId: first.id, amount: q.estimatedCredits });
    expect(reserves.filter((e) => e.jobId === first.id)).toHaveLength(1);
    expect(db.creditLedgerEntries.filter((e) => e.type === "GRANT")).toHaveLength(1); // the funding entry is not a reservation
    expect(db.creditLedgerEntries.filter((e) => e.type !== "GRANT" && e.type !== "RESERVE")).toHaveLength(0);
  });

  it("same key + a DIFFERENT quote: 409 IDEMPOTENCY_KEY_CONFLICT, nothing created or reserved", async () => {
    const w = await seed();
    const q1 = await quoteRow(w);
    const q2 = await quoteRow(w);
    await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q1.id, idempotencyKey: "k1" });
    const before = await financial(w.workspaceId);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q2.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 409, errorCode: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(await financial(w.workspaceId)).toBe(before);
  });

  it("an EXPIRED quote with no existing job keeps the existing expiration error (400) and reserves nothing", async () => {
    const w = await seed();
    const q = await quoteRow(w, { ttlMs: -1_000 });
    const before = await financial(w.workspaceId);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 400, message: "Quote has expired; request a new quote" });
    expect(await financial(w.workspaceId)).toBe(before);
  });

  it("replay is never revealed to an unauthorised caller: another workspace, or a quote of another course, is 404 BEFORE any replay lookup", async () => {
    const w = await seed();
    const other = await seed();
    const q = await quoteRow(w);
    await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" });
    const lookup = vi.spyOn(prisma.generationJob, "findUnique");
    await expect(createGenerationJob(other.workspaceId, other.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 404 });
    await expect(createGenerationJob(other.workspaceId, other.userId, other.courseId, { quoteId: q.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 404 });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("replay AFTER the course was archived still returns the accepted job; a NEW job request is 409 COURSE_ARCHIVED and reserves nothing", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const first = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" });
    await archiveCourse(w.workspaceId, w.courseId);
    const before = await financial(w.workspaceId);
    expect((await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" })).id).toBe(first.id);
    const q2 = await quoteRow(w);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q2.id, idempotencyKey: "k2" })).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    expect(await financial(w.workspaceId)).toBe(before); // archive cancels / refunds / modifies nothing; the refusal reserves nothing
  });

  it("a new quote on an archived course is 409 COURSE_ARCHIVED; after restore a quote and a job are accepted again", async () => {
    const w = await seed();
    await archiveCourse(w.workspaceId, w.courseId);
    await expect(createGenerationQuote(w.workspaceId, w.courseId, STAGE)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    await restoreCourse(w.workspaceId, w.courseId);
    const quote = await createGenerationQuote(w.workspaceId, w.courseId, STAGE);
    const job = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: quote.id, idempotencyKey: "after-restore" });
    expect(job.status).toBe("queued"); // the public wire contract (JOB_STATUS_TO_WIRE) is lowercase
    expect(db.generationJobs.find((j) => j.id === job.id)!.status).toBe("QUEUED"); // the persisted Prisma enum value
  });

  it("the archive guard runs UNDER the Course lock, after the locked replay re-check (call order)", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    await archiveCourse(w.workspaceId, w.courseId);
    const order: string[] = [];
    vi.spyOn(prisma, "$queryRaw").mockImplementation((async (...a: unknown[]) => {
      const text = (a[0] as TemplateStringsArray).join("?");
      if (/FOR NO KEY UPDATE/.test(text)) {
        order.push("course.lock");
        return [{ id: w.courseId }];
      }
      return [{ set_config: "3000ms" }];
    }) as never);
    const find = vi.spyOn(prisma.generationJob, "findUnique");
    find.mockImplementation((async (args: { where: Record<string, unknown> }) => {
      order.push(args.where.quoteId ? "job.byQuote" : "job.byKey");
      return null;
    }) as never);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" })).rejects.toMatchObject({ errorCode: "COURSE_ARCHIVED" });
    // outside the transaction ONLY the fast replay lookup (by key); inside: lock, locked replay re-check (by key), consumed-quote check (by quote) - and only THEN the archive refusal.
    expect(order).toEqual(["job.byKey", "course.lock", "job.byKey", "job.byQuote"]);
  });

  it("a competing job that COMMITS while this request waits for the Course lock is returned as the replay: no second reservation", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const winner = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: (await quoteRow(w)).id, idempotencyKey: "other" });
    // Simulate the winner for THIS key committing during our lock wait: the outside-the-transaction lookup sees nothing, the locked lookup sees the winner.
    const winnerRow = db.generationJobs.find((j) => j.id === winner.id)!;
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob);
    let calls = 0;
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (args: never) => {
      calls += 1;
      if (calls === 1) return null; // outside the transaction: the fast replay lookup misses
      if (calls === 2) return { ...winnerRow, quoteId: q.id, idempotencyKey: "k" } as never; // the locked replay lookup now sees the committed winner
      return realFind(args);
    }) as never);
    const before = await financial(w.workspaceId);
    const result = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" });
    expect(result.id).toBe(winner.id);
    expect(await financial(w.workspaceId)).toBe(before); // no new job, reservation or ledger row from the replay
  });

  it("AMBIGUOUS commit that DID commit (acknowledgement lost): the committed job is returned and exactly ONE reservation exists", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const real = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (fn: never, opts: never) => {
      await real(fn, opts);
      throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });
    }) as never);
    const job = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" });
    expect(db.generationJobs).toHaveLength(1);
    expect(job.id).toBe(db.generationJobs[0]!.id);
    expect(db.creditLedgerEntries.filter((e) => e.type === "RESERVE")).toHaveLength(1);
  });

  it("AMBIGUOUS commit where nothing committed: ONE absent read is not proof of rollback - the ORIGINAL error is rethrown; the same-key retry then creates exactly one job", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async () => {
      throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });
    }) as never);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" })).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(db.generationJobs).toHaveLength(0);
    const retry = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" });
    expect(db.generationJobs.map((j) => j.id)).toEqual([retry.id]);
    expect(db.creditLedgerEntries.filter((e) => e.type === "RESERVE")).toHaveLength(1);
  });

  it("a job found by the LOCKED replay lookup under a DIFFERENT quote is a 409 conflict, never returned as a replay; nothing new is reserved", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const q2 = await quoteRow(w);
    await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q2.id, idempotencyKey: "k" });
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob);
    let calls = 0;
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (args: never) => {
      calls += 1;
      return calls === 1 ? null : realFind(args); // the fast lookup outside the transaction misses; the locked one is real and finds the other-quote job
    }) as never);
    const before = await financial(w.workspaceId);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" })).rejects.toMatchObject({ status: 409, errorCode: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(await financial(w.workspaceId)).toBe(before);
  });

  it("replay after a dependency changed: the accepted brief_analysis job stays accessible; a NEW quote built on the old basis is refused (409 QUOTE_BASIS_SUPERSEDED)", async () => {
    const w = await seed();
    const v1 = { id: "bv1", courseId: w.courseId, version: 1, dataJson: {}, createdAt: new Date() };
    db.courseBriefVersions.push(v1 as never);
    const frozen = { basisBriefVersionId: "bv1", sourceMaterialIds: [], sourceMaterials: [], seedPredecessor: null }; // D-N3: a current quote always freezes its seed predecessor (null = none)
    const qa = await quoteRow(w, { stage: "brief_analysis", stageInput: frozen });
    const qb = await quoteRow(w, { stage: "brief_analysis", stageInput: frozen });
    const accepted = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: qa.id, idempotencyKey: "ka" });
    db.courseBriefVersions.push({ ...v1, id: "bv2", version: 2 } as never); // the intake moved on
    expect((await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: qa.id, idempotencyKey: "ka" })).id).toBe(accepted.id);
    const before = await financial(w.workspaceId);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: qb.id, idempotencyKey: "kb" })).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    expect(await financial(w.workspaceId)).toBe(before);
    expect(db.generationJobs[0]!.inputSnapshot).toEqual(qa.costDriversJson); // the accepted snapshot is the immutable frozen quote
  });
});

describe("A.4B.3 D6/F10 source freshness against the frozen EFFECTIVE inputs (fake-backed)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  const src = (courseId: string, id: string, o: Partial<{ title: string | null; url: string | null; noteText: string | null; status: string; kind: string }> = {}) =>
    db.sourceMaterials.push({
      id,
      courseId,
      kind: o.kind ?? "NOTE",
      artifactId: null,
      title: "title" in o ? o.title : `t-${id}`, // an explicit null / "" is kept (it is data, not "absent")
      url: "url" in o ? o.url : null,
      noteText: "noteText" in o ? o.noteText : `n-${id}`,
      status: o.status ?? "READY",
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
  const briefQuote = (ids: string[], rows: { kind: string; title: string | null; url: string | null; noteText: string | null }[]) => ({ stage: "brief_analysis", costDriversJson: { stageInput: { sourceMaterialIds: ids, sourceMaterials: rows } } as never });

  it("brief_analysis: an UNCHANGED READY set passes; the frozen order is irrelevant", async () => {
    src("c", "s1");
    src("c", "s2");
    const q = briefQuote(["s2", "s1"], [{ kind: "NOTE", title: "t-s2", url: null, noteText: "n-s2" }, { kind: "NOTE", title: "t-s1", url: null, noteText: "n-s1" }]);
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
  });

  it("brief_analysis: an EDITED note, an ADDED source and a REMOVED source are meaningful and refuse with 409 QUOTE_SOURCES_CHANGED (matching ids alone are not enough)", async () => {
    src("c", "s1", { noteText: "edited after the quote" });
    const edited = briefQuote(["s1"], [{ kind: "NOTE", title: "t-s1", url: null, noteText: "n-s1" }]);
    await expect(guards.assertSourcesFresh(prisma as never, "c", edited)).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_SOURCES_CHANGED" });
    resetFakeDb();
    src("c", "s1");
    src("c", "s-new");
    await expect(guards.assertSourcesFresh(prisma as never, "c", briefQuote(["s1"], [{ kind: "NOTE", title: "t-s1", url: null, noteText: "n-s1" }]))).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    resetFakeDb();
    src("c", "s1");
    await expect(
      guards.assertSourcesFresh(prisma as never, "c", briefQuote(["s1", "gone"], [{ kind: "NOTE", title: "t-s1", url: null, noteText: "n-s1" }, { kind: "NOTE", title: "x", url: null, noteText: "x" }])),
    ).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
  });

  it("brief_analysis is STRICT: the prompt serialises each field verbatim, so a whitespace, Unicode-composition or null-vs-empty change IS a meaningful change (F25: the A.4B.3 normalisation assumption was unsupported)", async () => {
    const frozen = (o: Partial<{ title: string | null; url: string | null; noteText: string | null }>) =>
      briefQuote(["s1"], [{ kind: "NOTE", title: o.title === undefined ? "t" : o.title, url: o.url === undefined ? null : o.url, noteText: o.noteText === undefined ? "body" : o.noteText }]);
    const cases: [string, Parameters<typeof src>[2], ReturnType<typeof frozen>][] = [
      ["outer whitespace in the note", { title: "t", noteText: "body\n" }, frozen({})],
      ["Unicode composition in the title", { title: "Cafe\u0301", noteText: "body" }, frozen({ title: "Caf\u00e9" })],
      ["empty string where the frozen value is null", { title: "t", url: "", noteText: "body" }, frozen({})],
      ["null where the frozen value is empty", { title: "t", url: null, noteText: "body" }, frozen({ url: "" })],
    ];
    for (const [what, row, q] of cases) {
      resetFakeDb();
      src("c", "s1", row);
      await expect(guards.assertSourcesFresh(prisma as never, "c", q), what).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    }
  });

  it("brief_analysis: every field the prompt carries matters (kind, title, url, note) and so does the id set; a READY status change counts as a removal / addition; other courses and non-READY sources are unrelated", async () => {
    const base = { kind: "LINK", title: "t", url: "https://example.com/a", noteText: null };
    const q = briefQuote(["s1"], [base]);
    const mutate = (patch: Record<string, unknown>) => {
      resetFakeDb();
      src("c", "s1", { kind: "LINK", title: "t", url: "https://example.com/a", noteText: null, ...patch } as never);
    };
    mutate({});
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
    for (const patch of [{ kind: "NOTE" }, { title: "other" }, { url: "https://example.com/b" }, { noteText: "now has a note" }]) {
      mutate(patch);
      await expect(guards.assertSourcesFresh(prisma as never, "c", q), JSON.stringify(patch)).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    }
    mutate({ status: "FAILED" }); // no longer READY: it left the effective set the quote froze
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    mutate({});
    src("c", "newly-ready"); // a source that became READY after the quote
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    mutate({});
    src("c", "pending", { status: "PENDING" });
    src("other-course", "elsewhere");
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
  });

  it("brief_analysis: the order of a fresh unordered read is not a staleness signal, but the frozen id-to-summary ALIGNMENT is (swapped summaries fail)", async () => {
    src("c", "s1", { title: "one", noteText: "n1" });
    src("c", "s2", { title: "two", noteText: "n2" });
    const row = (t: string, n: string) => ({ kind: "NOTE", title: t, url: null, noteText: n });
    await expect(guards.assertSourcesFresh(prisma as never, "c", briefQuote(["s2", "s1"], [row("two", "n2"), row("one", "n1")]))).resolves.toBeUndefined();
    await expect(guards.assertSourcesFresh(prisma as never, "c", briefQuote(["s1", "s2"], [row("two", "n2"), row("one", "n1")]))).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
  });

  /** A script quote's frozen source evidence: entries in FROZEN order, exactly what scripts.service.ts builds ({ id, label: title ?? id }). */
  const scriptSrcQuote = (...entries: [string, string][]) => ({
    stage: "script",
    costDriversJson: { stageInput: { sourceMaterialKeys: entries.map(([id, label]) => ({ id, label })) } } as never,
  });

  it("F26 script: unchanged sources returned in ANY database order are fresh - the order of a fresh unordered read is not a staleness signal; the frozen order is what is compared", async () => {
    src("c", "a", { title: "A" });
    src("c", "b", { title: "B" });
    src("c", "c3", { title: "C" });
    const frozen = scriptSrcQuote(["b", "B"], ["c3", "C"], ["a", "A"]); // frozen order is NOT the db order
    await expect(guards.assertSourcesFresh(prisma as never, "c", frozen)).resolves.toBeUndefined();
    db.sourceMaterials.reverse();
    await expect(guards.assertSourcesFresh(prisma as never, "c", frozen)).resolves.toBeUndefined();
    db.sourceMaterials.push(db.sourceMaterials.shift()!);
    await expect(guards.assertSourcesFresh(prisma as never, "c", frozen)).resolves.toBeUndefined();
  });

  it("F26 script: labels EXCHANGED between two existing source ids are a meaningful change (the ordered provider text would differ), even though the label multiset is identical", async () => {
    src("c", "a", { title: "Y" }); // was "X"
    src("c", "b", { title: "X" }); // was "Y"
    await expect(guards.assertSourcesFresh(prisma as never, "c", scriptSrcQuote(["a", "X"], ["b", "Y"]))).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    expect(guards.scriptProviderText(["X", "Y"])).not.toBe(guards.scriptProviderText(["Y", "X"])); // the reconstructed ordered text really differs
  });

  it("F26 script: a deleted source REPLACED by a different source with the same label refuses (the frozen identity is gone), as does any membership change with an identical label multiset", async () => {
    const q = scriptSrcQuote(["a", "X"], ["b", "Y"]);
    src("c", "a", { title: "X" });
    src("c", "b", { title: "Y" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
    db.sourceMaterials = db.sourceMaterials.filter((r) => r.id !== "a");
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "deleted").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    src("c", "a-new", { title: "X" }); // same label, new identity
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "replaced").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    resetFakeDb();
    src("c", "a", { title: "X" });
    src("c", "b", { title: "Y" });
    db.sourceMaterials.find((r) => r.id === "b")!.status = "FAILED"; // left the READY set
    src("c", "b2", { title: "Y" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "same multiset, different membership").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
  });

  it("F26 script: DISTINCT sources with DUPLICATE labels are compared per identity - both present passes in any order; one deleted, one replaced, one renamed or an extra duplicate refuses", async () => {
    const q = scriptSrcQuote(["a", "X"], ["b", "X"]);
    src("c", "a", { title: "X" });
    src("c", "b", { title: "X" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
    db.sourceMaterials.reverse();
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
    src("c", "extra", { title: "X" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "extra duplicate").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    db.sourceMaterials = db.sourceMaterials.filter((r) => r.id !== "extra" && r.id !== "a");
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "one deleted").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    src("c", "c-new", { title: "X" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "one replaced").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    db.sourceMaterials = db.sourceMaterials.filter((r) => r.id !== "c-new");
    src("c", "a", { title: "X2" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "one renamed").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
  });

  it("F26 script: EMPTY versus WHITESPACE-only versus absent labels are compared strictly per identity (the real prompt drops only \"\"): \"\" stays \"\", but \"\" -> \" \", \" \" -> \"\" and \"\" -> null title (label becomes the id) all refuse", async () => {
    const q = scriptSrcQuote(["a", ""], ["b", "B"]);
    src("c", "a", { title: "" });
    src("c", "b", { title: "B" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
    const a = () => db.sourceMaterials.find((r) => r.id === "a")!;
    a().title = " ";
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "empty -> whitespace").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    a().title = null;
    await expect(guards.assertSourcesFresh(prisma as never, "c", q), "empty -> null (label = id)").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    a().title = "";
    await expect(guards.assertSourcesFresh(prisma as never, "c", scriptSrcQuote(["a", " "], ["b", "B"])), "whitespace -> empty").rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    expect(guards.scriptProviderText(["", "B"])).toBe("B"); // the empty label is dropped by the real prompt ...
    expect(guards.scriptProviderText([" ", "B"])).toBe(" , B"); // ... a whitespace-only label is not
  });

  it("F26 script: fields the script prompt never receives (kind, url, note text, status-irrelevant metadata) and unrelated course sources never invalidate; an unchanged id with an unchanged label stays fresh", async () => {
    const q = scriptSrcQuote(["a", "A"], ["b", "B"]);
    src("c", "a", { title: "A", noteText: "n", url: null, kind: "NOTE" });
    src("c", "b", { title: "B", noteText: null, url: "https://x.example", kind: "LINK" });
    src("other-course", "elsewhere", { title: "Z" });
    src("c", "pending", { title: "P", status: "PENDING" }); // not READY: not part of the set
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
    const a = db.sourceMaterials.find((r) => r.id === "a")!;
    a.noteText = "completely different note"; a.url = "https://changed.example"; a.kind = "LINK";
    db.sourceMaterials.find((r) => r.id === "b")!.noteText = "now has a note";
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).resolves.toBeUndefined();
  });

  it("F26 script: an ADDED READY source and a REMOVED source both refuse; an empty frozen set is fresh only while the course still has no READY source", async () => {
    const q = scriptSrcQuote(["a", "A"]);
    src("c", "a", { title: "A" });
    src("c", "added", { title: "New" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    resetFakeDb();
    await expect(guards.assertSourcesFresh(prisma as never, "c", q)).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
    const empty = scriptSrcQuote();
    await expect(guards.assertSourcesFresh(prisma as never, "c", empty)).resolves.toBeUndefined();
    src("c", "late", { title: "Late" });
    await expect(guards.assertSourcesFresh(prisma as never, "c", empty)).rejects.toMatchObject({ errorCode: "QUOTE_SOURCES_CHANGED" });
  });

  it("F26 accepted-job execution: the job copies the frozen snapshot verbatim, and the provider prompt built from it renders the FROZEN order regardless of later source reorder, rename, replacement or deletion", async () => {
    const w = await seed();
    const frozenKeys = [{ id: "b", label: "Bravo" }, { id: "a", label: "Alpha" }];
    const q = await quoteRow(w, { stageInput: { sourceMaterialKeys: frozenKeys, lessonTitle: "L" } });
    const job = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" });
    const stored = () => db.generationJobs.find((j) => j.id === job.id)!.inputSnapshot as { stageInput: { sourceMaterialKeys: unknown } };
    const render = () => buildScriptPrompt({ payload: stored() } as never).user;
    const before = render();
    expect(before).toContain("Bravo, Alpha");
    expect(stored().stageInput.sourceMaterialKeys).toEqual(frozenKeys);
    src(w.courseId, "a", { title: "Renamed" });
    src(w.courseId, "b", { title: "Other" });
    src(w.courseId, "zzz", { title: "Zulu" });
    db.sourceMaterials.reverse();
    db.sourceMaterials = db.sourceMaterials.filter((r) => r.id !== "b");
    expect(stored().stageInput.sourceMaterialKeys).toEqual(frozenKeys);
    expect(render()).toBe(before);
  });

  it("missing, malformed or DUPLICATE frozen evidence FAILS CLOSED (QUOTE_BASIS_SUPERSEDED) for the stages that require it, and stages that freeze no sources are not validated at all", async () => {
    const full = { kind: "NOTE", title: "t", url: null, noteText: "n" };
    const bad = [
      { stage: "brief_analysis", costDriversJson: null },
      { stage: "brief_analysis", costDriversJson: { stageInput: { sourceMaterialIds: ["a"], sourceMaterials: [] } } as never },
      { stage: "brief_analysis", costDriversJson: { stageInput: { sourceMaterialIds: ["a", "a"], sourceMaterials: [full, full] } } as never },
      { stage: "brief_analysis", costDriversJson: { stageInput: { sourceMaterialIds: ["a"], sourceMaterials: [{ kind: "NOTE", title: "t", url: null }] } } as never },
      { stage: "brief_analysis", costDriversJson: { stageInput: { sourceMaterialIds: ["a"], sourceMaterials: [{ ...full, noteText: 5 }] } } as never },
      { stage: "brief_analysis", costDriversJson: { stageInput: { sourceMaterialIds: ["a"], sourceMaterials: ["text"] } } as never },
      { stage: "brief_analysis", costDriversJson: { stageInput: { sourceMaterialIds: [""], sourceMaterials: [full] } } as never },
      { stage: "script", costDriversJson: { stageInput: {} } as never },
      { stage: "script", costDriversJson: { stageInput: { sourceMaterialKeys: [{ id: "a" }] } } as never },
      { stage: "script", costDriversJson: { stageInput: { sourceMaterialKeys: [{ id: "a", label: "x" }, { id: "a", label: "y" }] } } as never },
    ];
    for (const q of bad) await expect(guards.assertSourcesFresh(prisma as never, "c", q), JSON.stringify(q)).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    for (const stage of ["research", "strategy", "outline", "outline_module", "outline_lesson", "script_edit", "slides", "voice", "video", STAGE]) {
      await expect(guards.assertSourcesFresh(prisma as never, "c", { stage, costDriversJson: null })).resolves.toBeUndefined();
    }
  });

  it("job creation refuses a brief_analysis quote whose sources changed (no reservation, no job); the accepted job's snapshot is never rewritten", async () => {
    const w = await seed();
    db.courseBriefVersions.push({ id: "bv1", courseId: w.courseId, version: 1, dataJson: {}, createdAt: new Date() } as never);
    src(w.courseId, "s1");
    const frozen = { basisBriefVersionId: "bv1", sourceMaterialIds: ["s1"], sourceMaterials: [{ kind: "NOTE", title: "t-s1", url: null, noteText: "n-s1" }], seedPredecessor: null };
    const stale = await quoteRow(w, { stage: "brief_analysis", stageInput: frozen });
    const ok = await quoteRow(w, { stage: "brief_analysis", stageInput: frozen });
    const accepted = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: ok.id, idempotencyKey: "ok" });
    const snapshot = JSON.stringify(db.generationJobs[0]!.inputSnapshot);
    db.sourceMaterials[0]!.noteText = "a meaningful change";
    const before = await financial(w.workspaceId);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: stale.id, idempotencyKey: "stale" })).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_SOURCES_CHANGED" });
    expect(await financial(w.workspaceId)).toBe(before);
    expect(JSON.stringify(db.generationJobs[0]!.inputSnapshot)).toBe(snapshot);
    expect((await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: ok.id, idempotencyKey: "ok" })).id).toBe(accepted.id); // replay unaffected
  });
});

describe("A.4B.3-Fix1 F23 quote acceptance under the Course lock and F24 authoritative replay order (fake-backed)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  it("F23: a generic quote is accepted INSIDE the Course-locked transaction: lock first, then the quote row, written through the transaction client", async () => {
    const w = await seed();
    const order: string[] = [];
    const realQueryRaw = prisma.$queryRaw.bind(prisma);
    vi.spyOn(prisma, "$queryRaw").mockImplementation((async (...a: unknown[]) => {
      if (/FOR NO KEY UPDATE/.test((a[0] as TemplateStringsArray).join("?"))) order.push("course.lock");
      return (realQueryRaw as (...x: unknown[]) => unknown)(...a);
    }) as never);
    const realCreate = prisma.generationQuote.create.bind(prisma.generationQuote);
    vi.spyOn(prisma.generationQuote, "create").mockImplementation((async (args: never) => {
      order.push("quote.create");
      return realCreate(args);
    }) as never);
    await createGenerationQuote(w.workspaceId, w.courseId, STAGE);
    expect(order).toEqual(["course.lock", "quote.create"]);
  });

  it("F23: archive commits BETWEEN the early read and the lock -> 409 COURSE_ARCHIVED from the authoritative check; no quote persisted, no job, reservation or ledger row", async () => {
    const w = await seed();
    const before = await financial(w.workspaceId);
    const quotes = db.generationQuotes.length;
    const real = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (fn: never, opts: never) => {
      const row = db.courses.find((c) => c.id === w.courseId)!;
      row.status = "ARCHIVED";
      row.archivedAt = new Date(); // the archive commit that beat the lock
      return real(fn, opts);
    }) as never);
    await expect(createGenerationQuote(w.workspaceId, w.courseId, STAGE)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    expect(db.generationQuotes).toHaveLength(quotes);
    expect(await financial(w.workspaceId)).toBe(before);
  });

  it("F23: a snapshot that became stale between construction and the lock is REFUSED, never persisted (brief_analysis basis superseded)", async () => {
    const w = await seed();
    db.courseBriefVersions.push({ id: "bv1", courseId: w.courseId, version: 1, dataJson: {}, createdAt: new Date() } as never);
    const quotes = db.generationQuotes.length;
    const real = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (fn: never, opts: never) => {
      db.courseBriefVersions.push({ id: "bv2", courseId: w.courseId, version: 2, dataJson: {}, createdAt: new Date() } as never);
      return real(fn, opts);
    }) as never);
    await expect(createGenerationQuote(w.workspaceId, w.courseId, "brief_analysis")).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    expect(db.generationQuotes).toHaveLength(quotes);
  });

  it("F23: quote FIRST, archive after: the stored quote is refused for a new job while archived (no reservation); after restore it is consumed if still valid; the financial rows never change from the quote or the archive", async () => {
    const w = await seed();
    const before = await financial(w.workspaceId);
    const quote = await createGenerationQuote(w.workspaceId, w.courseId, STAGE);
    await archiveCourse(w.workspaceId, w.courseId);
    expect(db.generationQuotes.map((q) => q.id)).toContain(quote.id); // the quote stays stored
    expect(await financial(w.workspaceId)).toBe(before);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: quote.id, idempotencyKey: "k" })).rejects.toMatchObject({ errorCode: "COURSE_ARCHIVED" });
    expect(await financial(w.workspaceId)).toBe(before);
    await restoreCourse(w.workspaceId, w.courseId);
    const job = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: quote.id, idempotencyKey: "k" });
    expect(job.status).toBe("queued"); // the public wire contract (JOB_STATUS_TO_WIRE) is lowercase
    expect(db.generationJobs.find((j) => j.id === job.id)!.status).toBe("QUEUED"); // the persisted Prisma enum value
    expect(db.creditLedgerEntries.filter((e) => e.type === "RESERVE")).toHaveLength(1);
  });

  it("F23 / F46 / F71: a slide_plan quote is still refused on an archived course with nothing financial changed (this world has no lesson, so the pre-F46 input error applies first; the COURSE_ARCHIVED outcome is covered in slidePlanGeneration.f46.test.ts)", async () => {
    const w = await seed();
    await archiveCourse(w.workspaceId, w.courseId);
    const before = await financial(w.workspaceId);
    await expect(createGenerationQuote(w.workspaceId, w.courseId, "slide_plan")).rejects.toBeTruthy();
    expect(await financial(w.workspaceId)).toBe(before);
  });

  it("F24: a quote that EXPIRES while the request waits for the lock does not hide an accepted matching job: the fast lookup misses, the locked re-check finds it and returns it", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const first = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" });
    (q as { expiresAt: Date }).expiresAt = new Date(Date.now() - 1_000);
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob);
    let calls = 0;
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (args: never) => {
      calls += 1;
      return calls === 1 ? null : realFind(args); // the fast path misses (the winner "commits" later), every locked lookup is real
    }) as never);
    const before = await financial(w.workspaceId);
    expect((await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" })).id).toBe(first.id);
    expect(await financial(w.workspaceId)).toBe(before);
  });

  it("F24: expired while waiting WITHOUT a matching job -> the existing 400 expiry error, decided under the lock; nothing reserved", async () => {
    const w = await seed();
    const q = await quoteRow(w, { ttlMs: -1_000 });
    const before = await financial(w.workspaceId);
    const lockCalls: string[] = [];
    const realQueryRaw = prisma.$queryRaw.bind(prisma);
    vi.spyOn(prisma, "$queryRaw").mockImplementation((async (...a: unknown[]) => {
      if (/FOR NO KEY UPDATE/.test((a[0] as TemplateStringsArray).join("?"))) lockCalls.push("lock");
      return (realQueryRaw as (...x: unknown[]) => unknown)(...a);
    }) as never);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" })).rejects.toMatchObject({ status: 400, message: "Quote has expired; request a new quote" });
    expect(lockCalls).toEqual(["lock"]); // the rejection was made under the lock, not before it
    expect(await financial(w.workspaceId)).toBe(before);
  });

  it("F24: the quote became CONSUMED by the MATCHING job (same key) -> that job is the replay, not a 409; by a DIFFERENT job (another key) -> 409 consumed; nothing new is reserved either way", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const winner = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" });
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob);
    let calls = 0;
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (args: never) => {
      calls += 1;
      return calls === 1 ? null : realFind(args);
    }) as never);
    const before = await financial(w.workspaceId);
    expect((await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" })).id).toBe(winner.id);
    calls = 100;
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "another-key" })).rejects.toMatchObject({ status: 409, message: "This quote has already been used to create a job" });
    expect(await financial(w.workspaceId)).toBe(before);
  });

  it("F24: authorisation and scope are untouched by the reorder - another workspace, another course and a cross-stage key are never replayed", async () => {
    const w = await seed();
    const other = await seed();
    const q = await quoteRow(w);
    await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" });
    await expect(createGenerationJob(other.workspaceId, other.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k" })).rejects.toMatchObject({ status: 404 });
    await expect(createGenerationJob(other.workspaceId, other.userId, other.courseId, { quoteId: q.id, idempotencyKey: "k" })).rejects.toMatchObject({ status: 404 });
    const qOtherStage = await quoteRow(w, { stage: "generic_infra_test_stage_b" });
    const created = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: qOtherStage.id, idempotencyKey: "k" }); // same key, different stage: a NEW job, not a replay
    expect(db.generationJobs).toHaveLength(2);
    expect(created.stage).toBe("generic_infra_test_stage_b");
  });
});

describe("A.4B.3 G-C outline regeneration target and D4 script chain (fake-backed)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  const outline = (id: string, courseId: string, status: string) => db.outlineVersions.push({ id, courseId, status, version: 1 } as never);

  it("outline_module / outline_lesson: an IN_REVIEW target passes; APPROVED, WAIVED and STALE are refused 409 OUTLINE_NOT_EDITABLE; missing or foreign evidence fails closed", async () => {
    outline("o-review", "c", "IN_REVIEW");
    for (const stage of ["outline_module", "outline_lesson"]) {
      await expect(guards.assertOutlineTargetEditable(prisma as never, "c", stage, { outlineVersionId: "o-review" })).resolves.toBeUndefined();
    }
    for (const status of ["APPROVED", "WAIVED", "STALE"]) {
      outline(`o-${status}`, "c", status);
      await expect(guards.assertOutlineTargetEditable(prisma as never, "c", "outline_module", { outlineVersionId: `o-${status}` })).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_NOT_EDITABLE" });
    }
    await expect(guards.assertOutlineTargetEditable(prisma as never, "c", "outline_lesson", {})).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    await expect(guards.assertOutlineTargetEditable(prisma as never, "c", "outline_lesson", { outlineVersionId: "nope" })).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    await expect(guards.assertOutlineTargetEditable(prisma as never, "other-course", "outline_lesson", { outlineVersionId: "o-review" })).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    await expect(guards.assertOutlineTargetEditable(prisma as never, "c", "outline", { outlineVersionId: "o-APPROVED" })).resolves.toBeUndefined(); // whole-outline stage: not this guard
  });

  it("the quote-time guard refuses before a quote row exists (no quote is created for a protected outline target)", async () => {
    const w = await seed();
    outline("o-approved", w.courseId, "APPROVED");
    const quotesBefore = db.generationQuotes.length;
    // The stage builder resolves the target itself; the guard sees the SAME stageInput the quote would freeze.
    await expect(guards.assertOutlineTargetEditable(prisma as never, w.courseId, "outline_module", { outlineVersionId: "o-approved" })).rejects.toMatchObject({ errorCode: "OUTLINE_NOT_EDITABLE" });
    expect(db.generationQuotes).toHaveLength(quotesBefore);
  });

  const scriptQuote = (o: Record<string, unknown> = {}) => ({ stage: "script", costDriversJson: { stageInput: { lessonId: "l1", moduleId: "m1", outlineVersionId: "o1", canonicalBriefVersionId: "cb1", ...o } } as never });
  function scriptWorld() {
    db.modules.push({ id: "m1", courseId: "c", outlineVersionId: "o1", order: 1, title: "m", objective: null, duration: null } as never);
    db.lessons.push({ id: "l1", courseId: "c", moduleId: "m1", order: 1, title: "l", objective: null, duration: null } as never);
    db.canonicalBriefVersions.push({ id: "cb1", courseId: "c", version: 1, status: "APPROVED", contentJson: {} } as never);
  }

  it("script D4: the frozen outline / module / lesson / canonical chain must still be the approved current one; the current one is never substituted", async () => {
    scriptWorld();
    const course = { id: "c", approvedOutlineVersionId: "o1" };
    await expect(guards.assertScriptBasisCurrent(prisma as never, course, scriptQuote())).resolves.toBeUndefined();
    await expect(guards.assertScriptBasisCurrent(prisma as never, { id: "c", approvedOutlineVersionId: "o2" }, scriptQuote())).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    await expect(guards.assertScriptBasisCurrent(prisma as never, course, scriptQuote({ moduleId: "m-other" }))).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    db.lessons[0]!.moduleId = "m-moved";
    await expect(guards.assertScriptBasisCurrent(prisma as never, course, scriptQuote())).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    db.lessons[0]!.moduleId = "m1";
    db.canonicalBriefVersions.push({ id: "cb2", courseId: "c", version: 2, status: "APPROVED", contentJson: {} } as never);
    await expect(guards.assertScriptBasisCurrent(prisma as never, course, scriptQuote())).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    for (const missing of ["lessonId", "moduleId", "outlineVersionId", "canonicalBriefVersionId"]) {
      await expect(guards.assertScriptBasisCurrent(prisma as never, course, scriptQuote({ [missing]: undefined }))).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
    }
    await expect(guards.assertScriptBasisCurrent(prisma as never, course, { stage: "slides", costDriversJson: null })).resolves.toBeUndefined(); // other stages: not validated here (deferred, see report)
  });
});
