import {
  ProviderSpendConfigError,
  validateLockTimeoutMs,
  validateProviderSpendConfig,
  type ProviderSpendConfig,
} from "../providerSpend/providerSpend.config";

/**
 * A4-R3-4C.3 (D-C3.3, D-C3.4). Slide Plan PRODUCTION configuration: the activation switch and the provider-spend /
 * runtime values, parsed STRICTLY from a plain string record.
 *
 * PURE: no `process.env` access, no `config/env` import, no Prisma, no SDK. The caller supplies the record, so the result
 * is deterministic for the supplied configuration. Nothing here is validated at process start: an invalid Slide Plan value
 * makes ONLY Slide Plan production generation unavailable (fail closed); it never prevents the application from starting
 * and never affects any other workflow.
 *
 * FAIL CLOSED, NO REPAIR: a missing, blank, malformed, negative, fractional, overflowing or inconsistent value is an error.
 * Nothing is clamped, defaulted or "fixed". Example values are documented in `.env.example`; they are NOT applied
 * implicitly when a variable is missing.
 *
 * Reuses `validateProviderSpendConfig` (the R3-4C.2 contract) for every range and cross-field rule; there is no second
 * validator. The result is the ONE canonical `ProviderSpendConfig` for future production spend integration. Money stays
 * integer micro-USD in BigInt.
 */

/** Activation switch. Only the exact lowercase string "true" enables it; missing or exactly "false" disables it. */
export const SLIDE_PLAN_PRODUCTION_ENABLED_VAR = "SLIDE_PLAN_PRODUCTION_ENABLED";

/** Environment variable names for the financial limits (integer micro-USD, decimal digits only). */
export const SLIDE_PLAN_SPEND_ENV = Object.freeze({
  perJobCeilingMicroUsd: "SLIDE_PLAN_SPEND_PER_JOB_CEILING_MICRO_USD",
  globalDailyMicroUsd: "SLIDE_PLAN_SPEND_GLOBAL_DAILY_MICRO_USD",
  userDailyMicroUsd: "SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD",
  userMonthlyMicroUsd: "SLIDE_PLAN_SPEND_USER_MONTHLY_MICRO_USD",
  globalDailyFailedCostMicroUsd: "SLIDE_PLAN_SPEND_GLOBAL_DAILY_FAILED_COST_MICRO_USD",
});
/** Concurrency and timing variables (whole numbers; milliseconds for the timings). */
export const SLIDE_PLAN_RUNTIME_ENV = Object.freeze({
  maxConcurrentSends: "SLIDE_PLAN_MAX_CONCURRENT_SENDS",
  wholeCallDeadlineMs: "SLIDE_PLAN_WHOLE_CALL_DEADLINE_MS",
  persistenceBudgetMs: "SLIDE_PLAN_PERSISTENCE_BUDGET_MS",
  safetyMarginMs: "SLIDE_PLAN_SAFETY_MARGIN_MS",
  preflightBudgetMs: "SLIDE_PLAN_PREFLIGHT_BUDGET_MS",
  lockTimeoutMs: "SLIDE_PLAN_LOCK_TIMEOUT_MS",
});
/** The stale-worker threshold is the EXISTING application variable (no duplicate). The caller passes its validated value. */
export const STALE_JOB_TIMEOUT_ENV = "GENERATION_JOB_STALE_TIMEOUT_MS";

export type SlidePlanEnvRecord = Readonly<Record<string, string | undefined>>;

export type ActivationSwitch = "enabled" | "disabled" | "malformed";

/** Exactly "true" enables; exactly "false" or a missing variable disables; EVERYTHING else is malformed (and never enabled). */
export function parseActivationSwitch(raw: unknown): ActivationSwitch {
  if (raw === undefined) return "disabled";
  if (raw === "true") return "enabled";
  if (raw === "false") return "disabled";
  return "malformed";
}

/** Canonical non-negative decimal integer: digits only, no sign, space, separator, exponent or leading zero. */
const DIGITS = /^(0|[1-9][0-9]*)$/;
const MAX_MONEY_DIGITS = 19;
const MAX_NUMBER_DIGITS = 15;

function moneyOf(raw: string | undefined): bigint | null {
  if (typeof raw !== "string" || !DIGITS.test(raw) || raw.length > MAX_MONEY_DIGITS) return null;
  return BigInt(raw);
}
function wholeOf(raw: string | undefined): number | null {
  if (typeof raw !== "string" || !DIGITS.test(raw) || raw.length > MAX_NUMBER_DIGITS) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * R3-4C.5B.3 (D-C4.48). The configuration the EXPIRY-ONLY maintenance needs: exactly ONE value, the financial lock timeout. No limit and no other timing is read,
 * no default exists, and an absent or invalid value is reported (never replaced). It says nothing about whether SENDING is configured.
 */
export function parseSlidePlanMaintenanceConfig(source: SlidePlanEnvRecord): { ok: true; lockTimeoutMs: number } | { ok: false; fields: string[] } {
  const n = wholeOf(source[SLIDE_PLAN_RUNTIME_ENV.lockTimeoutMs]);
  try {
    return { ok: true, lockTimeoutMs: validateLockTimeoutMs(n) };
  } catch {
    return { ok: false, fields: ["timings.lockTimeoutMs"] };
  }
}

export type SlidePlanProductionConfigResult =
  | { ok: true; config: ProviderSpendConfig }
  /** `fields` name the offending configuration fields (never a value). `kind` selects the internal reason. */
  | { ok: false; kind: "financial" | "runtime"; fields: readonly string[] };

const kindOf = (field: string): "financial" | "runtime" =>
  field.startsWith("timings.") ? "runtime" : "financial";

/** Parses the spend/runtime variables and validates them with the R3-4C.2 contract. Never throws. */
export function parseSlidePlanProductionConfig(
  source: SlidePlanEnvRecord,
  staleJobTimeoutMs: unknown,
): SlidePlanProductionConfigResult {
  const L = SLIDE_PLAN_SPEND_ENV;
  const R = SLIDE_PLAN_RUNTIME_ENV;
  const bad: string[] = [];
  const money = (field: keyof typeof L): bigint | undefined => {
    const v = moneyOf(source[L[field]]);
    if (v === null) {
      bad.push(`limits.${field}`);
      return undefined;
    }
    return v;
  };
  const whole = (field: keyof typeof R, group: "limits" | "timings"): number | undefined => {
    const v = wholeOf(source[R[field]]);
    if (v === null) {
      bad.push(`${group}.${field}`);
      return undefined;
    }
    return v;
  };
  const limits = {
    perJobCeilingMicroUsd: money("perJobCeilingMicroUsd"),
    globalDailyMicroUsd: money("globalDailyMicroUsd"),
    userDailyMicroUsd: money("userDailyMicroUsd"),
    userMonthlyMicroUsd: money("userMonthlyMicroUsd"),
    globalDailyFailedCostMicroUsd: money("globalDailyFailedCostMicroUsd"),
    maxConcurrentSends: whole("maxConcurrentSends", "limits"),
  };
  const timings = {
    wholeCallDeadlineMs: whole("wholeCallDeadlineMs", "timings"),
    persistenceBudgetMs: whole("persistenceBudgetMs", "timings"),
    safetyMarginMs: whole("safetyMarginMs", "timings"),
    preflightBudgetMs: whole("preflightBudgetMs", "timings"),
    staleJobTimeoutMs:
      typeof staleJobTimeoutMs === "number" && Number.isSafeInteger(staleJobTimeoutMs) ? staleJobTimeoutMs : undefined,
    lockTimeoutMs: whole("lockTimeoutMs", "timings"),
  };
  if (timings.staleJobTimeoutMs === undefined) bad.push("timings.staleJobTimeoutMs");
  // A malformed or missing variable is reported on its own; the shared validator is not given a half-built object.
  if (bad.length) return { ok: false, kind: bad.some((f) => kindOf(f) === "financial") ? "financial" : "runtime", fields: bad };
  try {
    return { ok: true, config: validateProviderSpendConfig({ limits, timings }) };
  } catch (e) {
    const fields = e instanceof ProviderSpendConfigError ? e.fields : ["config"];
    return { ok: false, kind: fields.some((f) => kindOf(f) === "financial") ? "financial" : "runtime", fields };
  }
}
