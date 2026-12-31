import { createRequire } from "node:module";

/**
 * Pre-15C Milestone P3A (OFFLINE). The deterministic experiment summary (no timestamps, no host paths).
 * Every safety field is a constant: the offline experiment cannot make a paid call, read a key, or authorize anything.
 */
export const SUMMARY_VERSION = "p3a-experiment-summary-1";

export const SAFETY = {
  paidCalls: 0,
  networkCalls: 0,
  apiKeysRead: false,
  offlineSimulationOnly: true,
  productionApproval: false,
  reviewerIdentityAuthenticated: false,
  evaluationOutputIsApproved: false,
  /** Nobody approved the lesson text for any purpose, and nothing here authorizes sending it to an external API. */
  humanApprovalOfSource: false,
  externalApiUseAuthorized: false,
} as const;

/**
 * Experiment-facing readiness. It is NOT human approval. The P1 evaluator's own status (`APPROVED` for a PASS plan
 * with no review items) is kept unchanged as `p1EvaluatorStatus`; this separate status says what it means here.
 */
export type ExperimentReadiness =
  | "READY_NO_REVIEW_ITEMS"
  | "PENDING_REVIEW_DECISIONS"
  | "REVIEW_REJECTED"
  | "REVIEW_DECISIONS_SATISFIED_SIMULATION_ONLY"
  | "BLOCKED_FAIL"
  | "BLOCKED_INCONCLUSIVE"
  | "BLOCKED_INCONSISTENT";

export const READINESS_MEANING =
  "Readiness means P1 validation did not block and every review item (if any) has a current offline simulation " +
  "decision. It is not human approval of the source content, not authorization to send content to an external API, " +
  "not production approval, and no reviewer identity is authenticated.";

export function experimentReadiness(
  ev: { status: string; approvable: boolean; rejectedReviewItemIds: readonly string[] },
  reviewItemCount: number,
): ExperimentReadiness {
  if (
    ev.status === "BLOCKED_FAIL" ||
    ev.status === "BLOCKED_INCONCLUSIVE" ||
    ev.status === "BLOCKED_INCONSISTENT"
  )
    return ev.status;
  if (ev.approvable)
    return reviewItemCount === 0
      ? "READY_NO_REVIEW_ITEMS"
      : "REVIEW_DECISIONS_SATISFIED_SIMULATION_ONLY";
  return ev.rejectedReviewItemIds.length > 0 ? "REVIEW_REJECTED" : "PENDING_REVIEW_DECISIONS";
}

export interface ExperimentSummary {
  summaryVersion: string;
  experimentId: string;
  fixture: { name: string; status: string; contentFingerprint: string };
  scenario: { name: string; description: string; expectation: string };
  script: { versionId: string; fingerprint: string; sections: number; sentences: number };
  prompt: { version: string; fingerprint: string } | null;
  draftSchemaVersion: string;
  planner: {
    status: string;
    adapterCalls: number;
    attempts: {
      kind: string;
      endedAt: string;
      validationState: string | null;
      diagnosticCount: number;
      diagnosticCodes: string[];
      rawResponseSha256: string;
    }[];
  } | null;
  validation: {
    state: string;
    reviewItemCount: number;
    reviewGroupCount: number;
    recomputedBeforeApproval: boolean;
    recomputeMatchesFirstRun: boolean;
  } | null;
  approval: {
    /** Experiment-facing status (see ExperimentReadiness). Not human approval. */
    experimentReadiness: ExperimentReadiness;
    /** Status returned by the unchanged P1 evaluator, kept for compatibility only. */
    p1EvaluatorStatus: string;
    p1Approvable: boolean;
    /** True only when review items existed and each has a current decision. Decisions are offline simulation. */
    reviewDecisionsSatisfied: boolean;
    readinessMeaning: string;
    openItems: number;
    rejectedItems: number;
    staleDecisions: number;
    invalidDecisions: number;
    decisionsFileSupplied: boolean;
    decisionsAccepted: number;
    decisionDiagnostics: number;
  } | null;
  render: {
    requestedMode: string;
    attempted: boolean;
    skippedReason: string | null;
    status: string | null;
    mode: string | null;
    success: boolean | null;
    /** P2 strict gate passed (P1 not blocked and evaluator approvable). Not human approval. */
    strictGatePassed: boolean | null;
    reviewPending: boolean | null;
    slideCount: number | null;
    blockingDiagnostics: number | null;
    warningDiagnostics: number | null;
  };
  safety: typeof SAFETY;
  tools: { node: string; pptxgenjs: string; zod: string };
  blocked: { stage: string; reason: string } | null;
  artifactsWritten: string[];
}

function versionOf(pkg: string): string {
  try {
    const req = createRequire(__filename);
    const v = (req(`${pkg}/package.json`) as { version?: string }).version;
    return v ?? "unknown";
  } catch {
    return "unknown";
  }
}

export function toolVersions(): ExperimentSummary["tools"] {
  return { node: process.version, pptxgenjs: versionOf("pptxgenjs"), zod: versionOf("zod") };
}
