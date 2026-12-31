import type { SlidePlanVersion } from "@prisma/client";

/**
 * P3B-2B.10C-A2b. THE single Slide Plan v2 staleness policy, shared by the read service, the persistence helpers and
 * (later) the write services. Pure: reads nothing, writes nothing, imports no client.
 *
 * Two different questions, kept apart on purpose:
 *  - GATING ("may this plan be reviewed, approved or strictly rendered right now?"): the plan must be CURRENT, so ANY
 *    reason below blocks it, including a lesson that currently has no approved script.
 *  - PERSISTING ("must the plan be flagged terminally stale?"): the stored `isStale` flag is one-way (database
 *    trigger), so it is only ever set for reasons that cannot reverse. A script that is merely not approved at the
 *    moment (or a lesson with no approved script) can become current again, so it blocks but is never persisted.
 */

export type SlidePlanStaleReason =
  | "FLAGGED" // the persisted isStale flag is set (terminal)
  | "SCRIPT_SUPERSEDED" // the lesson's approved script is a different ScriptVersion (mirrors v1 deck staling)
  | "SCRIPT_STALE" // the plan's own script version is marked STALE
  | "SCRIPT_NOT_APPROVED" // the plan's script version is the pointer target but is no longer APPROVED/WAIVED
  | "NO_APPROVED_SCRIPT"; // the lesson currently has no approved script at all

/** Reasons that cannot reverse and may therefore be persisted as the terminal `isStale` flag. */
export const PERMANENT_STALE_REASONS: readonly SlidePlanStaleReason[] = [
  "SCRIPT_SUPERSEDED",
  "SCRIPT_STALE",
];

export interface SlidePlanStaleness {
  /** Gating answer: true means the plan must not be reviewed, approved or strictly rendered. */
  isStale: boolean;
  /** The stored flag only. `isStale` can be true while this is false: that plan has not been flagged yet. */
  persistedStale: boolean;
  staleAt: string | null;
  reasons: SlidePlanStaleReason[];
}

export type PlanProvenance = Pick<SlidePlanVersion, "scriptVersionId" | "isStale" | "staleAt">;

export interface ApprovedScriptState {
  approvedScriptVersionId: string | null;
  /** Status of every script version referenced by the plans being judged, by id. */
  scriptStatusById: ReadonlyMap<string, string>;
}

/** Computes staleness from provenance. Pure; reads nothing and writes nothing. */
export function computeSlidePlanStaleness(
  plan: PlanProvenance,
  script: ApprovedScriptState,
): SlidePlanStaleness {
  const reasons: SlidePlanStaleReason[] = [];
  if (plan.isStale) reasons.push("FLAGGED");
  if (!script.approvedScriptVersionId) reasons.push("NO_APPROVED_SCRIPT");
  else if (plan.scriptVersionId !== script.approvedScriptVersionId)
    reasons.push("SCRIPT_SUPERSEDED");
  const status = script.scriptStatusById.get(plan.scriptVersionId);
  if (status === "STALE") reasons.push("SCRIPT_STALE");
  else if (
    script.approvedScriptVersionId === plan.scriptVersionId &&
    status !== "APPROVED" &&
    status !== "WAIVED"
  )
    reasons.push("SCRIPT_NOT_APPROVED");
  return {
    isStale: reasons.length > 0,
    persistedStale: plan.isStale,
    staleAt: plan.staleAt ? plan.staleAt.toISOString() : null,
    reasons,
  };
}

/** True when the plan is not yet flagged but has an irreversible reason, so a writer should flag it terminally. */
export function shouldPersistStale(staleness: SlidePlanStaleness): boolean {
  return (
    !staleness.persistedStale && staleness.reasons.some((r) => PERMANENT_STALE_REASONS.includes(r))
  );
}
