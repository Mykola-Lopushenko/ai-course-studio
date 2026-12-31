import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import {
  evaluateAssembledPlanApproval,
  fingerprintPlan,
  fingerprintScript,
} from "../../lib/slides/slidePlanFacade";
import {
  loadDecisionsForEvaluator,
  recordApprovalEvaluationIn,
  SlidePlanPersistenceError,
} from "./slidePlanPersistence";
import { isSourceApprovable, MOCK_PLAN_PRODUCTION_MESSAGE } from "./slidePlanSourcePolicy";
import { computeSlidePlanStaleness } from "./slidePlanStalePolicy";
import {
  getSlidePlanVersion,
  type ApprovedSlidePlanPointerView,
  type SlidePlanLessonContext,
  type SlidePlanVersionSummary,
} from "./slidePlans.service";
import { buildApprovedScriptInput, SlidePlanCreationError } from "./slidePlans.write.service";

/**
 * P3B-2B.10C-A2e. INTERNAL Slide Plan v2 APPROVAL service. Not an HTTP endpoint, not wired to any route.
 *
 * Approval is only ever the result of this one explicit call. Creating a plan, validating it, recording review
 * decisions or a PASS evaluation never approve anything. The service does not render, bill, call providers, withdraw
 * approval or waive anything.
 *
 * AUTHENTICATION. `ctx.approverId` and `ctx.workspaceId` come from the authenticated session (never the request body:
 * the request schema is `.strict()` and carries only an optional comment). The approver must own the workspace.
 * Missing and foreign courses, lessons and plans give identical 404s.
 *
 * AUTHORITATIVE EVALUATION. Nothing client-supplied or cached is trusted. Inside the transaction it loads the immutable
 * stored plan and the stored script, checks both content fingerprints against what was persisted at creation, loads
 * the trusted decisions and runs the production evaluator through the facade, which re-validates the plan against the
 * script. FAIL / INCONCLUSIVE / unresolved / rejected / stale-decision / inconsistent results are refused (the cached
 * `approvalStatus` is not consulted). A PASS plan with zero review items is approvable, but only through this explicit
 * call.
 *
 * TRANSACTION AND LOCKING (one interactive transaction per attempt; same lock order as v1 script approval, which
 * updates the ScriptVersion row and then the Lesson row, and as the creation service):
 *   1. cheap unlocked ownership checks (nothing foreign is ever locked)
 *   2. SELECT ... FOR SHARE on the lesson's approved ScriptVersion row  -> a concurrent STALE / re-approval waits
 *   3. SELECT ... FOR UPDATE on the Lesson row                          -> a concurrent script approval waits
 *   4. SELECT ... FOR UPDATE on the plan row                            -> concurrent decisions / approvals serialise
 *   5. re-read the pointer under the locks (moved => bounded retry), recompute staleness, evaluate, then write the plan
 *      status (recordApprovalEvaluationIn), the lesson pointer and the Approval audit row, all in the same transaction.
 * A script approval that commits AFTER this one makes the plan stale by supersession, exactly as for any plan.
 *
 * AUDIT RECORD. The existing generic `Approval` table ("user, timestamp, artifact version, optional comment"
 * record, already used by outline approval) gets one row per approval action: entityType "SlidePlanVersion", the plan id
 * as entity and version, the approver, decision "approved", the optional comment; the timestamp is the database's.
 * Rows are only ever inserted. (The table has no database-level append-only trigger: that guarantee is by convention.)
 *
 * IDEMPOTENCY. Approving a plan that is already APPROVED and is the lesson's pointer target writes nothing and returns
 * `alreadyApproved: true`. Concurrent approvals serialise on the locks above, so exactly one writes.
 */

export type SlidePlanApprovalErrorCode =
  | "INVALID_INPUT"
  | "STALE_PLAN"
  | "NOT_APPROVABLE"
  | "NOT_REVIEWABLE"
  | "PLAN_INTEGRITY"
  | "SCRIPT_INVALID"
  | "SCRIPT_CHANGED";

export class SlidePlanApprovalError extends HttpError {
  constructor(
    public code: SlidePlanApprovalErrorCode,
    message: string,
    /** For NOT_APPROVABLE: the evaluator's verdict (open / rejected / stale items), for the caller to show. */
    public evaluation?: ApprovalEvaluation,
  ) {
    super(code === "INVALID_INPUT" ? 400 : 409, message);
    this.name = "SlidePlanApprovalError";
  }
}

type ApprovalEvaluation = ReturnType<typeof evaluateAssembledPlanApproval>;

/** The whole client-controlled part of an approval request. */
export const slidePlanApprovalRequestSchema = z
  .object({ comment: z.string().trim().min(1).max(1000).optional() })
  .strict();
export type SlidePlanApprovalRequest = z.input<typeof slidePlanApprovalRequestSchema>;

export interface SlidePlanApprovalContext extends SlidePlanLessonContext {
  /** The authenticated session user. Never taken from a request body. */
  approverId: string;
}

export interface SlidePlanApprovalRecord {
  approverId: string;
  approvedAt: string;
  comment: string | null;
}

export interface ApprovedSlidePlan {
  /** Plan metadata with computed staleness; `reviewStatus` is "APPROVED". */
  plan: SlidePlanVersionSummary;
  /** True when the plan was already approved and current: nothing was written. */
  alreadyApproved: boolean;
  /** Who approved, when and with what comment (the latest approval record for this plan). */
  approval: SlidePlanApprovalRecord;
  approvedPointer: ApprovedSlidePlanPointerView;
  evaluation: { status: ApprovalEvaluation["status"]; approvable: boolean };
}

const MAX_ATTEMPTS = 3;
const ENTITY_TYPE = "SlidePlanVersion";

const toRecord = (a: {
  userId: string;
  createdAt: Date;
  comment: string | null;
}): SlidePlanApprovalRecord => ({
  approverId: a.userId,
  approvedAt: a.createdAt.toISOString(),
  comment: a.comment,
});

/** Explicitly approves one persisted plan, if and only if the authoritative evaluation says it is approvable. */
export async function approveSlidePlanVersion(
  ctx: SlidePlanApprovalContext,
  slidePlanVersionId: string,
  rawRequest: SlidePlanApprovalRequest = {},
  db: PrismaClient = prisma,
): Promise<ApprovedSlidePlan> {
  if (typeof ctx.approverId !== "string" || ctx.approverId.length === 0)
    throw new HttpError(401, "Authentication required");
  const parsed = slidePlanApprovalRequestSchema.safeParse(rawRequest ?? {});
  if (!parsed.success)
    throw new SlidePlanApprovalError(
      "INVALID_INPUT",
      parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "),
    );

  let done: Awaited<ReturnType<typeof approveInTransaction>> | undefined;
  for (let attempt = 1; !done; attempt++) {
    try {
      done = await db.$transaction((tx) =>
        approveInTransaction(tx, ctx, slidePlanVersionId, parsed.data.comment),
      );
    } catch (e) {
      if (
        e instanceof SlidePlanApprovalError &&
        e.code === "SCRIPT_CHANGED" &&
        attempt < MAX_ATTEMPTS
      )
        continue; // the approved script moved while we waited for the lock: re-resolve in a new transaction
      throw e;
    }
  }

  // Read-only view of the committed result through the established read models.
  const view = await getSlidePlanVersion(ctx, slidePlanVersionId, db);
  return {
    plan: view.plan,
    alreadyApproved: done.alreadyApproved,
    approval: done.approval,
    approvedPointer: view.approvedPointer,
    evaluation: done.evaluation,
  };
}

async function approveInTransaction(
  tx: Prisma.TransactionClient,
  ctx: SlidePlanApprovalContext,
  planId: string,
  comment: string | undefined,
) {
  // 1. Ownership (identical 404s). Nothing is locked until the plan is known to belong to this lesson.
  const workspace = await tx.workspace.findFirst({
    where: { id: ctx.workspaceId, ownerId: ctx.approverId },
    select: { id: true },
  });
  const course = workspace
    ? await tx.course.findFirst({ where: { id: ctx.courseId, workspaceId: ctx.workspaceId } })
    : null;
  if (!course) throw new HttpError(404, "Course not found");
  const lessonRow = await tx.lesson.findUnique({ where: { id: ctx.lessonId } });
  if (!lessonRow || lessonRow.courseId !== ctx.courseId)
    throw new HttpError(404, "Lesson not found");
  const owned = await tx.slidePlanVersion.findUnique({
    where: { id: planId },
    select: { id: true, lessonId: true, courseId: true },
  });
  if (!owned || owned.lessonId !== ctx.lessonId || owned.courseId !== ctx.courseId)
    throw new HttpError(404, "Slide plan version not found");

  // 2-4. Locks, in v1's order (script, then lesson), then the plan.
  const pointerId = lessonRow.approvedScriptVersionId;
  if (pointerId)
    await tx.$queryRaw`SELECT "id" FROM "ScriptVersion" WHERE "id" = ${pointerId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${ctx.lessonId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "SlidePlanVersion" WHERE "id" = ${planId} FOR UPDATE`;

  // 5. Everything below is read under the locks.
  const lesson = await tx.lesson.findUnique({ where: { id: ctx.lessonId } });
  if (!lesson || lesson.approvedScriptVersionId !== pointerId)
    throw new SlidePlanApprovalError("SCRIPT_CHANGED", "the approved script changed; retry");
  const plan = await tx.slidePlanVersion.findUnique({ where: { id: planId } });
  if (!plan) throw new HttpError(404, "Slide plan version not found");
  const script = await tx.scriptVersion.findUnique({
    where: { id: plan.scriptVersionId },
    select: { id: true, lessonId: true, courseId: true, status: true, contentJson: true },
  });

  // A3a: production never approves a MOCK (development fixture) plan. Checked before everything else about the plan.
  if (!isSourceApprovable(plan.sourceType))
    throw new SlidePlanApprovalError("NOT_APPROVABLE", MOCK_PLAN_PRODUCTION_MESSAGE);

  // Stale policy (A2b): any reason, including a transient one, blocks approval. Nothing is flagged here.
  const staleness = computeSlidePlanStaleness(plan, {
    approvedScriptVersionId: pointerId,
    scriptStatusById: new Map(script ? [[script.id, script.status as string]] : []),
  });
  if (staleness.isStale)
    throw new SlidePlanApprovalError(
      "STALE_PLAN",
      `the plan is not current (${staleness.reasons.join(", ")})`,
    );
  if (!script || script.lessonId !== ctx.lessonId || script.courseId !== ctx.courseId)
    throw new SlidePlanApprovalError(
      "SCRIPT_INVALID",
      "the plan's script is not part of this lesson",
    );

  // Idempotent repeat: already approved and already the lesson's approved plan.
  if (plan.approvalStatus === "APPROVED" && lesson.approvedSlidePlanVersionId === plan.id) {
    const latest = await tx.approval.findFirst({
      where: { entityType: ENTITY_TYPE, entityId: plan.id },
      orderBy: { createdAt: "desc" },
    });
    return {
      alreadyApproved: true,
      approval: latest
        ? toRecord(latest)
        : {
            approverId: ctx.approverId,
            approvedAt: (plan.approvedAt ?? new Date()).toISOString(),
            comment: null,
          },
      evaluation: { status: "APPROVED" as const, approvable: true },
    };
  }

  // Authoritative evaluation from stored, immutable inputs.
  let scriptInput;
  try {
    scriptInput = buildApprovedScriptInput(script.id, script.contentJson);
  } catch (e) {
    if (e instanceof SlidePlanCreationError)
      throw new SlidePlanApprovalError("SCRIPT_INVALID", e.message);
    throw e;
  }
  if (fingerprintPlan(plan.planJson) !== plan.planFingerprint)
    throw new SlidePlanApprovalError(
      "PLAN_INTEGRITY",
      "the stored plan no longer matches its fingerprint",
    );
  if (fingerprintScript(scriptInput) !== plan.scriptFingerprint)
    throw new SlidePlanApprovalError(
      "PLAN_INTEGRITY",
      "the script content no longer matches the version this plan was built from",
    );
  const decisions = await loadDecisionsForEvaluator(tx, plan.id);
  const evaluation = evaluateAssembledPlanApproval({
    slides: plan.planJson,
    script: scriptInput,
    decisions,
  });
  if (!evaluation.approvable)
    throw new SlidePlanApprovalError(
      "NOT_APPROVABLE",
      `${evaluation.status}: ${evaluation.reason}`,
      evaluation,
    );

  // Persist: status (existing utility, which re-checks staleness), lesson pointer (trigger-validated), audit row.
  try {
    await recordApprovalEvaluationIn(tx, plan.id, "APPROVED");
  } catch (e) {
    if (e instanceof SlidePlanPersistenceError)
      throw new SlidePlanApprovalError(
        e.code === "STALE_PLAN" ? "STALE_PLAN" : "NOT_REVIEWABLE",
        e.message,
      );
    throw e;
  }
  await tx.lesson.update({
    where: { id: ctx.lessonId },
    data: { approvedSlidePlanVersionId: plan.id },
  });
  const row = await tx.approval.create({
    data: {
      entityType: ENTITY_TYPE,
      entityId: plan.id,
      versionId: plan.id,
      userId: ctx.approverId,
      decision: "approved",
      comment: comment ?? null,
    },
  });
  return {
    alreadyApproved: false,
    approval: toRecord(row),
    evaluation: { status: evaluation.status, approvable: true },
  };
}
