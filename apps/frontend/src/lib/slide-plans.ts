/**
 * Slide Plan v2 (development preview) - frontend types and pure helpers.
 *
 * The wire shapes below mirror the backend read models returned by
 * apps/backend/src/modules/lessonPlans/slidePlans.service.ts and the
 * decision / approval / dev-fixture services. The backend types are not
 * importable from the browser bundle, so they are restated here; the
 * canonical building blocks (slide, review item, meta, artifact) come from the
 * shared package and are NOT redefined.
 *
 * Nothing here decides whether a plan may be approved: that is the backend's
 * evaluator. The helpers only (a) explain what the client already knows blocks
 * an action so the button can be disabled, and (b) turn API failures into
 * messages that never contain raw internals.
 */
import type {
  PlanValidationState,
  Slide,
  SlidePlanArtifactMeta,
  SlidePlanReviewItemReadModel,
  SlidePlanVersionMeta,
} from "@ai-course-builder/shared";
import { ApiError } from "@/lib/api-client";

export type SlidePlanSourceType = "AI_GENERATED" | "OFFLINE_IMPORT" | "MOCK";

export interface SlidePlanStaleness {
  isStale: boolean;
  persistedStale: boolean;
  staleAt: string | null;
  reasons: string[];
}

export type SlidePlanSummary = SlidePlanVersionMeta & {
  version: number;
  sourceType: SlidePlanSourceType;
  approvedAt: string | null;
  staleness: SlidePlanStaleness;
};

export type ApprovedSlidePlanPointer =
  | { state: "NONE"; planId: null }
  | { state: "CURRENT"; planId: string }
  | { state: "INVALID"; planId: string | null; reason: string };

export interface SlidePlanList {
  versions: SlidePlanSummary[];
  approvedPointer: ApprovedSlidePlanPointer;
}

export interface SlidePlanDiagnosticItem {
  layer: string;
  state: PlanValidationState;
  check: string;
  slideId: string | null;
  elementId: string | null;
  message: string;
}

export interface SlidePlanDiagnosticWarning {
  slideId: string | null;
  check: string;
  message: string;
}

export interface SlidePlanDecision {
  id: string;
  reviewItemId: string;
  itemFingerprint: string;
  revision: number;
  decision: "approved" | "rejected";
  reviewerId: string;
  scriptVersionId: string;
  decidedAt: string;
}

export interface SlidePlanDetail {
  plan: SlidePlanSummary;
  slides: Slide[];
  diagnostics: { items: SlidePlanDiagnosticItem[]; warnings: SlidePlanDiagnosticWarning[] };
  contentIssues: ("slides" | "diagnostics")[];
  reviewItems: SlidePlanReviewItemReadModel[];
  decisions: SlidePlanDecision[];
  renders: SlidePlanArtifactMeta[];
  approvedPointer: ApprovedSlidePlanPointer;
}

export interface SubmittedSlidePlanDecision {
  decision: SlidePlanDecision;
  replayed: boolean;
  plan: SlidePlanSummary;
  reviewItem: SlidePlanReviewItemReadModel;
  reviewProgress: {
    total: number;
    open: number;
    approved: number;
    rejected: number;
    stale: number;
  };
}

export interface ApprovedSlidePlanResult {
  plan: SlidePlanSummary;
  alreadyApproved: boolean;
  approval: { approverId: string; approvedAt: string; comment: string | null };
  approvedPointer: ApprovedSlidePlanPointer;
  evaluation: { status: string; approvable: boolean };
}

export interface CreatedSlidePlanResult {
  plan: SlidePlanSummary;
  reviewItems: SlidePlanReviewItemReadModel[];
}

// ---------------------------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------------------------

export const REVIEW_STATUS_LABEL: Record<string, string> = {
  PENDING_REVIEW: "Pending review",
  APPROVED: "Approved",
  BLOCKED_FAIL: "Blocked: validation failed",
  BLOCKED_INCONCLUSIVE: "Blocked: validation inconclusive",
  BLOCKED_INCONSISTENT: "Blocked: inconsistent",
};

export const SOURCE_TYPE_LABEL: Record<SlidePlanSourceType, string> = {
  MOCK: "Mock (dev fixture)",
  AI_GENERATED: "AI generated",
  OFFLINE_IMPORT: "Offline import",
};

export const STALE_REASON_LABEL: Record<string, string> = {
  FLAGGED: "flagged stale",
  SCRIPT_SUPERSEDED: "a newer script was approved",
  SCRIPT_STALE: "its script is stale",
  SCRIPT_NOT_APPROVED: "its script is no longer approved",
  NO_APPROVED_SCRIPT: "the lesson has no approved script",
};

export const VALIDATION_STATE_LABEL: Record<PlanValidationState, string> = {
  PASS: "Passed",
  NEEDS_HUMAN_REVIEW: "Needs human review",
  FAIL: "Failed",
  INCONCLUSIVE: "Inconclusive",
};

export function staleReasonsText(reasons: readonly string[]): string {
  return reasons.map((r) => STALE_REASON_LABEL[r] ?? "unknown reason").join("; ");
}

// ---------------------------------------------------------------------------------------------
// Action gating (client-known blockers only; the backend stays authoritative)
// ---------------------------------------------------------------------------------------------

export function isPlanApproved(detail: SlidePlanDetail): boolean {
  return detail.plan.reviewStatus === "APPROVED";
}

/** Why review decisions cannot be submitted right now, or null when the client has no reason to block them. */
export function decisionBlockReason(detail: SlidePlanDetail): string | null {
  if (detail.contentIssues.length > 0)
    return "The stored plan content failed integrity checks, so it cannot be reviewed safely.";
  if (isPlanApproved(detail))
    return "This plan is already approved and takes no further decisions.";
  if (detail.plan.staleness.isStale)
    return `This plan is stale (${staleReasonsText(detail.plan.staleness.reasons)}) and can no longer be reviewed.`;
  return null;
}

/** Everything the client already knows that prevents plan approval. Empty does NOT mean approvable. */
export function approvalBlockers(detail: SlidePlanDetail): string[] {
  const out: string[] = [];
  if (detail.contentIssues.length > 0) out.push("The stored plan content failed integrity checks.");
  if (detail.plan.staleness.isStale)
    out.push(`The plan is stale (${staleReasonsText(detail.plan.staleness.reasons)}).`);
  if (detail.plan.reviewStatus.startsWith("BLOCKED"))
    out.push(`Validation blocks approval (${REVIEW_STATUS_LABEL[detail.plan.reviewStatus]}).`);
  const rejected = detail.reviewItems.filter((i) => i.resolution === "rejected").length;
  if (rejected > 0)
    out.push(`${rejected} review item${rejected === 1 ? " is" : "s are"} rejected.`);
  const unresolved = detail.reviewItems.filter(
    (i) => i.resolution === "open" || i.resolution === "stale",
  ).length;
  if (unresolved > 0)
    out.push(`${unresolved} review item${unresolved === 1 ? " is" : "s are"} not yet approved.`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Idempotency keys for review decisions
// ---------------------------------------------------------------------------------------------

export function newClientRequestId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * One request id per LOGICAL action. The key is the full decision payload (plan, item, fingerprint, verdict), so
 * a retry of the same action reuses its id (the server replays instead of writing twice), while a different verdict
 * or a changed fingerprint gets a fresh id. An id is only forgotten once the server confirmed the action.
 */
export class DecisionRequestIds {
  private readonly ids = new Map<string, string>();
  constructor(private readonly generate: () => string = newClientRequestId) {}
  static key(planId: string, reviewItemId: string, fingerprint: string, decision: string): string {
    return JSON.stringify([planId, reviewItemId, fingerprint, decision]);
  }
  acquire(key: string): string {
    let id = this.ids.get(key);
    if (!id) {
      id = this.generate();
      this.ids.set(key, id);
    }
    return id;
  }
  release(key: string): void {
    this.ids.delete(key);
  }
}

// ---------------------------------------------------------------------------------------------
// A4-R2: rendered presentation (PPTX) status, download and preview
// ---------------------------------------------------------------------------------------------

/** How a stored render relates to the plan's current state. Only CURRENT is presented as the current presentation. */
export type SlidePlanRenderCurrency = "CURRENT" | "UNAVAILABLE" | "SUPERSEDED" | "STALE";
export type SlidePlanRenderState = "CURRENT" | "UNAVAILABLE" | "READY_TO_RENDER" | "NOT_RENDERABLE";

export interface SlidePlanRenderView {
  id: string;
  planId: string;
  mode: "STRICT";
  rendererVersion: string;
  planFingerprint: string;
  decisionSetFingerprint: string;
  slideCount: number;
  createdAt: string;
  artifact: { id: string; type: string; mimeType: string; size: number; checksum: string };
}

export interface SlidePlanRenderListItem extends SlidePlanRenderView {
  currency: SlidePlanRenderCurrency;
}

export interface SlidePlanRenderStatus {
  planId: string;
  state: SlidePlanRenderState;
  blocked: { code: string; message: string } | null;
  current: SlidePlanRenderView | null;
  renders: SlidePlanRenderListItem[];
}

export interface RenderedSlidePlanResult {
  render: SlidePlanRenderView;
  reused: boolean;
}

export interface SlidePlanRenderPreview {
  renderId: string;
  planId: string;
  slideCount: number;
  width: number;
  height: number;
  slides: { index: number }[];
}

/** Plain-language explanation of why a plan cannot be rendered, from the server's blocking code. */
export function renderBlockedText(blocked: { code: string; message: string }): string {
  switch (blocked.code) {
    case "NOT_APPROVED":
      return "Approve this plan first. Only an approved plan can be rendered as a presentation.";
    case "STALE_PLAN":
      return "This plan is stale (its script changed or it was flagged), so it cannot be rendered. Create or approve a current plan.";
    case "NOT_CURRENT":
      return "A different version is this lesson's approved Slide Plan, so this version cannot be rendered. Earlier renders stay listed below as history.";
    default:
      return `This plan cannot be rendered right now: ${blocked.message}`;
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export type SlidePlanAction =
  "load" | "create" | "decision" | "approve" | "render" | "render-status" | "download" | "preview";

/** A user-facing message for a failed call. Never includes stack traces or the internal 5xx message. */
export function describeSlidePlanError(err: unknown, action: SlidePlanAction): string {
  if (!(err instanceof ApiError)) {
    return "Network problem: the server could not be reached. Check your connection and try again.";
  }
  const detail = err.message && err.message.trim() ? ` (${err.message.trim()})` : "";
  switch (err.status) {
    case 401:
      return "Your session has expired. Sign in again to continue.";
    case 403:
      return "The request was rejected by the security check (missing or expired token). Reload the page and try again.";
    case 404:
      return action === "create"
        ? "The development fixture endpoint is not available on this backend (it is disabled unless the server runs outside production with SLIDE_PLAN_DEV_FIXTURES=true), or this lesson could not be found."
        : "This lesson or slide plan could not be found. It may belong to another account or no longer exist.";
    case 410:
      return "The saved presentation file is no longer available. Render the presentation again to create a fresh copy.";
    case 422:
      return `The plan could not be rendered${detail}.`;
    case 503:
      return "Slide previews are not available on this server right now. The presentation file itself is unaffected and can still be downloaded.";
    case 409:
      if (action === "render")
        return `The plan can no longer be rendered${detail}. The page has been refreshed; review the current state.`;
      if (action === "render-status" || action === "download" || action === "preview")
        return `Conflict${detail}. Reload the page and try again.`;
      return action === "create"
        ? `A test plan could not be created${detail}.`
        : `Conflict${detail}. The plan has been reloaded; review the current state and try again.`;
    case 400:
      return `The server rejected the request${detail}.`;
    default:
      if (action === "preview")
        return "The slide preview could not be generated. The presentation file is unaffected and can still be downloaded.";
      if (action === "render")
        return "The presentation could not be rendered. Nothing was saved; try again in a moment.";
      return "The server hit a problem handling this request. Try again in a moment.";
  }
}

// ---------------------------------------------------------------------------------------------
// A4-M1: Slide Plan v2 generation (quote -> consent -> job) - error mapping and the supplementary job hint
// ---------------------------------------------------------------------------------------------

/** What a failed quote/start request means for the screen. Decided from the HTTP status and the backend's structured `error.code` only, never from message text. */
export type SlidePlanGenerationFailureKind =
  | "unavailable" //     503 SLIDE_PLAN_UNAVAILABLE: the intentional availability gate. Nothing is retried automatically.
  | "script-missing" //  400 NO_APPROVED_SCRIPT
  | "script-stale" //    400 SCRIPT_STALE
  | "script-invalid" //  400 SCRIPT_INVALID / SLIDE_PLAN_NOT_PLANNABLE
  | "quote-changed" //   409 SCRIPT_CHANGED: the approved script changed after the quote was issued
  | "quote-invalid" //   400 INVALID_QUOTE, or any other 400 when confirming a held quote (expired)
  | "quote-used" //      409 without a code when confirming (the quote already backs a job)
  | "insufficient-credits" // 402
  | "active-job" //      409 ACTIVE_JOB_EXISTS
  | "session" //         401 / 403
  | "not-found" //       404
  | "network" //         no HTTP response
  | "other";

export interface SlidePlanGenerationFailure {
  kind: SlidePlanGenerationFailureKind;
  /** Fixed, user-facing copy. Never contains server text, flags, diagnostics or identifiers. */
  message: string;
  /** True when the held quote can no longer be used and must be discarded (a NEW quote, consent and reservation are required). */
  discardsQuote: boolean;
}

export const SLIDE_PLAN_UNAVAILABLE_COPY =
  "Slide plan generation is currently unavailable. Please try again later. Your existing slide plans are not affected.";

export function describeSlidePlanGenerationFailure(
  failure: { status: number | null; code: string | null },
  phase: "quote" | "start",
): SlidePlanGenerationFailure {
  const f = (kind: SlidePlanGenerationFailureKind, message: string, discardsQuote = false): SlidePlanGenerationFailure => ({
    kind,
    message,
    discardsQuote,
  });
  const { status, code } = failure;
  if (status === null) return f("network", "Network problem: the server could not be reached. Check your connection and try again.");
  if (status === 503 && code === "SLIDE_PLAN_UNAVAILABLE") return f("unavailable", SLIDE_PLAN_UNAVAILABLE_COPY);
  switch (code) {
    case "NO_APPROVED_SCRIPT":
      return f("script-missing", "Approve this lesson's script first: a slide plan is generated from the approved script.");
    case "SCRIPT_STALE":
      return f("script-stale", "This lesson's approved script is out of date. Review and approve the script again, then generate a slide plan.");
    case "SCRIPT_INVALID":
    case "SLIDE_PLAN_NOT_PLANNABLE":
      return f("script-invalid", "This lesson's script can't be turned into a slide plan as it is. Revise and approve the script, then try again.");
    case "SCRIPT_CHANGED":
      return f("quote-changed", "The lesson's approved script changed after this quote was issued. No credits were reserved. Request a new quote.", true);
    case "INVALID_QUOTE":
      return f("quote-invalid", "This quote is no longer valid. No credits were reserved. Request a new quote.", true);
    case "ACTIVE_JOB_EXISTS":
      return f("active-job", "A slide plan is already being generated for this lesson. Showing its status.", true);
  }
  if (status === 402)
    return f("insufficient-credits", "You don't have enough available credits for this generation. No credits were reserved. Add credits, then request a new quote.");
  if (status === 401 || status === 403) return f("session", "Your session has expired or the request was rejected. Reload the page and sign in again.");
  if (status === 404) return f("not-found", "This lesson could not be found. It may belong to another account or no longer exist.");
  if (phase === "start" && status === 400)
    return f("quote-invalid", "This quote has expired. No credits were reserved. Request a new quote.", true);
  if (phase === "start" && status === 409)
    return f("quote-used", "This quote has already been used. Request a new quote to generate again.", true);
  return f("other", "We couldn't start slide plan generation. Check this lesson's status below, then try again in a moment.");
}

/**
 * A supplementary RECOVERY HINT only: the id of a job this browser started for this lesson, so that if the job finishes before the
 * active-job lookup can see it, the result can still be bound exactly. It is never the source of truth and never grants anything:
 *  - the key is scoped to the signed-in USER, the course and the lesson, so another account on the same browser never reads it;
 *  - the section consumes it once, only when the server reports no active job, and reads the job back through the authorized API;
 *  - the GenerationJob wire contract does not name its lesson, so the hint is accepted ONLY if the job succeeded AND a plan listed for
 *    THIS lesson carries that job id (that is the lesson proof); anything else is dropped without being shown, adopted or cancellable.
 * Storage may be unavailable or full; every access is guarded and a failure just means there is no hint.
 */
const jobHintKey = (userId: string, courseId: string, lessonId: string) => `slide-plan-job-hint:${userId}:${courseId}:${lessonId}`;
export function rememberSlidePlanJob(userId: string, courseId: string, lessonId: string, jobId: string): void {
  try {
    window.localStorage.setItem(jobHintKey(userId, courseId, lessonId), jobId);
  } catch {
    /* no hint */
  }
}
export function recallSlidePlanJob(userId: string, courseId: string, lessonId: string): string | null {
  try {
    const v = window.localStorage.getItem(jobHintKey(userId, courseId, lessonId));
    return v && v.length > 0 && v.length <= 200 ? v : null;
  } catch {
    return null;
  }
}
export function forgetSlidePlanJob(userId: string, courseId: string, lessonId: string): void {
  try {
    window.localStorage.removeItem(jobHintKey(userId, courseId, lessonId));
  } catch {
    /* nothing to forget */
  }
}

/**
 * Exact result binding. The plan a succeeded job created is the ONE listed plan whose `generationJobId` equals the job's id. Never the newest
 * plan, the highest version, or a plan that merely shares the script version. Returns null when it is not (yet) listed.
 */
export function findPlanForJob(versions: readonly SlidePlanSummary[], jobId: string): SlidePlanSummary | null {
  return versions.find((v) => v.generationJobId === jobId) ?? null;
}
