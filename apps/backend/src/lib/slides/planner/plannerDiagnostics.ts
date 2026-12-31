/**
 * Pre-15C Milestone P3A (OFFLINE). Diagnostics shared by the planner modules. Messages are produced by the
 * application and never contain script text, only ids, paths and counts.
 */
export type PlannerSeverity = "blocking" | "warning" | "info";

export type PlannerDiagnosticCode =
  // sentence index
  | "index-script-invalid"
  | "index-invariant-violated"
  // sentence resolution (trust boundary)
  | "unknown-sentence-id"
  | "foreign-sentence-id"
  | "empty-selection"
  | "duplicate-sentence-id"
  | "noncontiguous-selection"
  | "out-of-order-selection"
  | "script-index-mismatch"
  | "index-tampered"
  | "ambiguous-source-quote"
  | "unresolvable-source-quote"
  // draft parsing
  | "draft-json-invalid"
  | "draft-schema-invalid"
  | "forbidden-key"
  // assembly
  | "unsupported-layout"
  | "assembly-invalid-plan"
  | "assembly-no-section"
  // pipeline
  | "planner-call-limit"
  | "repair-unavailable"
  | "script-changed"
  | "p1-fail"
  | "p1-inconclusive"
  // review decisions
  | "decisions-not-offline-marked"
  | "decisions-format"
  | "decision-invalid"
  | "decision-conflict"
  | "decision-unknown-item"
  | "decision-group-level-rejected"
  // P3B-1 gated real-planner preparation
  | "config-unsupported-model"
  | "config-invalid-token-limit"
  | "config-invalid-call-limit"
  | "config-missing-cap"
  | "config-invalid-margin"
  | "config-invalid-price"
  | "budget-input-too-large"
  | "budget-invalid-estimate"
  | "budget-over-cap"
  | "quote-invalid-margin"
  | "quote-invalid-credit-value"
  | "quote-credit-overflow"
  | "advisory-narrated-detail-not-visible"
  | "advisory-summary-may-omit-detail"
  | "stage-invalid-request"
  | "stage-snapshot-mismatch"
  | "stage-invalid-mode"
  | "stage-production-blocked"
  | "stage-transport-missing"
  | "stage-repair-disabled"
  | "stage-unexpected-error"
  | "stage-prompt-mismatch"
  | "usage-invalid"
  | "gate-not-authorized"
  | "gate-authorization-mismatch"
  | "gate-repair-not-authorized"
  | "gate-call-limit"
  | "gate-budget"
  | "gate-config"
  | "response-oversized"
  | "response-truncated"
  | "response-model-mismatch"
  | "response-empty"
  | "response-usage-missing"
  | "transport-error";

export interface PlannerDiagnostic {
  severity: PlannerSeverity;
  code: PlannerDiagnosticCode;
  /** Location in the draft / request (for example `slides[2].elements[0].sentenceIds`). */
  path: string;
  message: string;
}

export const blocking = (
  code: PlannerDiagnosticCode,
  path: string,
  message: string,
): PlannerDiagnostic => ({ severity: "blocking", code, path, message });

export const warning = (
  code: PlannerDiagnosticCode,
  path: string,
  message: string,
): PlannerDiagnostic => ({ severity: "warning", code, path, message });

export const hasBlocking = (d: readonly PlannerDiagnostic[]): boolean =>
  d.some((x) => x.severity === "blocking");
