import { usdCostToCredits } from "../ai/pricing";

/**
 * TASK 14 (Voice Generation) / Task 14A.1 Decision 4: the TTS equivalent
 * of providers/ai/pricing.ts's ModelPricing/PRICING_TABLE - a SEPARATE
 * table (character-rate-based, not token-rate-based), deliberately NOT
 * merged into that file's PRICING_TABLE, since a TTS provider's billing
 * unit (characters) is structurally different from an LLM's (tokens) and
 * conflating the two tables would make ModelPricing's fields mean two
 * different things depending on which kind of model a key pointed at.
 *
 * The one thing this module DOES share with providers/ai/pricing.ts is
 * the final USD-to-credits conversion step (`usdCostToCredits`, imported
 * directly, unchanged) - Task 14A.1 §2 confirmed that function is already
 * cost-driver-agnostic (it accepts any raw USD figure, however computed),
 * so there is no reason to duplicate it here. TARGET_GROSS_MARGIN/
 * USD_PER_CREDIT are untouched by this task, per Decision 4's explicit
 * instruction.
 */
export interface TtsModelPricing {
  /** USD per 1,000 input characters. */
  usdPerThousandCharacters: number;
  /** Where this rate came from, for future audit/refresh. */
  source: string;
  /** ISO date this entry's rate was last confirmed against the source. */
  lastVerified: string;
}

/**
 * Keyed by "<provider>:<model>", matching exactly what's persisted on
 * GenerationJob.provider/.model for a "voice" stage job (see
 * generation.service.ts's resolveProviderForStage) - the same convention
 * providers/ai/pricing.ts's PRICING_TABLE already uses.
 *
 * Confirmed 2026-10-28, from ElevenLabs' official current API
 * pricing page:
 * https://elevenlabs.io/pricing/api - the Flash/Turbo tier (the current
 * model name for "Flash v2.5"), $0.04 per 1,000 characters, pay-as-you-go,
 * no subscription required. This is also the table's ONLY entry on
 * purpose - Task 14 explicitly does not implement OpenAI TTS (Decision 2),
 * so there is nothing else to configure here yet.
 */
const TTS_PRICING_TABLE: Record<string, TtsModelPricing> = {
  "elevenlabs:eleven_flash_v2_5": {
    usdPerThousandCharacters: 0.04,
    source: "https://elevenlabs.io/pricing/api",
    lastVerified: "2026-10-28",
  },
  // Unlike providers/ai/pricing.ts's PRICING_TABLE (where mock-provider
  // stages never reach computeProviderUsdCost at all - they get
  // generation.service.ts's FLAT_RATE_ESTIMATED_CREDITS placeholder
  // instead, per resolveProviderForStage's "anthropic" branch gate), EVERY
  // "voice" stage quote - mock or real - goes through this module's
  // character-rate calculation unconditionally (see
  // generation.service.ts's dedicated `if (stage === "voice")`
  // early-return, which never branches on provider). That is deliberate:
  // Decision 4 is "character-count based pricing," full stop, not
  // "character-count pricing only once a real provider is configured" -
  // and TTS_PROVIDER defaults to "mock", so mock-provider voice quotes are
  // the default dev/test path and must exercise this exact cost math, not
  // a flat placeholder. This entry mirrors the real ElevenLabs rate above
  // so a mock-provider quote's estimatedCredits is a realistic, testable
  // number rather than an arbitrary one - it is never actually billed
  // against any real provider.
  "mock:mock": {
    usdPerThousandCharacters: 0.04,
    source: "mock provider - mirrors the elevenlabs rate above for deterministic dev/test quoting only",
    lastVerified: "2026-10-28",
  },
};

/**
 * Thrown when a (provider, model) pair has no TTS pricing entry.
 * Deliberately fails loud, mirroring providers/ai/pricing.ts's
 * UnknownModelPricingError exactly (same design decision: never charge
 * $0 for an unconfigured model).
 */
export class UnknownTtsModelPricingError extends Error {
  constructor(
    public provider: string,
    public model: string,
  ) {
    super(
      `No TTS pricing configured for provider "${provider}" model "${model}". ` +
        "Add an entry to TTS_PRICING_TABLE in providers/tts/pricing.ts (sourced from that " +
        "provider's own current published pricing) before this model can be billed.",
    );
    this.name = "UnknownTtsModelPricingError";
  }
}

export function getTtsModelPricing(provider: string, model: string): TtsModelPricing {
  const pricing = TTS_PRICING_TABLE[`${provider}:${model}`];
  if (!pricing) {
    throw new UnknownTtsModelPricingError(provider, model);
  }
  return pricing;
}

/**
 * Raw provider USD cost for a given character count, with NO markup/
 * margin applied - mirrors providers/ai/pricing.ts's
 * computeProviderUsdCost exactly, one level simpler (a single linear
 * character rate, no cache-tier branching - ElevenLabs' published pricing
 * has no caching concept).
 */
export function computeTtsUsdCost(provider: string, model: string, characterCount: number): number {
  const pricing = getTtsModelPricing(provider, model);
  return (characterCount / 1000) * pricing.usdPerThousandCharacters;
}

/**
 * One-shot convenience mirroring providers/ai/pricing.ts's usageToCredits:
 * character count -> provider USD cost -> app credits, via the SAME
 * usdCostToCredits conversion every other stage already uses (Task 14A.1
 * Decision 4: never a parallel credit-conversion formula).
 */
export function ttsCharacterCountToCredits(provider: string, model: string, characterCount: number): number {
  const usdCost = computeTtsUsdCost(provider, model, characterCount);
  return usdCostToCredits(usdCost);
}
