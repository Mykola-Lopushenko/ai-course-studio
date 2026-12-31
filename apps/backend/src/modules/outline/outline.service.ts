import type {
  OutlineVersion as PrismaOutlineVersion,
  Module as PrismaModule,
  Lesson as PrismaLesson,
  Topic as PrismaTopic,
  GenerationJob as PrismaGenerationJob,
  Prisma,
  StageStatus,
} from "@prisma/client";
import type {
  AddOutlineLessonInput,
  AddOutlineModuleInput,
  AddOutlineTopicInput,
  EditOutlineLessonInput,
  EditOutlineModuleInput,
  EditOutlineTopicInput,
  OutlineImpact,
  OutlineLesson,
  OutlineModule,
  OutlineQualityWarning,
  OutlineVersion,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { assertCourseWritable, readCurrentCanonicalBrief, withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import { assertStrategyBasisForOutline, isOutlineReady } from "../strategy/strategy.service";
import { staleDependentsForScriptVersions } from "../lifecycle/downstreamStaleness";
import { invalidateScriptsForApprovedOutline } from "../lifecycle/outlineDependencyInvalidation";
import { GenerationValidationError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";

type Tx = Prisma.TransactionClient;

function toWireTopic(row: PrismaTopic) {
  return { id: row.id, lessonId: row.lessonId, order: row.order, title: row.title };
}

function toWireLesson(row: PrismaLesson, topics: PrismaTopic[]): OutlineLesson {
  return {
    id: row.id,
    moduleId: row.moduleId,
    order: row.order,
    title: row.title,
    objective: row.objective,
    duration: row.duration,
    reviewStatus: row.reviewStatus === "APPROVED" ? "approved" : "pending",
    topics: topics
      .filter((t) => t.lessonId === row.id)
      .sort((a, b) => a.order - b.order)
      .map(toWireTopic),
  };
}

function toWireModule(row: PrismaModule, lessons: PrismaLesson[], topics: PrismaTopic[]): OutlineModule {
  return {
    id: row.id,
    outlineVersionId: row.outlineVersionId,
    order: row.order,
    title: row.title,
    objective: row.objective,
    duration: row.duration,
    reviewStatus: row.reviewStatus === "APPROVED" ? "approved" : "pending",
    lessons: lessons
      .filter((l) => l.moduleId === row.id)
      .sort((a, b) => a.order - b.order)
      .map((l) => toWireLesson(l, topics)),
  };
}

function toWireOutlineVersion(
  row: PrismaOutlineVersion,
  modules: PrismaModule[],
  lessons: PrismaLesson[],
  topics: PrismaTopic[],
): OutlineVersion {
  return {
    id: row.id,
    courseId: row.courseId,
    version: row.version,
    canonicalBriefVersionId: row.canonicalBriefVersionId,
    researchRunId: row.researchRunId,
    strategyVersionId: row.strategyVersionId,
    title: row.title,
    summary: row.summary,
    status: row.status.toLowerCase() as OutlineVersion["status"],
    totalDuration: row.totalDuration,
    createdAt: row.createdAt.toISOString(),
    modules: modules
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((m) => toWireModule(m, lessons, topics)),
  };
}

async function loadFull(versionId: string) {
  const version = await prisma.outlineVersion.findUnique({ where: { id: versionId } });
  if (!version) throw new HttpError(404, "Outline version not found");
  const modules = await prisma.module.findMany({ where: { outlineVersionId: versionId } });
  const moduleIds = modules.map((m) => m.id);
  const lessons = moduleIds.length
    ? await prisma.lesson.findMany({ where: { moduleId: { in: moduleIds } } })
    : [];
  const lessonIds = lessons.map((l) => l.id);
  const topics = lessonIds.length
    ? await prisma.topic.findMany({ where: { lessonId: { in: lessonIds } } })
    : [];
  return { version, modules, lessons, topics };
}

async function getOwnedVersion(workspaceId: string, courseId: string, versionId: string) {
  await getOwnedCourse(workspaceId, courseId);
  const { version, modules, lessons, topics } = await loadFull(versionId);
  if (version.courseId !== courseId) throw new HttpError(404, "Outline version not found");
  return { version, modules, lessons, topics };
}

export async function listOutlineVersions(workspaceId: string, courseId: string): Promise<OutlineVersion[]> {
  await getOwnedCourse(workspaceId, courseId);
  const versions = await prisma.outlineVersion.findMany({ where: { courseId }, orderBy: { version: "desc" } });
  return Promise.all(
    versions.map(async (v) => {
      const { modules, lessons, topics } = await loadFull(v.id);
      return toWireOutlineVersion(v, modules, lessons, topics);
    }),
  );
}

export async function getOutlineVersion(
  workspaceId: string,
  courseId: string,
  versionId: string,
): Promise<OutlineVersion> {
  const { version, modules, lessons, topics } = await getOwnedVersion(workspaceId, courseId, versionId);
  return toWireOutlineVersion(version, modules, lessons, topics);
}

/**
 * The "current" outline is simply the highest-version OutlineVersion for
 * the course - same convention as getCurrentCanonicalBrief. This is
 * independent of which version (if any) is *approved* - see
 * Course.approvedOutlineVersionId (Task 5) and isScriptGenerationReady
 * below for that. Returns null (not a 404) when the course has no outline
 * yet, exactly like getCurrentCanonicalBrief.
 */
export async function getCurrentOutlineVersion(
  workspaceId: string,
  courseId: string,
): Promise<OutlineVersion | null> {
  await getOwnedCourse(workspaceId, courseId);
  const latest = await prisma.outlineVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
  if (!latest) return null;
  const { modules, lessons, topics } = await loadFull(latest.id);
  return toWireOutlineVersion(latest, modules, lessons, topics);
}

/**
 * Task 5: stales any live (IN_REVIEW/APPROVED/WAIVED) ScriptVersion
 * generated from one of the given OutlineVersions. Exported so both this
 * module's own approve/waive below (an outline being superseded by a
 * *different* approved outline) and canonicalBrief.service.ts's existing
 * supersession cascade (a confirmed Canonical Brief staling an OutlineVersion,
 * which must now propagate one level further) can reuse the same single
 * implementation rather than duplicating the "live script, stale outline"
 * rule in two places.
 *
 * Task 10 (Outline Workspace), decision 10: this whole-version cascade
 * remains the FALLBACK path - used whenever a version transition can't be
 * explained by the multi-generation lesson comparison in lifecycle/outlineDependencyInvalidation.ts (B5.6; this whole-version cascade remains for the canonical-brief cascade)
 * below (e.g. the superseded version has no live script at all, or this is
 * called directly by canonicalBrief.service.ts's own, coarser-grained
 * cascade one level up, which has no lesson-level diff to offer). It is
 * NOT removed - see this task's final report for why targeted staleness
 * could only be made precise for the specific "fork, then edit, then
 * approve" path (see setApprovedOutlineVersion below), not every possible
 * route to outline supersession.
 */
export async function staleScriptsForOutlineVersions(
  tx: Tx,
  courseId: string,
  outlineVersionIds: string[],
): Promise<void> {
  if (outlineVersionIds.length === 0) return;
  const liveStatuses: StageStatus[] = ["IN_REVIEW", "APPROVED", "WAIVED"];
  // Captured BEFORE the mutation below, same capture-then-mutate shape as
  // canonicalBrief.service.ts's own cascade - this is what lets the Task 6
  // extension below know exactly which ScriptVersions this call is about to
  // stale, so it can propagate one level further onto any SlideDeckVersion
  // built from one of them.
  const aboutToStale = await tx.scriptVersion.findMany({
    where: { courseId, outlineVersionId: { in: outlineVersionIds }, status: { in: liveStatuses } },
  });
  await tx.scriptVersion.updateMany({
    where: {
      courseId,
      outlineVersionId: { in: outlineVersionIds },
      status: { in: liveStatuses },
    },
    data: { status: "STALE" },
  });
  // Task 6: a script going stale means any slide deck built from it is no
  // longer built from a current/approved script - stale those too. Reused
  // by both of this function's callers (canonicalBrief.service.ts's
  // supersession cascade, and setApprovedOutlineVersion below), so neither
  // needs its own awareness of slides.
  // A.4B.2 (F8): decks AND audio built from the staled scripts go stale, and so do the videos pinned to exactly those decks/audio (one shared helper; order deck -> audio -> videos).
  await staleDependentsForScriptVersions(tx, courseId, aboutToStale.map((v) => v.id));
}

/**
 * Points Course.approvedOutlineVersionId at `versionId` and invalidates every live ScriptVersion (and, through the existing cascade, its decks, audio and videos) whose original Lesson
 * basis is no longer equivalent to the newly approved outline.
 *
 * UX-3C.5A.4B.5.6 (F51 / F52, D71-D73): the former "immediately previous outline only" comparison and its whole-previous-version fallback are replaced by ONE multi-generation rule
 * (lifecycle/outlineDependencyInvalidation.ts) shared by approval AND waiver. It evaluates ALL live scripts of the course against `versionId` through `forkedFromId` lineage, so scripts of
 * older generations and of fully regenerated outlines without lineage can no longer escape, and a previously escaped script is invalidated at the next approval or waiver (no backfill).
 * The Course row lock is already held by the callers (withCourseLockedTransaction).
 */
async function setApprovedOutlineVersion(tx: Tx, courseId: string, versionId: string): Promise<void> {
  await tx.course.update({ where: { id: courseId }, data: { approvedOutlineVersionId: versionId } });
  await invalidateScriptsForApprovedOutline(tx, courseId, versionId);
}

/**
 * Task 10 (Outline Workspace), decision 7: writes an Approval row (the
 * confirmed Phase 1 gap - approve/waive previously never touched this
 * model at all). Reuses the existing Approval model exactly as it already
 * exists in schema.prisma; no second approval-history table is introduced.
 */
async function recordOutlineApproval(
  tx: Tx,
  params: { versionId: string; userId: string; decision: "approved" | "waived"; comment?: string },
): Promise<void> {
  await tx.approval.create({
    data: {
      entityType: "OutlineVersion",
      entityId: params.versionId,
      versionId: params.versionId,
      userId: params.userId,
      decision: params.decision,
      comment: params.comment ?? null,
    },
  });
}

/**
 * UX-3C.5A.4A.2a. Outline approval and waiver run under the Course-first protocol (courses.canonicalLock.ts), exactly like the Strategy equivalents: ownership, archive state, version
 * status and canonical basis are RE-READ inside the transaction after the Course row lock; the version write (a compare-and-set on the status just read), the
 * Course.approvedOutlineVersionId pointer, the downstream script/slide staleness and the Approval row are ONE atomic unit. Existing messages and check order are unchanged. Approval also
 * requires the version's canonical basis to still be the course's current canonical brief; a WAIVE is the explicit acknowledgement of a STALE version and does not apply that check.
 */
const OUTLINE_CHANGED_MESSAGE = "This outline version changed while the request was being processed. Reload and try again.";

async function readOwnedOutlineVersionInTx(tx: Tx, courseId: string, versionId: string): Promise<PrismaOutlineVersion> {
  const version = await tx.outlineVersion.findUnique({ where: { id: versionId } });
  if (!version || version.courseId !== courseId) throw new HttpError(404, "Outline version not found");
  return version;
}

export async function approveOutlineVersion(
  workspaceId: string,
  courseId: string,
  versionId: string,
  userId: string,
  comment?: string,
): Promise<OutlineVersion> {
  await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const version = await readOwnedOutlineVersionInTx(tx, courseId, versionId);
    if (version.status === "STALE") {
      throw new HttpError(409, "This outline version is stale and cannot be approved");
    }
    if (version.status === "APPROVED") {
      throw new HttpError(409, "This outline version is already approved");
    }
    const current = await readCurrentCanonicalBrief(tx, courseId);
    if (!current || version.canonicalBriefVersionId !== current.id) {
      throw new CodedHttpError(
        409,
        "OUTLINE_BASIS_SUPERSEDED",
        "This outline version was built from a canonical brief that has since been superseded and cannot be approved",
      );
    }
    // UX-3C.5A.4A.2b (F29): the outline's recorded Strategy basis must still be valid.
    await assertStrategyBasisForOutline(tx, {
      courseId,
      strategyVersionId: version.strategyVersionId,
      approvedStrategyVersionId: course.approvedStrategyVersionId,
      currentCanonicalId: current.id,
    });

    const claim = await tx.outlineVersion.updateMany({
      where: { id: versionId, courseId, status: { in: [version.status] } },
      data: { status: "APPROVED" },
    });
    if (claim.count !== 1) throw new CodedHttpError(409, "OUTLINE_VERSION_CHANGED", OUTLINE_CHANGED_MESSAGE);
    await setApprovedOutlineVersion(tx, courseId, versionId);
    await recordOutlineApproval(tx, { versionId, userId, decision: "approved", comment });
  });
  const { version, modules, lessons, topics } = await loadFull(versionId);
  return toWireOutlineVersion(version, modules, lessons, topics);
}

export async function waiveOutlineVersion(
  workspaceId: string,
  courseId: string,
  versionId: string,
  userId: string,
  comment?: string,
): Promise<OutlineVersion> {
  await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const version = await readOwnedOutlineVersionInTx(tx, courseId, versionId);
    if (version.status !== "STALE") {
      throw new HttpError(409, "Only a stale outline version can be waived");
    }
    // A.4A.2a-Fix1 (F26): a waived version becomes the approved pointer and is treated as outline-ready downstream, so a version whose canonical basis is no longer current may NOT be waived into
    // currency. Waiving stays possible only for a STALE version whose canonical basis is still the current canonical brief (staled by a non-canonical upstream change).
    const current = await readCurrentCanonicalBrief(tx, courseId);
    if (!current || version.canonicalBriefVersionId !== current.id) {
      throw new CodedHttpError(
        409,
        "OUTLINE_BASIS_SUPERSEDED",
        "This outline version was built from a canonical brief that has since been superseded and cannot be waived. Generate a new outline instead.",
      );
    }
    // UX-3C.5A.4A.2b (F29): a stale Strategy dependency cannot be waived into currency.
    await assertStrategyBasisForOutline(tx, {
      courseId,
      strategyVersionId: version.strategyVersionId,
      approvedStrategyVersionId: course.approvedStrategyVersionId,
      currentCanonicalId: current.id,
    });

    const claim = await tx.outlineVersion.updateMany({
      where: { id: versionId, courseId, status: { in: ["STALE"] } },
      data: { status: "WAIVED" },
    });
    if (claim.count !== 1) throw new CodedHttpError(409, "OUTLINE_VERSION_CHANGED", OUTLINE_CHANGED_MESSAGE);
    await setApprovedOutlineVersion(tx, courseId, versionId);
    await recordOutlineApproval(tx, { versionId, userId, decision: "waived", comment });
  });
  const { version, modules, lessons, topics } = await loadFull(versionId);
  return toWireOutlineVersion(version, modules, lessons, topics);
}

/**
 * Task 5 readiness gate (mirrors strategy.service.ts's isOutlineReady
 * exactly, one stage further down the pipeline): a course is ready for
 * lesson-script generation only if it has an explicit approved-outline
 * pointer AND that version's own status is still live (APPROVED or
 * WAIVED) - STALE blocks even if the pointer itself hasn't been cleared.
 */
export async function isScriptGenerationReady(courseId: string): Promise<boolean> {
  const course = await prisma.course.findUnique({
    where: { id: courseId },
    include: { approvedOutlineVersion: true },
  });
  if (!course?.approvedOutlineVersionId || !course.approvedOutlineVersion) return false;
  return course.approvedOutlineVersion.status === "APPROVED" || course.approvedOutlineVersion.status === "WAIVED";
}

/**
 * Resolves the Task 4 readiness gate and the upstream artifacts an outline
 * generation job should be built from, exactly once, at quote-creation time
 * (same role as buildResearchInputSnapshot/buildStrategyInputSnapshot - see
 * generation.service.ts's estimateCreditsForStage).
 *
 * Per the Task 4 spec, the client supplies no input here: the outline
 * always uses "the latest approved/current versions" of the Canonical
 * Brief (required), Strategy (required by the readiness gate - reuses
 * strategy.service.ts's isOutlineReady, the same check the frontend's own
 * "ready to start" indicator already relies on), and Research (optional -
 * the most recent live ResearchRun for the course, if any).
 */
export async function buildOutlineInputSnapshot(courseId: string): Promise<Record<string, unknown>> {
  const canonical = await prisma.canonicalBriefVersion.findFirst({
    where: { courseId, status: { in: ["APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });
  if (!canonical) {
    throw new HttpError(400, "This course has no confirmed canonical brief to build an outline from");
  }

  const ready = await isOutlineReady(courseId);
  if (!ready) {
    throw new HttpError(
      400,
      "This course does not have an approved (or waived) strategy yet; approve or waive a strategy version before generating an outline",
    );
  }
  const course = await prisma.course.findUnique({ where: { id: courseId } });
  const strategyVersionId = course?.approvedStrategyVersionId ?? null;
  if (!strategyVersionId) {
    // Defensive - isOutlineReady() already implies this is set, but an
    // outline generation job with no strategy to point at would be a silent
    // data-integrity gap, so fail loudly rather than persist one.
    throw new HttpError(400, "This course does not have an approved strategy version to build an outline from");
  }

  const researchRun = await prisma.researchRun.findFirst({
    where: { courseId, status: { in: ["IN_REVIEW", "APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
    include: { claims: true },
  });

  // Phase 3 addition: inline the actual upstream content the outline
  // prompt (providers/ai/prompts/outline.ts) needs - the confirmed
  // canonical brief, the approved strategy option's own structured
  // content, and a summary of research claims - not just their ids, the
  // same way scripts.service.ts already inlines canonicalBriefContent for
  // its own stage. Excludes claim/option ids (not needed for the model's
  // reasoning; outlineAiOutputSchema never references either by id).
  const strategyVersion = await prisma.strategyVersion.findUnique({
    where: { id: strategyVersionId },
    include: { selectedOption: true, options: true },
  });
  const selectedOption =
    strategyVersion?.selectedOption ??
    (strategyVersion?.options?.length === 1 ? strategyVersion.options[0] : undefined);
  const strategyOptionsContent = selectedOption
    ? selectedOption.editedContentJson ?? selectedOption.generatedContentJson
    : null;

  const researchClaimsSummary = researchRun?.claims
    ? researchRun.claims
        .filter((c) => c.reviewStatus !== "ignored")
        .map((c) => ({ text: c.text, type: c.type, confidence: c.confidence }))
    : null;

  return {
    canonicalBriefVersionId: canonical.id,
    canonicalBriefContent: canonical.contentJson,
    strategyVersionId,
    strategyOptionsContent,
    researchRunId: researchRun?.id ?? null,
    researchClaimsSummary,
  };
}

interface OutlineTopicOutput {
  title: string;
}
interface OutlineLessonOutput {
  title: string;
  objective?: string;
  duration?: number;
  topics?: OutlineTopicOutput[];
}
interface OutlineModuleOutput {
  title: string;
  objective?: string;
  duration?: number;
  lessons: OutlineLessonOutput[];
}
interface OutlineProviderOutput {
  title: string;
  summary?: string;
  modules: OutlineModuleOutput[];
}

/**
 * Worker stage-success handler for "outline" - see generation.worker.ts's
 * transactional completion boundary. Creates the OutlineVersion plus its
 * Module/Lesson rows from the provider's structured output.
 *
 * Task 4 domain invariants, validated here (before any row is written,
 * exactly like handleResearchSuccess/handleStrategySuccess's own guards) so
 * a provider that violates them never leaves a partial/malformed outline
 * behind: a course outline needs a title and at least one module, and every
 * module needs a non-empty title and at least one lesson with a non-empty
 * title. Throwing GenerationValidationError here rolls back this whole
 * transaction and the worker maps it to FAILED_VALIDATION with the
 * reservation fully released - the same path the other Task 3B stages use.
 *
 * Task 10 (Outline Workspace), decision 3: also persists each lesson's
 * `topics` (if the provider supplied any) as Topic rows, in order. A whole
 * new outline generated this way has no forkedFromId lineage to any prior
 * version (this is not a fork) - setApprovedOutlineVersion's fallback to
 * the coarser whole-version staleness cascade is therefore correct for it.
 */
/*
 * UX-3C.5A.4A.2a (E) - PREPARATION NOTE, NOT ACTIVE. Same constraints as handleStrategySuccess: no Course lock may be taken here (the worker holds the GenerationJob lock). Required future
 * change (deferred, B2): under a publication path that already holds the Course lock, compare snapshot.canonicalBriefVersionId with readCurrentCanonicalBrief; if superseded create the
 * OutlineVersion with status "STALE" (paid result retained); version allocation stays the maximum across all statuses; this handler never writes Course.approvedOutlineVersionId. The same
 * rule applies to handleOutlineModuleSuccess / handleOutlineLessonSuccess, which copy the previous version's canonical basis into a new IN_REVIEW version. Until then unchanged.
 */
export async function handleOutlineSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  const snapshot =
    (job.inputSnapshot as
      | { stageInput?: { canonicalBriefVersionId?: string; strategyVersionId?: string; researchRunId?: string | null } }
      | null
    )?.stageInput ?? {};
  const canonicalBriefVersionId = snapshot.canonicalBriefVersionId;
  const strategyVersionId = snapshot.strategyVersionId;
  if (!canonicalBriefVersionId || !strategyVersionId) {
    throw new Error("outline job is missing canonicalBriefVersionId/strategyVersionId in its input snapshot");
  }

  const output = result.output as unknown as OutlineProviderOutput;

  if (!output.title || typeof output.title !== "string" || output.title.trim().length === 0) {
    throw new GenerationValidationError("outline provider output must include a non-empty course title");
  }
  const modulesInput = Array.isArray(output.modules) ? output.modules : [];
  if (modulesInput.length === 0) {
    throw new GenerationValidationError("outline provider output must include at least one module");
  }
  for (const mod of modulesInput) {
    if (!mod.title || typeof mod.title !== "string" || mod.title.trim().length === 0) {
      throw new GenerationValidationError("outline provider output included a module with no title");
    }
    const lessonsInput = Array.isArray(mod.lessons) ? mod.lessons : [];
    if (lessonsInput.length === 0) {
      throw new GenerationValidationError(
        `outline provider output's module "${mod.title}" must include at least one lesson`,
      );
    }
    for (const lesson of lessonsInput) {
      if (!lesson.title || typeof lesson.title !== "string" || lesson.title.trim().length === 0) {
        throw new GenerationValidationError(
          `outline provider output included a lesson with no title in module "${mod.title}"`,
        );
      }
      if (lesson.topics !== undefined) {
        if (!Array.isArray(lesson.topics)) {
          throw new GenerationValidationError(
            `outline provider output's lesson "${lesson.title}" has a "topics" field that is not an array`,
          );
        }
        for (const topic of lesson.topics) {
          if (!topic || typeof topic.title !== "string" || topic.title.trim().length === 0) {
            throw new GenerationValidationError(
              `outline provider output's lesson "${lesson.title}" included a topic with no title`,
            );
          }
        }
      }
    }
  }

  const previous = await tx.outlineVersion.findFirst({
    where: { courseId: job.courseId },
    orderBy: { version: "desc" },
  });
  const nextVersion = (previous?.version ?? 0) + 1;

  let totalDuration = 0;
  let hasAnyDuration = false;
  for (const mod of modulesInput) {
    for (const lesson of mod.lessons) {
      if (typeof lesson.duration === "number") {
        totalDuration += lesson.duration;
        hasAnyDuration = true;
      }
    }
  }

  const created = await tx.outlineVersion.create({
    data: {
      courseId: job.courseId,
      canonicalBriefVersionId,
      researchRunId: snapshot.researchRunId ?? null,
      strategyVersionId,
      generationJobId: job.id,
      version: nextVersion,
      title: output.title,
      summary: output.summary ?? null,
      status: "IN_REVIEW",
      totalDuration: hasAnyDuration ? totalDuration : null,
    },
  });

  let moduleOrder = 0;
  for (const mod of modulesInput) {
    moduleOrder += 1;
    const createdModule = await tx.module.create({
      data: {
        courseId: job.courseId,
        outlineVersionId: created.id,
        order: moduleOrder,
        title: mod.title,
        objective: mod.objective ?? null,
        duration: typeof mod.duration === "number" ? mod.duration : null,
      },
    });

    let lessonOrder = 0;
    for (const lesson of mod.lessons) {
      lessonOrder += 1;
      const createdLesson = await tx.lesson.create({
        data: {
          courseId: job.courseId,
          moduleId: createdModule.id,
          order: lessonOrder,
          title: lesson.title,
          objective: lesson.objective ?? null,
          duration: typeof lesson.duration === "number" ? lesson.duration : null,
        },
      });

      let topicOrder = 0;
      for (const topic of lesson.topics ?? []) {
        topicOrder += 1;
        await tx.topic.create({
          data: { lessonId: createdLesson.id, order: topicOrder, title: topic.title },
        });
      }
    }
  }

  return { targetType: "OutlineVersion", targetId: created.id };
}

// ---------------------------------------------------------------------------
// Task 10 (Outline Workspace): editable draft/version workflow, CRUD,
// restore, targeted regeneration, dependency-impact preview, and quality
// warnings.
// ---------------------------------------------------------------------------

interface DraftIdMap {
  moduleIdMap: Map<string, string>;
  lessonIdMap: Map<string, string>;
  topicIdMap: Map<string, string>;
}

interface DraftContext {
  version: PrismaOutlineVersion;
  modules: PrismaModule[];
  lessons: PrismaLesson[];
  topics: PrismaTopic[];
  idMap: DraftIdMap | null;
  forked: boolean;
}

/**
 * Task 10, decision 6: "once a version is APPROVED, it is immutable;
 * editing an approved version creates a new DRAFT OutlineVersion;
 * subsequent manual edits to that SAME unapproved draft may update that
 * draft in place rather than forking a new version per keystroke."
 *
 * Deep-copies every Module/Lesson/Topic row of `previous` into NEW rows
 * under a brand-new OutlineVersion (status IN_REVIEW), preserving order
 * and content exactly, and stamping each new Module/Lesson with
 * `forkedFromId` pointing back at the row it was copied from - the lineage
 * breadcrumb invalidateScriptsForApprovedOutline (lifecycle/outlineDependencyInvalidation.ts) and restoreOutlineVersion
 * rely on. The previous version's own rows are never modified - this is
 * what keeps it immutable history (decision 2/6).
 *
 * Honest limitation: the
 * new draft's Module/Lesson/Topic rows get NEW ids here, not the same ids
 * as `previous`'s rows - OutlineVersion being the only versioning boundary
 * (decision 2, no ModuleVersion/LessonVersion) means a version's rows
 * cannot be shared/mutated-in-place across the version that must stay
 * immutable and the new draft that must be independently editable at the
 * same time. `forkedFromId` lineage is the mitigation this task uses
 * instead of literal id stability - sufficient for targeted staleness and
 * restore, but not for "Lesson.id itself never changes," which remains
 * an open design question.
 */
// UX-3C.5A.4A.2a: callable ONLY from resolveDraftForEditingInTx and restoreDraftUnderCourseLock (the Course row lock is already held; the version number below is allocated under it).
async function forkDraftFromCurrent(tx: Tx, previous: PrismaOutlineVersion): Promise<DraftContext> {
  const modules = await tx.module.findMany({ where: { outlineVersionId: previous.id }, orderBy: { order: "asc" } });
  const moduleIds = modules.map((m) => m.id);
  const lessons = moduleIds.length
    ? await tx.lesson.findMany({ where: { moduleId: { in: moduleIds } }, orderBy: { order: "asc" } })
    : [];
  const lessonIds = lessons.map((l) => l.id);
  const topics = lessonIds.length
    ? await tx.topic.findMany({ where: { lessonId: { in: lessonIds } }, orderBy: { order: "asc" } })
    : [];

  const nextVersionRow = await tx.outlineVersion.findFirst({
    where: { courseId: previous.courseId },
    orderBy: { version: "desc" },
  });
  const nextVersion = (nextVersionRow?.version ?? previous.version) + 1;

  const draftVersion = await tx.outlineVersion.create({
    data: {
      courseId: previous.courseId,
      canonicalBriefVersionId: previous.canonicalBriefVersionId,
      researchRunId: previous.researchRunId,
      strategyVersionId: previous.strategyVersionId,
      version: nextVersion,
      title: previous.title,
      summary: previous.summary,
      status: "IN_REVIEW",
      totalDuration: previous.totalDuration,
    },
  });

  const moduleIdMap = new Map<string, string>();
  const lessonIdMap = new Map<string, string>();
  const topicIdMap = new Map<string, string>();
  const newModules: PrismaModule[] = [];
  const newLessons: PrismaLesson[] = [];
  const newTopics: PrismaTopic[] = [];

  for (const m of modules) {
    const nm = await tx.module.create({
      data: {
        courseId: previous.courseId,
        outlineVersionId: draftVersion.id,
        order: m.order,
        title: m.title,
        objective: m.objective,
        duration: m.duration,
        reviewStatus: m.reviewStatus,
        forkedFromId: m.id,
      },
    });
    moduleIdMap.set(m.id, nm.id);
    newModules.push(nm);

    for (const l of lessons.filter((l) => l.moduleId === m.id)) {
      const nl = await tx.lesson.create({
        data: {
          courseId: previous.courseId,
          moduleId: nm.id,
          order: l.order,
          title: l.title,
          objective: l.objective,
          duration: l.duration,
          reviewStatus: l.reviewStatus,
          forkedFromId: l.id,
        },
      });
      lessonIdMap.set(l.id, nl.id);
      newLessons.push(nl);

      for (const t of topics.filter((t) => t.lessonId === l.id)) {
        const nt = await tx.topic.create({ data: { lessonId: nl.id, order: t.order, title: t.title } });
        topicIdMap.set(t.id, nt.id);
        newTopics.push(nt);
      }
    }
  }

  return {
    version: draftVersion,
    modules: newModules,
    lessons: newLessons,
    topics: newTopics,
    idMap: { moduleIdMap, lessonIdMap, topicIdMap },
    forked: true,
  };
}

/**
 * UX-3C.5A.4A.2a. Reads a version's full tree inside the caller's transaction (same query shapes as forkDraftFromCurrent). Used only where the Course lock is already held.
 */
async function loadFullInTx(tx: Tx, version: PrismaOutlineVersion) {
  const modules = await tx.module.findMany({ where: { outlineVersionId: version.id }, orderBy: { order: "asc" } });
  const moduleIds = modules.map((m) => m.id);
  const lessons = moduleIds.length
    ? await tx.lesson.findMany({ where: { moduleId: { in: moduleIds } }, orderBy: { order: "asc" } })
    : [];
  const lessonIds = lessons.map((l) => l.id);
  const topics = lessonIds.length
    ? await tx.topic.findMany({ where: { lessonId: { in: lessonIds } }, orderBy: { order: "asc" } })
    : [];
  return { modules, lessons, topics };
}

/**
 * UX-3C.5A.4A.2a-Fix1 (F27). EVERY mutation of an outline draft - creating one (edit-fork, restore) AND editing an existing IN_REVIEW draft in place - runs inside ONE Course-locked
 * transaction (withCourseLockedTransaction: Course row lock first, then everything below, no nested transaction, no external call):
 *   1. Archive state is re-read from the locked Course row (assertCourseWritable): an archived course cannot be mutated, including an existing IN_REVIEW draft.
 *   2. The latest version (maximum version across ALL statuses) is re-read under the lock.
 *   3. Its canonical basis must still be the course's CURRENT canonical brief (OUTLINE_BASIS_SUPERSEDED otherwise) - this now applies to an existing IN_REVIEW draft too, so a draft whose
 *      basis was superseded (possibly just before this request obtained the lock) is never modified. Historical versions are never changed or rebased and stay readable.
 *   4. An IN_REVIEW latest is edited in place; any other latest is forked into a new draft (version number allocated from the maximum across all statuses, under the lock).
 *   5. The caller's mutation then runs on the SAME transaction client; a throw rolls back the mutation AND any fork created in this request.
 */
const OUTLINE_BASIS_SUPERSEDED_DRAFT_MESSAGE =
  "This outline was built from a canonical brief that has since been superseded. Generate a new outline instead of editing or restoring it.";

async function assertDraftBasisCurrent(
  tx: Tx,
  courseId: string,
  base: PrismaOutlineVersion,
  course: { approvedStrategyVersionId: string | null },
): Promise<void> {
  const current = await readCurrentCanonicalBrief(tx, courseId);
  if (!current || base.canonicalBriefVersionId !== current.id) {
    throw new CodedHttpError(409, "OUTLINE_BASIS_SUPERSEDED", OUTLINE_BASIS_SUPERSEDED_DRAFT_MESSAGE);
  }
  // UX-3C.5A.4A.2b (F29): editing / forking / restoring also requires the outline's recorded Strategy basis to still be valid (null strategyVersionId = not checked).
  await assertStrategyBasisForOutline(tx, {
    courseId,
    strategyVersionId: base.strategyVersionId,
    approvedStrategyVersionId: course.approvedStrategyVersionId,
    currentCanonicalId: current.id,
  });
}

/** Steps 2-4 above; the Course lock is already held and the course is known to be writable. */
async function resolveDraftForEditingInTx(tx: Tx, courseId: string, course: { approvedStrategyVersionId: string | null }): Promise<DraftContext> {
  const latest = await tx.outlineVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
  if (!latest) throw new HttpError(404, "This course has no outline yet to edit");
  await assertDraftBasisCurrent(tx, courseId, latest, course);
  if (latest.status === "IN_REVIEW") {
    const tree = await loadFullInTx(tx, latest);
    return { version: latest, ...tree, idMap: null, forked: false };
  }
  return forkDraftFromCurrent(tx, latest);
}

/** Restore: forks a new draft from a historical version whose basis is still the current canonical brief; one Course-locked transaction. */
async function restoreDraftUnderCourseLock(workspaceId: string, courseId: string, versionId: string): Promise<DraftContext> {
  return withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course): Promise<DraftContext> => {
    assertCourseWritable(course);
    const found = await tx.outlineVersion.findUnique({ where: { id: versionId } });
    if (!found || found.courseId !== courseId) throw new HttpError(404, "Outline version not found");
    await assertDraftBasisCurrent(tx, courseId, found, course);
    return forkDraftFromCurrent(tx, found);
  });
}

/**
 * Task 10, decision 6 (editing resolves the latest draft or forks a new one) - now one Course-locked transaction with the mutation inside it (see the comment above). `mutate` receives the
 * transaction client and the resolved draft and must perform ALL of its writes through that client (never the global prisma, never prisma.$transaction). Returns the wire draft, reloaded
 * after commit.
 */
async function mutateOutlineDraft(
  workspaceId: string,
  courseId: string,
  mutate: (tx: Tx, draft: DraftContext) => Promise<void>,
): Promise<OutlineVersion> {
  const versionId = await withCourseLockedTransaction(prisma, workspaceId, courseId, async (tx, course) => {
    assertCourseWritable(course);
    const draft = await resolveDraftForEditingInTx(tx, courseId, course);
    await mutate(tx, draft);
    return draft.version.id;
  });
  return reload(courseId, versionId);
}

function translate(idMap: DraftIdMap | null, kind: keyof DraftIdMap, id: string): string {
  if (!idMap) return id;
  return idMap[kind].get(id) ?? id;
}

async function reload(courseId: string, versionId: string): Promise<OutlineVersion> {
  const { version, modules, lessons, topics } = await loadFull(versionId);
  if (version.courseId !== courseId) throw new HttpError(404, "Outline version not found");
  return toWireOutlineVersion(version, modules, lessons, topics);
}

export async function editOutlineModule(
  workspaceId: string,
  courseId: string,
  moduleId: string,
  input: EditOutlineModuleInput,
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetId = translate(draft.idMap, "moduleIdMap", moduleId);
    const mod = draft.modules.find((m) => m.id === targetId);
    if (!mod) throw new HttpError(404, "Module not found in the current outline draft");
    await tx.module.update({
      where: { id: targetId },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.objective !== undefined ? { objective: input.objective } : {}),
        ...(input.duration !== undefined ? { duration: input.duration } : {}),
        reviewStatus: "PENDING",
      },
    });
  });
}

export async function addOutlineModule(
  workspaceId: string,
  courseId: string,
  input: AddOutlineModuleInput,
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const maxOrder = draft.modules.reduce((max, m) => Math.max(max, m.order), 0);
    await tx.module.create({
      data: {
        courseId,
        outlineVersionId: draft.version.id,
        order: maxOrder + 1,
        title: input.title,
        objective: input.objective ?? null,
        duration: input.duration ?? null,
      },
    });
  });
}

/**
 * Task 10, decision 14 (delete safety): always safe to hard-delete here -
 * a module can only ever be deleted from a DRAFT (IN_REVIEW) version
 * (mutateOutlineDraft forks a new draft before editing an approved
 * one), and Script/Slide generation is only ever allowed against lessons
 * belonging to the course's currently-APPROVED outline version
 * (scripts.service.ts's buildScriptInputSnapshot explicitly rejects any
 * other lesson) - so a lesson/module row that only ever existed inside an
 * unapproved draft can never have a downstream Script/Slide row pointing
 * at it. The previously-approved version's own rows (which Script/Slide
 * DO reference) are never touched by this.
 */
export async function deleteOutlineModule(workspaceId: string, courseId: string, moduleId: string): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetId = translate(draft.idMap, "moduleIdMap", moduleId);
    const mod = draft.modules.find((m) => m.id === targetId);
    if (!mod) throw new HttpError(404, "Module not found in the current outline draft");
    const lessonIds = draft.lessons.filter((l) => l.moduleId === targetId).map((l) => l.id);
    if (lessonIds.length) {
      await tx.topic.deleteMany({ where: { lessonId: { in: lessonIds } } });
      await tx.lesson.deleteMany({ where: { id: { in: lessonIds } } });
    }
    await tx.module.delete({ where: { id: targetId } });
  });
}

export async function reorderOutlineModules(
  workspaceId: string,
  courseId: string,
  orderedModuleIds: string[],
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const translatedIds = orderedModuleIds.map((id) => translate(draft.idMap, "moduleIdMap", id));
    const draftIds = new Set(draft.modules.map((m) => m.id));
    if (translatedIds.length !== draftIds.size || !translatedIds.every((id) => draftIds.has(id))) {
      throw new HttpError(400, "orderedIds must be exactly the current draft's module ids");
    }
    for (const [idx, id] of translatedIds.entries()) await tx.module.update({ where: { id }, data: { order: idx + 1 } });
  });
}

export async function editOutlineLesson(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  input: EditOutlineLessonInput,
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetId = translate(draft.idMap, "lessonIdMap", lessonId);
    const lesson = draft.lessons.find((l) => l.id === targetId);
    if (!lesson) throw new HttpError(404, "Lesson not found in the current outline draft");
    await tx.lesson.update({
      where: { id: targetId },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.objective !== undefined ? { objective: input.objective } : {}),
        ...(input.duration !== undefined ? { duration: input.duration } : {}),
        reviewStatus: "PENDING",
      },
    });
  });
}

export async function addOutlineLesson(
  workspaceId: string,
  courseId: string,
  moduleId: string,
  input: AddOutlineLessonInput,
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetModuleId = translate(draft.idMap, "moduleIdMap", moduleId);
    const mod = draft.modules.find((m) => m.id === targetModuleId);
    if (!mod) throw new HttpError(404, "Module not found in the current outline draft");
    const maxOrder = draft.lessons.filter((l) => l.moduleId === targetModuleId).reduce((max, l) => Math.max(max, l.order), 0);
    await tx.lesson.create({
      data: {
        courseId,
        moduleId: targetModuleId,
        order: maxOrder + 1,
        title: input.title,
        objective: input.objective ?? null,
        duration: input.duration ?? null,
      },
    });
  });
}

/** See deleteOutlineModule's doc comment - same delete-safety reasoning, one level down. */
export async function deleteOutlineLesson(workspaceId: string, courseId: string, lessonId: string): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetId = translate(draft.idMap, "lessonIdMap", lessonId);
    const lesson = draft.lessons.find((l) => l.id === targetId);
    if (!lesson) throw new HttpError(404, "Lesson not found in the current outline draft");
    await tx.topic.deleteMany({ where: { lessonId: targetId } });
    await tx.lesson.delete({ where: { id: targetId } });
  });
}

export async function reorderOutlineLessons(
  workspaceId: string,
  courseId: string,
  moduleId: string,
  orderedLessonIds: string[],
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetModuleId = translate(draft.idMap, "moduleIdMap", moduleId);
    const translatedIds = orderedLessonIds.map((id) => translate(draft.idMap, "lessonIdMap", id));
    const moduleLessonIds = new Set(draft.lessons.filter((l) => l.moduleId === targetModuleId).map((l) => l.id));
    if (translatedIds.length !== moduleLessonIds.size || !translatedIds.every((id) => moduleLessonIds.has(id))) {
      throw new HttpError(400, "orderedIds must be exactly this module's current draft lesson ids");
    }
    for (const [idx, id] of translatedIds.entries()) await tx.lesson.update({ where: { id }, data: { order: idx + 1 } });
  });
}

export async function editOutlineTopic(
  workspaceId: string,
  courseId: string,
  topicId: string,
  input: EditOutlineTopicInput,
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetId = translate(draft.idMap, "topicIdMap", topicId);
    const topic = draft.topics.find((t) => t.id === targetId);
    if (!topic) throw new HttpError(404, "Topic not found in the current outline draft");
    await tx.topic.update({ where: { id: targetId }, data: { title: input.title } });
    await tx.lesson.update({ where: { id: topic.lessonId }, data: { reviewStatus: "PENDING" } });
  });
}

export async function addOutlineTopic(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  input: AddOutlineTopicInput,
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetLessonId = translate(draft.idMap, "lessonIdMap", lessonId);
    const lesson = draft.lessons.find((l) => l.id === targetLessonId);
    if (!lesson) throw new HttpError(404, "Lesson not found in the current outline draft");
    const maxOrder = draft.topics.filter((t) => t.lessonId === targetLessonId).reduce((max, t) => Math.max(max, t.order), 0);
    await tx.topic.create({ data: { lessonId: targetLessonId, order: maxOrder + 1, title: input.title } });
    await tx.lesson.update({ where: { id: targetLessonId }, data: { reviewStatus: "PENDING" } });
  });
}

export async function deleteOutlineTopic(workspaceId: string, courseId: string, topicId: string): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetId = translate(draft.idMap, "topicIdMap", topicId);
    const topic = draft.topics.find((t) => t.id === targetId);
    if (!topic) throw new HttpError(404, "Topic not found in the current outline draft");
    await tx.topic.delete({ where: { id: targetId } });
    await tx.lesson.update({ where: { id: topic.lessonId }, data: { reviewStatus: "PENDING" } });
  });
}

export async function reorderOutlineTopics(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  orderedTopicIds: string[],
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetLessonId = translate(draft.idMap, "lessonIdMap", lessonId);
    const translatedIds = orderedTopicIds.map((id) => translate(draft.idMap, "topicIdMap", id));
    const lessonTopicIds = new Set(draft.topics.filter((t) => t.lessonId === targetLessonId).map((t) => t.id));
    if (translatedIds.length !== lessonTopicIds.size || !translatedIds.every((id) => lessonTopicIds.has(id))) {
      throw new HttpError(400, "orderedIds must be exactly this lesson's current draft topic ids");
    }
    for (const [idx, id] of translatedIds.entries()) await tx.topic.update({ where: { id }, data: { order: idx + 1 } });
  });
}

/**
 * Task 10, decision 7: lightweight module/lesson review state - set to
 * APPROVED explicitly by a reviewer action; any subsequent edit to that
 * same module/lesson resets it to PENDING (see editOutlineModule/
 * editOutlineLesson above). This is intentionally NOT the same thing as
 * OutlineVersion.status/Course.approvedOutlineVersionId - see this
 * function's module-level counterpart's doc comment on the Prisma model.
 */
export async function setModuleReviewStatus(
  workspaceId: string,
  courseId: string,
  moduleId: string,
  approved: boolean,
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetId = translate(draft.idMap, "moduleIdMap", moduleId);
    const mod = draft.modules.find((m) => m.id === targetId);
    if (!mod) throw new HttpError(404, "Module not found in the current outline draft");
    await tx.module.update({ where: { id: targetId }, data: { reviewStatus: approved ? "APPROVED" : "PENDING" } });
  });
}

export async function setLessonReviewStatus(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  approved: boolean,
): Promise<OutlineVersion> {
  return mutateOutlineDraft(workspaceId, courseId, async (tx, draft) => {
    const targetId = translate(draft.idMap, "lessonIdMap", lessonId);
    const lesson = draft.lessons.find((l) => l.id === targetId);
    if (!lesson) throw new HttpError(404, "Lesson not found in the current outline draft");
    await tx.lesson.update({ where: { id: targetId }, data: { reviewStatus: approved ? "APPROVED" : "PENDING" } });
  });
}

/**
 * Task 10, decision 11 (restore): mirrors scripts.service.ts's
 * restoreScriptVersion - but, since OutlineVersion is a whole-course
 * snapshot (not a per-lesson row), "restore" here means forking a brand
 * new draft OutlineVersion whose Module/Lesson/Topic content is a verbatim
 * copy of the chosen historical version's (via forkDraftFromCurrent,
 * reused directly), never deleting or renumbering anything newer. The
 * forked draft's lineage points back at the RESTORED version's rows (not
 * at whatever was previously current), so a later approval of this
 * restored draft correctly diffs against the outline that's actually being
 * superseded at that time (the course's current approved version),
 * recomputing dependencies exactly as decision 11 requires.
 */
export async function restoreOutlineVersion(
  workspaceId: string,
  courseId: string,
  versionId: string,
): Promise<OutlineVersion> {
  const draft = await restoreDraftUnderCourseLock(workspaceId, courseId, versionId);
  return reload(courseId, draft.version.id);
}

/**
 * Task 10, decision 10/11: dependency-impact preview for a module or
 * lesson - "the backend should return/expose which lessons/scripts/slides
 * would be affected" before a change/regeneration/approval actually runs.
 * Computed against the course's CURRENTLY APPROVED outline version (the
 * only version that can have live downstream Script/Slide content at all -
 * see deleteOutlineModule's doc comment) rather than the draft, since the
 * draft itself has no scripts/slides yet to report on.
 */
export async function getLessonImpact(workspaceId: string, courseId: string, lessonId: string): Promise<OutlineImpact> {
  await getOwnedCourse(workspaceId, courseId);
  const liveStatuses: StageStatus[] = ["IN_REVIEW", "APPROVED", "WAIVED"];
  const scripts = await prisma.scriptVersion.findMany({ where: { lessonId, courseId, status: { in: liveStatuses } } });
  const scriptIds = scripts.map((s) => s.id);
  const slides = scriptIds.length
    ? await prisma.slideDeckVersion.findMany({
        where: { scriptVersionId: { in: scriptIds }, courseId, status: { in: liveStatuses } },
      })
    : [];
  return {
    affectedLessonIds: [lessonId],
    affectedScriptVersionIds: scriptIds,
    affectedSlideDeckVersionIds: slides.map((s) => s.id),
  };
}

export async function getModuleImpact(workspaceId: string, courseId: string, moduleId: string): Promise<OutlineImpact> {
  await getOwnedCourse(workspaceId, courseId);
  const lessons = await prisma.lesson.findMany({ where: { moduleId, courseId } });
  const lessonIds = lessons.map((l) => l.id);
  if (lessonIds.length === 0) {
    return { affectedLessonIds: [], affectedScriptVersionIds: [], affectedSlideDeckVersionIds: [] };
  }
  const liveStatuses: StageStatus[] = ["IN_REVIEW", "APPROVED", "WAIVED"];
  const scripts = await prisma.scriptVersion.findMany({
    where: { lessonId: { in: lessonIds }, courseId, status: { in: liveStatuses } },
  });
  const scriptIds = scripts.map((s) => s.id);
  const slides = scriptIds.length
    ? await prisma.slideDeckVersion.findMany({
        where: { scriptVersionId: { in: scriptIds }, courseId, status: { in: liveStatuses } },
      })
    : [];
  return {
    affectedLessonIds: lessonIds,
    affectedScriptVersionIds: scriptIds,
    affectedSlideDeckVersionIds: slides.map((s) => s.id),
  };
}

/**
 * Task 10, decision 9: resolves the Task 9 readiness/context for a
 * TARGETED MODULE regeneration quote - mirrors buildOutlineInputSnapshot
 * above but scoped to one module of the course's current draft, carrying
 * `moduleId` (and the module's own current content, for the AI to revise)
 * alongside the same upstream canonical/strategy/research context. Used by
 * generation.service.ts's estimateCreditsForStage for stage
 * "outline_module".
 */
export async function buildOutlineModuleInputSnapshot(
  courseId: string,
  stageInput: { moduleId?: string; instructions?: string } | undefined,
): Promise<Record<string, unknown>> {
  const moduleId = stageInput?.moduleId;
  if (!moduleId) {
    throw new HttpError(400, "moduleId is required to regenerate a module");
  }
  const base = await buildOutlineInputSnapshot(courseId);
  const mod = await prisma.module.findUnique({ where: { id: moduleId }, include: { lessons: true } });
  if (!mod || mod.courseId !== courseId) {
    throw new HttpError(404, "Module not found");
  }
  return {
    ...base,
    scope: "module",
    moduleId,
    // Fix2/F36: the exact OutlineVersion the targeted module belongs to, recorded in the immutable quote snapshot so job creation can verify the target identity under the Course lock.
    outlineVersionId: mod.outlineVersionId,
    currentModule: {
      title: mod.title,
      objective: mod.objective,
      duration: mod.duration,
      lessons: mod.lessons
        .sort((a, b) => a.order - b.order)
        .map((l) => ({ title: l.title, objective: l.objective, duration: l.duration })),
    },
    instructions: stageInput?.instructions ?? null,
  };
}

/** Same as buildOutlineModuleInputSnapshot, scoped to one lesson - stage "outline_lesson". */
export async function buildOutlineLessonInputSnapshot(
  courseId: string,
  stageInput: { lessonId?: string; instructions?: string } | undefined,
): Promise<Record<string, unknown>> {
  const lessonId = stageInput?.lessonId;
  if (!lessonId) {
    throw new HttpError(400, "lessonId is required to regenerate a lesson");
  }
  const base = await buildOutlineInputSnapshot(courseId);
  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }
  const parentModule = await prisma.module.findUnique({ where: { id: lesson.moduleId } });
  if (!parentModule || parentModule.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }
  return {
    ...base,
    scope: "lesson",
    lessonId,
    moduleId: lesson.moduleId,
    // Fix2/F36: the exact OutlineVersion of the lesson's module (see buildOutlineModuleInputSnapshot).
    outlineVersionId: parentModule.outlineVersionId,
    currentLesson: { title: lesson.title, objective: lesson.objective, duration: lesson.duration },
    instructions: stageInput?.instructions ?? null,
  };
}

/**
 * Worker stage-success handler for "outline_module" (Task 10, decision 8):
 * applies the provider's revised module content to the SAME module row
 * in-place (within the course's current draft - forking to a draft, if the
 * current version is approved, happens via mutateOutlineDraft/resolveDraftForEditingInTx BEFORE
 * the quote/job is even created - see outline.controller.ts's regenerate
 * handler), replacing its lessons wholesale with the regenerated set.
 * Preserves every OTHER module untouched (decision 8: "preserve unrelated
 * outline content"). Validates the provider's output against the same
 * domain invariants handleOutlineSuccess already applies to a single
 * module/its lessons before writing anything.
 */
export async function handleOutlineModuleSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  const snapshot = (job.inputSnapshot as { stageInput?: { moduleId?: string } } | null)?.stageInput ?? {};
  const moduleId = snapshot.moduleId;
  if (!moduleId) throw new Error("outline_module job is missing moduleId in its input snapshot");

  const output = result.output as unknown as OutlineModuleOutput;
  if (!output.title || typeof output.title !== "string" || output.title.trim().length === 0) {
    throw new GenerationValidationError("outline module regeneration output must include a non-empty title");
  }
  const lessonsInput = Array.isArray(output.lessons) ? output.lessons : [];
  if (lessonsInput.length === 0) {
    throw new GenerationValidationError("outline module regeneration output must include at least one lesson");
  }
  for (const lesson of lessonsInput) {
    if (!lesson.title || typeof lesson.title !== "string" || lesson.title.trim().length === 0) {
      throw new GenerationValidationError("outline module regeneration output included a lesson with no title");
    }
  }

  const mod = await tx.module.findUnique({ where: { id: moduleId } });
  if (!mod) throw new Error("outline_module job's target module no longer exists");

  const existingLessons = await tx.lesson.findMany({ where: { moduleId } });
  const existingLessonIds = existingLessons.map((l) => l.id);
  if (existingLessonIds.length) {
    await tx.topic.deleteMany({ where: { lessonId: { in: existingLessonIds } } });
    await tx.lesson.deleteMany({ where: { id: { in: existingLessonIds } } });
  }

  await tx.module.update({
    where: { id: moduleId },
    data: {
      title: output.title,
      objective: output.objective ?? null,
      duration: typeof output.duration === "number" ? output.duration : null,
      reviewStatus: "PENDING",
    },
  });

  let lessonOrder = 0;
  for (const lesson of lessonsInput) {
    lessonOrder += 1;
    const createdLesson = await tx.lesson.create({
      data: {
        courseId: job.courseId,
        moduleId,
        order: lessonOrder,
        title: lesson.title,
        objective: lesson.objective ?? null,
        duration: typeof lesson.duration === "number" ? lesson.duration : null,
      },
    });
    let topicOrder = 0;
    for (const topic of lesson.topics ?? []) {
      topicOrder += 1;
      await tx.topic.create({ data: { lessonId: createdLesson.id, order: topicOrder, title: topic.title } });
    }
  }

  return { targetType: "Module", targetId: moduleId };
}

/**
 * Worker stage-success handler for "outline_lesson" (Task 10, decision 8):
 * same approach as handleOutlineModuleSuccess, one level down - replaces
 * just the targeted lesson's own fields (and topics) in place, leaving
 * every other lesson (in this module or any other) untouched.
 */
export async function handleOutlineLessonSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  const snapshot = (job.inputSnapshot as { stageInput?: { lessonId?: string } } | null)?.stageInput ?? {};
  const lessonId = snapshot.lessonId;
  if (!lessonId) throw new Error("outline_lesson job is missing lessonId in its input snapshot");

  const output = result.output as unknown as OutlineLessonOutput;
  if (!output.title || typeof output.title !== "string" || output.title.trim().length === 0) {
    throw new GenerationValidationError("outline lesson regeneration output must include a non-empty title");
  }

  const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson) throw new Error("outline_lesson job's target lesson no longer exists");

  await tx.topic.deleteMany({ where: { lessonId } });
  await tx.lesson.update({
    where: { id: lessonId },
    data: {
      title: output.title,
      objective: output.objective ?? null,
      duration: typeof output.duration === "number" ? output.duration : null,
      reviewStatus: "PENDING",
    },
  });
  let topicOrder = 0;
  for (const topic of output.topics ?? []) {
    topicOrder += 1;
    await tx.topic.create({ data: { lessonId, order: topicOrder, title: topic.title } });
  }

  return { targetType: "Lesson", targetId: lessonId };
}

/**
 * Task 10, decision 12: required quality-check WARNINGS (never
 * hard-blocking). Deterministic, explicit rules only - no AI/pedagogical
 * scoring:
 *  - a module with no lessons, or a lesson with no topics -> warning.
 *  - a lesson with no objective -> warning.
 *  - two lessons sharing the exact same non-empty objective text -> a
 *    duplicate-objective warning on the second occurrence.
 *  - the outline's own totalDuration vs. an explicit target duration (not
 *    computed here - see OUTLINE_DURATION_TOLERANCE_RATIO below) outside a
 *    configurable tolerance.
 */
// No default duration tolerance is defined. Rather than
// assume one, this stays unset by default - the duration-tolerance check
// below is skipped entirely until an operator explicitly sets
// OUTLINE_DURATION_TOLERANCE_RATIO (e.g. "0.2" for +/-20%). This is a
// deliberate decision:
// no undocumented product assumption ships silently as a de facto
// threshold. Once a real value is decided, setting the env var is the only
// change needed - no code change required.
const OUTLINE_DURATION_TOLERANCE_RATIO: number | undefined = (() => {
  const raw = process.env.OUTLINE_DURATION_TOLERANCE_RATIO;
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
})();
export function computeOutlineQualityWarnings(
  version: OutlineVersion,
  targetTotalDurationMinutes?: number | null,
): OutlineQualityWarning[] {
  const warnings: OutlineQualityWarning[] = [];
  const seenObjectives = new Map<string, string>();

  for (const mod of version.modules) {
    if (mod.lessons.length === 0) {
      warnings.push({ code: "module_with_no_lessons", message: `Module "${mod.title}" has no lessons.`, moduleId: mod.id });
    }
    for (const lesson of mod.lessons) {
      if (!lesson.objective || lesson.objective.trim().length === 0) {
        warnings.push({
          code: "missing_objective",
          message: `Lesson "${lesson.title}" has no learning objective.`,
          moduleId: mod.id,
          lessonId: lesson.id,
        });
      } else {
        const key = lesson.objective.trim().toLowerCase();
        const dupeOf = seenObjectives.get(key);
        if (dupeOf) {
          warnings.push({
            code: "duplicate_objective",
            message: `Lesson "${lesson.title}" has the same objective as lesson "${dupeOf}".`,
            moduleId: mod.id,
            lessonId: lesson.id,
          });
        } else {
          seenObjectives.set(key, lesson.title);
        }
      }
      if (lesson.topics.length === 0) {
        warnings.push({
          code: "lesson_with_no_topics",
          message: `Lesson "${lesson.title}" has no topics.`,
          moduleId: mod.id,
          lessonId: lesson.id,
        });
      }
    }
  }

  if (
    OUTLINE_DURATION_TOLERANCE_RATIO !== undefined &&
    typeof targetTotalDurationMinutes === "number" &&
    typeof version.totalDuration === "number"
  ) {
    const lower = targetTotalDurationMinutes * (1 - OUTLINE_DURATION_TOLERANCE_RATIO);
    const upper = targetTotalDurationMinutes * (1 + OUTLINE_DURATION_TOLERANCE_RATIO);
    if (version.totalDuration < lower || version.totalDuration > upper) {
      warnings.push({
        code: "duration_out_of_tolerance",
        message: `This outline totals ${version.totalDuration} minute(s), outside the target ${targetTotalDurationMinutes} minute(s) +/- ${Math.round(
          OUTLINE_DURATION_TOLERANCE_RATIO * 100,
        )}%.`,
      });
    }
  }

  return warnings;
}

export async function getOutlineQualityWarnings(
  workspaceId: string,
  courseId: string,
  versionId: string,
): Promise<OutlineQualityWarning[]> {
  const version = await getOutlineVersion(workspaceId, courseId, versionId);
  const course = await prisma.course.findUnique({ where: { id: courseId } });
  const targetTotalDurationMinutes =
    typeof course?.estimatedLengthHours === "number" ? course.estimatedLengthHours * 60 : null;
  return computeOutlineQualityWarnings(version, targetTotalDurationMinutes);
}
