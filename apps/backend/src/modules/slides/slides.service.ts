import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import type { SlideDeckVersion as PrismaSlideDeckVersion, GenerationJob as PrismaGenerationJob, Prisma } from "@prisma/client";
import { slideDeckAiOutputSchema } from "@ai-course-builder/shared";
import type { EditSlideDeckInput, Slide, SlideDeckVersion } from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { GenerationValidationError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";
import { storageAdapter } from "../../lib/storage";
import { cleanUpAfterUnfencedPublicationError, type PublicationPhase } from "../generation/storageCleanup";
import { presentationProvider } from "../../providers/presentation/registry";
import { PresentationRenderError } from "../../providers/presentation/types";
// TASK 15A (Video Generation Foundation): video.service.ts's own targeted
// staleness function, called below from the exact point where an older
// approved SlideDeckVersion is superseded - see that function's own doc
// comment. No cycle: video.service.ts never imports anything from this
// module.
import { staleVideosForDeckVersions } from "../video/video.service";
import { fencedApprove, moveLessonPointer, readLessonPointer, runCourseFirstApprovalTransaction } from "../lifecycle/approvalFence";
import { assertApprovalParentCurrent, findScriptParentViolation, findStrategyBasisViolation } from "../lifecycle/dependencyValidators";
import { lockAndReadOwnedCourse, withIntakeTransaction } from "../courses/courses.intakeLock";

type Tx = Prisma.TransactionClient;

interface SlideDeckContentShape {
  slides: Slide[];
}

interface ScriptContentForMapping {
  sections?: { id?: string; heading?: string; content?: string }[];
}

function toWireSlideDeckVersion(row: PrismaSlideDeckVersion): SlideDeckVersion {
  const content = (row.slideJson ?? {}) as Partial<SlideDeckContentShape>;
  return {
    id: row.id,
    lessonId: row.lessonId,
    courseId: row.courseId,
    scriptVersionId: row.scriptVersionId,
    generationJobId: row.generationJobId,
    version: row.version,
    slides: content.slides ?? [],
    instructions: row.instructions,
    status: row.status.toLowerCase() as SlideDeckVersion["status"],
    // Task 7. Null until this version has been rendered at least once -
    // see renderSlideDeckVersion below. mimeType/size are denormalized onto
    // this row at render time (see schema.prisma's SlideDeckVersion
    // comment) so this never needs an extra Artifact join.
    pptxFile: row.pptxArtifactId
      ? {
          artifactId: row.pptxArtifactId,
          mimeType: row.pptxMimeType ?? "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          size: row.pptxFileSize ?? null,
          renderedAt: (row.pptxRenderedAt ?? row.updatedAt).toISOString(),
        }
      : null,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Resolves the owning course and the Lesson, and confirms the lesson
 * actually belongs to the course (404, not 403) - same convention as
 * scripts.service.ts's own getOwnedLesson, duplicated here rather than
 * imported to keep each stage module's ownership-resolution independent of
 * the others, exactly like outline/scripts/strategy each have their own
 * getOwned* helper rather than sharing one.
 */
async function getOwnedLesson(workspaceId: string, courseId: string, lessonId: string) {
  await getOwnedCourse(workspaceId, courseId);
  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }
  return lesson;
}

async function getCurrentSlideDeckVersionRow(lessonId: string): Promise<PrismaSlideDeckVersion | null> {
  return prisma.slideDeckVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
}

export async function listSlideDeckVersions(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<{ versions: SlideDeckVersion[]; approvedVersionId: string | null }> {
  const lesson = await getOwnedLesson(workspaceId, courseId, lessonId);
  const versions = await prisma.slideDeckVersion.findMany({ where: { lessonId }, orderBy: { version: "desc" } });
  return { versions: versions.map(toWireSlideDeckVersion), approvedVersionId: lesson.approvedSlideDeckVersionId };
}

export async function getSlideDeckVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<SlideDeckVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.slideDeckVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Slide deck version not found");
  }
  return toWireSlideDeckVersion(version);
}

/**
 * The "current" deck is the highest-version SlideDeckVersion for the lesson
 * - independent of which version (if any) is *approved*, exactly like
 * scripts.service.ts's getCurrentScript vs. Lesson.approvedScriptVersionId.
 * Returns null (not a 404) when the lesson has no deck yet.
 */
export async function getCurrentSlideDeck(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<SlideDeckVersion | null> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const latest = await getCurrentSlideDeckVersionRow(lessonId);
  return latest ? toWireSlideDeckVersion(latest) : null;
}

/**
 * Task 6's generation gate: a lesson is ready for slide generation only if
 * it has an explicit approved-script pointer AND that version's own status
 * is still live (APPROVED or WAIVED) - STALE blocks even if the pointer
 * itself hasn't been cleared. Scoped to one Lesson, not the whole Course -
 * unlike isScriptGenerationReady (Course-level, Task 5), slide approval is
 * already lesson-level, so its own readiness gate is too.
 */
export async function isSlideGenerationReady(lessonId: string): Promise<boolean> {
  const lesson = await prisma.lesson.findUnique({
    where: { id: lessonId },
    include: { approvedScriptVersion: true },
  });
  if (!lesson?.approvedScriptVersionId || !lesson.approvedScriptVersion) return false;
  return lesson.approvedScriptVersion.status === "APPROVED" || lesson.approvedScriptVersion.status === "WAIVED";
}

/**
 * Validates a full slide array against the ScriptVersion it claims to be
 * built from - shared by handleSlideDeckSuccess (AI-generated output) and
 * editSlideDeckVersion (a manual restructure), so "no orphan slides" and
 * "mapping references the correct upstream script" are enforced identically
 * regardless of how the slide array was produced. Returns a human-readable
 * reason the slides are invalid, or null if they're all valid.
 */
function findInvalidSlideReason(slides: Slide[], scriptVersionId: string, validSectionIds: Set<string>): string | null {
  if (slides.length === 0) {
    return "a slide deck must contain at least one slide";
  }
  const seenIds = new Set<string>();
  for (const [index, slide] of slides.entries()) {
    if (seenIds.has(slide.id)) {
      return `duplicate slide id "${slide.id}"`;
    }
    seenIds.add(slide.id);
    if (slide.order !== index + 1) {
      return `slide order must be sequential starting at 1 (slide "${slide.id}" has order ${slide.order} at position ${index + 1})`;
    }
    if (slide.mapping.scriptVersionId !== scriptVersionId) {
      return `slide "${slide.id}" maps to script version "${slide.mapping.scriptVersionId}", not this deck's own script version`;
    }
    if (!validSectionIds.has(slide.mapping.scriptSectionId)) {
      return `slide "${slide.id}" maps to a script section ("${slide.mapping.scriptSectionId}") that does not exist in the referenced script version`;
    }
  }
  return null;
}

function sectionIdsOf(scriptContentJson: unknown): Set<string> {
  const content = (scriptContentJson ?? {}) as ScriptContentForMapping;
  const sections = Array.isArray(content.sections) ? content.sections : [];
  return new Set(sections.map((s, idx) => s.id ?? `section-${idx + 1}`));
}

/**
 * Task 6: resolves the generation gate and every piece of authoritative
 * context a slide-generation job should be built from, exactly once, at
 * quote-creation time (same role as scripts.service.ts's
 * buildScriptInputSnapshot one stage further up the pipeline). The client
 * supplies only `lessonId` and optional `instructions`; the lesson's
 * approved ScriptVersion is resolved here, server-side - never trusted from
 * the client and never merely "the latest" script (Task 6's explicit
 * generation-gate requirement).
 */
export async function buildSlideDeckInputSnapshot(
  courseId: string,
  stageInput: { lessonId?: string; instructions?: string } | undefined,
): Promise<Record<string, unknown>> {
  const lessonId = stageInput?.lessonId;
  if (!lessonId) {
    throw new HttpError(400, "lessonId is required to generate a slide deck");
  }

  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }

  const ready = await isSlideGenerationReady(lessonId);
  if (!ready) {
    throw new HttpError(
      400,
      "This lesson does not have an approved (or waived) script yet; approve or waive a script version before generating slides",
    );
  }

  const scriptVersionId = lesson.approvedScriptVersionId as string;
  const scriptVersion = await prisma.scriptVersion.findUnique({ where: { id: scriptVersionId } });
  if (!scriptVersion) {
    // Defensive - isSlideGenerationReady() already implies this exists.
    throw new HttpError(400, "This lesson's approved script version could not be found");
  }

  const canonical = await prisma.canonicalBriefVersion.findFirst({
    where: { courseId, status: { in: ["APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });
  if (!canonical) {
    throw new HttpError(400, "This course has no confirmed canonical brief to build a slide deck from");
  }

  const course = await prisma.course.findUnique({ where: { id: courseId } });
  const scriptContent = (scriptVersion.contentJson ?? {}) as {
    lessonTitle?: string;
    content?: string;
    sections?: { id?: string; heading?: string; content?: string }[];
  };

  // TASK "KEEP MANUAL SCRIPT EDITS CONSISTENT WITH CANONICAL SCRIPT CONTENT":
  // a manually-edited approved ScriptVersion correctly has `sections: []`
  // (see scripts.service.ts's editScriptVersion - stale sections are
  // cleared, never carried forward, once the narration itself changes).
  // Passing that empty array straight through as `scriptSections` would
  // mean slide generation has NO section to map any slide onto, and -
  // before this fix - mockProvider.ts's buildSlideDeckOutput silently
  // substituted a generic, hardcoded placeholder ("Overview" / "This
  // lesson covers the core idea.") instead of the real edited narration,
  // which is exactly the "must use the CURRENT narration B" violation this
  // task calls out. The fix is here, at the one place `scriptSections` is
  // actually resolved for generation (both the mock and - structurally -
  // any real provider read this same snapshot field), rather than in the
  // provider: when there are no real structured sections, synthesize
  // exactly ONE section whose content IS the full, current, flattened
  // narration (`scriptContent.content` - the authoritative text for ANY
  // ScriptVersion, AI-generated or manually edited). Its id ("section-1")
  // is deterministic and is the SAME value handleSlideDeckSuccess's own
  // `validSectionIds` derives from this identical snapshot field (see that
  // function's `(snapshot.scriptSections ?? []).map((s, idx) => s.id ??
  // \`section-${idx + 1}\`)`), so a slide mapped onto it always validates -
  // no drift between what's offered and what's accepted.
  const rawSections = scriptContent.sections ?? [];
  const scriptSections =
    rawSections.length > 0
      ? rawSections
      : [{ id: "section-1", heading: "Full script", content: scriptContent.content ?? "" }];

  return {
    lessonId,
    lessonTitle: scriptContent.lessonTitle ?? lesson.title,
    scriptVersionId,
    // The approved script's own structured sections (with their stable
    // ids - see script.ts's scriptSectionSchema) are the single source of
    // truth the mock/real provider maps slides onto, and what
    // handleSlideDeckSuccess validates every returned mapping against. See
    // the comment above for the one-section synthetic fallback used when a
    // manually-edited version has no structured sections.
    scriptSections,
    scriptContent: scriptContent.content ?? "",
    canonicalBriefVersionId: canonical.id,
    canonicalBriefContent: canonical.contentJson,
    strategyVersionId: course?.approvedStrategyVersionId ?? null,
    instructions: stageInput?.instructions ?? null,
  };
}

/**
 * Manually edits the lesson's current slide deck (Task 6 "MANUAL EDITING").
 * Always forks a NEW SlideDeckVersion from the current one rather than
 * mutating content in place - same convention as
 * scripts.service.ts's editScriptVersion. Consumes no AI credits. The
 * resulting slide array is validated against the deck's own (preserved)
 * upstream ScriptVersion before it is persisted, so a manual restructure
 * (add/delete/reorder) can never produce an orphaned or misdirected
 * mapping.
 */
export async function editSlideDeckVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  input: EditSlideDeckInput,
): Promise<SlideDeckVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  // UX-3C.5A.4B.5.6 (F44 / D68): Course-first. The base deck, its script and the version number are read AFTER the Course lock (the lock approvals, restore, quote acceptance and the worker's
  // dependent completion also take), so the dependency validated is the one that is written and the version number cannot be allocated twice by compliant writers. Lock order: Course -> reads -> insert.
  const created = await withIntakeTransaction(prisma, async (tx) => {
    const course = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    const current = await tx.slideDeckVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
    if (!current) {
      throw new HttpError(404, "This lesson has no slide deck yet to edit");
    }
    const scriptVersion = await tx.scriptVersion.findUnique({ where: { id: current.scriptVersionId } });
    const validSectionIds = sectionIdsOf(scriptVersion?.contentJson);
    const invalidReason = findInvalidSlideReason(input.slides, current.scriptVersionId, validSectionIds);
    if (invalidReason) {
      throw new HttpError(400, `Invalid slide deck: ${invalidReason}`);
    }
    await assertDeckSourceBasisCurrent(tx, course, lessonId, current.scriptVersionId);
    return tx.slideDeckVersion.create({
      data: {
        lessonId,
        courseId,
        scriptVersionId: current.scriptVersionId,
        version: current.version + 1,
        slideJson: { slides: input.slides } as unknown as Prisma.InputJsonValue,
        instructions: null,
        status: "IN_REVIEW",
      },
    });
  });
  return toWireSlideDeckVersion(created);
}

/**
 * Approves one specific SlideDeckVersion (mirrors
 * scripts.service.ts's approveScriptVersion exactly, one stage further down
 * the pipeline): sets this version's own status to APPROVED and points
 * Lesson.approvedSlideDeckVersionId at it. Approving one lesson's deck
 * never touches any other lesson's approval state.
 */
export async function approveSlideDeckVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<SlideDeckVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.slideDeckVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Slide deck version not found");
  }
  if (version.status === "STALE") {
    throw new HttpError(409, "This slide deck version is stale and cannot be approved");
  }

  // A.4B.2-Fix1 (F11/F12): status fence, in-transaction pointer read, VIDEO invalidation of the superseded deck BEFORE the Lesson pointer (Deck -> Video -> Lesson),
  // then a Lesson compare-and-set. TASK 15A instruction 10 semantics are unchanged: only a video pinned to exactly the superseded deck id is staled.
  // B5.3 (F41 approval side, D17): Course lock FIRST, then the parent script is validated, then the unchanged fence / cascade / pointer protocol.
  const updated = await runCourseFirstApprovalTransaction(prisma, { workspaceId, courseId }, async (tx) => {
    await assertApprovalParentCurrent(tx, "deck", { id: versionId, lessonId, courseId });
    await fencedApprove(tx, "deck", { id: versionId, lessonId, courseId });
    const previousApprovedDeckVersionId = await readLessonPointer(tx, lessonId, "approvedSlideDeckVersionId");
    if (previousApprovedDeckVersionId && previousApprovedDeckVersionId !== versionId) {
      await staleVideosForDeckVersions(tx, courseId, [previousApprovedDeckVersionId]);
    }
    await moveLessonPointer(tx, lessonId, "approvedSlideDeckVersionId", previousApprovedDeckVersionId, versionId);
    const approved = await tx.slideDeckVersion.findUnique({ where: { id: versionId } });
    if (!approved) throw new HttpError(404, "Slide deck version not found");
    return approved;
  });
  return toWireSlideDeckVersion(updated);
}

/**
 * Restores a prior SlideDeckVersion as the lesson's current version by
 * forking a NEW version that copies the chosen one's content - never
 * deleting or renumbering anything newer, exactly like
 * scripts.service.ts's restoreScriptVersion. Preserves the restored
 * version's own upstream scriptVersionId (not necessarily the lesson's
 * *current* approved script) - restoring reinstates exactly what that
 * older version was, mappings included.
 */
export async function restoreSlideDeckVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<SlideDeckVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  // UX-3C.5A.4B.5.6 (F44 / D68): Course-first, like the edit above. A historical deck is still readable and exportable; RESTORING it creates a NEW IN_REVIEW version, which is only allowed
  // when the deck's script is still the lesson's eligible approved script on a valid outline / strategy basis.
  const created = await withIntakeTransaction(prisma, async (tx) => {
    const course = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    const source = await tx.slideDeckVersion.findUnique({ where: { id: versionId } });
    if (!source || source.lessonId !== lessonId) {
      throw new HttpError(404, "Slide deck version not found");
    }
    await assertDeckSourceBasisCurrent(tx, course, lessonId, source.scriptVersionId);
    const current = await tx.slideDeckVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
    const nextVersion = (current?.version ?? 0) + 1;
    return tx.slideDeckVersion.create({
      data: {
        lessonId,
        courseId,
        scriptVersionId: source.scriptVersionId,
        version: nextVersion,
        slideJson: source.slideJson ?? undefined,
        instructions: null,
        status: "IN_REVIEW",
      },
    });
  });
  return toWireSlideDeckVersion(created);
}

/**
 * B5.6 (F44 / D68). New deck work needs a valid dependency chain: the deck's script must still be the lesson's APPROVED script with an eligible status (findScriptParentViolation) and the
 * script's own outline / strategy basis must still hold (findStrategyBasisViolation). Read-only; the caller holds the Course lock. Refused with a coded 409 - never a born-STALE row.
 */
async function assertDeckSourceBasisCurrent(
  tx: Prisma.TransactionClient,
  course: Parameters<typeof findStrategyBasisViolation>[1],
  lessonId: string,
  scriptVersionId: string,
): Promise<void> {
  const violation = (await findScriptParentViolation(tx, course.id, { lessonId, scriptVersionId })) ?? (await findStrategyBasisViolation(tx, course, scriptVersionId));
  if (violation !== null) {
    throw new CodedHttpError(
      409,
      "SLIDE_DECK_BASIS_SUPERSEDED",
      "This slide deck can no longer be changed because the script it was built from has changed or is no longer approved. Your changes were not saved. Approve a current script and regenerate the slides.",
    );
  }
}

/**
 * Task 6: stales any live (IN_REVIEW/APPROVED/WAIVED) SlideDeckVersion
 * built from one of the given ScriptVersions. Exported so both
 * scripts.service.ts's approveScriptVersion (a *different* ScriptVersion
 * superseding the one a deck was built from) and
 * outline.service.ts's staleScriptsForOutlineVersions (an upstream outline
 * change staling the script itself, which must now propagate one level
 * further) can reuse the same single implementation. Naturally
 * lesson-scoped and never touches another lesson's decks, since a
 * ScriptVersion belongs to exactly one lesson.
 */
// A.4B.2: the implementation (now also propagating to dependent videos) lives in lifecycle/downstreamStaleness.ts.
export { staleSlideDecksForScriptVersions } from "../lifecycle/downstreamStaleness";

/**
 * Worker stage-success handler for "slides" - see generation.worker.ts's
 * transactional completion boundary. Validates the provider's structured
 * output against the shared Zod schema AND the slide-to-script domain
 * invariants (findInvalidSlideReason above) before writing anything; either
 * failure throws GenerationValidationError, which rolls back this whole
 * transaction and leaves whatever the lesson's previous current deck was
 * completely untouched.
 */
export async function handleSlideDeckSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  const snapshot =
    (job.inputSnapshot as
      | {
          stageInput?: {
            lessonId?: string;
            scriptVersionId?: string;
            scriptSections?: { id?: string; heading?: string; content?: string }[];
            instructions?: string | null;
          };
        }
      | null
    )?.stageInput ?? {};
  const lessonId = snapshot.lessonId;
  const scriptVersionId = snapshot.scriptVersionId;
  if (!lessonId || !scriptVersionId) {
    throw new Error("slides job is missing lessonId/scriptVersionId in its input snapshot");
  }

  const parsed = slideDeckAiOutputSchema.safeParse(result.output);
  if (!parsed.success) {
    throw new GenerationValidationError(
      `slide deck provider output failed validation: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  }

  const validSectionIds = new Set(
    (snapshot.scriptSections ?? []).map((s, idx) => s.id ?? `section-${idx + 1}`),
  );
  const invalidReason = findInvalidSlideReason(parsed.data.slides, scriptVersionId, validSectionIds);
  if (invalidReason) {
    throw new GenerationValidationError(`slide deck provider output is invalid: ${invalidReason}`);
  }

  const previous = await tx.slideDeckVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
  const nextVersion = (previous?.version ?? 0) + 1;

  const created = await tx.slideDeckVersion.create({
    data: {
      lessonId,
      courseId: job.courseId,
      scriptVersionId,
      generationJobId: job.id,
      version: nextVersion,
      slideJson: { slides: parsed.data.slides } as unknown as Prisma.InputJsonValue,
      instructions: snapshot.instructions ?? null,
      status: "IN_REVIEW",
    },
  });

  return { targetType: "SlideDeckVersion", targetId: created.id };
}

/**
 * Task 7. Resolves one SlideDeckVersion row with the same ownership/
 * existence checks as every other slides.* accessor (getSlideDeckVersion
 * above), factored out so render/download share it instead of duplicating
 * the 404 logic.
 */
async function getOwnedSlideDeckVersionRow(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<PrismaSlideDeckVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.slideDeckVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Slide deck version not found");
  }
  return version;
}

/**
 * Core rendering step (Task 7): turns one SlideDeckVersion's already-
 * validated structured content into a real, editable .pptx via the
 * PresentationProvider abstraction, stores it through the existing
 * StorageAdapter, and records it as an Artifact - exactly the same
 * Artifact/StorageAdapter pattern sources.service.ts uses for uploaded
 * files (see that module's addUploadSourceMaterial). Deliberately NOT part
 * of the AI generation/credit pipeline: rendering is a deterministic,
 * non-AI transformation of content that has already been generated and
 * validated, so it consumes no credits and needs no quote/job - the same
 * reasoning editSlideDeckVersion/restoreSlideDeckVersion above already
 * apply to manual edits and restores.
 *
 * Re-rendering (regeneration of the file, not the structured content)
 * replaces this version's own pointer and best-effort deletes the
 * previous rendered file - it never touches the version's slideJson, and
 * never creates a new SlideDeckVersion, since nothing about the
 * structured content changed.
 */
async function renderSlideDeckVersionRow(
  workspaceId: string,
  courseId: string,
  row: PrismaSlideDeckVersion,
): Promise<SlideDeckVersion> {
  const content = (row.slideJson ?? {}) as Partial<SlideDeckContentShape>;
  const slides = content.slides ?? [];
  if (slides.length === 0) {
    throw new HttpError(409, "This slide deck version has no slides to render");
  }

  const [lesson, course] = await Promise.all([
    prisma.lesson.findUnique({ where: { id: row.lessonId } }),
    prisma.course.findUnique({ where: { id: courseId } }),
  ]);
  if (!lesson || !course) {
    throw new HttpError(404, "Lesson or course not found");
  }

  let rendered: { buffer: Buffer; mimeType: string };
  try {
    rendered = await presentationProvider.renderPresentation({
      lessonTitle: lesson.title,
      courseTitle: course.title,
      slides,
    });
  } catch (err) {
    if (err instanceof PresentationRenderError) {
      throw new HttpError(502, "Failed to render the presentation");
    }
    throw err;
  }

  const checksum = createHash("sha256").update(rendered.buffer).digest("hex");
  const storageKey = await storageAdapter.put(rendered.buffer, "presentation.pptx");
  const previousArtifactId = row.pptxArtifactId;

  let updated: PrismaSlideDeckVersion;
  // F45/F50: where the publication transaction stood when it errored. A thrown error is not proof of rollback.
  let phase: PublicationPhase = "NOT_ENTERED";
  try {
    updated = await prisma.$transaction(async (tx) => {
      phase = "IN_BODY";
      try {
      const artifact = await tx.artifact.create({
        data: {
          workspaceId,
          type: "slide_deck_pptx",
          storageKey,
          size: rendered.buffer.length,
          mimeType: rendered.mimeType,
          checksum,
          status: "active",
        },
      });
      const finished = await tx.slideDeckVersion.update({
        where: { id: row.id },
        data: {
          pptxArtifactId: artifact.id,
          pptxMimeType: rendered.mimeType,
          pptxFileSize: rendered.buffer.length,
          pptxRenderedAt: new Date(),
        },
      });
      phase = "BODY_COMPLETED";
      return finished;
      } catch (bodyError) {
        phase = "BODY_THREW";
        throw bodyError;
      }
    });
  } catch (err) {
    // Same ordering as sources.service.ts's upload flow: the file is
    // already durably stored, but no DB row points at it yet, so clean it
    // up best-effort rather than leaving a dangling pointer or retrying.
    // F45: a thrown transaction error is NOT proof of rollback (the COMMIT may have succeeded with its acknowledgement lost), so the file is deleted only if a verification
    // read proves no Artifact references the key; a failed read preserves it. Never throws.
    // Deleted ONLY when the body never ran or threw (rolled back) AND a verification read finds no reference; a completed body with an errored commit is preserved. Never throws.
    await cleanUpAfterUnfencedPublicationError({ db: prisma, storage: storageAdapter }, { context: "slide_deck_render", storageKey }, phase);
    throw err;
  }

  if (previousArtifactId && previousArtifactId !== updated.pptxArtifactId) {
    const previousArtifact = await prisma.artifact.findUnique({ where: { id: previousArtifactId } });
    if (previousArtifact) {
      // Non-fatal - the version row now points at the new render; a leftover Artifact row for the old one is a cleanup nicety.
      // F50 review: the FILE is removed only if its Artifact row was removed; a surviving row must never point at a deleted file.
      const rowRemoved = await prisma.artifact.delete({ where: { id: previousArtifact.id } }).then(
        () => true,
        () => false,
      );
      if (rowRemoved) {
        await storageAdapter.delete(previousArtifact.storageKey).catch(() => {
          console.error(`[slides] failed to delete superseded pptx render for artifact ${previousArtifact.id}`);
        });
      }
    }
  }

  return toWireSlideDeckVersion(updated);
}

export async function renderSlideDeckVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<SlideDeckVersion> {
  const row = await getOwnedSlideDeckVersionRow(workspaceId, courseId, lessonId, versionId);
  return renderSlideDeckVersionRow(workspaceId, courseId, row);
}

export async function renderCurrentSlideDeckVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<SlideDeckVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const current = await getCurrentSlideDeckVersionRow(lessonId);
  if (!current) {
    throw new HttpError(404, "This lesson has no slide deck yet to render");
  }
  return renderSlideDeckVersionRow(workspaceId, courseId, current);
}

export interface SlideDeckPptxDownload {
  stream: Readable;
  mimeType: string;
  fileName: string;
  size: number | null;
}

/**
 * Builds a filesystem/HTTP-header-safe download filename from the lesson
 * title and version - purely cosmetic (the opaque StorageAdapter key is
 * what actually locates the file; see LocalFilesystemStorageAdapter's own
 * comment on why keys never carry user-supplied content).
 */
function pptxDownloadFileName(lessonTitle: string, version: number): string {
  const safe = lessonTitle.replace(/[^a-zA-Z0-9-_ ]/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || "presentation";
  return `${safe}-v${version}.pptx`;
}

async function toPptxDownload(row: PrismaSlideDeckVersion): Promise<SlideDeckPptxDownload> {
  if (!row.pptxArtifactId) {
    throw new HttpError(404, "This slide deck version has not been rendered to a PPTX yet");
  }
  const artifact = await prisma.artifact.findUnique({ where: { id: row.pptxArtifactId } });
  if (!artifact) {
    throw new HttpError(404, "The rendered presentation file could not be found");
  }
  const lesson = await prisma.lesson.findUnique({ where: { id: row.lessonId } });
  const stream = await storageAdapter.get(artifact.storageKey);
  return {
    stream,
    mimeType: artifact.mimeType ?? "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    fileName: pptxDownloadFileName(lesson?.title ?? "presentation", row.version),
    size: artifact.size ?? null,
  };
}

export async function getSlideDeckPptxDownload(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<SlideDeckPptxDownload> {
  const row = await getOwnedSlideDeckVersionRow(workspaceId, courseId, lessonId, versionId);
  return toPptxDownload(row);
}

export async function getCurrentSlideDeckPptxDownload(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<SlideDeckPptxDownload> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const current = await getCurrentSlideDeckVersionRow(lessonId);
  if (!current) {
    throw new HttpError(404, "This lesson has no slide deck yet");
  }
  return toPptxDownload(current);
}

/**
 * TASK 15B.2 (Real PPTX Slide Rasterization). Resolves the EXACT .pptx
 * bytes for one pinned SlideDeckVersion, for `rasterizePptx` to convert
 * into slide images.
 *
 * Reuse-or-render, never regenerate: if this version was already
 * rendered (`row.pptxArtifactId` set - most commonly because a caller
 * downloaded it before, or a prior rasterization already triggered this
 * same render), the existing Artifact's stored bytes are reused as-is.
 * Only when no PPTX has ever been rendered for this exact version does
 * this call the EXISTING deterministic `renderSlideDeckVersionRow`
 * (Task 7) to produce one - the identical, non-AI, pptxgenjs-backed
 * rendering path every other pptx caller in this module already uses.
 * This never substitutes a different/newer SlideDeckVersion, never
 * touches `slideJson`, and never invokes AI generation - it only ever
 * turns the one pinned version's own already-approved structured
 * content into bytes, exactly once per version.
 *
 * Deliberately a thin composition of two helpers this file already has
 * (`getOwnedSlideDeckVersionRow`, `renderSlideDeckVersionRow`) rather
 * than new storage/DB logic of its own - see Task 15B.2's own
 * instruction to "avoid duplicate business logic" and "avoid
 * unnecessary database changes." No new Artifact lifecycle, no new
 * Prisma model, and no change to the existing render/download endpoints'
 * behavior.
 */
export interface SlideDeckPptxForRasterization {
  stream: Readable;
  mimeType: string;
  /** The pinned version's own authoritative slide count, read from its
   * already-validated `slideJson` - NOT inferred from the rendered
   * .pptx or any later PDF/PNG step. Task 15B.2's rasterization
   * orchestration passes this through as `RasterizationOptions
   * .expectedSlideCount` so a mismatch is caught as a structured
   * error rather than silently accepted. */
  slideCount: number;
}

export async function getSlideDeckPptxForRasterization(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<SlideDeckPptxForRasterization> {
  let row = await getOwnedSlideDeckVersionRow(workspaceId, courseId, lessonId, versionId);
  if (!row.pptxArtifactId) {
    await renderSlideDeckVersionRow(workspaceId, courseId, row);
    // Re-fetch rather than trusting renderSlideDeckVersionRow's own
    // return value's shape - that function returns the WIRE-shaped
    // SlideDeckVersion (toWireSlideDeckVersion's output), not a Prisma
    // row, and this function needs the Prisma row's pptxArtifactId to
    // look up the Artifact below.
    row = await getOwnedSlideDeckVersionRow(workspaceId, courseId, lessonId, versionId);
  }
  if (!row.pptxArtifactId) {
    throw new HttpError(500, "Failed to resolve a rendered presentation for this slide deck version");
  }
  const artifact = await prisma.artifact.findUnique({ where: { id: row.pptxArtifactId } });
  if (!artifact) {
    throw new HttpError(404, "The rendered presentation file could not be found");
  }
  const content = (row.slideJson ?? {}) as Partial<SlideDeckContentShape>;
  const slideCount = content.slides?.length ?? 0;
  const stream = await storageAdapter.get(artifact.storageKey);
  return {
    stream,
    mimeType: artifact.mimeType ?? "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    slideCount,
  };
}
