/**
 * TASK 14 (Voice Generation) / Task 14A.1 Decision 2: a PARALLEL provider
 * abstraction to providers/ai/types.ts's AiProvider, not an extension of
 * it. Text generation (AiProvider.generate) takes a stage+payload and
 * returns structured JSON; a TTS provider takes narration text and voice
 * parameters and returns an audio buffer plus character-usage metadata -
 * a different enough shape (binary output, character-based usage/billing
 * instead of token-based) that forcing it through AiProvider would mean
 * either a dishonest shared interface or special-casing "voice" inside
 * every AiProvider consumer. See generation.worker.ts's runClaimedJob,
 * which branches on `job.stage === "voice"` to call a TtsProvider instead
 * of an AiProvider, exactly like resolveProviderForStage already branches
 * on stage before AI_PROVIDER even enters the picture.
 */
export interface TtsProvider {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  generate(input: TtsGenerateInput): Promise<TtsGenerateResult>;
}

export interface TtsGenerateInput {
  /** The exact, already-normalized narration text to speak (see voice.service.ts's normalizeNarrationText). */
  text: string;
  voiceId: string;
  language?: string;
  /**
   * Provider-neutral at this layer too (Decision 4) - whatever structured
   * controls the caller resolved from the AudioVersion's own
   * voiceSettingsJson. A provider implementation maps whichever of its
   * own supported keys are present; unrecognized keys are ignored, never
   * an error (so the same input object stays valid across a future
   * provider swap).
   */
  voiceSettings?: Record<string, string | number | boolean>;
  /** Task 14 Decision 7: MP3 is the only MVP output format - no selectable format in the UI. */
  outputFormat: "mp3";
}

export interface TtsGenerateResult {
  audio: Buffer;
  mimeType: string;
  /**
   * The exact character count the provider was actually billed against -
   * NOT necessarily `input.text.length` (a provider may count differently,
   * e.g. excluding/including whitespace - see pricing.ts's own doc
   * comment). This is the ACTUAL USAGE DRIVER for billing reconciliation
   * (Task 14A.1 §7/§9), always trusted over a locally-recomputed count
   * when the provider's response states one.
   */
  characterCount: number;
  /** The provider's own request/generation id, if it exposes one - persisted into GenerationJob.usageMetadataJson, never required. */
  externalRef?: string;
  /** Bounded, non-sensitive provider metadata worth keeping for diagnostics (e.g. model id actually used). Never raw credentials or the full request/response. */
  providerMetadata?: Record<string, unknown>;
}

/**
 * Mirrors providers/ai/types.ts's GenerationValidationError: thrown for a
 * request-shape problem (e.g. an unsupported voiceId, empty text) that is
 * the CALLER's fault, never a transient provider-side failure. The worker
 * (generation.worker.ts) does not currently distinguish this from a plain
 * provider error for voice jobs (Task 14 keeps the failure-handling
 * surface deliberately simple - see that file) but the distinct error
 * type is kept for the same future-proofing reason AiProvider's
 * equivalent exists, and so a caller CAN inspect `instanceof` where it
 * matters (e.g. tests asserting on failure shape).
 */
export class TtsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtsValidationError";
  }
}

/** Thrown for a provider-side failure (network/timeout/5xx/malformed response) - never the caller's fault. */
export class TtsProviderError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "TtsProviderError";
  }
}

/**
 * One voice the provider currently offers - see voice.service.ts's catalog
 * resolution. Task 14E: expanded to carry whatever real metadata the
 * provider's own catalog response exposes (gender/description/category/
 * accent), per voice, instead of the bare {voiceId, name, language} shape
 * - never fabricated when the provider doesn't supply a field (see
 * `gender`'s own doc comment). `previewUrl` is kept here as an internal,
 * backend-only detail (NOT re-exposed on the wire as-is - see
 * voice.service.ts's `getVoicePreview`): the provider's own raw preview
 * link, used to decide HOW to serve `GET /api/voice/voices/:voiceId/preview`,
 * never sent to the frontend directly.
 */
export interface TtsVoiceCatalogEntry {
  voiceId: string;
  name: string;
  /**
   * "unspecified" is a real, honest value - this app never infers gender
   * from a voice's name. Only "female"/"male" when the provider's own
   * metadata says so.
   */
  gender: "female" | "male" | "unspecified";
  description: string | null;
  category: string | null;
  accent: string | null;
  language: string | null;
  previewUrl: string | null;
}

/** What `GET /api/voice/voices/:voiceId/preview` should actually do for one voice - see voice.service.ts's `getVoicePreview`. */
export type TtsVoicePreview =
  | { kind: "redirect"; url: string }
  | { kind: "stream"; audio: Buffer; mimeType: string }
  | { kind: "unavailable" };

/** One structured voice control the provider supports - see voice.service.ts's capability resolution. */
export interface TtsVoiceControl {
  key: string;
  label: string;
  kind: "number" | "boolean";
  min?: number;
  max?: number;
  step?: number;
  default?: number | boolean;
}

/**
 * The capability surface a TtsProvider exposes beyond plain `generate` -
 * kept as a SEPARATE, optional-to-call set of methods (not part of the
 * core TtsProvider interface above) so a minimal provider (the mock) can
 * return trivial/empty answers without the core interface growing
 * speculative required methods. voice.service.ts's catalog resolution
 * calls these directly on whichever provider is currently configured.
 */
export interface TtsCapabilityProvider {
  listVoices(): Promise<TtsVoiceCatalogEntry[]>;
  listControls(): TtsVoiceControl[];
  /**
   * Task 14E (free voice preview): resolves how to serve a preview for one
   * specific voice, WITHOUT making a billed TTS request. Preferring a
   * provider-supplied reusable sample over ever generating new audio is
   * the whole point of this method existing separately from `generate` -
   * see voice.service.ts's `getVoicePreview` and this task's own decision
   * record in docs/voice-generation.md.
   */
  getVoicePreview(voiceId: string): Promise<TtsVoicePreview>;
}
