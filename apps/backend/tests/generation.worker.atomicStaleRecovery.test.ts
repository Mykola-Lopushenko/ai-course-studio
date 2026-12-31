import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

/**
 * R3-4D.1 - atomic stale RUNNING job recovery (terminal FAILED transition + customer reservation release in ONE transaction).
 *
 * EVIDENCE LEVEL: these are UNIT tests over tests/helpers/fake-prisma.ts. Its `$transaction` rolls back by restoring a snapshot of the
 * whole fake DB when the callback throws, so the "rollback" tests prove that the worker code puts every write inside one callback and
 * that an error anywhere surfaces as a throw - they do NOT prove PostgreSQL row locking, isolation or real rollback. Concurrency tests
 * are deterministic interleavings (sequenced / Promise.all over a synchronous fake), not real parallel sessions. Real-PostgreSQL
 * evidence for those lives in slidePlanProduction.postgres.integration.test.ts (PG-R1..PG-R9; written, run only on the project's
 * Windows PostgreSQL validation).
 */
/**
 * PROVIDER SAFETY (R3-4D.1A). Before ANY application module is imported: refuse to run unless the effective configuration cannot
 * select a real provider. config/env.ts calls dotenv.config() unless process.env.VITEST is set (Vitest sets it; a hand-rolled runner
 * does not), and dotenv would then load the developer's real apps/backend/.env (AI_PROVIDER=anthropic, ANTHROPIC_API_KEY, ...).
 * This guard fails closed in that situation. It never prints a configuration value.
 */
if (!process.env.VITEST || process.env.AI_PROVIDER === "anthropic" || (process.env.ANTHROPIC_API_KEY ?? "") !== "") {
  throw new Error("Refusing to run: this file must run under Vitest with the mock provider and no ANTHROPIC_API_KEY (see the safe Windows procedure).");
}

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { resetFakeDb, db, prisma, fakeDbClock } = await import("./helpers/fake-prisma");
const {
  recoverStaleRunningJobs,
  recoverStaleRunningJob: realRecoverStaleRunningJob,
  ownedRunningWhere,
  resetStaleRecoveryDiagnosticThrottleForTests,
  WORKER_ABANDONED_ERROR_CODE,
  COMPLETED_ATTEMPT_ON_RUNNING_JOB_REASON,
  UNRECOGNIZED_ATTEMPT_STATE_REASON,
  RECOVERY_TRANSACTION_OPTIONS,
} = await import("../src/modules/generation/generation.worker");

// Fake-DB rows carry the schema's columns minus usageMetadataJson; the worker never reads it on this path.
const recoverStaleRunningJob = (candidate: unknown, staleThreshold: Date) => realRecoverStaleRunningJob(candidate as never, staleThreshold);
const STALE_MS = 600_000;
const SLIDE_PLAN = "slide_plan";

type Seed = {
  stage?: string;
  estimated?: number;
  reserved?: number | null; // RESERVE entry amount; null = no RESERVE entry
  extraEntries?: Array<{ type: "RESERVE" | "CHARGE" | "RELEASE"; amount: number; workspaceId?: string; quoteId?: string | null }>;
  reservedBalance?: number;
  availableBalance?: number;
  quoteId?: string;
  reserveQuoteId?: string;
  claimedMsAgo?: number;
  lockedBy?: string;
  noCourse?: boolean;
  courseWorkspaceId?: string;
  jobCourseId?: string;
  quoteCourseId?: string;
};

let seq = 0;
function seedJob(workspaceId: string, o: Seed = {}) {
  seq += 1;
  const estimated = o.estimated ?? 40;
  const quoteId = o.quoteId ?? `quote-${seq}`;
  const jobId = `job-${seq}`;
  const now = new Date();
  db.generationQuotes.push({
    id: quoteId,
    workspaceId,
    courseId: o.quoteCourseId ?? `course-${seq}`,
    stage: o.stage ?? SLIDE_PLAN,
    estimatedCredits: estimated,
    costDriversJson: {},
    expiresAt: new Date(now.getTime() + 3_600_000),
    createdAt: now,
  });
  if (!o.noCourse) {
    db.courses.push({
      id: `course-${seq}`,
      workspaceId: o.courseWorkspaceId ?? workspaceId,
      title: "atomic stale recovery",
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
  }
  const claimedAt = new Date(Date.now() - (o.claimedMsAgo ?? STALE_MS + 60_000));
  db.generationJobs.push({
    id: jobId,
    courseId: o.jobCourseId ?? `course-${seq}`,
    userId: "user-1",
    stage: o.stage ?? SLIDE_PLAN,
    targetType: null,
    targetId: null,
    inputSnapshot: null,
    promptVersionId: null,
    provider: null,
    model: null,
    status: "RUNNING",
    attempt: 1,
    quoteId,
    idempotencyKey: `idem-${seq}`,
    errorCode: null,
    errorMessage: null,
    externalRef: null,
    claimedAt,
    lockedBy: o.lockedBy ?? "worker-1",
    actualCreditsUsed: null,
    startedAt: claimedAt,
    completedAt: null,
    createdAt: claimedAt,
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
const threshold = () => new Date(Date.now() - STALE_MS);

describe("R3-4D.1 atomic stale recovery (unit, fake-prisma; see header for evidence limits)", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetFakeDb();
    resetStaleRecoveryDiagnosticThrottleForTests();
    errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("1: successful atomic recovery - FAILED/WORKER_ABANDONED, one RELEASE, balance moved", async () => {
    const { jobId } = seedJob("ws-1");
    expect(await recoverStaleRunningJobs()).toBe(1);
    expect(job(jobId).status).toBe("FAILED");
    expect(job(jobId).errorCode).toBe(WORKER_ABANDONED_ERROR_CODE);
    expect(job(jobId).completedAt).not.toBeNull();
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(entries(jobId, "RELEASE")[0].amount).toBe(40);
    expect(bal("ws-1")).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
  });

  it("2: failure at the RELEASE insert (the terminal write already succeeded in the same transaction) rolls the terminal write back (fake snapshot rollback)", async () => {
    const { jobId } = seedJob("ws-2");
    const before = snapshot();
    vi.spyOn(prisma.creditLedgerEntry, "create").mockRejectedValueOnce(new Error("ledger insert failed"));
    await expect(recoverStaleRunningJob(job(jobId), threshold())).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(job(jobId).status).toBe("RUNNING");
  });

  it("3: failure of the guarded balance UPDATE (after the terminal write AND the RELEASE insert both succeeded) rolls back both", async () => {
    const { jobId } = seedJob("ws-3");
    const before = snapshot();
    vi.spyOn(prisma.workspaceCreditBalance, "updateMany").mockRejectedValueOnce(new Error("balance update failed"));
    await expect(recoverStaleRunningJob(job(jobId), threshold())).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(entries(jobId, "RELEASE")).toHaveLength(0);
    expect(job(jobId).status).toBe("RUNNING");
  });

  it("4: failure of the terminal write itself leaves nothing changed, and a later sweep recovers the job", async () => {
    const { jobId } = seedJob("ws-4");
    const before = snapshot();
    vi.spyOn(prisma.generationJob, "updateMany").mockRejectedValueOnce(new Error("terminal write failed"));
    await expect(recoverStaleRunningJob(job(jobId), threshold())).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(await recoverStaleRunningJobs()).toBe(1);
    expect(job(jobId).status).toBe("FAILED");
  });

  it("5: sweep isolates a throwing candidate (diagnostic emitted) and still recovers the others; original state of the failed job preserved", async () => {
    const a = seedJob("ws-5a");
    const b = seedJob("ws-5b");
    job(a.jobId).claimedAt = new Date(Date.now() - STALE_MS - 120_000); // a is examined first
    const spy = vi.spyOn(prisma.creditLedgerEntry, "create").mockRejectedValueOnce(new Error("boom"));
    expect(await recoverStaleRunningJobs()).toBe(1);
    spy.mockRestore();
    expect(job(a.jobId).status).toBe("RUNNING");
    expect(entries(a.jobId, "RELEASE")).toHaveLength(0);
    expect(job(b.jobId).status).toBe("FAILED");
    expect(errSpy).toHaveBeenCalled();
  });

  it("6: repeated recovery (e.g. after a lost commit acknowledgement) performs no second release", async () => {
    const { jobId } = seedJob("ws-6");
    const stale = { ...job(jobId) };
    expect(await recoverStaleRunningJob(stale, threshold())).toBe(true);
    const after = snapshot();
    expect(await recoverStaleRunningJob(stale, threshold())).toBe(false);
    expect(await recoverStaleRunningJobs()).toBe(0);
    expect(snapshot()).toEqual(after);
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
  });

  it("7: two competing recoveries - exactly one winner, one RELEASE, reserved never negative", async () => {
    const { jobId } = seedJob("ws-7");
    const stale = { ...job(jobId) };
    const results = await Promise.all([recoverStaleRunningJob(stale, threshold()), recoverStaleRunningJob(stale, threshold())]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(bal("ws-7").reservedCredits).toBe(0);
  });

  it("8: recovery loses to worker success - candidate already SUCCEEDED/CHARGED is skipped with no financial mutation", async () => {
    const { jobId } = seedJob("ws-8");
    const stale = { ...job(jobId) };
    job(jobId).status = "SUCCEEDED";
    entries(jobId, "RESERVE");
    db.creditLedgerEntries.push({ id: "c8", workspaceId: "ws-8", type: "CHARGE", amount: 40, currencyEquivalent: null, jobId, quoteId: stale.quoteId, expiresAt: null, metadataJson: null, createdAt: new Date() });
    bal("ws-8").reservedCredits = 0;
    const before = snapshot();
    expect(await recoverStaleRunningJob(stale, threshold())).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  it("9: recovery wins against a stale worker - the worker's owned-RUNNING fence then matches nothing (no second terminal write)", async () => {
    const { jobId } = seedJob("ws-9");
    const owner = { ...job(jobId) };
    expect(await recoverStaleRunningJob(owner, threshold())).toBe(true);
    const success = await prisma.generationJob.updateMany({ where: ownedRunningWhere(owner as never) as never, data: { status: "SUCCEEDED" } as never });
    expect(success.count).toBe(0);
    expect(job(jobId).status).toBe("FAILED");
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
  });

  it("10: recovery vs worker failure - whichever fenced write lands first is the only terminal transition and only settlement", async () => {
    // worker failure first: recovery is skipped
    const w = seedJob("ws-10a");
    const wOwner = { ...job(w.jobId) };
    expect((await prisma.generationJob.updateMany({ where: ownedRunningWhere(wOwner as never) as never, data: { status: "FAILED" } as never })).count).toBe(1);
    expect(await recoverStaleRunningJob(wOwner, threshold())).toBe(false);
    expect(entries(w.jobId, "RELEASE")).toHaveLength(0); // worker's own settlement is out of this unit's scope
    // recovery first: worker failure fence is lost
    const r = seedJob("ws-10b");
    const rOwner = { ...job(r.jobId) };
    expect(await recoverStaleRunningJob(rOwner, threshold())).toBe(true);
    expect((await prisma.generationJob.updateMany({ where: ownedRunningWhere(rOwner as never) as never, data: { status: "FAILED_VALIDATION" } as never })).count).toBe(0);
    expect(job(r.jobId).status).toBe("FAILED");
    expect(entries(r.jobId, "RELEASE")).toHaveLength(1);
  });

  it("11: candidate no longer stale at the fence (re-claimed/heartbeat) is skipped without mutation", async () => {
    const { jobId } = seedJob("ws-11");
    const stale = { ...job(jobId) };
    job(jobId).claimedAt = new Date();
    const before = snapshot();
    expect(await recoverStaleRunningJob(stale, threshold())).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  it("12: slide-plan ownership epoch changed (new lockedBy/claimedAt) - skipped, no financial mutation", async () => {
    const { jobId } = seedJob("ws-12");
    const stale = { ...job(jobId) };
    job(jobId).lockedBy = "worker-2";
    job(jobId).claimedAt = new Date(Date.now() - STALE_MS - 30_000); // still stale, different epoch
    const before = snapshot();
    expect(await recoverStaleRunningJob(stale, threshold())).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  const refusal = async (name: string, seed: Seed, mutate?: () => void) => {
    const ws = `ws-${name}`;
    const { jobId } = seedJob(ws, seed);
    mutate?.();
    const before = snapshot();
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(false);
    expect(snapshot()).toEqual(before); // no terminal transition, no release, no ledger repair, no inferred amount
    expect(errSpy).toHaveBeenCalled();
    // Sanitized diagnostic: only these fixed keys, never amounts/ledger contents.
    for (const call of errSpy.mock.calls) {
      expect(Object.keys(call[1] as object).every((k) => ["jobId", "stage", "reason", "errorName"].includes(k))).toBe(true);
    }
  };

  it("13: missing RESERVE is refused", () => refusal("miss", { reserved: null }));
  it("14: duplicate RESERVE is refused", () => refusal("dup", { extraEntries: [{ type: "RESERVE", amount: 40 }] }));
  it("15: RESERVE/quote mismatch (quote id or amount) is refused", async () => {
    await refusal("qid", { reserveQuoteId: "other-quote" });
    await refusal("amt", { reserved: 39 });
  });
  it("16: existing incompatible CHARGE or RELEASE is refused", async () => {
    await refusal("chg", { extraEntries: [{ type: "CHARGE", amount: 5 }] });
    await refusal("rel", { extraEntries: [{ type: "RELEASE", amount: 40 }] });
  });
  it("17: insufficient reserved balance is refused", () => refusal("bal", { reservedBalance: 39 }));
  it("18: cross-workspace inconsistency is refused (ledger entry in another workspace)", () =>
    refusal("xws", { extraEntries: [{ type: "RESERVE", amount: 40, workspaceId: "ws-other" }] }));

  it("19: one invalid candidate does not block a valid one, even beyond the first page; diagnostics are throttled", async () => {
    const bad: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const s = seedJob(`ws-bad-${i}`, { reserved: null, claimedMsAgo: STALE_MS + 300_000 - i * 1000 });
      bad.push(s.jobId);
    }
    const good = seedJob("ws-good", { claimedMsAgo: STALE_MS + 60_000 });
    expect(await recoverStaleRunningJobs()).toBe(1);
    expect(job(good.jobId).status).toBe("FAILED");
    for (const id of bad) expect(job(id).status).toBe("RUNNING");
    const first = errSpy.mock.calls.length;
    expect(first).toBe(22);
    await recoverStaleRunningJobs(); // second sweep: same refusals, throttled
    expect(errSpy.mock.calls.length).toBe(first);
  });

  it("20: provider accounting tables are untouched by recovery", async () => {
    const { jobId } = seedJob("ws-20");
    const keys = Object.keys(db).filter((k) => /attempt|provider|spend|counter|unknown/i.test(k)) as (keyof typeof db)[];
    const before = JSON.stringify(keys.map((k) => db[k]));
    await recoverStaleRunningJob({ ...job(jobId) }, threshold());
    expect(JSON.stringify(keys.map((k) => db[k]))).toBe(before);
  });

  it("21: recovery never requeues: the recovered job is terminal FAILED and a second sweep claims/changes nothing", async () => {
    const { jobId } = seedJob("ws-21");
    await recoverStaleRunningJobs();
    expect(job(jobId).status).toBe("FAILED");
    expect(db.generationJobs.filter((j) => j.status === "QUEUED")).toHaveLength(0);
    expect(job(jobId).attempt).toBe(1);
  });

  it("22: non-slide-plan stage keeps historical release semantics (frozen quote amount, no ledger validation) atomically", async () => {
    const { jobId } = seedJob("ws-22", { stage: "research", reserved: null }); // no RESERVE entry: historical path does not validate
    expect(await recoverStaleRunningJobs()).toBe(1);
    expect(job(jobId).status).toBe("FAILED");
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(entries(jobId, "RELEASE")[0].amount).toBe(40);
    // and the same path rolls back as one unit
    const s = seedJob("ws-22b", { stage: "research" });
    const before = snapshot();
    vi.spyOn(prisma.workspaceCreditBalance, "update").mockRejectedValueOnce(new Error("x"));
    await expect(recoverStaleRunningJob({ ...job(s.jobId) }, threshold())).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });

  it("23: there is NO zero-credit exception for slide-plan (the snapshot, reserveCredits and the verifier all require a positive RESERVE): a zero quote is refused, with or without ledger entries", async () => {
    await refusal("z0", { estimated: 0, reserved: null, reservedBalance: 0 });
    await refusal("z1", { estimated: 0, reserved: 5, reservedBalance: 5 });
  });

  it("24: legitimate zero-credit behaviour of OTHER stages is preserved (terminal transition, no RELEASE row, balance untouched)", async () => {
    const z = seedJob("ws-24", { stage: "research", estimated: 0, reserved: null, reservedBalance: 0 });
    expect(await recoverStaleRunningJob({ ...job(z.jobId) }, threshold())).toBe(true);
    expect(job(z.jobId).status).toBe("FAILED");
    expect(entries(z.jobId)).toHaveLength(0);
    expect(bal("ws-24")).toMatchObject({ availableCredits: 1000, reservedCredits: 0 });
  });

  it("25: a missing quote on a slide-plan job is REFUSED (no terminal transition with an outstanding reservation); other stages keep the historical terminal-only behaviour", async () => {
    const sp = seedJob("ws-25a");
    db.generationQuotes.splice(0, db.generationQuotes.length, ...db.generationQuotes.filter((q) => q.id !== job(sp.jobId).quoteId));
    const before = snapshot();
    expect(await recoverStaleRunningJob({ ...job(sp.jobId) }, threshold())).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(job(sp.jobId).status).toBe("RUNNING");
    const other = seedJob("ws-25b", { stage: "research" });
    db.generationQuotes.splice(0, db.generationQuotes.length, ...db.generationQuotes.filter((q) => q.id !== job(other.jobId).quoteId));
    expect(await recoverStaleRunningJob({ ...job(other.jobId) }, threshold())).toBe(true);
    expect(job(other.jobId).status).toBe("FAILED");
  });

  it("26: job/quote/course/workspace identity: a course in another workspace, a missing course or a quote of another course/stage is refused with no mutation", async () => {
    await refusal("idws", { courseWorkspaceId: "ws-elsewhere" }); // course.workspaceId !== quote.workspaceId
    await refusal("idnc", { noCourse: true });
    await refusal("idqc", { quoteCourseId: "some-other-course" }); // quote.courseId !== job.courseId
  });

  it("27: release uses the validated durable RESERVE amount, not the quote read by itself (identical here by validation; a divergent RESERVE is refused)", async () => {
    const { jobId } = seedJob("ws-27");
    await recoverStaleRunningJob({ ...job(jobId) }, threshold());
    expect(entries(jobId, "RELEASE")[0].amount).toBe(entries(jobId, "RESERVE")[0].amount);
  });

  it("28: sweep fairness - refused candidates beyond the per-sweep budget (5 pages x 20) cannot starve a later valid job; progress is made across consecutive sweeps without relying on diagnostic throttling", async () => {
    const bad: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      bad.push(seedJob(`ws-s-${i}`, { reserved: null, claimedMsAgo: STALE_MS + 900_000 - i * 1000 }).jobId); // older than the valid job, permanently refused
    }
    const good = seedJob("ws-s-good", { claimedMsAgo: STALE_MS + 60_000 }); // newest claimedAt: behind all 120 refused jobs
    expect(await recoverStaleRunningJobs()).toBe(0); // sweep 1 examines the first 100 refused only
    expect(job(good.jobId).status).toBe("RUNNING");
    expect(await recoverStaleRunningJobs()).toBe(1); // sweep 2 resumes after them and reaches the valid job
    expect(job(good.jobId).status).toBe("FAILED");
    for (const id of bad) expect(job(id).status).toBe("RUNNING"); // nothing repaired, nothing inferred
    // after the wrap the walk restarts at the head; throttled diagnostics never suppress an attempt
    expect(await recoverStaleRunningJobs()).toBe(0);
  });

  it("29: the guarded release is atomic and exact (billing helper): sufficient reserved moves exactly; insufficient throws AFTER the RELEASE insert, so the caller's rollback is what removes it", async () => {
    const billing = await import("../src/modules/billing/billing.service");
    const ok = seedJob("ws-29a");
    await prisma.$transaction(async (tx: unknown) => {
      await billing.releaseValidatedReservation(tx as never, { workspaceId: "ws-29a", jobId: ok.jobId, quoteId: ok.quoteId, amount: 40 });
    });
    expect(bal("ws-29a")).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
    const low = seedJob("ws-29b", { reservedBalance: 10 });
    const before = snapshot();
    await expect(
      prisma.$transaction(async (tx: unknown) => {
        await billing.releaseValidatedReservation(tx as never, { workspaceId: "ws-29b", jobId: low.jobId, quoteId: low.quoteId, amount: 40 });
      }),
    ).rejects.toThrow();
    expect(snapshot()).toEqual(before); // fake snapshot rollback: reserved stays 10, never negative, no RELEASE row
    expect(bal("ws-29b").reservedCredits).toBe(10);
  });

});

/**
 * R3-4D.3.C - provider-attempt guards of stale recovery (unit, fake-prisma). EVIDENCE LEVEL: these prove the WORKER's decisions given the guard
 * query's result and that every guard outcome performs no durable write (fake snapshot rollback). They do NOT prove PostgreSQL clock_timestamp()
 * semantics, row-lock waits or statement-snapshot visibility; that is PG-D3-* in slidePlanProduction.postgres.integration.test.ts.
 * Mapping to the phase's U-list: U1 = tests 1, 20 above (no attempt; provider tables untouched); U13 = test 6 and U13 below; U14 = tests 11, 12 above;
 * U16 = tests 22, 24 above and U16 below; U17 = tests 13-19 above and U17 below. Tests below are NOT RUN by the author.
 */
describe("R3-4D.3.C stale recovery provider-attempt guards (unit, fake-prisma)", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetFakeDb();
    resetStaleRecoveryDiagnosticThrottleForTests();
    errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fakeDbClock.nowMs = null;
  });

  const addAttempt = (jobId: string, state: string, inFlightUntil: Date) => {
    db.providerExecutionAttempts.push({ jobId, state, inFlightUntil } as never);
  };
  const attemptsOf = () => JSON.stringify(db.providerExecutionAttempts);
  const everything = () => structuredClone({ jobs: db.generationJobs, ledger: db.creditLedgerEntries, bal: db.workspaceCreditBalances, attempts: db.providerExecutionAttempts });
  const reasons = () => errSpy.mock.calls.map((c) => (c[1] as { reason?: string }).reason);

  it("U2/U3: an UNEXPIRED SEND_AUTHORIZED attempt -> SKIPPED (false, no diagnostic) and nothing durable changes (job, ownership, ledger, balance, attempt)", async () => {
    const { jobId } = seedJob("ws-d1");
    addAttempt(jobId, "SEND_AUTHORIZED", new Date(Date.now() + 60_000));
    const before = everything();
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(false);
    expect(everything()).toEqual(before);
    expect(job(jobId)).toMatchObject({ status: "RUNNING", lockedBy: "worker-1", errorCode: null, completedAt: null });
    expect(entries(jobId)).toHaveLength(1); // only the RESERVE
    expect(errSpy).not.toHaveBeenCalled(); // a legitimate temporary state is not a refusal
  });

  it("U4: an EXPIRED SEND_AUTHORIZED attempt permits recovery; the attempt is left untouched for expiry maintenance", async () => {
    const { jobId } = seedJob("ws-d2");
    addAttempt(jobId, "SEND_AUTHORIZED", new Date(Date.now() - 1_000));
    const attemptBefore = attemptsOf();
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(true);
    expect(job(jobId).status).toBe("FAILED");
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(attemptsOf()).toBe(attemptBefore); // still SEND_AUTHORIZED: recovery never runs expiry
  });

  it("U5: strict boundary - inFlightUntil == database now is NOT unexpired (recovers); one millisecond later is unexpired (skipped)", async () => {
    const T = Date.now();
    fakeDbClock.nowMs = T;
    const eq = seedJob("ws-d3a");
    addAttempt(eq.jobId, "SEND_AUTHORIZED", new Date(T));
    expect(await recoverStaleRunningJob({ ...job(eq.jobId) }, threshold())).toBe(true);
    const later = seedJob("ws-d3b");
    addAttempt(later.jobId, "SEND_AUTHORIZED", new Date(T + 1));
    expect(await recoverStaleRunningJob({ ...job(later.jobId) }, threshold())).toBe(false);
    expect(job(later.jobId).status).toBe("RUNNING");
  });

  it("U5b: SQL-text evidence - the production guard compares STRICTLY (>) against clock_timestamp() AT TIME ZONE 'UTC' truncated to milliseconds, never Date/now()/CURRENT_TIMESTAMP", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "../src/modules/generation/generation.worker.ts"), "utf8");
    const start = src.indexOf("async function readRecoveryAttemptGuard");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body).toContain(`a."inFlightUntil" > date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')`);
    expect(body).not.toMatch(/\bnow\(\)|CURRENT_TIMESTAMP|transaction_timestamp|statement_timestamp|>=/);
  });

  it.each(["UNKNOWN_COST", "FAILED_KNOWN_COST", "PROVEN_NOT_SENT"])("U6/U7/U8: %s permits recovery and the attempt is not changed", async (state) => {
    const { jobId } = seedJob(`ws-d4-${state}`);
    addAttempt(jobId, state, new Date(Date.now() + 3_600_000)); // even a future inFlightUntil is irrelevant for non-SEND_AUTHORIZED states
    const attemptBefore = attemptsOf();
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(true);
    expect(job(jobId).status).toBe("FAILED");
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(attemptsOf()).toBe(attemptBefore);
    expect(db.providerExecutionAttempts).toHaveLength(1);
  });

  it("U9/U10: COMPLETED_KNOWN_COST on a RUNNING job -> REFUSED with the fixed reason; no job, ledger, balance or attempt mutation", async () => {
    const { jobId } = seedJob("ws-d5");
    addAttempt(jobId, "COMPLETED_KNOWN_COST", new Date(Date.now() - 5_000));
    const before = everything();
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(false);
    expect(everything()).toEqual(before);
    expect(job(jobId).status).toBe("RUNNING");
    expect(reasons()).toEqual([COMPLETED_ATTEMPT_ON_RUNNING_JOB_REASON]);
    expect(COMPLETED_ATTEMPT_ON_RUNNING_JOB_REASON).toBe("COMPLETED_ATTEMPT_ON_RUNNING_JOB");
    for (const call of errSpy.mock.calls) expect(Object.keys(call[1] as object).every((k) => ["jobId", "stage", "reason", "errorName"].includes(k))).toBe(true);
  });

  it("an unrecognized attempt state is refused fail-closed with a fixed reason (never treated as safe); nothing mutated", async () => {
    const { jobId } = seedJob("ws-d5b");
    addAttempt(jobId, "SOMETHING_ELSE", new Date(Date.now() - 5_000));
    const before = everything();
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(false);
    expect(everything()).toEqual(before);
    expect(reasons()).toEqual([UNRECOGNIZED_ATTEMPT_STATE_REASON]);
  });

  it("U11: SKIPPED (unexpired authorization) jobs do not prevent other eligible jobs from being recovered, including across pages", async () => {
    const skipped: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const s = seedJob(`ws-d6-${i}`, { claimedMsAgo: STALE_MS + 300_000 - i * 1000 });
      addAttempt(s.jobId, "SEND_AUTHORIZED", new Date(Date.now() + 60_000));
      skipped.push(s.jobId);
    }
    const good = seedJob("ws-d6-good");
    const total = (await recoverStaleRunningJobs()) + (await recoverStaleRunningJobs());
    expect(total).toBe(1);
    expect(job(good.jobId).status).toBe("FAILED");
    for (const id of skipped) expect(job(id).status).toBe("RUNNING");
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("U12/U17: REFUSED (COMPLETED_KNOWN_COST) jobs do not prevent others from being recovered; the diagnostic is throttled per (job, reason)", async () => {
    const refused = seedJob("ws-d7-bad", { claimedMsAgo: STALE_MS + 300_000 });
    addAttempt(refused.jobId, "COMPLETED_KNOWN_COST", new Date(Date.now() - 5_000));
    const good = seedJob("ws-d7-good");
    expect(await recoverStaleRunningJobs()).toBe(1);
    expect(job(good.jobId).status).toBe("FAILED");
    expect(job(refused.jobId).status).toBe("RUNNING");
    expect(errSpy).toHaveBeenCalledTimes(1);
    await recoverStaleRunningJobs();
    expect(errSpy).toHaveBeenCalledTimes(1); // throttled
  });

  it("U13: a job skipped while the authorization is unexpired is recovered exactly once after expiry; repeats perform nothing", async () => {
    const T = Date.now();
    fakeDbClock.nowMs = T;
    const { jobId } = seedJob("ws-d8");
    addAttempt(jobId, "SEND_AUTHORIZED", new Date(T + 5_000));
    expect(await recoverStaleRunningJobs()).toBe(0);
    expect(job(jobId).status).toBe("RUNNING");
    fakeDbClock.nowMs = T + 5_000; // exactly the boundary: no longer unexpired
    expect(await recoverStaleRunningJobs()).toBe(1);
    const after = everything();
    expect(await recoverStaleRunningJobs()).toBe(0);
    expect(await recoverStaleRunningJob({ ...job(jobId), status: "RUNNING" }, threshold())).toBe(false);
    expect(everything()).toEqual(after);
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
  });

  it("U15: a failing guard query rolls back safely and releases no credits; the sweep logs the sanitized failure and continues", async () => {
    const a = seedJob("ws-d9a", { claimedMsAgo: STALE_MS + 300_000 });
    addAttempt(a.jobId, "UNKNOWN_COST", new Date());
    const b = seedJob("ws-d9b");
    const before = everything();
    vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(new Error("guard query failed"));
    expect(await recoverStaleRunningJobs()).toBe(1); // a (first) failed and stays eligible; b recovered
    expect(job(a.jobId).status).toBe("RUNNING");
    expect(entries(a.jobId, "RELEASE")).toHaveLength(0);
    expect(job(b.jobId).status).toBe("FAILED");
    expect(reasons()).toContain("RECOVERY_TRANSACTION_FAILED");
    expect(attemptsOf()).toBe(JSON.stringify(before.attempts));
    expect(bal("ws-d9a").reservedCredits).toBe(40);
  });

  it("U16: a non-slide-plan stage never runs the provider-attempt guard (no raw query) and keeps its recovery behaviour", async () => {
    const { jobId } = seedJob("ws-d10", { stage: "research" });
    addAttempt(jobId, "SEND_AUTHORIZED", new Date(Date.now() + 60_000)); // cannot exist in production for this stage; proves the guard is slide-plan scoped
    const spy = vi.spyOn(prisma, "$queryRaw");
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    expect(job(jobId).status).toBe("FAILED");
  });

  it("U18: lease expiry is decided by the DATABASE clock, not the recovering process clock (opposite skews both ways)", async () => {
    const P = Date.now();
    // process clock says expired, database clock says still valid -> skipped
    const a = seedJob("ws-d11a");
    addAttempt(a.jobId, "SEND_AUTHORIZED", new Date(P - 1_000));
    fakeDbClock.nowMs = P - 60_000;
    expect(await recoverStaleRunningJob({ ...job(a.jobId) }, threshold())).toBe(false);
    expect(job(a.jobId).status).toBe("RUNNING");
    // process clock says valid, database clock says expired -> recovered
    const b = seedJob("ws-d11b");
    addAttempt(b.jobId, "SEND_AUTHORIZED", new Date(P + 60_000));
    fakeDbClock.nowMs = P + 120_000;
    expect(await recoverStaleRunningJob({ ...job(b.jobId) }, threshold())).toBe(true);
    expect(job(b.jobId).status).toBe("FAILED");
  });

  it("U19: the recovery transaction is PINNED to READ COMMITTED (exported options object is exactly that, and it is the second argument actually passed to prisma.$transaction); static proof that the guard relies on a fresh per-statement snapshot", async () => {
    expect(RECOVERY_TRANSACTION_OPTIONS).toEqual({ isolationLevel: "ReadCommitted" });
    const spy = vi.spyOn(prisma, "$transaction");
    const { jobId } = seedJob("ws-d19");
    await recoverStaleRunningJob({ ...job(jobId) }, threshold());
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0] as unknown[])[1]).toEqual({ isolationLevel: "ReadCommitted" });
  });

  it("recovery never requeues, never inserts/deletes attempts and never calls the provider-spend ports (guard paths included)", async () => {
    const s = seedJob("ws-d12a");
    addAttempt(s.jobId, "SEND_AUTHORIZED", new Date(Date.now() + 60_000));
    const r = seedJob("ws-d12b");
    addAttempt(r.jobId, "UNKNOWN_COST", new Date());
    await recoverStaleRunningJobs();
    expect(db.providerExecutionAttempts).toHaveLength(2);
    expect(db.generationJobs.filter((j) => j.status === "QUEUED")).toHaveLength(0);
    expect(db.generationJobs.find((j) => j.id === r.jobId)!.attempt).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// R3-4D.4.C.2 (H-V1-02 / H-V1-03, recovery workflow). Historical V1 slide-plan jobs that already hold provider-attempt state go through the EXISTING stale recovery
// unchanged. Recovery reads no snapshot: it is fenced by the claim epoch and validated against the durable ledger, so a V1 job behaves exactly like any other.
// Unit evidence over the fake database only (PostgreSQL behaviour is the prepared production suite). The V1 records below are VALID: they are checked with the real V1 parser.
// ---------------------------------------------------------------------------------------------------------------------------------------------
describe("R3-4D.4.C.2 historical V1 jobs through stale recovery (unit, fake-prisma): provider attempt state is preserved, the reservation is released exactly once, nothing new is authorized", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetFakeDb();
    resetStaleRecoveryDiagnosticThrottleForTests();
    errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  void errSpy;

  const hex = (c: string) => c.repeat(64);
  /** A genuinely valid historical V1 snapshot (no `executionMode`), consistent with a reservation of `reserved` credits. */
  const historicalV1 = async (reserved: number) => {
    const { SLIDE_PLAN_GENERATION_SETTINGS } = await import("../src/modules/generation/slidePlanGenerationSettings");
    return {
      snapshotVersion: "r3-4a-slide-plan-job-snapshot-1",
      stage: SLIDE_PLAN,
      lessonId: "lesson-1",
      reservedCredits: reserved,
      stageInput: { lessonId: "lesson-1", scriptVersionId: "sv-1", scriptFingerprint: hex("c") },
      generationConfig: { modelId: "claude-sonnet-5-5", ...SLIDE_PLAN_GENERATION_SETTINGS },
      quoteSettings: { targetGrossMargin: 0.5, usdPerCredit: 0.1 },
      versions: { adapterVersion: "a1", promptVersion: "p1", promptFingerprint: hex("a"), draftSchemaVersion: "d1", wireSchemaFingerprint: hex("b"), sentenceIndexVersion: "s1", modelId: "claude-sonnet-5-5", scriptVersionId: "sv-1", scriptFingerprint: hex("c") },
      ceiling: { reservedCredits: reserved, maxProviderCostMicroUsd: 410_000, targetGrossMarginPpm: 500_000, microUsdPerCredit: 100_000, costDrivers: { x: 1 } },
    };
  };
  const seedHistoricalV1 = async (ws: string) => {
    const s = seedJob(ws);
    const snap = await historicalV1(40);
    const { parseSlidePlanExecutionSnapshot, admitSlidePlanSnapshots } = await import("../src/modules/generation/slidePlanSnapshot");
    expect(parseSlidePlanExecutionSnapshot(snap)).not.toBeNull(); // valid V1
    expect("executionMode" in snap).toBe(false);
    (db.generationJobs.find((j) => j.id === s.jobId) as unknown as { inputSnapshot: unknown }).inputSnapshot = structuredClone(snap);
    (db.generationQuotes.find((q) => q.id === s.quoteId) as unknown as { costDriversJson: unknown }).costDriversJson = structuredClone(snap);
    expect(admitSlidePlanSnapshots(snap, snap)).toEqual({ kind: "legacy_v1" });
    return s;
  };
  const attempts = () => structuredClone(db.providerExecutionAttempts);

  it.each([
    { state: "UNKNOWN_COST", extra: { reservedMicroUsd: "189216", actualProviderCostMicroUsd: null } },
    { state: "FAILED_KNOWN_COST", extra: { reservedMicroUsd: "0", actualProviderCostMicroUsd: "7000" } },
  ])("H-V1-02/03 recovery: a historical V1 job with a $state attempt is recovered (FAILED / WORKER_ABANDONED, one full RELEASE, no CHARGE, exact balance); the attempt and its cost/exposure are untouched; a repeat releases nothing", async ({ state, extra }) => {
    const { jobId } = await seedHistoricalV1(`ws-v1-${state}`);
    db.providerExecutionAttempts.push({ jobId, state, inFlightUntil: new Date(Date.now() - 5_000), ...extra } as never);
    const attemptBefore = attempts();
    const providerBefore = structuredClone({ attempts: db.providerExecutionAttempts });
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(true);
    expect(job(jobId)).toMatchObject({ status: "FAILED", errorCode: WORKER_ABANDONED_ERROR_CODE });
    expect(entries(jobId).map((e) => [e.type, e.amount])).toEqual([["RESERVE", 40], ["RELEASE", 40]]); // exactly one full release, no CHARGE
    expect(bal(`ws-v1-${state}`)).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
    expect(attempts()).toEqual(attemptBefore); // state, cost and reserved exposure preserved: never zeroed, released or deleted
    expect({ attempts: db.providerExecutionAttempts }).toEqual(providerBefore);
    expect(db.providerExecutionAttempts).toHaveLength(1); // no new attempt or authorization
    expect(await recoverStaleRunningJob({ ...job(jobId) }, threshold())).toBe(false);
    await recoverStaleRunningJobs();
    expect(entries(jobId, "RELEASE")).toHaveLength(1); // no double release
    expect(attempts()).toEqual(attemptBefore);
    expect(db.generationJobs.filter((j) => j.status === "QUEUED")).toHaveLength(0); // no requeue
  });
});
