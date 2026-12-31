import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";
import {
  calculateActualCost,
  createBudgetLedger,
  estimateInputTokens,
  tokensToMicroUsd,
  type ActualCost,
  type BudgetLedger,
} from "./budgetGuard";
import {
  checkAuthorization,
  validateRealPlannerConfig,
  TOOL_USE_OVERHEAD_TOKENS,
  type ExperimentalAuthorization,
  type GateBindings,
  type RealPlannerConfig,
} from "./realPlannerConfig";

/**
 * Pre-15C Milestone P3B-1 (PREPARATION ONLY). A GATED adapter for a future controlled Claude planning call.
 *
 * It does not import an SDK, read an environment variable or key, or open a connection. It talks only to an INJECTED
 * `PlannerTransport`. P3B-1 ships no real transport: tests inject fakes, and the dry-run injects a spy that records
 * (and rejects) any request. Credential presence is irrelevant here: only a matching `ExperimentalAuthorization`
 * opens the gate, and every gate is checked BEFORE the transport is touched.
 *
 * Output is UNTRUSTED text. The adapter creates no offsets, no validation results, no approvals, no reviewer
 * identity, no fingerprint, no provenance and no slide plan. It never retries and never repairs on its own.
 */
export interface TransportRequest {
  model: string;
  maxTokens: number;
  system: string;
  user: string;
  /** The wire JSON schema for structured output. How it is attached is the transport's concern (P3B-2). */
  outputSchema: Record<string, unknown>;
}

export interface TransportResponse {
  rawText: string;
  /** The provider's stop reason. Only "end_turn" is accepted; "max_tokens" and anything else block. */
  stopReason: string | null;
  /** The model the provider says answered. Must equal the requested model. */
  model: string | null;
  usage: unknown;
}

export interface PlannerTransport {
  send(request: TransportRequest): Promise<TransportResponse>;
}

export type RealCallKind = "plan" | "repair";

export type RealCallResult =
  | {
      status: "completed";
      untrusted: true;
      kind: RealCallKind;
      rawText: string;
      stopReason: string;
      actual: ActualCost;
    }
  | {
      status: "blocked-before-request";
      kind: RealCallKind;
      requestSent: false;
      diagnostics: PlannerDiagnostic[];
    }
  | {
      status: "rejected-after-request";
      kind: RealCallKind;
      requestSent: true;
      diagnostics: PlannerDiagnostic[];
      actual: ActualCost | null;
    }
  | {
      status: "transport-error";
      kind: RealCallKind;
      requestSent: true;
      diagnostics: PlannerDiagnostic[];
    };

export interface RealClaudeAdapter {
  readonly mode: "real-claude-gated";
  call(request: { kind: RealCallKind; system: string; user: string }): Promise<RealCallResult>;
  /** Number of requests actually handed to the transport. */
  requestCount(): number;
  ledger(): BudgetLedger;
}

/** Bounded raw response: also capped relative to max output tokens (a response cannot honestly exceed ~8 bytes/token). */
export const MAX_RAW_RESPONSE_BYTES = 400_000;
export const rawResponseLimit = (maxOutputTokens: number): number =>
  Math.min(MAX_RAW_RESPONSE_BYTES, maxOutputTokens * 8);

export function createRealClaudeAdapter(input: {
  config: RealPlannerConfig;
  transport: PlannerTransport;
  authorization: ExperimentalAuthorization | null;
  bindings: GateBindings;
  outputSchema: Record<string, unknown>;
}): RealClaudeAdapter {
  const ledger = createBudgetLedger(
    Number.isSafeInteger(input.config?.maxEstimatedCostMicroUsd) &&
      input.config.maxEstimatedCostMicroUsd > 0
      ? input.config.maxEstimatedCostMicroUsd
      : 1,
  );
  let requests = 0;
  let planStarted = false;
  let repairStarted = false;
  let planCompleted = false;
  let busy = false;

  const blockedResult = (kind: RealCallKind, diagnostics: PlannerDiagnostic[]): RealCallResult => ({
    status: "blocked-before-request",
    kind,
    requestSent: false,
    diagnostics,
  });

  return {
    mode: "real-claude-gated",
    requestCount: () => requests,
    ledger: () => ledger,
    async call(req) {
      const kind = req.kind;
      const blockedBy = (code: Parameters<typeof blocking>[0], path: string, message: string) =>
        blockedResult(kind, [blocking(code, path, message)]);

      if (kind !== "plan" && kind !== "repair")
        return blockedBy("gate-config", "kind", "unknown call kind");
      const cfg = validateRealPlannerConfig(input.config);
      if (!cfg.ok) return blockedResult(kind, cfg.diagnostics);
      if (busy) return blockedBy("gate-call-limit", "call", "a call is already in flight");

      const auth = checkAuthorization(input.authorization, input.config, input.bindings, kind);
      if (!auth.ok)
        return blockedBy(
          auth.code === "not-authorized"
            ? "gate-not-authorized"
            : auth.code === "repair-not-authorized"
              ? "gate-repair-not-authorized"
              : "gate-authorization-mismatch",
          "authorization",
          auth.message,
        );

      // Call-count policy: one plan; at most one repair, only after a completed plan, only when configured.
      if (kind === "plan" && planStarted)
        return blockedBy("gate-call-limit", "call", "only one planning call is allowed");
      if (kind === "repair") {
        if (!planCompleted)
          return blockedBy("gate-call-limit", "call", "a repair needs a completed plan call");
        if (repairStarted)
          return blockedBy("gate-call-limit", "call", "only one repair call is allowed");
      }
      if (requests >= input.config.maxCalls)
        return blockedBy(
          "gate-call-limit",
          "call",
          `at most ${input.config.maxCalls} call(s) are permitted`,
        );

      // Budget: this call's own worst case, checked against the cap before anything is sent.
      const rawIn = estimateInputTokens([req.system, req.user]);
      const withMargin =
        Math.ceil((rawIn * (100 + input.config.safetyMarginPercent)) / 100) +
        TOOL_USE_OVERHEAD_TOKENS;
      if (withMargin > input.config.maxInputTokens)
        return blockedBy(
          "budget-input-too-large",
          "maxInputTokens",
          "estimated input exceeds the configured limit",
        );
      const maxCost =
        tokensToMicroUsd(withMargin, cfg.model.inputMicroUsdPerMTok) +
        tokensToMicroUsd(input.config.maxOutputTokens, cfg.model.outputMicroUsdPerMTok);
      if (!ledger.commit(maxCost))
        return blockedBy(
          "gate-budget",
          "maxEstimatedCostMicroUsd",
          "the worst-case cost of this call exceeds the remaining budget",
        );

      busy = true;
      if (kind === "plan") planStarted = true;
      else repairStarted = true;
      requests++;
      let res: TransportResponse;
      try {
        res = await input.transport.send({
          model: input.config.modelId,
          maxTokens: input.config.maxOutputTokens,
          system: req.system,
          user: req.user,
          outputSchema: input.outputSchema,
        });
      } catch (e) {
        busy = false;
        // Only the error class and a numeric HTTP status are kept. Messages can carry headers or payloads.
        const status = (e as { status?: unknown } | null)?.status;
        const name = e instanceof Error ? e.name : "UnknownError";
        return {
          status: "transport-error",
          kind,
          requestSent: true,
          diagnostics: [
            blocking(
              "transport-error",
              "transport",
              `the request failed (${name}${typeof status === "number" ? `, HTTP ${status}` : ""}); no retry is made`,
            ),
          ],
        };
      }
      busy = false;

      const actual = calculateActualCost(input.config.modelId, res?.usage);
      if (actual.ok) ledger.recordActual(actual.actual.actualCostMicroUsd);
      const reject = (code: Parameters<typeof blocking>[0], message: string): RealCallResult => ({
        status: "rejected-after-request",
        kind,
        requestSent: true,
        diagnostics: [blocking(code, "response", message)],
        actual: actual.ok ? actual.actual : null,
      });

      if (!res || typeof res.rawText !== "string")
        return reject("response-empty", "the response has no text");
      if (!actual.ok)
        return reject("response-usage-missing", "the response did not report valid usage");
      const unusable = classifyUnusableResponse(res, input.config);
      if (unusable) return reject(unusable.code, unusable.message);
      if (kind === "plan") planCompleted = true;
      return {
        status: "completed",
        untrusted: true,
        kind,
        rawText: res.rawText,
        stopReason: res.stopReason as string, // classifyUnusableResponse accepted only "end_turn"
        actual: actual.actual,
      };
    },
  };
}

/**
 * R3-4C.5B: the provider-neutral completeness checks (answering model, stop reason, empty and oversized text), extracted UNCHANGED from
 * `adapter.call` so the production worker path applies the identical response gate. Pure; no transport, authorization or network.
 */
export function classifyUnusableResponse(
  res: { rawText: string; model: string | null; stopReason: string | null },
  config: { modelId: string; maxOutputTokens: number },
): { code: "response-model-mismatch" | "response-truncated" | "response-empty" | "response-oversized"; message: string } | null {
  if (res.model !== config.modelId)
    return { code: "response-model-mismatch", message: "the answering model differs from the requested model" };
  if (res.stopReason !== "end_turn")
    return { code: "response-truncated", message: `stop reason "${String(res.stopReason)}" is not a complete answer` };
  if (res.rawText.trim() === "") return { code: "response-empty", message: "the response text is empty" };
  if (Buffer.byteLength(res.rawText, "utf8") > rawResponseLimit(config.maxOutputTokens))
    return { code: "response-oversized", message: "the response exceeds the raw size bound" };
  return null;
}
