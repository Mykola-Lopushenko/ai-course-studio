import { mockTtsProvider } from "./mockTtsProvider";
import { elevenLabsTtsProvider } from "./elevenLabsProvider";
import type { TtsCapabilityProvider, TtsProvider } from "./types";

/**
 * TASK 14 (Voice Generation). Mirrors providers/ai/registry.ts's pattern
 * exactly (interface + name-keyed registry, both providers registered
 * unconditionally rather than gated by NODE_ENV) - the same reasoning
 * applies unchanged: "mock" has nowhere better to fall back to, and
 * "elevenlabs" is safe to always register because availability is already
 * gated elsewhere -
 *  - elevenLabsTtsProvider.isAvailable() reports false, and generate()/
 *    listVoices() throw a clear 503 HttpError, when ELEVENLABS_API_KEY is
 *    unset, and
 *  - env.ts's startup check already refuses to boot at all if
 *    TTS_PROVIDER=elevenlabs is selected without an ELEVENLABS_API_KEY
 *    configured.
 *
 * Keyed only by `job.provider` ("mock" | "elevenlabs"), agnostic to which
 * stage is asking - there is currently only one stage ("voice") that ever
 * asks, via generation.service.ts's resolveProviderForStage, which always
 * reads TTS_PROVIDER to decide which key to write onto the job.
 */
function buildRegistry(): Record<string, TtsProvider & Partial<TtsCapabilityProvider>> {
  return {
    mock: mockTtsProvider,
    elevenlabs: elevenLabsTtsProvider,
  };
}

export const ttsProviders = buildRegistry();

export function getTtsProvider(name: string): TtsProvider {
  const provider = ttsProviders[name];
  if (!provider) {
    throw new Error(`Unknown TTS provider: "${name}"`);
  }
  return provider;
}

/**
 * Capability-model accessor (Decision 2/frontend requirement): returns the
 * provider's own listVoices/listControls implementation when it has one.
 * Both current providers (mock, elevenlabs) implement TtsCapabilityProvider,
 * but the accessor stays defensive for any future provider that might not.
 */
export function getTtsCapabilityProvider(name: string): TtsCapabilityProvider | null {
  const provider = ttsProviders[name];
  if (!provider) {
    throw new Error(`Unknown TTS provider: "${name}"`);
  }
  if (typeof (provider as Partial<TtsCapabilityProvider>).listVoices === "function") {
    return provider as TtsCapabilityProvider;
  }
  return null;
}
