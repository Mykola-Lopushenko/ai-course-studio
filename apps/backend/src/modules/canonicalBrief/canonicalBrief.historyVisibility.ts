/**
 * UX-3C.5CD R5.FIX5.B / R5.FIX5.D. Pure rules for removing a historical canonical Brief version from the VISIBLE history. No Prisma, no I/O: the service reads the rows under the Course
 * lock (mutation) or inside the RepeatableRead history snapshot (the `canRemoveFromHistory` hint) and asks these functions. Removal is a visibility flag (`historyHiddenAt`); the row and
 * every reference to it are retained.
 *
 * THE INVARIANT THIS PROTECTS. A removed row must never be a row that another (unchanged) path can still SERVE as the course's current brief. `getCurrentCanonicalBrief`, the AI Edit base
 * check and the generation / predecessor selections are deliberately NOT filtered by visibility, so eligibility has to guarantee that a removed row can never be chosen by them:
 *   - they choose the newest NON-DISCARDED row (`discardedAt IS NULL`, ordered by version). A DISCARDED draft is never chosen, so it is always safe to hide.
 *   - a non-discarded STALE row that sits ABOVE the current confirmed version CAN become the newest non-discarded row (for example after the newer draft above it is discarded), so it is
 *     never eligible.
 *   - a non-discarded STALE row strictly BELOW the current confirmed version can never be chosen: the confirmed row itself is non-discarded and higher. The confirmed boundary only moves
 *     UP (the sole APPROVED/WAIVED -> STALE write is the supersession cascade of a NEW confirmation, `canonicalBrief.service.ts` `applyCanonicalBriefSupersessionCascade`), so the
 *     invariant, once true, stays true. (Audited: no other write demotes or deletes a confirmed row, and nothing promotes a STALE row to WAIVED.)
 *
 * ELIGIBILITY (explicit, fail closed). A row may be removed only when ALL hold:
 *   1. it is not the CURRENT CONFIRMED version (highest APPROVED / WAIVED) and not the ACTIVE DRAFT (highest IN_REVIEW above it);
 *   2. its status is STALE (APPROVED / WAIVED / IN_REVIEW / RUNNING / NOT_STARTED and anything unexpected are never eligible), and
 *   3. it is a DISCARDED draft (`discardedAt` set), or it is non-discarded, a confirmed version exists, and its persisted version is strictly below the confirmed version's.
 * An already-hidden row is an idempotent replay, decided by the caller before this function is asked.
 */

export type HideRefusal = "CURRENT_CONFIRMED" | "ACTIVE_DRAFT" | "NOT_HISTORICAL_STATUS" | "NO_CONFIRMED_BOUNDARY" | "ABOVE_CONFIRMED_BOUNDARY";

export interface HideCandidate {
  id: string;
  version: number;
  status: string;
  discardedAt: Date | null;
  historyHiddenAt: Date | null;
}

export interface HideContext {
  /** Highest APPROVED / WAIVED row of the course. */
  confirmedId: string | null;
  /** The persisted version of that row: the protective boundary. */
  confirmedVersion: number | null;
  /** Highest IN_REVIEW row above the confirmed one. */
  activeDraftId: string | null;
}

export type HideDecision = { eligible: true; kind: "discarded_draft" | "superseded" } | { eligible: false; reason: HideRefusal };

export function evaluateHideEligibility(row: HideCandidate, ctx: HideContext): HideDecision {
  if (row.id === ctx.confirmedId) return { eligible: false, reason: "CURRENT_CONFIRMED" };
  if (row.id === ctx.activeDraftId) return { eligible: false, reason: "ACTIVE_DRAFT" };
  if (row.status !== "STALE") return { eligible: false, reason: "NOT_HISTORICAL_STATUS" };
  if (row.discardedAt !== null) return { eligible: true, kind: "discarded_draft" };
  if (ctx.confirmedVersion === null) return { eligible: false, reason: "NO_CONFIRMED_BOUNDARY" };
  if (row.version >= ctx.confirmedVersion) return { eligible: false, reason: "ABOVE_CONFIRMED_BOUNDARY" };
  return { eligible: true, kind: "superseded" };
}

export const HIDE_REFUSAL_MESSAGE: Readonly<Record<HideRefusal, { code: string; message: string }>> = {
  CURRENT_CONFIRMED: { code: "CANONICAL_HIDE_CURRENT_CONFIRMED", message: "The current confirmed version cannot be removed from history." },
  ACTIVE_DRAFT: { code: "CANONICAL_HIDE_ACTIVE_DRAFT", message: "An active draft cannot be removed from history. Discard the draft instead." },
  NOT_HISTORICAL_STATUS: { code: "CANONICAL_HIDE_NOT_HISTORICAL", message: "Only a superseded or discarded version can be removed from history." },
  NO_CONFIRMED_BOUNDARY: { code: "CANONICAL_HIDE_NOT_HISTORICAL", message: "This version could not be verified as history, so it was not removed." },
  ABOVE_CONFIRMED_BOUNDARY: { code: "CANONICAL_HIDE_NOT_HISTORICAL", message: "Only a superseded or discarded version can be removed from history." },
};

// The closed set of codes a client may treat as a DEFINITIVE refusal lives in the shared package (`CANONICAL_HIDE_REFUSAL_CODES`) so the server and the client cannot drift apart; every code in
// HIDE_REFUSAL_MESSAGE is asserted to be a member in the unit tests.
