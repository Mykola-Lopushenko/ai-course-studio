import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";

/**
 * UX-3C.5CD.R5.FIX6 (B). The ONE place a Brief version's USER-FACING number is read from the history. The server computes `displayNumber` over the COMPLETE visible history (the
 * confirmed version and the active draft are always listed, even outside the natural first page, as supplemental rows), so it is the only number any screen may show for a Brief
 * version. Never derived from an array index, a loaded row count, or the persisted `version` (which keeps counting removed versions and is internal).
 *
 * A version the history does not list (the history is unavailable, stale, or the version was removed from it) has NO number: callers show the neutral, number-free presentation.
 */
type HistoryLike = Pick<CanonicalBriefVersionsResponse, "versions"> | null | undefined;

export function displayNumberOf(history: HistoryLike, versionId: string | null | undefined): number | null {
  if (!history || !versionId) return null;
  const n = history.versions.find((v) => v.id === versionId)?.displayNumber;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : null;
}

/** The Course Journey's note for a confirmed Brief. Without an authoritative number it reads "Confirmed" - never a persisted number. */
export function confirmedBriefNote(displayNumber: number | null, draftPending: boolean): string {
  const base = displayNumber !== null ? `Confirmed (v${displayNumber})` : "Confirmed";
  return draftPending ? `${base} - draft pending` : base;
}
