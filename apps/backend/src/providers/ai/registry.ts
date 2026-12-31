import { mockAiProvider } from "./mockProvider";
import { claudeProvider } from "./claudeProvider";
import type { AiProvider } from "./types";

/**
 * Mirrors providers/auth/registry.ts's pattern (interface + name-keyed
 * registry). Unlike the auth registry, both providers are registered here
 * unconditionally rather than gated by NODE_ENV: "mock" still has nowhere
 * better to fall back to in any environment that hasn't configured a real
 * provider, and "anthropic" is safe to always register because availability
 * is already gated elsewhere -
 *  - claudeProvider.isAvailable() reports false and generate() throws a
 *    GenerationValidationError when ANTHROPIC_API_KEY is unset, and
 *  - env.ts's startup check already refuses to boot at all if
 *    AI_PROVIDER=anthropic is selected without an ANTHROPIC_API_KEY
 *    configured.
 * So there is no configuration mistake that can route real traffic to a
 * misconfigured "anthropic" entry - the simpler "always register, gate on
 * availability/env" option, consistent with how this registry (unlike the
 * auth one) has no production-vs-mock safety boundary to enforce.
 *
 * Note: this registry is keyed only by `job.provider` ("mock" |
 * "anthropic"), and is agnostic to *which stage* is asking for a provider.
 * The "slides must never reach Anthropic" guarantee is enforced upstream,
 * at job-creation time, by generation.service.ts's resolveProviderForStage
 * (which always writes provider="mock" for slides jobs) - not here.
 */
function buildRegistry(): Record<string, AiProvider> {
  return {
    mock: mockAiProvider,
    anthropic: claudeProvider,
  };
}

export const aiProviders = buildRegistry();

export function getAiProvider(name: string): AiProvider {
  const provider = aiProviders[name];
  if (!provider) {
    throw new Error(`Unknown AI provider: "${name}"`);
  }
  return provider;
}
