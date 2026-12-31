import { Prisma } from "@prisma/client";
import type { Course, CourseStatus as PrismaCourseStatus } from "@prisma/client";
import {
  completedIntakeProjectionsEqual,
  completedIntakeStateSchema,
  courseIntakeCompleteSchema,
  DEFAULT_COURSE_LANGUAGE,
  projectLiveIntake,
  type CourseStatus,
  type CourseSummary,
  type CourseDetail,
  type CourseIntakeDraft,
  type ListCoursesQuery,
  type UpdateCourseIntakeInput,
  type CompleteCourseIntakeInput,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { observeIntake } from "./courses.intakeProjection";
import { lockAndReadOwnedCourse, withIntakeTransaction, type IntakeTransactionRunner } from "./courses.intakeLock";

/**
 * Prisma stores CourseStatus as SCREAMING_CASE; the API/shared schema uses
 * lowercase snake_case so the wire format doesn't leak a Prisma-specific
 * convention to the frontend. Status transitions are entirely
 * server-controlled in Task 2 (quick-create -> DRAFT, intake complete ->
 * IN_PROGRESS, archive -> ARCHIVED) - clients never send a status directly,
 * so only the DB -> wire direction is needed here.
 */
function toWireStatus(status: PrismaCourseStatus): CourseStatus {
  const map: Record<PrismaCourseStatus, CourseStatus> = {
    DRAFT: "draft",
    IN_PROGRESS: "in_progress",
    COMPLETED: "completed",
    ARCHIVED: "archived",
  };
  return map[status];
}

function toIntakeDraft(value: Prisma.JsonValue | null): CourseIntakeDraft | null {
  return (value as unknown as CourseIntakeDraft | null) ?? null;
}

export function toCourseSummary(course: Course): CourseSummary {
  return {
    id: course.id,
    title: course.title,
    status: toWireStatus(course.status),
    description: course.description,
    format: course.format,
    estimatedLengthHours: course.estimatedLengthHours,
    currentStage: course.currentStage,
    intakeCompletedAt: course.intakeCompletedAt?.toISOString() ?? null,
    createdAt: course.createdAt.toISOString(),
    updatedAt: course.updatedAt.toISOString(),
  };
}

export function toCourseDetail(course: Course): CourseDetail {
  return {
    id: course.id,
    workspaceId: course.workspaceId,
    title: course.title,
    status: toWireStatus(course.status),
    language: course.language,
    format: course.format,
    currentStage: course.currentStage,
    description: course.description,
    targetAudience: course.targetAudience,
    estimatedLengthHours: course.estimatedLengthHours,
    destinationPlatform: course.destinationPlatform,
    // Stored as Prisma Json (unknown shape at the DB layer); trusted here
    // because it is only ever written by updateCourseIntake below, which
    // validates against courseIntakeDraftSchema before persisting.
    intakeDraft: toIntakeDraft(course.intakeDraft),
    intakeCompletedAt: course.intakeCompletedAt?.toISOString() ?? null,
    archivedAt: course.archivedAt?.toISOString() ?? null,
    createdAt: course.createdAt.toISOString(),
    updatedAt: course.updatedAt.toISOString(),
  };
}

const SORT_FIELD_MAP = {
  createdAt: "createdAt",
  updatedAt: "updatedAt",
  title: "title",
} as const;

export async function listCourses(workspaceId: string, query: ListCoursesQuery) {
  const statusFilter = query.status
    ? (query.status.toUpperCase().replace(/-/g, "_") as PrismaCourseStatus)
    : undefined;

  const courses = await prisma.course.findMany({
    where: {
      workspaceId,
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(query.search
        ? { title: { contains: query.search, mode: "insensitive" as const } }
        : {}),
    },
    orderBy: {
      [SORT_FIELD_MAP[query.sort ?? "updatedAt"]]: query.order ?? "desc",
    },
  });

  return courses.map(toCourseSummary);
}

export async function createQuickCourse(workspaceId: string, title: string): Promise<Course> {
  return prisma.course.create({
    // R5.FIX (approved English-only decision): a new course is always created in English. The column default is "en"; stating it keeps the rule explicit.
    data: { workspaceId, title, language: DEFAULT_COURSE_LANGUAGE },
  });
}

async function findOwnedCourse(workspaceId: string, courseId: string): Promise<Course> {
  const course = await prisma.course.findFirst({
    where: { id: courseId, workspaceId },
  });
  // 404 (not 403) whether the course doesn't exist or belongs to another
  // workspace - avoids confirming a given course id exists to a user who
  // doesn't own it.
  if (!course) {
    throw new HttpError(404, "Course not found");
  }
  return course;
}

export async function getOwnedCourse(workspaceId: string, courseId: string): Promise<Course> {
  return findOwnedCourse(workspaceId, courseId);
}

/**
 * Shallow per-section merge of an intakeDraft patch onto the existing
 * stored draft: a section present in the patch replaces that section's
 * fields (last write wins per field, not per whole draft), so saving new
 * "Style & Constraints" data can't accidentally wipe out an already-saved
 * "Research & Sources" section from an earlier autosave.
 */
function mergeIntakeDraft(
  existing: CourseIntakeDraft | null,
  patch: CourseIntakeDraft | undefined,
): CourseIntakeDraft {
  if (!patch) return existing ?? {};
  return {
    basics: { ...existing?.basics, ...patch.basics },
    audienceAndGoals: { ...existing?.audienceAndGoals, ...patch.audienceAndGoals },
    styleAndConstraints: { ...existing?.styleAndConstraints, ...patch.styleAndConstraints },
    researchAndSources: { ...existing?.researchAndSources, ...patch.researchAndSources },
  };
}

/**
 * UX-3C.5A.6 (D-A6-1). Legacy intake writers never act on an archived course (restore it first). Evaluated AFTER the Course lock and the
 * ownership read, with the same code the completed-intake PUT and the generation guards use. Nothing has been written when it throws.
 */
function assertLegacyIntakeWritable(course: Pick<Course, "archivedAt" | "status">): void {
  if (course.archivedAt !== null || course.status === "ARCHIVED") {
    throw new CodedHttpError(409, "COURSE_ARCHIVED", "This course is archived. Restore it before editing its intake.");
  }
}

export async function updateCourseIntake(
  workspaceId: string,
  courseId: string,
  input: UpdateCourseIntakeInput,
  /** Test seam: an explicit client (one database session). Production callers never pass it. */
  db: IntakeTransactionRunner = prisma,
): Promise<Course> {
  // UX-3C.5A.3: compatible Course locking. The read of the stored draft that the merge depends on now happens AFTER the Course lock inside the
  // same transaction (it used to be an unlocked read followed by an unconditional write, i.e. a lost-update window). Merge semantics are unchanged.
  return withIntakeTransaction(db, async (tx) => {
    const existing = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    assertLegacyIntakeWritable(existing);
    // UX-3C.5A.6 (D-A6-2). Once the intake is completed, edits go through the revision-checked PUT /intake/completed. Rejected even for a no-op PATCH;
    // never converted into a PUT, never writes a snapshot, never repairs existing divergence.
    if (existing.intakeCompletedAt !== null) {
      throw new CodedHttpError(409, "INTAKE_ALREADY_COMPLETED", "This course's intake is already completed. Use PUT /api/courses/:id/intake/completed to edit it.");
    }
    const mergedDraft =
      input.intakeDraft !== undefined
        ? mergeIntakeDraft(toIntakeDraft(existing.intakeDraft), input.intakeDraft)
        : undefined;

    return tx.course.update({
      where: { id: courseId },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.targetAudience !== undefined ? { targetAudience: input.targetAudience } : {}),
        ...(input.estimatedLengthHours !== undefined
          ? { estimatedLengthHours: input.estimatedLengthHours }
          : {}),
        ...(input.destinationPlatform !== undefined
          ? { destinationPlatform: input.destinationPlatform }
          : {}),
        ...(input.format !== undefined ? { format: input.format } : {}),
        ...(input.language !== undefined ? { language: input.language } : {}),
        ...(mergedDraft !== undefined
          ? { intakeDraft: mergedDraft as unknown as Prisma.InputJsonValue }
          : {}),
      },
    });
  });
}

/**
 * Assembles the single unified view courseIntakeCompleteSchema validates -
 * the six fields that live as Course columns plus the intakeDraft JSON
 * sections, merged the same way updateCourseIntake merges an autosave, so
 * "submit" is exactly "one last autosave, then validate the merged result."
 * Implementation decision (not specified): validation runs against this
 * merged view rather than the raw request body, since a field saved in an
 * earlier autosave and never re-sent on Submit must still count as present.
 */
function buildIntakeCompleteView(existing: Course, patch: CompleteCourseIntakeInput) {
  const draft = mergeIntakeDraft(toIntakeDraft(existing.intakeDraft), patch.intakeDraft);

  return {
    basics: {
      title: patch.title ?? existing.title,
      language: patch.language ?? existing.language,
      estimatedLengthHours: patch.estimatedLengthHours ?? existing.estimatedLengthHours ?? undefined,
      destinationPlatform: patch.destinationPlatform ?? existing.destinationPlatform ?? undefined,
      destinationPlatformOther: draft.basics?.destinationPlatformOther,
      format: patch.format ?? existing.format ?? undefined,
      description: patch.description ?? existing.description ?? undefined,
    },
    audienceAndGoals: {
      targetAudience: patch.targetAudience ?? existing.targetAudience ?? undefined,
      audienceExpertiseLevel: draft.audienceAndGoals?.audienceExpertiseLevel,
      learningOutcomes: draft.audienceAndGoals?.learningOutcomes,
      commercialGoal: draft.audienceAndGoals?.commercialGoal,
    },
    styleAndConstraints: {
      teachingStyle: draft.styleAndConstraints?.teachingStyle,
      constraints: draft.styleAndConstraints?.constraints,
      prohibitedContent: draft.styleAndConstraints?.prohibitedContent,
      knownCompetitors: draft.styleAndConstraints?.knownCompetitors,
      userInstructions: draft.styleAndConstraints?.userInstructions,
    },
    researchAndSources: {
      includeMarketResearch: draft.researchAndSources?.includeMarketResearch,
      sourceLinks: draft.researchAndSources?.sourceLinks,
      sourceNotes: draft.researchAndSources?.sourceNotes,
    },
    _mergedDraft: draft,
  };
}

export async function completeCourseIntake(
  workspaceId: string,
  courseId: string,
  input: CompleteCourseIntakeInput,
  /** Test seam: an explicit client (one database session). Production callers never pass it. */
  db: IntakeTransactionRunner = prisma,
): Promise<Course> {
  // UX-3C.5A.3: compatible Course locking. Every read this decision depends on (the Course, the previous snapshot version) happens AFTER the lock in
  // the same transaction, so snapshot version allocation can no longer race another writer. Completion semantics are otherwise unchanged
  // (including re-completing an already completed course, which still creates a new snapshot and re-stamps intakeCompletedAt).
  return withIntakeTransaction(db, async (tx) => {
    const existing = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    assertLegacyIntakeWritable(existing);

    const view = buildIntakeCompleteView(existing, input);
    // Authoritative server-side gate: throws a ZodError (-> 400 via the
    // centralized error handler) on anything incomplete. Runs BEFORE any
    // write, so an invalid submission neither creates a CourseBriefVersion
    // nor mutates the Course row (the transaction rolls back) - the whole
    // point of "invalid final intake cannot create CourseBriefVersion."
    const { _mergedDraft: mergedDraft, ...toValidate } = view;
    courseIntakeCompleteSchema.parse(toValidate);

    // UX-3C.5A.6 (D-A6-3 / H1). SEMANTIC NO-OP replay of an already completed intake (a lost-response retry). It is NOT request-level idempotency. A 200 is returned
    // with the existing row, written nowhere, only when ALL hold; otherwise 409 INTAKE_ALREADY_COMPLETED and nothing is repaired:
    //   (1) validation above passed  (2) live data readable and a valid completed state  (3) latest snapshot readable and in_sync with live
    //   (4) the normalized merged candidate equals live (the same projection + canonical comparison that classifies in_sync).
    // A later completed-intake edit changes live, so an older completion payload no longer matches and cannot restore the earlier state.
    if (existing.intakeCompletedAt !== null) {
      const latest = await tx.courseBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
      const observed = observeIntake(existing, latest);
      const candidate = projectLiveIntake({
        title: toValidate.basics.title,
        language: toValidate.basics.language,
        estimatedLengthHours: toValidate.basics.estimatedLengthHours ?? null,
        destinationPlatform: toValidate.basics.destinationPlatform ?? null,
        format: toValidate.basics.format ?? null,
        description: toValidate.basics.description ?? null,
        targetAudience: toValidate.audienceAndGoals.targetAudience ?? null,
        intakeDraft: mergedDraft as unknown as Prisma.JsonValue,
      });
      const equivalent =
        observed.sync === "in_sync" &&
        observed.live.ok &&
        completedIntakeStateSchema.safeParse(observed.live.value).success &&
        candidate.ok &&
        completedIntakeProjectionsEqual(candidate.value, observed.live.value);
      if (!equivalent) {
        throw new CodedHttpError(
          409,
          "INTAKE_ALREADY_COMPLETED",
          "This course's intake is already completed and this request does not match it. Use PUT /api/courses/:id/intake/completed to edit it.",
        );
      }
      return existing;
    }

    const previousVersion = await tx.courseBriefVersion.findFirst({
      where: { courseId },
      orderBy: { version: "desc" },
    });
    const nextVersion = (previousVersion?.version ?? 0) + 1;

    const briefSnapshot = {
      basics: toValidate.basics,
      audienceAndGoals: toValidate.audienceAndGoals,
      styleAndConstraints: toValidate.styleAndConstraints,
      researchAndSources: toValidate.researchAndSources,
    };

    await tx.courseBriefVersion.create({
      data: {
        courseId,
        version: nextVersion,
        dataJson: briefSnapshot as unknown as Prisma.InputJsonValue,
      },
    });
    return tx.course.update({
      where: { id: courseId },
      data: {
        title: toValidate.basics.title,
        language: toValidate.basics.language,
        estimatedLengthHours: toValidate.basics.estimatedLengthHours,
        destinationPlatform: toValidate.basics.destinationPlatform,
        format: toValidate.basics.format ?? null,
        description: toValidate.basics.description ?? null,
        targetAudience: toValidate.audienceAndGoals.targetAudience,
        intakeDraft: mergedDraft as unknown as Prisma.InputJsonValue,
        intakeCompletedAt: new Date(),
        status: existing.status === "DRAFT" ? "IN_PROGRESS" : existing.status,
      },
    });
  });
}

export async function archiveCourse(
  workspaceId: string,
  courseId: string,
  /** Test seam: an explicit client (one database session). Production callers never pass it. */
  db: IntakeTransactionRunner = prisma,
): Promise<Course> {
  // UX-3C.5A.4B.2 (D7 writer synchronization): archive now follows the restoreCourse pattern - the Course lock is taken FIRST and ownership is re-read after it, so archive and
  // restore (and every other Course-locked writer) serialize. Semantics are unchanged: it stays idempotent (archiving an archived course re-stamps archivedAt exactly as before),
  // it cancels/settles/refunds nothing, and existing accepted jobs are untouched. The quote/job archive guard (409 COURSE_ARCHIVED) is A.4B.3.
  return withIntakeTransaction(db, async (tx) => {
    await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    return tx.course.update({
      where: { id: courseId },
      data: { status: "ARCHIVED", archivedAt: new Date() },
    });
  });
}

export async function restoreCourse(
  workspaceId: string,
  courseId: string,
  /** Test seam: an explicit client (one database session). Production callers never pass it. */
  db: IntakeTransactionRunner = prisma,
): Promise<Course> {
  // UX-3C.5A.3 restore concurrency correction: the status decision depends on `intakeCompletedAt`, which used to be read WITHOUT a lock and then
  // written unconditionally (a concurrent completion could be lost / mis-stated). Now the read happens after the Course lock in one transaction.
  return withIntakeTransaction(db, async (tx) => {
    const course = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    return tx.course.update({
      where: { id: courseId },
      data: {
        status: course.intakeCompletedAt ? "IN_PROGRESS" : "DRAFT",
        archivedAt: null,
      },
    });
  });
}

export async function deleteCourse(workspaceId: string, courseId: string): Promise<void> {
  await findOwnedCourse(workspaceId, courseId);
  try {
    await prisma.course.delete({ where: { id: courseId } });
  } catch {
    // Prisma throws P2003/P2014-style foreign key errors if dependent rows
    // exist (e.g. a CourseBriefVersion, once Research/Outline artifacts
    // exist against this course). Task 2 has no UI path to reach that yet,
    // but fail with a clear 409 rather than a raw 500 if it happens.
    throw new HttpError(
      409,
      "This course has related records and can't be deleted yet. Archive it instead.",
    );
  }
}
