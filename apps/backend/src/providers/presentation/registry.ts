import { pptxGenJsPresentationProvider } from "./pptxgenjsProvider";
import type { PresentationProvider } from "./types";

/**
 * Mirrors providers/ai/registry.ts's pattern exactly (interface + name-keyed
 * registry), even though only one implementation exists today. Keeping the
 * same shape as the AI provider registry - rather than just exporting a
 * single instance the way lib/storage/index.ts does - is deliberate here:
 * Task 7 explicitly calls for "architecture [that] should make it possible
 * later to add another provider without rewriting the presentation
 * service" (e.g. a future Gamma-backed renderer),
 * and the AI registry is this codebase's existing convention for exactly
 * that shape of extensibility.
 */
function buildRegistry(): Record<string, PresentationProvider> {
  return {
    pptxgenjs: pptxGenJsPresentationProvider,
  };
}

export const presentationProviders = buildRegistry();

export function getPresentationProvider(name: string): PresentationProvider {
  const provider = presentationProviders[name];
  if (!provider) {
    throw new Error(`Unknown presentation provider: "${name}"`);
  }
  return provider;
}

/**
 * Single process-wide default, following lib/storage/index.ts's "one
 * concrete implementation, selected here" convention for the common case
 * where callers don't need to choose a provider by name.
 */
export const presentationProvider: PresentationProvider = getPresentationProvider("pptxgenjs");
