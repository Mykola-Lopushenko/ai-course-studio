import type { IntakeMode } from "./intakeModel";

/**
 * UX-3C.5B. The TRUTHFUL save status shown in the action bar. It is derived from state the wizard already owns; it persists nothing and
 * triggers nothing.
 *
 * - "saved" exists ONLY after a request the backend confirmed during this visit (`confirmedSave`), and only while nothing was typed since.
 *   In completed-intake editing nothing is persisted until the one final "Save changes", and that success leaves the page, so "saved" is never
 *   shown there: moving between steps is local and must never read as saved.
 * - A failed attempt is never presented as saved or as unchanged: "Unsaved changes" stays (the draft is still only here) and a separate
 *   line says the last attempt did not go through, or - when the outcome is not known - that it could not be confirmed.
 */
export type SaveStatusKind = "idle" | "unsaved" | "saving" | "saved";

export interface SaveStatus {
  kind: SaveStatusKind;
  /** The main status text, or "" when there is nothing to say. */
  text: string;
  /** Present when the last save attempt failed (or could not be confirmed) and has not been retried yet. */
  failure: string | null;
}

/** What the LAST save attempt left behind: nothing, a definite failure, or an outcome that could not be confirmed. */
export type LastAttempt = "none" | "failed" | "unconfirmed";

export function deriveSaveStatus(input: { mode: IntakeMode; busy: boolean; dirty: boolean; confirmedSave: boolean; lastAttempt: LastAttempt }): SaveStatus {
  const { mode, busy, dirty, confirmedSave, lastAttempt } = input;
  if (busy) {
    return { kind: "saving", text: mode === "edit" ? "Saving your changes" : "Saving your progress", failure: null };
  }
  const failure =
    lastAttempt === "failed"
      ? "The last save didn't go through. Your answers are still here."
      : lastAttempt === "unconfirmed"
        ? "We couldn't confirm the last save. Your answers are still here."
        : null;
  if (dirty) return { kind: "unsaved", text: "Unsaved changes", failure };
  if (mode !== "edit" && confirmedSave && lastAttempt === "none") return { kind: "saved", text: "All changes saved", failure: null };
  return { kind: "idle", text: "", failure };
}
