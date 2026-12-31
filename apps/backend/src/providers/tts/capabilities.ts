/**
 * TASK 14F.1: the TTS equivalent of pricing.ts's TtsModelPricing/
 * TTS_PRICING_TABLE, but for REQUEST-SIZE limits rather than cost. A
 * separate table on purpose - keyed the same way ("<provider>:<model>",
 * matching exactly what's persisted on GenerationJob.provider/.model),
 * but request-size and pricing are independent facts about a model and
 * deserve independent, independently-reviewable entries rather than one
 * bloated "everything about a model" table.
 *
 * Origin: Task 14F's audit found that voice.service.ts's
 * MAX_TTS_REQUEST_CHARS (4,500) was never a real ElevenLabs limit - it
 * was a conservative Task 14C placeholder, picked only because
 * multi-chunk MP3 concatenation couldn't be verified safe at the time
 * (see voice.service.ts's own doc comment on that history, still
 * present). The REAL eleven_flash_v2_5 per-request limit, confirmed
 * live against ElevenLabs' current docs during the Task 14F audit, is
 * 40,000 characters - not 4,500. This table replaces that one
 * provider-wide guess with an explicit, per-model, sourced figure.
 *
 * IMPORTANT: `providerMaxCharactersPerRequest` is NOT a provider-wide
 * ElevenLabs limit - it is specific to one (provider, model) pair.
 * Different ElevenLabs models have different limits (e.g.
 * eleven_multilingual_v2 is documented at 10,000, not 40,000). Adding or
 * changing a TTS model elsewhere in this codebase (pricing.ts,
 * elevenLabsProvider.ts, env.ts's ELEVENLABS_MODEL_ID default, etc.)
 * requires adding or reviewing that model's own entry here too - there
 * is no inheritance or fallback between entries, and
 * getTtsModelCapability below deliberately never guesses one model's
 * limit from another's (see its own doc comment).
 */
export interface TtsModelCapability {
  provider: string;
  modelId: string;
  /**
   * The provider's own documented maximum characters per single
   * text-to-speech request. This is the real external ceiling - never
   * adjusted for our own safety margin (see safeMaxCharactersPerRequest
   * below, which is the one callers should actually use).
   */
  providerMaxCharactersPerRequest: number;
  /**
   * `providerMaxCharactersPerRequest` minus a small, FIXED safety
   * margin - this is the number voice.service.ts actually compares
   * normalized narration length against. The margin exists only to
   * hedge against the provider's own documentation drifting slightly
   * before this entry's `lastVerified` date is refreshed - it is
   * deliberately small and fixed, not a large percentage-based buffer,
   * because ElevenLabs' continuity fields (previous_text/next_text/
   * previous_request_ids/next_request_ids - see Task 14F's audit
   * report, Section 2) are documented as separate request fields with
   * no stated shared budget against the `text` field's own limit, so no
   * headroom needs to be reserved for them here.
   */
  safeMaxCharactersPerRequest: number;
  /** Output formats this model is known to support for our usage (informational; not yet consumed by any format-selection logic - MP3 is still the only Task 14 output format). */
  supportedOutputFormats: string[];
  continuity: {
    supportsPreviousRequestIds: boolean;
    supportsNextRequestIds: boolean;
    /** Per ElevenLabs' documented cap on each of previous_request_ids/next_request_ids. */
    maxRequestIdsPerDirection: number;
  };
  /** Where this entry's figures came from, for future audit/refresh - same convention as pricing.ts's TtsModelPricing.source. */
  source: string;
  /** ISO date this entry was last confirmed against the source - same convention as pricing.ts's TtsModelPricing.lastVerified. */
  lastVerified: string;
}

/**
 * Keyed by "<provider>:<model>", matching exactly what's persisted on
 * GenerationJob.provider/.model for a "voice" stage job (see
 * generation.service.ts's resolveProviderForStage), and matching
 * pricing.ts's TTS_PRICING_TABLE's own keying convention exactly.
 *
 * Confirmed 2026-10-30 (Task 14F audit) against ElevenLabs' current
 * models documentation: https://elevenlabs.io/docs/overview/models -
 * eleven_flash_v2_5's documented per-request character limit is 40,000.
 * (That same page also lists eleven_flash_v2: 30,000,
 * eleven_multilingual_v2: 10,000, eleven_v3: 5,000, eleven_v4: 10,000 -
 * none of those are configured here because Task 14 only supports
 * eleven_flash_v2_5 today; add an entry, sourced the same way, before
 * ever pointing ELEVENLABS_MODEL_ID at a different model.)
 *
 * Continuity fields (previous_request_ids/next_request_ids) confirmed
 * from ElevenLabs' text-to-speech "convert" endpoint reference: both
 * capped at a maximum of 3 entries each.
 */
const TTS_MODEL_CAPABILITIES: Record<string, TtsModelCapability> = {
  "elevenlabs:eleven_flash_v2_5": {
    provider: "elevenlabs",
    modelId: "eleven_flash_v2_5",
    providerMaxCharactersPerRequest: 40000,
    // 40,000 - 500 = our small, fixed, documentation-drift safety
    // margin (see this file's own doc comment on
    // TtsModelCapability.safeMaxCharactersPerRequest for why it's this
    // small and not a percentage-based buffer).
    safeMaxCharactersPerRequest: 39500,
    supportedOutputFormats: ["mp3_44100_128"],
    continuity: {
      supportsPreviousRequestIds: true,
      supportsNextRequestIds: true,
      maxRequestIdsPerDirection: 3,
    },
    source: "https://elevenlabs.io/docs/overview/models",
    lastVerified: "2026-10-30",
  },
  // The mock provider has no real request-size ceiling at all (it's a
  // local fixture, not a network call), but it is given an explicit
  // entry anyway - mirroring the real configured model's limit - so
  // local/dev/test behavior exercises the SAME "does this narration fit
  // in one request" decision path a real eleven_flash_v2_5 job would,
  // rather than silently skipping it. This also means
  // getTtsModelCapability never needs a "mock bypasses this check"
  // special case anywhere else in the codebase.
  "mock:mock": {
    provider: "mock",
    modelId: "mock",
    providerMaxCharactersPerRequest: 40000,
    safeMaxCharactersPerRequest: 40000,
    supportedOutputFormats: ["mp3"],
    continuity: {
      supportsPreviousRequestIds: false,
      supportsNextRequestIds: false,
      maxRequestIdsPerDirection: 0,
    },
    source: "n/a - local mock provider, no real per-request ceiling; mirrors eleven_flash_v2_5's limit for dev/test parity only",
    lastVerified: "2026-10-30",
  },
};

/**
 * Thrown when a (provider, model) pair has no TTS capability entry.
 * Deliberately fails loud and NEVER falls back to another model's
 * limits - mirroring pricing.ts's UnknownTtsModelPricingError exactly
 * (same design-decision shape: never guess a safety-critical limit for
 * an unconfigured model; require an explicit, reviewed entry first).
 */
export class UnknownTtsModelCapabilityError extends Error {
  constructor(
    public provider: string,
    public model: string,
  ) {
    super(
      `No TTS request-size capability configured for provider "${provider}" model "${model}". ` +
        "Add an entry to TTS_MODEL_CAPABILITIES in providers/tts/capabilities.ts (sourced from that " +
        "provider's own current published documentation) before this model can generate voice audio.",
    );
    this.name = "UnknownTtsModelCapabilityError";
  }
}

export function getTtsModelCapability(provider: string, model: string): TtsModelCapability {
  const capability = TTS_MODEL_CAPABILITIES[`${provider}:${model}`];
  if (!capability) {
    throw new UnknownTtsModelCapabilityError(provider, model);
  }
  return capability;
}
