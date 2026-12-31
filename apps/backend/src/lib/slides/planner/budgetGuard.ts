import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";
import {
  TOOL_USE_OVERHEAD_TOKENS,
  validateRealPlannerConfig,
  type RealPlannerConfig,
} from "./realPlannerConfig";

/**
 * Pre-15C Milestone P3B-1 (PREPARATION ONLY). Deterministic local budget guard. All money is INTEGER micro-USD
 * (1 USD = 1,000,000). The guard fails closed.
 *
 * It distinguishes four different things and never mixes them:
 *   1. ESTIMATED MAXIMUM cost before a request (a worst-case bound, not a prediction),
 *   2. ACTUAL token usage reported by the provider after a request,
 *   3. ACTUAL calculated cost (those tokens x the verified local price table: a local calculation, not an invoice),
 *   4. REMAINING budget (cap minus the actual calculated cost, and cap minus the committed worst case).
 *
 * LIMITATIONS: a local guard cannot guarantee the provider's final charge. Differences can come from provider billing
 * rules, cached tokens (cache TTL is unknown after the fact, so the 1h write rate is assumed), tool or schema
 * overhead the provider adds, SDK or provider retries, model-specific pricing, data-residency multipliers, batch
 * discounts and pricing changes after the verification date. The token estimate is a heuristic, not a tokenizer.
 */
export const BUDGET_GUARD_VERSION = "p3b1-budget-guard-1";

/** Heuristic: 2 tokens per 5 UTF-8 bytes (2.5 bytes/token), pessimistic for English and for id-heavy JSON. */
export function estimateInputTokens(texts: readonly string[]): number {
  let bytes = 0;
  for (const t of texts) bytes += Buffer.byteLength(t, "utf8");
  return Math.ceil((bytes * 2) / 5);
}

/** ceil(tokens x microUsdPerMTok / 1,000,000) with integers only. */
export function tokensToMicroUsd(tokens: number, microUsdPerMTok: number): number {
  return Math.floor((tokens * microUsdPerMTok + 999_999) / 1_000_000);
}

export const formatUsd = (micro: number): string => `$${(micro / 1_000_000).toFixed(6)}`;

export interface CallEstimate {
  kind: "plan" | "repair";
  inputTokensRaw: number;
  inputTokensWithMargin: number;
  maxOutputTokens: number;
  maxCostMicroUsd: number;
}

export interface BudgetEstimate {
  basis: "ESTIMATED_MAXIMUM_NOT_AN_ACTUAL_CHARGE";
  modelId: string;
  pricingSources: readonly string[];
  pricingLastVerified: string;
  calls: CallEstimate[];
  maxCalls: number;
  estimatedMaxCostMicroUsd: number;
  capMicroUsd: number;
  remainingBeforeAnyCallMicroUsd: number;
}

export type BudgetResult =
  { ok: true; estimate: BudgetEstimate } | { ok: false; diagnostics: PlannerDiagnostic[] };

/** Extra tokens a repair call carries: the previous draft (up to max output) plus the diagnostics block. */
const REPAIR_DIAGNOSTICS_TOKENS = 4_000;

/**
 * Estimates the worst-case cost of every permitted call BEFORE any request. `texts` is the final system + user prompt.
 */
export function estimateMaxCost(config: RealPlannerConfig, texts: readonly string[]): BudgetResult {
  const v = validateRealPlannerConfig(config);
  if (!v.ok) return { ok: false, diagnostics: v.diagnostics };
  const model = v.model;
  const raw = estimateInputTokens(texts);
  const withMargin =
    Math.ceil((raw * (100 + config.safetyMarginPercent)) / 100) + TOOL_USE_OVERHEAD_TOKENS;
  if (withMargin > config.maxInputTokens)
    return {
      ok: false,
      diagnostics: [
        blocking(
          "budget-input-too-large",
          "maxInputTokens",
          `estimated input ${withMargin} tokens exceeds the configured limit ${config.maxInputTokens}`,
        ),
      ],
    };
  const make = (kind: "plan" | "repair", input: number): CallEstimate => ({
    kind,
    inputTokensRaw:
      kind === "plan" ? raw : raw + config.maxOutputTokens + REPAIR_DIAGNOSTICS_TOKENS,
    inputTokensWithMargin: input,
    maxOutputTokens: config.maxOutputTokens,
    maxCostMicroUsd:
      tokensToMicroUsd(input, model.inputMicroUsdPerMTok) +
      tokensToMicroUsd(config.maxOutputTokens, model.outputMicroUsdPerMTok),
  });
  const calls: CallEstimate[] = [make("plan", withMargin)];
  if (config.maxCalls >= 2)
    calls.push(make("repair", withMargin + config.maxOutputTokens + REPAIR_DIAGNOSTICS_TOKENS));
  const total = calls.reduce((a, c) => a + c.maxCostMicroUsd, 0);
  if (!Number.isSafeInteger(total) || total <= 0)
    return {
      ok: false,
      diagnostics: [
        blocking("budget-invalid-estimate", "estimate", "the estimate is not a positive integer"),
      ],
    };
  if (total > config.maxEstimatedCostMicroUsd)
    return {
      ok: false,
      diagnostics: [
        blocking(
          "budget-over-cap",
          "maxEstimatedCostMicroUsd",
          `estimated maximum ${formatUsd(total)} exceeds the cap ${formatUsd(config.maxEstimatedCostMicroUsd)}`,
        ),
      ],
    };
  return {
    ok: true,
    estimate: {
      basis: "ESTIMATED_MAXIMUM_NOT_AN_ACTUAL_CHARGE",
      modelId: model.modelId,
      pricingSources: model.sources,
      pricingLastVerified: model.lastVerified,
      calls,
      maxCalls: config.maxCalls,
      estimatedMaxCostMicroUsd: total,
      capMicroUsd: config.maxEstimatedCostMicroUsd,
      remainingBeforeAnyCallMicroUsd: config.maxEstimatedCostMicroUsd - total,
    },
  };
}

export interface ReportedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

export interface ActualCost {
  basis: "LOCALLY_CALCULATED_FROM_REPORTED_USAGE_NOT_AN_INVOICE";
  usage: ReportedUsage;
  actualCostMicroUsd: number;
}

export type ActualCostResult =
  { ok: true; actual: ActualCost } | { ok: false; diagnostics: PlannerDiagnostic[] };

const nonNegInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** Prices REPORTED usage. Missing, negative or non-integer usage fails closed (it is never treated as zero). */
export function calculateActualCost(modelId: string, usage: unknown): ActualCostResult {
  const cfgProbe: RealPlannerConfig = {
    modelId,
    maxInputTokens: 1,
    maxOutputTokens: 1,
    maxCalls: 1,
    maxEstimatedCostMicroUsd: 1,
    safetyMarginPercent: 10,
    allowRepair: false,
  };
  const v = validateRealPlannerConfig(cfgProbe);
  if (!v.ok)
    return {
      ok: false,
      diagnostics: v.diagnostics.filter(
        (d) => d.path === "modelId" || d.code === "config-invalid-price",
      ),
    };
  const u = (usage && typeof usage === "object" ? usage : {}) as Record<string, unknown>;
  const cacheW = u.cache_creation_input_tokens ?? 0;
  const cacheR = u.cache_read_input_tokens ?? 0;
  if (
    !nonNegInt(u.input_tokens) ||
    !nonNegInt(u.output_tokens) ||
    !nonNegInt(cacheW) ||
    !nonNegInt(cacheR)
  )
    return {
      ok: false,
      diagnostics: [
        blocking(
          "usage-invalid",
          "usage",
          "reported usage is missing or not non-negative integers",
        ),
      ],
    };
  const m = v.model;
  const cost =
    tokensToMicroUsd(u.input_tokens, m.inputMicroUsdPerMTok) +
    tokensToMicroUsd(u.output_tokens, m.outputMicroUsdPerMTok) +
    tokensToMicroUsd(cacheW, m.cacheWriteMicroUsdPerMTok) +
    tokensToMicroUsd(cacheR, m.cacheReadMicroUsdPerMTok);
  return {
    ok: true,
    actual: {
      basis: "LOCALLY_CALCULATED_FROM_REPORTED_USAGE_NOT_AN_INVOICE",
      usage: {
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cacheCreationInputTokens: cacheW,
        cacheReadInputTokens: cacheR,
      },
      actualCostMicroUsd: cost,
    },
  };
}

/** Tracks the worst case COMMITTED when calls start, and the actual calculated cost recorded when they finish. */
export interface BudgetLedger {
  readonly capMicroUsd: number;
  committedMaxMicroUsd(): number;
  actualMicroUsd(): number;
  /** cap minus the actual calculated cost so far. */
  remainingActualMicroUsd(): number;
  /** cap minus the worst case committed so far (what the guard checks before the next call). */
  remainingCommittedMicroUsd(): number;
  commit(maxCostMicroUsd: number): boolean;
  recordActual(actualCostMicroUsd: number): void;
}

export function createBudgetLedger(capMicroUsd: number): BudgetLedger {
  if (!Number.isSafeInteger(capMicroUsd) || capMicroUsd <= 0)
    throw new Error("a positive integer micro-USD cap is required");
  let committed = 0;
  let actual = 0;
  return {
    capMicroUsd,
    committedMaxMicroUsd: () => committed,
    actualMicroUsd: () => actual,
    remainingActualMicroUsd: () => capMicroUsd - actual,
    remainingCommittedMicroUsd: () => capMicroUsd - committed,
    commit(max) {
      if (!Number.isSafeInteger(max) || max <= 0 || committed + max > capMicroUsd) return false;
      committed += max;
      return true;
    },
    recordActual(a) {
      if (Number.isSafeInteger(a) && a >= 0) actual += a;
    },
  };
}
