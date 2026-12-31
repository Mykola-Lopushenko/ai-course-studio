import { expect, vi } from "vitest";
import { mockAiProvider } from "../../src/providers/ai/mockProvider";

/**
 * A.4B.5.4-R2-Fix2 (F60). TEST-ONLY provider-output injection through the EXISTING mock-provider boundary.
 *
 * WHY. The mock provider selects an invalid / special output from `payload.force*` flags. Older tests set those flags by MUTATING the ACCEPTED job's `inputSnapshot` after acceptance. Since
 * B5.4-Fix2B an accepted snapshot is immutable evidence: it must equal the quote's frozen `costDriversJson`, so such a post-acceptance mutation is (correctly) classified as corrupt original
 * evidence and the job is held (OPERATOR_HOLD) instead of being completed. The flags are a property of the provider's behaviour, not of the accepted request, so they are injected where the
 * provider is called: the worker's `provider.generate({ stage, payload })`. The accepted snapshot, the quote and the reservation stay exactly as acceptance left them.
 *
 * Returns `restore()`: it asserts the override was actually used (exactly once per call count given) and removes the spy. Call it right after the worker ran.
 */
export function overrideMockProviderPayload(flags: Record<string, unknown>): (expectedCalls?: number) => void {
  const original = mockAiProvider.generate.bind(mockAiProvider);
  const spy = vi.spyOn(mockAiProvider, "generate").mockImplementation((input) => original({ ...input, payload: { ...input.payload, ...flags } }));
  return (expectedCalls = 1) => {
    try {
      expect(spy).toHaveBeenCalledTimes(expectedCalls);
    } finally {
      spy.mockRestore();
    }
  };
}
