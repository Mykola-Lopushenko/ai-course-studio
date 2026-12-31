/**
 * A4-R3-4C.3 (D-C3.1). NEUTRAL verified-model registry: the ONE authoritative source of verified model identifiers, prices
 * and token limits. It was extracted verbatim from the experimental planner configuration module, which re-exports it for
 * compatibility.
 *
 * This module is PURE DATA: no imports, no environment, no Prisma, no billing, no provider SDK, no transport, no
 * authorization, no network and no initialization side effects. Production spend code imports THIS module, so it never
 * loads the experimental authorization machinery that lives next to the planner configuration.
 *
 * Prices are INTEGER micro-USD per million tokens (USD per MTok x 1,000,000), so 1 token at $2/MTok costs exactly
 * 2,000,000 / 1,000,000 = 2 micro-USD. No floating point is used for money.
 */
export type PricingVerification = "VERIFIED_OFFICIAL_DOCS";

export interface VerifiedModel {
  modelId: string;
  inputMicroUsdPerMTok: number;
  outputMicroUsdPerMTok: number;
  /** Rates used only to price REPORTED cache tokens after the fact (conservative: the 1h write rate). */
  cacheWriteMicroUsdPerMTok: number;
  cacheReadMicroUsdPerMTok: number;
  contextWindowTokens: number;
  maxOutputTokensCeiling: number;
  verification: PricingVerification;
  /** Official documentation pages (scheme omitted on purpose: no URL literal in experimental code). */
  sources: readonly string[];
  lastVerified: string;
}

/**
 * Only the model the session is configured for. Other models appear in the official model table but are NOT listed
 * here: choosing a model is a user decision, and an unlisted model fails closed.
 */
export const VERIFIED_MODELS: Readonly<Record<string, VerifiedModel>> = Object.freeze({
  "claude-sonnet-5-5": Object.freeze({
    modelId: "claude-sonnet-5-5",
    inputMicroUsdPerMTok: 2_000_000,
    outputMicroUsdPerMTok: 10_000_000,
    cacheWriteMicroUsdPerMTok: 4_000_000,
    cacheReadMicroUsdPerMTok: 100_000,
    contextWindowTokens: 1_000_000,
    maxOutputTokensCeiling: 128_000,
    verification: "VERIFIED_OFFICIAL_DOCS" as const,
    sources: Object.freeze([
      "platform.claude.com/docs/en/about-claude/pricing",
      "platform.claude.com/docs/en/models/sonnet-5-5/overview",
      "platform.claude.com/docs/en/models/overview",
    ]),
    lastVerified: "2026-11-12",
  }),
});

/** True only for an own, listed model id. Unlisted ids (including prototype names) fail closed. */
export function isVerifiedModelId(modelId: unknown): modelId is string {
  return typeof modelId === "string" && Object.prototype.hasOwnProperty.call(VERIFIED_MODELS, modelId);
}
