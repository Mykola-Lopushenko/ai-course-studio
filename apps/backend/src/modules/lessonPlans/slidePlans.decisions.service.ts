import type { PrismaClient, SlidePlanReviewDecision } from "@prisma/client";
import {
  slidePlanReviewDecisionSubmissionSchema,
  type SlidePlanReviewItemReadModel,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import {
  appendReviewDecision,
  SlidePlanPersistenceError,
  type SlidePlanPersistenceErrorCode,
} from "./slidePlanPersistence";
import {
  getSlidePlanVersion,
  type SlidePlanDecisionReadModel,
  type SlidePlanLessonContext,
  type SlidePlanVersionSummary,
} from "./slidePlans.service";

/**
 * P3B-2B.10C-A2d. INTERNAL semantic review DECISION service for persisted Slide Plan v2 review items. Not an HTTP
 * endpoint and not wired to any route. It records one reviewer verdict and reports the resulting state; it NEVER
 * approves a plan, withdraws approval, sets the lesson's approved-plan pointer, creates an Approval row, renders, or
 * touches billing. Approval is a separate, later, explicit service.
 *
 * AUTHENTICATION. `ctx.reviewerId` and `ctx.workspaceId` are supplied by the caller from the authenticated SESSION
 * (the controller resolves them the way the v1 controllers do). They are never read from the request body: the shared
 * submission schema is `.strict()`, so reviewer identity, timestamps, revisions, approval flags, script text and
 * authoritative fingerprints are all rejected. The reviewer must own the workspace; a mismatch is the same 404 as any
 * other ownership miss, so nothing is revealed about other users' courses or plans.
 *
 * OWNERSHIP. The read service's checks (course in workspace, lesson in course, plan in lesson and course) run before
 * anything is written and give identical 404s for "does not exist" and "belongs to someone else".
 *
 * RECORDING. Delegated entirely to `appendReviewDecision` (10B/A2b): plan row lock, replay check, A2b computed-stale
 * gate (transient script states block without flagging anything), snapshot-bound fingerprint, gap-free per-item
 * revision, server `decidedAt`, and database-enforced append-only history. Nothing of that is duplicated here.
 */

export type SlidePlanDecisionErrorCode = SlidePlanPersistenceErrorCode;

/** Domain error with a stable code and an HTTP status for a future controller. */
export class SlidePlanDecisionError extends HttpError {
  constructor(
    public code: SlidePlanDecisionErrorCode,
    message: string,
  ) {
    super(STATUS[code] ?? 409, message);
    this.name = "SlidePlanDecisionError";
  }
}

const STATUS: Partial<Record<SlidePlanDecisionErrorCode, number>> = {
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  UNKNOWN_REVIEW_ITEM: 404,
  RELATION_MISMATCH: 404,
  NOT_REVIEWABLE: 409,
  STALE_PLAN: 409,
  STALE_FINGERPRINT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  CONFLICT: 409,
};

export interface SlidePlanDecisionContext extends SlidePlanLessonContext {
  /** The authenticated session user. Never taken from a request body. */
  reviewerId: string;
}

export interface SlidePlanReviewProgress {
  total: number;
  open: number;
  approved: number;
  rejected: number;
  /** Items whose latest decision no longer matches the plan snapshot. */
  stale: number;
}

export interface SubmittedSlidePlanDecision {
  /** The persisted decision (the original one when `replayed`). */
  decision: SlidePlanDecisionReadModel;
  /** True when the same request id had already been recorded and nothing new was written. */
  replayed: boolean;
  /** Plan metadata with computed staleness. `reviewStatus` is the stored cache: this call never changes it. */
  plan: SlidePlanVersionSummary;
  /** The reviewed item with its updated server-computed resolution. */
  reviewItem: SlidePlanReviewItemReadModel;
  reviewProgress: SlidePlanReviewProgress;
}

const toDecisionReadModel = (d: SlidePlanReviewDecision): SlidePlanDecisionReadModel => ({
  id: d.id,
  reviewItemId: d.reviewItemId,
  itemFingerprint: d.itemFingerprint,
  revision: d.revision,
  decision: d.decision === "APPROVED" ? "approved" : "rejected",
  reviewerId: d.reviewerId,
  scriptVersionId: d.scriptVersionId,
  decidedAt: d.decidedAt.toISOString(),
});

/** Records one reviewer verdict on one review item of a persisted plan. */
export async function submitSlidePlanReviewDecision(
  ctx: SlidePlanDecisionContext,
  slidePlanVersionId: string,
  rawSubmission: unknown,
  db: PrismaClient = prisma,
): Promise<SubmittedSlidePlanDecision> {
  if (typeof ctx.reviewerId !== "string" || ctx.reviewerId.length === 0)
    throw new HttpError(401, "Authentication required");
  const parsed = slidePlanReviewDecisionSubmissionSchema.safeParse(rawSubmission);
  if (!parsed.success)
    throw new SlidePlanDecisionError(
      "INVALID_INPUT",
      parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "),
    );
  const submission = parsed.data;

  // The reviewer must own the workspace the course lives in (the database enforces this again on insert).
  const workspace = await db.workspace.findFirst({
    where: { id: ctx.workspaceId, ownerId: ctx.reviewerId },
    select: { id: true },
  });
  if (!workspace) throw new HttpError(404, "Course not found");

  // Ownership gate: identical 404s for missing and foreign courses, lessons and plans. Also yields the stored snapshot.
  const before = await getSlidePlanVersion(ctx, slidePlanVersionId, db);
  if (!before.reviewItems.some((i) => i.id === submission.reviewItemId))
    throw new SlidePlanDecisionError("UNKNOWN_REVIEW_ITEM", "that item is not part of this plan");

  let result;
  try {
    result = await appendReviewDecision(
      db,
      {
        slidePlanVersionId,
        reviewItemId: submission.reviewItemId,
        clientFingerprint: submission.fingerprint,
        decision: submission.decision,
        clientRequestId: submission.clientRequestId,
      },
      { reviewerId: ctx.reviewerId },
    );
  } catch (e) {
    if (e instanceof SlidePlanPersistenceError) throw new SlidePlanDecisionError(e.code, e.message);
    throw e;
  }

  const after = await getSlidePlanVersion(ctx, slidePlanVersionId, db);
  const reviewItem = after.reviewItems.find((i) => i.id === submission.reviewItemId);
  if (!reviewItem) throw new HttpError(500, "Stored review items are invalid");
  const count = (r: SlidePlanReviewItemReadModel["resolution"]) =>
    after.reviewItems.filter((i) => i.resolution === r).length;
  return {
    decision: toDecisionReadModel(result.decision),
    replayed: result.replayed,
    plan: after.plan,
    reviewItem,
    reviewProgress: {
      total: after.reviewItems.length,
      open: count("open"),
      approved: count("approved"),
      rejected: count("rejected"),
      stale: count("stale"),
    },
  };
}
