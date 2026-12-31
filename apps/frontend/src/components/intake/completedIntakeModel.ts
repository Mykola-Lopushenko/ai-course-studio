import { completedIntakeStateSchema, type CompletedIntakeMode, type CompletedIntakeState, type CourseDetail, type CourseIntakeDraft } from "@ai-course-builder/shared";
import { ApiError } from "@/lib/api-client";
import { friendlyIssue, type ColumnFields, type FieldErrors } from "./intakeModel";

/**
 * UX-3C.5A.5B - the pure model of the Completed Intake Editor: which kind of editing session a completed course allows,
 * how the form maps to the strict shared state, and how a failed save is explained. No request is made here.
 */

// ---------------------------------------------------------------------------
// Editing session (decided ONCE per visit from the course as loaded)
// ---------------------------------------------------------------------------

/** The sync states the backend lets a revision-checked save/reconcile act on (verified against courses.completedIntake.service). */
export type EditableSyncState = "in_sync" | "diverged" | "no_snapshot" | "snapshot_unreadable";

export type CompletedEditSession =
  | {
      status: "ready";
      /** The revision the editor opened with. Fixed for the visit: it is never replaced by a newer token. */
      baseRevision: string;
      /**
       * Verified eligibility: `save` only for an in-sync intake (the backend answers 409 INTAKE_RECONCILIATION_REQUIRED otherwise);
       * `reconcile` for diverged, no_snapshot and snapshot_unreadable (all three create a new snapshot; an in-sync intake answers
       * 409 INTAKE_NOT_DIVERGED). live_unreadable is never writable (409 INTAKE_LIVE_DATA_MALFORMED).
       */
      mutation: CompletedIntakeMode;
      syncState: EditableSyncState;
    }
  | { status: "archived" }
  | { status: "unavailable"; reason: "no_metadata" | "no_revision" | "unreadable" | "unknown_state" };

export function isArchivedCourse(course: CourseDetail): boolean {
  return course.status === "archived" || (course.archivedAt ?? null) !== null;
}

/** Fails closed: anything that is not an explicitly recognised, revision-bearing state is not editable. */
export function resolveCompletedEditSession(course: CourseDetail): CompletedEditSession {
  if (isArchivedCourse(course)) return { status: "archived" };
  const intake = course.intake;
  if (!intake) return { status: "unavailable", reason: "no_metadata" };
  const syncState: string = intake.syncState;
  if (syncState === "live_unreadable") return { status: "unavailable", reason: "unreadable" };
  if (syncState !== "in_sync" && syncState !== "diverged" && syncState !== "no_snapshot" && syncState !== "snapshot_unreadable") {
    return { status: "unavailable", reason: "unknown_state" };
  }
  const revision = intake.revision;
  if (typeof revision !== "string" || revision.length === 0) return { status: "unavailable", reason: "no_revision" };
  return { status: "ready", baseRevision: revision, mutation: syncState === "in_sync" ? "save" : "reconcile", syncState };
}

// ---------------------------------------------------------------------------
// Form -> strict CompletedIntakeState
// ---------------------------------------------------------------------------

/**
 * The complete, explicit input of the strict state schema (every key present, absent optional values as `null`, absent lists as
 * `[]`). Nothing is invented or dropped: each value comes from the form, which was loaded from the persisted course.
 */
export function completedIntakeInput(columns: ColumnFields, draft: CourseIntakeDraft) {
  const basics = draft.basics ?? {};
  const audience = draft.audienceAndGoals ?? {};
  const style = draft.styleAndConstraints ?? {};
  const research = draft.researchAndSources ?? {};
  return {
    basics: {
      title: columns.title,
      language: columns.language,
      estimatedLengthHours: columns.estimatedLengthHours,
      destinationPlatform: columns.destinationPlatform,
      destinationPlatformOther: basics.destinationPlatformOther ?? null,
      format: columns.format,
      description: columns.description,
    },
    audienceAndGoals: {
      targetAudience: columns.targetAudience,
      audienceExpertiseLevel: audience.audienceExpertiseLevel,
      learningOutcomes: audience.learningOutcomes ?? [],
      commercialGoal: audience.commercialGoal ?? null,
    },
    styleAndConstraints: {
      teachingStyle: style.teachingStyle ?? "",
      constraints: style.constraints ?? null,
      prohibitedContent: style.prohibitedContent ?? null,
      knownCompetitors: style.knownCompetitors ?? [],
      userInstructions: style.userInstructions ?? null,
    },
    researchAndSources: {
      includeMarketResearch: research.includeMarketResearch ?? null,
      sourceLinks: research.sourceLinks ?? [],
      sourceNotes: research.sourceNotes ?? null,
    },
  };
}

export type CompletedIntakeBuild = { ok: true; state: CompletedIntakeState } | { ok: false; errors: FieldErrors };

/**
 * Validates the WHOLE submission against the shared strict schema and returns its normalised output (trimmed text, blank optional
 * text as `null`, the inactive "other platform" text as `null`). Errors are keyed like the step schemas' (`title`, `sourceLinks.1`).
 */
export function buildCompletedIntakeState(columns: ColumnFields, draft: CourseIntakeDraft): CompletedIntakeBuild {
  const result = completedIntakeStateSchema.safeParse(completedIntakeInput(columns, draft));
  if (result.success) return { ok: true, state: result.data };
  const errors: FieldErrors = {};
  for (const issue of result.error.issues) {
    const key = issue.path.slice(1).join(".");
    if (key !== "" && !(key in errors)) errors[key] = friendlyIssue(key, issue);
  }
  return { ok: false, errors };
}

// ---------------------------------------------------------------------------
// Failure wording (by the backend's stable error code; raw backend messages are never shown)
// ---------------------------------------------------------------------------

export type CompletedIntakeFailureKind =
  | "conflict"
  | "reconcile_required"
  | "not_diverged"
  | "archived"
  | "not_completed"
  | "unreadable"
  | "uncertain"
  | "rejected"
  | "reload_failed";

export interface CompletedIntakeFailure {
  kind: CompletedIntakeFailureKind;
  message: string;
  /** Offer "Reload latest" (an explicit, confirmed action; never automatic). */
  canReload: boolean;
}

/**
 * UX-3C.5A.6. The legacy onboarding writers (PATCH /intake, POST /intake/complete) now refuse an archived course and an already completed one. This maps
 * only those two codes (anything else keeps the caller's own failure wording). It never switches to the completed-intake save, never retries and never
 * restores anything: the user is pointed at the Overview, where Restore and the course details live.
 */
export function describeLegacyIntakeFailure(error: unknown): { message: string; linkLabel: string } | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === "COURSE_ARCHIVED") {
    return {
      message: "This course is archived, so nothing was saved. Your answers are still here. Restore the course from its Overview, then come back to continue.",
      linkLabel: "Go to course Overview",
    };
  }
  if (error.code === "INTAKE_ALREADY_COMPLETED") {
    return {
      message:
        "This course's setup was already completed (possibly in another window), so nothing was saved. Your answers are still here. Open the course to review its details; changes to a completed course are made with Edit course details.",
      linkLabel: "Go to course Overview",
    };
  }
  return null;
}

export function describeCompletedIntakeFailure(error: unknown): CompletedIntakeFailure {
  const stillHere = "Your edits are still here.";
  if (error instanceof ApiError) {
    switch (error.code) {
      case "INTAKE_REVISION_CONFLICT":
        return {
          kind: "conflict",
          canReload: true,
          message: `This course was changed somewhere else after you opened it, so your changes were not saved and nothing was overwritten. ${stillHere} Reload the latest version to review what changed.`,
        };
      case "INTAKE_RECONCILIATION_REQUIRED":
        return {
          kind: "reconcile_required",
          canReload: true,
          message: `This course's saved details need to be confirmed before they can be changed, so nothing was saved. ${stillHere} Reload the latest version to continue.`,
        };
      case "INTAKE_NOT_DIVERGED":
        return {
          kind: "not_diverged",
          canReload: true,
          message: `These details were already up to date, so there was nothing to confirm and nothing was saved. ${stillHere} Reload the latest version to continue.`,
        };
      case "COURSE_ARCHIVED":
        return {
          kind: "archived",
          canReload: false,
          message: `This course is archived, so nothing was saved. ${stillHere} Restore the course from its Overview, then come back to edit it.`,
        };
      case "INTAKE_NOT_COMPLETED":
        return {
          kind: "not_completed",
          canReload: false,
          message: `This course's setup isn't finished yet, so nothing was saved. Continue the setup from the course page.`,
        };
      case "INTAKE_LIVE_DATA_MALFORMED":
        return {
          kind: "unreadable",
          canReload: false,
          message: `The saved details for this course can't be read safely, so nothing was changed. ${stillHere} Please try again later or contact support.`,
        };
      default:
        // A refused request (4xx) was not applied; a server error leaves the outcome unknown.
        if (error.status < 500) {
          return { kind: "rejected", canReload: false, message: `We couldn't save your changes. ${stillHere} Please check them and try again.` };
        }
    }
  }
  // A network failure or a server error: the request may or may not have been applied. Never claim either.
  return {
    kind: "uncertain",
    canReload: true,
    message: `We couldn't confirm whether your changes were saved. ${stillHere} Reload the latest version to check before you try again.`,
  };
}

// ---------------------------------------------------------------------------
// Success feedback (shown on the Overview after a CONFIRMED save; carried in router navigation state)
// ---------------------------------------------------------------------------

export const INTAKE_SAVE_OUTCOMES = ["saved", "reconciled", "unchanged"] as const;
export type IntakeSaveOutcome = (typeof INTAKE_SAVE_OUTCOMES)[number];

export const INTAKE_SAVE_MESSAGE: Record<IntakeSaveOutcome, string> = {
  saved: "Course details saved.",
  reconciled: "Course details confirmed and saved.",
  unchanged: "No changes to save.",
};

/** The outcome carried by a navigation state, or null for anything that is not exactly a known outcome. */
export function intakeSaveOutcomeFromState(state: unknown): IntakeSaveOutcome | null {
  const value = (state as { intakeSaveOutcome?: unknown } | null | undefined)?.intakeSaveOutcome;
  return INTAKE_SAVE_OUTCOMES.find((outcome) => outcome === value) ?? null;
}
