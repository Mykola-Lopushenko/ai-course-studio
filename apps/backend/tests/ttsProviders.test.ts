import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mockTtsProvider } from "../src/providers/tts/mockTtsProvider";
import { TtsProviderError, TtsValidationError } from "../src/providers/tts/types";
import { computeTtsUsdCost, ttsCharacterCountToCredits, UnknownTtsModelPricingError } from "../src/providers/tts/pricing";
import { getTtsProvider, getTtsCapabilityProvider } from "../src/providers/tts/registry";

describe("MockTtsProvider", () => {
  it("requires no external credentials and is always available", async () => {
    expect(await mockTtsProvider.isAvailable()).toBe(true);
  });

  it("returns a real, parseable MP3 fixture with character-based usage matching the input text", async () => {
    const result = await mockTtsProvider.generate({
      text: "Hello world",
      voiceId: "mock-voice-alex",
      outputFormat: "mp3",
    });
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.audio.length).toBeGreaterThan(0);
    expect(result.characterCount).toBe("Hello world".length);
    // A real MP3 frame sync or ID3 tag should be present - not arbitrary bytes.
    const header = result.audio.toString("latin1", 0, 3);
    expect(header === "ID3" || (result.audio[0] === 0xff && (result.audio[1] & 0xe0) === 0xe0)).toBe(true);
  });

  it("rejects empty narration text", async () => {
    await expect(mockTtsProvider.generate({ text: "   ", voiceId: "mock-voice-alex", outputFormat: "mp3" })).rejects.toThrow(
      TtsValidationError,
    );
  });

  it("supports the __force_failure__ / __force_validation_failure__ test hooks", async () => {
    await expect(
      mockTtsProvider.generate({ text: "hi", voiceId: "__force_failure__", outputFormat: "mp3" }),
    ).rejects.toThrow(TtsProviderError);
    await expect(
      mockTtsProvider.generate({ text: "hi", voiceId: "__force_validation_failure__", outputFormat: "mp3" }),
    ).rejects.toThrow(TtsValidationError);
  });

  it("exposes a mock voice catalog of at least 20 voices (mixed gender, deterministic ids) and no tunable controls", async () => {
    const voices = await mockTtsProvider.listVoices();
    expect(voices.length).toBeGreaterThanOrEqual(20);
    expect(mockTtsProvider.listControls()).toEqual([]);

    // Task 14E, Section E: both genders represented, deterministic
    // mock-prefixed ids, and every voice carries a non-null previewUrl
    // (the internal marker that drives previewAvailable=true downstream).
    const femaleVoices = voices.filter((v) => v.gender === "female");
    const maleVoices = voices.filter((v) => v.gender === "male");
    expect(femaleVoices.length).toBeGreaterThan(0);
    expect(maleVoices.length).toBeGreaterThan(0);
    expect(voices.every((v) => /^mock-(female|male)-\d+$/.test(v.voiceId))).toBe(true);
    expect(voices.every((v) => v.previewUrl !== null)).toBe(true);
    // IDs are unique - no accidental duplicates across the two lists.
    expect(new Set(voices.map((v) => v.voiceId)).size).toBe(voices.length);
  });

  it("streams a local, deterministic preview fixture for every mock voice without needing ElevenLabs credentials", async () => {
    const voices = await mockTtsProvider.listVoices();
    for (const voice of [voices[0], voices[voices.length - 1]]) {
      const preview = await mockTtsProvider.getVoicePreview(voice.voiceId);
      expect(preview.kind).toBe("stream");
      if (preview.kind === "stream") {
        expect(preview.mimeType).toBe("audio/wav");
        expect(preview.audio.length).toBeGreaterThan(0);
      }
    }
  });

  // Task 14E.4 regression test: a real Windows/browser manual smoke test
  // found that the preview fixture, while a valid and playable audio
  // file, was SILENT (it was reusing generate()'s fixture, which is
  // deliberately silent since nothing ever listens to it in automated
  // tests). "preview.audio.length > 0" alone does not catch this - a
  // well-formed but silent WAV/MP3 still has a positive byte length.
  // This parses the actual WAV header and PCM sample data and asserts a
  // real, audible amplitude, so a future accidental regression back to a
  // silent (or corrupt/all-zero) fixture fails this test immediately.
  it("the mock voice preview fixture is genuinely audible, not silent (regression for Task 14E.4)", async () => {
    const preview = await mockTtsProvider.getVoicePreview("mock-female-01");
    expect(preview.kind).toBe("stream");
    if (preview.kind !== "stream") return;

    const buf = preview.audio;
    expect(buf.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(buf.subarray(8, 12).toString("ascii")).toBe("WAVE");

    // Locate the "data" sub-chunk rather than assuming a fixed offset -
    // robust to this WAV having (or later gaining) other sub-chunks.
    let offset = 12;
    let dataOffset = -1;
    let dataSize = 0;
    while (offset + 8 <= buf.length) {
      const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = buf.readUInt32LE(offset + 4);
      if (chunkId === "data") {
        dataOffset = offset + 8;
        dataSize = chunkSize;
        break;
      }
      offset += 8 + chunkSize;
    }
    expect(dataOffset).toBeGreaterThan(0);

    let maxAbsSample = 0;
    for (let i = dataOffset; i + 1 < dataOffset + dataSize && i + 1 < buf.length; i += 2) {
      const sample = buf.readInt16LE(i);
      maxAbsSample = Math.max(maxAbsSample, Math.abs(sample));
    }
    // A genuinely silent fixture would have every sample at (or
    // vanishingly close to) 0. This fixture is a deliberate, audible
    // tone - require a real, clearly-not-silent amplitude.
    expect(maxAbsSample).toBeGreaterThan(1000);
  });

  it("reports a mock voice preview as unavailable for an unrecognized voiceId", async () => {
    const preview = await mockTtsProvider.getVoicePreview("not-a-mock-voice");
    expect(preview.kind).toBe("unavailable");
  });
});

describe("TTS pricing (Decision 4)", () => {
  it("computes USD cost from the configured ElevenLabs character rate", () => {
    const cost = computeTtsUsdCost("elevenlabs", "eleven_flash_v2_5", 1000);
    expect(cost).toBeCloseTo(0.04, 5);
  });

  it("throws for an unconfigured provider/model pair rather than charging $0", () => {
    expect(() => computeTtsUsdCost("elevenlabs", "some-future-model", 1000)).toThrow(UnknownTtsModelPricingError);
  });

  it("converts character count to credits via the shared usdCostToCredits conversion", () => {
    const credits = ttsCharacterCountToCredits("elevenlabs", "eleven_flash_v2_5", 1000);
    expect(credits).toBeGreaterThan(0);
    expect(Number.isFinite(credits)).toBe(true);
  });
});

describe("TTS provider registry", () => {
  it("resolves 'mock' and 'elevenlabs' by name and throws for an unknown provider", () => {
    expect(getTtsProvider("mock")).toBe(mockTtsProvider);
    expect(() => getTtsProvider("does-not-exist")).toThrow(/Unknown TTS provider/);
  });

  it("exposes a capability provider for both registered providers", () => {
    expect(getTtsCapabilityProvider("mock")).not.toBeNull();
    expect(getTtsCapabilityProvider("elevenlabs")).not.toBeNull();
  });
});

describe("ElevenLabsTtsProvider (SDK/HTTP boundary mocked - never a live API call)", () => {
  const ORIGINAL_ENV = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    global.fetch = originalFetch;
  });

  it("reports unavailable and fails clearly without ELEVENLABS_API_KEY", async () => {
    process.env.TTS_PROVIDER = "mock";
    delete process.env.ELEVENLABS_API_KEY;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    expect(await elevenLabsTtsProvider.isAvailable()).toBe(false);
    await expect(
      elevenLabsTtsProvider.generate({ text: "hello", voiceId: "voice-1", outputFormat: "mp3" }),
    ).rejects.toThrow(/ELEVENLABS_API_KEY/);
  });

  it("maps a successful response into audio bytes + character usage, never calling the real API", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    const fakeAudio = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: (key: string) => (key === "xi-request-id" ? "req-123" : null) },
        arrayBuffer: async () => fakeAudio.buffer.slice(fakeAudio.byteOffset, fakeAudio.byteOffset + fakeAudio.byteLength),
      }) as unknown as Response) as typeof fetch;

    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    const result = await elevenLabsTtsProvider.generate({ text: "hello world", voiceId: "voice-1", outputFormat: "mp3" });
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.characterCount).toBe("hello world".length);
    expect(result.externalRef).toBe("req-123");
    expect(result.audio.length).toBe(fakeAudio.length);
  });

  // Task 14C review finding: every other test here mocks the HTTP
  // boundary's RESPONSE and asserts only on the mapped RESULT - none of
  // them ever inspect what was actually SENT. A bug that put voiceId in
  // the body instead of the URL path, used the wrong header name/casing,
  // omitted model_id, or sent the wrong output_format would not be caught
  // by any existing test. This test captures the actual fetch call
  // arguments and asserts on the exact request contract documented in
  // elevenLabsProvider.ts's own doc comment (endpoint path, method,
  // xi-api-key header, Content-Type/Accept, and the JSON body shape).
  it("sends the exact documented request contract: endpoint, method, headers, and JSON body", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    process.env.ELEVENLABS_MODEL_ID = "eleven_flash_v2_5";
    const fakeAudio = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (key: string) => (key === "xi-request-id" ? "req-456" : null) },
      arrayBuffer: async () => fakeAudio.buffer.slice(fakeAudio.byteOffset, fakeAudio.byteOffset + fakeAudio.byteLength),
    })) as unknown as typeof fetch;
    global.fetch = fetchSpy;

    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    await elevenLabsTtsProvider.generate({
      text: "hello world",
      voiceId: "voice-xyz",
      voiceSettings: { stability: 0.4, speed: 1, unsupported_key: "nope" as unknown as number },
      outputFormat: "mp3",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/voice-xyz?output_format=mp3_44100_128");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["xi-api-key"]).toBe("test-key-not-real");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((init.headers as Record<string, string>).Accept).toBe("audio/mpeg");
    const body = JSON.parse(init.body as string);
    expect(body.text).toBe("hello world");
    expect(body.model_id).toBe("eleven_flash_v2_5");
    // Only recognized voice_settings keys pass through - an unsupported
    // key present on the input must never reach the provider verbatim.
    expect(body.voice_settings).toEqual({ stability: 0.4, speed: 1 });
    expect(body.voice_settings.unsupported_key).toBeUndefined();
    expect(body.language_code).toBeUndefined();
  });

  it("surfaces a 4xx response as a validation error without leaking the raw body beyond a bounded excerpt", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    global.fetch = (async () =>
      ({
        ok: false,
        status: 422,
        text: async () => "unsupported voice_id",
        headers: { get: () => null },
      }) as unknown as Response) as typeof fetch;

    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    await expect(
      elevenLabsTtsProvider.generate({ text: "hello", voiceId: "bad-voice", outputFormat: "mp3" }),
    ).rejects.toThrow(/422/);
  });

  it("surfaces a 5xx response as a provider error, and a network failure as a provider error", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    global.fetch = (async () =>
      ({ ok: false, status: 503, text: async () => "", headers: { get: () => null } }) as unknown as Response) as typeof fetch;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    await expect(
      elevenLabsTtsProvider.generate({ text: "hello", voiceId: "voice-1", outputFormat: "mp3" }),
    ).rejects.toThrow(/503/);
  });

  it("maps a malformed/empty audio response to a provider error rather than succeeding with zero bytes", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
      }) as unknown as Response) as typeof fetch;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    await expect(
      elevenLabsTtsProvider.generate({ text: "hello", voiceId: "voice-1", outputFormat: "mp3" }),
    ).rejects.toThrow(/empty/i);
  });

  // Task 14E, Section B/I: listVoices() must normalize the real ElevenLabs
  // /v2/voices response shape (top-level voice_id/name/description/
  // preview_url/category, with gender/accent/language nested inside
  // `labels`) - and paginate via has_more/next_page_token rather than
  // using the legacy, 500-voice-capped /v1/voices endpoint.
  it("normalizes the ElevenLabs /v2/voices catalog, paginating via next_page_token, reading gender/accent/language from labels", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    const page1 = {
      voices: [
        {
          voice_id: "11labs-1",
          name: "Rachel",
          description: "Calm narrator",
          category: "premade",
          preview_url: "https://storage.googleapis.com/eleven-public/11labs-1.mp3",
          labels: { gender: "Female", accent: "american", description: "warm", language: "en" },
        },
      ],
      has_more: true,
      next_page_token: "token-2",
    };
    const page2 = {
      voices: [
        {
          voice_id: "11labs-2",
          name: "James",
          description: null,
          category: "professional",
          preview_url: null,
          labels: { gender: "male" },
        },
        {
          voice_id: "11labs-3",
          name: "Unlabeled Voice",
          category: "generated",
          preview_url: "https://storage.googleapis.com/eleven-public/11labs-3.mp3",
          labels: {},
        },
      ],
      has_more: false,
      next_page_token: null,
    };
    const fetchSpy = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => (url.includes("next_page_token=token-2") ? page2 : page1),
    })) as unknown as typeof fetch;
    global.fetch = fetchSpy;

    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    const voices = await elevenLabsTtsProvider.listVoices();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    // Uses the modern search endpoint, never the legacy unpaginated one.
    expect((fetchSpy.mock.calls[0] as [string])[0]).toContain("/v2/voices");

    expect(voices).toHaveLength(3);
    // Gender read case-insensitively from labels.gender, never inferred
    // from the voice's name.
    expect(voices[0]).toMatchObject({
      voiceId: "11labs-1",
      name: "Rachel",
      gender: "female",
      accent: "american",
      category: "premade",
      language: "en",
      previewUrl: "https://storage.googleapis.com/eleven-public/11labs-1.mp3",
    });
    expect(voices[1]).toMatchObject({ voiceId: "11labs-2", gender: "male", previewUrl: null });
    // No labels at all (and a name that gives no clue) -> "unspecified",
    // never guessed.
    expect(voices[2]).toMatchObject({ voiceId: "11labs-3", gender: "unspecified", accent: null, language: null });
  });

  it("normalizes an unrecognized or missing labels.gender value to 'unspecified' rather than inferring it from the name", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          voices: [
            { voice_id: "v-1", name: "James", labels: { gender: "nonbinary" } },
            { voice_id: "v-2", name: "Rachel", labels: {} },
            { voice_id: "v-3", name: "Unknown" },
          ],
          has_more: false,
          next_page_token: null,
        }),
      }) as unknown as Response) as typeof fetch;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    const voices = await elevenLabsTtsProvider.listVoices();
    expect(voices.every((v) => v.gender === "unspecified")).toBe(true);
  });

  it("supports catalogs larger than 30 voices by following pagination to completion", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    const makePage = (start: number, hasMore: boolean) => ({
      voices: Array.from({ length: 20 }, (_, i) => ({
        voice_id: `v-${start + i}`,
        name: `Voice ${start + i}`,
        labels: { gender: i % 2 === 0 ? "female" : "male" },
      })),
      has_more: hasMore,
      next_page_token: hasMore ? `tok-${start + 20}` : null,
    });
    const fetchSpy = vi.fn(async (url: string) => {
      const pageIndex = url.includes("tok-20") ? 1 : 0;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => makePage(pageIndex * 20, pageIndex === 0),
      };
    }) as unknown as typeof fetch;
    global.fetch = fetchSpy;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    const voices = await elevenLabsTtsProvider.listVoices();
    expect(voices.length).toBe(40);
    expect(voices.length).toBeGreaterThan(30);
  });

  // Task 14E, Section D: getVoicePreview must reuse ElevenLabs' own
  // reusable preview_url via a single-voice lookup - never a fresh,
  // billed text-to-speech call.
  it("resolves a voice preview to ElevenLabs' own reusable preview_url via the single-voice lookup, without calling text-to-speech", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    const fetchSpy = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        voice_id: "v-1",
        name: "Rachel",
        preview_url: "https://storage.googleapis.com/eleven-public/v-1.mp3",
        labels: { gender: "female" },
      }),
    })) as unknown as typeof fetch;
    global.fetch = fetchSpy;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    const preview = await elevenLabsTtsProvider.getVoicePreview("v-1");
    expect(preview).toEqual({ kind: "redirect", url: "https://storage.googleapis.com/eleven-public/v-1.mp3" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url] = fetchSpy.mock.calls[0] as [string];
    expect(url).toContain("/v1/voices/v-1");
    expect(url).not.toContain("text-to-speech");
  });

  it("reports a voice preview as unavailable when ElevenLabs has no preview_url for that voice, rather than falling back to paid generation", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ voice_id: "v-2", name: "No Preview", preview_url: null, labels: {} }),
      }) as unknown as Response) as typeof fetch;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    const preview = await elevenLabsTtsProvider.getVoicePreview("v-2");
    expect(preview).toEqual({ kind: "unavailable" });
  });

  it("reports a voice preview as unavailable (not a thrown error) when ElevenLabs 404s the single-voice lookup", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    global.fetch = (async () => ({ ok: false, status: 404, text: async () => "", headers: { get: () => null } }) as unknown as Response) as typeof fetch;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    const preview = await elevenLabsTtsProvider.getVoicePreview("missing-voice");
    expect(preview).toEqual({ kind: "unavailable" });
  });

  // Task 14E.1 fix: this describe block's beforeEach calls
  // vi.resetModules(), and elevenLabsTtsProvider is re-imported
  // dynamically per test - so it (and its own internal import of
  // TtsProviderError from "./types") comes from a FRESH module
  // instance each time, while this file's top-level `import {
  // TtsProviderError } from "../src/providers/tts/types"` was resolved
  // once, before resetModules ever ran. The two are not the same class
  // reference, so `.rejects.toThrow(TtsProviderError)` (which checks
  // `instanceof`) fails even though the thrown error genuinely is a
  // TtsProviderError in every other sense - a test/module-identity
  // issue, not a production defect. This asserts the real semantic
  // contract - a provider-error-shaped failure carrying the 503
  // status, by name and message - the same way every sibling test in
  // this describe block already does, without relying on
  // cross-module-instance constructor identity.
  it("surfaces a non-404 error from the voice preview lookup as a provider error", async () => {
    process.env.TTS_PROVIDER = "elevenlabs";
    process.env.ELEVENLABS_API_KEY = "test-key-not-real";
    global.fetch = (async () => ({ ok: false, status: 503, text: async () => "", headers: { get: () => null } }) as unknown as Response) as typeof fetch;
    const { elevenLabsTtsProvider } = await import("../src/providers/tts/elevenLabsProvider");
    let caught: unknown;
    try {
      await elevenLabsTtsProvider.getVoicePreview("voice-1");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("TtsProviderError");
    expect((caught as Error).message).toMatch(/503/);
  });
});
