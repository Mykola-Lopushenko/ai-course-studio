import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { GenerationJob as PrismaGenerationJob, GenerationQuote as PrismaGenerationQuote, PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE,
  SLIDE_PLAN_GENERATION_STAGE,
  slidePlanStageInputSchema,
} from "@ai-course-builder/shared";
import { env } from "../../config/env";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { fingerprintScript } from "../../lib/slides/slidePlanFacade";
import { preflightSlidePlanStage } from "../../lib/slides/planner/slidePlanStageAdapter";
import type { RealPlannerConfig } from "../../lib/slides/planner/realPlannerConfig";
import { InsufficientCreditsError, recordReserveEntry, reserveCredits } from "../billing/billing.service";
import { INTAKE_TRANSACTION_OPTIONS, lockAndReadOwnedCourse, mapIntakeDbError } from "../courses/courses.intakeLock";
import { archivedCourseError, assertCourseLanguageSupported, isCourseArchived } from "./creationGuards";
import { buildApprovedScriptInput } from "../lessonPlans/slidePlans.write.service";
import { SLIDE_PLAN_GENERATION_SETTINGS } from "./slidePlanGenerationSettings";
import {
  SLIDE_PLAN_SNAPSHOT_VERSION_V1,
  SLIDE_PLAN_SNAPSHOT_VERSION_V2,
  isSlidePlanQuoteEligibleForNewJob,
  type SlidePlanSnapshotExecutionMode,
} from "./slidePlanSnapshot";
import { assertSlidePlanProductionAvailable, slidePlanUnavailableError } from "../slidePlanAvailability/slidePlanAvailability";
import { SLIDE_PLAN_PUBLIC_ERRORS } from "../slidePlanAvailability/slidePlanAvailability.gate";

/**
 * A4-R3-4A. Slide Plan v2 quote and job CREATION for the generation pipeline. This module deliberately stops at the
 * QUEUED job: it never calls an AI provider, builds no transport, and never reads or writes credits other than the
 * existing atomic reserve. Execution (worker stage, production transport, spend authorization) is R3-4B/C.
 *
 *  - Quote: the authoritative reservation is R3-1's integer quote ceiling (computeSlidePlanQuoteCeiling via the R3-2
 *    preflight). The generic chars/4 estimator is never used for this stage.
 *  - Snapshot: IDs, fingerprints, versions, pricing numbers and the ceiling ONLY. No script text, sections, prompts or
 *    canonical-brief content. `costDriversJson` is returned to the client verbatim by toWireQuote, so this matters.
 *  - D12: the effective idempotency key binds lesson id + script fingerprint + the client's request id.
 *  - D6: at most one ACTIVE slide-plan job per lesson, enforced by a PostgreSQL partial unique index (see the
 *    migration) with an application pre-check for a friendly error. The index is the authority.
 */

/**
 * R3-4D.4: the CURRENT snapshot version, assigned to every new quote (V2, with a frozen execution mode). The historical V1 literal stays
 * readable (replay identity, settlement) but a V1 quote can no longer create a job. Both literals live in the neutral ./slidePlanSnapshot.
 */
export const SLIDE_PLAN_JOB_SNAPSHOT_VERSION = SLIDE_PLAN_SNAPSHOT_VERSION_V2;
export { SLIDE_PLAN_SNAPSHOT_VERSION_V1 };
/**
 * R3-4D.4 (Q2.7): server policy. EVERY ordinary slide-plan quote is production-required, whatever availability, `job.provider`, the process
 * configuration, `NODE_ENV` or an installed offline runtime say. Availability decides only whether a quote may be created at all. There is no
 * request field for it; the only other value (`offline_test`) is written by test-only fixtures, never by this module.
 */
export const SLIDE_PLAN_REQUIRED_EXECUTION_MODE: SlidePlanSnapshotExecutionMode = "production";
/** Name of the partial unique index created by the R3-4A migration. */
export const ACTIVE_SLIDE_PLAN_JOB_INDEX = "GenerationJob_active_slide_plan_per_lesson_key";
/** Statuses that count as "active" for D6. PAUSED_FOR_CREDITS and CANCEL_REQUESTED are forward-compatible. */
export const SLIDE_PLAN_ACTIVE_STATUSES = ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"] as const;
/** Existing target convention (outline_lesson uses "Lesson" too). R3-3 accepts this and the lowercase spelling. */
export const SLIDE_PLAN_TARGET_TYPE = "Lesson";
export const SLIDE_PLAN_IDEMPOTENCY_PREFIX = "sp1:";

// A4-R3-4C.3: the settings constant lives in the neutral ./slidePlanGenerationSettings (re-exported for compatibility).
export { SLIDE_PLAN_GENERATION_SETTINGS };

export function slidePlanGenerationConfig(): RealPlannerConfig {
  return { modelId: env.ANTHROPIC_MODEL, ...SLIDE_PLAN_GENERATION_SETTINGS };
}

/**
 * Explicit, server-only provider decision for the slide_plan stage. It never inherits a client value and never
 * selects anything but what trusted server configuration says. "anthropic" requires AI_PROVIDER=anthropic AND a key;
 * everything else is "mock", which in R3-4B/C must never make a paid call (D7). R3-4A executes nothing either way:
 * generation.worker.ts fails a slide_plan job closed before any provider is looked up.
 */
export function resolveSlidePlanProvider(): { provider: string; model: string } {
  if (env.AI_PROVIDER === "anthropic" && env.ANTHROPIC_API_KEY)
    return { provider: "anthropic", model: env.ANTHROPIC_MODEL };
  return { provider: "mock", model: "mock" };
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
// Historical IDENTITY reader: both versions are readable here so the effective idempotency key (and therefore replay) of a legacy quote is
// unchanged. Eligibility to create a NEW job is a separate, stricter check (isSlidePlanQuoteEligibleForNewJob) in createSlidePlanJob.
const snapshotSchema = z.object({
  snapshotVersion: z.union([z.literal(SLIDE_PLAN_SNAPSHOT_VERSION_V1), z.literal(SLIDE_PLAN_SNAPSHOT_VERSION_V2)]),
  lessonId: z.string().min(1),
  reservedCredits: z.number().int().positive(),
  stageInput: z.object({
    lessonId: z.string().min(1),
    scriptVersionId: z.string().min(1),
    scriptFingerprint: hex64,
  }),
});
export type SlidePlanJobSnapshotCore = z.infer<typeof snapshotSchema>;

type Db = PrismaClient | Prisma.TransactionClient;

const noApprovedScript = (message: string, code: string) => new CodedHttpError(400, code, message);

/**
 * Resolves the lesson's CURRENT approved/waived script exactly like the Slide Plan write service does. Exported (A4-R3-4B) so
 * the worker's execution step re-resolves the script with the SAME logic the quote used, instead of duplicating it.
 */
export async function resolveApprovedScript(db: Db, courseId: string, lessonId: string) {
  const lesson = await db.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) throw new HttpError(404, "Lesson not found");
  const scriptId = lesson.approvedScriptVersionId;
  if (!scriptId)
    throw noApprovedScript(
      "This lesson does not have an approved (or waived) script yet; approve or waive a script before planning slides",
      "NO_APPROVED_SCRIPT",
    );
  const script = await db.scriptVersion.findUnique({
    where: { id: scriptId },
    select: { id: true, lessonId: true, courseId: true, status: true, contentJson: true },
  });
  if (!script || script.lessonId !== lessonId || script.courseId !== courseId)
    throw noApprovedScript("This lesson's approved script could not be found", "NO_APPROVED_SCRIPT");
  if (script.status === "STALE") throw noApprovedScript("This lesson's approved script is stale", "SCRIPT_STALE");
  if (script.status !== "APPROVED" && script.status !== "WAIVED")
    throw noApprovedScript("This lesson's script is not approved", "NO_APPROVED_SCRIPT");
  let input;
  try {
    input = buildApprovedScriptInput(script.id, script.contentJson);
  } catch {
    throw noApprovedScript("This lesson's approved script cannot be planned", "SCRIPT_INVALID");
  }
  return { scriptVersionId: script.id, input, fingerprint: fingerprintScript(input) };
}

export interface SlidePlanQuoteSettings {
  config?: RealPlannerConfig;
  targetGrossMargin?: number;
  usdPerCredit?: number;
}

/**
 * Builds the quote for a slide_plan stage: validates the strict client input, resolves the approved script on the
 * server, and returns the R3-1 ceiling as the reservation. Pure with respect to providers: no network, no transport.
 * `settings` exists for tests only; the production caller passes nothing and the values come from trusted server config.
 */
export async function buildSlidePlanQuote(
  db: Db,
  courseId: string,
  stageInput: unknown,
  settings: SlidePlanQuoteSettings = {},
): Promise<{ estimatedCredits: number; costDriversJson: Prisma.InputJsonObject }> {
  const parsed = slidePlanStageInputSchema.safeParse(stageInput);
  if (!parsed.success)
    throw new CodedHttpError(
      400,
      "INVALID_SLIDE_PLAN_REQUEST",
      "Invalid slide plan request: stageInput must contain exactly a lessonId",
    );
  const { lessonId } = parsed.data;
  const script = await resolveApprovedScript(db, courseId, lessonId);

  // A4-R3-4C.3 / 4C.3.1 (D-C3.5, D-C3.8): the shared production availability policy is applied after every established
  // read-only request, ownership and approved-script check (malformed input stays 400; a lesson outside the owned course stays
  // 404; script prerequisites keep their statuses) and BEFORE quote estimation and the quote write (done by the caller).
  assertSlidePlanProductionAvailable();

  const config = settings.config ?? slidePlanGenerationConfig();
  const pre = preflightSlidePlanStage({
    lessonId,
    script: script.input,
    scriptSnapshot: { scriptVersionId: script.scriptVersionId, scriptFingerprint: script.fingerprint },
    config,
    quote: {
      targetGrossMargin: settings.targetGrossMargin ?? env.TARGET_GROSS_MARGIN,
      usdPerCredit: settings.usdPerCredit ?? env.USD_PER_CREDIT,
    },
  });
  if (!pre.ok) {
    // Diagnostics are deliberately not forwarded: they name internal limits and must never carry lesson content.
    const configProblem = pre.diagnostics.some((d) => String(d.code).startsWith("config-"));
    throw configProblem
      ? slidePlanUnavailableError()
      : new CodedHttpError(400, "SLIDE_PLAN_NOT_PLANNABLE", "This lesson's script cannot be quoted for slide planning");
  }
  const { ceiling, versions } = pre.preflight;

  const costDriversJson = JSON.parse(
    JSON.stringify({
      ...ceiling.costDrivers,
      snapshotVersion: SLIDE_PLAN_JOB_SNAPSHOT_VERSION,
      executionMode: SLIDE_PLAN_REQUIRED_EXECUTION_MODE,
      stage: SLIDE_PLAN_GENERATION_STAGE,
      lessonId,
      reservedCredits: ceiling.reservedCredits,
      stageInput: {
        lessonId,
        scriptVersionId: script.scriptVersionId,
        scriptFingerprint: script.fingerprint,
      },
      generationConfig: config,
      quoteSettings: {
        targetGrossMargin: settings.targetGrossMargin ?? env.TARGET_GROSS_MARGIN,
        usdPerCredit: settings.usdPerCredit ?? env.USD_PER_CREDIT,
      },
      versions,
      ceiling,
    }),
  ) as Prisma.InputJsonObject;
  return { estimatedCredits: ceiling.reservedCredits, costDriversJson };
}

/** D12: lesson id + script fingerprint + the client's request id, hashed into one bounded key (68 characters). */
export function slidePlanBoundIdempotencyKey(lessonId: string, scriptFingerprint: string, clientRequestId: string): string {
  const digest = createHash("sha256").update(JSON.stringify([lessonId, scriptFingerprint, clientRequestId])).digest("hex");
  return `${SLIDE_PLAN_IDEMPOTENCY_PREFIX}${digest}`;
}

function parseQuoteSnapshot(quote: PrismaGenerationQuote): SlidePlanJobSnapshotCore {
  const parsed = snapshotSchema.safeParse(quote.costDriversJson);
  if (
    !parsed.success ||
    parsed.data.lessonId !== parsed.data.stageInput.lessonId ||
    parsed.data.reservedCredits !== quote.estimatedCredits
  )
    throw new CodedHttpError(400, "INVALID_QUOTE", "This quote is not valid; request a new quote");
  return parsed.data;
}

const SCRIPT_CHANGED_CODE = "SCRIPT_CHANGED";
const scriptChanged = () =>
  new CodedHttpError(409, SCRIPT_CHANGED_CODE, "The lesson's approved script changed after this quote; request a new quote");

async function verifyScriptUnchanged(db: Db, courseId: string, snap: SlidePlanJobSnapshotCore): Promise<void> {
  let current;
  try {
    current = await resolveApprovedScript(db, courseId, snap.lessonId);
  } catch (e) {
    // A lesson that no longer exists stays a 404; a script that is no longer approved/valid means "changed".
    if (e instanceof HttpError && e.status === 404) throw e;
    throw scriptChanged();
  }
  if (current.scriptVersionId !== snap.stageInput.scriptVersionId || current.fingerprint !== snap.stageInput.scriptFingerprint)
    throw scriptChanged();
}

/**
 * UX-3C.5A.4B.5.5 (F46). QUOTE-CREATION revalidation, called by createGenerationQuote INSIDE its Course-locked transaction (Course lock first). The quote body was built OUTSIDE the lock
 * (read-only, no provider); this re-resolves the lesson's CURRENT approved script under the lock with the SAME resolver the build used and compares it with the frozen
 * { scriptVersionId, scriptFingerprint }. Not-approved / stale / invalid scripts keep their established 400 codes (NO_APPROVED_SCRIPT, SCRIPT_STALE, SCRIPT_INVALID), a lesson outside the course
 * stays 404, and a script that moved after the build is the established 409 SCRIPT_CHANGED. Nothing is rewritten: the frozen snapshot is never replaced by the current one.
 */
export async function assertSlidePlanQuoteBasisCurrent(db: Db, courseId: string, costDriversJson: unknown): Promise<void> {
  const si = (costDriversJson as { stageInput?: { lessonId?: unknown; scriptVersionId?: unknown; scriptFingerprint?: unknown } } | null)?.stageInput;
  if (!si || typeof si.lessonId !== "string" || typeof si.scriptVersionId !== "string" || typeof si.scriptFingerprint !== "string")
    throw new CodedHttpError(400, "INVALID_QUOTE", "This quote is not valid; request a new quote");
  const current = await resolveApprovedScript(db, courseId, si.lessonId);
  if (current.scriptVersionId !== si.scriptVersionId || current.fingerprint !== si.scriptFingerprint) throw scriptChanged();
}

/** Structured classification by the typed error code (never by message text). */
const isCodedError = (err: unknown, code: string): boolean => err instanceof CodedHttpError && err.errorCode === code;

function uniqueTargets(err: unknown): string[] | null {
  if (!err || typeof err !== "object" || (err as { code?: unknown }).code !== "P2002") return null;
  const target = (err as { meta?: { target?: unknown } }).meta?.target;
  const list = Array.isArray(target) ? target : typeof target === "string" ? [target] : [];
  return list.map(String);
}

/** True only for a violation of the D6 partial unique index. Other unique violations are never reinterpreted. */
export function isActiveSlidePlanConflict(err: unknown): boolean {
  const t = uniqueTargets(err);
  if (!t) return false;
  if (t.includes("idempotencyKey") || t.includes("quoteId")) return false;
  const named = t.includes(ACTIVE_SLIDE_PLAN_JOB_INDEX) || t.includes("targetId");
  const message = (err as { message?: unknown }).message;
  return named || (t.length === 0 && typeof message === "string" && message.includes(ACTIVE_SLIDE_PLAN_JOB_INDEX));
}

const activeJobExists = () =>
  new CodedHttpError(
    409,
    SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE,
    "A slide plan is already being generated for this lesson",
  );

export interface CreateSlidePlanJobParams {
  workspaceId: string;
  userId: string;
  courseId: string;
  quote: PrismaGenerationQuote;
  /** The client's request id (CreateGenerationJobInput.idempotencyKey). It is only ever an input to the bound key. */
  clientRequestId: string;
}

type TxRunner = Pick<PrismaClient, "$transaction">;

/**
 * Creates the QUEUED slide_plan job. Caller (generation.service) has already verified course ownership, quote ownership
 * and expiry. Order: replay -> availability -> quote reuse -> script unchanged -> active job -> (transaction: lock + re-verify script,
 * reserve, create, ledger). Everything that can fail cheaply fails before credits are touched, and a failure inside the
 * transaction rolls the reservation back with it. A4-R3-4C.3.7B: availability, quote-reuse, script-changed, active-job
 * and insufficient-credit rejections first re-check for a committed same-effective-key winner (see `committedWinner`) and replay it.
 */
export async function createSlidePlanJob(
  db: PrismaClient,
  p: CreateSlidePlanJobParams,
): Promise<{ job: PrismaGenerationJob; replayed: boolean }> {
  const snap = parseQuoteSnapshot(p.quote);
  const effectiveKey = slidePlanBoundIdempotencyKey(snap.lessonId, snap.stageInput.scriptFingerprint, p.clientRequestId);
  const byKey = () =>
    db.generationJob.findUnique({
      where: {
        courseId_stage_idempotencyKey: {
          courseId: p.courseId,
          stage: SLIDE_PLAN_GENERATION_STAGE,
          idempotencyKey: effectiveKey,
        },
      },
    });

  // 1. Same logical request (same lesson, same script, same client id): return the original job, reserve nothing.
  const existing = await byKey();
  if (existing) return { job: existing, replayed: true };

  // A4-R3-4C.3.7B (D-C3.16/D-C3.17): the lookup above can miss a same-key request that commits a moment later. Every rejection
  // below that such a winner can itself cause first repeats THIS lookup (same effective key, same course/stage scope; never "any
  // active job of the lesson") and returns the committed job as a replay. It is one read, outside any transaction (so after
  // a rollback in the catch below), with no waiting, polling, retry or lock; with no committed winner the original error stands.
  const committedWinner = async (): Promise<{ job: PrismaGenerationJob; replayed: boolean } | null> => {
    const winner = await byKey();
    return winner ? { job: winner, replayed: true } : null;
  };

  // 1a. R3-4D.4 (Q2.2, AC8): a NEW job needs a V2 quote with a frozen execution mode. A historical V1 quote (or an unsupported or
  // mode-less one) can no longer create a job. This is a pure data-validity check placed AFTER the existing legitimate replay lookup (so a
  // replay of a legacy job still returns that job and writes nothing) and BEFORE availability, the quote-reuse read, every lock and every
  // reservation (so a refusal leaves nothing behind). Like the other rejections below it first repeats the scoped committed-winner lookup, so
  // a same-effective-key job that committed after the first lookup is still returned as a replay. Expiry, ownership, workspace/course and
  // request identity were already enforced by the caller and by parseQuoteSnapshot; the effective key above is unchanged.
  if (!isSlidePlanQuoteEligibleForNewJob(p.quote.costDriversJson)) {
    const winner = await committedWinner();
    if (winner) return winner;
    throw new CodedHttpError(400, "INVALID_QUOTE", "This quote is not valid; request a new quote");
  }

  // 1b. A4-R3-4C.3 (D-C3.5): a NEW job needs production availability, re-evaluated now (a quote never establishes it for
  // good). It sits after the replay lookup so an already-accepted request still returns its original job, and before every
  // write, reservation and lock so a refusal leaves nothing behind. The checks before it are read-only.
  try {
    assertSlidePlanProductionAvailable();
  } catch (e) {
    // D-C3.19: availability may be lost AFTER a same-key winner committed; that request is a replay, not a new job. A genuinely
    // new request (no committed winner) keeps the sanitized denial, and nothing is ever created while unavailable.
    if (isCodedError(e, SLIDE_PLAN_PUBLIC_ERRORS.UNAVAILABLE.code)) {
      const winner = await committedWinner();
      if (winner) return winner;
    }
    throw e;
  }

  // 2. A quote backs exactly one job.
  const consuming = await db.generationJob.findUnique({ where: { quoteId: p.quote.id } });
  if (consuming) {
    const winner = await committedWinner(); // the consumer may be this very request's winner
    if (winner) return winner;
    throw new HttpError(409, "This quote has already been used to create a job");
  }

  // 2a. F46 (D7): a genuinely NEW acceptance for an ARCHIVED course is refused (COURSE_ARCHIVED). This is the early, NON-authoritative read (it saves the later reads); the authoritative
  // decision is made below under the Course lock. It sits AFTER the replay lookup and the scoped committed-winner re-check, so an accepted request keeps replaying after archive.
  const early = await db.course.findFirst({ where: { id: p.courseId, workspaceId: p.workspaceId }, select: { archivedAt: true, status: true, language: true } });
  if (!early) throw new HttpError(404, "Course not found");
  if (isCourseArchived(early)) {
    const winner = await committedWinner();
    if (winner) return winner;
    throw archivedCourseError();
  }
  // R5.FIX2 (English only): a genuinely NEW acceptance for a course stored in another language is refused here, after the replay lookups (an accepted request keeps replaying) and, like the archive refusal above, before the script
  // verification, any lock and any reservation. The authoritative decision is repeated under the Course lock below.
  try {
    assertCourseLanguageSupported(early);
  } catch (e) {
    const winner = await committedWinner();
    if (winner) return winner;
    throw e;
  }

  // 3. The script must still be the one that was quoted.
  try {
    await verifyScriptUnchanged(db, p.courseId, snap);
  } catch (e) {
    if (isCodedError(e, SCRIPT_CHANGED_CODE)) {
      const winner = await committedWinner(); // D-C3.18: the accepted request keeps replaying after the script moved
      if (winner) return winner;
    }
    throw e;
  }

  // 4. D6 pre-check (friendly error). The partial unique index is the authority for concurrent requests.
  const active = await db.generationJob.findFirst({
    where: {
      stage: SLIDE_PLAN_GENERATION_STAGE,
      targetType: SLIDE_PLAN_TARGET_TYPE,
      targetId: snap.lessonId,
      status: { in: [...SLIDE_PLAN_ACTIVE_STATUSES] },
    },
    select: { id: true },
  });
  if (active) {
    const winner = await committedWinner();
    if (winner) return winner;
    throw activeJobExists();
  }

  try {
    const result = await (db as TxRunner).$transaction(async (tx) => {
      // F46 LOCK ORDER: Course (FOR NO KEY UPDATE, the lock archive / restore / script approval / outline and strategy writers take FIRST) -> ScriptVersion (SHARE) -> Lesson (SHARE) -> credit balance
      // -> job -> ledger. The Course lock is the first statement of the transaction, so this transaction holds nothing while it waits for it and cannot be one side of a cycle through it. Every
      // decision for a genuinely new request is made below, after the locked replay re-check, and before anything is reserved.
      await lockAndReadOwnedCourse(tx, p.workspaceId, p.courseId); // 404 when the course is gone; sets the transaction-local lock_timeout
      const course = await tx.course.findFirst({ where: { id: p.courseId, workspaceId: p.workspaceId }, select: { archivedAt: true, status: true, language: true } });
      if (!course) throw new HttpError(404, "Course not found");
      // Authoritative replay: a same-effective-key job that committed while this request waited for the lock is returned, nothing is reserved.
      const replay = await tx.generationJob.findUnique({
        where: { courseId_stage_idempotencyKey: { courseId: p.courseId, stage: SLIDE_PLAN_GENERATION_STAGE, idempotencyKey: effectiveKey } },
      });
      if (replay) return { job: replay, replayed: true as const };
      // A quote backs exactly one job (the unique index on quoteId stays the final authority).
      if (await tx.generationJob.findUnique({ where: { quoteId: p.quote.id } })) throw new HttpError(409, "This quote has already been used to create a job");
      // D7: authoritative archive guard, under the same lock archive and restore take.
      if (isCourseArchived(course)) throw archivedCourseError();
      assertCourseLanguageSupported(course); // R5.FIX2: authoritative English-only decision, under the Course lock and before any reservation
      // Lock order (same as the Slide Plan services after the Course lock): ScriptVersion, then Lesson, then credits. SHARE locks make a
      // concurrent script approval/staling wait until this job exists, so the quoted script cannot move underneath it.
      await tx.$queryRaw`SELECT "id" FROM "ScriptVersion" WHERE "id" = ${snap.stageInput.scriptVersionId} FOR SHARE`;
      await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${snap.lessonId} FOR SHARE`;
      await verifyScriptUnchanged(tx, p.courseId, snap);
      // D6 friendly pre-check, authoritative now (every acceptance holds the Course lock); the partial unique index remains the final authority.
      const activeNow = await tx.generationJob.findFirst({
        where: { stage: SLIDE_PLAN_GENERATION_STAGE, targetType: SLIDE_PLAN_TARGET_TYPE, targetId: snap.lessonId, status: { in: [...SLIDE_PLAN_ACTIVE_STATUSES] } },
        select: { id: true },
      });
      if (activeNow) throw activeJobExists();

      await reserveCredits(tx, p.workspaceId, p.quote.estimatedCredits);
      const { provider, model } = resolveSlidePlanProvider();
      const created = await tx.generationJob.create({
        data: {
          courseId: p.courseId,
          userId: p.userId,
          stage: SLIDE_PLAN_GENERATION_STAGE,
          quoteId: p.quote.id,
          idempotencyKey: effectiveKey,
          provider,
          model,
          // Immutable: copied from the quote once and never updated by any code path.
          inputSnapshot: p.quote.costDriversJson ?? undefined,
          targetType: SLIDE_PLAN_TARGET_TYPE,
          targetId: snap.lessonId,
          status: "QUEUED",
        },
      });
      await recordReserveEntry(tx, {
        workspaceId: p.workspaceId,
        amount: p.quote.estimatedCredits,
        jobId: created.id,
        quoteId: p.quote.id,
      });
      return { job: created, replayed: false as const };
    }, { ...INTAKE_TRANSACTION_OPTIONS });
    return result;
  } catch (err) {
    if (err instanceof InsufficientCreditsError) {
      // D-C3.23: a same-key winner may have taken the remaining credits after this request's pre-checks, so the reservation failed
      // before the insert (and before the unique-violation recovery below). The transaction has rolled back; one scoped lookup on
      // `db` decides: a committed same-effective-key job is a replay, otherwise the established 402 stands. No retry, no waiting.
      const winner = await committedWinner();
      if (winner) return winner;
      throw new HttpError(402, err.message);
    }
    // D-C3.18: the in-transaction script re-verification lost to a change after a same-key winner committed. The transaction has
    // already rolled back; this lookup runs on `db` (not `tx`) and the original SCRIPT_CHANGED stands without a committed winner.
    if (isCodedError(err, SCRIPT_CHANGED_CODE)) {
      const winner = await committedWinner();
      if (winner) return winner;
      throw err;
    }
    // A same-key racer can lose on either unique index; whichever PostgreSQL reports, it is a replay, not a conflict.
    if (uniqueTargets(err)) {
      const raced = await byKey();
      if (raced) return { job: raced, replayed: true };
    }
    if (isActiveSlidePlanConflict(err)) throw activeJobExists();
    if (uniqueTargets(err)?.includes("quoteId")) throw new HttpError(409, "This quote has already been used to create a job");
    // F46: a deliberate refusal decided UNDER the Course lock after the locked replay re-check (archive, consumed quote, active job, 404): final.
    if (err instanceof HttpError) throw err;
    // Anything else keeps the established Slide Plan contract: an unrelated failure is NEVER recovered as a replay (only the typed rejections above consult the scoped committed-winner lookup).
    // A Course lock timeout becomes the existing 503 INTAKE_BUSY (nothing was written); every other error is rethrown unchanged.
    throw mapIntakeDbError(err);
  }
}
