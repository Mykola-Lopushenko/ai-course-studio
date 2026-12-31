import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.5.6 (F49 / D70). Dependency protection for ScriptVersion deletion. Pure helpers plus ONE read-only adapter; the deletion itself lives in scripts.service.ts and runs
 * in a Course-first transaction (the Course row lock is already held when this runs).
 *
 * COMPLETE REFERENCE INVENTORY (schema.prisma + the migration foreign keys + non-FK evidence; the architecture review named "five" dependents but listed four models - the actual
 * inventory is SIX foreign keys, of which TWO are Lesson pointers, plus the non-FK job evidence):
 *
 *   FK  SlideDeckVersion.scriptVersionId         ON DELETE RESTRICT   -> protected by count (and, as the last line of defence, by the FK itself)
 *   FK  AudioVersion.scriptVersionId             ON DELETE RESTRICT   -> protected by count
 *   FK  SlidePlanVersion.scriptVersionId         ON DELETE RESTRICT   -> protected by count (the former check did NOT count it: a legitimate refusal surfaced as a 500)
 *   FK  SlidePlanReviewDecision.scriptVersionId  ON DELETE RESTRICT   -> protected by count (same gap)
 *   FK  Lesson.approvedScriptVersionId           ON DELETE SET NULL   -> protected by the locked re-read (a bare FK would SILENTLY null the pointer)
 *   FK  Lesson.currentScriptVersionId            ON DELETE SET NULL   -> protected by the locked re-read (same)
 *   non-FK  GenerationJob.inputSnapshot.stageInput.{scriptVersionId | baseScriptVersionId} of NON-TERMINAL jobs (QUEUED, RUNNING, PAUSED_FOR_CREDITS, CANCEL_REQUESTED, OPERATOR_HOLD)
 *   non-FK  GenerationQuote.costDriversJson - deliberately NOT protected: an unconsumed quote must not pin a version forever; acceptance revalidates its frozen basis (B5.3).
 *   (VideoVersion pins a deck and an audio, never a script directly, so it is protected transitively through them.)
 */
export const SCRIPT_VERSION_FK_CONSTRAINTS = [
  "SlideDeckVersion_scriptVersionId_fkey",
  "AudioVersion_scriptVersionId_fkey",
  "SlidePlanVersion_scriptVersionId_fkey",
  "SlidePlanReviewDecision_scriptVersionId_fkey",
] as const;

/** Non-terminal GenerationJobStatus values (SUCCEEDED / FAILED / FAILED_VALIDATION / CANCELLED are terminal). */
export const ACTIVE_JOB_STATUSES = ["QUEUED", "RUNNING", "PAUSED_FOR_CREDITS", "CANCEL_REQUESTED", "OPERATOR_HOLD"] as const;

/** Stages whose accepted snapshot freezes a ScriptVersion id, and the key that holds it. Other stages cannot reference a script version directly. */
const SCRIPT_REFERENCE_KEY: Readonly<Record<string, string>> = {
  slides: "scriptVersionId",
  voice: "scriptVersionId",
  slide_plan: "scriptVersionId",
  script_edit: "baseScriptVersionId",
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type JobReference = "REFERENCES" | "UNRELATED" | "MALFORMED";

/**
 * PURE. Does an active job's frozen evidence reference the target script version?
 *   REFERENCES  the frozen id equals the target
 *   UNRELATED   the stage cannot reference a script, or the frozen id is a different, well-formed id
 *   MALFORMED   the stage must freeze an id but the evidence is missing / not an object / not a non-empty string
 * MALFORMED is treated as "may reference" by the caller (fail closed): nothing is assumed unreferenced on corrupt evidence.
 */
export function classifyJobReference(job: { stage: string; inputSnapshot: unknown }, scriptVersionId: string): JobReference {
  const key = SCRIPT_REFERENCE_KEY[job.stage];
  if (!key) return "UNRELATED";
  if (!isRecord(job.inputSnapshot)) return "MALFORMED";
  const stageInput = job.inputSnapshot.stageInput;
  if (!isRecord(stageInput)) return "MALFORMED";
  const value = stageInput[key];
  if (typeof value !== "string" || value.length === 0) return "MALFORMED";
  return value === scriptVersionId ? "REFERENCES" : "UNRELATED";
}

/**
 * PURE. True ONLY for a Prisma P2003 whose violated constraint is one of the four dependent-model foreign keys of ScriptVersion. Every other P2003 (another table, no constraint
 * information), P2002, lock timeout or database error is NOT a dependency conflict and must propagate unchanged.
 */
export function isDependentScriptFkViolation(err: unknown): boolean {
  if (!isRecord(err) || err.code !== "P2003") return false;
  const meta = isRecord(err.meta) ? err.meta : {};
  const names = [meta.field_name, meta.constraint].filter((v): v is string => typeof v === "string");
  return names.some((n) => SCRIPT_VERSION_FK_CONSTRAINTS.some((c) => n.includes(c)));
}

export type DeletionBlocker = "DOWNSTREAM_DECK_OR_AUDIO" | "DOWNSTREAM_SLIDE_PLAN" | "ACTIVE_JOB";

/**
 * Read-only. Runs under the Course lock, AFTER the pointer and status checks. Returns the first blocker or null. A constant number of reads (4 counts and one scoped job read);
 * a held job (OPERATOR_HOLD) is non-terminal and therefore protects its frozen script exactly like a running one.
 */
export async function findScriptDeletionBlocker(tx: Tx, courseId: string, scriptVersionId: string): Promise<DeletionBlocker | null> {
  const deck = await tx.slideDeckVersion.count({ where: { scriptVersionId } });
  const audio = await tx.audioVersion.count({ where: { scriptVersionId } });
  if (deck > 0 || audio > 0) return "DOWNSTREAM_DECK_OR_AUDIO";
  const plans = await tx.slidePlanVersion.count({ where: { scriptVersionId } });
  const decisions = await tx.slidePlanReviewDecision.count({ where: { scriptVersionId } });
  if (plans > 0 || decisions > 0) return "DOWNSTREAM_SLIDE_PLAN";
  const jobs = await tx.generationJob.findMany({ where: { courseId, status: { in: [...ACTIVE_JOB_STATUSES] } }, select: { id: true, stage: true, inputSnapshot: true } });
  for (const job of jobs) if (classifyJobReference(job, scriptVersionId) !== "UNRELATED") return "ACTIVE_JOB";
  return null;
}
