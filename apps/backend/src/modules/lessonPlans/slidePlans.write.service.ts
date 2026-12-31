import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  scriptSectionSchema,
  slidePlanReviewItemReadModelSchema,
  slidePlanVersionMetaSchema,
  type SlidePlanReviewItemReadModel,
  type SlidePlanReviewStatus,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import {
  fingerprintPlan,
  fingerprintScript,
  validateAssembledPlan,
} from "../../lib/slides/slidePlanFacade";
import { createSlidePlanVersionIn } from "./slidePlanPersistence";
import { DEFAULT_COURSE_LOCK_TIMEOUT_MS, SlidePlanCourseUnavailableError, acquirePublicationCourseLock } from "../generation/slidePlanPublicationLock";
import { computeSlidePlanStaleness } from "./slidePlanStalePolicy";
import type { SlidePlanLessonContext, SlidePlanVersionSummary } from "./slidePlans.service";

/**
 * P3B-2B.10C-A2c. INTERNAL Slide Plan v2 CREATION service. Not an HTTP endpoint and not wired to any route.
 *
 * Input is a TRUSTED, server-assembled plan (`slides`). There is deliberately no client-supplied plan API, no
 * client-supplied script text, fingerprint, review item, version number or approval state: the approved script is
 * loaded from storage, validation / review items / fingerprints come from the production facade, the version number is
 * allocated by the database counter, and the plan is born unapproved.
 *
 * Out of scope here (and not callable from here): approval, withdrawal, review decisions, rendering, billing, and the
 * lesson's approved Slide Plan pointer. No Approval row is created.
 *
 * TRANSACTION AND LOCKING (one interactive transaction per attempt; lock order is the same as v1's script approval,
 * which updates the ScriptVersion row and THEN the Lesson row, so the two can never deadlock each other):
 *   1. read the lesson's approved script id (unlocked, only to know which row to lock)
 *   2. SELECT ... FOR SHARE on that ScriptVersion row  -> a concurrent STALE / re-approval UPDATE of the script waits
 *   3. SELECT ... FOR UPDATE on the Lesson row         -> a concurrent script approval (which moves the pointer) waits
 *   4. re-read the pointer and the script under the locks; if the pointer moved, abort and retry (bounded)
 *   5. validate, fingerprint, allocate the version (the counter UPDATE) and insert, still holding both locks
 * So the approved script, its status and its content cannot change between validation and insertion. A script
 * approval that arrives AFTER this commit simply makes the new plan stale by supersession (computed staleness), exactly
 * as for any older plan. Nothing in v1 is modified for this.
 */

export type SlidePlanCreationErrorCode =
  | "INVALID_INPUT"
  | "NO_APPROVED_SCRIPT"
  | "SCRIPT_NOT_FOUND"
  | "SCRIPT_STALE"
  | "SCRIPT_NOT_APPROVED"
  | "SCRIPT_INVALID"
  | "SCRIPT_CHANGED";

export class SlidePlanCreationError extends HttpError {
  constructor(
    public code: SlidePlanCreationErrorCode,
    message: string,
  ) {
    super(code === "INVALID_INPUT" ? 400 : 409, message);
    this.name = "SlidePlanCreationError";
  }
}

export const createSlidePlanInputSchema = z
  .object({
    /** The trusted, server-assembled Slide Plan v2 deck. Validated by the production validator, never trusted. */
    slides: z.unknown().refine((v) => v !== undefined && v !== null, "slides are required"),
    sourceType: z.enum(["AI_GENERATED", "OFFLINE_IMPORT", "MOCK"]),
    promptVersion: z.string().min(1).optional(),
  })
  .strict();
export type CreateSlidePlanInput = z.input<typeof createSlidePlanInputSchema>;

export interface CreatedSlidePlan {
  /** The persisted version through the established read model (unapproved; staleness computed at creation). */
  plan: SlidePlanVersionSummary;
  /** The persisted review-item snapshot, every item `open`. */
  reviewItems: SlidePlanReviewItemReadModel[];
}

const MAX_ATTEMPTS = 3;

// The validator's script input, derived from the facade so this file imports exactly one Slide Plan module.
type ApprovedScriptInput = Parameters<typeof fingerprintScript>[0];

const courseNotFound = () => new HttpError(404, "Course not found");

/**
 * Section IDs exactly as the script and slide services derive them: stored id, else `section-<n>` (1-based index);
 * a script with no stored sections but non-blank narration becomes the single section `section-1` (see below).
 */
export function buildApprovedScriptInput(
  scriptVersionId: string,
  contentJson: unknown,
): ApprovedScriptInput {
  const content = contentJson && typeof contentJson === "object" ? contentJson : {};
  const raw = (content as { sections?: unknown }).sections;
  const narration = (content as { content?: unknown }).content;
  // A manually edited script legitimately stores `sections: []` (editing clears stale sections) and keeps only its
  // narration in `content`. v1 slides/audio treat that as ONE section with the id "section-1" (slides.service.ts), so
  // the same id is used here. The heading is deliberately EMPTY: nothing that is not in the script may ever become a
  // quotable heading. The narration is passed through byte for byte. A present-but-malformed `sections` value is NOT
  // treated as absent.
  if (
    (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) &&
    typeof narration === "string" &&
    narration.trim() !== ""
  )
    return { scriptVersionId, sections: [{ id: "section-1", heading: "", content: narration }] };
  if (!Array.isArray(raw) || raw.length === 0)
    throw new SlidePlanCreationError("SCRIPT_INVALID", "the approved script has no sections");
  const sections = raw.map((s, index) => {
    const parsed = scriptSectionSchema.safeParse(s);
    if (!parsed.success)
      throw new SlidePlanCreationError(
        "SCRIPT_INVALID",
        `script section ${index + 1} is malformed (heading and content must be strings)`,
      );
    return { ...parsed.data, id: parsed.data.id ?? `section-${index + 1}` };
  });
  const ids = sections.map((s) => s.id);
  if (new Set(ids).size !== ids.length)
    throw new SlidePlanCreationError(
      "SCRIPT_INVALID",
      "the approved script has duplicate section ids",
    );
  return { scriptVersionId, sections };
}

/**
 * Creates the next Slide Plan v2 version of a lesson from its CURRENTLY approved script. Always unapproved. A plan whose
 * validation FAILs or is INCONCLUSIVE is still recorded (with its diagnostics) but born BLOCKED_*: the database refuses
 * decisions, approval and rendering for it, and nothing here can lift that.
 */
export async function createSlidePlanVersionFromApprovedScript(
  ctx: SlidePlanLessonContext,
  rawInput: CreateSlidePlanInput,
  db: PrismaClient = prisma,
): Promise<CreatedSlidePlan> {
  const parsed = createSlidePlanInputSchema.safeParse(rawInput);
  if (!parsed.success)
    throw new SlidePlanCreationError(
      "INVALID_INPUT",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  // Normalise to plain JSON ONCE: what is validated, fingerprinted and stored is the same value.
  let slides: unknown;
  try {
    slides = JSON.parse(JSON.stringify(parsed.data.slides));
  } catch {
    throw new SlidePlanCreationError("INVALID_INPUT", "slides must be JSON-serialisable");
  }
  if (slides === undefined || slides === null)
    throw new SlidePlanCreationError("INVALID_INPUT", "slides are required");

  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction((tx) =>
        createInTransaction(tx, ctx, slides, parsed.data.sourceType, parsed.data.promptVersion),
      );
    } catch (e) {
      if (
        e instanceof SlidePlanCreationError &&
        e.code === "SCRIPT_CHANGED" &&
        attempt < MAX_ATTEMPTS
      )
        continue; // the approved script moved while we waited for the lock: re-resolve it in a new transaction
      throw e;
    }
  }
}

async function createInTransaction(
  tx: Prisma.TransactionClient,
  ctx: SlidePlanLessonContext,
  slides: unknown,
  sourceType: "AI_GENERATED" | "OFFLINE_IMPORT" | "MOCK",
  promptVersion: string | undefined,
): Promise<CreatedSlidePlan> {
  // F70 / D62: this REACHABLE creation path (the dev-fixture route, when SLIDE_PLAN_DEV_FIXTURES is enabled outside production) takes ScriptVersion SHARE -> Lesson FOR UPDATE and then
  // inserts a SlidePlanVersion, whose foreign key needs Course FOR KEY SHARE: the same cycle as worker publication against the unique-pointer writers. It therefore follows the same
  // approved contract: Course FOR KEY SHARE FIRST. A missing / foreign course is the same 404 as before.
  try {
    await acquirePublicationCourseLock(tx, { courseId: ctx.courseId, workspaceId: ctx.workspaceId, lockTimeoutMs: DEFAULT_COURSE_LOCK_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof SlidePlanCourseUnavailableError) throw courseNotFound();
    throw e;
  }
  // Ownership: identical 404s for "missing" and "someone else's" (same pattern as the read service).
  const course = await tx.course.findFirst({
    where: { id: ctx.courseId, workspaceId: ctx.workspaceId },
  });
  if (!course) throw courseNotFound();
  const lesson = await tx.lesson.findUnique({ where: { id: ctx.lessonId } });
  if (!lesson || lesson.courseId !== ctx.courseId) throw new HttpError(404, "Lesson not found");

  const scriptId = lesson.approvedScriptVersionId;
  if (!scriptId)
    throw new SlidePlanCreationError(
      "NO_APPROVED_SCRIPT",
      "this lesson has no approved script; approve a script before creating a slide plan",
    );

  // Lock order matches v1 script approval (ScriptVersion row, then Lesson row).
  await tx.$queryRaw`SELECT "id" FROM "ScriptVersion" WHERE "id" = ${scriptId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "Lesson" WHERE "id" = ${ctx.lessonId} FOR UPDATE`;

  const locked = await tx.lesson.findUnique({
    where: { id: ctx.lessonId },
    select: { approvedScriptVersionId: true },
  });
  if (locked?.approvedScriptVersionId !== scriptId)
    throw new SlidePlanCreationError("SCRIPT_CHANGED", "the approved script changed; retry");

  const script = await tx.scriptVersion.findUnique({
    where: { id: scriptId },
    select: { id: true, lessonId: true, courseId: true, status: true, contentJson: true },
  });
  if (!script || script.lessonId !== ctx.lessonId || script.courseId !== ctx.courseId)
    throw new SlidePlanCreationError(
      "SCRIPT_NOT_FOUND",
      "the approved script does not belong to this lesson",
    );
  if (script.status === "STALE")
    throw new SlidePlanCreationError("SCRIPT_STALE", "the approved script is stale");
  if (script.status !== "APPROVED" && script.status !== "WAIVED")
    throw new SlidePlanCreationError("SCRIPT_NOT_APPROVED", "the lesson's script is not approved");

  const scriptInput = buildApprovedScriptInput(script.id, script.contentJson);
  const validation = validateAssembledPlan(slides, scriptInput);
  const reviewStatus: SlidePlanReviewStatus =
    validation.state === "FAIL"
      ? "BLOCKED_FAIL"
      : validation.state === "INCONCLUSIVE"
        ? "BLOCKED_INCONCLUSIVE"
        : // PASS / NEEDS_HUMAN_REVIEW: born pending. Approval is a separate, explicit, later action; the database
          // refuses a plan born APPROVED (even a PASS plan with nothing to review).
          "PENDING_REVIEW";

  const row = await createSlidePlanVersionIn(tx, {
    lessonId: ctx.lessonId,
    courseId: ctx.courseId,
    scriptVersionId: script.id,
    sourceType,
    planJson: slides,
    planFingerprint: fingerprintPlan(slides),
    scriptFingerprint: fingerprintScript(scriptInput),
    planSchemaVersion: "2.0",
    ...(promptVersion ? { promptVersion } : {}),
    validationState: validation.state,
    validationDiagnostics: { items: validation.items, warnings: validation.warnings },
    reviewItems: validation.reviewItems,
    approvalStatus: reviewStatus,
  });

  const meta = slidePlanVersionMetaSchema.parse({
    id: row.id,
    scriptVersionId: row.scriptVersionId,
    planVersion: row.planSchemaVersion,
    planFingerprint: row.planFingerprint,
    validationState: row.validationState,
    reviewStatus: row.approvalStatus,
    createdAt: row.createdAt.toISOString(),
    generationJobId: row.generationJobId ?? null,
  });
  return {
    plan: {
      ...meta,
      version: row.version,
      sourceType: row.sourceType,
      approvedAt: null,
      staleness: computeSlidePlanStaleness(row, {
        approvedScriptVersionId: script.id,
        scriptStatusById: new Map([[script.id, script.status as string]]),
      }),
    },
    reviewItems: validation.reviewItems.map((item) =>
      slidePlanReviewItemReadModelSchema.parse({ ...item, resolution: "open" }),
    ),
  };
}
