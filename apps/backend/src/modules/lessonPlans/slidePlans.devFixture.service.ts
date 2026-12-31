import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import {
  assembleDevSlidePlan,
  DEV_ASSEMBLER_VERSION,
  type DevAssemblerScript,
} from "./slidePlans.devAssembler";
import { isDevFixturesEnabled } from "./slidePlanSourcePolicy";
import type { SlidePlanLessonContext } from "./slidePlans.service";
import {
  buildApprovedScriptInput,
  createSlidePlanVersionFromApprovedScript,
  SlidePlanCreationError,
  type CreatedSlidePlan,
} from "./slidePlans.write.service";

/**
 * P3B-2B.10C-A3c. DEVELOPMENT-ONLY creation of a MOCK Slide Plan from the lesson's approved script, for manual browser
 * testing. Gating is enforced twice: at the route (a non-disclosing 404, before authentication) and here, so no other
 * caller can reach it in production or without the explicit opt-in flag.
 *
 * It takes NO client input: the request schema is an empty strict object, so slides, sourceType, script ids, workspace
 * ids and approval state cannot be supplied. The approved script is read through the lesson's own pointer after the
 * caller's ownership is confirmed; the deck is assembled deterministically from it and persisted through the production
 * creation service (`createSlidePlanVersionFromApprovedScript`), which re-resolves the approved script under its locks,
 * runs the real validator and fingerprints, and records the plan unapproved. This module never approves anything,
 * never touches the lesson's approved-plan pointer or the script, and calls no provider, billing or renderer.
 */
const requestSchema = z.object({}).strict();

export interface DevFixtureContext extends SlidePlanLessonContext {
  /** The authenticated session user. Never taken from a request body. */
  userId: string;
}

const MAX_ATTEMPTS = 3;

export async function createDevFixtureSlidePlan(
  ctx: DevFixtureContext,
  rawRequest: unknown,
  db: PrismaClient = prisma,
): Promise<CreatedSlidePlan> {
  if (!isDevFixturesEnabled()) throw new HttpError(404, "Not found");
  if (typeof ctx.userId !== "string" || ctx.userId.length === 0)
    throw new HttpError(401, "Authentication required");
  if (!requestSchema.safeParse(rawRequest ?? {}).success)
    throw new SlidePlanCreationError("INVALID_INPUT", "this request takes no fields");

  // Ownership first: identical 404s for missing and foreign resources, before anything else is read.
  const workspace = await db.workspace.findFirst({
    where: { id: ctx.workspaceId, ownerId: ctx.userId },
    select: { id: true },
  });
  if (!workspace) throw new HttpError(404, "Course not found");
  const course = await db.course.findFirst({
    where: { id: ctx.courseId, workspaceId: ctx.workspaceId },
  });
  if (!course) throw new HttpError(404, "Course not found");

  for (let attempt = 1; ; attempt++) {
    const lesson = await db.lesson.findUnique({ where: { id: ctx.lessonId } });
    if (!lesson || lesson.courseId !== ctx.courseId) throw new HttpError(404, "Lesson not found");
    if (!lesson.approvedScriptVersionId)
      throw new SlidePlanCreationError("NO_APPROVED_SCRIPT", "the lesson has no approved script");
    const script = await db.scriptVersion.findUnique({
      where: { id: lesson.approvedScriptVersionId },
    });
    if (!script || script.lessonId !== ctx.lessonId)
      throw new SlidePlanCreationError("SCRIPT_NOT_FOUND", "the approved script was not found");
    if (script.status === "STALE")
      throw new SlidePlanCreationError("SCRIPT_STALE", "the approved script is stale");
    if (script.status !== "APPROVED" && script.status !== "WAIVED")
      throw new SlidePlanCreationError(
        "SCRIPT_NOT_APPROVED",
        "the lesson's script is not approved",
      );

    // Real section ids (with the same `section-<n>` fallback the creation service applies).
    const built = buildApprovedScriptInput(script.id, script.contentJson);
    const input: DevAssemblerScript = {
      scriptVersionId: built.scriptVersionId,
      sections: built.sections.map((section) => {
        if (!section.id)
          throw new SlidePlanCreationError("SCRIPT_INVALID", "a script section has no id");
        return { id: section.id, heading: section.heading, content: section.content };
      }),
    };
    const slides = assembleDevSlidePlan(input);
    const created = await createSlidePlanVersionFromApprovedScript(
      ctx,
      { slides, sourceType: "MOCK", promptVersion: DEV_ASSEMBLER_VERSION },
      db,
    );
    // The approved script can move between our read and the creation service's locked read. Then the deck was built
    // for the old script and was (correctly) recorded as a blocked plan; rebuild once the pointer is stable.
    if (created.plan.scriptVersionId === script.id || attempt >= MAX_ATTEMPTS) return created;
  }
}
