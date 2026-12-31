import type { Course, Prisma } from "@prisma/client";
import { verifyOriginalAcceptanceEvidence } from "./originalEvidence";
import { SUPERSESSION_REASONS, classifyDependentBasis, type BasisVerdict } from "./completionClassification";
import { findScriptEditApplicationViolation } from "./dependencyValidators";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.5.6-Fix2 (D74). PRE-PROVIDER / RECOVERY classification of an accepted script_edit job.
 *
 * script_edit is DELIBERATELY NOT a domain-publication completion stage (its success writes only a proposal into resultPayloadJson; it creates no ScriptVersion and has no born-STALE form), so it is
 * NOT added to DEPENDENT_COMPLETION_STAGES and classifyDependentBasis (which is the completion contract of the four publishing stages) is unchanged. This module is the ONE additional classifier and it
 * reuses, never duplicates: verifyOriginalAcceptanceEvidence (quote / snapshot copy / single RESERVE ledger entry), findScriptEditApplicationViolation (the base-script and strategy / outline basis
 * validator quote creation and acceptance already apply) and the BasisVerdict vocabulary, so the same outcome contract applies:
 *
 *   CURRENT                  valid original evidence, the base is still the lesson's current script on a valid basis
 *   SUPERSEDED               valid original evidence, the base is CONFIRMED superseded by persisted live evidence      -> refuse + one release (the caller's fenced failure path)
 *   UNVERIFIABLE             valid original evidence, but a required live row is absent                                -> refuse + one release (the evidence is confirmed first)
 *   CORRUPT                  the accepted snapshot is malformed, or an existing row contradicts it                     -> OPERATOR_HOLD, reservation preserved
 *   UNCONFIRMED              the original quote / snapshot / reservation evidence does not agree                       -> OPERATOR_HOLD, reservation preserved
 *
 * The shape check runs BEFORE the evidence check (a malformed snapshot is corrupt whatever the ledger says), exactly as classifyDependentBasis orders them. Transient database errors are NOT
 * caught here: they propagate so they can never be mistaken for any outcome.
 */
export function scriptEditSnapshotIsWellFormed(s: Record<string, unknown>): boolean {
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  return nonEmpty(s.lessonId) && nonEmpty(s.baseScriptVersionId) && typeof s.selection === "object" && s.selection !== null && !Array.isArray(s.selection);
}

/** Reasons (beyond the shared SUPERSESSION set) that CONFIRM the base was superseded: the pointer moved on, or the base was staled. */
const SCRIPT_EDIT_SUPERSESSION_REASONS: ReadonlySet<string> = new Set([...SUPERSESSION_REASONS, "BASE_NOT_CURRENT_POINTER", "BASE_STALE"]);

export async function classifyScriptEditBasis(
  tx: Tx,
  job: { id: string; courseId: string; stage: string; quoteId: string; inputSnapshot: Prisma.JsonValue | null; createdAt: Date },
  course: Pick<Course, "id" | "workspaceId" | "approvedOutlineVersionId" | "approvedStrategyVersionId">,
): Promise<BasisVerdict> {
  const stageInput = ((job.inputSnapshot as { stageInput?: unknown } | null)?.stageInput ?? null) as Record<string, unknown> | null;
  if (!stageInput || typeof stageInput !== "object" || Array.isArray(stageInput) || !scriptEditSnapshotIsWellFormed(stageInput)) {
    return { kind: "CORRUPT", reason: "SNAPSHOT_SHAPE", persistable: false };
  }
  const evidence = await verifyOriginalAcceptanceEvidence(tx, job, course);
  if (!evidence.confirmed) return { kind: "UNCONFIRMED", reason: `EVIDENCE_${evidence.reason}`, persistable: false };

  const lessonId = stageInput.lessonId as string;
  const baseScriptVersionId = stageInput.baseScriptVersionId as string;
  const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson) return { kind: "UNVERIFIABLE", reason: "LESSON_MISSING", persistable: false };
  if (lesson.courseId !== job.courseId) return { kind: "CORRUPT", reason: "LESSON_FOREIGN_COURSE", persistable: false };
  const base = await tx.scriptVersion.findUnique({ where: { id: baseScriptVersionId } });
  if (!base) return { kind: "UNVERIFIABLE", reason: "BASE_MISSING", persistable: false };
  if (base.courseId !== job.courseId || base.lessonId !== lessonId) return { kind: "CORRUPT", reason: "BASE_CONTRADICTS_SNAPSHOT", persistable: false };

  const violation = await findScriptEditApplicationViolation(tx, course, { lessonId, baseScriptVersionId });
  if (violation === null) return { kind: "CURRENT", reason: null, persistable: true };
  return SCRIPT_EDIT_SUPERSESSION_REASONS.has(violation)
    ? { kind: "SUPERSEDED", reason: violation, persistable: true }
    : { kind: "UNVERIFIABLE", reason: violation, persistable: true };
}

/** The single dispatcher used by the preflight and by evidence-aware stale recovery. Publishing stages keep their completion classifier untouched. */
export function classifyAcceptedBasis(tx: Tx, job: Parameters<typeof classifyScriptEditBasis>[1], course: Parameters<typeof classifyScriptEditBasis>[2]): Promise<BasisVerdict> {
  return job.stage === "script_edit" ? classifyScriptEditBasis(tx, job, course) : classifyDependentBasis(tx, job, course);
}
