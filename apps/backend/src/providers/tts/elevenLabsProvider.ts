import { env } from "../../config/env";
import { HttpError } from "../../middleware/errorHandler";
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
 * Real production TTS provider. Talks to
 * ElevenLabs' plain REST API directly via Node's built-in `fetch` - NOT
 * the `elevenlabs`/`@elevenlabs/elevenlabs-js` npm SDK, deliberately,
 * because ElevenLabs' text-to-speech/voices endpoints are a small, stable,
 *     well-documented plain-JSON-in/binary-or-JSON-out REST surface - an
 *     SDK buys little here, and a direct `fetch` call is one fewer moving
 *     part / dependency to keep in sync with ElevenLabs' own SDK releases.
 *
 * Every request is built directly against ElevenLabs' current official
 * API reference (https://elevenlabs.io/docs/api-reference/text-to-speech,
 * https://elevenlabs.io/docs/api-reference/voices/search,
 * https://elevenlabs.io/docs/api-reference/voices/get), as confirmed
 * during Task 14A.1's research (research date 2026-10-27/28) and
 * re-confirmed/expanded during Task 14E's voice-catalog/preview audit
 * (research date 2026-10-27 - see providers/tts/pricing.ts's own citation
 * and docs/voice-generation.md's "Catalog architecture" section). This
 * file is tested with a stubbed transport only - verify it
 * against a real ELEVENLABS_API_KEY before depending on it in production.
 *
 * Task 14E (voice catalog + free preview): `listVoices` now calls
 * ElevenLabs' current, PAGINATED `GET /v2/voices` search endpoint
 * (looping `next_page_token`/`has_more` to retrieve a real account's full
 * suitable catalog - 20, 30, or several hundred voices - never an
 * arbitrary fixed subset), normalizing each voice's `labels.gender`/
 * `labels.accent`/`category`/`description` honestly (never inferring
 * gender from a name - see `toTtsVoiceCatalogEntry` below). `getVoicePreview`
 * resolves to a 302 redirect at ElevenLabs' own `preview_url` for that
 * voice (fetched via the single-voice `GET /v1/voices/{voice_id}`) -
 * deliberately NEVER a new TTS `generate` call, and never proxied/streamed
 * through this backend: ElevenLabs' preview_url is a plain, unauthenticated
 * public link (confirmed against ElevenLabs' own docs: "a link to an MP3
 * preview... points to a file on Google Cloud Storage"), so redirecting
 * the browser straight to it costs this app nothing extra, exposes no
 * credential (the xi-api-key is used only for the server-side voice
 * lookup, never sent to or needed by the browser), and avoids re-proxying
 * audio bytes through this server's own bandwidth for no reason.
 */
const ELEVENLABS_API_BASE = "https://api.elevenlabs.io";
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Task 14A.1 §5 ("voice controls explicitly classified as SUPPORTED"): the
 * exact, closed set of ElevenLabs voice_settings parameters this provider
 * recognizes - confirmed from ElevenLabs' own official docs
 * (https://elevenlabs.io/docs/api-reference/voices/settings/get.md). Any
 * other key present on an AudioVersion's voiceSettingsJson is silently
 * ignored here (never an error - see TtsGenerateInput's own doc comment),
 * since that key may simply belong to a different, future provider.
 */
const SUPPORTED_VOICE_SETTINGS = new Set(["stability", "similarity_boost", "style", "use_speaker_boost", "speed"]);

const VOICE_CONTROLS: TtsVoiceControl[] = [
  { key: "stability", label: "Stability", kind: "number", min: 0, max: 1, step: 0.05, default: 0.5 },
  { key: "similarity_boost", label: "Similarity", kind: "number", min: 0, max: 1, step: 0.05, default: 0.75 },
  { key: "style", label: "Style exaggeration", kind: "number", min: 0, max: 1, step: 0.05, default: 0 },
  { key: "use_speaker_boost", label: "Speaker boost", kind: "boolean", default: true },
  { key: "speed", label: "Speed", kind: "number", min: 0.7, max: 1.2, step: 0.05, default: 1 },
];

function getApiKey(): string {
  if (!env.ELEVENLABS_API_KEY) {
    throw new HttpError(503, "ElevenLabs is not configured on this server (missing ELEVENLABS_API_KEY).");
  }
  return env.ELEVENLABS_API_KEY;
}

function filterVoiceSettings(
  voiceSettings: Record<string, string | number | boolean> | undefined,
): Record<string, number | boolean> | undefined {
  if (!voiceSettings) return undefined;
  const filtered: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(voiceSettings)) {
    if (SUPPORTED_VOICE_SETTINGS.has(key) && typeof value !== "string") {
      filtered[key] = value;
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Task 14E: ElevenLabs' own GET /v2/voices (and the single-voice GET
 * /v1/voices/{id}) response shape, confirmed against ElevenLabs' current
 * API reference - every field here is genuinely optional/nullable on
 * ElevenLabs' side, never guaranteed present. `labels` is a free-text
 * string-to-string map with no fixed key set; `gender`/`accent`/
 * `description` are the conventional keys ElevenLabs' own example
 * responses use, but this provider never assumes any of them exist.
 */
interface RawElevenLabsVoice {
  voice_id: string;
  name?: string;
  description?: string | null;
  category?: string | null;
  preview_url?: string | null;
  labels?: Record<string, string>;
}

const ELEVENLABS_VOICE_CATALOG_PAGE_LIMIT = 10; // up to 1,000 voices (page_size=100) - a safety cap, not a product limit.

/**
 * Normalizes ElevenLabs' raw per-voice shape into this app's
 * provider-neutral TtsVoiceCatalogEntry (Task 14E). Deliberately
 * conservative: `gender` is "unspecified" unless `labels.gender` is
 * EXACTLY "female" or "male" (case-insensitive) - this app never infers
 * gender from a voice's name, and never invents a value ElevenLabs didn't
 * actually supply. Every other field is passed through as-is when
 * present, null when absent - no fabricated metadata.
 */
function toTtsVoiceCatalogEntry(voice: RawElevenLabsVoice): TtsVoiceCatalogEntry {
  const rawGender = voice.labels?.gender?.trim().toLowerCase();
  const gender: TtsVoiceCatalogEntry["gender"] =
    rawGender === "female" ? "female" : rawGender === "male" ? "male" : "unspecified";
  return {
    voiceId: voice.voice_id,
    name: voice.name ?? voice.voice_id,
    gender,
    description: voice.description ?? voice.labels?.description ?? null,
    category: voice.category ?? null,
    accent: voice.labels?.accent ?? null,
    language: voice.labels?.language ?? null,
    previewUrl: voice.preview_url ?? null,
  };
}

export class ElevenLabsTtsProvider implements TtsProvider, TtsCapabilityProvider {
  readonly name = "elevenlabs-tts-provider";

  async isAvailable(): Promise<boolean> {
    return Boolean(env.ELEVENLABS_API_KEY);
  }

  async generate(input: TtsGenerateInput): Promise<TtsGenerateResult> {
    if (!input.text.trim()) {
      throw new TtsValidationError("Cannot synthesize empty narration text.");
    }

    const apiKey = getApiKey();
    const model = env.ELEVENLABS_MODEL_ID;
    const voiceSettings = filterVoiceSettings(input.voiceSettings);

    let response: Response;
    try {
      response = await withTimeout((signal) =>
        fetch(`${ELEVENLABS_API_BASE}/v1/text-to-speech/${encodeURIComponent(input.voiceId)}?output_format=mp3_44100_128`, {
          method: "POST",
          signal,
          headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
            Accept: "audio/mpeg",
          },
          body: JSON.stringify({
            text: input.text,
            model_id: model,
            ...(input.language ? { language_code: input.language } : {}),
            ...(voiceSettings ? { voice_settings: voiceSettings } : {}),
          }),
        }),
      );
    } catch (err) {
      // Network failure/timeout - never the caller's fault.
      throw new TtsProviderError("Failed to reach the ElevenLabs text-to-speech API.", err);
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      // A 4xx from ElevenLabs on a request WE built from validated
      // server-side input (an unsupported/unknown voiceId, most likely)
      // is a validation problem, not a transient provider failure -
      // never surface ElevenLabs' raw response body to the client (it may
      // echo back request details) - see this provider's own
      // "never leak provider secrets or raw sensitive provider responses"
      // requirement; only a short, bounded excerpt is kept, for logs only.
      if (response.status >= 400 && response.status < 500) {
        throw new TtsValidationError(
          `ElevenLabs rejected this request (HTTP ${response.status}): ${bodyText.slice(0, 200)}`,
        );
      }
      throw new TtsProviderError(`ElevenLabs text-to-speech request failed with HTTP ${response.status}.`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const audio = Buffer.from(arrayBuffer);
    if (audio.length === 0) {
      throw new TtsProviderError("ElevenLabs returned an empty audio response.");
    }

    // KNOWN LIMITATION (Task 14A.1 §6/§7 - recorded, never silently
    // assumed): ElevenLabs' text-to-speech response is raw audio bytes,
    // not JSON, and its documented headers do not include a per-request
    // billed-character count (confirmed during Task 14A.1's research - see
    // this task's final decision document). The actual-usage character
    // count used for billing reconciliation is therefore the same
    // deterministic measurement used at quote time
    // (`input.text.length`) - which should be exact for an unchunked
    // request, since ElevenLabs bills per input character and this is the
    // exact text that was sent. If ElevenLabs' billed count and this
    // local count ever diverge (e.g. a future API version's own
    // normalization), that divergence is currently invisible to this
    // provider and would need a documented follow-up, not a silent
    // mismatch - see this file's own module doc comment.
    const characterCount = input.text.length;
    const externalRef = response.headers.get("xi-request-id") ?? undefined;

    return {
      audio,
      mimeType: "audio/mpeg",
      characterCount,
      externalRef,
      providerMetadata: { model },
    };
  }

  async listVoices(): Promise<TtsVoiceCatalogEntry[]> {
    const apiKey = getApiKey();
    const voices: RawElevenLabsVoice[] = [];
    let nextPageToken: string | null = null;
    let pageCount = 0;

    // Task 14E: the catalog previously called the LEGACY, unpaginated
    // GET /v1/voices endpoint, whose own docs say it "stops working once a
    // workspace exceeds 500 voices" and returns everything in one shot
    // with no filtering. GET /v2/voices (ElevenLabs' current voice-search
    // endpoint) is paginated (page_size up to 100, has_more/
    // next_page_token) and is what this now uses, looping pages so a
    // real account's full suitable catalog (whether that's 20, 30, or
    // several hundred voices) is actually retrievable - "do NOT
    // arbitrarily make the architecture incapable of showing them" per
    // this task's own explicit instruction. ELEVENLABS_VOICE_CATALOG_PAGE_LIMIT
    // is a sane safety cap (not a product limit) against an unbounded
    // loop if ElevenLabs' pagination ever misbehaves.
    do {
      let response: Response;
      try {
        const url = new URL(`${ELEVENLABS_API_BASE}/v2/voices`);
        url.searchParams.set("page_size", "100");
        url.searchParams.set("include_total_count", "false");
        if (nextPageToken) url.searchParams.set("next_page_token", nextPageToken);
        response = await withTimeout((signal) =>
          fetch(url.toString(), { method: "GET", signal, headers: { "xi-api-key": apiKey } }),
        );
      } catch (err) {
        throw new TtsProviderError("Failed to reach the ElevenLabs voices API.", err);
      }
      if (!response.ok) {
        throw new TtsProviderError(`ElevenLabs voices request failed with HTTP ${response.status}.`);
      }

      const page = (await response.json()) as {
        voices?: RawElevenLabsVoice[];
        has_more?: boolean;
        next_page_token?: string | null;
      };
      voices.push(...(page.voices ?? []));
      nextPageToken = page.has_more ? page.next_page_token ?? null : null;
      pageCount += 1;
    } while (nextPageToken && pageCount < ELEVENLABS_VOICE_CATALOG_PAGE_LIMIT);

    return voices.map(toTtsVoiceCatalogEntry);
  }

  listControls(): TtsVoiceControl[] {
    return VOICE_CONTROLS;
  }

  /**
   * Task 14E (free voice preview): resolves to a redirect at ElevenLabs'
   * own `preview_url` for this voice, never generating new TTS audio -
   * see this provider's own module doc comment on why a redirect (not a
   * server-side proxy) is the chosen architecture, and docs/voice-
   * generation.md's "Preview architecture" section for the full decision
   * record. A single-voice lookup (GET /v1/voices/{voice_id}) is used
   * rather than re-listing the whole catalog just to read one voice's
   * preview_url.
   */
  async getVoicePreview(voiceId: string): Promise<TtsVoicePreview> {
    const apiKey = getApiKey();
    let response: Response;
    try {
      response = await withTimeout((signal) =>
        fetch(`${ELEVENLABS_API_BASE}/v1/voices/${encodeURIComponent(voiceId)}`, {
          method: "GET",
          signal,
          headers: { "xi-api-key": apiKey },
        }),
      );
    } catch (err) {
      throw new TtsProviderError("Failed to reach the ElevenLabs voices API.", err);
    }
    if (response.status === 404) {
      return { kind: "unavailable" };
    }
    if (!response.ok) {
      throw new TtsProviderError(`ElevenLabs voice lookup failed with HTTP ${response.status}.`);
    }
    const voice = (await response.json()) as RawElevenLabsVoice;
    if (!voice.preview_url) {
      return { kind: "unavailable" };
    }
    return { kind: "redirect", url: voice.preview_url };
  }
}

export const elevenLabsTtsProvider = new ElevenLabsTtsProvider();
