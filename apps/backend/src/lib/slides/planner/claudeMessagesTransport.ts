import { checkAuthorization, validateRealPlannerConfig } from "./realPlannerConfig";
import type {
  ExperimentalAuthorization,
  GateBindings,
  RealPlannerConfig,
} from "./realPlannerConfig";
import type { PlannerTransport, TransportRequest, TransportResponse } from "./realClaudeAdapter";
import { wireSchemaFingerprint } from "./wireSchemaFingerprint";
import {
  extractSafeProviderDiagnostics,
  type SafeProviderDiagnostics,
} from "./providerErrorDiagnostics";

/**
 * Pre-15C Milestone P3B-2A (OFFLINE-TESTED ONLY). An isolated Claude Messages transport for a FUTURE, explicitly
 * authorized P3B-2B experiment. No paid request has been made with it.
 *
 * What it is NOT:
 *  - It imports no SDK, reads no environment variable or key, and constructs no client. The Messages client is INJECTED
 *    (structural type below) through a LAZY factory that is called only AFTER authorization, config and request
 *    bindings are re-verified inside `send`. Having a key available cannot make this transport do anything.
 *  - It is not exported through any production entry point and has no CLI.
 *
 * What it guarantees per `send`:
 *  - exactly ONE `messages.create` call with `maxRetries: 0` (the SDK's own default retries would otherwise add
 *    hidden paid requests), an explicit timeout, the configured model, the configured `max_tokens`, the prompts
 *    unmodified, the normalized wire schema under `output_config.format`, and NO sampling parameters (the official
 *    model page says temperature/top_p/top_k return a 400 on this model);
 *  - no retry, no repair, no fallback model;
 *  - errors are reduced to a category and an HTTP status, plus (P3B-2B.2A) an allowlisted, sanitized subset of the
 *    provider error (error type, request id, a redacted/capped message that is dropped if it echoes the request).
 *    Raw messages, headers, prompts and bodies are never kept.
 *
 * LIVE COMPATIBILITY IS UNVERIFIED: that `claude-sonnet-5-5` accepts `output_config.format` json_schema, how adaptive
 * thinking tokens interact with `max_tokens`, and the live refusal/overload behaviour have not been exercised.
 */
export const CLAUDE_TRANSPORT_VERSION = "p3b2a-claude-transport-1";

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
export const MAX_REQUEST_TIMEOUT_MS = 600_000;

/** The only part of an Anthropic client this transport touches. A fake satisfies it in tests. */
export interface ClaudeMessagesClient {
  messages: {
    create(
      params: Record<string, unknown>,
      options: { maxRetries: number; timeout: number },
    ): Promise<unknown>;
  };
}

export type ClaudeErrorCategory =
  | "authentication"
  | "permission"
  | "rate-limit"
  | "overloaded"
  | "invalid-request"
  | "server-error"
  | "timeout"
  | "network"
  | "gate"
  | "unknown";

/** Sanitized transport failure. `status` is numeric only. `provider` holds ONLY allowlisted, sanitized fields. */
export class ClaudeTransportError extends Error {
  readonly category: ClaudeErrorCategory;
  readonly status: number | undefined;
  readonly provider: SafeProviderDiagnostics | undefined;
  constructor(
    category: ClaudeErrorCategory,
    status?: number,
    detail?: string,
    provider?: SafeProviderDiagnostics,
  ) {
    super(
      `Claude request failed (${category}${status !== undefined ? `, HTTP ${status}` : ""})${detail ? `: ${detail}` : ""}`,
    );
    this.name = `ClaudeTransportError(${category})`;
    this.category = category;
    this.status = status;
    this.provider = provider;
  }
}

export function categorizeError(err: unknown): { category: ClaudeErrorCategory; status?: number } {
  const e = (err && typeof err === "object" ? err : {}) as { status?: unknown; name?: unknown };
  const status = typeof e.status === "number" && Number.isInteger(e.status) ? e.status : undefined;
  const name = typeof e.name === "string" ? e.name : "";
  if (/timeout/i.test(name)) return { category: "timeout" };
  if (status === undefined)
    return { category: /connection|network|fetch|abort/i.test(name) ? "network" : "unknown" };
  if (status === 401) return { category: "authentication", status };
  if (status === 403) return { category: "permission", status };
  if (status === 429) return { category: "rate-limit", status };
  if (status === 529 || status === 503) return { category: "overloaded", status };
  if (status >= 500) return { category: "server-error", status };
  if (status >= 400) return { category: "invalid-request", status };
  return { category: "unknown", status };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Maps a Messages API result to the adapter's `TransportResponse`. Never throws: anything unexpected becomes an
 * EMPTY text (which the adapter rejects) while the reported usage is still passed through, so billed tokens are
 * not hidden. Only `text` blocks are used; `thinking`/`redacted_thinking` blocks are ignored (adaptive thinking is on
 * by default on this model); any other block type makes the response unusable.
 */
export function mapMessageResponse(res: unknown): TransportResponse {
  if (!isRecord(res)) return { rawText: "", stopReason: null, model: null, usage: undefined };
  const content = res.content;
  let text = "";
  let usable = Array.isArray(content);
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!isRecord(b)) {
        usable = false;
        continue;
      }
      if (b.type === "text" && typeof b.text === "string") text += b.text;
      else if (b.type === "thinking" || b.type === "redacted_thinking") continue;
      else usable = false;
    }
  }
  return {
    rawText: usable ? text : "",
    stopReason: typeof res.stop_reason === "string" ? res.stop_reason : null,
    model: typeof res.model === "string" ? res.model : null,
    usage: isRecord(res.usage) ? res.usage : undefined,
  };
}

export interface ClaudeTransportOptions {
  config: RealPlannerConfig;
  /** Re-verified inside every `send`, before the client factory is called. */
  authorization: ExperimentalAuthorization | null;
  bindings: GateBindings;
  /** Called at most once, only after all gates pass. The default experiment never supplies a real one. */
  clientFactory: () => ClaudeMessagesClient;
  timeoutMs?: number;
}

export function createClaudeMessagesTransport(options: ClaudeTransportOptions): PlannerTransport & {
  sendCount(): number;
  /** Sanitized provider error fields of the last failed send, or null. Never contains raw errors. */
  providerDiagnostics(): SafeProviderDiagnostics | null;
} {
  let client: ClaudeMessagesClient | null = null;
  let sends = 0;
  let lastProvider: SafeProviderDiagnostics | null = null;
  const timeout = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  return {
    sendCount: () => sends,
    providerDiagnostics: () => lastProvider,
    async send(req: TransportRequest): Promise<TransportResponse> {
      // ---- gates: all before the client exists ----
      const cfg = validateRealPlannerConfig(options.config);
      if (!cfg.ok) throw new ClaudeTransportError("gate", undefined, "invalid configuration");
      if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_REQUEST_TIMEOUT_MS)
        throw new ClaudeTransportError("gate", undefined, "invalid timeout");
      const auth = checkAuthorization(
        options.authorization,
        options.config,
        options.bindings,
        "plan",
      );
      if (!auth.ok) throw new ClaudeTransportError("gate", undefined, auth.code);
      if (
        !req ||
        req.model !== options.config.modelId ||
        req.maxTokens !== options.config.maxOutputTokens ||
        typeof req.system !== "string" ||
        typeof req.user !== "string" ||
        !isRecord(req.outputSchema) ||
        Object.keys(req.outputSchema).length === 0 ||
        wireSchemaFingerprint(req.outputSchema) !== options.bindings.wireSchemaFingerprint
      )
        throw new ClaudeTransportError(
          "gate",
          undefined,
          "request does not match the authorized configuration",
        );
      if (sends >= options.config.maxCalls)
        throw new ClaudeTransportError("gate", undefined, "call limit reached");

      client ??= options.clientFactory();
      sends++;
      let result: unknown;
      try {
        result = await client.messages.create(
          {
            model: req.model,
            max_tokens: req.maxTokens,
            system: req.system,
            messages: [{ role: "user", content: req.user }],
            // Not modeled by SDK 0.40.1's types; passed through as request-body data (same as the production provider).
            output_config: { format: { type: "json_schema", schema: req.outputSchema } },
          },
          { maxRetries: 0, timeout },
        );
      } catch (e) {
        const c = categorizeError(e);
        const provider = extractSafeProviderDiagnostics(e, {
          requestTexts: [req.system, req.user],
        });
        if (c.status !== undefined && c.status >= 100 && c.status <= 599)
          provider.httpStatus = c.status;
        lastProvider = Object.keys(provider).length > 0 ? provider : null;
        throw new ClaudeTransportError(c.category, c.status, undefined, provider);
      }
      return mapMessageResponse(result);
    },
  };
}
