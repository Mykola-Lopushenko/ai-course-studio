import type { Course, Prisma } from "@prisma/client";
import { CodedHttpError } from "../../middleware/errorHandler";
import { readCurrentCanonicalBrief } from "../courses/courses.canonicalLock";
import { assertStrategyBasisForOutline } from "../strategy/strategy.service";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.5.3. Shared, transaction-aware DEPENDENCY VALIDATORS for NEW paid work and for the approvals that make a version "current".
 *
 * WHAT THESE ARE. Read-only checks of a frozen dependency chain (what a quote recorded, or what an approval is about to make current) against the authoritative state. They take NO lock
 * themselves. They are only meaningful when the caller already holds the Course row lock (FOR NO KEY UPDATE, courses.intakeLock.ts) AND every writer of the rows they read takes that same
 * lock first: the four approvals (approvalFence.runCourseFirstApprovalTransaction), script edit / restore (scripts.service.ts), and the already Course-locked outline / strategy /
 * canonical / research writers. The worker publication paths (handleScriptSuccess / handleSlideDeckSuccess / handleVoiceSuccess / handleVideoSuccess) are NOT Course-first yet - that is B5.4;
 * until then a creation-time check is a necessary, not sufficient, condition (F14 remains true for already-accepted jobs).
 *
 * WHAT THESE ARE NOT (historical-lineage policy, preserved). Nothing here invalidates, hides or re-labels an existing version. A version's readability, export and its OWN staleness are decided
 * by the materialized status written by the existing cascades; these validators only decide whether NEW paid work (or a new approval) may be built on a base. In particular a script's
 * outlineVersionId is NOT required to equal the latest approved outline (an unchanged-lineage script legitimately keeps pointing at an older outline version); only its materialized status
 * (STALE or not) and its own lesson / course / pointer identity are checked. Already accepted jobs keep their immutable snapshot and are not re-validated here.
 *
 * Each `find*` function is PURE with respect to side effects and returns `null` when the chain is valid or a short, fixed reason (never user data) when it is not. The `assert*` wrappers
 * convert that into the existing coded 409.
 */

const ELIGIBLE: ReadonlySet<string> = new Set(["APPROVED", "WAIVED"]);

export const basisSupersededError = () =>
  new CodedHttpError(409, "QUOTE_BASIS_SUPERSEDED", "The course changed since this quote was created. Request a new quote and try again.");

const stageInputOf = (quote: { costDriversJson: Prisma.JsonValue | null }): Record<string, unknown> | null => {
  const s = (quote.costDriversJson as { stageInput?: unknown } | null)?.stageInput;
  return s && typeof s === "object" && !Array.isArray(s) ? (s as Record<string, unknown>) : null;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// V-ScriptParent: the frozen parent script of NEW slides / voice work, and of a deck / audio approval
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The script must (a) belong to the requested lesson and course, (b) still be the lesson's APPROVED script pointer, (c) have an eligible APPROVED / WAIVED status (so never STALE,
 * IN_REVIEW or NOT_STARTED). The lesson itself must belong to the course.
 */
export async function findScriptParentViolation(tx: Tx, courseId: string, ref: { lessonId: string | null; scriptVersionId: string | null }): Promise<string | null> {
  if (!ref.lessonId || !ref.scriptVersionId) return "PARENT_REFERENCE_MISSING";
  const lesson = await tx.lesson.findUnique({ where: { id: ref.lessonId } });
  if (!lesson || lesson.courseId !== courseId) return "LESSON_NOT_IN_COURSE";
  if (lesson.approvedScriptVersionId !== ref.scriptVersionId) return "SCRIPT_NOT_APPROVED_POINTER";
  const script = await tx.scriptVersion.findUnique({ where: { id: ref.scriptVersionId } });
  if (!script || script.lessonId !== ref.lessonId || script.courseId !== courseId) return "SCRIPT_NOT_IN_LESSON";
  if (!ELIGIBLE.has(script.status)) return "SCRIPT_NOT_ELIGIBLE";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// V-Video: the frozen deck + audio pair of NEW video work
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Both frozen versions must belong to the lesson / course, still be the lesson's approved deck / audio pointers, be APPROVED or WAIVED, and be built from the SAME script - which must itself
 * still be the lesson's approved, non-STALE script (no mixed or stale chain).
 */
export async function findVideoDependencyViolation(
  tx: Tx,
  courseId: string,
  ref: { lessonId: string | null; deckVersionId: string | null; audioVersionId: string | null },
): Promise<string | null> {
  if (!ref.lessonId || !ref.deckVersionId || !ref.audioVersionId) return "VIDEO_REFERENCE_MISSING";
  const lesson = await tx.lesson.findUnique({ where: { id: ref.lessonId } });
  if (!lesson || lesson.courseId !== courseId) return "LESSON_NOT_IN_COURSE";
  if (lesson.approvedSlideDeckVersionId !== ref.deckVersionId) return "DECK_NOT_APPROVED_POINTER";
  if (lesson.approvedAudioVersionId !== ref.audioVersionId) return "AUDIO_NOT_APPROVED_POINTER";
  const deck = await tx.slideDeckVersion.findUnique({ where: { id: ref.deckVersionId } });
  if (!deck || deck.lessonId !== ref.lessonId || deck.courseId !== courseId) return "DECK_NOT_IN_LESSON";
  const audio = await tx.audioVersion.findUnique({ where: { id: ref.audioVersionId } });
  if (!audio || audio.lessonId !== ref.lessonId || audio.courseId !== courseId) return "AUDIO_NOT_IN_LESSON";
  if (!ELIGIBLE.has(deck.status)) return "DECK_NOT_ELIGIBLE";
  if (!ELIGIBLE.has(audio.status)) return "AUDIO_NOT_ELIGIBLE";
  if (deck.scriptVersionId !== audio.scriptVersionId) return "DECK_AUDIO_SCRIPT_MISMATCH";
  return findScriptParentViolation(tx, courseId, { lessonId: ref.lessonId, scriptVersionId: deck.scriptVersionId });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// V-ScriptEdit: the base script of an AI script edit (quote, acceptance AND proposal application)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The base script must belong to the lesson and course, still be the lesson's CURRENT script pointer (the pointer the Script workspace edits - NOT the approved pointer), and not be STALE. Its
 * outline version must exist in the same course; it is deliberately NOT required to be the latest approved outline (historical-lineage policy above).
 */
export async function findScriptEditBaseViolation(tx: Tx, courseId: string, ref: { lessonId: string | null; baseScriptVersionId: string | null }): Promise<string | null> {
  if (!ref.lessonId || !ref.baseScriptVersionId) return "BASE_REFERENCE_MISSING";
  const lesson = await tx.lesson.findUnique({ where: { id: ref.lessonId } });
  if (!lesson || lesson.courseId !== courseId) return "LESSON_NOT_IN_COURSE";
  if (lesson.currentScriptVersionId !== ref.baseScriptVersionId) return "BASE_NOT_CURRENT_POINTER";
  const base = await tx.scriptVersion.findUnique({ where: { id: ref.baseScriptVersionId } });
  if (!base || base.lessonId !== ref.lessonId || base.courseId !== courseId) return "BASE_NOT_IN_LESSON";
  if (base.status === "STALE") return "BASE_STALE";
  const outline = await tx.outlineVersion.findUnique({ where: { id: base.outlineVersionId } });
  if (!outline || outline.courseId !== courseId) return "BASE_OUTLINE_MISSING";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// V-Script (additions): the approved outline and its strategy basis for NEW script work
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Called AFTER the existing assertScriptBasisCurrent (pointer / module / lesson / canonical identity). Adds:
 *  - the approved outline version exists in this course and has an eligible APPROVED / WAIVED status (a STALE or draft outline cannot back new paid scripts);
 *  - the outline's recorded STRATEGY basis is valid under the EXISTING contract (assertStrategyBasisForOutline: the strategy exists in the course, is APPROVED / WAIVED, is built on the
 *    CURRENT canonical brief and is still the course's approved-strategy pointer). A NULL outline strategy is the supported "no strategy recorded" shape and is not checked;
 *  - the strategy the QUOTE froze (when it froze one) is still the approved pointer. A quote that froze none is not compared (null-strategy cases preserved).
 * Strategy replacement (approving strategy B over A) does NOT materialize STALE on A's outline or scripts, which is why the live check is needed for NEW paid work; nothing existing is
 * invalidated or rewritten.
 */
export async function assertScriptStrategyAndOutlineBasis(
  tx: Tx,
  course: Pick<Course, "id" | "approvedOutlineVersionId" | "approvedStrategyVersionId">,
  quote: { stage: string; costDriversJson: Prisma.JsonValue | null },
): Promise<void> {
  if (quote.stage !== "script") return;
  const stageInput = stageInputOf(quote);
  const outlineVersionId = str(stageInput?.outlineVersionId);
  if (!outlineVersionId || course.approvedOutlineVersionId !== outlineVersionId) throw basisSupersededError();
  const outline = await tx.outlineVersion.findUnique({ where: { id: outlineVersionId } });
  if (!outline || outline.courseId !== course.id || !ELIGIBLE.has(outline.status)) throw basisSupersededError();
  if (frozenStrategyVerdict(stageInput, course.approvedStrategyVersionId ?? null) !== "OK") throw basisSupersededError();
  if (outline.strategyVersionId !== null) {
    const current = await readCurrentCanonicalBrief(tx, course.id);
    try {
      await assertStrategyBasisForOutline(tx, {
        courseId: course.id,
        strategyVersionId: outline.strategyVersionId,
        approvedStrategyVersionId: course.approvedStrategyVersionId ?? null,
        currentCanonicalId: current?.id ?? null,
      });
    } catch (err) {
      if (err instanceof CodedHttpError && err.errorCode === "OUTLINE_STRATEGY_BASIS_INVALID") throw basisSupersededError();
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// B5.3-Fix1 / D22: the STRATEGY basis of new paid work downstream of a script
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * FROZEN STRATEGY EVIDENCE (script and slides quotes freeze `strategyVersionId` = Course.approvedStrategyVersionId at quote time; voice, video and script_edit freeze none and are checked only
 * through the persisted chain below). Three distinct states, never conflated:
 *   - the key is PRESENT with `null`  = an explicitly frozen "no strategy" basis (supported; accepted, and a later null -> non-null approval does not invalidate it: an outline that recorded no
 *     strategy has no strategy dependency to supersede, exactly as for outline jobs under the existing F29 contract);
 *   - the key is PRESENT with a non-empty string = must still equal the course's approved strategy pointer;
 *   - the key is ABSENT or any other type = missing / malformed evidence: FAIL CLOSED.
 */
export function frozenStrategyVerdict(stageInput: Record<string, unknown> | null, approvedStrategyVersionId: string | null): "OK" | "MISSING_OR_MALFORMED" | "SUPERSEDED" {
  if (!stageInput || !Object.prototype.hasOwnProperty.call(stageInput, "strategyVersionId")) return "MISSING_OR_MALFORMED";
  const v = stageInput.strategyVersionId;
  if (v === null) return "OK";
  if (typeof v !== "string" || v.length === 0) return "MISSING_OR_MALFORMED";
  return v === approvedStrategyVersionId ? "OK" : "SUPERSEDED";
}

/**
 * The strategy basis of new paid work built on `scriptVersionId`, derived from the PERSISTED chain script -> outline -> strategy (deck / audio / video reach the script through their own frozen
 * parent). The basis is ALWAYS the script's OWN outline version (`ScriptVersion.outlineVersionId`), judged strictly:
 *   - when that outline is the course's CURRENT approved outline it must also be APPROVED / WAIVED (a STALE or draft outline cannot back new paid work);
 *   - when it is an older outline (an unchanged-lineage script that the outline cascades legitimately left live) NO status is required of it - the script's own status already carries staleness;
 *   - its recorded strategy is then validated with the EXISTING F29 contract (assertStrategyBasisForOutline): NULL = the supported no-strategy shape, not checked; otherwise the strategy must
 *     exist in the course, be APPROVED / WAIVED, sit on the CURRENT canonical brief and still be the course's approved-strategy pointer.
 *
 * WHY FORK ANCESTRY (`forkedFromId`) IS DELIBERATELY NOT USED (B5.3-Fix2). An earlier revision re-pointed a script to the CURRENT outline when a Lesson.forkedFromId chain reached it. That is
 * unsound and unnecessary: (1) ancestry does not prove the lesson is unchanged - the PRE-B5.6 cascade (staleDownstreamForSupersededOutline, replaced in B5.6 by outlineDependencyInvalidation.ts, which resolves every live script's own lesson through forkedFromId across ALL generations) compared each old lesson only with its DIRECT counterpart in the
 * next approved outline, so across successive forks a script on an ancestor lesson is NOT staled when a later descendant changes; (2) nothing about the strategy changes along a fork -
 * forkDraftFromCurrent copies OutlineVersion.strategyVersionId verbatim and nothing ever updates it afterwards (written only by handleOutlineSuccess and the fork), so the script's own outline
 * already carries exactly the strategy every ancestor/descendant in its chain recorded; (3) judging by a descendant could let a script generated under strategy A be accepted merely because a
 * newer outline in its ancestry is on strategy B. Nothing is staled, rewritten or blanket-invalidated, and no persisted-schema change is needed.
 *
 * LIMITATION (reported): ScriptVersion stores only its lesson and its outline - it does not record which strategy its CONTENT was generated under independently of the outline row.
 */
export async function findStrategyBasisViolation(
  tx: Tx,
  course: Pick<Course, "id" | "approvedOutlineVersionId" | "approvedStrategyVersionId">,
  scriptVersionId: string | null,
): Promise<string | null> {
  if (!scriptVersionId) return "SCRIPT_REFERENCE_MISSING";
  const script = await tx.scriptVersion.findUnique({ where: { id: scriptVersionId } });
  if (!script || script.courseId !== course.id) return "SCRIPT_NOT_IN_COURSE";
  const outline = await tx.outlineVersion.findUnique({ where: { id: script.outlineVersionId } });
  if (!outline || outline.courseId !== course.id) return "OUTLINE_MISSING";
  if (course.approvedOutlineVersionId === outline.id && !ELIGIBLE.has(outline.status)) return "OUTLINE_NOT_ELIGIBLE";
  return findOutlineStrategyViolation(tx, course, outline);
}

/**
 * The F29 strategy contract applied to ONE outline row (the authoritative persisted strategy relationship): a NULL recorded strategy is the supported no-strategy shape and is never checked;
 * otherwise the strategy must exist in the course, be APPROVED / WAIVED, sit on the CURRENT canonical brief and still be the approved-strategy pointer. Returns the fixed reason or null.
 * B5.4-Fix1: shared by the acceptance validators and the completion classifier so both read the SAME contract.
 */
export async function findOutlineStrategyViolation(
  tx: Tx,
  course: Pick<Course, "id" | "approvedStrategyVersionId">,
  outline: { strategyVersionId: string | null },
): Promise<string | null> {
  if (outline.strategyVersionId === null) return null;
  const current = await readCurrentCanonicalBrief(tx, course.id);
  try {
    await assertStrategyBasisForOutline(tx, {
      courseId: course.id,
      strategyVersionId: outline.strategyVersionId,
      approvedStrategyVersionId: course.approvedStrategyVersionId ?? null,
      currentCanonicalId: current?.id ?? null,
    });
  } catch (err) {
    if (err instanceof CodedHttpError && err.errorCode === "OUTLINE_STRATEGY_BASIS_INVALID") return "STRATEGY_BASIS_SUPERSEDED";
    throw err;
  }
  return null;
}

/** V-ScriptEdit at PROPOSAL APPLICATION (and acceptance): the base chain AND its strategy basis, so a superseded basis can never produce a new live version. */
export async function findScriptEditApplicationViolation(
  tx: Tx,
  course: Pick<Course, "id" | "approvedOutlineVersionId" | "approvedStrategyVersionId">,
  ref: { lessonId: string | null; baseScriptVersionId: string | null },
): Promise<string | null> {
  const base = await findScriptEditBaseViolation(tx, course.id, ref);
  if (base !== null) return base;
  return findStrategyBasisViolation(tx, course, ref.baseScriptVersionId);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Acceptance dispatcher (quote creation AND paid job acceptance, under the Course lock, before any reservation)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export const DEPENDENCY_VALIDATED_STAGES: ReadonlySet<string> = new Set(["script", "script_edit", "slides", "voice", "video"]);

/**
 * Revalidates the dependency chain a quote FROZE. Frozen ids are never replaced by current ones; anything missing, mismatched, superseded or unverifiable refuses with
 * 409 QUOTE_BASIS_SUPERSEDED. Read-only: a refusal creates no job, consumes no quote and touches no financial row (the caller runs this BEFORE the reservation).
 */
export async function assertFrozenDependenciesCurrent(
  tx: Tx,
  course: Pick<Course, "id" | "approvedOutlineVersionId" | "approvedStrategyVersionId">,
  quote: { stage: string; costDriversJson: Prisma.JsonValue | null },
): Promise<void> {
  if (!DEPENDENCY_VALIDATED_STAGES.has(quote.stage)) return;
  const s = stageInputOf(quote);
  let violation: string | null;
  switch (quote.stage) {
    case "script":
      await assertScriptStrategyAndOutlineBasis(tx, course, quote);
      return;
    case "script_edit":
      violation = await findScriptEditApplicationViolation(tx, course, { lessonId: str(s?.lessonId), baseScriptVersionId: str(s?.baseScriptVersionId) });
      break;
    case "slides":
    case "voice":
      // slides ALSO froze the strategy it was priced under; voice froze none (chain only).
      if (quote.stage === "slides" && frozenStrategyVerdict(s, course.approvedStrategyVersionId ?? null) !== "OK") throw basisSupersededError();
      violation =
        (await findScriptParentViolation(tx, course.id, { lessonId: str(s?.lessonId), scriptVersionId: str(s?.scriptVersionId) })) ??
        (await findStrategyBasisViolation(tx, course, str(s?.scriptVersionId)));
      break;
    case "video": {
      const structural = await findVideoDependencyViolation(tx, course.id, { lessonId: str(s?.lessonId), deckVersionId: str(s?.deckVersionId), audioVersionId: str(s?.audioVersionId) });
      // V-Video guarantees deck, audio and the lesson's approved script are one and the same script: its strategy basis is that script's.
      violation = structural ?? (await findStrategyBasisViolation(tx, course, (await tx.slideDeckVersion.findUnique({ where: { id: str(s?.deckVersionId) as string } }))?.scriptVersionId ?? null));
      break;
    }
    default:
      return;
  }
  if (violation !== null) throw basisSupersededError();
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Approval side: a deck / audio approval must validate its parent script (D17)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * B5.3-Fix1 / D23. Called inside the Course-first VIDEO approval transaction BEFORE the status fence. Validates the video's OWN pinned deck and audio against the live chain (V-Video): same lesson and
 * course, still the lesson's approved deck / audio pointers, eligible statuses, one shared approved, eligible script. Strategy is deliberately NOT applied: an approval records a decision on
 * existing work, it is not new paid work. A missing row, another lesson / course, or an already STALE row is left to fencedApprove (existing 404 / stale messages and precedence).
 */
export async function assertVideoApprovalChainCurrent(tx: Tx, ref: { id: string; lessonId: string; courseId: string }): Promise<void> {
  const row = await tx.videoVersion.findUnique({ where: { id: ref.id } });
  if (!row || row.lessonId !== ref.lessonId || row.courseId !== ref.courseId || row.status === "STALE") return;
  const violation = await findVideoDependencyViolation(tx, ref.courseId, { lessonId: ref.lessonId, deckVersionId: row.deckVersionId, audioVersionId: row.audioVersionId });
  if (violation === null) return;
  throw new CodedHttpError(
    409,
    "APPROVAL_PARENT_SUPERSEDED",
    "This video was built from a slide deck or audio that is no longer the lesson's current approved version, so it cannot be approved. Generate a new video from the current deck and audio.",
  );
}

/**
 * Called inside the Course-first approval transaction BEFORE the status fence. A missing row, a row of another lesson / course or an already STALE row is left to fencedApprove (which owns
 * the existing 404 / 409-stale messages); everything else must still be built on the lesson's approved, eligible script.
 */
export async function assertApprovalParentCurrent(tx: Tx, kind: "deck" | "audio", ref: { id: string; lessonId: string; courseId: string }): Promise<void> {
  const row =
    kind === "deck"
      ? await tx.slideDeckVersion.findUnique({ where: { id: ref.id } })
      : await tx.audioVersion.findUnique({ where: { id: ref.id } });
  if (!row || row.lessonId !== ref.lessonId || row.courseId !== ref.courseId || row.status === "STALE") return;
  const violation = await findScriptParentViolation(tx, ref.courseId, { lessonId: ref.lessonId, scriptVersionId: row.scriptVersionId });
  if (violation === null) return;
  throw new CodedHttpError(
    409,
    "APPROVAL_PARENT_SUPERSEDED",
    kind === "deck"
      ? "This slide deck was built from a script that is no longer the lesson's approved script, so it cannot be approved. Generate a new slide deck from the current script."
      : "This audio was built from a script that is no longer the lesson's approved script, so it cannot be approved. Generate new audio from the current script.",
  );
}
