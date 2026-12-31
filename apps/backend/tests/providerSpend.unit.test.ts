import { describe, expect, it } from "vitest";
import {
  PROVIDER_SPEND_APPROVED_DEFAULTS,
  ProviderSpendConfigError,
  providerSpendConfigFingerprint,
  providerSpendConfigSnapshot,
  validateProviderSpendConfig,
} from "../src/modules/providerSpend/providerSpend.config";
import {
  daysInMonth,
  deriveUtcAccountingPeriods,
  evaluateOwnershipWindow,
  isLeapYear,
  isValidDayKey,
  isValidMonthKey,
  remainingOwnershipWindowMs,
  requiredSendWindowMs,
} from "../src/modules/providerSpend/providerSpend.time";
import {
  ATTEMPT_STATES,
  COUNTER_SCOPES_IN_LOCK_ORDER,
  compareCounters,
  counterContribution,
  evaluateAdmission,
  isLegalTransition,
  reconstructExpectedCounters,
  transitionDelta,
  type AttemptAccountingRow,
  type CounterAmounts,
  type CounterScope,
} from "../src/modules/providerSpend/providerSpend.accounting";
import { calculateActualCost } from "../src/lib/slides/planner/budgetGuard";
import {
  takeProviderSendTicketIssuer,
  isTicketClaimFor,
  genuineClaimState,
  TicketClaimStateError,
  normalizeFirstSettlement,
  normalizeReconciliation,
  validateOutcomeMetadata,
  takeSealedEvidenceRegistrar,
  type SealedKnownCostEvidence,
  type TicketBinding,
  type TicketClaim,
} from "../src/modules/providerSpend/providerSpend.evidence";
import {
  FROZEN_PRICING_VERSION,
  PG_BIGINT_MAX,
  buildFrozenTokenPricing,
  parseFrozenTokenPricing,
  priceUsageWithFrozenPricing,
  type FrozenTokenPricing,
} from "../src/modules/providerSpend/providerSpend.pricing";
import { frozenRatesFromVerifiedModel } from "../src/modules/providerSpend/slidePlanSpendBindings";
import { canonicalStringify, toJsonSafe } from "../src/modules/providerSpend/providerSpend.serialize";
import { validatePricingSnapshot } from "../src/modules/providerSpend/providerSpend.service";

const cfg = () => ({
  limits: {
    perJobCeilingMicroUsd: 500_000n,
    globalDailyMicroUsd: 10_000_000n,
    userDailyMicroUsd: 2_000_000n,
    userMonthlyMicroUsd: 20_000_000n,
    globalDailyFailedCostMicroUsd: 2_000_000n,
    maxConcurrentSends: 2,
  },
  timings: {
    wholeCallDeadlineMs: 120_000,
    persistenceBudgetMs: 10_000,
    safetyMarginMs: 30_000,
    preflightBudgetMs: 30_000,
    staleJobTimeoutMs: 600_000,
    lockTimeoutMs: 1_000,
  },
});
const mut = (f: (c: any) => void) => {
  const c: any = cfg();
  f(c);
  return c;
};
const zeroCounters = (): Record<CounterScope, CounterAmounts> => ({
  GLOBAL_DAILY_SPEND: { reserved: 0n, settled: 0n },
  USER_DAILY_SPEND: { reserved: 0n, settled: 0n },
  USER_MONTHLY_SPEND: { reserved: 0n, settled: 0n },
  GLOBAL_DAILY_FAILED_COST: { reserved: 0n, settled: 0n },
});

describe("config validation", () => {
  it("accepts the approved values and freezes the result", () => {
    const c = validateProviderSpendConfig(cfg());
    expect(c.limits.perJobCeilingMicroUsd).toBe(500_000n);
    expect(Object.isFrozen(c)).toBe(true);
  });
  it("documented defaults validate WITHOUT any caller-supplied gate key (the gate is fixed by the stage binding)", () => {
    expect(() => validateProviderSpendConfig({ ...PROVIDER_SPEND_APPROVED_DEFAULTS })).not.toThrow();
    expect(JSON.stringify(providerSpendConfigSnapshot(validateProviderSpendConfig({ ...PROVIDER_SPEND_APPROVED_DEFAULTS })))).not.toContain("gateKey");
  });
  it("the approved lock timeout is 1000 ms and is an explicit required setting", () => {
    expect(PROVIDER_SPEND_APPROVED_DEFAULTS.timings.lockTimeoutMs).toBe(1_000);
    expect(validateProviderSpendConfig(cfg()).timings.lockTimeoutMs).toBe(1_000);
    expect(() => validateProviderSpendConfig(mut((c) => delete c.timings.lockTimeoutMs))).toThrow(ProviderSpendConfigError);
    expect(() => validateProviderSpendConfig(mut((c) => (c.timings.lockTimeoutMs = undefined)))).toThrow(ProviderSpendConfigError);
  });
  it.each([0, -1, 99, 4001, 1.5, NaN, "1000", null])("rejects invalid lock timeout %s", (v) => {
    expect(() => validateProviderSpendConfig(mut((c) => (c.timings.lockTimeoutMs = v)))).toThrow(ProviderSpendConfigError);
  });
  it.each([undefined, null, 1, "x", []])("rejects a non-object config %#", (v) => {
    expect(() => validateProviderSpendConfig(v)).toThrow(ProviderSpendConfigError);
  });
  it("fails closed on missing limits and timings", () => {
    expect(() => validateProviderSpendConfig({})).toThrow(ProviderSpendConfigError);
  });
  it.each([0, -1, 1.5, NaN, Infinity, "5", null, 0n, -5n])("rejects invalid money %s", (v) => {
    expect(() => validateProviderSpendConfig(mut((c) => (c.limits.userDailyMicroUsd = v)))).toThrow(ProviderSpendConfigError);
  });
  it("rejects unsafe-integer numbers but accepts bigint", () => {
    expect(() => validateProviderSpendConfig(mut((c) => (c.limits.globalDailyMicroUsd = 2 ** 60)))).toThrow();
    expect(() => validateProviderSpendConfig(mut((c) => (c.limits.globalDailyMicroUsd = 2n ** 60n)))).not.toThrow();
  });
  it("rejects inconsistent limits (per-job above user daily)", () => {
    expect(() => validateProviderSpendConfig(mut((c) => (c.limits.perJobCeilingMicroUsd = 4_000_000n)))).toThrow();
  });
  it("rejects a stale timeout not larger than the send window plus preflight", () => {
    expect(() => validateProviderSpendConfig(mut((c) => (c.timings.staleJobTimeoutMs = 150_000)))).toThrow();
  });
  it.each([0, 1.5, 1001])("rejects in-flight cap %s", (v) => {
    expect(() => validateProviderSpendConfig(mut((c) => (c.limits.maxConcurrentSends = v)))).toThrow();
  });
  /** Runs the validator and returns the error; FAILS the test if the invalid configuration unexpectedly succeeds. */
  const rejected = (make: () => unknown): ProviderSpendConfigError => {
    try {
      validateProviderSpendConfig(make());
    } catch (e) {
      if (e instanceof ProviderSpendConfigError) return e;
      throw e;
    }
    throw new Error("invalid configuration was unexpectedly accepted");
  };
  it("rejected() itself fails when a valid configuration is accepted (the helper cannot pass vacuously)", () => {
    expect(() => rejected(() => cfg())).toThrow("unexpectedly accepted");
  });
  describe("individual-field errors name exactly the offending field and never a value", () => {
    it.each([
      ["limits.perJobCeilingMicroUsd", (c: any) => (c.limits.perJobCeilingMicroUsd = -987654321)],
      ["limits.globalDailyMicroUsd", (c: any) => (c.limits.globalDailyMicroUsd = -987654321)],
      ["limits.userDailyMicroUsd", (c: any) => (c.limits.userDailyMicroUsd = -987654321)],
      ["limits.userMonthlyMicroUsd", (c: any) => (c.limits.userMonthlyMicroUsd = -987654321)],
      ["limits.globalDailyFailedCostMicroUsd", (c: any) => (c.limits.globalDailyFailedCostMicroUsd = -987654321)],
      ["limits.maxConcurrentSends", (c: any) => (c.limits.maxConcurrentSends = 987654321)],
      ["timings.wholeCallDeadlineMs", (c: any) => (c.timings.wholeCallDeadlineMs = -987654321)],
      ["timings.persistenceBudgetMs", (c: any) => (c.timings.persistenceBudgetMs = -987654321)],
      ["timings.safetyMarginMs", (c: any) => (c.timings.safetyMarginMs = -987654321)],
      ["timings.preflightBudgetMs", (c: any) => (c.timings.preflightBudgetMs = -987654321)],
      ["timings.staleJobTimeoutMs", (c: any) => (c.timings.staleJobTimeoutMs = -987654321)],
      ["timings.lockTimeoutMs", (c: any) => (c.timings.lockTimeoutMs = 987654321)],
    ])("%s", (field, apply) => {
      const e = rejected(() => mut(apply));
      expect(e.fields).toEqual([field]);
      expect(e.message).toContain(field);
      expect(e.message).not.toContain("987654321");
      expect(JSON.stringify(e.fields)).not.toContain("987654321");
    });
    it("a string secret in a numeric field is neither echoed in the message nor in the fields", () => {
      const e = rejected(() => mut((c) => (c.limits.userDailyMicroUsd = "s3cr3t-value-4242")));
      expect(e.fields).toEqual(["limits.userDailyMicroUsd"]);
      expect(`${e.message}${JSON.stringify(e.fields)}`).not.toMatch(/s3cr3t|4242/);
    });
    it("several bad fields are all named, in validation order, still without values", () => {
      const e = rejected(() => mut((c) => { c.limits.userDailyMicroUsd = -111111111; c.timings.lockTimeoutMs = 222222222; c.limits.maxConcurrentSends = 0; }));
      expect(e.fields).toEqual(["limits.userDailyMicroUsd", "limits.maxConcurrentSends", "timings.lockTimeoutMs"]);
      expect(`${e.message}${JSON.stringify(e.fields)}`).not.toMatch(/111111111|222222222/);
    });
    it("missing sections are named as sections", () => {
      expect(rejected(() => ({})).fields).toEqual(expect.arrayContaining(["limits", "timings"]));
      expect(rejected(() => null).fields).toEqual(["config"]);
    });
  });
  describe("cross-field consistency errors are reported as relations between named fields", () => {
    // The original assertion used userDailyMicroUsd = 123456789, which is a VALID positive amount for that field but exceeds
    // userMonthlyMicroUsd (20,000,000), so the validator correctly reported the RELATION, not the single field.
    it("userDaily above userMonthly (the original fixture) is a relation error, with the values absent", () => {
      const e = rejected(() => mut((c) => (c.limits.userDailyMicroUsd = 123456789)));
      expect(e.fields).toEqual(["limits.userDailyMicroUsd>userMonthly", "limits.userDailyMicroUsd>globalDaily"]);
      expect(`${e.message}${JSON.stringify(e.fields)}`).not.toContain("123456789");
    });
    it("the same userDaily value is accepted once the related limits are consistent (so the earlier failure was the relation)", () => {
      const c = validateProviderSpendConfig(mut((x) => { x.limits.userDailyMicroUsd = 123456789; x.limits.userMonthlyMicroUsd = 200_000_000; x.limits.globalDailyMicroUsd = 300_000_000; }));
      expect(c.limits.userDailyMicroUsd).toBe(123456789n);
    });
    it.each([
      ["limits.perJobCeilingMicroUsd>userDaily", (c: any) => { c.limits.perJobCeilingMicroUsd = 4_000_000n; c.limits.globalDailyFailedCostMicroUsd = 5_000_000n; }],
      ["limits.perJobCeilingMicroUsd>failedCost", (c: any) => { c.limits.globalDailyFailedCostMicroUsd = 400_000n; }],
      ["limits.userDailyMicroUsd>userMonthly", (c: any) => { c.limits.userMonthlyMicroUsd = 1_500_000n; }],
      ["limits.userDailyMicroUsd>globalDaily", (c: any) => { c.limits.globalDailyMicroUsd = 1_500_000n; c.limits.userMonthlyMicroUsd = 20_000_000n; }],
      ["limits.failedCost>globalDaily", (c: any) => { c.limits.globalDailyFailedCostMicroUsd = 25_000_000n; }],
      ["timings.staleJobTimeoutMs<=window+preflight", (c: any) => { c.timings.staleJobTimeoutMs = 150_000; }],
    ])("reports %s", (rel, apply) => {
      const e = rejected(() => mut(apply));
      expect(e.fields).toContain(rel);
    });
    it("cross-field checks run only after every individual field is valid", () => {
      const e = rejected(() => mut((c) => { c.limits.userDailyMicroUsd = -1; c.limits.userMonthlyMicroUsd = 1; }));
      expect(e.fields).toEqual(["limits.userDailyMicroUsd"]);
    });
  });
  it("snapshot serializes money as strings and fingerprint is stable", () => {
    const c = validateProviderSpendConfig(cfg());
    const s = providerSpendConfigSnapshot(c);
    expect(() => JSON.stringify(s)).not.toThrow();
    expect(providerSpendConfigFingerprint(c)).toBe(providerSpendConfigFingerprint(validateProviderSpendConfig(cfg())));
    expect(providerSpendConfigFingerprint(c)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("UTC periods", () => {
  it("derives day and month from UTC regardless of host zone", () => {
    const p = deriveUtcAccountingPeriods(new Date("2026-11-24T23:59:59.999Z"));
    expect(p.globalDayKey).toBe("2026-11-24");
    expect(p.userMonthKey).toBe("2026-11");
  });
  it("rolls over at UTC midnight and month end", () => {
    expect(deriveUtcAccountingPeriods(new Date("2026-11-25T00:00:00.000Z")).globalDayKey).toBe("2026-11-25");
    const p = deriveUtcAccountingPeriods(new Date("2026-12-01T00:00:00.000Z"));
    expect([p.globalDayKey, p.userMonthKey]).toEqual(["2026-12-01", "2026-12"]);
    expect(deriveUtcAccountingPeriods(new Date("2026-12-31T23:59:59.999Z")).userMonthKey).toBe("2026-12");
  });
  it("leap years", () => {
    expect([2000, 2024, 2028].every(isLeapYear)).toBe(true);
    expect([1900, 2100, 2026].some(isLeapYear)).toBe(false);
    expect(isValidDayKey("2028-02-29")).toBe(true);
    expect(isValidDayKey("2000-02-29")).toBe(true);
    expect(isValidDayKey("2100-02-29")).toBe(false);
    expect(isValidDayKey("2026-02-29")).toBe(false);
  });
  it("month lengths", () => {
    expect([1, 3, 5, 7, 8, 10, 12].every((m) => daysInMonth(2026, m) === 31)).toBe(true);
    expect([4, 6, 9, 11].every((m) => daysInMonth(2026, m) === 30)).toBe(true);
    expect(isValidDayKey("2026-04-31")).toBe(false);
    expect(isValidDayKey("2026-04-30")).toBe(true);
    expect(isValidDayKey("2026-13-01")).toBe(false);
    expect(isValidDayKey("2026-00-10")).toBe(false);
    expect(isValidDayKey("2026-01-00")).toBe(false);
    expect(isValidDayKey("2026-1-01")).toBe(false);
    expect(isValidDayKey(20261124)).toBe(false);
  });
  it("month keys", () => {
    expect(isValidMonthKey("2026-12")).toBe(true);
    expect(isValidMonthKey("2026-13")).toBe(false);
    expect(isValidMonthKey("2026-00")).toBe(false);
    expect(isValidMonthKey("2026-12-01")).toBe(false);
  });
});

describe("ownership window", () => {
  const t = cfg().timings;
  it("required window = deadline + persistence + margin", () => {
    expect(requiredSendWindowMs(t)).toBe(160_000);
  });
  it("remaining = claimedAt + stale - now", () => {
    expect(remainingOwnershipWindowMs(1_000, 301_000, 600_000)).toBe(300_000);
    expect(remainingOwnershipWindowMs(1_000, 700_000, 600_000)).toBeLessThan(0);
  });
  it("boundary: exactly sufficient passes, one ms less fails", () => {
    const claimed = 0;
    const exact = 600_000 - 160_000;
    expect(evaluateOwnershipWindow(claimed, exact, 600_000, t).sufficient).toBe(true);
    expect(evaluateOwnershipWindow(claimed, exact + 1, 600_000, t).sufficient).toBe(false);
  });
});

describe("admission limits", () => {
  const limits = validateProviderSpendConfig(cfg()).limits;
  const run = (counters: Record<CounterScope, CounterAmounts>, c = 500_000n, inFlight = 0) =>
    evaluateAdmission({ limits, ceilingMicroUsd: c, counters, inFlight });
  it("allows when empty", () => expect(run(zeroCounters())).toBeNull());
  it("per-job ceiling", () => expect(run(zeroCounters(), 500_001n)?.code).toBe("PER_JOB_CEILING_EXCEEDED"));
  it("global daily: exact fit allowed, one over denied (reserved+settled)", () => {
    const c = zeroCounters();
    c.GLOBAL_DAILY_SPEND = { reserved: 5_000_000n, settled: 4_500_000n };
    expect(run(c)).toBeNull();
    c.GLOBAL_DAILY_SPEND = { reserved: 5_000_000n, settled: 4_500_001n };
    expect(run(c)?.code).toBe("GLOBAL_DAILY_LIMIT");
  });
  it("user daily", () => {
    const c = zeroCounters();
    c.USER_DAILY_SPEND = { reserved: 0n, settled: 1_500_001n };
    expect(run(c)?.code).toBe("USER_DAILY_LIMIT");
  });
  it("user monthly", () => {
    const c = zeroCounters();
    c.USER_MONTHLY_SPEND = { reserved: 19_500_001n, settled: 0n };
    expect(run(c)?.code).toBe("USER_MONTHLY_LIMIT");
  });
  it("failed-cost budget is reserved before the send", () => {
    const c = zeroCounters();
    c.GLOBAL_DAILY_FAILED_COST = { reserved: 1_500_001n, settled: 0n };
    expect(run(c)?.code).toBe("FAILED_COST_LIMIT");
  });
  it("in-flight cap", () => {
    expect(run(zeroCounters(), 1n, 1)).toBeNull();
    expect(run(zeroCounters(), 1n, 2)?.code).toBe("IN_FLIGHT_CAP");
  });
  it("earlier overruns (settled above ceiling) reduce later headroom", () => {
    const c = zeroCounters();
    c.USER_DAILY_SPEND = { reserved: 0n, settled: 1_600_000n };
    expect(run(c)?.code).toBe("USER_DAILY_LIMIT");
  });
});

describe("state to counter matrix and transitions", () => {
  const ceil = 500_000n;
  it("unresolved states reserve the ceiling in every scope", () => {
    for (const s of ["SEND_AUTHORIZED", "UNKNOWN_COST"] as const)
      for (const sc of COUNTER_SCOPES_IN_LOCK_ORDER) expect(counterContribution(sc, s, ceil, null)).toEqual({ reserved: ceil, settled: 0n });
  });
  it("completed settles in spend scopes only", () => {
    expect(counterContribution("USER_DAILY_SPEND", "COMPLETED_KNOWN_COST", ceil, 123n)).toEqual({ reserved: 0n, settled: 123n });
    expect(counterContribution("GLOBAL_DAILY_FAILED_COST", "COMPLETED_KNOWN_COST", ceil, 123n)).toEqual({ reserved: 0n, settled: 0n });
  });
  it("failed settles in every scope including failed-cost", () => {
    for (const sc of COUNTER_SCOPES_IN_LOCK_ORDER) expect(counterContribution(sc, "FAILED_KNOWN_COST", ceil, 77n)).toEqual({ reserved: 0n, settled: 77n });
  });
  it("proven-not-sent releases everything", () => {
    for (const sc of COUNTER_SCOPES_IN_LOCK_ORDER) expect(counterContribution(sc, "PROVEN_NOT_SENT", ceil, 0n)).toEqual({ reserved: 0n, settled: 0n });
  });
  it("known zero is accepted, unknown (null) cost is rejected for known states", () => {
    expect(counterContribution("USER_DAILY_SPEND", "COMPLETED_KNOWN_COST", ceil, 0n)).toEqual({ reserved: 0n, settled: 0n });
    expect(() => counterContribution("USER_DAILY_SPEND", "COMPLETED_KNOWN_COST", ceil, null)).toThrow();
    expect(() => counterContribution("USER_DAILY_SPEND", "FAILED_KNOWN_COST", ceil, -1n)).toThrow();
  });
  it("legal transition matrix", () => {
    const legal = new Set([
      "SEND_AUTHORIZED>COMPLETED_KNOWN_COST", "SEND_AUTHORIZED>FAILED_KNOWN_COST", "SEND_AUTHORIZED>UNKNOWN_COST", "SEND_AUTHORIZED>PROVEN_NOT_SENT",
      "UNKNOWN_COST>COMPLETED_KNOWN_COST", "UNKNOWN_COST>FAILED_KNOWN_COST", "UNKNOWN_COST>PROVEN_NOT_SENT",
    ]);
    for (const a of ATTEMPT_STATES) for (const b of ATTEMPT_STATES) expect(isLegalTransition(a, b)).toBe(legal.has(`${a}>${b}`));
  });
  it("overrun: actual above ceiling is preserved, delta can be positive", () => {
    const d = transitionDelta("USER_DAILY_SPEND", "SEND_AUTHORIZED", "COMPLETED_KNOWN_COST", ceil, 700_000n);
    expect(d).toEqual({ reserved: -ceil, settled: 700_000n });
  });
  it("delta nets to contribution(to)-contribution(from) and illegal transitions throw", () => {
    expect(transitionDelta("GLOBAL_DAILY_FAILED_COST", "UNKNOWN_COST", "PROVEN_NOT_SENT", ceil, 0n)).toEqual({ reserved: -ceil, settled: 0n });
    expect(() => transitionDelta("USER_DAILY_SPEND", "COMPLETED_KNOWN_COST", "UNKNOWN_COST", ceil, null)).toThrow();
    expect(() => transitionDelta("USER_DAILY_SPEND", "PROVEN_NOT_SENT", "FAILED_KNOWN_COST", ceil, 1n)).toThrow();
  });
});

describe("reconstruction and comparison", () => {
  const row = (o: Partial<AttemptAccountingRow>): AttemptAccountingRow => ({
    state: "SEND_AUTHORIZED", ceilingMicroUsd: 500_000n, actualCostMicroUsd: null, userId: "u1",
    globalDayKey: "2026-11-24", userDayKey: "2026-11-24", userMonthKey: "2026-11", ...o,
  });
  const rows = [
    row({}),
    row({ state: "COMPLETED_KNOWN_COST", actualCostMicroUsd: 120_000n }),
    row({ state: "FAILED_KNOWN_COST", actualCostMicroUsd: 30_000n, userId: "u2" }),
    row({ state: "UNKNOWN_COST", globalDayKey: "2026-11-25", userDayKey: "2026-11-25" }),
    row({ state: "PROVEN_NOT_SENT", actualCostMicroUsd: 0n }),
    row({ state: "COMPLETED_KNOWN_COST", actualCostMicroUsd: 900_000n }),
    row({ state: "COMPLETED_KNOWN_COST", actualCostMicroUsd: 0n }),
  ];
  const expected = reconstructExpectedCounters(rows);
  const find = (sc: string, key: string, p: string) => expected.find((e) => e.scope === sc && e.scopeKey === key && e.periodKey === p);
  it("is deterministic and order independent", () => {
    expect(reconstructExpectedCounters([...rows].reverse())).toEqual(expected);
  });
  it("sums per scope and period with overruns and known zero", () => {
    expect(find("GLOBAL_DAILY_SPEND", "platform", "2026-11-24")).toMatchObject({ reserved: 500_000n, settled: 120_000n + 30_000n + 900_000n });
    expect(find("GLOBAL_DAILY_SPEND", "platform", "2026-11-25")).toMatchObject({ reserved: 500_000n, settled: 0n });
    expect(find("GLOBAL_DAILY_FAILED_COST", "platform", "2026-11-24")).toMatchObject({ reserved: 500_000n, settled: 30_000n });
    expect(find("USER_MONTHLY_SPEND", "u1", "2026-11")).toMatchObject({ reserved: 1_000_000n, settled: 1_020_000n });
    expect(find("USER_DAILY_SPEND", "u2", "2026-11-24")).toMatchObject({ reserved: 0n, settled: 30_000n });
  });
  it("no discrepancy when actual matches", () => {
    expect(compareCounters(expected, expected.map((e) => ({ ...e })))).toEqual([]);
  });
  it("detects missing, unexpected and mismatched counters", () => {
    const act = expected.map((e) => ({ ...e }));
    const missing = act.shift()!;
    act[0] = { ...act[0]!, settled: act[0]!.settled + 1n };
    act.push({ scope: "USER_DAILY_SPEND", scopeKey: "ghost", periodKey: "2026-11-24", reserved: 5n, settled: 0n });
    const kinds = compareCounters(expected, act).map((d) => d.kind).sort();
    expect(kinds).toEqual(["AMOUNT_MISMATCH", "MISSING_COUNTER", "UNEXPECTED_COUNTER"]);
    expect(missing).toBeDefined();
  });
  it("a zero actual row with no expected exposure is not a discrepancy", () => {
    expect(compareCounters([], [{ scope: "USER_DAILY_SPEND", scopeKey: "u9", periodKey: "2026-11-24", reserved: 0n, settled: 0n }])).toEqual([]);
  });
  it("handles values beyond Number.MAX_SAFE_INTEGER exactly", () => {
    const big = 2n ** 62n;
    const e = reconstructExpectedCounters([row({ state: "COMPLETED_KNOWN_COST", actualCostMicroUsd: big }), row({ state: "COMPLETED_KNOWN_COST", actualCostMicroUsd: 1n })]);
    expect(e.find((x) => x.scope === "USER_DAILY_SPEND")!.settled).toBe(big + 1n);
  });
});

const FP = "a".repeat(64);
const FP2 = "b".repeat(64);
const bind = (attemptId = "a1", jobId = "j1", authorizationFingerprint = FP): TicketBinding => ({ attemptId, jobId, authorizationFingerprint });
/** R3-4C.4C: the ticket issuer is a take-once capability; this test module takes it (the service is not loaded here). */
const issueTicket = takeProviderSendTicketIssuer();
const TIMING = { sendAuthorizedAt: "2026-11-25T10:00:00.000", inFlightUntil: "2026-11-25T10:02:40.000" };
const issueProviderSendTicket = (b: TicketBinding) => issueTicket(b, TIMING);
/** R3-4C.4B helpers: genuine claims obtained only through ticket.claim(). */
const claimed = (b: TicketBinding = bind()) => issueProviderSendTicket(b).claim(b)!;
const invokedClaim = (b: TicketBinding = bind()) => { const c = claimed(b); c.markInvoked(); return c; };
const abandonedClaim = (b: TicketBinding = bind()) => { const c = claimed(b); c.abandon(); return c; };
/**
 * R3-4C.4C.1 FIXTURE STRATEGY: known-cost settlement now needs SEALED evidence. This offline test file holds its own (TEST-class) registrar,
 * granted by caller identity because the file lives under `tests/`; production modules cannot obtain it. The evidence carries exactly the
 * usage the old tests passed raw, so every pricing, rounding, semantics and rejection case keeps its coverage; only the way the usage reaches
 * the normaliser changed. Evidence is one-per-claim, so each distinct usage uses a fresh genuine INVOKED claim.
 */
const registrar = takeSealedEvidenceRegistrar();
const known = (outcome: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST", u: unknown = undefined, c: TicketClaim = invokedClaim(), extra: Record<string, unknown> = {}) => {
  const evidence = registrar({ claim: c, settlement: outcome, usage: u === undefined ? usage : u, ...(outcome === "FAILED_KNOWN_COST" ? { errorCategory: "provider-error" } : {}), ...extra } as any);
  return { outcome, claim: c, evidence: evidence as SealedKnownCostEvidence };
};
const MODEL = "claude-sonnet-5-5";
const quoteFacts = { maxProviderCostMicroUsd: "500000", targetGrossMarginPpm: "600000", microUsdPerCredit: "10000", reservedCredits: "50" };
function pricingWith(over: Partial<Record<string, string>> = {}): FrozenTokenPricing {
  const base = frozenRatesFromVerifiedModel(MODEL)!;
  const p = buildFrozenTokenPricing({ provider: "anthropic", modelId: MODEL, rates: { ...base.rates, ...over } as any, quote: quoteFacts, sources: base.sources, lastVerified: base.lastVerified });
  if (!p) throw new Error("fixture pricing must build");
  return p;
}
const PRICING = pricingWith();
const usage = { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const ceilDiv = (t: bigint, r: bigint) => (t * r + 999_999n) / 1_000_000n;

describe("frozen pricing snapshot (D-C2.1)", () => {
  it("verified-model rates are the approved claude-sonnet-5-5 rates, as decimal strings", () => {
    const r = frozenRatesFromVerifiedModel(MODEL)!.rates;
    expect(r).toEqual({ inputMicroUsdPerMTok: "2000000", outputMicroUsdPerMTok: "10000000", cacheWriteMicroUsdPerMTok: "4000000", cacheReadMicroUsdPerMTok: "100000" });
    expect(frozenRatesFromVerifiedModel("unknown-model")).toBeNull();
  });
  it("the snapshot carries version, rounding, ALL token rates and the quote facts, and round-trips through the strict parser", () => {
    expect(PRICING.pricingVersion).toBe(FROZEN_PRICING_VERSION);
    expect(parseFrozenTokenPricing(JSON.parse(JSON.stringify(PRICING)), { provider: "anthropic", modelId: MODEL })).toEqual(PRICING);
    expect(Object.keys(PRICING.rates).sort()).toEqual(["cacheReadMicroUsdPerMTok", "cacheWriteMicroUsdPerMTok", "inputMicroUsdPerMTok", "outputMicroUsdPerMTok"]);
    expect(PRICING.quote).toEqual(quoteFacts);
  });
  it("the same snapshot and usage always give the same cost (deterministic ceil-per-dimension-then-sum, BigInt)", () => {
    const u = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1 };
    const a = priceUsageWithFrozenPricing(PRICING, u)!;
    expect(priceUsageWithFrozenPricing(PRICING, u)!.actualCostMicroUsd).toBe(a.actualCostMicroUsd);
    expect(a.actualCostMicroUsd).toBe(ceilDiv(1n, 2_000_000n) + ceilDiv(1n, 10_000_000n) + ceilDiv(1n, 4_000_000n) + ceilDiv(1n, 100_000n));
    expect(a.actualCostMicroUsd).toBe(2n + 10n + 4n + 1n); // each non-zero dimension rounds UP to at least 1 micro-USD
    expect(typeof a.actualCostMicroUsd).toBe("bigint");
  });
  it("cache usage is priced with the cache rates", () => {
    const u = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 2_000_000 };
    expect(priceUsageWithFrozenPricing(PRICING, u)!.actualCostMicroUsd).toBe(4_000_000n + 200_000n);
  });
  it("different rates produce different costs", () => {
    const cheaper = pricingWith({ outputMicroUsdPerMTok: "5000000" });
    expect(priceUsageWithFrozenPricing(cheaper, usage)!.actualCostMicroUsd).toBeLessThan(priceUsageWithFrozenPricing(PRICING, usage)!.actualCostMicroUsd);
  });
  it("a later change to the current pricing table cannot change a stored snapshot's cost", () => {
    const stored = JSON.parse(JSON.stringify(PRICING));
    const before = priceUsageWithFrozenPricing(parseFrozenTokenPricing(stored)!, usage)!.actualCostMicroUsd;
    const changedTable = pricingWith({ inputMicroUsdPerMTok: "9999999" }); // "the table changed"
    expect(priceUsageWithFrozenPricing(changedTable, usage)!.actualCostMicroUsd).not.toBe(before);
    expect(priceUsageWithFrozenPricing(parseFrozenTokenPricing(stored)!, usage)!.actualCostMicroUsd).toBe(before); // settlement and late reconciliation use the stored snapshot
  });
  it("known zero usage is a known zero cost; missing usage is NOT zero", () => {
    expect(priceUsageWithFrozenPricing(PRICING, { input_tokens: 0, output_tokens: 0 })!.actualCostMicroUsd).toBe(0n);
    for (const bad of [undefined, null, {}, { input_tokens: 1 }, { output_tokens: 1 }, "x", []]) expect(priceUsageWithFrozenPricing(PRICING, bad)).toBeNull();
  });
  // ---- usage semantics -------------------------------------------------------------------------------------------------
  // input_tokens and output_tokens are REQUIRED, strictly validated non-negative integers. The two CACHE counts are OPTIONAL:
  // the installed @anthropic-ai/sdk (0.40.1, `Usage`) types them `number | null`, docs/ai-providers.md captures them "when
  // present", and the existing approved `calculateActualCost` applies `?? 0` to them. So absent, undefined and null all mean
  // "no cache usage" (0) for those two fields ONLY. Any present non-null value must be a valid integer; an invalid cache count
  // is rejected, never read as zero.
  const INVALID_COUNTS: Array<[string, unknown]> = [
    ["negative", -1], ["fractional", 1.5], ["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity],
    ["above PG INTEGER", 2_147_483_648], ["unsafe integer", Number.MAX_SAFE_INTEGER + 2], ["numeric string", "5"], ["empty string", ""],
    ["boolean", true], ["object", {}], ["array", []], ["bigint", 5n],
  ];
  const REQ = ["input_tokens", "output_tokens"] as const;
  const CACHE = ["cache_creation_input_tokens", "cache_read_input_tokens"] as const;
  const withField = (field: string, v: unknown, absent = false) => {
    const u: Record<string, unknown> = { input_tokens: 1, output_tokens: 1 };
    if (absent) delete u[field];
    else u[field] = v;
    return u;
  };
  describe.each(REQ)("required token field %s", (field) => {
    it.each(INVALID_COUNTS)("rejects %s", (_n, v) => {
      expect(priceUsageWithFrozenPricing(PRICING, withField(field, v))).toBeNull();
    });
    it("rejects null, undefined and absent (unknown usage never becomes known-zero cost)", () => {
      expect(priceUsageWithFrozenPricing(PRICING, withField(field, null))).toBeNull();
      expect(priceUsageWithFrozenPricing(PRICING, withField(field, undefined))).toBeNull();
      expect(priceUsageWithFrozenPricing(PRICING, withField(field, undefined, true))).toBeNull();
    });
    it("accepts an explicit zero and the maximum count", () => {
      expect(priceUsageWithFrozenPricing(PRICING, withField(field, 0))).not.toBeNull();
      expect(priceUsageWithFrozenPricing(PRICING, withField(field, 2_147_483_647))).not.toBeNull();
    });
  });
  describe.each(CACHE)("optional cache field %s", (field) => {
    const base = priceUsageWithFrozenPricing(PRICING, { input_tokens: 1, output_tokens: 1 })!;
    it("absent, undefined, null and explicit zero all mean no cache usage (identical result)", () => {
      for (const u of [withField(field, 0, true), withField(field, undefined), withField(field, null), withField(field, 0)]) {
        const r = priceUsageWithFrozenPricing(PRICING, u)!;
        expect(r).toEqual(base);
        expect(r.cacheCreationInputTokens).toBe(0);
        expect(r.cacheReadInputTokens).toBe(0);
      }
    });
    it("a positive count is priced with its own rate and never merged into another dimension", () => {
      const r = priceUsageWithFrozenPricing(PRICING, withField(field, 1_000_000))!;
      expect(r.actualCostMicroUsd - base.actualCostMicroUsd).toBe(field === "cache_creation_input_tokens" ? 4_000_000n : 100_000n);
      expect(field === "cache_creation_input_tokens" ? r.cacheCreationInputTokens : r.cacheReadInputTokens).toBe(1_000_000);
    });
    it.each(INVALID_COUNTS)("rejects an invalid present value: %s (never read as zero)", (_n, v) => {
      expect(priceUsageWithFrozenPricing(PRICING, withField(field, v))).toBeNull();
    });
    it("accepts the maximum count", () => {
      expect(priceUsageWithFrozenPricing(PRICING, withField(field, 2_147_483_647))).not.toBeNull();
    });
  });
  it("non-object usage is never zero", () => {
    for (const bad of [undefined, null, "x", 5, [], true]) expect(priceUsageWithFrozenPricing(PRICING, bad)).toBeNull();
  });
  it("first settlement applies the shared usage semantics; TRUSTED_LATE_RESPONSE is disabled for every usage (R3-4C.4C temporary policy)", () => {
    const c2 = invokedClaim();
    const settle = (u: unknown): { ok: boolean; value?: any } => {
      const cmd = known("COMPLETED_KNOWN_COST", u === null ? { __none: true } : u);
      return u === null ? { ok: false } : normalizeFirstSettlement(bind(), PRICING, cmd);
    };
    const late = (usage: unknown) => normalizeReconciliation(bind(), PRICING, { source: "TRUSTED_LATE_RESPONSE", outcome: "COMPLETED_KNOWN_COST", claim: c2, usage, providerRequestId: "req_1" });
    const cases: unknown[] = [
      { input_tokens: 10, output_tokens: 20 },
      { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: null, cache_read_input_tokens: null },
      { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: undefined },
      { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 7, cache_read_input_tokens: 9 },
      { input_tokens: null, output_tokens: 1 }, { input_tokens: 1 }, { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: -1 },
      { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: "5" }, {}, null,
    ];
    for (const u of cases) {
      const a = settle(u), b = late(u);
      expect(a.ok, JSON.stringify(u)).toBe(priceUsageWithFrozenPricing(PRICING, u) !== null);
      expect(b.ok, JSON.stringify(u)).toBe(false); // even a genuine INVOKED claim with perfectly valid usage is not trusted late-response evidence
      expect(!b.ok && b.code).toBe("EVIDENCE_INSUFFICIENT");
    }
    // the same null-cache usage is accepted and equals the explicit-zero cost
    const n = settle({ input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: null, cache_read_input_tokens: null });
    const z = settle({ input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
    expect(n.ok && z.ok && n.value.actualCostMicroUsd).toBe(z.ok ? z.value.actualCostMicroUsd : undefined);
    // raw usage next to genuine evidence or claim is never accepted
    expect(normalizeFirstSettlement(bind(), PRICING, { ...known("COMPLETED_KNOWN_COST"), usage } as any)).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "usage" });
  });
  it("token counts above the PostgreSQL INTEGER range are rejected for every dimension", () => {
    for (const f of [...REQ, ...CACHE]) expect(priceUsageWithFrozenPricing(PRICING, withField(f, 2_147_483_648))).toBeNull();
  });

  describe("compatibility with the existing approved integer calculation (budgetGuard.calculateActualCost)", () => {
    // Same arithmetic by construction: tokensToMicroUsd = floor((tokens * rate + 999_999) / 1_000_000) == ceil(tokens * rate / 1e6).
    const existing = (u: unknown): number | null => {
      const r = calculateActualCost(MODEL, u);
      return r.ok ? r.actual.actualCostMicroUsd : null;
    };
    const frozen = (u: unknown): bigint | null => priceUsageWithFrozenPricing(PRICING, u)?.actualCostMicroUsd ?? null;
    const reps: Array<[string, Record<string, unknown>]> = [
      ["all zero", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }],
      ["one token each (every dimension rounds up)", { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1 }],
      ["small", { input_tokens: 1000, output_tokens: 500 }],
      ["the approved budget-test usage (53,000)", { input_tokens: 9000, output_tokens: 3000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 10_000 }],
      ["exact multiple of 10^6 / rate", { input_tokens: 500_000, output_tokens: 100_000, cache_creation_input_tokens: 250_000, cache_read_input_tokens: 10_000_000 }],
      ["one over an exact multiple", { input_tokens: 500_001, output_tokens: 100_001, cache_creation_input_tokens: 250_001, cache_read_input_tokens: 10_000_001 }],
      ["one under an exact multiple", { input_tokens: 499_999, output_tokens: 99_999, cache_creation_input_tokens: 249_999, cache_read_input_tokens: 9_999_999 }],
      ["cache only", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 3, cache_read_input_tokens: 7 }],
      ["null cache counts", { input_tokens: 123, output_tokens: 456, cache_creation_input_tokens: null, cache_read_input_tokens: null }],
      ["omitted cache counts", { input_tokens: 123, output_tokens: 456 }],
      ["millions", { input_tokens: 3_000_000, output_tokens: 2_000_000, cache_creation_input_tokens: 1_500_000, cache_read_input_tokens: 4_000_000 }],
    ];
    it.each(reps)("same cost as the approved calculation: %s", (_n, u) => {
      const e = existing(u);
      expect(e).not.toBeNull();
      expect(frozen(u)).toBe(BigInt(e!));
    });
    it("the approved reference value of 53,000 micro-USD is reproduced exactly", () => {
      expect(frozen({ input_tokens: 9000, output_tokens: 3000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 10_000 })).toBe(53_000n);
    });
    it("200 deterministic pseudo-random usages (up to 5,000,000 tokens per dimension) match exactly", () => {
      let x = 123456789;
      const next = () => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0) % 5_000_001);
      for (let i = 0; i < 200; i++) {
        const u = { input_tokens: next(), output_tokens: next(), cache_creation_input_tokens: i % 3 === 0 ? null : next(), cache_read_input_tokens: i % 5 === 0 ? undefined : next() };
        expect(frozen(u), JSON.stringify(u)).toBe(BigInt(existing(u)!));
      }
    });
    it("both calculations accept or reject the same malformed usage", () => {
      const shared: unknown[] = [
        null, undefined, {}, "x", { input_tokens: 1 }, { output_tokens: 1 }, { input_tokens: null, output_tokens: 1 }, { input_tokens: -1, output_tokens: 1 },
        { input_tokens: 1.5, output_tokens: 1 }, { input_tokens: "5", output_tokens: 1 }, { input_tokens: NaN, output_tokens: 1 },
        { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: -1 }, { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1.5 },
        { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: "5" }, { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: NaN },
        { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: null, cache_read_input_tokens: null },
      ];
      for (const u of shared) expect(frozen(u) === null, JSON.stringify(u)).toBe(existing(u) === null);
    });
    it("the ONLY intended difference: the frozen calculation also bounds counts to the database INTEGER range", () => {
      const big = { input_tokens: 2_147_483_648, output_tokens: 1 };
      expect(existing(big)).not.toBeNull();
      expect(frozen(big)).toBeNull(); // the attempt usage columns are INTEGER; a larger count could not be stored, so it fails closed
    });
    it("the frozen rates equal the current verified-model rates the approved calculation uses", () => {
      const r = frozenRatesFromVerifiedModel(MODEL)!.rates;
      expect(r).toEqual({ inputMicroUsdPerMTok: "2000000", outputMicroUsdPerMTok: "10000000", cacheWriteMicroUsdPerMTok: "4000000", cacheReadMicroUsdPerMTok: "100000" });
    });
  });
  it("max token counts price without precision loss", () => {
    const max = 2_147_483_647;
    const c = priceUsageWithFrozenPricing(PRICING, { input_tokens: max, output_tokens: max, cache_creation_input_tokens: max, cache_read_input_tokens: max })!.actualCostMicroUsd;
    const m = BigInt(max);
    expect(c).toBe(ceilDiv(m, 2_000_000n) + ceilDiv(m, 10_000_000n) + ceilDiv(m, 4_000_000n) + ceilDiv(m, 100_000n));
  });
  it("missing, malformed, negative, extra or unsupported-version snapshots fail closed", () => {
    const raw = () => JSON.parse(JSON.stringify(PRICING));
    const cases: Array<[string, (o: any) => void]> = [
      ["missing rate", (o) => delete o.rates.cacheReadMicroUsdPerMTok],
      ["extra rate", (o) => (o.rates.extra = "1")],
      ["negative rate", (o) => (o.rates.inputMicroUsdPerMTok = "-1")],
      ["numeric rate", (o) => (o.rates.inputMicroUsdPerMTok = 2000000)],
      ["decimal rate", (o) => (o.rates.inputMicroUsdPerMTok = "1.5")],
      ["leading zero", (o) => (o.rates.inputMicroUsdPerMTok = "01")],
      ["absurd rate", (o) => (o.rates.inputMicroUsdPerMTok = "9".repeat(19))],
      ["unsupported version", (o) => (o.pricingVersion = "r3-4c2-token-pricing-2")],
      ["missing version", (o) => delete o.pricingVersion],
      ["wrong rounding", (o) => (o.rounding = "floor")],
      ["wrong currency", (o) => (o.currency = "EUR")],
      ["missing quote fact", (o) => delete o.quote.reservedCredits],
      ["ceiling beyond BIGINT", (o) => (o.quote.maxProviderCostMicroUsd = "9223372036854775808")],
      ["bad date", (o) => (o.lastVerified = "yesterday")],
      ["extra top-level key", (o) => (o.apiKey = "x")],
    ];
    for (const [name, mutate] of cases) {
      const o = raw();
      mutate(o);
      expect(parseFrozenTokenPricing(o), name).toBeNull();
    }
    for (const bad of [null, undefined, 1, "x", [], {}]) expect(parseFrozenTokenPricing(bad)).toBeNull();
  });
  it("the parser pins provider and model to the attempt (mismatched attribution fails closed)", () => {
    expect(parseFrozenTokenPricing(PRICING, { provider: "openai", modelId: MODEL })).toBeNull();
    expect(parseFrozenTokenPricing(PRICING, { provider: "anthropic", modelId: "other" })).toBeNull();
  });
  it("buildFrozenTokenPricing refuses invalid inputs instead of building a partial snapshot", () => {
    const base = frozenRatesFromVerifiedModel(MODEL)!;
    expect(buildFrozenTokenPricing({ provider: "anthropic", modelId: MODEL, rates: { ...base.rates, inputMicroUsdPerMTok: "-1" }, quote: quoteFacts, sources: base.sources, lastVerified: base.lastVerified })).toBeNull();
    expect(buildFrozenTokenPricing({ provider: "", modelId: MODEL, rates: base.rates, quote: quoteFacts, sources: base.sources, lastVerified: base.lastVerified })).toBeNull();
  });
  it("BigInt results serialise deterministically as decimal strings", () => {
    const c = priceUsageWithFrozenPricing(PRICING, usage)!.actualCostMicroUsd;
    expect(toJsonSafe({ c })).toEqual({ c: c.toString(10) });
    expect(canonicalStringify(PRICING)).toBe(canonicalStringify(JSON.parse(JSON.stringify(PRICING))));
  });
  it("a caller-supplied pricing or cost override is ignored/rejected by settlement normalisation", () => {
    const n = normalizeFirstSettlement(bind(), PRICING, { ...known("COMPLETED_KNOWN_COST"), actualCostMicroUsd: 1n, pricing: pricingWith({ outputMicroUsdPerMTok: "1" }) } as any);
    expect(n.ok && n.value.actualCostMicroUsd).toBe(priceUsageWithFrozenPricing(PRICING, usage)!.actualCostMicroUsd);
  });
});

describe("evidence tickets and claims: lifecycle ISSUED -> CLAIMED -> INVOKED | ABANDONED (R3-4C.4B)", () => {
  it("issuing validates the binding", () => {
    expect(() => issueProviderSendTicket(bind("", "j"))).toThrow(RangeError);
    expect(() => issueProviderSendTicket(bind("a", ""))).toThrow(RangeError);
    expect(() => issueProviderSendTicket(bind("a", "j", "short"))).toThrow(RangeError);
    expect(() => issueProviderSendTicket(bind("a", "j", "G".repeat(64)))).toThrow(RangeError);
    expect(() => issueProviderSendTicket(null as any)).toThrow(RangeError);
  });
  it("a ticket carries its binding, is frozen, starts ISSUED and has no markTransportInvoked", () => {
    const t: any = issueProviderSendTicket(bind());
    expect(t).toMatchObject({ attemptId: "a1", jobId: "j1", authorizationFingerprint: FP, transportInvoked: false, state: "ISSUED" });
    expect(Object.isFrozen(t)).toBe(true);
    expect(t.markTransportInvoked).toBeUndefined();
    expect(Object.isFrozen(t.claim(bind()))).toBe(true);
  });
  it("exactly one claim succeeds; duplicates and mismatches return null and mutate nothing", () => {
    const t = issueProviderSendTicket(bind());
    for (const b of [bind("a2"), bind("a1", "j2"), bind("a1", "j1", FP2), null as any, undefined as any, "x" as any]) {
      expect(t.claim(b)).toBeNull();
      expect(t.state).toBe("ISSUED"); // a rejected attempt never poisons the legitimate owner
    }
    const c = t.claim(bind());
    expect(c).not.toBeNull();
    expect(t.state).toBe("CLAIMED");
    expect(t.claim(bind())).toBeNull(); // duplicate
    expect(t.state).toBe("CLAIMED");
    expect(c!.state).toBe("CLAIMED"); // the duplicate did not disturb the owner
    c!.markInvoked();
    expect(t.claim(bind())).toBeNull();
    expect(t.transportInvoked).toBe(true);
  });
  it("only the claim marks invocation or abandonment; both are terminal and irreversible", () => {
    const c1 = claimed();
    c1.markInvoked();
    expect(c1.state).toBe("INVOKED");
    expect(() => c1.markInvoked()).toThrow(TicketClaimStateError);
    expect(() => c1.abandon()).toThrow(TicketClaimStateError);
    expect(c1.state).toBe("INVOKED");
    const c2 = claimed();
    c2.abandon();
    expect(c2.state).toBe("ABANDONED");
    expect(() => c2.markInvoked()).toThrow(TicketClaimStateError);
    expect(() => c2.abandon()).toThrow(TicketClaimStateError);
    expect(c2.state).toBe("ABANDONED");
  });
  it("detached claim methods and mutation cannot change state or binding", () => {
    const c: any = claimed();
    const detached = c.markInvoked;
    expect(() => detached()).toThrow();
    expect(c.state).toBe("CLAIMED");
    for (const k of ["attemptId", "jobId", "authorizationFingerprint", "state"]) expect(() => { c[k] = "x"; }).toThrow();
    expect(() => { c.extra = 1; }).toThrow();
    expect(c.state).toBe("CLAIMED");
  });
  it("forged, copied, spread, proxied and prototype-cloned claims are not claims", () => {
    const real = invokedClaim();
    const forged = { attemptId: "a1", jobId: "j1", authorizationFingerprint: FP, state: "INVOKED", markInvoked() {}, abandon() {} };
    const proxied = new Proxy(real, {});
    const proto = Object.create(Object.getPrototypeOf(real));
    for (const f of [forged, { ...real }, proxied, proto, JSON.parse(JSON.stringify(real)), null, undefined, "a1", 1]) {
      expect(isTicketClaimFor(f, bind(), "INVOKED")).toBe(false);
      expect(genuineClaimState(f)).toBeNull();
      expect(normalizeFirstSettlement(bind(), PRICING, { ...known("COMPLETED_KNOWN_COST"), claim: f as any }).ok).toBe(false);
      expect(normalizeFirstSettlement(bind(), PRICING, { outcome: "UNKNOWN_COST", claim: f as any }).ok).toBe(false);
      expect(normalizeFirstSettlement(bind(), PRICING, { outcome: "PROVEN_NOT_SENT", claim: f as any }).ok).toBe(false);
    }
    expect(isTicketClaimFor(real, bind(), "INVOKED")).toBe(true);
  });
  it("a raw ticket is never evidence (old ticket-only contract is gone)", () => {
    const t = issueProviderSendTicket(bind());
    for (const o of ["PROVEN_NOT_SENT", "UNKNOWN_COST"] as const)
      expect(normalizeFirstSettlement(bind(), PRICING, { outcome: o, ticket: t } as any).ok).toBe(false);
    expect(normalizeFirstSettlement(bind(), PRICING, { outcome: "COMPLETED_KNOWN_COST", ticket: t, usage } as any).ok).toBe(false);
    expect(normalizeReconciliation(bind(), PRICING, { source: "TRUSTED_LATE_RESPONSE", outcome: "COMPLETED_KNOWN_COST", ticket: t, usage, providerRequestId: "req_1" } as any).ok).toBe(false);
  });
  it("cross-attempt, cross-job and fingerprint-mismatched claims are refused", () => {
    const inv = invokedClaim();
    const ab = abandonedClaim();
    for (const b of [bind("a2"), bind("a1", "j2"), bind("a1", "j1", FP2)]) {
      expect(isTicketClaimFor(inv, b, "INVOKED")).toBe(false);
      expect(normalizeFirstSettlement(b, PRICING, { outcome: "PROVEN_NOT_SENT", claim: ab }).ok).toBe(false);
      expect(normalizeFirstSettlement(b, PRICING, { outcome: "UNKNOWN_COST", claim: inv }).ok).toBe(false);
      expect(normalizeFirstSettlement(b, PRICING, known("FAILED_KNOWN_COST", undefined, inv)).ok).toBe(false);
    }
  });
  it("PROVEN_NOT_SENT needs an ABANDONED claim; CLAIMED and INVOKED are never proof", () => {
    const ok = normalizeFirstSettlement(bind(), PRICING, { outcome: "PROVEN_NOT_SENT", claim: abandonedClaim() });
    expect(ok.ok && ok.value.actualCostMicroUsd).toBe(0n);
    const inv = normalizeFirstSettlement(bind(), PRICING, { outcome: "PROVEN_NOT_SENT", claim: invokedClaim() });
    expect(!inv.ok && inv.code).toBe("EVIDENCE_INSUFFICIENT");
    const cl = normalizeFirstSettlement(bind(), PRICING, { outcome: "PROVEN_NOT_SENT", claim: claimed() });
    expect(cl.ok).toBe(false);
    expect(normalizeFirstSettlement(bind(), PRICING, { outcome: "PROVEN_NOT_SENT", claim: undefined as any }).ok).toBe(false);
  });
  it("known-cost and UNKNOWN_COST first settlements need an INVOKED claim", () => {
    for (const bad of [claimed(), abandonedClaim()]) {
      for (const o of ["COMPLETED_KNOWN_COST", "FAILED_KNOWN_COST"] as const) {
        expect(normalizeFirstSettlement(bind(), PRICING, { ...known(o), claim: bad }).ok).toBe(false); // genuine evidence, wrong-state claim
        expect(registrar({ claim: bad, settlement: o, usage, ...(o === "FAILED_KNOWN_COST" ? { errorCategory: "x" } : {}) } as any)).toBeNull(); // evidence needs an INVOKED claim
      }
      expect(normalizeFirstSettlement(bind(), PRICING, { outcome: "UNKNOWN_COST", claim: bad }).ok).toBe(false);
    }
    for (const o of ["COMPLETED_KNOWN_COST", "FAILED_KNOWN_COST"] as const)
      expect(normalizeFirstSettlement(bind(), PRICING, known(o)).ok).toBe(true);
    expect(normalizeFirstSettlement(bind(), PRICING, { outcome: "UNKNOWN_COST", claim: invokedClaim() }).ok).toBe(true);
  });
  it("TRUSTED_LATE_RESPONSE is rejected for every claim state, binding and usage (temporary approved policy), without reading the input", () => {
    const base = { source: "TRUSTED_LATE_RESPONSE" as const, outcome: "COMPLETED_KNOWN_COST" as const, usage, providerRequestId: "req_1" };
    for (const c of [claimed(), invokedClaim(), abandonedClaim(), undefined, null, {}]) {
      const r = normalizeReconciliation(bind(), PRICING, { ...base, claim: c as any });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.code).toBe("EVIDENCE_INSUFFICIENT");
      expect(!r.ok && r.field).toBe("source");
    }
    let reads = 0;
    const spy = new Proxy({ source: "TRUSTED_LATE_RESPONSE" }, { get(t, k) { reads++; return (t as any)[k]; } });
    expect(normalizeReconciliation(bind(), PRICING, spy as any).ok).toBe(false);
    expect(reads).toBe(1); // only `source` was read
  });
  it("MANUAL_ADMIN reconciliation does not need or use a claim", () => {
    expect(normalizeReconciliation(bind(), PRICING, { source: "MANUAL_ADMIN", outcome: "PROVEN_NOT_SENT", reconciledBy: "a", reason: "r" }).ok).toBe(true);
  });
  it("settlement prices with the ORIGINAL frozen snapshot, not any newer one", () => {
    const base = known("COMPLETED_KNOWN_COST");
    const orig = normalizeFirstSettlement(bind(), PRICING, base);
    const newer = normalizeFirstSettlement(bind(), pricingWith({ outputMicroUsdPerMTok: "99000000" }), base);
    expect(orig.ok && newer.ok).toBe(true);
    expect(orig.ok && orig.value.actualCostMicroUsd).toBe(priceUsageWithFrozenPricing(PRICING, usage)!.actualCostMicroUsd);
    expect(newer.ok && orig.ok && newer.value.actualCostMicroUsd).not.toBe(orig.ok && orig.value.actualCostMicroUsd);
  });
});

describe("evidence and metadata", () => {
  it("metadata validation", () => {
    expect(validateOutcomeMetadata({ providerRequestId: "req_01AbC", errorCategory: "rate-limit", httpStatus: 429 }).ok).toBe(true);
    expect(validateOutcomeMetadata({ providerRequestId: "has space" }).ok).toBe(false);
    expect(validateOutcomeMetadata({ providerRequestId: "sk-ant-abcdef" }).ok).toBe(false);
    expect(validateOutcomeMetadata({ providerRequestId: "x".repeat(129) }).ok).toBe(false);
    expect(validateOutcomeMetadata({ errorCategory: "Bad Category" }).ok).toBe(false);
    expect(validateOutcomeMetadata({ httpStatus: 99 }).ok).toBe(false);
    expect(validateOutcomeMetadata({ httpStatus: 600 }).ok).toBe(false);
    expect(validateOutcomeMetadata({ httpStatus: 200.5 }).ok).toBe(false);
  });
  it("invalid usage is never treated as zero", () => {
    for (const bad of [null, {}, { input_tokens: -1, output_tokens: 1 }, { input_tokens: 1.5, output_tokens: 1 }, "x"]) {
      const c = invokedClaim();
      const ev = registrar({ claim: c, settlement: "COMPLETED_KNOWN_COST", usage: bad });
      if (ev) expect(normalizeFirstSettlement(bind(), PRICING, { outcome: "COMPLETED_KNOWN_COST", claim: c, evidence: ev }).ok).toBe(false); // priceable shape required
      else expect(ev).toBeNull(); // not even representable as evidence
    }
  });
  it("COMPLETED cannot carry an error category", () => {
    expect(normalizeFirstSettlement(bind(), PRICING, { ...known("COMPLETED_KNOWN_COST"), errorCategory: "x" } as any).ok).toBe(false);
    expect(registrar({ claim: invokedClaim(), settlement: "COMPLETED_KNOWN_COST", usage, errorCategory: "x" })).toBeNull();
  });
  it("unknown cost has null cost (not zero) and no usage", () => {
    const n = normalizeFirstSettlement(bind(), PRICING, { outcome: "UNKNOWN_COST", claim: invokedClaim(), errorCategory: "timeout" });
    expect(n.ok && n.value.actualCostMicroUsd).toBeNull();
  });
  const manual = { source: "MANUAL_ADMIN" as const, outcome: "FAILED_KNOWN_COST" as const, reconciledBy: "admin-1", reason: "console record", actualCostMicroUsd: 5n };
  it("manual admin requires attribution, reason and an explicit BigInt cost", () => {
    expect(normalizeReconciliation(bind(), PRICING, manual).ok).toBe(true);
    expect(normalizeReconciliation(bind(), PRICING, { ...manual, reconciledBy: "" }).ok).toBe(false);
    expect(normalizeReconciliation(bind(), PRICING, { ...manual, reason: "  " }).ok).toBe(false);
    expect(normalizeReconciliation(bind(), PRICING, { ...manual, reason: "x".repeat(501) }).ok).toBe(false);
    expect(normalizeReconciliation(bind(), PRICING, { ...manual, actualCostMicroUsd: undefined }).ok).toBe(false);
    const pns = normalizeReconciliation(bind(), PRICING, { source: "MANUAL_ADMIN", outcome: "PROVEN_NOT_SENT", reconciledBy: "a", reason: "r" });
    expect(pns.ok && pns.value.actualCostMicroUsd).toBe(0n);
    expect(normalizeReconciliation(bind(), PRICING, { source: "MANUAL_ADMIN", outcome: "PROVEN_NOT_SENT", reconciledBy: "a", reason: "r", actualCostMicroUsd: 1n }).ok).toBe(false);
    expect(normalizeReconciliation(bind(), PRICING, { source: "NOPE" } as any).ok).toBe(false);
  });
  it("manual cost numeric safety: only BigInt in [0, PG BIGINT max]; no multiple-of-ceiling cap", () => {
    const run = (v: unknown) => normalizeReconciliation(bind(), PRICING, { ...manual, actualCostMicroUsd: v as any });
    expect(run(0n).ok).toBe(true); // valid zero
    const z = run(0n);
    expect(z.ok && z.value.actualCostMicroUsd).toBe(0n);
    expect(run(PG_BIGINT_MAX).ok).toBe(true); // far above any ceiling: legitimate and recordable
    expect(run(500_000n * 1_000_000n).ok).toBe(true);
    for (const bad of [-1n, PG_BIGINT_MAX + 1n, 2n ** 80n, 5, 5.5, NaN, Infinity, "5", null, {}, []]) expect(run(bad).ok, String(bad)).toBe(false);
    const r = run(-1n);
    expect(!r.ok && r.code).toBe("INVALID_COST");
  });
});

describe("serialization and snapshots", () => {
  it("bigint serializes as a decimal string; unsupported values are rejected", () => {
    expect(toJsonSafe({ a: 2n ** 63n - 1n })).toEqual({ a: "9223372036854775807" });
    expect(() => JSON.stringify(toJsonSafe({ a: 1n }))).not.toThrow();
    expect(() => toJsonSafe({ a: NaN })).toThrow();
    expect(() => toJsonSafe({ a: () => 1 })).toThrow();
  });
  it("canonical stringify sorts keys", () => {
    expect(canonicalStringify({ b: 1, a: { d: 1, c: 2 } })).toBe(canonicalStringify({ a: { c: 2, d: 1 }, b: 1 }));
  });
  it("pricing snapshot validation rejects secrets, arrays, oversize and depth", () => {
    expect(validatePricingSnapshot({ a: 1 })).not.toBeNull();
    expect(validatePricingSnapshot([1])).toBeNull();
    expect(validatePricingSnapshot(null)).toBeNull();
    expect(validatePricingSnapshot({ apiKey: "x" })).toBeNull();
    expect(validatePricingSnapshot({ nested: { Authorization: "x" } })).toBeNull();
    expect(validatePricingSnapshot({ big: "x".repeat(20_000) })).toBeNull();
    let deep: any = { v: 1 };
    for (let i = 0; i < 12; i++) deep = { n: deep };
    expect(validatePricingSnapshot(deep)).toBeNull();
  });
});
