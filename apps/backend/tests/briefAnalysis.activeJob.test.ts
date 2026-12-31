import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { createGenerationJob } = await import("../src/modules/generation/generation.service");
const active = await import("../src/modules/generation/briefAnalysisActiveJob");

/**
 * UX-3C.5A.4B.4 unit tests (fake-backed). They prove ORDER, error contracts, classification and financial non-interference of the Brief Analysis active-job invariant (D1) and
 * the static shape of the migration / preflight (D2). They CANNOT prove that PostgreSQL enforces the partial unique index or which error metadata Prisma reports for it: that is
 * briefAnalysis.activeJob.postgres.integration.test.ts (opt-in). PREPARED, NOT RUN by the implementer.
 */
const BRIEF = "brief_analysis";
const GENERIC = "generic_infra_test_stage";
let seq = 0;

async function seed() {
  const app = createApp();
  const email = `a4b4-${(seq += 1)}-${Math.random().toString(36).slice(2)}@example.com`;
  const auth = await signInAsMock(app, email);
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "A.4B.4" });
  const courseId = res.body.course.id as string;
  const workspaceId = db.courses.find((c) => c.id === courseId)!.workspaceId;
  const userId = db.users.find((u) => u.email === email)!.id;
  await grantCredits(workspaceId, 1000);
  db.courseBriefVersions.push({ id: `bv-${courseId}`, courseId, version: 1, dataJson: {}, createdAt: new Date() } as never);
  return { workspaceId, userId, courseId };
}
type W = Awaited<ReturnType<typeof seed>>;

const quoteRow = (w: W, stage = BRIEF) =>
  prisma.generationQuote.create({
    data: {
      workspaceId: w.workspaceId,
      courseId: w.courseId,
      stage,
      estimatedCredits: 100,
      costDriversJson: {
        model: "flat-rate-v0",
        baseCredits: 100,
        ...(stage === BRIEF ? { stageInput: { basisBriefVersionId: `bv-${w.courseId}`, sourceMaterialIds: [], sourceMaterials: [], seedPredecessor: null } } : {}),
      },
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });
const jobFor = (w: W, quoteId: string, key: string) => createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId, idempotencyKey: key });
const financial = async (w: W) => JSON.stringify({ jobs: db.generationJobs, ledger: db.creditLedgerEntries, balance: await getBalance(w.workspaceId), quotes: db.generationQuotes.length });
const p2002 = (target: unknown, extra: Record<string, unknown> = {}, message = "Unique constraint failed") =>
  Object.assign(new Error(message), { code: "P2002", meta: { target, ...extra } });

describe("A.4B.4 D1: at most one active brief_analysis job per Course (fake-backed)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  it.each(["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"] as const)(
    "an existing %s brief_analysis job refuses a DIFFERENT new job with 409 ACTIVE_JOB_EXISTS, before anything is reserved; the refused quote stays unconsumed",
    async (status) => {
      const w = await seed();
      const qa = await quoteRow(w);
      const qb = await quoteRow(w);
      const first = await jobFor(w, qa.id, "ka");
      db.generationJobs.find((j) => j.id === first.id)!.status = status;
      const before = await financial(w);
      await expect(jobFor(w, qb.id, "kb")).rejects.toMatchObject({ status: 409, errorCode: "ACTIVE_JOB_EXISTS" });
      expect(await financial(w)).toBe(before); // no job, no RESERVE, balance and quotes untouched
      expect(db.generationJobs).toHaveLength(1);
      expect(db.creditLedgerEntries.filter((e) => e.type === "RESERVE")).toHaveLength(1);
      expect(db.generationJobs.some((j) => j.quoteId === qb.id)).toBe(false);
    },
  );

  it.each(["SUCCEEDED", "FAILED", "FAILED_VALIDATION", "CANCELLED"] as const)("a %s (terminal) brief_analysis job does not prevent a new job (one more reservation, one more job)", async (status) => {
    const w = await seed();
    const qa = await quoteRow(w);
    const qb = await quoteRow(w);
    const first = await jobFor(w, qa.id, "ka");
    db.generationJobs.find((j) => j.id === first.id)!.status = status;
    const second = await jobFor(w, qb.id, "kb");
    expect(second.id).not.toBe(first.id);
    expect(db.generationJobs).toHaveLength(2);
    expect(db.creditLedgerEntries.filter((e) => e.type === "RESERVE")).toHaveLength(2);
  });

  it("a refused request leaves its quote reusable: after the active job ends, the SAME quote (and the same key) creates exactly one job", async () => {
    const w = await seed();
    const qa = await quoteRow(w);
    const qb = await quoteRow(w);
    const first = await jobFor(w, qa.id, "ka");
    await expect(jobFor(w, qb.id, "kb")).rejects.toMatchObject({ errorCode: "ACTIVE_JOB_EXISTS" });
    db.generationJobs.find((j) => j.id === first.id)!.status = "SUCCEEDED";
    const retry = await jobFor(w, qb.id, "kb");
    expect(db.generationJobs.map((j) => j.id)).toEqual([first.id, retry.id]);
    expect(db.creditLedgerEntries.filter((e) => e.type === "RESERVE")).toHaveLength(2);
  });

  it("a managed checkpoint REQUEUE (RUNNING -> QUEUED with the claim fields retained) is still an active job and still holds the slot", async () => {
    const w = await seed();
    const qa = await quoteRow(w);
    const qb = await quoteRow(w);
    const first = await jobFor(w, qa.id, "ka");
    const row = db.generationJobs.find((j) => j.id === first.id)!;
    Object.assign(row, { status: "QUEUED", lockedBy: "worker-1", claimedAt: new Date(), startedAt: new Date() }); // exactly what requeueEpisode / recovery leave behind
    await expect(jobFor(w, qb.id, "kb")).rejects.toMatchObject({ errorCode: "ACTIVE_JOB_EXISTS" });
    expect(db.generationJobs).toHaveLength(1);
  });

  it("same-key replay SUCCEEDS despite the active job (the active-job check never hides a valid replay) and changes nothing; the same key with a different quote is the idempotency conflict, not an active-job refusal", async () => {
    const w = await seed();
    const qa = await quoteRow(w);
    const qb = await quoteRow(w);
    const first = await jobFor(w, qa.id, "ka");
    const before = await financial(w);
    expect((await jobFor(w, qa.id, "ka")).id).toBe(first.id); // fast replay
    await expect(jobFor(w, qb.id, "ka")).rejects.toMatchObject({ status: 409, errorCode: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(await financial(w)).toBe(before);
  });

  it("the authoritative LOCKED replay also wins over the active-job check: a same-key twin that commits after the fast lookup is returned, not refused", async () => {
    const w = await seed();
    const qa = await quoteRow(w);
    const winner = await jobFor(w, qa.id, "ka");
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob);
    let calls = 0;
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (args: never) => {
      calls += 1;
      return calls === 1 ? null : realFind(args); // the fast lookup misses; the locked re-check finds the committed twin
    }) as never);
    const before = await financial(w);
    expect((await jobFor(w, qa.id, "ka")).id).toBe(winner.id);
    expect(await financial(w)).toBe(before);
  });

  it("expiry, consumed-quote, archive and dependency refusals keep their precedence over the active-job refusal", async () => {
    const w = await seed();
    const qa = await quoteRow(w);
    await jobFor(w, qa.id, "ka");
    const expired = await quoteRow(w);
    (expired as { expiresAt: Date }).expiresAt = new Date(Date.now() - 1_000);
    await expect(jobFor(w, expired.id, "kx")).rejects.toMatchObject({ status: 400 });
    await expect(jobFor(w, qa.id, "other-key")).rejects.toMatchObject({ status: 409, message: "This quote has already been used to create a job" });
    const stale = await quoteRow(w);
    db.courseBriefVersions.push({ id: "bv-newer", courseId: w.courseId, version: 2, dataJson: {}, createdAt: new Date() } as never);
    await expect(jobFor(w, stale.id, "ks")).rejects.toMatchObject({ errorCode: "QUOTE_BASIS_SUPERSEDED" });
  });

  it("different Courses are independent: each Course gets its own active brief_analysis job", async () => {
    const a = await seed();
    const b = await seed();
    const ja = await jobFor(a, (await quoteRow(a)).id, "k");
    const jb = await jobFor(b, (await quoteRow(b)).id, "k");
    expect(ja.id).not.toBe(jb.id);
    expect(db.generationJobs).toHaveLength(2);
  });

  it("other stages are unaffected: a brief_analysis active job does not block a generic stage, and a generic stage may hold several jobs on one Course", async () => {
    const w = await seed();
    await jobFor(w, (await quoteRow(w)).id, "kb"); // active brief_analysis
    const g1 = await jobFor(w, (await quoteRow(w, GENERIC)).id, "g1");
    const g2 = await jobFor(w, (await quoteRow(w, GENERIC)).id, "g2"); // a second ACTIVE generic job: no new restriction
    expect(new Set([g1.id, g2.id]).size).toBe(2);
    expect(db.generationJobs).toHaveLength(3);
  });
});

describe("A.4B.4 exact unique-index violation mapping at the job insert (fake-backed)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  /** Makes the NEXT job insert fail the way PostgreSQL / Prisma would for a violated unique key. The fake transaction rolls the reservation back with it. */
  const failNextInsert = (error: unknown) => vi.spyOn(prisma.generationJob, "create").mockImplementationOnce((async () => { throw error; }) as never);

  it.each([
    ["the index name as a string target", p2002(active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX, { modelName: "GenerationJob" })],
    ["the index name inside an array target", p2002([active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX])],
    ["no target but the index name in the message", p2002(undefined, {}, `Unique constraint failed on the constraint: \`${active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX}\``)],
  ])("the exact index violation (%s) becomes 409 ACTIVE_JOB_EXISTS; nothing is created or reserved", async (_name, error) => {
    const w = await seed();
    const q = await quoteRow(w);
    const before = await financial(w);
    failNextInsert(error);
    await expect(jobFor(w, q.id, "k")).rejects.toMatchObject({ status: 409, errorCode: "ACTIVE_JOB_EXISTS" });
    expect(await financial(w)).toBe(before); // the reservation rolled back with the transaction
  });

  it("an index violation whose same-key twin DID commit is a replay, never a refusal: the twin is returned and nothing new is reserved", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    // The twin is created BEFORE the transaction under test so that the fake's rollback snapshot contains it (a competing commit made by another session is not undone by this
    // session's rollback). While the request is in flight it is HIDDEN from every GenerationJob read, simulating "the twin commits only after this request's reads": the fast replay,
    // the locked replay, the consumed-quote read and the Course-locked active-job pre-check ALL miss. It becomes visible when the insert fails (its commit is what caused the violation).
    const twin = await jobFor(w, q.id, "k");
    const before = await financial(w);
    let twinCommitted = false;
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob);
    const realMany = prisma.generationJob.findMany.bind(prisma.generationJob);
    const uniqueReads: boolean[] = [];
    const preChecks: number[] = [];
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (args: never) => {
      uniqueReads.push(twinCommitted);
      return twinCommitted ? realFind(args) : null;
    }) as never);
    vi.spyOn(prisma.generationJob, "findMany").mockImplementation((async (args: never) => {
      const rows = twinCommitted ? await realMany(args) : [];
      if (!twinCommitted) preChecks.push(rows.length);
      return rows;
    }) as never);
    let inserts = 0;
    vi.spyOn(prisma.generationJob, "create").mockImplementationOnce((async () => {
      inserts += 1;
      twinCommitted = true;
      throw p2002(active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX, { modelName: "GenerationJob" }); // the EXACT index violation
    }) as never);

    expect((await jobFor(w, q.id, "k")).id).toBe(twin.id);

    expect(inserts, "the insert-violation path must actually be exercised").toBe(1);
    expect(preChecks, "the Course-locked active-job pre-check ran and missed").toEqual([0]);
    expect(uniqueReads.filter((v) => !v).length, "fast replay, locked replay and consumed-quote reads all missed").toBeGreaterThanOrEqual(3);
    expect(uniqueReads[uniqueReads.length - 1], "the post-rollback same-key lookup saw the committed twin").toBe(true);
    expect(await financial(w)).toBe(before); // no extra job, reservation or ledger entry; the twin survived the rollback
  });

  it.each([
    ["the idempotency key (courseId, stage, idempotencyKey)", p2002(["courseId", "stage", "idempotencyKey"], { modelName: "GenerationJob" })],
    ["the quote key", p2002(["quoteId"], { modelName: "GenerationJob" })],
    ["another unrelated field", p2002(["email"])],
    ["the indexed COLUMN alone on GenerationJob (a column name is not exact index evidence - F34)", p2002(["courseId"], { modelName: "GenerationJob" })],
    ["the indexed column alone with no model reported", p2002(["courseId"])],
    ["a column-only target even though the message mentions the index (the message counts only when there is no target)", p2002(["courseId"], { modelName: "GenerationJob" }, `violates ${active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX}`)],
    ["a string target that merely CONTAINS the index name", p2002(`x${active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX}`)],
    ["the right column on ANOTHER model", p2002(["courseId"], { modelName: "SomethingElse" })],
    ["a two-column target that merely contains courseId", p2002(["courseId", "version"], { modelName: "GenerationJob" })],
    ["a non-unique Prisma error with the same target", Object.assign(new Error("fk"), { code: "P2003", meta: { target: ["courseId"] } })],
    ["a plain error mentioning the index", new Error(active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX)],
  ])("%s is NOT classified as the active-job conflict: the original error propagates and nothing is created", async (_name, error) => {
    const w = await seed();
    const q = await quoteRow(w);
    const before = await financial(w);
    failNextInsert(error);
    const caught = await jobFor(w, q.id, "k").then(() => null, (e: unknown) => e);
    expect(caught).not.toBeNull();
    expect((caught as { errorCode?: string }).errorCode).not.toBe("ACTIVE_JOB_EXISTS");
    expect(await financial(w)).toBe(before);
  });

  it("a COLUMN-ONLY (courseId) violation of the brief insert is NOT mapped: the original P2002 propagates after the transaction rolled back (no job, no reservation, no ledger row)", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const before = await financial(w);
    failNextInsert(p2002(["courseId"], { modelName: "GenerationJob" }));
    const caught = await jobFor(w, q.id, "k").then(() => null, (e: unknown) => e);
    expect((caught as { code?: string }).code).toBe("P2002");
    expect((caught as { errorCode?: string }).errorCode).toBeUndefined();
    expect(await financial(w)).toBe(before);
  });

  it("the classification is applied ONLY to brief_analysis inserts: the same index-named violation on another stage keeps propagating", async () => {
    const w = await seed();
    const q = await quoteRow(w, GENERIC);
    failNextInsert(p2002(active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX, { modelName: "GenerationJob" }));
    const caught = await jobFor(w, q.id, "k").then(() => null, (e: unknown) => e);
    expect((caught as { code?: string }).code).toBe("P2002");
    expect((caught as { errorCode?: string }).errorCode).toBeUndefined();
  });

  it("pure classifier: only a P2002 on GenerationJob that names THIS index qualifies (exact name; never the column alone)", () => {
    const f = active.isActiveBriefAnalysisIndexViolation;
    expect(f(p2002(["courseId"]))).toBe(false); // column-only metadata is not exact index evidence
    expect(f(p2002(["courseId"], { modelName: "GenerationJob" }))).toBe(false);
    expect(f(p2002(active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX))).toBe(true);
    expect(f(p2002([active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX], { modelName: "GenerationJob" }))).toBe(true);
    expect(f(p2002(undefined, {}, `Unique constraint failed on the constraint: \`${active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX}\``))).toBe(true);
    expect(f(p2002(`${active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX}_other`))).toBe(false);
    expect(f(p2002(["courseId", "stage", "idempotencyKey"]))).toBe(false);
    expect(f(p2002(["quoteId"]))).toBe(false);
    expect(f(p2002(["courseId", "quoteId"]))).toBe(false);
    expect(f(p2002([]))).toBe(false);
    expect(f(p2002(undefined, {}, "Unique constraint failed on the fields: (`courseId`)"))).toBe(false);
    expect(f(p2002(["courseId"], { modelName: "Course" }))).toBe(false);
    expect(f(null)).toBe(false);
    expect(f("P2002")).toBe(false);
    expect(f({ code: "P2002" })).toBe(false);
  });
});

describe("A.4B.4-Fix4 D9: a same-key twin that becomes visible at the active-job pre-check (fake-backed)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  /**
   * Simulates a rogue (Course-lock-bypassing) twin that commits after the locked replay and consumed-quote reads: the twin is hidden from every same-key / quote lookup until the active-job
   * pre-check (findMany) has run, and is visible from then on. Returns counters so each test can prove the pre-check hit and the recheck ran.
   */
  function twinAppearsAtPreCheck() {
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob);
    const realMany = prisma.generationJob.findMany.bind(prisma.generationJob);
    const seen = { preChecks: 0, hiddenReads: 0, visibleReads: 0 };
    let preCheckRan = false;
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (args: never) => {
      if (!preCheckRan) { seen.hiddenReads += 1; return null; }
      seen.visibleReads += 1;
      return realFind(args);
    }) as never);
    vi.spyOn(prisma.generationJob, "findMany").mockImplementation((async (args: never) => {
      const rows = await realMany(args);
      seen.preChecks += 1;
      preCheckRan = true;
      return rows;
    }) as never);
    return seen;
  }

  it("same key + same quote: the twin is returned as a replay; no additional job, reservation, ledger entry or balance change", async () => {
    const w = await seed();
    const q = await quoteRow(w);
    const twin = await jobFor(w, q.id, "k");
    const before = await financial(w);
    const seen = twinAppearsAtPreCheck();
    expect((await jobFor(w, q.id, "k")).id).toBe(twin.id);
    expect(seen.preChecks, "the active-job pre-check found the twin").toBe(1);
    expect(seen.hiddenReads, "fast replay, locked replay and consumed-quote reads missed").toBeGreaterThanOrEqual(3);
    expect(seen.visibleReads, "the D9 same-key recheck ran").toBeGreaterThanOrEqual(1);
    expect(await financial(w)).toBe(before);
  });

  it("same key + DIFFERENT quote: IDEMPOTENCY_KEY_CONFLICT, not ACTIVE_JOB_EXISTS and not a replay; nothing changes", async () => {
    const w = await seed();
    const q1 = await quoteRow(w);
    const q2 = await quoteRow(w);
    await jobFor(w, q1.id, "k");
    const before = await financial(w);
    const seen = twinAppearsAtPreCheck();
    await expect(jobFor(w, q2.id, "k")).rejects.toMatchObject({ status: 409, errorCode: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(seen.preChecks).toBe(1);
    expect(seen.visibleReads).toBeGreaterThanOrEqual(1);
    expect(await financial(w)).toBe(before);
  });

  it("a DIFFERENT key with an active job keeps ACTIVE_JOB_EXISTS: an arbitrary active job is never returned as a replay; nothing changes", async () => {
    const w = await seed();
    const q1 = await quoteRow(w);
    const q2 = await quoteRow(w);
    await jobFor(w, q1.id, "other-key");
    const before = await financial(w);
    const seen = twinAppearsAtPreCheck();
    await expect(jobFor(w, q2.id, "k")).rejects.toMatchObject({ status: 409, errorCode: "ACTIVE_JOB_EXISTS" });
    expect(seen.preChecks).toBe(1);
    expect(seen.visibleReads, "the recheck ran and found no same-key job").toBeGreaterThanOrEqual(1);
    expect(await financial(w)).toBe(before);
  });
});

describe("A.4B.4 order and surroundings (static source structure)", () => {
  const SRC = join(__dirname, "..", "src");
  const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
  const service = read("modules/generation/generation.service.ts");
  const fn = service.slice(service.indexOf("export async function createGenerationJob("), service.indexOf("async function getOwnedJob("));

  it("inside the Course-locked transaction the active-job check follows the replay re-check, expiry, consumed, archive and dependency guards and precedes the reservation", () => {
    const tx = fn.slice(fn.indexOf("lockAndReadOwnedCourse(tx")); // the slide_plan branch above has its own (unchanged) expiry check
    const order = ["lockAndReadOwnedCourse(tx", "courseId_stage_idempotencyKey", "has expired", "already been used", "isCourseArchived(course)", "assertGenericCreationValid(tx", "findActiveBriefAnalysisJob(tx", "reserveCredits(tx", "tx.generationJob.create", "recordReserveEntry(tx"].map((m) => tx.indexOf(m));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("slide_plan is routed to its own module BEFORE any Brief Analysis logic and its module does not reference the new invariant", () => {
    expect(fn.indexOf("createSlidePlanJob(")).toBeLessThan(fn.indexOf("findActiveBriefAnalysisJob("));
    expect(read("modules/generation/slidePlanGeneration.ts")).not.toMatch(/briefAnalysisActiveJob|ACTIVE_BRIEF_ANALYSIS/);
    expect(fn.match(/findActiveBriefAnalysisJob\(/g)).toHaveLength(1);
    expect(fn).toMatch(/quote\.stage === BRIEF_ANALYSIS_STAGE && \(await findActiveBriefAnalysisJob/); // only this stage is restricted
  });

  it("the unique-violation classification wraps only the job insert and the marker is converted AFTER the same-key lookup", () => {
    expect(fn.match(/isActiveBriefAnalysisIndexViolation\(/g)).toHaveLength(1);
    expect(fn.indexOf("isActiveBriefAnalysisIndexViolation(")).toBeGreaterThan(fn.indexOf("tx.generationJob.create"));
    expect(fn.indexOf("isActiveBriefAnalysisIndexViolation(")).toBeLessThan(fn.indexOf("recordReserveEntry(tx"));
    const catchBlock = fn.slice(fn.indexOf("} catch (err) {"));
    expect(catchBlock.indexOf("findExistingJobByIdempotencyKey")).toBeLessThan(catchBlock.indexOf("instanceof ActiveBriefAnalysisIndexViolation"));
    expect(catchBlock.indexOf("instanceof ActiveBriefAnalysisIndexViolation")).toBeLessThan(catchBlock.indexOf("mapIntakeDbError(err)"));
  });

  it("no code path other than the known ones writes an ACTIVE status into a GenerationJob (creation, claim, managed requeue / recovery, slide_plan creation); nothing resurrects a terminal job", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".ts") && /data:\s*\{[^}]*\bstatus:\s*"(QUEUED|RUNNING|PAUSED_FOR_CREDITS|CANCEL_REQUESTED)"/.test(readFileSync(p, "utf8"))) hits.push(p.slice(SRC.length + 1).replace(/\\/g, "/"));
      }
    };
    walk(SRC);
    expect(hits.sort()).toEqual([
      "modules/generation/briefAnalysisPublication.ts",
      "modules/generation/briefAnalysisRecovery.ts",
      "modules/generation/generation.service.ts",
      "modules/generation/generation.worker.ts",
      "modules/generation/slidePlanGeneration.ts",
    ]);
    // requeue and recovery act on a job that is RUNNING and owned (never on a terminal one)
    expect(read("modules/generation/briefAnalysisPublication.ts")).toMatch(/ownershipLostReason\(job, token\)/);
    expect(read("modules/generation/briefAnalysisRecovery.ts")).toMatch(/applyTerminalFailureInTx/);
  });
});

describe("A.4B.4 D2 migration and duplicate preflight (static)", () => {
  const ROOT = join(__dirname, "..");
  const MIG = "20261213200000_ux3c5a4b4_active_brief_analysis_job_unique";
  const dirs = readdirSync(join(ROOT, "prisma", "migrations")).filter((d) => /^\d{14}_/.test(d)).sort();
  const sql = readFileSync(join(ROOT, "prisma", "migrations", MIG, "migration.sql"), "utf8");
  const code = sql.replace(/^\s*--.*$/gm, "");
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const pre = readFileSync(join(ROOT, "prisma", "preflight", "active_brief_analysis_duplicates.sql"), "utf8");
  const preCode = pre.replace(/^\s*--.*$/gm, "");
  const schema = readFileSync(join(ROOT, "prisma", "schema.prisma"), "utf8");

  it("is the ONE B4 migration: exactly migration number 23 in chronological order, named by the convention, with the 22 historical migrations before it intact (later approved migrations do not affect this contract)", () => {
    const at = dirs.indexOf(MIG);
    expect(at).toBe(22); // zero-based: the 23rd migration. Exactly one directory has this name.
    expect(dirs.filter((d) => d === MIG)).toHaveLength(1);
    expect(MIG).toMatch(/^\d{14}_[a-z0-9_]+$/);
    // The 22 migrations before it are exactly the historical ones: all strictly earlier in the chronological order, all following the naming convention, and the last of them is the P2.1 checkpoint migration.
    const before = dirs.slice(0, at);
    expect(before).toHaveLength(22);
    for (const d of before) {
      expect(d).toMatch(/^\d{14}_[a-z0-9_]+$/);
      expect(d < MIG).toBe(true);
    }
    expect(before[before.length - 1]).toBe("20261209230000_ux3c5a4a_p2_1_brief_analysis_result_checkpoint");
    // Anything AFTER it (e.g. the approved B5.4 operator-hold migration) must sort later and follow the convention; it must not displace this migration from position 23.
    for (const d of dirs.slice(at + 1)) {
      expect(d).toMatch(/^\d{14}_[a-z0-9_]+$/);
      expect(d > MIG).toBe(true);
    }
  });

  it("is exactly the approved single partial unique index statement", () => {
    const statements = code.split(";").map(norm).filter(Boolean);
    expect(statements).toEqual([
      `CREATE UNIQUE INDEX "GenerationJob_active_brief_analysis_per_course_key" ON "GenerationJob" ("courseId") WHERE "stage" = 'brief_analysis' AND "status" IN ('QUEUED', 'RUNNING', 'CANCEL_REQUESTED', 'PAUSED_FOR_CREDITS')`,
    ]);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|ALTER|INSERT|CASCADE|TRIGGER|FUNCTION|CONCURRENTLY)\b/i);
  });

  it("agrees with the code: index name, status list and the Prisma enum", () => {
    expect(code).toContain(`"${active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX}"`);
    const listed = /"status" IN \(([^)]*)\)/.exec(code)![1]!.split(",").map((x) => x.trim().replace(/'/g, "")).sort();
    expect(listed).toEqual([...active.BRIEF_ANALYSIS_ACTIVE_STATUSES].sort());
    const enumBody = /enum GenerationJobStatus \{([^}]*)\}/.exec(schema)![1]!;
    const values = [...enumBody.matchAll(/^\s*([A-Z_]+)\s*$/gm)].map((x) => x[1]!);
    for (const s of listed) expect(values).toContain(s);
    for (const terminal of ["SUCCEEDED", "FAILED", "FAILED_VALIDATION", "CANCELLED"]) expect(listed).not.toContain(terminal);
    expect(schema).toContain(active.ACTIVE_BRIEF_ANALYSIS_JOB_INDEX);
    expect(schema).toContain(MIG);
  });

  it("the duplicate preflight is ONE read-only SELECT (inside BEGIN READ ONLY ... ROLLBACK) returning course id, active count, and the conflicting job ids and statuses", () => {
    const statements = preCode.split(";").map(norm).filter(Boolean);
    expect(statements[0]).toBe("BEGIN READ ONLY");
    expect(statements[statements.length - 1]).toBe("ROLLBACK");
    expect(statements).toHaveLength(3);
    const select = statements[1]!;
    expect(select).toMatch(/^SELECT "courseId", COUNT\(\*\)::int AS "activeBriefAnalysisJobs", ARRAY_AGG\("id" ORDER BY "createdAt", "id"\) AS "jobIds", ARRAY_AGG\("status"::text ORDER BY "createdAt", "id"\) AS "statuses" FROM "GenerationJob"/);
    expect(select).toMatch(/GROUP BY "courseId" HAVING COUNT\(\*\) > 1/);
    expect(select).toContain(`"stage" = 'brief_analysis'`);
    expect(select).toContain(`"status" IN ('QUEUED', 'RUNNING', 'CANCEL_REQUESTED', 'PAUSED_FOR_CREDITS')`);
    expect(preCode).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|ALTER|INSERT|CREATE|GRANT|SET)\b/i);
  });
});
