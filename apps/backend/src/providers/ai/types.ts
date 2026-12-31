/**
 * Provider-independence boundary: business logic depends on
 * this interface, never on a specific vendor's SDK/response shape. Swapping
 * MockAiProvider for a real Claude/Gamma/ElevenLabs-backed implementation
 * later should not require touching generation.worker.ts or any module that
 * consumes this type.
 *
 * Extended for Task 3A with the minimum shape needed to exercise the
 * quote -> reserve -> run -> reconcile pipeline end-to-end against a
 * deterministic mock: a generic `generate` call, not tied to any specific
 * content type (research/outline/script/...) since none of those exist yet.
 * Task 3B+ can add stage-specific request/response shapes without changing
 * this interface's contract for callers that only need the generic path.
 */
import type { Prisma } from "@prisma/client";
export interface AiProvider {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  /**
   * Whether this provider can interrupt work it has already started. The
   * mock provider reports false - Task 3A's cancellation design (see
   * generation.service.ts) rejects any cancel request against a RUNNING job
   * outright rather than implying an interruption that cannot happen. A
   * future real provider adapter that exposes an actual abort/cancel API
   * call would report true here.
   */
  readonly supportsCancellation: boolean;
  generate(input: GenerationInput): Promise<GenerationResult>;
}

export interface GenerationInput {
  stage: string;
  /**
   * Deliberately untyped (Record<string, unknown>) - Task 3A has no real
   * per-stage request shape yet. Includes `estimatedCredits` from the
   * job's quote so the mock provider can compute a deterministic actual
   * cost relative to the estimate (see mockProvider.ts).
   */
  payload: Record<string, unknown>;
}

/**
 * A4-R3-4C.5B.3. OPTIONAL hook a stage may attach to its successful result so that its OWN financial/side-effect bookkeeping commits or rolls back
 * TOGETHER with the worker's success transaction (provider-neutral: the worker knows nothing about money). Every method must be safe to call once.
 */
export interface PublicationFinalizer {
  /** Called immediately BEFORE the success transaction opens: starts the stage's shared persistence-budget clock and returns the EXPLICIT interactive-transaction bounds. */
  begin(): { maxWaitMs: number; timeoutMs: number };
  /** Runs inside the worker's success transaction as its LAST step. Any throw rolls the WHOLE transaction back (nothing is published). */
  inTransaction(tx: Prisma.TransactionClient): Promise<void>;
  /** The fenced update affected no row: this worker no longer owns the job, so nothing was published. Never throws. */
  afterOwnershipLost(): Promise<void>;
  /** The success transaction threw. A thrown error is NOT proof of rollback: the finalizer establishes the real outcome. Never throws. */
  afterTransactionError(): Promise<"COMMITTED" | "NOT_PUBLISHED">;
  /** R3-4C.5B.4: the success transaction committed WITHOUT error: any tentative evidence becomes final. Never throws. */
  afterCommit?(): void;
  /** F70 (D58/D59): the configured bounded Course-lock timeout (ms) for the Course-first publication transaction. Optional: absent for finalizers that predate it. */
  readonly lockTimeoutMs?: number;
  /** F70 (D58): the SAME monotonic clock the finalizer's shared persistence budget uses, so the retry deadline and the budget can never disagree. */
  readonly monotonicNowMs?: () => number;
}

export interface GenerationResult {
  output: Record<string, unknown>;
  actualCreditsUsed: number;
  usageMetadata?: Record<string, unknown>;
  /** Present only for a stage that needs atomic financial publication (slide_plan production). Never persisted. */
  publicationFinalizer?: PublicationFinalizer;
}

/**
 * Narrow, bounded diagnostic snapshot of a provider response that could not
 * be parsed/validated as the stage's required structured output - captured
 * so the NEXT occurrence of this failure is actually diagnosable (see
 * claudeProvider.ts's catch around JSON.parse), without ever persisting the
 * full raw model output anywhere (review finding: the earlier
 * real Script generation failure left nothing recoverable at all).
 * Deliberately minimal - a length and two short, bounded text snippets, not
 * the full response - so this can safely be persisted in
 * GenerationJob.usageMetadataJson (see generation.worker.ts) without ever
 * putting unbounded model output into a column, and without needing a
 * schema change.
 */
export interface FailedOutputDiagnostics {
  /** Anthropic's reported stop_reason for this response, if known. */
  stopReason: string | null;
  /** Full length (in characters) of the raw response text that failed to parse/validate. */
  responseTextLength: number;
  /** First N characters of the raw response text (bounded - see claudeProvider.ts's snippet length constant). */
  responseTextPrefix: string;
  /** Last N characters of the raw response text (bounded, same length as the prefix). */
  responseTextSuffix: string;
}

/**
 * Discriminates *why* a GenerationValidationError was thrown, beyond the
 * generic "your request/output was invalid" the class already conveys.
 * "OUTPUT_TRUNCATED" is new (see claudeProvider.ts): the provider's response
 * hit its max-output-token limit (Anthropic's stop_reason === "max_tokens")
 * before producing a complete, parsable structured response - a distinct,
 * actionable failure mode from an ordinary non-JSON or schema-invalid
 * response. Every other/pre-existing throw site in this codebase passes no
 * explicit code and keeps the original "VALIDATION_FAILED" default, so this
 * is purely additive - no existing call site or behavior changes.
 */
export type GenerationValidationErrorCode = "VALIDATION_FAILED" | "OUTPUT_TRUNCATED";

/**
 * Thrown to signal a validation failure - either a provider's own
 * pre-execution/input validation (a request-shape problem), or, as of Task
 * 3B, a stage-success handler rejecting a provider's *output* as not
 * satisfying a domain invariant (e.g. research.service.ts's "every fact
 * claim needs a citation", strategy.service.ts's "at least 2 distinct
 * options") before persisting it - see those handlers and
 * generation.worker.ts's transactional success boundary, which rolls back
 * any partial writes a handler already made in the same transaction. Either
 * way the worker maps this to GenerationJobStatus.FAILED_VALIDATION instead
 * of FAILED - see generation.worker.ts. A real provider adapter should
 * throw this for "your request was malformed" responses and a plain Error
 * (or a future more specific class) for transient/provider-side failures.
 *
 * Extended (smallest typed change, no `any`) with three OPTIONAL fields so
 * a provider that already consumed real tokens/cost before a parse/
 * validation failure can carry that forward for observability, without
 * changing GenerationResult's success-path contract or any existing throw
 * site:
 *  - `code`: see GenerationValidationErrorCode above. Defaults to
 *    "VALIDATION_FAILED" when not given, so every pre-existing
 *    `new GenerationValidationError(message)` call keeps its exact current
 *    behavior.
 *  - `usageMetadata`: the real provider usage (tokens/model/etc.) for the
 *    call that produced the invalid output, if any was captured before the
 *    failure - see generation.worker.ts's catch branch, which now persists
 *    this for diagnostics even though the job still fails and its
 *    reservation is still fully released (billing semantics unchanged).
 *  - `diagnostics`: see FailedOutputDiagnostics above.
 */
export class GenerationValidationError extends Error {
  readonly code: GenerationValidationErrorCode;
  readonly usageMetadata?: Record<string, unknown>;
  readonly diagnostics?: FailedOutputDiagnostics;

  constructor(
    message: string,
    options?: {
      code?: GenerationValidationErrorCode;
      usageMetadata?: Record<string, unknown>;
      diagnostics?: FailedOutputDiagnostics;
    },
  ) {
    super(message);
    this.name = "GenerationValidationError";
    this.code = options?.code ?? "VALIDATION_FAILED";
    this.usageMetadata = options?.usageMetadata;
    this.diagnostics = options?.diagnostics;
  }
}

/**
 * A4-R3-4B. A stage-execution failure that states its own safe terminal status, stable error code and FIXED message.
 * The shared worker uses these three fields verbatim and nothing else about the error: no raw exception text, model
 * output or provider diagnostic can reach the job row through it. `usageMetadata` must be content-free. Every other
 * stage keeps using GenerationValidationError / plain Error exactly as before.
 */
export class StageExecutionError extends Error {
  constructor(
    readonly terminalStatus: "FAILED" | "FAILED_VALIDATION",
    readonly code: string,
    message: string,
    readonly usageMetadata?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "StageExecutionError";
  }
}
