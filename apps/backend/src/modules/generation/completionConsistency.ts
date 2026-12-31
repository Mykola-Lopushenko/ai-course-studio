import type { Course, GenerationJob, Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { StageExecutionError } from "../../providers/ai/types";
import { CodedHttpError } from "../../middleware/errorHandler";
import { withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import { assertQuoteBasisCurrent } from "./generation.service";
import { acceptedSnapshotIsWellFormed, classifyDependentBasis } from "../lifecycle/completionClassification";
import { HOLD_REASON_CODES, OperatorHoldRequired } from "./operatorHold";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4A.2c / B2 - WORKER COMPLETION CONSISTENCY for the canonical-dependent stages research, strategy, outline, outline_module and outline_lesson.
 *
 * LOCK ORDER. These stages' success transaction now takes the Course row lock FIRST (the A.4A.2a helper), THEN the job ownership fence, THEN the stage handler and
 * settlement. The Course lock is therefore never acquired after a job lock, so there is no job -> Course inversion. A Course-lock timeout (503 INTAKE_BUSY) is
 * retried (D11: five additional retries, 500 ms .. 8 s, +/-20 % jitter) BEFORE any write; the provider result is already in memory and is never re-requested.
 *
 * WHAT IS RE-VALIDATED under that lock, from the job's own IMMUTABLE input snapshot (a verbatim copy of the quote that priced it; nothing is rebuilt or rebased):
 *   - the recorded canonical brief is still the current one;
 *   - outline family: the recorded Strategy is still the valid approved one; the recorded outline version, module and (for a lesson) parent module are the exact
 *     rows the quote recorded, the outline version is still on the current canonical and is still the latest; the outline version's Strategy agrees EXACTLY with the
 *     recorded one (null and non-null never agree);
 *   - outline_module / outline_lesson additionally: the target's content is still what the quote recorded (an intervening edit refuses the overwrite) and the
 *     outline version is still an editable draft (an APPROVED / WAIVED / STALE version is historical content and is never overwritten).
 *
 * OUTCOMES.
 *   Versioned outputs (research, strategy, outline) whose basis was superseded while generating are STILL delivered, but born STALE ("STALE on arrival"): the
 *   result is paid for and stays readable, but it is never presented as current. The ordinary settlement applies (the provider produced a valid result).
 *   Targeted outline regeneration (outline_module / outline_lesson) edits a row IN PLACE, so a superseded / reparented / changed / protected target is REFUSED:
 *   nothing is written, the job fails FAILED_VALIDATION through the existing failure path (full reservation released exactly once, no charge, no provider retry).
 *   No new financial or paid-result policy is introduced.
 */
/**
 * UX-3C.5A.4B.5.4 (F14 / F40 / F41 completion side). The four DEPENDENT paid stages whose publication is now Course-first too. Order: Course lock -> job ownership fence -> dependency
 * validation (the accepted immutable snapshot, revalidated with the shared B5.3 validators) -> result publication -> financial settlement. Provider calls, rendering and storage writes
 * all happen BEFORE the transaction (runVoiceGeneration / runVideoGeneration stage the file first); the transaction is database-only.
 *
 * A superseded dependency basis is NOT a failure: the generated result is paid for and valid, so it is published BORN STALE (status STALE, original frozen references and Artifact kept,
 * no approved pointer moved, ordinary settlement, no refund, no provider repeat, no automatic replacement). See assertDependentCompletion for the exact classification.
 */
export const DEPENDENT_COMPLETION_STAGES: ReadonlySet<string> = new Set(["script", "slides", "voice", "video"]);

export const COMPLETION_CONSISTENCY_STAGES: ReadonlySet<string> = new Set(["research", "strategy", "outline", "outline_module", "outline_lesson", ...DEPENDENT_COMPLETION_STAGES]);

export function requiresCourseFirstCompletion(stage: string): boolean {
  return COMPLETION_CONSISTENCY_STAGES.has(stage);
}

export const COMPLETION_ERROR_CODES = {
  BASIS_SUPERSEDED: "COMPLETION_BASIS_SUPERSEDED",
  TARGET_CHANGED: "COMPLETION_TARGET_CHANGED",
  TARGET_PROTECTED: "COMPLETION_TARGET_PROTECTED",
  STRATEGY_BASIS_MISMATCH: "COMPLETION_STRATEGY_BASIS_MISMATCH",
  SNAPSHOT_INVALID: "COMPLETION_SNAPSHOT_INVALID",
  BASIS_UNVERIFIABLE: "COMPLETION_BASIS_UNVERIFIABLE",
} as const;

const refuse = (code: string, message: string) => new StageExecutionError("FAILED_VALIDATION", code, message);

function stageInputOf(job: Pick<GenerationJob, "inputSnapshot">): Record<string, unknown> {
  return ((job.inputSnapshot as { stageInput?: Record<string, unknown> } | null)?.stageInput ?? {}) as Record<string, unknown>;
}

const sameText = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null);

/** Content comparison of a recorded `currentModule` / `currentLesson` snapshot with the live row(s). Pure. */
export function lessonShapeMatches(recorded: unknown, live: { title: string; objective: string | null; duration: number | null }): boolean {
  const r = recorded as { title?: unknown; objective?: unknown; duration?: unknown } | null;
  return !!r && sameText(r.title, live.title) && sameText(r.objective, live.objective) && sameText(r.duration, live.duration);
}

export interface CompletionVerdict {
  /** True when a VERSIONED output must be stored STALE because its basis was superseded while generating. */
  staleOnArrival: boolean;
}

/** Runs inside the Course-locked success transaction, BEFORE the stage handler. Throws a StageExecutionError (FAILED_VALIDATION, fixed code) to refuse. */
export async function assertCompletionConsistency(tx: Tx, job: GenerationJob, course: Course): Promise<CompletionVerdict> {
  if (DEPENDENT_COMPLETION_STAGES.has(job.stage)) return assertDependentCompletion(tx, job, course);
  // UX-3C.5C/5D: the legacy brief_analysis completion runs Course-first for lock ordering only; its Intake-basis staleness is decided by the stage handler, not here.
  if (job.stage === "brief_analysis") return { staleOnArrival: false };
  let superseded = false;
  try {
    await assertQuoteBasisCurrent(tx, job.courseId, { stage: job.stage, costDriversJson: job.inputSnapshot as Prisma.JsonValue | null });
  } catch (e) {
    if (e instanceof CodedHttpError && e.errorCode === "QUOTE_BASIS_SUPERSEDED") superseded = true;
    else throw e;
  }

  const targeted = job.stage === "outline_module" || job.stage === "outline_lesson";
  if (!targeted) return { staleOnArrival: superseded };

  // Targeted regeneration edits in place: a superseded basis is a refusal, never a rebase.
  if (superseded) throw refuse(COMPLETION_ERROR_CODES.BASIS_SUPERSEDED, "The course changed while this was being generated, so the result was not applied.");

  const input = stageInputOf(job);
  const outlineVersionId = typeof input.outlineVersionId === "string" ? input.outlineVersionId : null;
  const moduleId = typeof input.moduleId === "string" ? input.moduleId : null;
  if (!outlineVersionId || !moduleId) throw refuse(COMPLETION_ERROR_CODES.BASIS_SUPERSEDED, "The course changed while this was being generated, so the result was not applied.");

  const outlineVersion = await tx.outlineVersion.findUnique({ where: { id: outlineVersionId } });
  if (!outlineVersion) throw refuse(COMPLETION_ERROR_CODES.BASIS_SUPERSEDED, "The course changed while this was being generated, so the result was not applied.");
  if (outlineVersion.status !== "IN_REVIEW") {
    throw refuse(COMPLETION_ERROR_CODES.TARGET_PROTECTED, "This outline version is no longer an editable draft, so the result was not applied.");
  }
  // Exact Strategy basis agreement: null and non-null never agree.
  const recordedStrategy = typeof input.strategyVersionId === "string" ? input.strategyVersionId : null;
  if ((outlineVersion.strategyVersionId ?? null) !== recordedStrategy) {
    throw refuse(COMPLETION_ERROR_CODES.STRATEGY_BASIS_MISMATCH, "The outline's strategy differs from the one this was generated for, so the result was not applied.");
  }

  const changed = () => refuse(COMPLETION_ERROR_CODES.TARGET_CHANGED, "The section being regenerated was edited while this was being generated, so the result was not applied.");
  if (job.stage === "outline_lesson") {
    const lessonId = typeof input.lessonId === "string" ? input.lessonId : null;
    const lesson = lessonId ? await tx.lesson.findUnique({ where: { id: lessonId } }) : null;
    if (!lesson) throw changed();
    // Exact identity chain (missing or different evidence fails closed): lesson -> recorded module -> recorded outline version -> this course.
    const parent = await tx.module.findUnique({ where: { id: moduleId } });
    if (lesson.courseId !== job.courseId || lesson.moduleId !== moduleId || !parent || parent.courseId !== job.courseId || parent.outlineVersionId !== outlineVersionId) {
      throw refuse(COMPLETION_ERROR_CODES.BASIS_SUPERSEDED, "The course changed while this was being generated, so the result was not applied.");
    }
    if (!lessonShapeMatches(input.currentLesson, lesson)) throw changed();
    return { staleOnArrival: false };
  }

  const mod = await tx.module.findUnique({ where: { id: moduleId }, include: { lessons: true } });
  if (!mod) throw changed();
  if (mod.courseId !== job.courseId || mod.outlineVersionId !== outlineVersionId) {
    throw refuse(COMPLETION_ERROR_CODES.BASIS_SUPERSEDED, "The course changed while this was being generated, so the result was not applied.");
  }
  const recorded = input.currentModule as { title?: unknown; objective?: unknown; duration?: unknown; lessons?: unknown } | undefined;
  if (!recorded || !sameText(recorded.title, mod.title) || !sameText(recorded.objective, mod.objective) || !sameText(recorded.duration, mod.duration)) throw changed();
  const recordedLessons = Array.isArray(recorded.lessons) ? recorded.lessons : null;
  const liveLessons = [...mod.lessons].sort((a, b) => a.order - b.order);
  if (!recordedLessons || recordedLessons.length !== liveLessons.length) throw changed();
  for (let i = 0; i < liveLessons.length; i += 1) {
    if (!lessonShapeMatches(recordedLessons[i], liveLessons[i]!)) throw changed();
  }
  return { staleOnArrival: false };
}

export { acceptedSnapshotIsWellFormed };

/**
 * Completion-time validation of a DEPENDENT stage (script / slides / voice / video), under the Course lock, from the job's own immutable snapshot (B5.4-Fix1 / D29). The four BASIS outcomes
 * come from lifecycle/completionClassification.ts; the operational outcomes stay separate:
 *   CURRENT                          -> { staleOnArrival: false };
 *   SUPERSEDED                       -> { staleOnArrival: true } (born-STALE, ordinary settlement);
 *   UNVERIFIABLE, persistence safe   -> { staleOnArrival: true } (the same historical STALE row; nothing is asserted about WHY beyond the fixed reason);
 *   UNVERIFIABLE, persistence unsafe -> refused FAILED_VALIDATION (COMPLETION_BASIS_UNVERIFIABLE): a row the new version must reference no longer exists, so nothing can be written;
 *   CORRUPT / UNCONFIRMED            -> OperatorHoldRequired (Fix2B / D30): the caller moves the job to OPERATOR_HOLD in THIS transaction (no result, no pointer, no charge, no release).
 * Because original-evidence integrity is verified before anything else (completionClassification.ts), "UNVERIFIABLE, persistence unsafe" is only ever reported for a job whose original
 * evidence is CONFIRMED valid, so its ordinary FAILED_VALIDATION + release settlement is safe (D35).
 *   transient database / lock error -> rethrown unchanged (never classified as any basis outcome); ownership loss -> handled by the job fence BEFORE this function.
 * The archive, source-freshness and outline-target rules are CREATION-ONLY and are deliberately not applied: an accepted job completes after the course was archived.
 */
async function assertDependentCompletion(tx: Tx, job: GenerationJob, course: Course): Promise<CompletionVerdict> {
  const verdict = await classifyDependentBasis(tx, job, course);
  switch (verdict.kind) {
    case "CURRENT":
      return { staleOnArrival: false };
    case "SUPERSEDED":
      return { staleOnArrival: true };
    case "UNVERIFIABLE":
      if (verdict.persistable) return { staleOnArrival: true };
      throw refuse(COMPLETION_ERROR_CODES.BASIS_UNVERIFIABLE, "The accepted generation request could not be verified against the course, so the result was not applied.");
    case "CORRUPT":
      throw new OperatorHoldRequired(HOLD_REASON_CODES.EVIDENCE_CORRUPT, verdict.reason ?? "CORRUPT");
    case "UNCONFIRMED":
      throw new OperatorHoldRequired(HOLD_REASON_CODES.EVIDENCE_UNCONFIRMED, verdict.reason ?? "UNCONFIRMED");
  }
}

/** Stores a just-created VERSIONED output as STALE (STALE on arrival). Called inside the same success transaction, after the stage handler. */
export async function markStaleOnArrival(tx: Tx, stage: string, targetId: string): Promise<void> {
  // script: the handler itself creates a born-STALE script (it must also leave currentScriptVersionId alone), so nothing to do here.
  if (stage === "slides") await tx.slideDeckVersion.update({ where: { id: targetId }, data: { status: "STALE" } });
  else if (stage === "voice") await tx.audioVersion.update({ where: { id: targetId }, data: { status: "STALE" } });
  else if (stage === "video") await tx.videoVersion.update({ where: { id: targetId }, data: { status: "STALE" } });
  else if (stage === "research") await tx.researchRun.update({ where: { id: targetId }, data: { status: "STALE" } });
  else if (stage === "strategy") await tx.strategyVersion.update({ where: { id: targetId }, data: { approvalStatus: "STALE" } });
  else if (stage === "outline") await tx.outlineVersion.update({ where: { id: targetId }, data: { status: "STALE" } });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// D11: bounded completion retries (research, strategy, outline, outline_module, outline_lesson)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** One initial attempt plus at most FIVE additional retries; the delays below are the BASE of the exponential backoff (500 ms, 1 s, 2 s, 4 s, 8 s). */
export const COMPLETION_RETRY_BASE_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000];
export const COMPLETION_MAX_RETRIES = COMPLETION_RETRY_BASE_DELAYS_MS.length;
/** Bounded jitter: every delay is its base +/- 20 %. */
export const COMPLETION_JITTER_FRACTION = 0.2;

/** Delay before retry number `retryIndex` (0-based). `random` returns a value in [0, 1). Pure; always within [0.8 * base, 1.2 * base]. */
export function completionRetryDelayMs(retryIndex: number, random: () => number = Math.random): number {
  const base = COMPLETION_RETRY_BASE_DELAYS_MS[retryIndex];
  if (base === undefined) throw new Error("completion retry index out of range");
  const unit = Math.min(1, Math.max(0, random()));
  return Math.round(base * (1 + (unit * 2 - 1) * COMPLETION_JITTER_FRACTION));
}

export interface CompletionRetryDeps {
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  lockedTransaction: typeof withCourseLockedTransaction;
}

const defaultCompletionRetryDeps = (): CompletionRetryDeps => ({
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
  lockedTransaction: withCourseLockedTransaction,
});

/**
 * Course-first completion transaction with a bounded retry of CONFIRMED transient Course-lock contention.
 *   - A retry happens ONLY when the Course lock could not be taken (503 INTAKE_BUSY) and the transaction body was NEVER entered: nothing was read or written, so the
 *     failure is a confirmed rollback. Any error once the body has started (including a lost commit acknowledgement) is NOT retried - the transaction may have
 *     committed, so it is never repeated; the caller's ownership-fenced failure path decides (it cannot act on a job that already succeeded).
 *   - Each attempt re-runs the WHOLE body: the job ownership fence and assertCompletionConsistency are re-validated on every attempt. The provider is never called
 *     here (its in-memory result and usage are captured by the body's closure and reused).
 *   - Sleeping happens between transactions: no database lock is held during a backoff. The budget is fixed per call and is never reset.
 */
export async function runCourseFirstCompletion<T>(
  workspaceId: string,
  courseId: string,
  body: (tx: Tx, course: Course) => Promise<T>,
  overrides: Partial<CompletionRetryDeps> = {},
): Promise<T> {
  const deps: CompletionRetryDeps = { ...defaultCompletionRetryDeps(), ...overrides };
  for (let retry = 0; ; retry += 1) {
    let bodyEntered = false;
    try {
      return await deps.lockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
        bodyEntered = true;
        return body(tx, course);
      });
    } catch (e) {
      const confirmedContention = !bodyEntered && e instanceof CodedHttpError && e.errorCode === "INTAKE_BUSY";
      if (confirmedContention && retry < COMPLETION_MAX_RETRIES) {
        await deps.sleep(completionRetryDelayMs(retry, deps.random));
        continue;
      }
      throw e;
    }
  }
}
