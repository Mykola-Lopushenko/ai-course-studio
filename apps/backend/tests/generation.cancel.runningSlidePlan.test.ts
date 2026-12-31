import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { verifyFinancialState, type AttemptRow, type CounterRow, type VerificationInput } from "../scripts/lib/slidePlanFinancialVerification";

/**
 * R3-4D.5.C - atomic RUNNING slide-plan cancellation (fenced RUNNING -> CANCELLED + full RELEASE in ONE READ COMMITTED transaction).
 *
 * EVIDENCE LEVEL: UNIT tests over tests/helpers/fake-prisma.ts. Its `$transaction` rolls back by restoring a snapshot of the whole fake
 * DB when the callback throws, so the rollback tests prove that the service puts every write inside one callback and that any error
 * surfaces as a throw - they do NOT prove PostgreSQL row locking, isolation or real rollback. Real-PostgreSQL evidence lives in
 * slidePlanProduction.postgres.integration.test.ts (PG-C1..PG-C10; written, run only on an isolated local validation).
 */
/**
 * PROVIDER SAFETY. Refuse to run unless the effective configuration cannot select a real provider (config/env.ts loads the real .env
 * when VITEST is unset). Never prints a configuration value.
 */
if (!process.env.VITEST || process.env.AI_PROVIDER === "anthropic" || (process.env.ANTHROPIC_API_KEY ?? "") !== "") {
  throw new Error("Refusing to run: this file must run under Vitest with the mock provider and no ANTHROPIC_API_KEY (see the safe Windows procedure).");
}

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});
// Any provider resolution during cancellation is a defect: make it observable and fatal.
const getAiProviderSpy = vi.fn(() => {
  throw new Error("provider must not be resolved during cancellation");
});
vi.mock("../src/providers/ai/registry", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAiProvider: getAiProviderSpy };
});

const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { cancelGenerationJob } = await import("../src/modules/generation/generation.service");

const SLIDE_PLAN = "slide_plan";

type Seed = {
  stage?: string;
  noOwnership?: boolean;
  status?: string;
  estimated?: number;
  reserved?: number | null; // RESERVE amount; null = no RESERVE entry
  extraEntries?: Array<{ type: "RESERVE" | "CHARGE" | "RELEASE"; amount: number; workspaceId?: string; quoteId?: string | null }>;
  reservedBalance?: number;
  availableBalance?: number;
  quoteId?: string;
  reserveQuoteId?: string;
  noQuote?: boolean;
  courseWorkspaceId?: string;
  quoteWorkspaceId?: string;
  quoteCourseId?: string;
};

let seq = 0;
function seedJob(workspaceId: string, o: Seed = {}) {
  seq += 1;
  const estimated = o.estimated ?? 40;
  const quoteId = o.quoteId ?? `quote-${seq}`;
  const jobId = `job-${seq}`;
  const now = new Date();
  const stage = o.stage ?? SLIDE_PLAN;
  if (!o.noQuote) {
    db.generationQuotes.push({
      id: quoteId,
      workspaceId: o.quoteWorkspaceId ?? workspaceId,
      courseId: o.quoteCourseId ?? `course-${seq}`,
      stage,
      estimatedCredits: estimated,
      costDriversJson: {},
      expiresAt: new Date(now.getTime() + 3_600_000),
      createdAt: now,
    });
  }
  db.courses.push({
    id: `course-${seq}`,
    workspaceId: o.courseWorkspaceId ?? workspaceId,
    title: "running slide plan cancel",
    status: "DRAFT",
    language: "en",
    format: null,
    currentStage: null,
    description: null,
    targetAudience: null,
    estimatedLengthHours: null,
    destinationPlatform: null,
    intakeDraft: null,
    intakeCompletedAt: null,
    approvedStrategyVersionId: null,
    approvedOutlineVersionId: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  db.generationJobs.push({
    id: jobId,
    courseId: `course-${seq}`,
    userId: "user-1",
    stage,
    targetType: null,
    targetId: null,
    inputSnapshot: null,
    promptVersionId: null,
    provider: null,
    model: null,
    status: o.status ?? "QUEUED",
    attempt: 0,
    quoteId,
    idempotencyKey: `idem-${seq}`,
    errorCode: null,
    errorMessage: null,
    externalRef: null,
    claimedAt: o.noOwnership || (o.status ?? "QUEUED") !== "RUNNING" ? null : new Date(Date.now() - 5_000),
    lockedBy: o.noOwnership || (o.status ?? "QUEUED") !== "RUNNING" ? null : "worker-a",
    actualCreditsUsed: null,
    startedAt: null,
    completedAt: null,
    createdAt: now,
  } as never);
  const reserved = o.reserved === undefined ? estimated : o.reserved;
  if (reserved !== null) {
    db.creditLedgerEntries.push({
      id: `le-r-${seq}`,
      workspaceId,
      type: "RESERVE",
      amount: reserved,
      currencyEquivalent: null,
      jobId,
      quoteId: o.reserveQuoteId ?? quoteId,
      expiresAt: null,
      metadataJson: null,
      createdAt: now,
    });
  }
  (o.extraEntries ?? []).forEach((e, i) =>
    db.creditLedgerEntries.push({
      id: `le-x-${seq}-${i}`,
      workspaceId: e.workspaceId ?? workspaceId,
      type: e.type,
      amount: e.amount,
      currencyEquivalent: null,
      jobId,
      quoteId: e.quoteId === undefined ? quoteId : e.quoteId,
      expiresAt: null,
      metadataJson: null,
      createdAt: now,
    }),
  );
  if (!db.workspaceCreditBalances.some((b) => b.workspaceId === workspaceId)) {
    db.workspaceCreditBalances.push({
      workspaceId,
      availableCredits: o.availableBalance ?? 1000,
      reservedCredits: o.reservedBalance ?? estimated,
      updatedAt: now,
    });
  }
  return { jobId, quoteId };
}

const job = (id: string) => db.generationJobs.find((j) => j.id === id)!;
const bal = (ws: string) => db.workspaceCreditBalances.find((b) => b.workspaceId === ws)!;
const entries = (id: string, type?: string) => db.creditLedgerEntries.filter((e) => e.jobId === id && (!type || e.type === type));
const snapshot = () => structuredClone({ jobs: db.generationJobs, ledger: db.creditLedgerEntries, bal: db.workspaceCreditBalances });
const fail = async (p: Promise<unknown>): Promise<{ status?: number; message: string; errorCode?: unknown; name: string }> => {
  try {
    await p;
  } catch (e) {
    const err = e as { status?: number; message: string; errorCode?: unknown; name: string };
    return err;
  }
  throw new Error("expected rejection");
};


const { createGenerationJobInputSchema } = await import("@ai-course-builder/shared");
const FINISHED = "Job has already finished and cannot be cancelled";
const RUNNING_MSG = "Job is already running and cannot be cancelled in Task 3A";
const seedRunning = (ws: string, o: Seed = {}) => seedJob(ws, { status: "RUNNING", ...o });

/**
 * Provider attempt rows are REAL fake-db rows (`db.providerExecutionAttempts`: { jobId, state, inFlightUntil }, the only columns fake-prisma models). The
 * fake's own `$queryRaw` supports exactly ONE statement (the stale-recovery guard), so the cancellation's attempt read is served by a spy that reads the same
 * rows by the jobId bound parameter. Every raw statement is recorded so the tests can assert it is a plain SELECT (no FOR UPDATE, no write).
 */
const rawLog: Array<{ text: string; values: unknown[] }> = [];
function attemptReadSpy() {
  rawLog.length = 0;
  return vi.spyOn(prisma, "$queryRaw").mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
    rawLog.push({ text: strings.join("?"), values });
    return db.providerExecutionAttempts.filter((a) => a.jobId === values[0]).map((a) => ({ state: a.state }));
  }) as never);
}
const addAttempt = (jobId: string, state: string, lease: "unexpired" | "expired" = "unexpired") =>
  db.providerExecutionAttempts.push({ jobId, state, inFlightUntil: new Date(Date.now() + (lease === "expired" ? -120_000 : 120_000)) });
/** Runs `mutate` exactly once, inside the Nth `$transaction` call and BEFORE its callback runs (i.e. after the preceding durable read, before the fence). */
function raceBeforeTransaction(n: number, mutate: () => void) {
  const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
  let calls = 0;
  return vi.spyOn(prisma, "$transaction").mockImplementation(((...a: unknown[]) => { calls += 1; if (calls === n) mutate(); return real(...a); }) as never);
}

/**
 * R3-4D.5.D.2.2. The fake's `generationJob.findUnique` returns the LIVE stored row (tests/helpers/fake-prisma.ts), whereas real Prisma returns a detached
 * query result. A race fixture that mutates the stored row after the authorized read would therefore also change the ownership values the service had
 * "already observed". This helper calls the ACTUAL fake implementation with the unchanged arguments, returns null unchanged and otherwise returns a
 * `structuredClone` (Dates by value, explicit nulls preserved). It never touches the stored row and the returned spy keeps the call accounting.
 * It is installed ONLY by the race fixtures that need it.
 */
function detachedFinds() {
  const real = prisma.generationJob.findUnique.bind(prisma.generationJob);
  return vi.spyOn(prisma.generationJob, "findUnique").mockImplementation(async (args) => {
    const row = await real(args);
    return row === null ? null : structuredClone(row);
  });
}

/**
 * R3-4D.5.C.3 (Q10). tests/helpers/fake-prisma.ts cannot express an exact-null ownership fence (its `updateMany` treats `claimedAt: null` as "never matches" and
 * a defined `lockedBy` by strict equality; the helper is protected). This local wrapper therefore implements Prisma's equality semantics for the cancellation
 * fence ONLY: every key of the `where` object (including explicit nulls and empty strings) must equal the row's value (Dates by value, null equal to null,
 * an undefined key is treated as "no condition", exactly as Prisma omits it). It records each `where` so the tests can assert the predicate that was built, and it
 * applies `data` to the matched rows. The real-database semantics of a null fence are covered by the PostgreSQL suite (PG-RC21).
 */
function exactFence() {
  const wheres: Array<Record<string, unknown>> = [];
  const counts: number[] = [];
  vi.spyOn(prisma.generationJob, "updateMany").mockImplementation((async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    wheres.push(a.where);
    const eq = (x: unknown, y: unknown) => (x instanceof Date && y instanceof Date ? x.getTime() === y.getTime() : x === y);
    const rows = db.generationJobs.filter((j) => Object.entries(a.where).every(([k, v]) => v === undefined || eq((j as Record<string, unknown>)[k] ?? null, v)));
    for (const r of rows) Object.assign(r, a.data);
    counts.push(rows.length);
    return { count: rows.length };
  }) as never);
  return { wheres, counts };
}

describe("R3-4D.5.C atomic RUNNING slide-plan cancellation (unit, fake-prisma; NOT proof of PostgreSQL locking - see the PG suite)", () => {
  beforeEach(() => {
    resetFakeDb();
    getAiProviderSpy.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("R1 (AC1): a RUNNING slide-plan job with no provider attempt cancels atomically: CANCELLED, completedAt, ownership fields retained, null actualCreditsUsed, one full RELEASE, balance restored, no CHARGE", async () => {
    const { jobId } = seedRunning("ws-r1");
    attemptReadSpy();
    const claimedAt = job(jobId).claimedAt!.getTime();
    const out = await cancelGenerationJob("ws-r1", jobId);
    expect(out.status).toBe("cancelled");
    expect(job(jobId)).toMatchObject({ status: "CANCELLED", lockedBy: "worker-a", actualCreditsUsed: null, errorCode: null, errorMessage: null, externalRef: null });
    expect(job(jobId).claimedAt!.getTime()).toBe(claimedAt);
    expect(job(jobId).completedAt).not.toBeNull();
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(entries(jobId, "RELEASE")[0]).toMatchObject({ amount: 40, jobId });
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(bal("ws-r1")).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
    expect(getAiProviderSpy).not.toHaveBeenCalled();
  });

  it("R2 (AC3): the cancel UPDATE is fenced on exactly id + RUNNING + slide_plan + the READ lockedBy + the READ claimedAt, is the FIRST job write, and the RELEASE is written only after it", async () => {
    const { jobId } = seedRunning("ws-r2");
    attemptReadSpy();
    const order: string[] = [];
    const real = prisma.generationJob.updateMany.bind(prisma.generationJob) as (a: any) => Promise<{ count: number }>;
    const wheres: any[] = [];
    vi.spyOn(prisma.generationJob, "updateMany").mockImplementation((async (a: any) => { order.push("job.updateMany"); wheres.push(a); return real(a); }) as never);
    const realCreate = prisma.creditLedgerEntry.create.bind(prisma.creditLedgerEntry) as (a: any) => Promise<unknown>;
    vi.spyOn(prisma.creditLedgerEntry, "create").mockImplementation((async (a: any) => { order.push(`ledger.create:${a.data.type}`); return realCreate(a); }) as never);
    const realBal = prisma.workspaceCreditBalance.updateMany.bind(prisma.workspaceCreditBalance) as (a: any) => Promise<unknown>;
    vi.spyOn(prisma.workspaceCreditBalance, "updateMany").mockImplementation((async (a: any) => { order.push("balance.updateMany"); return realBal(a); }) as never);
    const read = job(jobId);
    await cancelGenerationJob("ws-r2", jobId);
    expect(wheres).toHaveLength(1);
    expect(wheres[0].where).toEqual({ id: jobId, status: "RUNNING", stage: SLIDE_PLAN, lockedBy: "worker-a", claimedAt: read.claimedAt });
    expect(Object.keys(wheres[0].data).sort()).toEqual(["completedAt", "status"]);
    expect(wheres[0].data.status).toBe("CANCELLED");
    expect(order).toEqual(["job.updateMany", "ledger.create:RELEASE", "balance.updateMany"]);
    expect(rawLog).toHaveLength(1); // the attempt read happened after the fence (the fence is the only job write and precedes the RELEASE)
  });

  it("R3 (AC7): the RUNNING cancel transaction uses READ COMMITTED, passed to `$transaction` as its explicit second argument", async () => {
    const { jobId } = seedRunning("ws-r3");
    attemptReadSpy();
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const opts: unknown[] = [];
    vi.spyOn(prisma, "$transaction").mockImplementation(((...a: unknown[]) => { opts.push(a[1]); return real(...a); }) as never);
    await cancelGenerationJob("ws-r3", jobId);
    expect(opts).toEqual([{ isolationLevel: "ReadCommitted" }]);
  });

  it.each(["script", "strategy", "outline"])("R4 (AC4): a RUNNING %s job keeps the historical 409 and nothing changes; no transaction is opened", async (stage) => {
    const { jobId } = seedRunning(`ws-r4-${stage}`, { stage });
    const before = snapshot();
    const tx = vi.spyOn(prisma, "$transaction");
    const e = await fail(cancelGenerationJob(`ws-r4-${stage}`, jobId));
    expect([e.status, e.message]).toEqual([409, RUNNING_MSG]);
    expect(snapshot()).toEqual(before);
    expect(tx).not.toHaveBeenCalled();
  });

  // Q10 (approved Option B): ownership presence is NOT a precondition of customer cancellation. The fence carries the EXACT observed values.
  it.each([
    ["lockedBy null, valid claimedAt", { lockedBy: null }],
    ["valid lockedBy, claimedAt null", { claimedAt: null }],
    ["both ownership fields null", { lockedBy: null, claimedAt: null }],
    ["empty-string lockedBy, valid claimedAt", { lockedBy: "" }],
  ])("R4b (Q10 exact nullable fence): a RUNNING slide-plan row with %s IS cancelled: exact ownership values in the UPDATE predicate, retained, one full RELEASE, no CHARGE, no provider mutation",
    async (_n, patch) => {
    const ws = "ws-r4b-" + _n.replace(/[^a-z]/gi, "-");
    const { jobId } = seedRunning(ws);
    Object.assign(job(jobId), patch);
    attemptReadSpy();
    const fence = exactFence();
    const observed = { lockedBy: job(jobId).lockedBy, claimedAt: job(jobId).claimedAt };
    const attempts = structuredClone(db.providerExecutionAttempts);
    const out = await cancelGenerationJob(ws, jobId);
    expect(out.status).toBe("cancelled");
    expect(fence.wheres).toHaveLength(1);
    expect(fence.wheres[0]).toEqual({ id: jobId, status: "RUNNING", stage: SLIDE_PLAN, lockedBy: observed.lockedBy, claimedAt: observed.claimedAt });
    expect(Object.keys(fence.wheres[0]!).sort()).toEqual(["claimedAt", "id", "lockedBy", "stage", "status"]); // nothing omitted, nothing weakened
    expect(fence.counts).toEqual([1]);
    expect(job(jobId)).toMatchObject({ status: "CANCELLED", lockedBy: observed.lockedBy, actualCreditsUsed: null, errorCode: null });
    expect(job(jobId).claimedAt).toEqual(observed.claimedAt);
    expect(job(jobId).completedAt).not.toBeNull();
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(entries(jobId, "RELEASE")[0]).toMatchObject({ amount: 40, jobId });
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(bal(ws)).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
    expect(db.providerExecutionAttempts).toEqual(attempts);
    expect(rawLog).toHaveLength(1); // the single plain attempt SELECT
  });

  it("R4c (Q10 fence mismatch): an ownership change between the read and the fence is NOT ignored - a job read as ownerless that a worker then claims makes the fence match ZERO rows: 409 'finished', nothing written", async () => {
    const ws = "ws-r4c";
    const { jobId } = seedRunning(ws, { noOwnership: true });
    attemptReadSpy();
    const fence = exactFence();
    const finds = detachedFinds(); // R3-4D.5.D.2.2: the observed (null) ownership must be independent of the later durable change
    const claimedAt = new Date(Date.now() - 1_000);
    const tx = raceBeforeTransaction(1, () => Object.assign(job(jobId), { lockedBy: "worker-late", claimedAt }));
    const rowBefore = structuredClone(job(jobId));
    expect(rowBefore).toMatchObject({ status: "RUNNING", lockedBy: null, claimedAt: null, completedAt: null, actualCreditsUsed: null });
    const ledgerBefore = structuredClone(db.creditLedgerEntries);
    const balancesBefore = structuredClone(db.workspaceCreditBalances);
    const attemptsBefore = structuredClone(db.providerExecutionAttempts);
    const e = await fail(cancelGenerationJob(ws, jobId));
    expect([e.status, e.message]).toEqual([409, FINISHED]);
    // the authorized read returned a DETACHED result that kept the originally observed null ownership, while the durable row changed afterwards
    expect(finds).toHaveBeenCalledTimes(1);
    const observed = await finds.mock.results[0]!.value;
    expect(observed).toMatchObject({ status: "RUNNING", lockedBy: null, claimedAt: null });
    expect(observed).not.toBe(job(jobId));
    // the predicate has EXACTLY the five approved fields; the two ownership fields are EXPLICIT nulls (not omitted, not undefined), so dropping either is detected
    expect(Object.keys(fence.wheres[0]!).sort()).toEqual(["claimedAt", "id", "lockedBy", "stage", "status"]);
    expect(fence.wheres[0]).toEqual({ id: jobId, status: "RUNNING", stage: SLIDE_PLAN, lockedBy: null, claimedAt: null });
    expect(fence.counts).toEqual([0]); // the local matcher evaluated that predicate against the changed durable row
    expect(tx).toHaveBeenCalledTimes(1); // one transaction: no retry
    expect(rawLog).toHaveLength(0); // no attempt-state read after the fence miss
    expect(job(jobId)).toEqual({ ...rowBefore, lockedBy: "worker-late", claimedAt }); // RUNNING kept, the NEW ownership kept, completedAt/actualCreditsUsed unchanged
    expect(db.creditLedgerEntries).toEqual(ledgerBefore); // no RELEASE, no CHARGE
    expect(db.workspaceCreditBalances).toEqual(balancesBefore);
    expect(db.providerExecutionAttempts).toEqual(attemptsBefore);
    expect(entries(jobId, "RELEASE")).toHaveLength(0);
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
  });

  /**
   * R3-4D.5.D.2.7B: the DETACHED pre-cancellation state that `snapshot()` does not cover (provider attempt rows, publication-adjacent tables) plus the
   * exact ownership/terminal fields of one job, and the explicit rollback/financial assertions shared by the two ownerless refusal tests below.
   * `snapshot()` itself (structuredClone of generationJobs, creditLedgerEntries and workspaceCreditBalances) already detaches and covers job status,
   * ownership, completedAt, actualCreditsUsed, errorCode, every ledger row and both balances. This fake DB models no provider counters, no gate state and
   * no slide-plan publication table, so the closest modelled publication-state tables (slide deck versions, artifacts) are asserted unchanged instead.
   */
  function captureRefusalBaseline(jobId: string, ws: string) {
    const row = structuredClone(job(jobId));
    expect(row).toMatchObject({ status: "RUNNING", lockedBy: null, claimedAt: null, completedAt: null, actualCreditsUsed: null, errorCode: null });
    return {
      row,
      ledger: structuredClone(db.creditLedgerEntries),
      reserve: structuredClone(entries(jobId, "RESERVE")),
      balances: structuredClone(db.workspaceCreditBalances),
      balance: { availableCredits: bal(ws).availableCredits, reservedCredits: bal(ws).reservedCredits },
      attempts: structuredClone(db.providerExecutionAttempts),
      publication: structuredClone({ decks: db.slideDeckVersions, artifacts: db.artifacts }),
    };
  }
  function expectFullRollback(b: ReturnType<typeof captureRefusalBaseline>, jobId: string, ws: string, fence: ReturnType<typeof exactFence>, tx: { mock: { calls: unknown[] } }) {
    expect(entries(jobId, "RELEASE")).toHaveLength(0); // no new RELEASE
    expect(entries(jobId, "CHARGE")).toHaveLength(0); // no new CHARGE
    expect(entries(jobId, "RESERVE")).toEqual(b.reserve); // the existing RESERVE is unchanged
    expect(db.creditLedgerEntries).toEqual(b.ledger); // the whole ledger is unchanged
    expect({ availableCredits: bal(ws).availableCredits, reservedCredits: bal(ws).reservedCredits }).toEqual(b.balance); // available and reserved balances unchanged
    expect(db.workspaceCreditBalances).toEqual(b.balances);
    expect(job(jobId)).toEqual(b.row); // the ORIGINAL job state, including the exact (null) ownership fields, completedAt and actualCreditsUsed
    expect(db.providerExecutionAttempts).toEqual(b.attempts); // provider attempt rows unchanged
    expect(structuredClone({ decks: db.slideDeckVersions, artifacts: db.artifacts })).toEqual(b.publication); // nothing published
    expect(fence.wheres).toHaveLength(1); // the fenced update was attempted exactly once: no cancellation retry
    expect(fence.wheres[0]).toEqual({ id: jobId, status: "RUNNING", stage: SLIDE_PLAN, lockedBy: null, claimedAt: null }); // the exact nullable ownership fence
    expect(tx).toHaveBeenCalledTimes(1); // exactly one transaction
  }
  it("R4d (Q10): an ownerless RUNNING row whose credit reservation cannot be verified (no quote) is still refused AFTER the exact-null fence and rolled back in full: 409 'could not be verified', one transaction, no retry", async () => {
    const ws = "ws-r4d";
    const { jobId } = seedRunning(ws, { noOwnership: true, noQuote: true });
    attemptReadSpy();
    const fence = exactFence();
    const tx = vi.spyOn(prisma, "$transaction");
    const before = snapshot();
    const baseline = captureRefusalBaseline(jobId, ws);
    expect(db.generationQuotes.some((q) => q.id === job(jobId).quoteId)).toBe(false); // the refusal scenario: the job's quote is MISSING
    const e = await fail(cancelGenerationJob(ws, jobId));
    expect(e.status).toBe(409);
    expect(e.message).toMatch(/could not be verified/);
    expect(fence.counts).toEqual([1]); // the exact-null fence matched: the refusal comes from reservation validation, not from missing ownership
    expect(snapshot()).toEqual(before); // the terminal write was rolled back together with everything else
    expect(job(jobId)).toMatchObject({ status: "RUNNING", lockedBy: null, claimedAt: null, completedAt: null });
    expect(entries(jobId, "RELEASE")).toHaveLength(0);
    expect(tx).toHaveBeenCalledTimes(1);
    expectFullRollback(baseline, jobId, ws, fence, tx);
  });

  it("R4e (Q10): an ownerless RUNNING row with a COMPLETED_KNOWN_COST attempt is still refused by the attempt-state policy and rolled back in full: 409, one transaction, attempt row untouched", async () => {
    const ws = "ws-r4e";
    const { jobId } = seedRunning(ws, { noOwnership: true });
    addAttempt(jobId, "COMPLETED_KNOWN_COST");
    attemptReadSpy();
    const fence = exactFence();
    const tx = vi.spyOn(prisma, "$transaction");
    const before = snapshot();
    const attemptsBefore = structuredClone(db.providerExecutionAttempts);
    const baseline = captureRefusalBaseline(jobId, ws);
    expect(baseline.attempts).toEqual([expect.objectContaining({ jobId, state: "COMPLETED_KNOWN_COST" })]); // the refusal scenario: a COMPLETED_KNOWN_COST attempt exists
    const e = await fail(cancelGenerationJob(ws, jobId));
    expect(e.status).toBe(409);
    expect(e.message).toMatch(/could not be verified/);
    expect(fence.counts).toEqual([1]);
    expect(rawLog).toHaveLength(1); // the attempt SELECT ran after the fence
    expect(snapshot()).toEqual(before);
    expect(db.providerExecutionAttempts).toEqual(attemptsBefore);
    expect(job(jobId)).toMatchObject({ status: "RUNNING", lockedBy: null, claimedAt: null, completedAt: null });
    expect(tx).toHaveBeenCalledTimes(1);
    expectFullRollback(baseline, jobId, ws, fence, tx);
  });

  it.each(["SUCCEEDED", "FAILED", "FAILED_VALIDATION", "CANCELLED"])("R5 (AC5): terminal %s stays the existing 409 'finished'; no transaction, no raw read, nothing changes", async (status) => {
    const { jobId } = seedJob("ws-r5-" + status, { status });
    attemptReadSpy();
    const tx = vi.spyOn(prisma, "$transaction");
    const before = snapshot();
    const e = await fail(cancelGenerationJob("ws-r5-" + status, jobId));
    expect([e.status, e.message]).toEqual([409, FINISHED]);
    expect(rawLog).toHaveLength(0);
    expect(tx).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it.each([
    ["publication wins (SUCCEEDED)", { status: "SUCCEEDED", completedAt: new Date() }],
    ["failure wins (FAILED, its RELEASE already written)", { status: "FAILED", completedAt: new Date() }],
    ["stale recovery wins (FAILED WORKER_ABANDONED)", { status: "FAILED", errorCode: "WORKER_ABANDONED", completedAt: new Date() }],
    ["a newer claim wins (different claim epoch)", { lockedBy: "worker-b", claimedAt: new Date(Date.now() - 1_000) }],
  ])("R5b (AC5/AC32): %s between the read and the fence: the fence matches zero rows, 409 'finished', one transaction, no writes by cancel, no raw read, no retry", async (_n, patch) => {
    const ws = "ws-r5b-" + _n.slice(0, 8).replace(/\s/g, "-");
    const { jobId } = seedRunning(ws);
    if (String(_n).includes("RELEASE already")) db.creditLedgerEntries.push({ id: "le-pre", workspaceId: ws, type: "RELEASE", amount: 40, currencyEquivalent: null, jobId, quoteId: null, expiresAt: null, metadataJson: null, createdAt: new Date() });
    attemptReadSpy();
    detachedFinds(); // R3-4D.5.D.2.2: the fence must carry the ORIGINAL ownership epoch, not the epoch written by the race
    const tx = raceBeforeTransaction(1, () => Object.assign(job(jobId), patch));
    const before = snapshot();
    const e = await fail(cancelGenerationJob(ws, jobId));
    expect([e.status, e.message]).toEqual([409, FINISHED]);
    expect(job(jobId)).toMatchObject(patch); // the race's durable state (terminal status or the newer claim epoch) is untouched by the cancellation
    expect(snapshot().bal).toEqual(before.bal); // no balance write
    expect(tx).toHaveBeenCalledTimes(1);
    expect(rawLog).toHaveLength(0);
    expect(entries(jobId, "RELEASE").length).toBe(String(_n).includes("RELEASE already") ? 1 : 0);
    expect(snapshot().ledger).toEqual(before.ledger);
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
  });

  it.each([
    ["SEND_AUTHORIZED", "unexpired"],
    ["SEND_AUTHORIZED", "expired"],
    ["FAILED_KNOWN_COST", "unexpired"],
    ["UNKNOWN_COST", "unexpired"],
    ["PROVEN_NOT_SENT", "unexpired"],
  ] as const)("R6 (AC6): a job whose single attempt is %s (%s lease) cancels and releases; the attempt row is byte-for-byte untouched", async (state, lease) => {
    const ws = `ws-r6-${state}-${lease}`;
    const { jobId } = seedRunning(ws);
    addAttempt(jobId, state, lease);
    attemptReadSpy();
    const attemptsBefore = structuredClone(db.providerExecutionAttempts);
    const out = await cancelGenerationJob(ws, jobId);
    expect(out.status).toBe("cancelled");
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(db.providerExecutionAttempts).toEqual(attemptsBefore);
  });

  it("R6b (AC6): no attempt at all is the proceed case (covered by R1); the attempt read is a plain parameterized SELECT with the job id and no row-locking clause or write", async () => {
    const { jobId } = seedRunning("ws-r6b");
    addAttempt(jobId, "SEND_AUTHORIZED");
    attemptReadSpy();
    await cancelGenerationJob("ws-r6b", jobId);
    expect(rawLog).toHaveLength(1);
    expect(rawLog[0]!.values).toEqual([jobId]);
    expect(rawLog[0]!.text).toMatch(/^\s*SELECT\b/i);
    expect(rawLog[0]!.text).toContain('"ProviderExecutionAttempt"');
    expect(rawLog[0]!.text).not.toMatch(/\b(FOR\s+(UPDATE|SHARE|NO\s+KEY)|INSERT|UPDATE|DELETE|LOCK)\b/i);
  });

  it.each([
    ["COMPLETED_KNOWN_COST (inconsistent: a completed attempt on a RUNNING job)", ["COMPLETED_KNOWN_COST"]],
    ["an unrecognized state value (defensive: the database enum has exactly five states)", ["SOMETHING_NEW"]],
    ["two rows (defensive: ProviderExecutionAttempt.jobId is UNIQUE)", ["SEND_AUTHORIZED", "UNKNOWN_COST"]],
  ])("R7 (AC6/AC8): %s refuses the cancel: 409 'could not be verified', the WHOLE transaction rolls back (job still RUNNING, no RELEASE, balance unchanged), exactly one transaction, no retry", async (_n, states) => {
    const ws = "ws-r7-" + states.join("+");
    const { jobId } = seedRunning(ws);
    for (const st of states) addAttempt(jobId, st);
    attemptReadSpy();
    const tx = vi.spyOn(prisma, "$transaction");
    const before = snapshot();
    const e = await fail(cancelGenerationJob(ws, jobId));
    expect(e.status).toBe(409);
    expect(e.message).toMatch(/could not be verified/i);
    expect(snapshot()).toEqual(before);
    expect(job(jobId).status).toBe("RUNNING");
    expect(tx).toHaveBeenCalledTimes(1);
    expect(rawLog).toHaveLength(1);
  });

  it("R8 (AC8): an invalid reservation (no quote) AFTER the fenced update refuses and rolls the CANCELLED write back; one transaction, no retry", async () => {
    const { jobId } = seedRunning("ws-r8", { noQuote: true });
    attemptReadSpy();
    const tx = vi.spyOn(prisma, "$transaction");
    const before = snapshot();
    const e = await fail(cancelGenerationJob("ws-r8", jobId));
    expect(e.status).toBe(409);
    expect(snapshot()).toEqual(before);
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it("R8b (AC8): the guarded balance update FAILING after the RELEASE insert rolls back job status, completedAt, the RELEASE and the balance; 409; no retry", async () => {
    const { jobId } = seedRunning("ws-r8b", { reservedBalance: 0 }); // reservedCredits < amount: the guard matches no row AFTER the RELEASE was inserted
    attemptReadSpy();
    const tx = vi.spyOn(prisma, "$transaction");
    const before = snapshot();
    const e = await fail(cancelGenerationJob("ws-r8b", jobId));
    expect(e.status).toBe(409);
    expect(snapshot()).toEqual(before); // the in-transaction RELEASE and the CANCELLED write were rolled back
    expect(job(jobId)).toMatchObject({ status: "RUNNING", completedAt: null });
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it("R8c (AC8/AC9): an unexpected exception after the financial writes (injected, balance update throws) propagates unchanged, rolls everything back, and is NOT retried", async () => {
    const { jobId } = seedRunning("ws-r8c");
    attemptReadSpy();
    const realBal = prisma.workspaceCreditBalance.updateMany.bind(prisma.workspaceCreditBalance) as (a: any) => Promise<unknown>;
    const balSpy = vi.spyOn(prisma.workspaceCreditBalance, "updateMany").mockImplementation((async (a: any) => { await realBal(a); throw new Error("injected failure after financial writes"); }) as never);
    const tx = vi.spyOn(prisma, "$transaction");
    const before = snapshot();
    await expect(cancelGenerationJob("ws-r8c", jobId)).rejects.toThrow("injected failure after financial writes");
    expect(snapshot()).toEqual(before);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(balSpy).toHaveBeenCalledTimes(1);
  });

  it("R8d (AC8/AC9): a database error while reading the attempts propagates, rolls back, and is NOT retried", async () => {
    const { jobId } = seedRunning("ws-r8d");
    const raw = vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("db down") as never);
    const tx = vi.spyOn(prisma, "$transaction");
    const before = snapshot();
    await expect(cancelGenerationJob("ws-r8d", jobId)).rejects.toThrow("db down");
    expect(snapshot()).toEqual(before);
    expect(raw).toHaveBeenCalledTimes(1);
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it("R8e (AC9): an AMBIGUOUS commit (the transaction committed, then the caller sees an error) propagates and is NOT retried: no fresh read, no second transaction, one RELEASE", async () => {
    const { jobId } = seedRunning("ws-r8e");
    attemptReadSpy();
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const tx = vi.spyOn(prisma, "$transaction").mockImplementation((async (...a: unknown[]) => { await real(...a); throw new Error("connection lost after commit"); }) as never);
    const finds = vi.spyOn(prisma.generationJob, "findUnique");
    await expect(cancelGenerationJob("ws-r8e", jobId)).rejects.toThrow("connection lost after commit");
    expect(tx).toHaveBeenCalledTimes(1);
    expect(finds).toHaveBeenCalledTimes(1); // only the initial authorized read
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(job(jobId).status).toBe("CANCELLED");
  });

  it("R9 (AC9): QUEUED fence miss -> ONE fresh authorized read -> ONE RUNNING attempt; if that fence also misses it is 409 'finished' with exactly TWO transactions in total and no third attempt", async () => {
    const { jobId } = seedJob("ws-r9");
    attemptReadSpy();
    const finds = detachedFinds(); // R3-4D.5.D.2.2: the fresh read must capture w1 as a DETACHED result
    // Observation only (the real fake implementations still run): every fenced updateMany `where` and the count it matched.
    const realFence = prisma.generationJob.updateMany.bind(prisma.generationJob);
    const fences: Array<{ where: unknown; count: number }> = [];
    vi.spyOn(prisma.generationJob, "updateMany").mockImplementation(async (args) => {
      const r = await realFence(args);
      fences.push({ where: args.where, count: r.count });
      return r;
    });
    let n = 0;
    const claimedAt = new Date(Date.now() - 1000);
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const tx = vi.spyOn(prisma, "$transaction").mockImplementation(((...a: unknown[]) => {
      n += 1;
      if (n === 1) Object.assign(job(jobId), { status: "RUNNING", lockedBy: "w1", claimedAt }); // a worker claims between the QUEUED read and the QUEUED fence
      if (n === 2) job(jobId).lockedBy = "w2"; // ownership then moves between the FRESH read and the RUNNING fence
      return real(...a);
    }) as never);
    const before = snapshot();
    const e = await fail(cancelGenerationJob("ws-r9", jobId));
    expect([e.status, e.message]).toEqual([409, FINISHED]);
    expect(tx).toHaveBeenCalledTimes(2); // exactly two transactions, no third attempt
    expect(finds).toHaveBeenCalledTimes(2); // the initial read + the ONE fresh read (no final reload on the failure path)
    expect(await finds.mock.results[0]!.value).toMatchObject({ status: "QUEUED" });
    const fresh = await finds.mock.results[1]!.value;
    expect(fresh).toMatchObject({ status: "RUNNING", lockedBy: "w1" }); // detached: still w1 although the durable row now says w2
    expect(fresh).not.toBe(job(jobId));
    expect(fences).toHaveLength(2); // exactly one QUEUED fence and one RUNNING fence
    expect(fences[0]).toMatchObject({ where: { id: jobId, status: "QUEUED" }, count: 0 });
    expect(fences[1]!.where).toEqual({ id: jobId, status: "RUNNING", stage: SLIDE_PLAN, lockedBy: "w1", claimedAt });
    expect(fences[1]!.count).toBe(0); // the predicate was evaluated against the durable w2 row
    expect(rawLog).toHaveLength(0); // the RUNNING fence missed before any attempt read
    expect(job(jobId)).toMatchObject({ status: "RUNNING", lockedBy: "w2", completedAt: null }); // the newer ownership is intact
    expect(entries(jobId, "RELEASE")).toHaveLength(0);
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(snapshot().ledger).toEqual(before.ledger);
    expect(snapshot().bal).toEqual(before.bal);
    expect(db.providerExecutionAttempts).toEqual([]);
  });

  it("R9b (AC9): the fresh read reapplies workspace authorization through getOwnedJob (same workspace id) and a terminal fresh state is 409 'finished' without a RUNNING attempt", async () => {
    const { jobId } = seedJob("ws-r9b");
    attemptReadSpy();
    const finds = vi.spyOn(prisma.generationJob, "findUnique");
    raceBeforeTransaction(1, () => Object.assign(job(jobId), { status: "SUCCEEDED", completedAt: new Date() }));
    const e = await fail(cancelGenerationJob("ws-r9b", jobId));
    expect([e.status, e.message]).toEqual([409, FINISHED]);
    expect(finds).toHaveBeenCalledTimes(2);
    expect(rawLog).toHaveLength(0);
  });

  it("R9c (AC9): a QUEUED reservation refusal is NOT a fence miss: 409 unverified, no fresh read, no RUNNING attempt", async () => {
    const { jobId } = seedJob("ws-r9c", { noQuote: true });
    attemptReadSpy();
    const finds = vi.spyOn(prisma.generationJob, "findUnique");
    const tx = vi.spyOn(prisma, "$transaction");
    const e = await fail(cancelGenerationJob("ws-r9c", jobId));
    expect(e.status).toBe(409);
    expect(e.message).toMatch(/could not be verified/i);
    expect(finds).toHaveBeenCalledTimes(1);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(job(jobId).status).toBe("QUEUED");
  });

  it("R9d (AC9): a QUEUED fence miss whose fresh read is a RUNNING NON-slide-plan job keeps the historical 409 'running' and opens no second transaction", async () => {
    const { jobId } = seedJob("ws-r9d", { stage: "script" });
    const tx = raceBeforeTransaction(1, () => Object.assign(job(jobId), { status: "RUNNING", lockedBy: "w", claimedAt: new Date() }));
    const e = await fail(cancelGenerationJob("ws-r9d", jobId));
    expect([e.status, e.message]).toEqual([409, RUNNING_MSG]);
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it("R10 (AC20): two concurrent cancels - exactly one succeeds, the other is a 409, and exactly one RELEASE and one balance movement exist", async () => {
    const { jobId } = seedRunning("ws-r10");
    attemptReadSpy();
    const rs = await Promise.allSettled([cancelGenerationJob("ws-r10", jobId), cancelGenerationJob("ws-r10", jobId)]);
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rej = rs.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((rej.reason as { status: number }).status).toBe(409);
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(bal("ws-r10")).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
  });

  it("R11 (AC2/AC33): the cancellation transaction never writes provider rows (attempts unchanged) and the only raw statement is the single plain attempt SELECT", async () => {
    const { jobId } = seedRunning("ws-r11");
    addAttempt(jobId, "SEND_AUTHORIZED");
    attemptReadSpy();
    const attempts = structuredClone(db.providerExecutionAttempts);
    await cancelGenerationJob("ws-r11", jobId);
    expect(db.providerExecutionAttempts).toEqual(attempts);
    expect(rawLog).toHaveLength(1);
  });

  it("R12 (AC30): there is no server-side consent input - the create-job schema carries only quoteId and idempotencyKey", () => {
    expect(Object.keys((createGenerationJobInputSchema as unknown as { shape: Record<string, unknown> }).shape).sort()).toEqual(["idempotencyKey", "quoteId"]);
  });

  it("R13: another workspace and a missing job are the existing 404; nothing changes", async () => {
    const { jobId } = seedRunning("ws-r13");
    const before = snapshot();
    expect((await fail(cancelGenerationJob("ws-other", jobId))).status).toBe(404);
    expect((await fail(cancelGenerationJob("ws-r13", "missing"))).status).toBe(404);
    expect(snapshot()).toEqual(before);
  });
});

/**
 * R3-4D.5.C.3 (AC24/AC34) - STRICT VERIFIER COMPATIBILITY, pure function only. Imports verifyFinancialState from scripts/lib (NOT the CLI), uses no
 * database, no fake-prisma and no mocks, and builds fresh immutable-by-construction fixtures per call, so nothing leaks between tests.
 * The verifier's AttemptRow carries NO lease timestamps, so an unexpired and an expired SEND_AUTHORIZED attempt are financially IDENTICAL inputs to it; both
 * fixtures are kept as separate cases to document the cancellation states, but they cannot be distinguished by this verifier.
 * This is a verifier-input proof only; it does not prove that production ever writes these rows (that is the PG suite's job), and PG-RC19
 * (RUNNING + COMPLETED_KNOWN_COST refusal) is a SERVICE-policy test, not verifier proof.
 */
describe("R3-4D.5.C.3 strict verifier accepts every valid CANCELLED slide-plan fixture (pure function; the verifier is unchanged)", () => {
  const DAY = "2026-01-01", MONTH = "2026-01", RESERVED = 40, CEILING = 500n;
  const counterRows = (reserved: bigint, settled: bigint, failedSettled: bigint): CounterRow[] => [
    { scope: "GLOBAL_DAILY_SPEND", scopeKey: "platform", periodKey: DAY, reservedMicroUsd: reserved, settledMicroUsd: settled },
    { scope: "USER_DAILY_SPEND", scopeKey: "u1", periodKey: DAY, reservedMicroUsd: reserved, settledMicroUsd: settled },
    { scope: "USER_MONTHLY_SPEND", scopeKey: "u1", periodKey: MONTH, reservedMicroUsd: reserved, settledMicroUsd: settled },
    { scope: "GLOBAL_DAILY_FAILED_COST", scopeKey: "platform", periodKey: DAY, reservedMicroUsd: reserved, settledMicroUsd: failedSettled },
  ];
  const attempt = (state: string, cost: bigint | null): AttemptRow => ({ id: "a1", jobId: "j1", workspaceId: "ws1", userId: "u1", state, ceilingMicroUsd: CEILING, costMicroUsd: cost, globalDayKey: DAY, userDayKey: DAY, userMonthKey: MONTH });
  const fixture = (status: "CANCELLED", att: AttemptRow | null, counters: CounterRow[]): VerificationInput => ({
    workspaceIds: ["ws1"],
    ledger: [
      { id: "l0", workspaceId: "ws1", type: "GRANT", amount: 1000, jobId: null, quoteId: null },
      { id: "l1", workspaceId: "ws1", type: "RESERVE", amount: RESERVED, jobId: "j1", quoteId: "q1" },
      { id: "l2", workspaceId: "ws1", type: "RELEASE", amount: RESERVED, jobId: "j1", quoteId: "q1" },
    ],
    balances: [{ workspaceId: "ws1", availableCredits: 1000, reservedCredits: 0 }],
    jobs: [{ id: "j1", stage: "slide_plan", status, quoteId: "q1", actualCreditsUsed: null, courseWorkspaceId: "ws1", quoteWorkspaceId: "ws1", quoteEstimatedCredits: RESERVED, userId: "u1", snapshotReservedCredits: RESERVED, snapshotPpm: 300_000, snapshotMicroUsdPerCredit: 1000, publishedPlanCount: 0 }],
    attempts: att ? [att] : [],
    counters,
  });
  const noAnomalies = (input: VerificationInput) => {
    const r = verifyFinancialState(input);
    expect(r.anomalies).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.anomalyCount).toBe(0);
  };

  it("V1. CANCELLED, no provider attempt: valid", () => noAnomalies(fixture("CANCELLED", null, [])));
  it("V2. CANCELLED + unexpired SEND_AUTHORIZED (exposure reserved): valid", () => noAnomalies(fixture("CANCELLED", attempt("SEND_AUTHORIZED", null), counterRows(CEILING, 0n, 0n))));
  it("V3. CANCELLED + expired SEND_AUTHORIZED (financially identical to V2: the verifier input has no lease timestamps): valid", () => noAnomalies(fixture("CANCELLED", attempt("SEND_AUTHORIZED", null), counterRows(CEILING, 0n, 0n))));
  it("V4. CANCELLED + FAILED_KNOWN_COST (known cost settled into spend and failed-cost counters): valid", () => noAnomalies(fixture("CANCELLED", attempt("FAILED_KNOWN_COST", 300n), counterRows(0n, 300n, 300n))));
  it("V5. CANCELLED + UNKNOWN_COST (exposure retained): valid", () => noAnomalies(fixture("CANCELLED", attempt("UNKNOWN_COST", null), counterRows(CEILING, 0n, 0n))));
  it("V6. CANCELLED + PROVEN_NOT_SENT (nothing committed): valid", () => noAnomalies(fixture("CANCELLED", attempt("PROVEN_NOT_SENT", null), [])));

  it("V7. NEGATIVE (isolated): CANCELLED + COMPLETED_KNOWN_COST with otherwise consistent counters is detected as FAILED_JOB_COMPLETED_ATTEMPT on the intended job, and nothing else", () => {
    const input = fixture("CANCELLED", attempt("COMPLETED_KNOWN_COST", 300n), counterRows(0n, 300n, 0n));
    const r = verifyFinancialState(input);
    expect(r.ok).toBe(false);
    expect(r.anomalyCountsByCode).toEqual({ FAILED_JOB_COMPLETED_ATTEMPT: 1 });
    expect(r.anomalies[0]).toMatchObject({ code: "FAILED_JOB_COMPLETED_ATTEMPT", section: "cross" });
    expect(r.anomalies[0]!.subject).toContain("j1");
  });

  it("V8. fixtures do not leak: each builder call returns fresh arrays, so mutating one result cannot alter another", () => {
    const a = fixture("CANCELLED", null, []); const b = fixture("CANCELLED", null, []);
    (a.ledger as unknown[]).length = 0;
    expect(b.ledger).toHaveLength(3);
    noAnomalies(b);
  });
});
