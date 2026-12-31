import type { ProviderSpendLimits } from "./providerSpend.config";

/**
 * A4-R3-4C.2. THE accounting rules, in one pure module. Acquisition, settlement, reconciliation and counter
 * reconstruction all derive their counter changes from `counterContribution`, so they cannot disagree.
 *
 * Meaning of the two counter columns (unchanged since R3-4C.1, never redefined):
 *   reservedMicroUsd = UNRESOLVED exposure: the estimated ceiling of every attempt that may still cost money.
 *   settledMicroUsd  = REALISED provider cost of attempts whose cost is known.
 * Admission control compares `reserved + settled + requestedCeiling` with the limit, so unknown cost stays conservatively
 * counted (at its ceiling) until it is resolved, and an overrun above a ceiling is counted at its real value once known.
 *
 * STATE -> COUNTER CONTRIBUTION (c = the attempt's estimated ceiling, a = its known actual cost; "spend" means each of
 * GLOBAL_DAILY_SPEND, USER_DAILY_SPEND and USER_MONTHLY_SPEND):
 *
 *   state                 spend.reserved  spend.settled  failedCost.reserved  failedCost.settled
 *   SEND_AUTHORIZED            c               0              c                    0
 *   UNKNOWN_COST               c               0              c                    0     (never auto-released)
 *   COMPLETED_KNOWN_COST       0               a              0                    0     (usable success releases failed exposure)
 *   FAILED_KNOWN_COST          0               a              0                    a
 *   PROVEN_NOT_SENT            0               0              0                    0
 */
export const ATTEMPT_STATES = [
  "SEND_AUTHORIZED",
  "COMPLETED_KNOWN_COST",
  "FAILED_KNOWN_COST",
  "UNKNOWN_COST",
  "PROVEN_NOT_SENT",
] as const;
export type AttemptState = (typeof ATTEMPT_STATES)[number];

/** The ONLY order in which counter rows are ever locked or updated (after the job row and the gate row). */
export const COUNTER_SCOPES_IN_LOCK_ORDER = [
  "GLOBAL_DAILY_SPEND",
  "USER_DAILY_SPEND",
  "USER_MONTHLY_SPEND",
  "GLOBAL_DAILY_FAILED_COST",
] as const;
export type CounterScope = (typeof COUNTER_SCOPES_IN_LOCK_ORDER)[number];

export const PLATFORM_SCOPE_KEY = "platform";

export interface CounterAmounts {
  reserved: bigint;
  settled: bigint;
}
export const ZERO_AMOUNTS: Readonly<CounterAmounts> = Object.freeze({ reserved: 0n, settled: 0n });

export const isUnresolvedState = (s: AttemptState): boolean => s === "SEND_AUTHORIZED" || s === "UNKNOWN_COST";
export const isKnownCostState = (s: AttemptState): boolean => s === "COMPLETED_KNOWN_COST" || s === "FAILED_KNOWN_COST";

/** The approved transition matrix (identical to the database trigger). Terminal states never change. */
export function isLegalTransition(from: AttemptState, to: AttemptState): boolean {
  if (from === "SEND_AUTHORIZED")
    return to === "COMPLETED_KNOWN_COST" || to === "FAILED_KNOWN_COST" || to === "UNKNOWN_COST" || to === "PROVEN_NOT_SENT";
  if (from === "UNKNOWN_COST")
    return to === "COMPLETED_KNOWN_COST" || to === "FAILED_KNOWN_COST" || to === "PROVEN_NOT_SENT";
  return false;
}

/** What one attempt contributes to one counter. Throws on a state that is missing the cost it requires (never assumes 0). */
export function counterContribution(
  scope: CounterScope,
  state: AttemptState,
  ceilingMicroUsd: bigint,
  actualCostMicroUsd: bigint | null,
): CounterAmounts {
  if (ceilingMicroUsd <= 0n) throw new RangeError("the estimated ceiling must be positive");
  if (isUnresolvedState(state)) return { reserved: ceilingMicroUsd, settled: 0n };
  if (state === "PROVEN_NOT_SENT") return { reserved: 0n, settled: 0n };
  if (actualCostMicroUsd === null || actualCostMicroUsd < 0n)
    throw new RangeError("a known-cost state needs a known non-negative cost");
  if (state === "COMPLETED_KNOWN_COST") {
    return scope === "GLOBAL_DAILY_FAILED_COST" ? { reserved: 0n, settled: 0n } : { reserved: 0n, settled: actualCostMicroUsd };
  }
  return { reserved: 0n, settled: actualCostMicroUsd }; // FAILED_KNOWN_COST counts in every scope, failed-cost included
}

/** The change a legal transition applies to one counter: contribution(to) - contribution(from). May be negative. */
export function transitionDelta(
  scope: CounterScope,
  from: AttemptState,
  to: AttemptState,
  ceilingMicroUsd: bigint,
  actualCostMicroUsd: bigint | null,
): CounterAmounts {
  if (!isLegalTransition(from, to)) throw new RangeError(`illegal transition ${from} -> ${to}`);
  const a = counterContribution(scope, from, ceilingMicroUsd, null);
  const b = counterContribution(scope, to, ceilingMicroUsd, actualCostMicroUsd);
  return { reserved: b.reserved - a.reserved, settled: b.settled - a.settled };
}

// ---- admission control ---------------------------------------------------------------------------------------------

export type LimitDenialCode =
  | "PER_JOB_CEILING_EXCEEDED"
  | "GLOBAL_DAILY_LIMIT"
  | "USER_DAILY_LIMIT"
  | "USER_MONTHLY_LIMIT"
  | "FAILED_COST_LIMIT"
  | "IN_FLIGHT_CAP";

export interface LimitDenial {
  code: LimitDenialCode;
  limit: bigint;
  /** Committed exposure (reserved + settled), or the in-flight count for the cap. */
  current: bigint;
  requested: bigint;
}

/**
 * Pure admission decision, evaluated in a fixed order (the first failing rule is reported). `counters` holds the LOCKED
 * current values. Committed exposure = reserved + settled, so unknown cost and earlier overruns are included.
 */
export function evaluateAdmission(input: {
  limits: ProviderSpendLimits;
  ceilingMicroUsd: bigint;
  counters: Readonly<Record<CounterScope, CounterAmounts>>;
  inFlight: number;
}): LimitDenial | null {
  const { limits, ceilingMicroUsd: c, counters } = input;
  if (c > limits.perJobCeilingMicroUsd)
    return { code: "PER_JOB_CEILING_EXCEEDED", limit: limits.perJobCeilingMicroUsd, current: 0n, requested: c };
  const rules: [CounterScope, LimitDenialCode, bigint][] = [
    ["GLOBAL_DAILY_SPEND", "GLOBAL_DAILY_LIMIT", limits.globalDailyMicroUsd],
    ["USER_DAILY_SPEND", "USER_DAILY_LIMIT", limits.userDailyMicroUsd],
    ["USER_MONTHLY_SPEND", "USER_MONTHLY_LIMIT", limits.userMonthlyMicroUsd],
    ["GLOBAL_DAILY_FAILED_COST", "FAILED_COST_LIMIT", limits.globalDailyFailedCostMicroUsd],
  ];
  for (const [scope, code, limit] of rules) {
    const current = counters[scope].reserved + counters[scope].settled;
    if (current + c > limit) return { code, limit, current, requested: c };
  }
  if (input.inFlight >= limits.maxConcurrentSends)
    return { code: "IN_FLIGHT_CAP", limit: BigInt(limits.maxConcurrentSends), current: BigInt(input.inFlight), requested: 1n };
  return null;
}

// ---- reconstruction ------------------------------------------------------------------------------------------------

export interface AttemptAccountingRow {
  state: AttemptState;
  ceilingMicroUsd: bigint;
  actualCostMicroUsd: bigint | null;
  userId: string;
  globalDayKey: string;
  userDayKey: string;
  userMonthKey: string;
}
export interface CounterIdentity {
  scope: CounterScope;
  scopeKey: string;
  periodKey: string;
}
export interface ExpectedCounter extends CounterIdentity, CounterAmounts {}

export function counterIdentityFor(
  scope: CounterScope,
  row: Pick<AttemptAccountingRow, "userId" | "globalDayKey" | "userDayKey" | "userMonthKey">,
): CounterIdentity {
  switch (scope) {
    case "GLOBAL_DAILY_SPEND":
    case "GLOBAL_DAILY_FAILED_COST":
      return { scope, scopeKey: PLATFORM_SCOPE_KEY, periodKey: row.globalDayKey };
    case "USER_DAILY_SPEND":
      return { scope, scopeKey: row.userId, periodKey: row.userDayKey };
    case "USER_MONTHLY_SPEND":
      return { scope, scopeKey: row.userId, periodKey: row.userMonthKey };
  }
}
export const counterKey = (i: CounterIdentity): string => `${i.scope}|${i.scopeKey}|${i.periodKey}`;

/** Deterministic expected counter values from durable attempts (sorted by key). The same rules the live service applies. */
export function reconstructExpectedCounters(rows: readonly AttemptAccountingRow[]): ExpectedCounter[] {
  const acc = new Map<string, ExpectedCounter>();
  for (const row of rows) {
    for (const scope of COUNTER_SCOPES_IN_LOCK_ORDER) {
      const id = counterIdentityFor(scope, row);
      const key = counterKey(id);
      const cur = acc.get(key) ?? { ...id, reserved: 0n, settled: 0n };
      const add = counterContribution(scope, row.state, row.ceilingMicroUsd, row.actualCostMicroUsd);
      cur.reserved += add.reserved;
      cur.settled += add.settled;
      acc.set(key, cur);
    }
  }
  return [...acc.values()].sort((a, b) => (counterKey(a) < counterKey(b) ? -1 : counterKey(a) > counterKey(b) ? 1 : 0));
}

export type CounterDiscrepancyKind = "MISSING_COUNTER" | "UNEXPECTED_COUNTER" | "AMOUNT_MISMATCH";
export interface CounterDiscrepancy {
  kind: CounterDiscrepancyKind;
  identity: CounterIdentity;
  expected: CounterAmounts | null;
  actual: CounterAmounts | null;
}
export interface ActualCounter extends CounterIdentity, CounterAmounts {}

const isZero = (a: CounterAmounts | null): boolean => a === null || (a.reserved === 0n && a.settled === 0n);

/** Read-only comparison. A zero counter with no expected exposure is NOT a discrepancy (a fully released row stays at 0/0). */
export function compareCounters(
  expected: readonly ExpectedCounter[],
  actual: readonly ActualCounter[],
): CounterDiscrepancy[] {
  const exp = new Map(expected.map((e) => [counterKey(e), e]));
  const act = new Map(actual.map((a) => [counterKey(a), a]));
  const keys = [...new Set([...exp.keys(), ...act.keys()])].sort();
  const out: CounterDiscrepancy[] = [];
  for (const k of keys) {
    const e = exp.get(k) ?? null;
    const a = act.get(k) ?? null;
    const src = (e ?? a)!;
    const identity: CounterIdentity = { scope: src.scope, scopeKey: src.scopeKey, periodKey: src.periodKey };
    const ea = e && { reserved: e.reserved, settled: e.settled };
    const aa = a && { reserved: a.reserved, settled: a.settled };
    if (isZero(ea) && isZero(aa)) continue;
    if (ea && !isZero(ea) && aa === null) out.push({ kind: "MISSING_COUNTER", identity, expected: ea, actual: null });
    else if (aa && !isZero(aa) && (ea === null || isZero(ea)))
      out.push({ kind: "UNEXPECTED_COUNTER", identity, expected: ea, actual: aa });
    else if (ea && aa && (ea.reserved !== aa.reserved || ea.settled !== aa.settled))
      out.push({ kind: "AMOUNT_MISMATCH", identity, expected: ea, actual: aa });
  }
  return out;
}
