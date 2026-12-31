import { env } from "../../config/env";

/**
 * Centralized provider/model pricing for real-cost credit calculation
 * (input/output tokens are the cost drivers). One place, not scattered per-model constants inside
 * individual provider adapters - see claudeProvider.ts, which imports
 * `computeProviderUsdCost`/`usdCostToCredits` from here rather than
 * computing anything cost-related itself.
 *
 * Each entry's rates must come from that provider's own current published
 * pricing - never invented. `source`/`lastVerified` make a
 * stale rate easy to spot and deliberately refresh later; this table is
 * not itself an admin-editable runtime config.
 *
 * Business parameters (TARGET_GROSS_MARGIN, USD_PER_CREDIT - how a raw USD
 * cost becomes app credits) are deliberately NOT part of this table; they
 * live in env.ts as their own explicit, documented config, independent of
 * any one provider/model's rates. See usdCostToCredits() below.
 */
export interface ModelPricing {
  /** USD per 1,000,000 input tokens. */
  inputUsdPerMillionTokens: number;
  /** USD per 1,000,000 output tokens. */
  outputUsdPerMillionTokens: number;
  /**
   * USD per 1,000,000 prompt-cache-write tokens, for a cache entry created
   * with the API's default (no explicit `ttl`) lifetime - currently a
   * 5-minute TTL. Optional because not every provider/model supports
   * prompt caching.
   */
  cacheWrite5mUsdPerMillionTokens?: number;
  /**
   * USD per 1,000,000 prompt-cache-write tokens, for a cache entry created
   * with an explicit 1-hour TTL (`cache_control: { type: "ephemeral", ttl:
   * "1h" }`). Optional, same reason as above.
   */
  cacheWrite1hUsdPerMillionTokens?: number;
  /** USD per 1,000,000 prompt-cache-read (cache-hit) tokens. */
  cacheReadUsdPerMillionTokens?: number;
  /** Where these rates came from, for future audit/refresh. */
  source: string;
  /** ISO date this entry's rates were last confirmed against the source. */
  lastVerified: string;
}

/**
 * Keyed by "<provider>:<model>", matching exactly what's persisted on
 * GenerationJob.provider/.model (generation.service.ts's createGenerationJob)
 * and what claudeProvider.ts reports as usageMetadata.model - i.e. the
 * ACTUAL model a given request used, not env.ANTHROPIC_MODEL's bare
 * default. A workspace whose `.env` overrides ANTHROPIC_MODEL is priced
 * correctly here without needing this table or env.ts's default touched.
 *
 * Confirmed 2026-10-15, from Anthropic's official Claude Platform
 * documentation (Claude Sonnet 5.5 overview):
 * https://platform.claude.com/docs/en/models/sonnet-5-5/overview
 */
const PRICING_TABLE: Record<string, ModelPricing> = {
  "anthropic:claude-sonnet-5-5": {
    inputUsdPerMillionTokens: 2.0,
    outputUsdPerMillionTokens: 10.0,
    cacheWrite5mUsdPerMillionTokens: 2.5,
    cacheWrite1hUsdPerMillionTokens: 4.0,
    cacheReadUsdPerMillionTokens: 0.1,
    source: "https://platform.claude.com/docs/en/models/sonnet-5-5/overview",
    lastVerified: "2026-10-15",
  },
};

/**
 * Thrown when a (provider, model) pair has no pricing entry. Deliberately
 * fails loud rather than falling back to $0/free - per design decision
 * ("unknown provider/model fails clearly rather than charging zero").
 */
export class UnknownModelPricingError extends Error {
  constructor(
    public provider: string,
    public model: string,
  ) {
    super(
      `No pricing configured for provider "${provider}" model "${model}". ` +
        "Add an entry to PRICING_TABLE in providers/ai/pricing.ts (sourced from that " +
        "provider's own current published pricing) before this model can be billed.",
    );
    this.name = "UnknownModelPricingError";
  }
}

export function getModelPricing(provider: string, model: string): ModelPricing {
  const pricing = PRICING_TABLE[`${provider}:${model}`];
  if (!pricing) {
    throw new UnknownModelPricingError(provider, model);
  }
  return pricing;
}

/** Token-usage fields relevant to pricing, independent of any one provider's own field-naming convention. */
export interface TokenUsageForPricing {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  cacheReadInputTokens?: number | null;
}

/**
 * Which prompt-cache TTL (if any) the request that produced `usage` was
 * configured with. Deliberately explicit, not inferred/guessed by this
 * function - a caller reporting nonzero `cacheCreationInputTokens` MUST
 * say which TTL it requested, because the two tiers are priced
 * differently (see PRICING_TABLE). "none" means the request set no
 * `cache_control` at all, which is this codebase's current reality for
 * every Claude request (claudeProvider.ts) - see that file's call site
 * for why.
 */
export type CacheTtl = "5m" | "1h" | "none";

/**
 * Raw provider USD cost for a given usage, with NO markup/margin applied -
 * literally what the provider would bill for this request. See
 * usdCostToCredits() for the separate step that turns this into app
 * credits.
 */
export function computeProviderUsdCost(
  provider: string,
  model: string,
  usage: TokenUsageForPricing,
  cacheTtl: CacheTtl = "none",
): number {
  const pricing = getModelPricing(provider, model);

  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const cacheCreationTokens = usage.cacheCreationInputTokens ?? 0;
  const cacheReadTokens = usage.cacheReadInputTokens ?? 0;

  let cacheWriteRate = 0;
  if (cacheCreationTokens > 0) {
    if (cacheTtl === "5m") {
      if (pricing.cacheWrite5mUsdPerMillionTokens == null) {
        throw new Error(
          `Usage reports cache-creation tokens but "${provider}:${model}" has no 5-minute cache-write rate configured.`,
        );
      }
      cacheWriteRate = pricing.cacheWrite5mUsdPerMillionTokens;
    } else if (cacheTtl === "1h") {
      if (pricing.cacheWrite1hUsdPerMillionTokens == null) {
        throw new Error(
          `Usage reports cache-creation tokens but "${provider}:${model}" has no 1-hour cache-write rate configured.`,
        );
      }
      cacheWriteRate = pricing.cacheWrite1hUsdPerMillionTokens;
    } else {
      // cacheTtl === "none" but cacheCreationTokens > 0 is a genuine
      // inconsistency (the provider reported cache-write tokens for a
      // request this codebase believes requested no caching) - refuse to
      // guess a rate rather than silently mispricing it.
      throw new Error(
        `Usage reports ${cacheCreationTokens} cache-creation tokens but no cache TTL was specified - ` +
          "cannot price this without assuming a rate.",
      );
    }
  }

  const million = 1_000_000;
  return (
    (inputTokens / million) * pricing.inputUsdPerMillionTokens +
    (outputTokens / million) * pricing.outputUsdPerMillionTokens +
    (cacheCreationTokens / million) * cacheWriteRate +
    (cacheReadTokens / million) * (pricing.cacheReadUsdPerMillionTokens ?? 0)
  );
}

/**
 * Converts a raw provider USD cost into whole app credits via the
 * configured target gross margin and USD-per-credit rate (both have example
 * defaults in config/env.ts):
 *
 *   customerUsd = providerUsdCost / (1 - targetGrossMargin)
 *   credits = ceil(customerUsd / usdPerCredit)
 *
 * Always rounds UP (ceil): there are no fractional credits.
 */
export function usdCostToCredits(
  providerUsdCost: number,
  targetGrossMargin = env.TARGET_GROSS_MARGIN,
  usdPerCredit = env.USD_PER_CREDIT,
): number {
  const customerUsd = providerUsdCost / (1 - targetGrossMargin);
  return Math.ceil(customerUsd / usdPerCredit);
}

/**
 * One-shot convenience: real usage -> provider USD cost -> customer USD
 * price (via target gross margin) -> whole app credits (via USD_PER_CREDIT).
 * This is what claudeProvider.ts calls for the actual post-generation
 * charge; estimateCreditsForStage (generation.service.ts) calls the two
 * lower-level functions directly for the pre-generation ceiling estimate,
 * since it works from an assumed worst-case token count rather than real
 * usage.
 */
export function usageToCredits(
  provider: string,
  model: string,
  usage: TokenUsageForPricing,
  cacheTtl: CacheTtl = "none",
): number {
  const usdCost = computeProviderUsdCost(provider, model, usage, cacheTtl);
  return usdCostToCredits(usdCost);
}
