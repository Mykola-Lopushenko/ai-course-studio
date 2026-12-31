import { describe, expect, it } from "vitest";
import { expectedChargeCredits, parseFixtureAvailableAdjustment, verifyFinancialState, type VerificationInput, type VerificationOptions } from "../scripts/lib/slidePlanFinancialVerification";

/**
 * R3-4C.6B.1. Offline tests of the PURE financial verifier (no database). The negative controls prove the verifier DETECTS corrupted state, which is the
 * safe substitute for mutating a real database. Dataset: opening 1000 credits; J1 SUCCEEDED (reserve 64, cost 90,001 uUSD -> 31 credits, release 33);
 * J2 FAILED (reserve 64, fully released, attempt UNKNOWN_COST keeps provider exposure); J3 RUNNING (reserve 10, declared outstanding).
 */
type Mut = { -readonly [K in keyof VerificationInput]: VerificationInput[K] extends readonly (infer U)[] ? U[] : VerificationInput[K] };
const base = (): Mut => ({
  workspaceIds: ["W1"],
  ledger: [
    { id: "l1", workspaceId: "W1", type: "RESERVE", amount: 64, jobId: "J1", quoteId: "Q1" },
    { id: "l2", workspaceId: "W1", type: "CHARGE", amount: 31, jobId: "J1", quoteId: "Q1" },
    { id: "l3", workspaceId: "W1", type: "RELEASE", amount: 33, jobId: "J1", quoteId: "Q1" },
    { id: "l4", workspaceId: "W1", type: "RESERVE", amount: 64, jobId: "J2", quoteId: "Q2" },
    { id: "l5", workspaceId: "W1", type: "RELEASE", amount: 64, jobId: "J2", quoteId: "Q2" },
    { id: "l6", workspaceId: "W1", type: "RESERVE", amount: 10, jobId: "J3", quoteId: "Q3" },
  ],
  balances: [{ workspaceId: "W1", availableCredits: 1000 - 64 + 33 - 64 + 64 - 10, reservedCredits: 10 }],
  jobs: [
    { id: "J1", stage: "slide_plan", status: "SUCCEEDED", quoteId: "Q1", actualCreditsUsed: 31, userId: "U1", courseWorkspaceId: "W1", quoteWorkspaceId: "W1", quoteEstimatedCredits: 64, snapshotReservedCredits: 64, snapshotPpm: 400000, snapshotMicroUsdPerCredit: 10000, publishedPlanCount: 1 },
    { id: "J2", stage: "slide_plan", status: "FAILED", quoteId: "Q2", actualCreditsUsed: null, userId: "U1", courseWorkspaceId: "W1", quoteWorkspaceId: "W1", quoteEstimatedCredits: 64, snapshotReservedCredits: 64, snapshotPpm: 400000, snapshotMicroUsdPerCredit: 10000, publishedPlanCount: 0 },
    { id: "J3", stage: "slide_plan", status: "RUNNING", quoteId: "Q3", actualCreditsUsed: null, userId: "U1", courseWorkspaceId: "W1", quoteWorkspaceId: "W1", quoteEstimatedCredits: 10, snapshotReservedCredits: 10, snapshotPpm: 400000, snapshotMicroUsdPerCredit: 10000, publishedPlanCount: 0 },
  ],
  attempts: [
    { id: "A1", jobId: "J1", workspaceId: "W1", userId: "U1", state: "COMPLETED_KNOWN_COST", ceilingMicroUsd: 378432n, costMicroUsd: 180001n, globalDayKey: "2026-11-28", userDayKey: "2026-11-28", userMonthKey: "2026-11" },
    { id: "A2", jobId: "J2", workspaceId: "W1", userId: "U1", state: "UNKNOWN_COST", ceilingMicroUsd: 378432n, costMicroUsd: null, globalDayKey: "2026-11-28", userDayKey: "2026-11-28", userMonthKey: "2026-11" },
  ],
  counters: [
    { scope: "GLOBAL_DAILY_SPEND", scopeKey: "platform", periodKey: "2026-11-28", reservedMicroUsd: 378432n, settledMicroUsd: 180001n },
    { scope: "USER_DAILY_SPEND", scopeKey: "U1", periodKey: "2026-11-28", reservedMicroUsd: 378432n, settledMicroUsd: 180001n },
    { scope: "USER_MONTHLY_SPEND", scopeKey: "U1", periodKey: "2026-11", reservedMicroUsd: 378432n, settledMicroUsd: 180001n },
    { scope: "GLOBAL_DAILY_FAILED_COST", scopeKey: "platform", periodKey: "2026-11-28", reservedMicroUsd: 378432n, settledMicroUsd: 0n },
  ],
});
const OPTS: VerificationOptions = { openingAvailableCredits: 1000, expectOutstandingJobIds: ["J3"] };
const codes = (i: VerificationInput, o: VerificationOptions = OPTS) => verifyFinancialState(i, o).anomalies.map((a) => a.code).sort();
const clone = (): Mut => structuredClone(base());

describe("R3-4C.6B.1 financial verifier: a consistent state is verified and exceptions are reported individually", () => {
  it("passes, with the opening balance and the outstanding job reported as explicit exceptions", () => {
    const r = verifyFinancialState(base(), OPTS);
    expect(r.anomalies).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.exceptions.map((e) => e.kind).sort()).toEqual(["OPENING_BALANCE", "OUTSTANDING_EXPECTED"]);
    expect(r.stats).toMatchObject({ ledgerEntries: 6, jobs: 3, attempts: 2, counters: 4, expectedProviderCounters: 4 });
  });
  it("is strict by default: without the declared opening balance and outstanding job, the same state is NOT accepted", () => {
    const c = codes(base(), {});
    expect(c).toContain("AVAILABLE_MISMATCH");
    expect(c).toContain("NONTERMINAL_OUTSTANDING_UNEXPECTED");
  });
});

describe("R3-4C.6B.1 negative controls (the verifier must DETECT each corruption)", () => {
  it("an incorrect stored AVAILABLE balance", () => { const i = clone(); i.balances[0]!.availableCredits += 1; expect(codes(i)).toEqual(["AVAILABLE_MISMATCH"]); });
  it("an incorrect stored RESERVED balance", () => { const i = clone(); i.balances[0]!.reservedCredits += 1; expect(codes(i)).toEqual(["RESERVED_MISMATCH"]); });
  it("negative stored balances", () => { const i = clone(); i.balances[0]!.availableCredits = -1; expect(codes(i)).toContain("NEGATIVE_STORED_AVAILABLE"); });
  it("a missing required reservation", () => { const i = clone(); i.ledger = i.ledger.filter((l) => l.id !== "l1"); expect(codes(i)).toContain("MISSING_RESERVATION"); });
  it("a missing balance record for a workspace with history", () => { const i = clone(); i.balances = []; expect(codes(i)).toContain("MISSING_BALANCE"); });
  it("a balance with no financial history other than the declared opening", () => { const i = clone(); i.workspaceIds.push("W2"); i.balances.push({ workspaceId: "W2", availableCredits: 5, reservedCredits: 0 }); expect(codes(i)).toContain("BALANCE_WITHOUT_HISTORY"); });
  it("unsupported ledger types are never ignored (REFUND, ADJUSTMENT, EXPIRATION)", () => {
    for (const type of ["REFUND", "ADJUSTMENT", "EXPIRATION"]) { const i = clone(); i.ledger.push({ id: "x", workspaceId: "W1", type, amount: 1, jobId: null, quoteId: null }); expect(codes(i)).toContain("UNSUPPORTED_LEDGER_TYPE"); }
  });
  it("a duplicate RESERVE, CHARGE and RELEASE", () => {
    const i = clone(); i.ledger.push({ id: "d1", workspaceId: "W1", type: "RESERVE", amount: 64, jobId: "J1", quoteId: "Q1" }, { id: "d2", workspaceId: "W1", type: "CHARGE", amount: 0, jobId: "J1", quoteId: "Q1" }, { id: "d3", workspaceId: "W1", type: "RELEASE", amount: 1, jobId: "J1", quoteId: "Q1" });
    const c = codes(i); for (const k of ["DUPLICATE_RESERVE", "DUPLICATE_CHARGE", "DUPLICATE_RELEASE"]) expect(c).toContain(k);
  });
  it("a customer charge above the original reservation", () => { const i = clone(); i.ledger.find((l) => l.id === "l2")!.amount = 70; expect(codes(i)).toContain("CHARGE_ABOVE_RESERVATION"); });
  it("a negative amount", () => { const i = clone(); i.ledger.find((l) => l.id === "l3")!.amount = -3; expect(codes(i)).toContain("NEGATIVE_AMOUNT"); });
  it("a failed job that was charged, and a failed job whose reservation was not released", () => {
    const i = clone(); i.ledger.push({ id: "c9", workspaceId: "W1", type: "CHARGE", amount: 5, jobId: "J2", quoteId: "Q2" }); expect(codes(i)).toContain("FAILED_JOB_CHARGED");
    const j = clone(); j.ledger = j.ledger.filter((l) => l.id !== "l5"); expect(codes(j)).toContain("FAILED_RESERVATION_NOT_RELEASED");
  });
  it("a successful job with no CHARGE, a wrong actualCreditsUsed, a missing RELEASE and a wrong plan count", () => {
    const a = clone(); a.ledger = a.ledger.filter((l) => l.id !== "l2"); expect(codes(a)).toContain("SUCCESS_CHARGE_COUNT");
    const b = clone(); b.jobs[0]!.actualCreditsUsed = 30; expect(codes(b)).toContain("ACTUAL_CREDITS_MISMATCH");
    const c = clone(); c.ledger = c.ledger.filter((l) => l.id !== "l3"); expect(codes(c)).toContain("SUCCESS_MISSING_RELEASE");
    const d = clone(); d.jobs[0]!.publishedPlanCount = 2; expect(codes(d)).toContain("PUBLISHED_PLAN_COUNT");
  });
  it("a charge that disagrees with the independent conversion of the durable provider cost under the frozen snapshot", () => {
    const i = clone(); i.ledger.find((l) => l.id === "l2")!.amount = 32; i.ledger.find((l) => l.id === "l3")!.amount = 32; i.jobs[0]!.actualCreditsUsed = 32;
    expect(codes(i)).toContain("CHARGE_MISMATCH_VS_PROVIDER_COST");
  });
  it("a cross-workspace ledger entry and a wrong quote on an entry", () => {
    const i = clone(); i.workspaceIds.push("W2"); i.ledger.find((l) => l.id === "l2")!.workspaceId = "W2"; expect(codes(i)).toContain("CROSS_WORKSPACE_ENTRY");
    const j = clone(); j.ledger.find((l) => l.id === "l2")!.quoteId = "QX"; expect(codes(j)).toContain("ENTRY_QUOTE_MISMATCH");
  });
  it("a non-terminal reservation that was not declared, and a declared one that was settled", () => {
    expect(codes(base(), { openingAvailableCredits: 1000 })).toContain("NONTERMINAL_OUTSTANDING_UNEXPECTED");
    const i = clone(); i.jobs[2]!.status = "RUNNING"; i.ledger.push({ id: "c8", workspaceId: "W1", type: "RELEASE", amount: 10, jobId: "J3", quoteId: "Q3" }); i.balances[0]!.availableCredits += 10; i.balances[0]!.reservedCredits -= 10;
    expect(codes(i)).toContain("EXPECTED_OUTSTANDING_SETTLED");
  });
  it("an unreserved job is accepted ONLY when declared, and then reported individually", () => {
    const i = clone(); i.jobs.push({ ...i.jobs[2]!, id: "J4", quoteId: "Q4" });
    expect(codes(i)).toContain("MISSING_RESERVATION");
    const r = verifyFinancialState(i, { ...OPTS, allowUnreservedJobIds: ["J4"] });
    expect(r.anomalies).toEqual([]); expect(r.exceptions.some((e) => e.kind === "UNRESERVED_JOB_ALLOWED" && e.subject.startsWith("J4"))).toBe(true);
  });
  it("provider counters: a wrong amount, a missing counter and an unexpected counter (customer credits are untouched)", () => {
    const a = clone(); a.counters[0]!.settledMicroUsd += 1n; expect(codes(a)).toEqual(["COUNTER_AMOUNT_MISMATCH"]);
    const b = clone(); b.counters = b.counters.filter((c) => c.scope !== "USER_MONTHLY_SPEND"); expect(codes(b)).toEqual(["MISSING_COUNTER"]);
    const c = clone(); c.counters.push({ scope: "USER_DAILY_SPEND", scopeKey: "U9", periodKey: "2026-11-28", reservedMicroUsd: 5n, settledMicroUsd: 0n }); expect(codes(c)).toEqual(["UNEXPECTED_COUNTER"]);
    const d = clone(); d.counters.push({ scope: "USER_DAILY_SPEND", scopeKey: "U9", periodKey: "2026-11-28", reservedMicroUsd: 0n, settledMicroUsd: 0n }); expect(codes(d)).toEqual([]); // a released 0/0 row is not a discrepancy
  });
  it("a known-cost attempt without a cost, and a SUCCEEDED job without a provider attempt", () => {
    const a = clone(); a.attempts[0]!.costMicroUsd = null; expect(codes(a)).toContain("KNOWN_STATE_WITHOUT_COST");
    const b = clone(); b.attempts = b.attempts.filter((x) => x.jobId !== "J1"); b.counters = []; expect(codes(b)).toContain("SUCCESS_WITHOUT_PROVIDER_ATTEMPT");
  });
});

describe("R3-4C.6B.1 independent conversion reference", () => {
  it("matches the documented boundaries (exact integers, zero stays zero, capped at the reservation)", () => {
    expect(expectedChargeCredits(0n, 400000, 10000, 64)).toBe(0n);
    expect(expectedChargeCredits(180000n, 400000, 10000, 64)).toBe(30n);
    expect(expectedChargeCredits(180001n, 400000, 10000, 64)).toBe(31n);
    expect(expectedChargeCredits(378432n, 400000, 10000, 64)).toBe(64n);
    expect(expectedChargeCredits(10_000_000n, 400000, 10000, 64)).toBe(64n);
    expect(expectedChargeCredits(1n, 400000, 10000, 64)).toBe(1n);
    expect(expectedChargeCredits(1n, 1_000_000, 10000, 64)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// R3-4C.6B.2: explicitly declared, workspace-specific, TEST-FIXTURE-ONLY available-balance adjustments (e.g. PG-B2 sets availableCredits = 0 directly after the
// reservation, which creates no ledger entry). Strict by default; never inferred; every other check still applies to the adjusted workspace.
// ---------------------------------------------------------------------------------------------------------------------------------------------------
/** W2 (opening 1000): J5 SUCCEEDED, reserve 64, provider cost 400,000 uUSD (-> 67 credits, capped at 64), no RELEASE; the suite then set available = 0 directly (-936). */
const withB2 = (): Mut => {
  const i = clone();
  i.workspaceIds.push("W2");
  i.ledger.push({ id: "m1", workspaceId: "W2", type: "RESERVE", amount: 64, jobId: "J5", quoteId: "Q5" }, { id: "m2", workspaceId: "W2", type: "CHARGE", amount: 64, jobId: "J5", quoteId: "Q5" });
  i.balances.push({ workspaceId: "W2", availableCredits: 0, reservedCredits: 0 });
  i.jobs.push({ id: "J5", stage: "slide_plan", status: "SUCCEEDED", quoteId: "Q5", actualCreditsUsed: 64, userId: "U1", courseWorkspaceId: "W2", quoteWorkspaceId: "W2", quoteEstimatedCredits: 64, snapshotReservedCredits: 64, snapshotPpm: 400000, snapshotMicroUsdPerCredit: 10000, publishedPlanCount: 1 });
  i.attempts.push({ id: "A5", jobId: "J5", workspaceId: "W2", userId: "U1", state: "COMPLETED_KNOWN_COST", ceilingMicroUsd: 378432n, costMicroUsd: 400000n, globalDayKey: "2026-11-28", userDayKey: "2026-11-28", userMonthKey: "2026-11" });
  for (const c of i.counters) if (c.scope !== "GLOBAL_DAILY_FAILED_COST") c.settledMicroUsd += 400000n;
  return i;
};
const ADJ = { workspaceId: "W2", deltaCredits: -936, reason: "PG-B2 direct availableCredits = 0" };
const optsWith = (...a: Array<{ workspaceId: string; deltaCredits: number; reason: string }>): VerificationOptions => ({ ...OPTS, fixtureAvailableAdjustments: a });

describe("R3-4C.6B.2 fixture available-balance adjustments", () => {
  it("1+2. the correct declared negative adjustment passes; the SAME fixture without it fails (strict by default)", () => {
    expect(codes(withB2(), optsWith(ADJ))).toEqual([]);
    expect(codes(withB2())).toEqual(["AVAILABLE_MISMATCH"]);
  });
  it("3. an adjustment that is off by one credit still fails", () => {
    expect(codes(withB2(), optsWith({ ...ADJ, deltaCredits: -935 }))).toEqual(["AVAILABLE_MISMATCH"]);
    expect(codes(withB2(), optsWith({ ...ADJ, deltaCredits: -937 }))).toContain("AVAILABLE_MISMATCH"); // also reconstructs a negative balance (-1), reported separately
  });
  it("4. adjusting one workspace does not affect another workspace", () => {
    const i = withB2(); i.balances[0]!.availableCredits += 1; // W1 is now wrong
    const r = verifyFinancialState(i, optsWith(ADJ));
    expect(r.anomalies.map((a) => `${a.code}:${a.subject}`)).toEqual(["AVAILABLE_MISMATCH:W1"]);
  });
  it("5. several distinct workspace adjustments are reconstructed independently", () => {
    const i = withB2();
    i.workspaceIds.push("W3"); i.balances.push({ workspaceId: "W3", availableCredits: 1000 - 7, reservedCredits: 0 });
    expect(codes(i, optsWith(ADJ, { workspaceId: "W3", deltaCredits: -7, reason: "second fixture" }))).toEqual([]);
    expect(codes(i, optsWith(ADJ, { workspaceId: "W3", deltaCredits: -8, reason: "second fixture" }))).toContain("AVAILABLE_MISMATCH"); // W3 has no history, so it is also flagged as such
  });
  it("6. a duplicate declaration for one workspace is rejected", () => { expect(() => verifyFinancialState(withB2(), optsWith(ADJ, { ...ADJ, deltaCredits: -1 }))).toThrow(RangeError); });
  it("7. an unknown workspace id is rejected", () => { expect(() => verifyFinancialState(withB2(), optsWith({ ...ADJ, workspaceId: "NOPE" }))).toThrow(RangeError); });
  it("8. a workspace without a balance record is rejected", () => {
    const i = withB2(); i.workspaceIds.push("W4");
    expect(() => verifyFinancialState(i, optsWith({ workspaceId: "W4", deltaCredits: -1, reason: "x" }))).toThrow(RangeError);
  });
  it("9. an empty workspace id or an empty reason is rejected", () => {
    expect(() => verifyFinancialState(withB2(), optsWith({ ...ADJ, workspaceId: "" }))).toThrow(RangeError);
    expect(() => verifyFinancialState(withB2(), optsWith({ ...ADJ, reason: "" }))).toThrow(RangeError);
    expect(() => verifyFinancialState(withB2(), optsWith({ ...ADJ, reason: "   " }))).toThrow(RangeError);
  });
  it("10. zero, fractional, non-finite and unsafe amounts are rejected", () => {
    for (const d of [0, -0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, -(2 ** 53), Number.MAX_SAFE_INTEGER + 2])
      expect(() => verifyFinancialState(withB2(), optsWith({ ...ADJ, deltaCredits: d })), String(d)).toThrow(RangeError);
  });
  it("11. a valid adjustment cannot conceal a RESERVED balance discrepancy", () => {
    const i = withB2(); i.balances[1]!.reservedCredits = 1;
    expect(codes(i, optsWith(ADJ))).toEqual(["RESERVED_MISMATCH"]);
  });
  it("12. a valid adjustment cannot conceal a duplicate or an incorrect CHARGE", () => {
    const a = withB2(); a.ledger.push({ id: "m3", workspaceId: "W2", type: "CHARGE", amount: 0, jobId: "J5", quoteId: "Q5" });
    const ca = codes(a, optsWith(ADJ)); expect(ca).toContain("DUPLICATE_CHARGE"); expect(ca).toContain("SUCCESS_CHARGE_COUNT");
    const b = withB2(); b.ledger.find((l) => l.id === "m2")!.amount = 63; b.jobs[3]!.actualCreditsUsed = 63; b.balances[1]!.reservedCredits = 0;
    const cb = codes(b, optsWith({ ...ADJ })); expect(cb).toContain("CHARGE_MISMATCH_VS_PROVIDER_COST");
  });
  it("13. a valid adjustment cannot conceal a provider counter mismatch", () => {
    const i = withB2(); i.counters[0]!.settledMicroUsd += 1n;
    expect(codes(i, optsWith(ADJ))).toEqual(["COUNTER_AMOUNT_MISMATCH"]);
  });
  it("14. every declared adjustment is reported individually with workspace, signed amount and reason (distinct from the opening balance)", () => {
    const r = verifyFinancialState(withB2(), optsWith(ADJ));
    const e = r.exceptions.filter((x) => x.kind === "FIXTURE_AVAILABLE_ADJUSTMENT");
    expect(e).toHaveLength(1);
    expect(e[0]!.subject).toBe("W2"); expect(e[0]!.detail).toContain("-936"); expect(e[0]!.detail).toContain("PG-B2 direct availableCredits = 0"); expect(e[0]!.detail).toContain("not a ledger event");
    expect(r.exceptions.some((x) => x.kind === "OPENING_BALANCE")).toBe(true);
    expect(verifyFinancialState(withB2(), { ...OPTS, fixtureAvailableAdjustments: [] }).exceptions.some((x) => x.kind === "FIXTURE_AVAILABLE_ADJUSTMENT")).toBe(false);
  });
  it("15. CLI declaration parsing: the documented syntax is accepted (the reason may contain ':') and every malformed declaration is rejected", () => {
    expect(parseFixtureAvailableAdjustment("cmx11v2z000nlfowpjg9ebzva:-9999936:PG-B2")).toEqual({ workspaceId: "cmx11v2z000nlfowpjg9ebzva", deltaCredits: -9999936, reason: "PG-B2" });
    expect(parseFixtureAvailableAdjustment("W:5:why: because")).toEqual({ workspaceId: "W", deltaCredits: 5, reason: "why: because" });
    for (const bad of [undefined, "", "W", "W:5", "W:5:", "W:5:  ", ":5:r", "W::r", "W:abc:r", "W:1.5:r", "W:0:r", "W:-0:r", "W:+5:r", "W:05:r", "W:1e3:r", "W:9007199254740992:r", "W:-9007199254740993:r", " :5:r"])
      expect(() => parseFixtureAvailableAdjustment(bad as never), String(bad)).toThrow(RangeError);
  });
});
