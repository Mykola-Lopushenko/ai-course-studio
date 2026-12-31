import { mockVideoRenderer } from "./mockVideoRenderer";
import type { VideoRenderer } from "./types";

/**
 * Mirrors providers/presentation/registry.ts's pattern exactly (interface
 * + name-keyed registry), even though only one implementation exists in
 * Task 15A. Keeping the same shape as every other provider registry in
 * this codebase - rather than just exporting a single instance - is
 * deliberate: this task explicitly calls for an abstraction "suitable for
 * Task 15B to plug a real renderer into it later," and this is this
 * codebase's existing convention for exactly that shape of extensibility.
 */
function buildRegistry(): Record<string, VideoRenderer> {
  return {
    mock: mockVideoRenderer,
  };
}

export const videoRenderers = buildRegistry();

export function getVideoRenderer(name: string): VideoRenderer {
  const renderer = videoRenderers[name];
  if (!renderer) {
    throw new Error(`Unknown video renderer: "${name}"`);
  }
  return renderer;
}

/**
 * Single process-wide default, following lib/storage/index.ts's and
 * providers/presentation/registry.ts's "one concrete implementation,
 * selected here" convention. Task 15A has no real renderer to select
 * between yet, so this always resolves to MockVideoRenderer - Task 15B
 * will be the first to make this selection meaningful (e.g. via an
 * env-configured renderer name, mirroring TTS_PROVIDER/AI_PROVIDER).
 */
export const videoRenderer: VideoRenderer = getVideoRenderer("mock");
