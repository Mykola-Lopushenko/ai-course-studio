import { canonicalStringify, sha256Hex } from "./providerSpend.serialize";
import { requiredSendWindowMs } from "./providerSpend.time";

/**
 * A4-R3-4C.2. Provider spend configuration. NO environment variable is read here (wiring is R3-4C.3).
 *
 * The service takes an explicit, validated configuration. A missing, partial or invalid configuration FAILS CLOSED:
 * `validateProviderSpendConfig` throws and no send can be authorized. The values below are EXAMPLE limits for
 * a configuration layer and are used as explicit test configuration; nothing applies them implicitly.
 *
 * The per-job ceiling is an ADMISSION-CONTROL ESTIMATE, not a guaranteed maximum provider charge.
 */
export interface ProviderSpendLimits {
  /** Largest estimated ceiling one job may reserve (micro-USD). */
  perJobCeilingMicroUsd: bigint;
  globalDailyMicroUsd: bigint;
  userDailyMicroUsd: bigint;
  userMonthlyMicroUsd: bigint;
  /** Global daily failed-cost budget; potential failed exposure is reserved BEFORE the send. */
  globalDailyFailedCostMicroUsd: bigint;
  /** Concurrent authorised sends (per job stage) across all accounting periods. */
  maxConcurrentSends: number;
}

export interface ProviderSpendTimings {
  wholeCallDeadlineMs: number;
  persistenceBudgetMs: number;
  safetyMarginMs: number;
  /** Validated and recorded. Pre-send preflight is the caller's own bounded phase; acquisition does not time it. */
  preflightBudgetMs: number;
  staleJobTimeoutMs: number;
  /**
   * REQUIRED, explicit (D-C2.2, approved 1000 ms). PostgreSQL `lock_timeout` applied transaction-locally to ONE lock wait,
   * not to the whole transaction. The Prisma interactive transaction timeout (5,000 ms) still bounds the whole transaction.
   * There is no implicit default and no retry.
   */
  lockTimeoutMs: number;
}

export interface ProviderSpendConfig {
  // NOTE (D-C2.4): there is deliberately NO gate key here. The cross-period send gate belongs to the STAGE BINDING
  // (`StageBinding.gateKey`), so a caller of the production-equivalent slide-plan service cannot choose one.
  limits: ProviderSpendLimits;
  timings: ProviderSpendTimings;
}

export const PROVIDER_SPEND_APPROVED_DEFAULTS = Object.freeze({
  limits: Object.freeze({
    perJobCeilingMicroUsd: 500_000n,
    globalDailyMicroUsd: 10_000_000n,
    userDailyMicroUsd: 2_000_000n,
    userMonthlyMicroUsd: 20_000_000n,
    globalDailyFailedCostMicroUsd: 2_000_000n,
    maxConcurrentSends: 2,
  }),
  timings: Object.freeze({
    wholeCallDeadlineMs: 120_000,
    persistenceBudgetMs: 10_000,
    safetyMarginMs: 30_000,
    preflightBudgetMs: 30_000,
    staleJobTimeoutMs: 600_000,
    // D-C2.2 (approved): 1000 ms per lock wait. Environment wiring is R3-4C.3.
    lockTimeoutMs: 1_000,
  }),
});

/** Thrown for a missing or invalid configuration. `fields` names the offending fields; it never contains a value. */
export class ProviderSpendConfigError extends Error {
  readonly fields: readonly string[];
  constructor(fields: readonly string[]) {
    super(`provider spend configuration is invalid or missing: ${fields.join(", ")}`);
    this.name = "ProviderSpendConfigError";
    this.fields = fields;
  }
}

/** Slug rule shared with the database CHECK on "ProviderSendGate"."gateKey". Used for stage-binding gate keys. */
export const GATE_KEY_RE = /^[a-z][a-z0-9_:.-]{0,63}$/;
const MAX_MONEY = 9_000_000_000_000_000_000n; // far below BIGINT max; rejects absurd values
const MAX_MS = 24 * 60 * 60 * 1000;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
/** Accepts a positive bigint or a positive SAFE INTEGER number. Never a float, string, NaN or negative value. */
function microUsd(v: unknown): bigint | null {
  if (typeof v === "bigint") return v > 0n && v <= MAX_MONEY ? v : null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return BigInt(v);
  return null;
}
function ms(v: unknown, min = 1, max = MAX_MS): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : null;
}

/** Validates ONLY the financial lock timeout (the single value the expiry-only maintenance service needs). Throws ProviderSpendConfigError (fail closed). */
export function validateLockTimeoutMs(v: unknown): number {
  const r = ms(v, 100, 4_000);
  if (r === null) throw new ProviderSpendConfigError(["timings.lockTimeoutMs"]);
  return r;
}

/** Validates an untrusted configuration object. Throws ProviderSpendConfigError (fail closed) on anything wrong. */
export function validateProviderSpendConfig(raw: unknown): ProviderSpendConfig {
  const bad: string[] = [];
  if (!isObj(raw)) throw new ProviderSpendConfigError(["config"]);
  const l = isObj(raw.limits) ? raw.limits : {};
  const t = isObj(raw.timings) ? raw.timings : {};
  if (!isObj(raw.limits)) bad.push("limits");
  if (!isObj(raw.timings)) bad.push("timings");


  const perJob = microUsd(l.perJobCeilingMicroUsd);
  const globalDaily = microUsd(l.globalDailyMicroUsd);
  const userDaily = microUsd(l.userDailyMicroUsd);
  const userMonthly = microUsd(l.userMonthlyMicroUsd);
  const failed = microUsd(l.globalDailyFailedCostMicroUsd);
  const cap =
    typeof l.maxConcurrentSends === "number" &&
    Number.isSafeInteger(l.maxConcurrentSends) &&
    l.maxConcurrentSends >= 1 &&
    l.maxConcurrentSends <= 1000
      ? l.maxConcurrentSends
      : null;
  if (perJob === null) bad.push("limits.perJobCeilingMicroUsd");
  if (globalDaily === null) bad.push("limits.globalDailyMicroUsd");
  if (userDaily === null) bad.push("limits.userDailyMicroUsd");
  if (userMonthly === null) bad.push("limits.userMonthlyMicroUsd");
  if (failed === null) bad.push("limits.globalDailyFailedCostMicroUsd");
  if (cap === null) bad.push("limits.maxConcurrentSends");

  const deadline = ms(t.wholeCallDeadlineMs);
  const persistence = ms(t.persistenceBudgetMs);
  const margin = ms(t.safetyMarginMs);
  const preflight = ms(t.preflightBudgetMs);
  const stale = ms(t.staleJobTimeoutMs);
  const lockTimeout = ms(t.lockTimeoutMs, 100, 4_000);
  if (deadline === null) bad.push("timings.wholeCallDeadlineMs");
  if (persistence === null) bad.push("timings.persistenceBudgetMs");
  if (margin === null) bad.push("timings.safetyMarginMs");
  if (preflight === null) bad.push("timings.preflightBudgetMs");
  if (stale === null) bad.push("timings.staleJobTimeoutMs");
  if (lockTimeout === null) bad.push("timings.lockTimeoutMs");

  if (bad.length) throw new ProviderSpendConfigError(bad);

  // Cross-field sanity. A configuration that could never admit a send is a configuration error, not a quiet denial.
  const rel: string[] = [];
  if (perJob! > userDaily!) rel.push("limits.perJobCeilingMicroUsd>userDaily");
  if (perJob! > failed!) rel.push("limits.perJobCeilingMicroUsd>failedCost");
  if (userDaily! > userMonthly!) rel.push("limits.userDailyMicroUsd>userMonthly");
  if (userDaily! > globalDaily!) rel.push("limits.userDailyMicroUsd>globalDaily");
  if (failed! > globalDaily!) rel.push("limits.failedCost>globalDaily");
  const window = requiredSendWindowMs({
    wholeCallDeadlineMs: deadline!,
    persistenceBudgetMs: persistence!,
    safetyMarginMs: margin!,
  });
  if (stale! <= window + preflight!) rel.push("timings.staleJobTimeoutMs<=window+preflight");
  if (rel.length) throw new ProviderSpendConfigError(rel);

  return Object.freeze({
    limits: Object.freeze({
      perJobCeilingMicroUsd: perJob!,
      globalDailyMicroUsd: globalDaily!,
      userDailyMicroUsd: userDaily!,
      userMonthlyMicroUsd: userMonthly!,
      globalDailyFailedCostMicroUsd: failed!,
      maxConcurrentSends: cap!,
    }),
    timings: Object.freeze({
      wholeCallDeadlineMs: deadline!,
      persistenceBudgetMs: persistence!,
      safetyMarginMs: margin!,
      preflightBudgetMs: preflight!,
      staleJobTimeoutMs: stale!,
      lockTimeoutMs: lockTimeout!,
    }),
  });
}

/** JSON-safe snapshot persisted on each attempt (`limitConfigJson`): money as decimal strings, no secrets. */
export function providerSpendConfigSnapshot(c: ProviderSpendConfig): Record<string, unknown> {
  return {
    snapshotVersion: "r3-4c2-provider-spend-config-1",
    limits: {
      perJobCeilingMicroUsd: c.limits.perJobCeilingMicroUsd.toString(10),
      globalDailyMicroUsd: c.limits.globalDailyMicroUsd.toString(10),
      userDailyMicroUsd: c.limits.userDailyMicroUsd.toString(10),
      userMonthlyMicroUsd: c.limits.userMonthlyMicroUsd.toString(10),
      globalDailyFailedCostMicroUsd: c.limits.globalDailyFailedCostMicroUsd.toString(10),
      maxConcurrentSends: c.limits.maxConcurrentSends,
    },
    timings: { ...c.timings },
  };
}

export function providerSpendConfigFingerprint(c: ProviderSpendConfig): string {
  return sha256Hex(canonicalStringify(providerSpendConfigSnapshot(c)));
}
