import { Prisma } from "@prisma/client";
import type {
  PrismaClient,
  SlidePlanReviewDecision,
  SlidePlanVersion,
  SlidePlanApprovalStatus,
} from "@prisma/client";
import { z } from "zod";
import {
  planReviewItemSchema,
  planValidationStateSchema,
  SLIDE_PLAN_VERSION,
  type PlanReviewDecision,
} from "@ai-course-builder/shared";
import {
  computeSlidePlanStaleness,
  shouldPersistStale,
  type ApprovedScriptState,
  type SlidePlanStaleness,
} from "./slidePlanStalePolicy";

/**
 * P3B-2B.10B. INTERNAL persistence utilities for Slide Plan v2 (Option B+). Not an application service:
 * no routes, no authentication, no rendering, no generation, nothing wired into any existing module.
 *
 * Service boundary (what a future caller MUST do, because this layer cannot know it):
 *  - Authenticate and authorise first (e.g. getOwnedCourse). `reviewerId` / `userId` arguments here are values the
 *    caller took from the SESSION; they are never read from a request body, and no function accepts an approval flag,
 *    timestamp or reviewer from a client payload.
 *  - Compute fingerprints and validation/approval state with the existing slide-plan facade and pass
 *    the results in. This module deliberately imports none of the slide-plan code (isolation guard), so it cannot recompute
 *    them; `createSlidePlanVersion` only checks their SHAPE and cross-consistency.
 *  - Call evaluatePlanApproval over `loadDecisionsForEvaluator` and persist the result with `recordApprovalEvaluation`.
 *
 * What the DATABASE enforces regardless of this code is listed in the 20261115000000 migration (triggers/CHECKs).
 */

export type SlidePlanPersistenceErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "RELATION_MISMATCH"
  | "NOT_REVIEWABLE"
  | "STALE_PLAN"
  | "UNKNOWN_REVIEW_ITEM"
  | "STALE_FINGERPRINT"
  | "IDEMPOTENCY_CONFLICT"
  | "CONFLICT";

export class SlidePlanPersistenceError extends Error {
  constructor(
    readonly code: SlidePlanPersistenceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SlidePlanPersistenceError";
  }
}

type Db = PrismaClient | Prisma.TransactionClient;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Server-side input for a new plan version. There is deliberately NO approvedAt / isStale / APPROVED here: a plan is
 * born unapproved and fresh and can never inherit an earlier plan's approval.
 */
export const createSlidePlanVersionInputSchema = z
  .object({
    lessonId: z.string().min(1),
    courseId: z.string().min(1),
    scriptVersionId: z.string().min(1),
    generationJobId: z.string().min(1).optional(),
    sourceType: z.enum(["AI_GENERATED", "OFFLINE_IMPORT", "MOCK"]),
    planJson: z.unknown().refine((v) => v !== undefined && v !== null, "planJson is required"),
    planFingerprint: hex64,
    scriptFingerprint: hex64,
    planSchemaVersion: z.literal(SLIDE_PLAN_VERSION),
    promptVersion: z.string().min(1).optional(),
    validationState: planValidationStateSchema,
    validationDiagnostics: z.unknown(),
    reviewItems: z.array(planReviewItemSchema),
    approvalStatus: z.enum([
      "BLOCKED_FAIL",
      "BLOCKED_INCONCLUSIVE",
      "BLOCKED_INCONSISTENT",
      "PENDING_REVIEW",
    ]),
  })
  .strict()
  .superRefine((v, ctx) => {
    const expected =
      v.validationState === "FAIL"
        ? "BLOCKED_FAIL"
        : v.validationState === "INCONCLUSIVE"
          ? "BLOCKED_INCONCLUSIVE"
          : null;
    if (expected && v.approvalStatus !== expected)
      ctx.addIssue({ code: "custom", path: ["approvalStatus"], message: `must be ${expected}` });
    if (
      !expected &&
      (v.approvalStatus === "BLOCKED_FAIL" || v.approvalStatus === "BLOCKED_INCONCLUSIVE")
    )
      ctx.addIssue({
        code: "custom",
        path: ["approvalStatus"],
        message: "inconsistent with validationState",
      });
    const ids = v.reviewItems.map((i) => i.id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({
        code: "custom",
        path: ["reviewItems"],
        message: "review item ids must be unique",
      });
  });
export type CreateSlidePlanVersionInput = z.input<typeof createSlidePlanVersionInputSchema>;

const asJson = (v: unknown): Prisma.InputJsonValue => v as Prisma.InputJsonValue;

/**
 * Creates the next plan version of a lesson INSIDE a caller-owned transaction: validates relations, allocates the
 * number (the counter UPDATE takes the lesson row lock) and inserts. Lets a service lock and re-read the approved script
 * in the same transaction as the insert. Throws CONFLICT on a unique-key race; the caller owns commit/rollback.
 */
export async function createSlidePlanVersionIn(
  tx: Prisma.TransactionClient,
  rawInput: unknown,
): Promise<SlidePlanVersion> {
  const parsed = createSlidePlanVersionInputSchema.safeParse(rawInput);
  if (!parsed.success)
    throw new SlidePlanPersistenceError(
      "INVALID_INPUT",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  const input = parsed.data;
  try {
    return await insertSlidePlanVersion(tx, input);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")
      throw new SlidePlanPersistenceError(
        "CONFLICT",
        "a plan already exists for that generation job or version",
      );
    throw e;
  }
}

/**
 * Creates the next plan version of a lesson: validates relations, allocates the number, inserts, all in one transaction.
 *
 * F70 (D62 / D64): this OWN-TRANSACTION entry does NOT take the Course FOR KEY SHARE gate first (its Lesson row lock precedes the Course FK check of the insert), so it must never gain a
 * production caller. It has none today (tests only); tests/slidePlanPublication.lockGuard.f70.test.ts fails if a production call site or reference appears. A production path creates plans
 * through persistSlidePlanStageResult[In] (worker / standalone) or the dev-fixture createInTransaction, both Course-first.
 */
export async function createSlidePlanVersion(
  prisma: PrismaClient,
  rawInput: unknown,
): Promise<SlidePlanVersion> {
  const parsed = createSlidePlanVersionInputSchema.safeParse(rawInput);
  if (!parsed.success)
    throw new SlidePlanPersistenceError(
      "INVALID_INPUT",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  const input = parsed.data;
  try {
    return await prisma.$transaction((tx) => insertSlidePlanVersion(tx, input));
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")
      throw new SlidePlanPersistenceError(
        "CONFLICT",
        "a plan already exists for that generation job or version",
      );
    throw e;
  }
}

async function insertSlidePlanVersion(
  tx: Prisma.TransactionClient,
  input: z.output<typeof createSlidePlanVersionInputSchema>,
): Promise<SlidePlanVersion> {
  const lesson = await tx.lesson.findUnique({
    where: { id: input.lessonId },
    select: { id: true, courseId: true },
  });
  if (!lesson) throw new SlidePlanPersistenceError("NOT_FOUND", "lesson not found");
  if (lesson.courseId !== input.courseId)
    throw new SlidePlanPersistenceError(
      "RELATION_MISMATCH",
      "lesson does not belong to that course",
    );
  const script = await tx.scriptVersion.findUnique({
    where: { id: input.scriptVersionId },
    select: { lessonId: true },
  });
  if (!script) throw new SlidePlanPersistenceError("NOT_FOUND", "script version not found");
  if (script.lessonId !== input.lessonId)
    throw new SlidePlanPersistenceError(
      "RELATION_MISMATCH",
      "script version belongs to another lesson",
    );
  if (input.generationJobId) {
    const job = await tx.generationJob.findUnique({
      where: { id: input.generationJobId },
      select: { courseId: true },
    });
    if (!job || job.courseId !== input.courseId)
      throw new SlidePlanPersistenceError(
        "RELATION_MISMATCH",
        "generation job is not part of that course",
      );
  }
  // Atomic allocation: the UPDATE takes the lesson row lock, so concurrent creators get distinct numbers and a
  // number is never reused (same technique as Lesson.lastScriptVersionNumber).
  const bumped = await tx.lesson.update({
    where: { id: input.lessonId },
    data: { lastSlidePlanVersionNumber: { increment: 1 } },
    select: { lastSlidePlanVersionNumber: true },
  });
  return tx.slidePlanVersion.create({
    data: {
      lessonId: input.lessonId,
      courseId: input.courseId,
      scriptVersionId: input.scriptVersionId,
      version: bumped.lastSlidePlanVersionNumber,
      generationJobId: input.generationJobId ?? null,
      sourceType: input.sourceType,
      planJson: asJson(input.planJson),
      planFingerprint: input.planFingerprint,
      scriptFingerprint: input.scriptFingerprint,
      planSchemaVersion: input.planSchemaVersion,
      promptVersion: input.promptVersion ?? null,
      validationState: input.validationState,
      validationDiagnosticsJson: asJson(input.validationDiagnostics ?? null),
      reviewItemsJson: asJson(input.reviewItems),
      approvalStatus: input.approvalStatus,
    },
  });
}

/** Reads a plan with its append-only decisions (by item, then revision) and renders (oldest first). */
export function getSlidePlanVersionWithHistory(db: Db, slidePlanVersionId: string) {
  return db.slidePlanVersion.findUnique({
    where: { id: slidePlanVersionId },
    include: {
      decisions: { orderBy: [{ reviewItemId: "asc" }, { revision: "asc" }] },
      renders: { orderBy: { createdAt: "asc" } },
    },
  });
}

/**
 * COMPUTED staleness of one plan against its lesson's CURRENT approved script (policy: slidePlanStalePolicy.ts).
 * This is the gate for reviewing and approving: unlike the stored flag it also blocks a plan whose lesson has no
 * approved script right now, or whose script is not approved at the moment, without persisting anything.
 */
async function computePlanStalenessIn(
  db: Db,
  plan: { lessonId: string; scriptVersionId: string; isStale: boolean; staleAt: Date | null },
): Promise<SlidePlanStaleness> {
  const lesson = await db.lesson.findUnique({
    where: { id: plan.lessonId },
    select: { approvedScriptVersionId: true },
  });
  const script = await db.scriptVersion.findUnique({
    where: { id: plan.scriptVersionId },
    select: { id: true, status: true },
  });
  const state: ApprovedScriptState = {
    approvedScriptVersionId: lesson?.approvedScriptVersionId ?? null,
    scriptStatusById: new Map(script ? [[script.id, script.status as string]] : []),
  };
  return computeSlidePlanStaleness(plan, state);
}

/** Row lock on the plan: serialises concurrent decisions (and decisions vs. staling/approval writes) on one plan. */
async function lockPlanRow(tx: Prisma.TransactionClient, planId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "SlidePlanVersion" WHERE "id" = ${planId} FOR UPDATE`;
}

/**
 * Client-originated part of a decision. `.strict()`: reviewerId, timestamps, script version and any approval flag are
 * rejected. `clientFingerprint` is a concurrency token, compared with the plan's own stored snapshot.
 */
export const appendReviewDecisionInputSchema = z
  .object({
    slidePlanVersionId: z.string().min(1),
    reviewItemId: z.string().min(1),
    clientFingerprint: hex64,
    decision: z.enum(["approved", "rejected"]),
    clientRequestId: z.string().trim().min(1).max(128),
  })
  .strict();

export interface AppendDecisionResult {
  decision: SlidePlanReviewDecision;
  /** True when the same (plan, reviewer, clientRequestId) had already been recorded and nothing new was written. */
  replayed: boolean;
}

const MAX_ATTEMPTS = 4;

/** True only for the two concurrent-ordering failures; any other database error is NOT a race and is not retried. */
export function isRevisionRace(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return true;
  return (
    e instanceof Error &&
    !(e instanceof SlidePlanPersistenceError) &&
    /SlidePlanReviewDecision: revision must be \d+, got \d+/.test(e.message)
  );
}

/**
 * Appends one reviewer decision. `reviewer.reviewerId` MUST be the authenticated session user. The stored fingerprint
 * is copied from the plan's own review-item snapshot, the script version from the plan, the revision allocated here
 * (previous + 1) and `decidedAt` assigned by the database trigger; none of these come from the client.
 */
export async function appendReviewDecision(
  prisma: PrismaClient,
  rawInput: unknown,
  reviewer: { reviewerId: string },
): Promise<AppendDecisionResult> {
  const parsed = appendReviewDecisionInputSchema.safeParse(rawInput);
  if (!parsed.success)
    throw new SlidePlanPersistenceError(
      "INVALID_INPUT",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  if (!reviewer.reviewerId)
    throw new SlidePlanPersistenceError("INVALID_INPUT", "an authenticated reviewer is required");
  const input = parsed.data;
  const value = input.decision === "approved" ? "APPROVED" : "REJECTED";

  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        // Serialise every decision on this plan BEFORE reading it: a concurrent writer waits here, then re-reads the
        // committed history (replay check, last revision) instead of racing the revision allocation.
        await lockPlanRow(tx, input.slidePlanVersionId);
        const plan = await tx.slidePlanVersion.findUnique({
          where: { id: input.slidePlanVersionId },
          select: {
            id: true,
            lessonId: true,
            staleAt: true,
            scriptVersionId: true,
            validationState: true,
            isStale: true,
            approvalStatus: true,
            reviewItemsJson: true,
          },
        });
        if (!plan) throw new SlidePlanPersistenceError("NOT_FOUND", "slide plan version not found");

        const replay = await tx.slidePlanReviewDecision.findFirst({
          where: {
            slidePlanVersionId: plan.id,
            reviewerId: reviewer.reviewerId,
            clientRequestId: input.clientRequestId,
          },
        });
        if (replay) {
          if (replay.reviewItemId === input.reviewItemId && replay.decision === value)
            return { decision: replay, replayed: true };
          throw new SlidePlanPersistenceError(
            "IDEMPOTENCY_CONFLICT",
            "that request id was already used for a different decision",
          );
        }

        // A3a: an approved plan is frozen. Checked HERE, under the plan row lock and after the replay check, so (a) an
        // already persisted decision still replays, and (b) it is serialised against approval, which takes the same
        // plan lock before it writes APPROVED: either the decision commits first and approval evaluates it, or approval
        // commits first and this read sees APPROVED. A late decision can therefore never sit behind an approval.
        if (plan.approvalStatus === "APPROVED")
          throw new SlidePlanPersistenceError(
            "NOT_REVIEWABLE",
            "the plan is already approved and takes no further decisions",
          );
        if (plan.validationState !== "NEEDS_HUMAN_REVIEW")
          throw new SlidePlanPersistenceError(
            "NOT_REVIEWABLE",
            `a ${plan.validationState} plan takes no decisions`,
          );
        const staleness = await computePlanStalenessIn(tx, plan);
        if (staleness.isStale)
          throw new SlidePlanPersistenceError(
            "STALE_PLAN",
            `the plan is not current (${staleness.reasons.join(", ")})`,
          );
        const items = z.array(planReviewItemSchema).safeParse(plan.reviewItemsJson);
        const item = items.success
          ? items.data.find((i) => i.id === input.reviewItemId)
          : undefined;
        if (!item)
          throw new SlidePlanPersistenceError(
            "UNKNOWN_REVIEW_ITEM",
            "that item is not part of this plan",
          );
        if (item.fingerprint !== input.clientFingerprint)
          throw new SlidePlanPersistenceError(
            "STALE_FINGERPRINT",
            "the reviewed content changed; reload the item before deciding",
          );

        const last = await tx.slidePlanReviewDecision.findFirst({
          where: { slidePlanVersionId: plan.id, reviewItemId: item.id },
          orderBy: { revision: "desc" },
          select: { revision: true },
        });
        const created = await tx.slidePlanReviewDecision.create({
          data: {
            slidePlanVersionId: plan.id,
            reviewItemId: item.id,
            itemFingerprint: item.fingerprint,
            revision: (last?.revision ?? 0) + 1,
            decision: value,
            reviewerId: reviewer.reviewerId,
            scriptVersionId: plan.scriptVersionId,
            clientRequestId: input.clientRequestId,
          },
        });
        return { decision: created, replayed: false };
      });
    } catch (e) {
      // The plan row lock above serialises writers, so a race should not surface. Defence in depth, narrowly
      // classified: a unique-key race (P2002) or the database's own "revision must be N" ordering check. Retry in a NEW
      // transaction, which then replays the winner (same request id) or takes the next revision. Nothing else retries.
      const raced = isRevisionRace(e);
      if (raced && attempt < MAX_ATTEMPTS) continue;
      if (raced)
        throw new SlidePlanPersistenceError(
          "CONFLICT",
          "concurrent decision conflict; please retry",
        );
      throw e;
    }
  }
}

type DecisionRow = Pick<
  SlidePlanReviewDecision,
  "reviewItemId" | "itemFingerprint" | "decision" | "reviewerId" | "decidedAt" | "scriptVersionId"
>;

/** Pure mapping to the evaluator's decision shape. Every historical row is passed; the evaluator picks the latest. */
export function toEvaluatorDecisions(rows: readonly DecisionRow[]): PlanReviewDecision[] {
  return rows.map((r) => ({
    reviewItemId: r.reviewItemId,
    fingerprint: r.itemFingerprint,
    decision: r.decision === "APPROVED" ? "approved" : "rejected",
    reviewerId: r.reviewerId,
    decidedAt: r.decidedAt.toISOString(),
    scriptVersionId: r.scriptVersionId,
  }));
}

/** Loads a plan's stored decisions in evaluator shape, ordered by (item, revision). */
export async function loadDecisionsForEvaluator(
  db: Db,
  slidePlanVersionId: string,
): Promise<PlanReviewDecision[]> {
  const rows = await db.slidePlanReviewDecision.findMany({
    where: { slidePlanVersionId },
    orderBy: [{ reviewItemId: "asc" }, { revision: "asc" }],
  });
  return toEvaluatorDecisions(rows);
}

/**
 * Persists the cached approval status after the SERVER ran evaluatePlanApproval. `status` is the evaluator's output,
 * never a client value. Leaving APPROVED first releases the lesson's pointer (the database refuses to withdraw
 * approval from a plan a lesson still points at).
 */
export async function recordApprovalEvaluation(
  prisma: PrismaClient,
  slidePlanVersionId: string,
  status: SlidePlanApprovalStatus,
): Promise<SlidePlanVersion> {
  return prisma.$transaction((tx) => recordApprovalEvaluationIn(tx, slidePlanVersionId, status));
}

/**
 * Same as `recordApprovalEvaluation`, INSIDE a caller-owned transaction, so a service can lock, evaluate, persist the
 * status, set the lesson pointer and write its audit record atomically. The computed-staleness gate runs here too.
 */
export async function recordApprovalEvaluationIn(
  tx: Prisma.TransactionClient,
  slidePlanVersionId: string,
  status: SlidePlanApprovalStatus,
): Promise<SlidePlanVersion> {
  const plan = await tx.slidePlanVersion.findUnique({ where: { id: slidePlanVersionId } });
  if (!plan) throw new SlidePlanPersistenceError("NOT_FOUND", "slide plan version not found");
  if (
    status === "APPROVED" &&
    (plan.isStale ||
      (plan.validationState !== "NEEDS_HUMAN_REVIEW" && plan.validationState !== "PASS"))
  )
    throw new SlidePlanPersistenceError("NOT_REVIEWABLE", "this plan cannot be approved");
  if (status === "APPROVED") {
    const staleness = await computePlanStalenessIn(tx, plan);
    if (staleness.isStale)
      throw new SlidePlanPersistenceError(
        "STALE_PLAN",
        `the plan is not current (${staleness.reasons.join(", ")})`,
      );
  }
  if (plan.approvalStatus === "APPROVED" && status !== "APPROVED")
    await tx.lesson.updateMany({
      where: { approvedSlidePlanVersionId: plan.id },
      data: { approvedSlidePlanVersionId: null },
    });
  return tx.slidePlanVersion.update({
    where: { id: plan.id },
    data: {
      approvalStatus: status,
      approvedAt: status === "APPROVED" ? (plan.approvedAt ?? new Date()) : null,
    },
  });
}

export type ApprovedPlanPointerState =
  | { state: "NONE" }
  | { state: "CURRENT"; plan: SlidePlanVersion }
  | { state: "INVALID"; plan: SlidePlanVersion | null; reason: string };

/** Identifies the lesson's approved-plan pointer and whether it is still valid. Read-only; never repairs anything. */
export async function getApprovedSlidePlanPointer(
  db: Db,
  lessonId: string,
): Promise<ApprovedPlanPointerState> {
  const lesson = await db.lesson.findUnique({
    where: { id: lessonId },
    select: { approvedSlidePlanVersionId: true, approvedScriptVersionId: true },
  });
  if (!lesson?.approvedSlidePlanVersionId) return { state: "NONE" };
  const plan = await db.slidePlanVersion.findUnique({
    where: { id: lesson.approvedSlidePlanVersionId },
  });
  if (!plan) return { state: "INVALID", plan: null, reason: "pointer target is missing" };
  if (plan.lessonId !== lessonId)
    return { state: "INVALID", plan, reason: "plan belongs to another lesson" };
  if (plan.approvalStatus !== "APPROVED")
    return { state: "INVALID", plan, reason: "plan is not approved" };
  if (plan.isStale) return { state: "INVALID", plan, reason: "plan is stale" };
  if (plan.scriptVersionId !== lesson.approvedScriptVersionId)
    return {
      state: "INVALID",
      plan,
      reason: "plan was built from a script that is no longer the approved script",
    };
  return { state: "CURRENT", plan };
}

/**
 * Plans that should now be flagged TERMINALLY stale (policy: slidePlanStalePolicy.ts): not yet flagged, with an
 * irreversible reason (the lesson's approved script is a different version, or the plan's script is STALE). A lesson
 * with no approved script, or a script that is merely not approved at the moment, is transient: such plans are
 * blocked from review/approval by the computed gate but are NOT returned here. Read-only.
 */
export async function findStaleSlidePlanVersions(
  db: Db,
  lessonId: string,
): Promise<SlidePlanVersion[]> {
  const lesson = await db.lesson.findUnique({
    where: { id: lessonId },
    select: { approvedScriptVersionId: true },
  });
  if (!lesson) throw new SlidePlanPersistenceError("NOT_FOUND", "lesson not found");
  const plans = await db.slidePlanVersion.findMany({
    where: { lessonId, isStale: false },
    orderBy: { version: "asc" },
  });
  const ids = [...new Set(plans.map((p) => p.scriptVersionId))];
  const scripts = ids.length
    ? await db.scriptVersion.findMany({
        where: { id: { in: ids } },
        select: { id: true, status: true },
      })
    : [];
  const state: ApprovedScriptState = {
    approvedScriptVersionId: lesson.approvedScriptVersionId,
    scriptStatusById: new Map(scripts.map((x) => [x.id, x.status as string])),
  };
  return plans.filter((p) => shouldPersistStale(computeSlidePlanStaleness(p, state)));
}

/**
 * Same shape as staleSlideDecksForScriptVersions (not wired in): flags plans built from the given script versions as
 * TERMINALLY stale. Callers pass only versions that were superseded as the lesson's approved script or became STALE
 * (never a script that is merely not approved for now). A formerly APPROVED plan drops to PENDING_REVIEW, and its lesson pointer is released first.
 * Existing decisions are kept untouched; a new plan never inherits them.
 */
export async function markSlidePlanVersionsStale(
  tx: Prisma.TransactionClient,
  courseId: string,
  scriptVersionIds: readonly string[],
): Promise<string[]> {
  if (scriptVersionIds.length === 0) return [];
  const plans = await tx.slidePlanVersion.findMany({
    where: { courseId, isStale: false, scriptVersionId: { in: [...scriptVersionIds] } },
    select: { id: true, approvalStatus: true },
  });
  if (plans.length === 0) return [];
  await tx.lesson.updateMany({
    where: { approvedSlidePlanVersionId: { in: plans.map((p) => p.id) } },
    data: { approvedSlidePlanVersionId: null },
  });
  const now = new Date();
  for (const p of plans)
    await tx.slidePlanVersion.update({
      where: { id: p.id },
      data: {
        isStale: true,
        staleAt: now,
        ...(p.approvalStatus === "APPROVED"
          ? { approvalStatus: "PENDING_REVIEW", approvedAt: null }
          : {}),
      },
    });
  return plans.map((p) => p.id);
}
