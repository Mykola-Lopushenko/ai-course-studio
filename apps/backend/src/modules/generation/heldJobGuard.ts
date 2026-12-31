import type { Prisma } from "@prisma/client";
import { CodedHttpError } from "../../middleware/errorHandler";
import { LEARNING_OUTCOMES_EDIT_STAGE, SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE } from "@ai-course-builder/shared";

type Tx = Prisma.TransactionClient;

/** Stable machine-readable conflict code (HTTP 409) for a new paid job or quote refused because a corresponding job is held for review. */
export const HELD_JOB_CONFLICT_CODE = "GENERATION_HELD_FOR_REVIEW";

const HELD_SCOPED_STAGES: ReadonlySet<string> = new Set(["script", "slides", "voice", "video", "script_edit"]);

const stageInputOf = (snapshot: Prisma.JsonValue | null): Record<string, unknown> | null => {
  const s = (snapshot as { stageInput?: unknown } | null)?.stageInput;
  return s && typeof s === "object" && !Array.isArray(s) ? (s as Record<string, unknown>) : null;
};
const asId = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/**
 * The lesson a HELD job belongs to, from the most trustworthy persisted evidence. The held job's own stageInput may be the very thing that is corrupt, so it is never the only witness:
 *   slides / voice / script_edit : ScriptVersion(frozen scriptVersionId | baseScriptVersionId).lessonId   (a persisted foreign key of an immutable row)
 *   video          : SlideDeckVersion(frozen deckVersionId).lessonId
 *   script         : the frozen lesson row itself, accepted only if it exists and belongs to the job's course
 * The snapshot's own lessonId is accepted only when it AGREES with that persisted evidence (or, for script, is verified by the lesson row). Any disagreement, or no evidence, returns null.
 * null means "lesson identity cannot be established safely"; the caller then applies the conservative fallback (block the same stage for the whole course).
 */
export async function resolveHeldLessonId(tx: Tx, job: { courseId: string; stage: string; inputSnapshot: Prisma.JsonValue | null }): Promise<string | null> {
  const input = stageInputOf(job.inputSnapshot);
  const snapshotLesson = asId(input?.lessonId);
  let persisted: string | null = null;
  if (job.stage === "slides" || job.stage === "voice" || job.stage === "script_edit") {
    // script_edit (D74) freezes its BASE script; the persisted base row's lessonId is the trustworthy witness, exactly as the frozen script is for slides / voice.
    const scriptId = asId(job.stage === "script_edit" ? input?.baseScriptVersionId : input?.scriptVersionId);
    const script = scriptId ? await tx.scriptVersion.findUnique({ where: { id: scriptId } }) : null;
    persisted = script && script.courseId === job.courseId ? script.lessonId : null;
  } else if (job.stage === "video") {
    const deckId = asId(input?.deckVersionId);
    const deck = deckId ? await tx.slideDeckVersion.findUnique({ where: { id: deckId } }) : null;
    persisted = deck && deck.courseId === job.courseId ? deck.lessonId : null;
  } else if (job.stage === "script") {
    const lesson = snapshotLesson ? await tx.lesson.findUnique({ where: { id: snapshotLesson } }) : null;
    return lesson && lesson.courseId === job.courseId ? lesson.id : null;
  }
  if (persisted === null) return null;
  if (job.stage === "script_edit" && snapshotLesson === null) return null; // D74: a script_edit snapshot WITHOUT its frozen lessonId is malformed evidence: conservative course-wide protection, never a trusted scope
  if (snapshotLesson !== null && snapshotLesson !== persisted) return null; // the snapshot contradicts the persisted evidence: not trustworthy
  return persisted;
}

/**
 * UX-3C.5A.4B.5.4-Fix2B / D43. Refuses a NEW paid script / slides / voice / video quote or job for a lesson that already has a held job of the SAME stage. Called under the Course lock from
 * assertGenericCreationValid (quote creation AND job acceptance), after the replay re-check (so a same-key, same-quote replay still returns the original held job) and before any reservation,
 * quote consumption or job creation. Unrelated lessons and independent stages are unaffected; no blanket per-course restriction exists. Read-only; takes no further lock.
 * Conservative fallback: when a held job's lesson cannot be established safely (or the new request carries no lesson), every request of that stage in the course is refused while the hold exists.
 */
export async function assertNoHeldConflict(tx: Tx, courseId: string, stage: string, stageInput: Record<string, unknown> | null | undefined): Promise<void> {
  if (!HELD_SCOPED_STAGES.has(stage)) return;
  const held = await tx.generationJob.findMany({ where: { courseId, stage, status: "OPERATOR_HOLD" } });
  if (held.length === 0) return;
  const requested = asId(stageInput?.lessonId);
  for (const h of held) {
    const heldLesson = await resolveHeldLessonId(tx, h);
    if (heldLesson === null || requested === null || heldLesson === requested) {
      throw new CodedHttpError(
        409,
        HELD_JOB_CONFLICT_CODE,
        "A previous generation for this lesson is held for review. Its credits remain reserved until it is resolved, so a new generation of the same kind cannot be started yet.",
      );
    }
  }
}

/** Statuses of an UNRESOLVED, non-held Learning Outcomes job (see assertNoLearningOutcomesHoldOrActive). OPERATOR_HOLD is checked separately because it has its own error code. */
export const LEARNING_OUTCOMES_ACTIVE_STATUSES = ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"] as const;

/**
 * UX-3C.5CD.FIX2 (item 3). learning_outcomes_edit is proposal-only, but a job still RESERVES credits and (on a real provider) may be billed by the provider, so "proposal-only" does not
 * remove the financial risk. Under the Course lock, for a NEW quote or acceptance of this stage:
 *   - a job in OPERATOR_HOLD for the course blocks it (course-wide: the held job's reservation is unresolved and its provider spend unknown; a second paid attempt on top of an
 *     unreconciled one is exactly what the hold contract exists to prevent). Same code and wording family as every other held-stage conflict.
 *   - an ACTIVE job for the course blocks it (no concurrent paid executions against the same draft; the first must settle before another is accepted). "Active" is every
 *     unresolved, non-held status: QUEUED, RUNNING and the forward-compatible CANCEL_REQUESTED and PAUSED_FOR_CREDITS (the same four statuses the Brief Analysis and Slide Plan
 *     active-job indexes use). No production code writes the last two today; they are included so that a future cancellation-request or credit-pause feature can never open a window
 *     for a second paid acceptance while the first job's reservation and provider spend are still unresolved (UX-3C.5CD.R3.FIX1).
 * Replay (same key, same quote) is decided before this runs, so an idempotent replay still returns the original job. Read-only; takes no further lock. The hold itself is untouched:
 * its reservation stays reserved and only the operator resolution service releases or settles it.
 */
export async function assertNoLearningOutcomesHoldOrActive(tx: Tx, courseId: string, stage: string): Promise<void> {
  if (stage !== LEARNING_OUTCOMES_EDIT_STAGE) return;
  const held = await tx.generationJob.findFirst({ where: { courseId, stage, status: "OPERATOR_HOLD" } });
  if (held) {
    throw new CodedHttpError(409, HELD_JOB_CONFLICT_CODE, "A previous AI suggestion for this course is held for review. Its credits remain reserved until it is resolved, so a new suggestion cannot be started yet.");
  }
  const active = await tx.generationJob.findFirst({ where: { courseId, stage, status: { in: [...LEARNING_OUTCOMES_ACTIVE_STATUSES] } } });
  if (active) {
    throw new CodedHttpError(409, SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE, "An AI suggestion is already in progress for this course. Wait for it to finish before requesting another.");
  }
}
