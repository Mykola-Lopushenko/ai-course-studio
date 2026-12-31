import Anthropic from "@anthropic-ai/sdk";
import type { ClaudeMessagesClient } from "../planner/claudeMessagesTransport";

/**
 * Pre-15C Milestone P3B-2B.1 (READINESS ONLY). The ONLY file in the experimental slides code that imports the
 * Anthropic SDK or reads the API key. It is separate from the transport on purpose so the transport stays testable
 * with a fake client and free of environment access.
 *
 * Rules:
 *  - Nothing runs at import time: no client is constructed, no network is touched.
 *  - `createLiveAnthropicClient` is called ONLY by the experiment runner's lazy client factory, i.e. after
 *    authorization, budget, fingerprints and the one-shot check have passed and execution mode is explicitly LIVE.
 *  - The key is read at that boundary only (via an injectable reader for tests), never logged, serialized or kept.
 *  - `maxRetries: 0` and an explicit timeout. No warm-up, connection test, model-discovery or other request.
 *  - Never exported through production code; production code does not import this tree.
 */
export const LIVE_CLIENT_ENV_NAME = "ANTHROPIC_API_KEY";

export class MissingApiKeyError extends Error {
  constructor() {
    super("the Anthropic API key is not available in the process environment");
    this.name = "MissingApiKeyError";
  }
}

export interface LiveClientOptions {
  timeoutMs: number;
  /** Test hook. Default reads the process environment at call time. */
  readApiKey?: () => string | undefined;
}

export function createLiveAnthropicClient(options: LiveClientOptions): ClaudeMessagesClient & {
  /** For tests: the SDK client's configured retry count (must be 0). */
  readonly configuredMaxRetries: number;
} {
  const key = (options.readApiKey ?? (() => process.env[LIVE_CLIENT_ENV_NAME]))();
  if (typeof key !== "string" || key.trim() === "") throw new MissingApiKeyError();
  const sdk = new Anthropic({ apiKey: key, maxRetries: 0, timeout: options.timeoutMs });
  return {
    configuredMaxRetries: sdk.maxRetries,
    messages: {
      // `output_config` is not modeled by SDK 0.40.1's types; the body is passed through unchanged.
      create: (params, requestOptions) =>
        sdk.messages.create(
          params as unknown as Anthropic.MessageCreateParamsNonStreaming,
          requestOptions,
        ),
    },
  };
}
