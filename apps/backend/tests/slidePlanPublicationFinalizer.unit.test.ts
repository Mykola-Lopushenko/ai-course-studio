import { describe, expect, it } from "vitest";
import { createSlidePlanPublicationFinalizer, derivePublicationBounds, splitRemainingBudget, type PublicationDiagnostic } from "../src/modules/generation/slidePlanPublicationFinalizer";
import type { AttemptSettlementView } from "../src/modules/providerSpend/providerSpend.service";

/**
 * R3-4C.5B.4: the publication finalizer's verification-and-settlement transaction and its ONE shared persistence budget (exact option assertions).
 * The response, the reader and the database are recording fakes; the real evidence lifecycle is covered in providerSpend.rollbackWitness.unit.test.ts and
 * slidePlanSendCoordinator.unit.test.ts, and the real locking in the (prepared, not run) PostgreSQL suite.
 */
const FP = "a".repeat(64);
const IDENT = { attemptId: "att-1", jobId: "job-1", authorizationFingerprint: FP };
const JOB = { id: "job-1", lockedBy: "worker-1", claimedAt: new Date(1_700_000_000_000) };
const EXP = { usage: { inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, actualCostMicroUsd: "9000" };
const view = (over: Partial<AttemptSettlementView> = {}): AttemptSettlementView => ({
  ...IDENT, state: "SEND_AUTHORIZED", actualCostMicroUsd: null, inputTokens: null, outputTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null,
  errorCategory: null, httpStatus: null, reconciliationSource: null, ...over,
});
const committedView = view({ state: "COMPLETED_KNOWN_COST", actualCostMicroUsd: "9000", inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 });

function rig(o: { verdict?: "NONE" | "ACCEPTED" | "REJECTED"; job?: any; planCount?: number; view?: AttemptSettlementView | null; witnessThrows?: boolean; txThrows?: boolean; settleThrows?: boolean; lockedReadMissing?: boolean } = {}) {
  let mono = 1_000;
  const log = { txOptions: [] as unknown[], calls: [] as string[], diag: [] as PublicationDiagnostic[], witnessArgs: [] as unknown[], reads: 0 };
  const db = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>, opts: unknown) => {
      log.txOptions.push(opts);
      if (o.txThrows) throw new Error("tx failed");
      return fn({ tx: true });
    },
  };
  const response = {
    verdictState: () => o.verdict ?? "ACCEPTED",
    settleAcceptedInTransaction: async () => { log.calls.push("accepted"); },
    settleRejectedInTransaction: async () => { log.calls.push("rejected"); if (o.settleThrows) throw new Error("settle failed"); },
    supersedeAndSettleRejectedInTransaction: async (_tx: unknown, w: unknown) => { log.calls.push("supersede"); log.witnessArgs.push(w); if (o.settleThrows) throw new Error("settle failed"); },
    finalizeCommitted: () => { log.calls.push("finalize"); return true; },
    resolveAndConfirm: async () => ({ confirmed: true as const, state: "FAILED_KNOWN_COST" as const, report: { ok: true as const, status: "APPLIED" as const } }),
  };
  const reader = {
    readAttemptSettlement: async () => { log.reads++; return view(); },
    ...(o.lockedReadMissing ? {} : { readAttemptSettlementLocked: async () => { log.reads++; return o.view === undefined ? view() : o.view; } }),
  };
  const f = createSlidePlanPublicationFinalizer({
    db: db as never, job: JOB, response: response as never, expectation: EXP, identity: IDENT, reader: reader as never,
    timings: { persistenceBudgetMs: 10_000, lockTimeoutMs: 1_000 }, monotonicNowMs: () => mono,
    readWitness: async () => { if (o.witnessThrows) throw new Error("unreadable"); return { job: o.job === undefined ? { status: "RUNNING", lockedBy: "worker-1", claimedAt: JOB.claimedAt } : o.job, planCount: o.planCount ?? 0 }; },
    onDiagnostic: (c) => log.diag.push(c),
  });
  return { f, log, setMono: (v: number) => { mono = v; } };
}

describe("verified rollback: ONE locked transaction verifies and settles", () => {
  it("F1. rolled back after tentative ACCEPTED: a witness is minted and passed to the superseding settlement INSIDE the verification transaction; FAILED settles once", async () => {
    const r = rig(); r.f.begin();
    expect(await r.f.afterTransactionError()).toBe("NOT_PUBLISHED");
    expect(r.log.calls).toEqual(["supersede"]);
    expect(r.log.witnessArgs).toHaveLength(1);
    expect(typeof r.log.witnessArgs[0]).toBe("object");
    expect(r.log.txOptions).toHaveLength(1);
    expect(r.log.diag).toEqual(["rollback-confirmed"]);
    expect(r.log.reads).toBe(1);
  });
  it("F2. rolled back BEFORE any evidence existed (verdict NONE): the REJECTED settlement runs in the same transaction; no witness is minted", async () => {
    const r = rig({ verdict: "NONE" }); r.f.begin();
    expect(await r.f.afterTransactionError()).toBe("NOT_PUBLISHED");
    expect(r.log.calls).toEqual(["rejected"]);
    expect(r.log.witnessArgs).toEqual([]);
  });
  it("F3. committed (job SUCCEEDED with the same claim, one plan, matching COMPLETED view): COMMITTED, the evidence is finalized, NOTHING is settled; repeating changes nothing", async () => {
    const r = rig({ job: { status: "SUCCEEDED", lockedBy: "worker-1", claimedAt: JOB.claimedAt }, planCount: 1, view: committedView }); r.f.begin();
    expect(await r.f.afterTransactionError()).toBe("COMMITTED");
    expect(await r.f.afterTransactionError()).toBe("COMMITTED");
    expect(r.log.calls).toEqual(["finalize", "finalize"]);
    expect(r.log.diag).toEqual(["committed-confirmed", "committed-confirmed"]);
  });
  it("F4. conflicting pictures settle NOTHING: sweeper UNKNOWN_COST, SUCCEEDED job without a plan, plan without SUCCEEDED, other claim, wrong identity, missing attempt", async () => {
    const cases: Array<Parameters<typeof rig>[0]> = [
      { view: view({ state: "UNKNOWN_COST" }) },
      { job: { status: "SUCCEEDED", lockedBy: "worker-1", claimedAt: JOB.claimedAt }, planCount: 0 },
      { planCount: 1 },
      { job: { status: "SUCCEEDED", lockedBy: "worker-2", claimedAt: JOB.claimedAt }, planCount: 1, view: committedView },
      { view: view({ jobId: "other" }) },
      { view: null }, { job: null }, { planCount: -1 },
      { view: view({ state: "FAILED_KNOWN_COST" }) },
    ];
    for (const c of cases) {
      const r = rig(c); r.f.begin();
      expect(await r.f.afterTransactionError(), JSON.stringify(c)).toBe("NOT_PUBLISHED");
      expect(r.log.calls, JSON.stringify(c)).toEqual([]);
      expect(r.log.diag, JSON.stringify(c)).toEqual(["outcome-conflict"]);
    }
  });
  it("F5. unreadable witness, a failed transaction, a failed settlement and a missing locked read settle nothing and never throw", async () => {
    for (const c of [{ witnessThrows: true }, { txThrows: true }, { settleThrows: true }, { lockedReadMissing: true }] as const) {
      const r = rig(c); r.f.begin();
      expect(await r.f.afterTransactionError(), JSON.stringify(c)).toBe("NOT_PUBLISHED");
      expect(r.log.calls.filter((x) => x === "finalize"), JSON.stringify(c)).toEqual([]);
    }
  });
  it("F6. a response whose verdict is already REJECTED (or otherwise consumed) is never settled again", async () => {
    const r = rig({ verdict: "REJECTED" }); r.f.begin();
    expect(await r.f.afterTransactionError()).toBe("NOT_PUBLISHED");
    expect(r.log.calls).toEqual([]);
    expect(r.log.diag).toEqual(["evidence-consumed"]);
  });
});

describe("ONE shared persistence deadline (10,000 ms)", () => {
  it("F7. the publication transaction bounds are derived from the budget: maxWait 1000, timeout 4000", () => {
    expect(derivePublicationBounds(10_000)).toEqual({ maxWaitMs: 1_000, timeoutMs: 4_000 });
    const r = rig();
    expect(r.f.begin()).toEqual({ maxWaitMs: 1_000, timeoutMs: 4_000 });
  });
  it("F8. the deadline starts at begin() (BEFORE the publication transaction is acquired): time spent acquiring and executing it is NOT given back to the verification", async () => {
    const r = rig(); r.f.begin(); r.setMono(1_000 + 6_250); // acquisition + execution consumed 6,250 ms
    await r.f.afterTransactionError();
    expect(r.log.txOptions).toEqual([{ timeout: 3_375, maxWait: 375 }]); // 3,750 ms remain: maxWait + timeout = 3,750 exactly (never a fresh budget, never a sum above the remainder)
  });
  it("F9. the remaining budget is floored to whole milliseconds, then split so that maxWait + timeout never exceeds it", async () => {
    const r = rig(); r.f.begin(); r.setMono(1_000 + 9_500.4);
    await r.f.afterTransactionError();
    expect(r.log.txOptions).toEqual([{ timeout: 450, maxWait: 49 }]); // 499 whole ms remain
  });
  it("F12. deterministic boundary table: for every remaining budget that may start a transaction the options are positive integers, maxWait + timeout <= remaining, lockTimeout in [1, timeout]", async () => {
    const table: Array<[number, { timeout: number; maxWait: number }]> = [
      [5_000, { timeout: 4_500, maxWait: 500 }], [1_000, { timeout: 900, maxWait: 100 }], [999, { timeout: 900, maxWait: 99 }], [2, { timeout: 1, maxWait: 1 }], [2.9, { timeout: 1, maxWait: 1 }],
      [10_000, { timeout: 9_000, maxWait: 1_000 }],
    ];
    for (const [rem, want] of table) {
      const r = rig(); r.f.begin(); r.setMono(1_000 + (10_000 - rem));
      await r.f.afterTransactionError();
      expect(r.log.txOptions, String(rem)).toEqual([want]);
      expect(want.maxWait + want.timeout, String(rem)).toBeLessThanOrEqual(Math.floor(rem));
      expect(r.log.calls, String(rem)).toEqual(["supersede"]);
    }
  });
  it("F13. remaining budgets of 1 ms, 0 ms, a fraction below 1 ms and invalid values start NO transaction, supersede NO evidence, settle NOTHING and retain the exposure", async () => {
    for (const rem of [1, 1.9, 0.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY * -1]) {
      const r = rig(); r.f.begin(); r.setMono(1_000 + (10_000 - rem));
      expect(await r.f.afterTransactionError(), String(rem)).toBe("NOT_PUBLISHED");
      expect(r.log.txOptions, String(rem)).toEqual([]);
      expect(r.log.calls, String(rem)).toEqual([]);
      expect(r.log.witnessArgs, String(rem)).toEqual([]);
      expect(r.log.diag, String(rem)).toEqual(["budget-exhausted"]);
    }
  });
  it("F14. splitRemainingBudget property: for EVERY whole remainder 2..12000 and lock timeout 100..4000, maxWait + timeout <= remainder, both >= 1, 1 <= lock <= timeout; below 2 ms or invalid: null", () => {
    for (let w = 2; w <= 12_000; w++) for (const lock of [100, 1_000, 4_000]) {
      const b = splitRemainingBudget(w, 10_000, lock)!;
      expect(b).not.toBeNull();
      expect(Number.isSafeInteger(b.maxWaitMs) && Number.isSafeInteger(b.timeoutMs) && Number.isSafeInteger(b.lockTimeoutMs)).toBe(true);
      expect(b.maxWaitMs).toBeGreaterThanOrEqual(1);
      expect(b.timeoutMs).toBeGreaterThanOrEqual(1);
      expect(b.maxWaitMs + b.timeoutMs).toBeLessThanOrEqual(w);
      expect(b.maxWaitMs).toBeLessThanOrEqual(1_000);
      expect(b.lockTimeoutMs).toBeGreaterThanOrEqual(1);
      expect(b.lockTimeoutMs).toBeLessThanOrEqual(b.timeoutMs);
    }
    for (const bad of [1, 1.99, 0, -3, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "5000" as unknown as number, undefined as unknown as number]) expect(splitRemainingBudget(bad, 10_000, 1_000)).toBeNull();
    expect(splitRemainingBudget(2, 10_000, 4_000)).toEqual({ timeoutMs: 1, maxWaitMs: 1, lockTimeoutMs: 1 }); // never 0: a zero lock timeout would DISABLE it
  });
  it("F10. insufficient budget starts NO transaction: exactly 0 ms, less than 1 ms, past the deadline, backward clock, non-finite clock", async () => {
    for (const elapsed of [10_000, 9_999.5, 10_001, 9_999, -5, Number.NaN]) {
      const r = rig(); r.f.begin(); r.setMono(1_000 + elapsed);
      expect(await r.f.afterTransactionError(), String(elapsed)).toBe("NOT_PUBLISHED");
      expect(r.log.txOptions, String(elapsed)).toEqual([]);
      expect(r.log.calls, String(elapsed)).toEqual([]);
      expect(r.log.diag, String(elapsed)).toEqual(["budget-exhausted"]);
    }
  });
  it("F11. exhaustion DURING the verification (the clock jumps past the deadline while the locked reads run) rolls it back: nothing is settled", async () => {
    const g = rigWith(() => 12_000); // the witness read moves the clock past the whole budget
    g.f.begin();
    expect(await g.f.afterTransactionError()).toBe("NOT_PUBLISHED");
    expect(g.log.calls).toEqual([]);
    expect(g.log.diag).toContain("budget-exhausted");
  });
});

describe("exhaustion immediately before the evidence would be superseded", () => {
  it("F15. less than 1 ms left after the locked reads: no witness, no supersession, no settlement, exposure retained", async () => {
    const g = rigWith(() => 9_999.5);
    g.f.begin();
    expect(await g.f.afterTransactionError()).toBe("NOT_PUBLISHED");
    expect(g.log.calls).toEqual([]);
    expect(g.log.diag).toContain("budget-exhausted");
  });
});

/** Same rig, but the witness read moves the monotonic clock to `jump()` (simulating a slow lock acquisition inside the transaction). */
function rigWith(jump: () => number) {
  let mono = 1_000;
  const log = { calls: [] as string[], diag: [] as PublicationDiagnostic[] };
  const f = createSlidePlanPublicationFinalizer({
    db: { $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) } as never, job: JOB,
    response: { verdictState: () => "ACCEPTED", settleAcceptedInTransaction: async () => {}, settleRejectedInTransaction: async () => { log.calls.push("rejected"); }, supersedeAndSettleRejectedInTransaction: async () => { log.calls.push("supersede"); }, finalizeCommitted: () => true, resolveAndConfirm: async () => ({ confirmed: true }) } as never,
    expectation: EXP, identity: IDENT,
    reader: { readAttemptSettlement: async () => view(), readAttemptSettlementLocked: async () => view() } as never,
    timings: { persistenceBudgetMs: 10_000, lockTimeoutMs: 1_000 }, monotonicNowMs: () => mono,
    readWitness: async () => { mono = jump() + 1_000; return { job: { status: "RUNNING", lockedBy: "worker-1", claimedAt: JOB.claimedAt }, planCount: 0 }; },
    onDiagnostic: (c) => log.diag.push(c),
  });
  return { f, log, setMono: (v: number) => { mono = v; } };
}
