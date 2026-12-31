import { estimateMaxCost, type CallEstimate } from "./budgetGuard";
import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";
import type { RealPlannerConfig } from "./realPlannerConfig";

/**
 * A4-R3-1 (D5). PURE, DETERMINISTIC quote-ceiling calculation for a FUTURE slide-plan generation job. Nothing calls it
 * yet: it is not wired to the quote service, the worker, billing or any provider. It reads no database, no account, no
 * balance, no configuration source and opens no connection. Every input is explicit.
 *
 * WHAT IT RECONCILES
 *  - the planner budget guard (`estimateMaxCost`): the worst-case provider cost in INTEGER micro-USD, which already
 *    includes the configured safety margin on input tokens, the tool-use overhead, the output-token cap and every
 *    permitted call;
 *  - the repository's USD -> credit conversion: customerUsd = providerUsd / (1 - targetGrossMargin), credits =
 *    ceil(customerUsd / usdPerCredit) (the formula `usdCostToCredits` applies in providers/ai/pricing.ts). The two
 *    conversion settings are passed in by the caller; this module never reads them from anywhere.
 *
 * ROUNDING: the conversion is done in exact integer (BigInt) arithmetic on micro-USD, parts-per-million margin and
 * micro-USD per credit, so no floating-point error can push the reserved credits BELOW what the provider-cost ceiling
 * needs. The reserved credits are the larger of that exact figure and the floating-point formula the other stages use
 * (so a plan quote is never lower than the same cost quoted by an existing stage). A cost that is not exactly a whole
 * number of credits always rounds UP. Anything that cannot be represented exactly fails closed.
 */
export const QUOTE_CEILING_VERSION = "r3-1-slide-plan-quote-ceiling-1";
export const QUOTE_PRICING_MODEL = "slide-plan-quote-ceiling-v1";

const MILLION = 1_000_000n;

export interface QuoteCeilingInput {
  /** Planner configuration: model, token caps, safety margin, maxCalls, cost cap. Validated by the budget guard. */
  config: RealPlannerConfig;
  /** The exact final prompt texts (system, user) that would be sent. */
  promptTexts: readonly string[];
  /** Customer gross margin as a fraction in [0, 1). At most 6 decimal places. */
  targetGrossMargin: number;
  /** Customer-facing USD value of one credit. Positive, at most 6 decimal places, at least $0.000001. */
  usdPerCredit: number;
}

export interface QuoteCeiling {
  version: typeof QUOTE_CEILING_VERSION;
  basis: "ESTIMATED_MAXIMUM_NOT_AN_ACTUAL_CHARGE";
  modelId: string;
  maxCalls: number;
  /** Raw (heuristic) and margin-adjusted input tokens of the first call, and the output cap per call. */
  inputTokensRaw: number;
  inputTokensWithMargin: number;
  maxOutputTokens: number;
  calls: readonly CallEstimate[];
  /** Worst-case provider cost across all permitted calls, integer micro-USD. The future run budget must not exceed it. */
  maxProviderCostMicroUsd: number;
  /** Conversion settings in exact integer form. */
  targetGrossMarginPpm: number;
  microUsdPerCredit: number;
  /** Credits needed, computed in exact integer arithmetic (rounded up). */
  exactCredits: number;
  /** Credits by the floating-point formula used elsewhere in the repository (rounded up). */
  floatFormulaCredits: number;
  /** The credit ceiling to reserve: max(exactCredits, floatFormulaCredits). Never below what the cost needs. */
  reservedCredits: number;
  pricingSources: readonly string[];
  pricingLastVerified: string;
  /** Plain JSON suitable for a later `costDriversJson` (nothing here is persisted by this module). */
  costDrivers: Record<string, unknown>;
}

export type QuoteCeilingResult =
  { ok: true; ceiling: QuoteCeiling } | { ok: false; diagnostics: PlannerDiagnostic[] };

/** Scales a decimal setting to an integer number of millionths, or null when it is not exactly representable. */
function toMillionths(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const scaled = value * 1_000_000;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded)) return null;
  // The setting must be a value with at most 6 decimals: tolerate only binary representation noise.
  if (Math.abs(scaled - rounded) > 1e-4) return null;
  return rounded;
}

/**
 * ceil( microUsd / (1 - margin) / usdPerCredit ) in exact integers:
 * ceil( microUsd * 1e6 * 1e6 / ((1e6 - marginPpm) * microUsdPerCredit * 1e6) ) simplifies to
 * ceil( microUsd * 1e6 / ((1e6 - marginPpm) * microUsdPerCredit) ).
 * Returns null when the inputs are invalid or the result exceeds Number.MAX_SAFE_INTEGER.
 */
export function microUsdToReservedCredits(
  microUsd: number,
  marginPpm: number,
  microUsdPerCredit: number,
): number | null {
  if (!Number.isSafeInteger(microUsd) || microUsd <= 0) return null;
  if (!Number.isSafeInteger(marginPpm) || marginPpm < 0 || marginPpm >= 1_000_000) return null;
  if (!Number.isSafeInteger(microUsdPerCredit) || microUsdPerCredit < 1) return null;
  const numerator = BigInt(microUsd) * MILLION;
  const denominator = (MILLION - BigInt(marginPpm)) * BigInt(microUsdPerCredit);
  const credits = (numerator + denominator - 1n) / denominator;
  if (credits > BigInt(Number.MAX_SAFE_INTEGER) || credits < 1n) return null;
  return Number(credits);
}

export function computeSlidePlanQuoteCeiling(input: QuoteCeilingInput): QuoteCeilingResult {
  const marginPpm = toMillionths(input.targetGrossMargin);
  const perCredit = toMillionths(input.usdPerCredit);
  const settings: PlannerDiagnostic[] = [];
  if (marginPpm === null || marginPpm < 0 || marginPpm >= 1_000_000)
    settings.push(
      blocking(
        "quote-invalid-margin",
        "targetGrossMargin",
        "must be a number from 0 up to (not including) 1 with at most 6 decimal places",
      ),
    );
  if (perCredit === null || perCredit < 1)
    settings.push(
      blocking(
        "quote-invalid-credit-value",
        "usdPerCredit",
        "must be a positive number of at least 0.000001 with at most 6 decimal places",
      ),
    );
  if (settings.length) return { ok: false, diagnostics: settings };

  const budget = estimateMaxCost(input.config, input.promptTexts);
  if (!budget.ok) return { ok: false, diagnostics: budget.diagnostics };
  const est = budget.estimate;
  const cost = est.estimatedMaxCostMicroUsd;

  const exact = microUsdToReservedCredits(cost, marginPpm as number, perCredit as number);
  if (exact === null)
    return {
      ok: false,
      diagnostics: [
        blocking(
          "quote-credit-overflow",
          "reservedCredits",
          "the credit ceiling cannot be represented as a safe positive integer",
        ),
      ],
    };
  // The same floating-point expression the other stages use (usdCostToCredits), kept so a plan is never quoted below it.
  const floatCredits = Math.ceil(cost / 1_000_000 / (1 - input.targetGrossMargin) / input.usdPerCredit);
  if (!Number.isSafeInteger(floatCredits) || floatCredits < 1)
    return {
      ok: false,
      diagnostics: [
        blocking("quote-credit-overflow", "floatFormulaCredits", "the conversion is not a safe positive integer"),
      ],
    };
  const reserved = Math.max(exact, floatCredits);
  const first = est.calls[0] as CallEstimate;
  const ceiling: QuoteCeiling = {
    version: QUOTE_CEILING_VERSION,
    basis: est.basis,
    modelId: est.modelId,
    maxCalls: est.maxCalls,
    inputTokensRaw: first.inputTokensRaw,
    inputTokensWithMargin: first.inputTokensWithMargin,
    maxOutputTokens: first.maxOutputTokens,
    calls: est.calls,
    maxProviderCostMicroUsd: cost,
    targetGrossMarginPpm: marginPpm as number,
    microUsdPerCredit: perCredit as number,
    exactCredits: exact,
    floatFormulaCredits: floatCredits,
    reservedCredits: reserved,
    pricingSources: est.pricingSources,
    pricingLastVerified: est.pricingLastVerified,
    costDrivers: {
      pricingModel: QUOTE_PRICING_MODEL,
      quoteCeilingVersion: QUOTE_CEILING_VERSION,
      model: est.modelId,
      maxCalls: est.maxCalls,
      estimatedInputTokens: first.inputTokensWithMargin,
      maxOutputTokens: first.maxOutputTokens,
      maxProviderCostMicroUsd: cost,
      targetGrossMarginPpm: marginPpm,
      microUsdPerCredit: perCredit,
      baseCredits: reserved,
    },
  };
  return { ok: true, ceiling };
}
