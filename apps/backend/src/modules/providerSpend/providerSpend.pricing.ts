import { canonicalStringify } from "./providerSpend.serialize";

/**
 * A4-R3-4C.2.2 (D-C2.1). IMMUTABLE FROZEN PROVIDER PRICING.
 *
 * The snapshot below is derived ONCE, at authorization, by the stage binding from the trusted server-side price table, stored on
 * the attempt (`pricingSnapshotJson`, immutable by trigger and covered by the authorization fingerprint) and is the ONLY pricing
 * input for settlement and reconciliation of that attempt. Settlement never reads the current price table and there is NO fallback:
 * a missing, malformed or unsupported snapshot fails closed.
 *
 * Calculation (version "r3-4c2-token-pricing-1"; identical to the existing `tokensToMicroUsd`/`calculateActualCost` rule):
 *   cost = sum over the four dimensions of ceil(tokens x ratePerMTok / 1,000,000), integers only (BigInt), no floating point.
 * Dimensions: input, output, cache creation (write) and cache read.
 * This module is provider- and stage-agnostic: it imports no slide, generation or provider-SDK code. The rate SOURCE is chosen by the stage binding.
 * Usage semantics (identical for first settlement and trusted late reconciliation, and identical to `calculateActualCost`):
 * `input_tokens` and `output_tokens` are REQUIRED non-negative integers (absent, undefined or null is rejected, never zero).
 * `cache_creation_input_tokens` and `cache_read_input_tokens` are OPTIONAL: the installed Anthropic SDK types them `number | null`
 * and the existing approved calculation applies `?? 0`, so absent, undefined and null mean "no cache usage"; any other present
 * value must be a valid non-negative integer within the PostgreSQL INTEGER range or the whole usage is rejected.
 * Every rate is stored as a canonical decimal STRING of a non-negative integer micro-USD amount per million tokens.
 * The cost is a LOCAL calculation from provider-reported usage, not an invoice.
 */
export const FROZEN_PRICING_VERSION = "r3-4c2-token-pricing-1";
export const FROZEN_PRICING_ROUNDING = "ceil-per-dimension-then-sum";
export const MAX_RATE_MICRO_USD_PER_MTOK = 1_000_000_000_000n; // $1,000,000 per million tokens: far above any real rate
export const MAX_TOKEN_COUNT = 2_147_483_647; // PostgreSQL INTEGER (the usage columns)
export const PG_BIGINT_MAX = 9_223_372_036_854_775_807n;

export interface FrozenTokenRates {
  inputMicroUsdPerMTok: string;
  outputMicroUsdPerMTok: string;
  cacheWriteMicroUsdPerMTok: string;
  cacheReadMicroUsdPerMTok: string;
}
export interface FrozenQuoteFacts {
  maxProviderCostMicroUsd: string;
  targetGrossMarginPpm: string;
  microUsdPerCredit: string;
  reservedCredits: string;
}
export interface FrozenTokenPricing {
  pricingVersion: typeof FROZEN_PRICING_VERSION;
  provider: string;
  modelId: string;
  currency: "USD";
  rateUnit: "micro_usd_per_million_tokens";
  rounding: typeof FROZEN_PRICING_ROUNDING;
  rates: FrozenTokenRates;
  quote: FrozenQuoteFacts;
  sources: string[];
  lastVerified: string;
}

const UINT_STRING = /^(0|[1-9][0-9]{0,18})$/;
const RATE_KEYS = ["inputMicroUsdPerMTok", "outputMicroUsdPerMTok", "cacheWriteMicroUsdPerMTok", "cacheReadMicroUsdPerMTok"] as const;
const QUOTE_KEYS = ["maxProviderCostMicroUsd", "targetGrossMarginPpm", "microUsdPerCredit", "reservedCredits"] as const;
const TOP_KEYS = ["pricingVersion", "provider", "modelId", "currency", "rateUnit", "rounding", "rates", "quote", "sources", "lastVerified"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const asUint = (v: unknown): bigint | null => (typeof v === "string" && UINT_STRING.test(v) ? BigInt(v) : null);

/**
 * Strict parser. Returns the snapshot only when EVERY field is present, exactly typed and in range; `expect` additionally pins
 * the provider and model to the attempt. Anything else returns null (fail closed, no best-effort).
 */
export function parseFrozenTokenPricing(raw: unknown, expect?: { provider: string; modelId: string }): FrozenTokenPricing | null {
  if (!isObj(raw) || !exactKeys(raw, TOP_KEYS)) return null;
  if (raw.pricingVersion !== FROZEN_PRICING_VERSION) return null; // unsupported calculation version
  if (raw.currency !== "USD" || raw.rateUnit !== "micro_usd_per_million_tokens" || raw.rounding !== FROZEN_PRICING_ROUNDING) return null;
  if (typeof raw.provider !== "string" || raw.provider.length < 1 || raw.provider.length > 64) return null;
  if (typeof raw.modelId !== "string" || raw.modelId.length < 1 || raw.modelId.length > 128) return null;
  if (expect && (raw.provider !== expect.provider || raw.modelId !== expect.modelId)) return null;
  if (!isObj(raw.rates) || !exactKeys(raw.rates, RATE_KEYS)) return null;
  for (const k of RATE_KEYS) {
    const v = asUint((raw.rates as Record<string, unknown>)[k]);
    if (v === null || v > MAX_RATE_MICRO_USD_PER_MTOK) return null;
  }
  if (!isObj(raw.quote) || !exactKeys(raw.quote, QUOTE_KEYS)) return null;
  for (const k of QUOTE_KEYS) if (asUint((raw.quote as Record<string, unknown>)[k]) === null) return null;
  if (asUint((raw.quote as Record<string, unknown>).maxProviderCostMicroUsd)! > PG_BIGINT_MAX) return null;
  if (!Array.isArray(raw.sources) || raw.sources.length > 16 || !raw.sources.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200)) return null;
  if (typeof raw.lastVerified !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.lastVerified)) return null;
  return raw as unknown as FrozenTokenPricing;
}

/** Builds and validates a snapshot. Returns null if the result would not pass `parseFrozenTokenPricing`. */
export function buildFrozenTokenPricing(input: {
  provider: string;
  modelId: string;
  rates: FrozenTokenRates;
  quote: FrozenQuoteFacts;
  sources: readonly string[];
  lastVerified: string;
}): FrozenTokenPricing | null {
  const candidate = {
    pricingVersion: FROZEN_PRICING_VERSION,
    provider: input.provider,
    modelId: input.modelId,
    currency: "USD",
    rateUnit: "micro_usd_per_million_tokens",
    rounding: FROZEN_PRICING_ROUNDING,
    rates: { ...input.rates },
    quote: { ...input.quote },
    sources: [...input.sources],
    lastVerified: input.lastVerified,
  };
  return parseFrozenTokenPricing(candidate);
}

/** Deterministic text form (sorted keys) used for hashing and storage comparison. */
export const canonicalPricingText = (p: FrozenTokenPricing): string => canonicalStringify(p);

export interface PricedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  actualCostMicroUsd: bigint;
}
const tokenCount = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_TOKEN_COUNT ? v : null;
const ceilDiv = (tokens: bigint, rate: bigint): bigint => (tokens * rate + 999_999n) / 1_000_000n;

/**
 * Prices PROVIDER-REPORTED usage from the attempt's own frozen snapshot only. Missing or invalid usage returns null (never
 * zero). `cache_*` fields may be absent (0); `input_tokens` and `output_tokens` are required. Known zero usage is a known zero.
 */
export function priceUsageWithFrozenPricing(pricing: FrozenTokenPricing, usage: unknown): PricedUsage | null {
  if (!isObj(usage)) return null;
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  const cw = tokenCount(usage.cache_creation_input_tokens ?? 0);
  const cr = tokenCount(usage.cache_read_input_tokens ?? 0);
  if (input === null || output === null || cw === null || cr === null) return null;
  const r = pricing.rates;
  const cost =
    ceilDiv(BigInt(input), BigInt(r.inputMicroUsdPerMTok)) +
    ceilDiv(BigInt(output), BigInt(r.outputMicroUsdPerMTok)) +
    ceilDiv(BigInt(cw), BigInt(r.cacheWriteMicroUsdPerMTok)) +
    ceilDiv(BigInt(cr), BigInt(r.cacheReadMicroUsdPerMTok));
  if (cost > PG_BIGINT_MAX) return null;
  return { inputTokens: input, outputTokens: output, cacheCreationInputTokens: cw, cacheReadInputTokens: cr, actualCostMicroUsd: cost };
}
