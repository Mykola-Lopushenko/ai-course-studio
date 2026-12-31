import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * Unit tests for providers/ai/pricing.ts - the centralized provider/model
 * pricing table and the real-usage -> provider USD cost -> customer USD
 * price -> whole app credits pipeline (see config/env.ts). No DB, no network, no SDK - pure function tests against
 * the one "anthropic:claude-sonnet-5-5" pricing entry sourced from
 * Anthropic's published Claude Platform docs (see pricing.ts's own doc
 * comment for the source URL/date).
 *
 * TARGET_GROSS_MARGIN/USD_PER_CREDIT tests re-import the module fresh
 * (vi.resetModules) after mutating process.env, mirroring the existing
 * pattern in tests/env.test.ts, so each test observes the env values it
 * set rather than whatever was cached from a previous test's import.
 */

describe("pricing.ts", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  // --- A/G: provider USD cost calculation from input+output token usage --

  it("computes provider USD cost from input + output token usage (no cache)", async () => {
    const { computeProviderUsdCost } = await import("../src/providers/ai/pricing");

    // 100 input tokens @ $2.00/1M + 50 output tokens @ $10.00/1M
    // = 0.0001 * 2.0 + 0.00005 * 10.0 = 0.0002 + 0.0005 = 0.0007
    const cost = computeProviderUsdCost("anthropic", "claude-sonnet-5-5", {
      inputTokens: 100,
      outputTokens: 50,
    });
    expect(cost).toBeCloseTo(0.0007, 10);
  });

  it("treats missing/undefined usage fields as zero", async () => {
    const { computeProviderUsdCost } = await import("../src/providers/ai/pricing");
    const cost = computeProviderUsdCost("anthropic", "claude-sonnet-5-5", {});
    expect(cost).toBe(0);
  });

  // --- H: cache token pricing ---------------------------------------------

  it("prices cache-read tokens unconditionally (no TTL decision needed)", async () => {
    const { computeProviderUsdCost } = await import("../src/providers/ai/pricing");
    // 1,000,000 cache-read tokens @ $0.10/1M = $0.10
    const cost = computeProviderUsdCost("anthropic", "claude-sonnet-5-5", {
      cacheReadInputTokens: 1_000_000,
    });
    expect(cost).toBeCloseTo(0.1, 10);
  });

  it("prices cache-creation tokens at the 5-minute rate when cacheTtl is '5m'", async () => {
    const { computeProviderUsdCost } = await import("../src/providers/ai/pricing");
    // 1,000,000 cache-write tokens @ $2.50/1M = $2.50
    const cost = computeProviderUsdCost(
      "anthropic",
      "claude-sonnet-5-5",
      { cacheCreationInputTokens: 1_000_000 },
      "5m",
    );
    expect(cost).toBeCloseTo(2.5, 10);
  });

  it("prices cache-creation tokens at the 1-hour rate when cacheTtl is '1h'", async () => {
    const { computeProviderUsdCost } = await import("../src/providers/ai/pricing");
    // 1,000,000 cache-write tokens @ $4.00/1M = $4.00
    const cost = computeProviderUsdCost(
      "anthropic",
      "claude-sonnet-5-5",
      { cacheCreationInputTokens: 1_000_000 },
      "1h",
    );
    expect(cost).toBeCloseTo(4.0, 10);
  });

  it("throws clearly when cache-creation tokens are reported but no TTL was specified", async () => {
    const { computeProviderUsdCost } = await import("../src/providers/ai/pricing");
    expect(() =>
      computeProviderUsdCost("anthropic", "claude-sonnet-5-5", { cacheCreationInputTokens: 50 }, "none"),
    ).toThrow(/no cache TTL was specified/);
  });

  // --- I: unknown provider/model fails clearly, never charges zero -------

  it("throws UnknownModelPricingError for an unrecognized provider/model pair", async () => {
    const { computeProviderUsdCost, UnknownModelPricingError } = await import("../src/providers/ai/pricing");
    expect(() =>
      computeProviderUsdCost("anthropic", "claude-opus-5", { inputTokens: 100, outputTokens: 50 }),
    ).toThrow(UnknownModelPricingError);
  });

  it("getModelPricing throws for an unknown model instead of returning a zero-cost fallback", async () => {
    const { getModelPricing, UnknownModelPricingError } = await import("../src/providers/ai/pricing");
    expect(() => getModelPricing("openai", "gpt-6.1-sol")).toThrow(UnknownModelPricingError);
  });

  // --- B/C/E/F: providerUsdCost -> customer price (target margin) ->
  // whole credits via $0.01/credit, rounded UP ----------------------------

  it("converts provider USD cost to credits using the configured gross margin and $0.01/credit", async () => {
    process.env.TARGET_GROSS_MARGIN = "0.60";
    process.env.USD_PER_CREDIT = "0.01";
    const { usdCostToCredits } = await import("../src/providers/ai/pricing");

    // customerUsd = 0.0007 / (1 - 0.60) = 0.0007 / 0.40 = 0.00175
    // credits = ceil(0.00175 / 0.01) = ceil(0.175) = 1
    expect(usdCostToCredits(0.0007)).toBe(1);
  });

  it("rounds the final credit charge UP to the next whole credit (ceil, never floor/round)", async () => {
    const { usdCostToCredits } = await import("../src/providers/ai/pricing");
    // customerUsd = 1.00 / 0.40 = 2.50; credits = ceil(2.50/0.01) = 250 exactly, so use
    // a case whose un-ceiled value is not a whole number to prove rounding
    // direction specifically (1.001 credits worth should still cost 2, not 1).
    const costForOneAndAFraction = 0.01 * 1.001 * 0.4; // -> customerUsd = 0.01 * 1.001; credits before ceil = 1.001
    expect(usdCostToCredits(costForOneAndAFraction, 0.6, 0.01)).toBe(2);
  });

  it("never returns fractional credits", async () => {
    const { usdCostToCredits } = await import("../src/providers/ai/pricing");
    const credits = usdCostToCredits(0.000123456, 0.6, 0.01);
    expect(Number.isInteger(credits)).toBe(true);
  });

  // --- D: configurable gross margin ---------------------------------------

  it("supports a configurable (non-default) gross margin", async () => {
    const { usdCostToCredits } = await import("../src/providers/ai/pricing");
    // At a 50% margin: customerUsd = providerUsdCost / 0.50 = 2x the raw cost.
    // providerUsdCost = 0.005 -> customerUsd = 0.01 -> credits = ceil(0.01/0.01) = 1
    expect(usdCostToCredits(0.005, 0.5, 0.01)).toBe(1);
    // Same raw cost at a 60% margin yields a larger customerUsd
    // (0.005 / 0.40 = 0.0125) and rounds up to 2 credits -
    // use a larger cost to show the margin actually changes the result:
    // at 0.05 raw cost, 50% margin -> customerUsd=0.10 -> 10 credits;
    // 60% margin -> customerUsd=0.125 -> 13 credits.
    expect(usdCostToCredits(0.05, 0.5, 0.01)).toBe(10);
    expect(usdCostToCredits(0.05, 0.6, 0.01)).toBe(13);
  });

  // --- E: $0.01-per-credit conversion specifically ------------------------

  it("applies the configured USD-per-credit rate", async () => {
    const { usdCostToCredits } = await import("../src/providers/ai/pricing");
    // At 0% margin, customerUsd === providerUsdCost, so a $1.00 cost is
    // exactly 100 credits at $0.01/credit, or 10 credits at $0.10/credit -
    // isolating USD_PER_CREDIT's effect from the margin calculation.
    expect(usdCostToCredits(1, 0, 0.01)).toBe(100);
    expect(usdCostToCredits(1, 0, 0.1)).toBe(10);
  });

  // --- usageToCredits one-shot convenience --------------------------------

  it("usageToCredits combines computeProviderUsdCost and usdCostToCredits in one call", async () => {
    process.env.TARGET_GROSS_MARGIN = "0.60";
    process.env.USD_PER_CREDIT = "0.01";
    const { usageToCredits } = await import("../src/providers/ai/pricing");
    // Same inputs as the first test: providerUsdCost = 0.0007 -> 1 credit.
    expect(usageToCredits("anthropic", "claude-sonnet-5-5", { inputTokens: 100, outputTokens: 50 })).toBe(1);
  });
});
