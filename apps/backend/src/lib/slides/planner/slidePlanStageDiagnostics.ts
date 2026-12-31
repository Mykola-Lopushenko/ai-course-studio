import type { PlannerDiagnostic, PlannerDiagnosticCode } from "./plannerDiagnostics";

/**
 * A4-R3-2 (F2). Diagnostic PRIVACY BOUNDARY for the slide-plan stage adapter.
 *
 * Planner and validator messages can quote lesson text, visible slide text, model-chosen identifiers, or provider error
 * text. Nothing below trusts message text. A stage diagnostic is rebuilt from:
 *  - `severity` and `code` (fixed vocabularies, unchanged),
 *  - a deterministic message looked up BY CODE in `STAGE_DIAGNOSTIC_MESSAGES` (an exhaustive map: adding a diagnostic
 *    code without an entry here is a compile error),
 *  - a SANITIZED path: every identifier segment that is not a known structural name, an index or `slide-N` is replaced
 *    by `*`, characters outside a small safe set are dropped and the length is capped,
 *  - for `p1-fail` / `p1-inconclusive` only, the validator's `layer/check` rule id, accepted only when it has the exact
 *    shape of a rule id (lower-case words joined by `-` and one `/`) and is at most 64 characters.
 * The original message text is discarded. Counts and lengths are bounded.
 */
export const MAX_STAGE_DIAGNOSTICS = 50;
export const MAX_STAGE_DIAGNOSTIC_MESSAGE = 300;
const MAX_PATH = 80;

export interface StageDiagnostic extends PlannerDiagnostic {
  /** Validator `layer/check` rule id for p1-* diagnostics. Never free text. */
  rule?: string;
}

export const STAGE_DIAGNOSTIC_MESSAGES: Readonly<Record<PlannerDiagnosticCode, string>> = Object.freeze({
  "index-script-invalid": "The script snapshot could not be indexed.",
  "index-invariant-violated": "The sentence index failed an internal consistency check.",
  "unknown-sentence-id": "The plan cites a sentence id that does not exist in this script.",
  "foreign-sentence-id": "The plan cites a sentence id that belongs to a different script.",
  "empty-selection": "A required source selection is empty or malformed.",
  "duplicate-sentence-id": "A source selection repeats a sentence id.",
  "noncontiguous-selection": "A quoted selection skips a sentence in the middle.",
  "out-of-order-selection": "A selection lists sentences out of source order.",
  "script-index-mismatch": "The sentence index does not match the script.",
  "index-tampered": "The sentence index does not match what the application built.",
  "ambiguous-source-quote": "A source quote matches more than one place in the script.",
  "unresolvable-source-quote": "A source quote could not be resolved in the script.",
  "draft-json-invalid": "The model response is not valid JSON.",
  "draft-schema-invalid": "The model response does not match the required draft schema.",
  "forbidden-key": "The model response contains a field that is not allowed.",
  "unsupported-layout": "The plan uses a layout that is not supported.",
  "assembly-invalid-plan": "The draft could not be assembled into a valid plan.",
  "assembly-no-section": "A slide could not be mapped to a script section.",
  "planner-call-limit": "The planner call limit was reached.",
  "repair-unavailable": "A repair was needed but is not available.",
  "script-changed": "The script changed while planning.",
  "p1-fail": "The plan failed a validation check.",
  "p1-inconclusive": "A validation check could not reach a conclusion.",
  "decisions-not-offline-marked": "Review decisions were not accepted.",
  "decisions-format": "Review decisions are malformed.",
  "decision-invalid": "A review decision is invalid.",
  "decision-conflict": "Review decisions conflict.",
  "decision-unknown-item": "A review decision refers to an unknown item.",
  "decision-group-level-rejected": "A group-level review decision was rejected.",
  "config-unsupported-model": "The model is not a verified model.",
  "config-invalid-token-limit": "A token limit is missing or invalid.",
  "config-invalid-call-limit": "The call limit is invalid.",
  "config-missing-cap": "The spending cap is missing or invalid.",
  "config-invalid-margin": "The input safety margin is invalid.",
  "config-invalid-price": "The model pricing entry is invalid.",
  "budget-input-too-large": "The estimated input is larger than the configured limit.",
  "budget-invalid-estimate": "The cost estimate could not be computed.",
  "budget-over-cap": "The estimated maximum cost exceeds the configured cap.",
  "quote-invalid-margin": "The target gross margin is invalid.",
  "quote-invalid-credit-value": "The credit value is invalid.",
  "quote-credit-overflow": "The credit ceiling cannot be represented safely.",
  "advisory-narrated-detail-not-visible": "A narrated sentence with notable detail is not shown on any slide. Please review.",
  "advisory-summary-may-omit-detail": "A summary may omit detail present in its source. Please review.",
  "stage-invalid-request": "The stage request is invalid.",
  "stage-snapshot-mismatch": "The script snapshot does not match the request.",
  "stage-invalid-mode": "The execution mode is not recognized.",
  "stage-production-blocked": "Production execution is not enabled in this adapter.",
  "stage-transport-missing": "No transport was provided.",
  "stage-repair-disabled": "Automatic repair is disabled.",
  "stage-unexpected-error": "The planning pipeline failed unexpectedly.",
  "stage-prompt-mismatch": "The planner used a different prompt than the preflight.",
  "usage-invalid": "The provider usage report was missing or invalid.",
  "gate-not-authorized": "No valid authorization was supplied.",
  "gate-authorization-mismatch": "The authorization does not match this model, prompt, script, call count and spend cap.",
  "gate-repair-not-authorized": "A repair call is not authorized.",
  "gate-call-limit": "The call limit was reached.",
  "gate-budget": "The call would exceed the budget.",
  "gate-config": "The planner configuration was rejected by the gate.",
  "response-oversized": "The provider response was too large and was rejected.",
  "response-truncated": "The provider response was truncated and was rejected.",
  "response-model-mismatch": "The provider response came from an unexpected model.",
  "response-empty": "The provider response was empty.",
  "response-usage-missing": "The provider response had no usage report.",
  "transport-error": "The provider request failed. No retry was made.",
});

const SEVERITIES = new Set(["blocking", "warning", "info"]);

/** Structural names that may appear in a path. Anything else (model- or lesson-chosen) becomes `*`. */
const SAFE_SEGMENTS: ReadonlySet<string> = new Set([
  "draftVersion", "slides", "layoutIntent", "title", "elements", "narration", "relations", "readingOrder", "reuse",
  "shape", "text", "provenance", "type", "id", "sentenceIds", "from", "to", "deck", "script", "scriptSnapshot",
  "scriptVersionId", "scriptFingerprint", "sections", "lessonId", "config", "executionMode", "transport", "pipeline",
  "promptFingerprint", "modelId", "maxCalls", "maxOutputTokens", "maxInputTokens", "maxEstimatedCostMicroUsd",
  "safetyMarginPercent", "allowRepair", "targetGrossMargin", "usdPerCredit", "reservedCredits", "floatFormulaCredits",
]);

export function sanitizePath(path: unknown): string {
  if (typeof path !== "string") return "";
  const kept = path.slice(0, 400).replace(/[A-Za-z0-9_-]+/g, (tok) =>
    SAFE_SEGMENTS.has(tok) || /^\d{1,4}$/.test(tok) || /^slide-\d{1,3}$/.test(tok) ? tok : "*",
  );
  return kept.replace(/[^A-Za-z0-9_\-.[\]/*]/g, "").slice(0, MAX_PATH);
}

const RULE_ID = /^[a-z][a-z0-9-]{0,30}\/[a-z][a-z0-9-]{0,30}$/;

function ruleOf(code: string, message: unknown): string | undefined {
  if ((code !== "p1-fail" && code !== "p1-inconclusive") || typeof message !== "string") return undefined;
  const head = message.slice(0, 80).split(": ", 1)[0] ?? "";
  return RULE_ID.test(head) ? head : undefined;
}

/** Rebuilds a bounded, privacy-safe diagnostic list. Unknown codes or severities degrade to a generic entry. */
export function toStageDiagnostics(list: readonly PlannerDiagnostic[]): StageDiagnostic[] {
  return list.slice(0, MAX_STAGE_DIAGNOSTICS).map((d) => {
    const known = Object.prototype.hasOwnProperty.call(STAGE_DIAGNOSTIC_MESSAGES, d.code);
    const code = (known ? d.code : "stage-unexpected-error") as PlannerDiagnosticCode;
    const out: StageDiagnostic = {
      severity: SEVERITIES.has(d.severity) ? d.severity : "blocking",
      code,
      path: sanitizePath(d.path),
      message: STAGE_DIAGNOSTIC_MESSAGES[code].slice(0, MAX_STAGE_DIAGNOSTIC_MESSAGE),
    };
    const rule = known ? ruleOf(d.code, d.message) : undefined;
    if (rule) out.rule = rule;
    return out;
  });
}
