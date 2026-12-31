import type { PrismaClient } from "@prisma/client";
import { SLIDE_PLAN_GENERATION_STAGE, type GenerationJob } from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import { toWireJob } from "../generation/generation.service";
import { SLIDE_PLAN_ACTIVE_STATUSES, SLIDE_PLAN_TARGET_TYPE } from "../generation/slidePlanGeneration";
import { getOwnedLesson, type SlidePlanLessonContext } from "./slidePlans.service";

/**
 * A4-M1-D2. READ-ONLY recovery lookup: the lesson's currently active `slide_plan` generation job, or `null`.
 *
 * It exists only so a client that reloaded (or navigated away and back) can find the job it started and resume polling the existing
 * `GET /api/generation/jobs/:jobId` and the existing cancel route. It never mutates anything: no job, credit, reservation or spend
 * state is written, no provider is called, and nothing is recovered, expired or cancelled as a side effect of reading.
 *
 * Ownership is the same as every other Slide Plan v2 read (`getOwnedLesson`): the course must belong to the caller's workspace and
 * the lesson to that course; any miss is the same 404, so no id's existence is confirmed to a non-owner. The job is then scoped to
 * the course, the `slide_plan` stage and `targetType = Lesson` / `targetId = <lesson>` (the same keys the D6 partial unique index
 * `GenerationJob_active_slide_plan_per_lesson_key` is built on, so the lookup is served by that existing index and needs no new one).
 *
 * "Active" is exactly the index's own status set (SLIDE_PLAN_ACTIVE_STATUSES: QUEUED, RUNNING, CANCEL_REQUESTED, PAUSED_FOR_CREDITS).
 * That index guarantees at most ONE such row per lesson, so the answer is a single job or null. The query still reads at most two rows
 * and REFUSES to guess if it ever sees two (a broken invariant must surface, never be papered over by picking one arbitrarily).
 * The job is returned through the existing sanitized wire mapper (`toWireJob`): no input snapshot, provider, model, ledger or spend data.
 */
export async function getActiveSlidePlanJob(
  ctx: SlidePlanLessonContext,
  db: PrismaClient = prisma,
): Promise<{ job: GenerationJob | null }> {
  await getOwnedLesson(db, ctx);
  const rows = await db.generationJob.findMany({
    where: {
      courseId: ctx.courseId,
      stage: SLIDE_PLAN_GENERATION_STAGE,
      targetType: SLIDE_PLAN_TARGET_TYPE,
      targetId: ctx.lessonId,
      status: { in: [...SLIDE_PLAN_ACTIVE_STATUSES] },
    },
    orderBy: { createdAt: "desc" },
    take: 2,
  });
  if (rows.length > 1) throw new HttpError(500, "Unable to determine the active slide plan job");
  return { job: rows[0] ? toWireJob(rows[0]) : null };
}
