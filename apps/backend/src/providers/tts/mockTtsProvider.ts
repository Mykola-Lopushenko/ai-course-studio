import {
  TtsProviderError,
  TtsValidationError,
  type TtsCapabilityProvider,
  type TtsGenerateInput,
  type TtsGenerateResult,
  type TtsProvider,
  type TtsVoiceCatalogEntry,
  type TtsVoiceControl,
  type TtsVoicePreview,
} from "./types";

/**
 * TASK 14 (Voice Generation). Always-available stand-in used for tests and
 * local dev without an ElevenLabs API key - mirrors providers/ai/
 * mockProvider.ts's MockAiProvider exactly: returns instantly, makes no
 * network call, costs nothing real, and never calls a live TTS API.
 *
 * The returned "audio" is a deterministic, synthesized 0.3-second silent
 * MP3 (generated once, offline, via `ffmpeg -f lavfi -i anullsrc`) embedded
 * below as a base64 constant - NOT a copyrighted sample, NOT a real voice
 * recording, and the exact same bytes every time (so a test can assert on
 * its checksum/size deterministically). This is "enough valid audio
 * behavior" for the storage-write/Artifact/download path to exercise for
 * real (a real MP3 file, with a real, parseable MP3 header) without ever
 * touching a real TTS provider.
 *
 * Two test-only hooks, both opt-in via a reserved voiceId value so ordinary
 * use is unaffected (mirrors MockAiProvider's payload.forceFailure/
 * forceValidationFailure flags, adapted to this interface's narrower
 * input shape, which has no free-form payload field to hang a flag off of):
 *  - voiceId === "__force_failure__" -> throws TtsProviderError.
 *  - voiceId === "__force_validation_failure__" -> throws TtsValidationError.
 */
const SILENT_MP3_FIXTURE_BASE64 =
  "SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYwLjE2LjEwMAAAAAAAAAAAAAAA//NwwAAAAAAAAAAAAEluZm8AAAAPAAAADgAABm0ALCwsLCwsLDw8PDw8PDxNTU1NTU1NXV1dXV1dXW1tbW1tbW19fX19fX19jo6Ojo6Ojp6enp6enp6erq6urq6urr6+vr6+vr7Pz8/Pz8/P39/f39/f3+/v7+/v7+//////////AAAAAExhdmM2MC4zMQAAAAAAAAAAAAAAACQDaQAAAAAAAAZtL+ircQAAAAAAAAAAAAAAAAD/80DEAAAAA0gAAAAATEFNRTMuMTAwVVVVVVVVVVVVVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQsRbAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQMSkAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NCxKMAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NAxKQAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVMQU1FMy4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/80LEowAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVMQU1FMy4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/80DEpAAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQsSjAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQMSkAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NCxKMAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NAxKQAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVMQU1FMy4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/80LEowAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVMQU1FMy4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/80DEpAAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQsSjAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==";

/**
 * Task 14E: expanded from 2 to ~24 mock voices so local development can
 * realistically exercise a 20-30+ voice product UI (search, gender
 * filters, a compact selector) without any ElevenLabs credentials. Every
 * field here is explicitly MOCK metadata, invented for this fixture only
 * - never presented as having come from ElevenLabs (the UI only ever
 * knows "provider: mock" from the capability response, and this file's
 * own doc comment is the only place these values are defined). IDs are
 * deterministic (`mock-female-01`.."mock-male-12") so a test or a
 * developer can always predict/reference a specific mock voice; display
 * `name` is a natural first name, never the raw id, per this task's
 * explicit "use natural display names rather than exposing IDs" instruction.
 */
interface MockVoiceDefinition {
  id: string;
  name: string;
  gender: "female" | "male";
  category: string;
  accent: string;
  description: string;
}

const MOCK_FEMALE_VOICES: Omit<MockVoiceDefinition, "gender">[] = [
  { id: "mock-female-01", name: "Rachel", category: "Narration", accent: "American", description: "Warm, measured narration voice." },
  { id: "mock-female-02", name: "Maya", category: "Conversational", accent: "American", description: "Friendly, casual conversational tone." },
  { id: "mock-female-03", name: "Priya", category: "Professional", accent: "British", description: "Clear, professional delivery." },
  { id: "mock-female-04", name: "Charlotte", category: "Calm", accent: "British", description: "Soft, calming, unhurried pace." },
  { id: "mock-female-05", name: "Sofia", category: "Energetic", accent: "American", description: "Upbeat, energetic delivery." },
  { id: "mock-female-06", name: "Aisha", category: "Educational", accent: "American", description: "Clear, instructional tone, ideal for lessons." },
  { id: "mock-female-07", name: "Emma", category: "Warm", accent: "British", description: "Warm, approachable storytelling voice." },
  { id: "mock-female-08", name: "Yuki", category: "Professional", accent: "American", description: "Crisp, business-appropriate delivery." },
  { id: "mock-female-09", name: "Isabella", category: "Narration", accent: "American", description: "Rich, documentary-style narration." },
  { id: "mock-female-10", name: "Olivia", category: "Conversational", accent: "Australian", description: "Relaxed, natural conversational tone." },
  { id: "mock-female-11", name: "Grace", category: "Calm", accent: "American", description: "Gentle, soothing pace." },
  { id: "mock-female-12", name: "Noor", category: "Educational", accent: "British", description: "Patient, clear teaching voice." },
];

const MOCK_MALE_VOICES: Omit<MockVoiceDefinition, "gender">[] = [
  { id: "mock-male-01", name: "James", category: "Narration", accent: "British", description: "Deep, classic narration voice." },
  { id: "mock-male-02", name: "Marcus", category: "Professional", accent: "American", description: "Confident, professional delivery." },
  { id: "mock-male-03", name: "Diego", category: "Conversational", accent: "American", description: "Easygoing, natural conversational tone." },
  { id: "mock-male-04", name: "Hiro", category: "Calm", accent: "American", description: "Low-key, calm, steady pace." },
  { id: "mock-male-05", name: "Liam", category: "Energetic", accent: "British", description: "Bright, energetic delivery." },
  { id: "mock-male-06", name: "Kwame", category: "Educational", accent: "American", description: "Clear, instructional tone, ideal for lessons." },
  { id: "mock-male-07", name: "Noah", category: "Warm", accent: "American", description: "Friendly, warm storytelling voice." },
  { id: "mock-male-08", name: "Arjun", category: "Professional", accent: "British", description: "Polished, business-appropriate delivery." },
  { id: "mock-male-09", name: "Ethan", category: "Narration", accent: "American", description: "Rich, documentary-style narration." },
  { id: "mock-male-10", name: "Lucas", category: "Conversational", accent: "Australian", description: "Relaxed, natural conversational tone." },
  { id: "mock-male-11", name: "Samuel", category: "Calm", accent: "British", description: "Gentle, measured pace." },
  { id: "mock-male-12", name: "Tomas", category: "Educational", accent: "American", description: "Patient, clear teaching voice." },
];

const MOCK_VOICE_DEFINITIONS: MockVoiceDefinition[] = [
  ...MOCK_FEMALE_VOICES.map((v) => ({ ...v, gender: "female" as const })),
  ...MOCK_MALE_VOICES.map((v) => ({ ...v, gender: "male" as const })),
];

// Every mock voice shares the SAME tiny silent-MP3 fixture for both
// `generate` and preview playback - deliberately, per this task's explicit
// "do not create 30 large duplicated binary fixtures" instruction. Mock
// preview is about exercising the UI/plumbing locally, not demonstrating
// 24 distinct voice timbres.
const MOCK_VOICE_CATALOG: TtsVoiceCatalogEntry[] = MOCK_VOICE_DEFINITIONS.map((v) => ({
  voiceId: v.id,
  name: v.name,
  gender: v.gender,
  description: v.description,
  category: v.category,
  accent: v.accent,
  language: "en",
  // previewAvailable (the wire-level flag) is derived from this in
  // voice.service.ts's catalog mapping - every mock voice has a preview,
  // via getVoicePreview below, so this internal field is non-null here.
  previewUrl: `mock://${v.id}`,
}));

const MOCK_VOICE_IDS = new Set(MOCK_VOICE_DEFINITIONS.map((v) => v.id));

/**
 * Task 14E.4: a real Windows/browser manual smoke test found that
 * clicking "Preview voice" produced a valid, playable audio response but
 * **no audible sound** - because `getVoicePreview` below was reusing the
 * SILENT_MP3_FIXTURE_BASE64 fixture above (correct for `generate()`'s
 * tests, which only assert the bytes are a well-formed, parseable MP3
 * and never actually listen to it, but a genuinely unacceptable manual
 * preview experience - a user clicking Preview must hear something).
 *
 * This is a short (0.35s), deterministic, generated 523.25Hz (C5) sine-
 * wave chime tone - not speech, not copyrighted, safe to keep in the
 * repo - encoded as a plain 16-bit PCM mono WAV (simpler to generate
 * deterministically than a valid MP3 encoding, and just as playable by
 * every browser's <audio> element; nothing about this project's preview
 * contract requires MP3 specifically - see voice.service.ts's
 * VoicePreviewAudio, which already carries its own mimeType). A short
 * fade-in/out avoids an audible click at the start/end.
 */
const AUDIBLE_PREVIEW_FIXTURE_BASE64 =
  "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";

export class MockTtsProvider implements TtsProvider, TtsCapabilityProvider {
  readonly name = "mock-tts-provider";

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async generate(input: TtsGenerateInput): Promise<TtsGenerateResult> {
    if (input.voiceId === "__force_failure__") {
      throw new TtsProviderError("Mock TTS provider: forced provider failure for testing.");
    }
    if (input.voiceId === "__force_validation_failure__") {
      throw new TtsValidationError("Mock TTS provider: forced validation failure for testing.");
    }
    if (!input.text.trim()) {
      throw new TtsValidationError("Cannot synthesize empty narration text.");
    }

    return {
      audio: Buffer.from(SILENT_MP3_FIXTURE_BASE64, "base64"),
      mimeType: "audio/mpeg",
      // Deliberately the plain character count of the exact text this
      // mock was asked to speak - mirrors the real ElevenLabs provider's
      // character-based billing exactly, rather than inventing a
      // different mock-specific cost model (unlike MockAiProvider's
      // "80% of estimate" convention, which exists only because a real
      // token-based actual usage has no equivalent deterministic
      // analogue to fall back on for a mock).
      characterCount: input.text.length,
      externalRef: `mock-tts-${Date.now()}`,
      providerMetadata: { mock: true },
    };
  }

  async listVoices(): Promise<TtsVoiceCatalogEntry[]> {
    return MOCK_VOICE_CATALOG;
  }

  listControls(): TtsVoiceControl[] {
    // Nothing meaningful to tune on the mock provider - an empty list
    // (not an error) so voice.service.ts's capability endpoint degrades
    // gracefully exactly as the task's "mock mode should not require a
    // real API key" instruction implies.
    return [];
  }

  /**
   * Task 14E (free voice preview): every mock voice streams the exact
   * same tiny silent-MP3 fixture `generate` already uses - no ElevenLabs
   * credentials needed, no new binary fixtures, and no billed/metered
   * call of any kind (this is a plain in-memory buffer, not even a
   * `generate()` invocation).
   */
  async getVoicePreview(voiceId: string): Promise<TtsVoicePreview> {
    if (!MOCK_VOICE_IDS.has(voiceId)) {
      return { kind: "unavailable" };
    }
    // Task 14E.4: the preview fixture must be audible (see this file's
    // own doc comment on AUDIBLE_PREVIEW_FIXTURE_BASE64 above) - never
    // the silent fixture `generate()` uses, which a manual browser smoke
    // test confirmed plays but produces no sound.
    return { kind: "stream", audio: Buffer.from(AUDIBLE_PREVIEW_FIXTURE_BASE64, "base64"), mimeType: "audio/wav" };
  }
}

export const mockTtsProvider = new MockTtsProvider();
