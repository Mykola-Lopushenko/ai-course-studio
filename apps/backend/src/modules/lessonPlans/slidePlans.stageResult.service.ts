import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  MAX_SLIDE_PLAN_SLIDES,
  fingerprintPlan,
  fingerprintScript,
  validateAssembledPlan,
} from "../../lib/slides/slidePlanFacade";
import { HttpError } from "../../middleware/errorHandler";
import { SlidePlanPersistenceError, createSlidePlanVersionIn } from "./slidePlanPersistence";
import {
  DEFAULT_COURSE_LOCK_TIMEOUT_MS,
  SlidePlanCourseUnavailableError,
  acquirePublicationCourseLock,
  assertPublicationCourseLockHeld,
} from "../generation/slidePlanPublicationLock";
import { SlidePlanCreationError, buildApprovedScriptInput } from "./slidePlans.write.service";

/**
 * A4-R3-3. JOB-BOUND persistence of a validated R3-2 stage success result as a new Slide Plan v2 version.
 * Internal service: no route, no worker wiring (that is R3-4), no billing, no job creation or update.
 *
 * WHAT THIS GUARANTEES
 *  - The plan is persisted only for the exact approved-script SNAPSHOT the job planned against (version id AND
 *    fingerprint). If the lesson's approved script moved, changed or went stale, NOTHING is inserted and the error is
 *    SNAPSHOT_CHANGED. There is never a retry against a newer script and never a substitution of script B for script A.
 *  - Every plan is born unapproved (`PENDING_REVIEW`). `technicalRenderEligibility` and the stage result's
 *    approval-shaped fields are checked for consistency only; they are never persisted or mapped to approval.
 *  - FAIL / INCONCLUSIVE results are never persisted. Raw model output is never accepted or stored.
 *  - Replay: the same job with the same plan returns the existing record; the same job with anything different is a
 *    typed CONFLICT. Different jobs for one lesson create separate, historical versions.
 *
 * LOCKS (one transaction; same documented order as script approval and the A2c creation service). F70 / D57: Course FOR KEY SHARE is taken FIRST (before every lock below, and in the
 * worker path before the ownership fence), by slidePlanPublicationLock.ts; this joining function only VERIFIES it was taken.
 *   0. SELECT ... FOR UPDATE on the GenerationJob row (the worker's success transaction already holds it). The same
 *      statement reports whether this transaction wrote the row, which is how a SUCCEEDED job is recognised as "the
 *      worker's own success transaction" rather than a committed, finished job.
 *   1. SELECT ... FOR SHARE  on the expected ScriptVersion row
 *   2. SELECT ... FOR UPDATE on the Lesson row
 * The job lock is taken first, so two writers for one job serialise before they touch any lesson/script row.
 *
 * TRANSACTIONS. `persistSlidePlanStageResultIn` joins the caller's transaction (interactive transactions do not nest)
 * and, after a unique-key error, the caller's transaction is aborted: this service issues no further query and the
 * caller must roll back. `persistSlidePlanStageResult` owns its transaction and, on CONFLICT, re-resolves the replay in
 * a FRESH transaction after the rollback.
 *
 * PRIVACY. The plan, source quotes and validator text are lesson content. Errors carry fixed generic messages only,
 * and nothing here logs.
 */

/** The only generation-job stage this service persists for. R3-4 creates jobs with this stage. */
export const SLIDE_PLAN_JOB_STAGE = "slide_plan";

export type SlidePlanStagePersistenceErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "JOB_MISMATCH"
  | "JOB_STATE"
  | "SNAPSHOT_CHANGED"
  | "SCRIPT_INVALID"
  | "INCONSISTENT_RESULT"
  | "TOO_MANY_SLIDES"
  | "CONFLICT"
  | "PERSISTENCE_FAILED";

const MESSAGES: Record<SlidePlanStagePersistenceErrorCode, string> = {
  INVALID_INPUT: "the stage result or request is invalid",
  NOT_FOUND: "course, lesson or job not found",
  JOB_MISMATCH: "the generation job does not match this lesson, course or stage",
  JOB_STATE: "the generation job is not in a state that permits persisting a slide plan",
  SNAPSHOT_CHANGED: "the approved script no longer matches the snapshot this plan was generated from",
  SCRIPT_INVALID: "the approved script cannot be used to verify the plan",
  INCONSISTENT_RESULT: "the stage result is inconsistent with the server-side validation",
  TOO_MANY_SLIDES: "the slide plan exceeds the maximum number of slides",
  CONFLICT: "a different slide plan is already recorded for this generation job",
  PERSISTENCE_FAILED: "the slide plan could not be persisted",
};
const STATUS: Record<SlidePlanStagePersistenceErrorCode, number> = {
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  JOB_MISMATCH: 409,
  JOB_STATE: 409,
  SNAPSHOT_CHANGED: 409,
  SCRIPT_INVALID: 409,
  INCONSISTENT_RESULT: 409,
  TOO_MANY_SLIDES: 400,
  CONFLICT: 409,
  PERSISTENCE_FAILED: 500,
};

export class SlidePlanStagePersistenceError extends HttpError {
  /**
   * True only for a CONFLICT that came from a database unique-key race on the insert. That failure has aborted the
   * PostgreSQL transaction, so the caller must roll back, and a fresh transaction can legitimately resolve to an
   * idempotent replay. A deterministic replay mismatch is a CONFLICT with `uniqueRace === false`: retrying it is pointless.
   */
  readonly uniqueRace: boolean;
  constructor(
    public readonly code: SlidePlanStagePersistenceErrorCode,
    opts: { uniqueRace?: boolean } = {},
  ) {
    super(STATUS[code], MESSAGES[code]);
    this.name = "SlidePlanStagePersistenceError";
    this.uniqueRace = opts.uniqueRace === true;
  }
}
const fail = (code: SlidePlanStagePersistenceErrorCode, opts?: { uniqueRace?: boolean }): never => {
  throw new SlidePlanStagePersistenceError(code, opts);
};
/**
 * PRIVACY BOUNDARY. Anything that is not one of our own typed errors (Prisma, the persistence helpers, zod, a validator
 * bug, a driver error) can carry lesson text, `planJson`, source quotes or SQL arguments in `message`, and the existing
 * worker stores `err.message` on the job. Such errors are replaced by a fixed generic one. The original is neither
 * logged nor attached as `cause`: `cause` is printed by default inspection and by most error serialisers.
 */
const toSafeError = (e: unknown): SlidePlanStagePersistenceError =>
  e instanceof SlidePlanStagePersistenceError ? e : new SlidePlanStagePersistenceError("PERSISTENCE_FAILED");

export interface SlidePlanStagePersistenceContext {
  workspaceId: string;
  courseId: string;
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const ctxSchema = z
  .object({ workspaceId: z.string().min(1), courseId: z.string().min(1) })
  .strict();

/**
 * The R3-2 success result, read structurally. Only the fields this service needs are checked; the rest (usage,
 * diagnostics, advisories, ceiling) is ignored and never stored. `rawText` anywhere in the plan is refused.
 */
const stageSuccessSchema = z
  .object({
    kind: z.literal("success"),
    planStatus: z.literal("PLAN_READY"),
    lessonId: z.string().min(1),
    versions: z
      .object({
        promptVersion: z.string().min(1),
        scriptVersionId: z.string().min(1),
        scriptFingerprint: hex64,
      })
      .passthrough(),
    plan: z
      .object({ slides: z.array(z.unknown()).min(1) })
      .passthrough()
      .refine((p) => !("rawText" in p), "raw model output is not accepted"),
    validationState: z.enum(["PASS", "NEEDS_HUMAN_REVIEW"]),
    technicalRenderEligibility: z
      .object({ eligible: z.boolean(), status: z.string() })
      .passthrough(),
    reviewItemCount: z.number().int().min(0),
    reviewItemsRequireDecisions: z.boolean(),
    openReviewItemIds: z.array(z.string()),
    humanDeckApprovalRequired: z.literal(true),
    humanDeckApproved: z.literal(false),
    autoApproved: z.literal(false),
  })
  .passthrough();

export const persistSlidePlanStageResultInputSchema = z
  .object({
    generationJobId: z.string().min(1),
    lessonId: z.string().min(1),
    expectedScriptVersionId: z.string().min(1),
    expectedScriptFingerprint: hex64,
    stageResult: stageSuccessSchema,
  })
  .strict();
export type PersistSlidePlanStageResultInput = z.input<typeof persistSlidePlanStageResultInputSchema>;

export interface PersistedSlidePlanStageResult {
  slidePlanVersionId: string;
  version: number;
  lessonId: string;
  scriptVersionId: string;
  scriptFingerprint: string;
  planFingerprint: string;
  generationJobId: string;
  validationState: "PASS" | "NEEDS_HUMAN_REVIEW";
  /** Always `PENDING_REVIEW` for a plan created by this service. */
  approvalStatus: string;
  reviewItemIds: string[];
  /** True when an existing record for this job was returned unchanged. */
  replayed: boolean;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && new Set(a).size === a.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");

type PlanRow = NonNullable<Awaited<ReturnType<Prisma.TransactionClient["slidePlanVersion"]["findUnique"]>>>;

function summarize(row: PlanRow, replayed: boolean): PersistedSlidePlanStageResult {
  const items = Array.isArray(row.reviewItemsJson) ? (row.reviewItemsJson as { id?: unknown }[]) : [];
  return {
    slidePlanVersionId: row.id,
    version: row.version,
    lessonId: row.lessonId,
    scriptVersionId: row.scriptVersionId,
    scriptFingerprint: row.scriptFingerprint,
    planFingerprint: row.planFingerprint,
    generationJobId: row.generationJobId as string,
    validationState: row.validationState as "PASS" | "NEEDS_HUMAN_REVIEW",
    approvalStatus: row.approvalStatus,
    reviewItemIds: items.map((i) => String(i.id)),
    replayed,
  };
}

/** The lesson a job is bound to: `inputSnapshot.lessonId` and/or `targetType/targetId`; contradictions are refused. */
function jobLessonBinding(job: {
  inputSnapshot: Prisma.JsonValue;
  targetType: string | null;
  targetId: string | null;
}): string | null {
  const fromInput =
    job.inputSnapshot && typeof job.inputSnapshot === "object" && !Array.isArray(job.inputSnapshot)
      ? (job.inputSnapshot as { lessonId?: unknown }).lessonId
      : undefined;
  const a = typeof fromInput === "string" && fromInput ? fromInput : null;
  // A4-R3-4A: both spellings are accepted ("Lesson" is the existing generation convention). Any other type, and any
  // contradiction between the snapshot and the target, is still refused.
  const isLessonTarget = job.targetType === "lesson" || job.targetType === "Lesson";
  const b = isLessonTarget && job.targetId ? job.targetId : null;
  if (job.targetId && !isLessonTarget) return null;
  if (a && b && a !== b) return null;
  return a ?? b;
}

/**
 * Persists a validated R3-2 stage success result inside the caller's transaction. See the file header. After any thrown
 * error, in particular CONFLICT, the caller must roll back: no further query is issued here.
 */
export async function persistSlidePlanStageResultIn(
  tx: Prisma.TransactionClient,
  rawCtx: SlidePlanStagePersistenceContext,
  rawInput: PersistSlidePlanStageResultInput,
): Promise<PersistedSlidePlanStageResult> {
  try {
    // F70 / D57 CALLER-LOCK CONTRACT: this function never takes the Course lock itself (that would be job-first inside the worker's transaction, whose first statement is the ownership
    // fence). It REFUSES to run unless slidePlanPublicationLock.ts recorded Course FOR KEY SHARE for this exact transaction, course and workspace.
    return await persistInside(tx, rawCtx, rawInput, (t, c) => assertPublicationCourseLockHeld(t, c.courseId, c.workspaceId));
  } catch (e) {
    throw toSafeError(e);
  }
}

type CourseLockStep = (tx: Prisma.TransactionClient, ctx: { workspaceId: string; courseId: string }) => Promise<void> | void;

async function persistInside(
  tx: Prisma.TransactionClient,
  rawCtx: SlidePlanStagePersistenceContext,
  rawInput: PersistSlidePlanStageResultInput,
  courseLock: CourseLockStep,
): Promise<PersistedSlidePlanStageResult> {
  const c = ctxSchema.safeParse(rawCtx);
  const p = persistSlidePlanStageResultInputSchema.safeParse(rawInput);
  if (!c.success || !p.success) return fail("INVALID_INPUT");
  const ctx = c.data;
  const input = p.data;
  const sr = input.stageResult;

  // The result must describe exactly the snapshot and lesson the caller expects (cheap, no database).
  if (sr.lessonId !== input.lessonId) return fail("INVALID_INPUT");
  if (
    sr.versions.scriptVersionId !== input.expectedScriptVersionId ||
    sr.versions.scriptFingerprint !== input.expectedScriptFingerprint
  )
    return fail("SNAPSHOT_CHANGED");
  // Internal consistency of the R3-2 result (never persisted, only checked).
  const hasItems = sr.reviewItemCount > 0;
  if (
    sr.openReviewItemIds.length !== sr.reviewItemCount ||
    sr.reviewItemsRequireDecisions !== hasItems ||
    sr.validationState !== (hasItems ? "NEEDS_HUMAN_REVIEW" : "PASS") ||
    sr.technicalRenderEligibility.eligible !== !hasItems
  )
    return fail("INCONSISTENT_RESULT");

  // D4: hard cap, enforced at the persistence boundary too. Rejected whole, never truncated, before any database access.
  if (sr.plan.slides.length > MAX_SLIDE_PLAN_SLIDES) return fail("TOO_MANY_SLIDES");

  // Normalise to plain JSON once: what is validated, fingerprinted and stored is the same value.
  let slides: unknown;
  try {
    slides = JSON.parse(JSON.stringify(sr.plan.slides));
  } catch {
    return fail("INVALID_INPUT");
  }
  const planFingerprint = fingerprintPlan(slides);

  // F70 / D57: the Course lock is the FIRST database interaction (after the pure checks above). In the worker path it was taken before the ownership fence and is only verified here;
  // in the standalone transaction it is acquired here. Either way it precedes every read and every lock below.
  await courseLock(tx, ctx);

  // Ownership through trusted records.
  const course = await tx.course.findFirst({ where: { id: ctx.courseId, workspaceId: ctx.workspaceId } });
  if (!course) return fail("NOT_FOUND");
  const lessonRow = await tx.lesson.findUnique({ where: { id: input.lessonId } });
  if (!lessonRow || lessonRow.courseId !== ctx.courseId) return fail("NOT_FOUND");

  // Lock order step 0: the job row.
  // The same statement reports whether THIS transaction wrote the job row: a row's `xmin` is the id of the transaction
  // that last wrote it, and `txid_current()` is this transaction's id (reduced to the 32 bits `xmin` carries). FOR
  // UPDATE does not change `xmin`, so only a real write by this transaction (the worker's claim) makes them equal.
  const jobLock = await tx.$queryRaw<{ owned: boolean }[]>`SELECT (xmin::text = (txid_current() % 4294967296)::text) AS "owned" FROM "GenerationJob" WHERE "id" = ${input.generationJobId} FOR UPDATE`;
  const jobWrittenByThisTransaction = Array.isArray(jobLock) && jobLock[0]?.owned === true;
  const job = await tx.generationJob.findUnique({ where: { id: input.generationJobId } });
  if (!job) return fail("NOT_FOUND");
  if (
    job.courseId !== ctx.courseId ||
    job.stage !== SLIDE_PLAN_JOB_STAGE ||
    jobLessonBinding(job) !== input.lessonId
  )
    return fail("JOB_MISMATCH");

  // Replay: an existing record for this job is returned only when EVERYTHING identifying matches.
  const existing = await tx.slidePlanVersion.findUnique({
    where: { generationJobId: input.generationJobId },
  });
  if (existing) {
    if (
      existing.lessonId !== input.lessonId ||
      existing.courseId !== ctx.courseId ||
      existing.scriptVersionId !== input.expectedScriptVersionId ||
      existing.scriptFingerprint !== input.expectedScriptFingerprint ||
      existing.planFingerprint !== planFingerprint ||
      existing.sourceType !== "AI_GENERATED" ||
      existing.promptVersion !== sr.versions.promptVersion
    )
      return fail("CONFLICT");
    return summarize(existing, true);
  }

  // Creating a NEW plan: only for the job whose success transaction this is. The worker's claim writes SUCCEEDED as the
  // FIRST statement of its success transaction and sets completedAt later in the same transaction, so inside that
  // transaction the job reads SUCCEEDED with a null completedAt AND was written by this very transaction. A COMMITTED
  // SUCCEEDED job with a null completedAt (legacy or seeded data, a future code path) matches the first two conditions
  // but not the third, and is refused. If the caller's transaction uses savepoints, `xmin` is a subtransaction id, the
  // comparison fails and this refuses (fail-closed): R3-4 must call this from the claim's own transaction level.
  const inFlight =
    job.status === "RUNNING" ||
    (job.status === "SUCCEEDED" && job.completedAt === null && jobWrittenByThisTransaction);
  if (!inFlight) return fail("JOB_STATE");

  // Lock order steps 1 and 2, exactly as script approval and the A2c service.
  await tx.$queryRaw`SELECT "id" FROM "ScriptVersion" WHERE "id" = ${input.expectedScriptVersionId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${input.lessonId} FOR UPDATE`;

  // Snapshot guard, under the locks. No retry, no substitution.
  const locked = await tx.lesson.findUnique({
    where: { id: input.lessonId },
    select: { approvedScriptVersionId: true },
  });
  if (locked?.approvedScriptVersionId !== input.expectedScriptVersionId) return fail("SNAPSHOT_CHANGED");
  const script = await tx.scriptVersion.findUnique({
    where: { id: input.expectedScriptVersionId },
    select: { id: true, lessonId: true, courseId: true, status: true, contentJson: true },
  });
  if (!script || script.lessonId !== input.lessonId || script.courseId !== ctx.courseId)
    return fail("SNAPSHOT_CHANGED");
  if (script.status !== "APPROVED" && script.status !== "WAIVED") return fail("SNAPSHOT_CHANGED");

  let scriptInput: ReturnType<typeof buildApprovedScriptInput>;
  try {
    scriptInput = buildApprovedScriptInput(script.id, script.contentJson);
  } catch (e) {
    if (e instanceof SlidePlanCreationError) return fail("SCRIPT_INVALID");
    throw e;
  }
  if (fingerprintScript(scriptInput) !== input.expectedScriptFingerprint) return fail("SNAPSHOT_CHANGED");

  // Re-validate with the existing validator against the database-derived script; the stored state is server-derived.
  const validation = validateAssembledPlan(slides, scriptInput);
  if (validation.state !== "PASS" && validation.state !== "NEEDS_HUMAN_REVIEW")
    return fail("INCONSISTENT_RESULT");
  if (
    validation.state !== sr.validationState ||
    !sameSet(
      validation.reviewItems.map((i) => i.id),
      sr.openReviewItemIds,
    )
  )
    return fail("INCONSISTENT_RESULT");

  let row;
  try {
    row = await createSlidePlanVersionIn(tx, {
      lessonId: input.lessonId,
      courseId: ctx.courseId,
      scriptVersionId: script.id,
      generationJobId: input.generationJobId,
      sourceType: "AI_GENERATED",
      planJson: slides,
      planFingerprint,
      scriptFingerprint: input.expectedScriptFingerprint,
      planSchemaVersion: "2.0",
      promptVersion: sr.versions.promptVersion,
      validationState: validation.state,
      validationDiagnostics: { items: validation.items, warnings: validation.warnings },
      reviewItems: validation.reviewItems,
      // Born unapproved, whatever the validation: approval is a separate, explicit, human action.
      approvalStatus: "PENDING_REVIEW",
    });
  } catch (e) {
    if (e instanceof SlidePlanPersistenceError && e.code === "CONFLICT")
      return fail("CONFLICT", { uniqueRace: true });
    throw e;
  }
  return summarize(row, false);
}

/**
 * Same contract with its own transaction. Only a CONFLICT that came from a unique-key race (`uniqueRace`: the
 * transaction is aborted and rolled back) is retried, ONCE, in a fresh transaction that re-runs every check and either
 * returns the winner's identical record or fails closed. A deterministic replay mismatch is never retried. Every error
 * that leaves this function is one of our typed, generic errors.
 */
export async function persistSlidePlanStageResult(
  db: PrismaClient,
  ctx: SlidePlanStagePersistenceContext,
  input: PersistSlidePlanStageResultInput,
): Promise<PersistedSlidePlanStageResult> {
  // F70 / D57: the standalone transaction follows the SAME order as the worker's: Course FOR KEY SHARE first (after the pure validation, before any other statement), then the job row,
  // ScriptVersion FOR SHARE, Lesson FOR UPDATE and the insert. A missing / foreign course is the same typed NOT_FOUND as before.
  const acquireInTx: CourseLockStep = async (tx, c) => {
    try {
      await acquirePublicationCourseLock(tx, { courseId: c.courseId, workspaceId: c.workspaceId, lockTimeoutMs: DEFAULT_COURSE_LOCK_TIMEOUT_MS });
    } catch (e) {
      if (e instanceof SlidePlanCourseUnavailableError) return fail("NOT_FOUND");
      throw e;
    }
  };
  const attempt = () =>
    db.$transaction(async (tx) => {
      try {
        return await persistInside(tx, ctx, input, acquireInTx);
      } catch (e) {
        throw toSafeError(e);
      }
    });
  try {
    return await attempt();
  } catch (e) {
    const err = toSafeError(e); // also covers errors raised by the transaction machinery itself
    // Retry ONLY a unique-key race, after its transaction rolled back. A replay mismatch is deterministic.
    if (!(err.code === "CONFLICT" && err.uniqueRace)) throw err;
  }
  try {
    return await attempt();
  } catch (e) {
    throw toSafeError(e);
  }
}
