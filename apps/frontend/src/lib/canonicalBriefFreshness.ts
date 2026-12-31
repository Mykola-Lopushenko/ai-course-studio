import type { CanonicalBriefFreshness, CanonicalBriefFreshnessReason } from "@ai-course-builder/shared";

/**
 * UX-3C.5A.6. The ONE interpretation of the backend's advisory Brief freshness, shared by the Brief panel, the Overview and the stage navigation so
 * they cannot disagree. It only READS the backend's `status` and `reasons` (status precedence is the backend's: UNKNOWN > NOT_AVAILABLE > STALE >
 * UPDATING > FRESH); it never infers freshness from timestamps or successful saves, and it never authorizes anything.
 */

export interface FreshnessInput {
  /** The last successfully parsed answer, if any (possibly older than a failed refresh). */
  data: CanonicalBriefFreshness | undefined;
  isPending: boolean;
  isError: boolean;
}

export interface FreshnessContext {
  archived: boolean;
  /** The existing user-initiated "Re-run analysis" action is actually offered on this surface right now. */
  canRerun: boolean;
}

export type FreshnessAdvisory = "Needs review" | "Updating" | "Status unverified";

export type FreshnessView =
  /** Nothing to show: loading, FRESH, or NOT_AVAILABLE (the Brief panel keeps its own "no brief yet" experience). */
  | { kind: "none" }
  /** Freshness could not be established and nothing usable is cached. It says nothing about the Brief itself. */
  | { kind: "unavailable"; message: string }
  | {
      kind: "notice";
      status: "STALE" | "UPDATING" | "UNKNOWN";
      advisory: FreshnessAdvisory;
      title: string;
      message: string;
      /** "edit_details" -> the course-details editor; "open_brief" -> the Brief stage; null -> no action is offered. */
      action: "edit_details" | "open_brief" | null;
      /** The answer shown is a cached one whose latest refresh failed: it is not newly verified. */
      cached: boolean;
    };

const UNAVAILABLE = "We couldn't check whether the Brief is up to date. Its content is unchanged and still available.";

/**
 * Recovery for a CONFIRMED Brief (UX-3C.5A.6 FIX2): may the existing user-initiated "Re-run analysis" be offered although the Brief is approved?
 * Only when the backend's latest answer, successfully obtained, says the Brief is STALE because the intake is OUTDATED, and nothing else is in the way:
 * not diverged (that needs reconciliation first), nothing running or waiting to publish, no pending draft, and the course is not archived. A cached answer whose
 * latest refresh failed, a loading state, UNKNOWN, UPDATING, FRESH and NOT_AVAILABLE all answer false. This only decides whether a BUTTON is shown; every
 * backend guard (quote, credits, intake basis, active job) still applies when it is used.
 */
export function canRerunConfirmedBrief(input: FreshnessInput, context: Pick<FreshnessContext, "archived">): boolean {
  const { data, isError, isPending } = input;
  if (context.archived || isError || isPending || !data) return false;
  if (data.status !== "STALE") return false;
  const has = (reason: CanonicalBriefFreshnessReason) => data.reasons.includes(reason);
  return has("INTAKE_OUTDATED") && !has("INTAKE_DIVERGED") && !has("ANALYSIS_ACTIVE") && !has("PUBLICATION_PENDING") && !has("DRAFT_PENDING");
}

export function describeBriefFreshness(input: FreshnessInput, context: FreshnessContext): FreshnessView {
  const { data, isError } = input;
  if (!data) return isError ? { kind: "unavailable", message: UNAVAILABLE } : { kind: "none" };
  const cached = isError;
  const has = (reason: CanonicalBriefFreshnessReason) => data.reasons.includes(reason);

  switch (data.status) {
    case "NOT_AVAILABLE":
      return { kind: "none" };
    case "FRESH":
      // A cached FRESH answer whose refresh failed is NOT verified.
      return cached ? { kind: "unavailable", message: UNAVAILABLE } : { kind: "none" };
    case "UNKNOWN":
      return {
        kind: "notice",
        status: "UNKNOWN",
        advisory: "Status unverified",
        title: "Brief status can't be verified",
        message: has("INTAKE_UNREADABLE")
          ? "The course details can't be read right now, so we can't verify whether the Brief is up to date. Existing content is unchanged and still available."
          : "We can't currently verify whether the Brief is up to date. Existing content is unchanged and still available.",
        action: null,
        cached,
      };
    case "UPDATING": {
      const parts: string[] = [];
      if (has("ANALYSIS_ACTIVE")) parts.push("A Brief analysis is running.");
      if (has("PUBLICATION_PENDING")) parts.push("A finished analysis result is waiting to be published.");
      return {
        kind: "notice",
        status: "UPDATING",
        advisory: "Updating",
        title: "Brief is being updated",
        message: `${parts.join(" ")} The current Brief stays available and unchanged until it finishes.`.trim(),
        action: null,
        cached,
      };
    }
    case "STALE": {
      const diverged = has("INTAKE_DIVERGED");
      const outdated = has("INTAKE_OUTDATED");
      const draftPending = has("DRAFT_PENDING");
      const busy = has("ANALYSIS_ACTIVE") || has("PUBLICATION_PENDING") ? " A Brief analysis is also in progress." : "";
      if (diverged) {
        return {
          kind: "notice",
          status: "STALE",
          advisory: "Needs review",
          title: "Course details need reconciliation",
          message:
            "The course details no longer match the version this Brief was analyzed from. Existing content stays available and unchanged." +
            (outdated ? " The Brief was also analyzed from an earlier version of the details." : "") +
            (context.archived
              ? " This course is archived: restore it to review the details."
              : " Review and confirm the course details first; re-running the analysis alone does not resolve this.") +
            busy,
          action: context.archived ? null : "edit_details",
          cached,
        };
      }
      if (outdated) {
        return {
          kind: "notice",
          status: "STALE",
          advisory: "Needs review",
          title: "Course details changed after this Brief was analyzed",
          message:
            "Existing Brief content stays available and unchanged." +
            (context.canRerun ? " Re-run the analysis if you want it to reflect the changes." : " It does not yet reflect the changes.") +
            busy,
          action: null,
          cached,
        };
      }
      if (draftPending) {
        return {
          kind: "notice",
          status: "STALE",
          advisory: "Needs review",
          title: "A newer Brief draft is waiting",
          message: "A newer draft hasn't been confirmed yet. The currently confirmed Brief is unchanged." + busy,
          action: null,
          cached,
        };
      }
      return {
        kind: "notice",
        status: "STALE",
        advisory: "Needs review",
        title: "Brief needs review",
        message: "The Brief may not reflect the latest course details. Existing content stays available and unchanged." + busy,
        action: null,
        cached,
      };
    }
  }
}
