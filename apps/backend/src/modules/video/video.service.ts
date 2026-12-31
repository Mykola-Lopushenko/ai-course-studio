import { createHash } from "node:crypto";
import type {
  VideoVersion as PrismaVideoVersion,
  GenerationJob as PrismaGenerationJob,
  SlideDeckVersion as PrismaSlideDeckVersion,
  AudioVersion as PrismaAudioVersion,
  ScriptVersion as PrismaScriptVersion,
  Prisma,
} from "@prisma/client";
import type { VideoVersion, Slide, ScriptSection } from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { fencedApprove, moveLessonPointer, readLessonPointer, runCourseFirstApprovalTransaction } from "../lifecycle/approvalFence";
import { assertVideoApprovalChainCurrent } from "../lifecycle/dependencyValidators";
import { storageAdapter } from "../../lib/storage";
import { GenerationValidationError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";
import { videoRenderer } from "../../providers/video/registry";
import { VideoRenderError } from "../../providers/video/types";
import {
  parseByteRange,
  RangeNotSatisfiableError,
  type RangeableDownload,
} from "../../lib/http/rangeDownload";
// TASK 15B.5B (Real Video Pipeline Integration).
import { env } from "../../config/env";
import { checkAllVideoTools } from "../../lib/video/binaryCheck";
import { renderRealVideo } from "../../lib/video/renderRealVideo";
// Reuses the existing, already-production-ready presentation retrieval
// helper rather than duplicating its artifact-lookup/on-demand-render
// logic here. This does introduce a (function-body-only, never
// module-top-level) import cycle with slides.service.ts, which already
// imports staleVideosForDeckVersions from THIS file - the same shape of
// mutual reference this codebase already relies on elsewhere, and safe
// for the same reason: neither side's imported binding is ever touched
// before both modules finish their own top-level initialization.
import { getSlideDeckPptxForRasterization } from "../slides/slides.service";

type Tx = Prisma.TransactionClient;

/**
 * TASK 15A (Video Generation Foundation), instruction 12: the specification defines
 * video charging conceptually as rendered duration (potentially affected
 * by resolution), but the actual video credit price has NOT yet been
 * decided - nothing commits to a number, and Task 15's own audit
 * flagged this explicitly as a design decision. This constant is that
 * decision's one, clearly-named, easy-to-find placeholder: a single
 * flat-rate estimate used ONLY for the "video" stage (never silently
 * reused from TTS_PRICING_TABLE/ttsCharacterCountToCredits, which prices a
 * genuinely different cost driver - characters of real ElevenLabs API
 * usage - and never the generic FLAT_RATE_ESTIMATED_CREDITS constant
 * every not-yet-priced stage shares, so that replacing THIS number can
 * never accidentally also change some other stage's estimate). No
 * resolution tiers, no per-second rate, no duration-sensitivity yet -
 * Task 15A deliberately keeps this to the smallest value that lets a
 * video GenerationJob be created at all, so the quote/reserve/reconcile
 * pipeline has something concrete to work with while the real business
 * price is still an open product decision (see docs/video-generation.md).
 * generation.service.ts's estimateCreditsForStage references this
 * constant directly (one, single call site) rather than duplicating a
 * number inline.
 */
export const VIDEO_CREDITS_PLACEHOLDER_PENDING_PRICING_DECISION = 100;

function toWireVideoVersion(row: PrismaVideoVersion): VideoVersion {
  return {
    id: row.id,
    lessonId: row.lessonId,
    courseId: row.courseId,
    deckVersionId: row.deckVersionId,
    audioVersionId: row.audioVersionId,
    generationJobId: row.generationJobId,
    version: row.version,
    status: row.status.toLowerCase() as VideoVersion["status"],
    videoFile: row.videoArtifactId
      ? {
          artifactId: row.videoArtifactId,
          mimeType: row.videoMimeType ?? "video/mp4",
          size: row.videoFileSize ?? null,
          durationSeconds: row.durationSeconds ?? null,
          generatedAt: (row.videoGeneratedAt ?? row.updatedAt).toISOString(),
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
 * scripts.service.ts's/slides.service.ts's/voice.service.ts's own
 * getOwnedLesson, duplicated here rather than imported to keep each stage
 * module's ownership-resolution independent of the others.
 */
async function getOwnedLesson(workspaceId: string, courseId: string, lessonId: string) {
  await getOwnedCourse(workspaceId, courseId);
  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }
  return lesson;
}

async function getCurrentVideoVersionRow(lessonId: string): Promise<PrismaVideoVersion | null> {
  return prisma.videoVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
}

export async function listVideoVersions(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<{ versions: VideoVersion[]; approvedVersionId: string | null }> {
  const lesson = await getOwnedLesson(workspaceId, courseId, lessonId);
  const versions = await prisma.videoVersion.findMany({ where: { lessonId }, orderBy: { version: "desc" } });
  return { versions: versions.map(toWireVideoVersion), approvedVersionId: lesson.approvedVideoVersionId };
}

export async function getVideoVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<VideoVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.videoVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Video version not found");
  }
  return toWireVideoVersion(version);
}

/**
 * The "current" video is the highest-version VideoVersion for the lesson -
 * independent of which version (if any) is *approved*, exactly like
 * slides.service.ts's getCurrentSlideDeck / voice.service.ts's
 * getCurrentAudioVersion. Returns null (not a 404) when the lesson has no
 * video yet.
 */
export async function getCurrentVideoVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<VideoVersion | null> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const current = await getCurrentVideoVersionRow(lessonId);
  return current ? toWireVideoVersion(current) : null;
}

/**
 * TASK 15A instruction 4: a lesson is ready for video generation only
 * when it has BOTH an approved-or-waived, non-stale SlideDeckVersion AND
 * an approved-or-waived, non-stale AudioVersion - mirrors
 * slides.service.ts's isSlideGenerationReady / voice.service.ts's
 * isVoiceGenerationReady exactly, just checking two upstream pointers
 * instead of one. Neither dependency's APPROVED/WAIVED status alone is
 * sufficient if the pointed-at row has since been superseded and marked
 * STALE (status, not the pointer, is the live signal - the pointer is
 * never cleared on staleness, same as every other stage's readiness
 * check in this codebase).
 */
export async function isVideoGenerationReady(lessonId: string): Promise<boolean> {
  const lesson = await prisma.lesson.findUnique({
    where: { id: lessonId },
    include: { approvedSlideDeckVersion: true, approvedAudioVersion: true },
  });
  if (!lesson?.approvedSlideDeckVersionId || !lesson.approvedSlideDeckVersion) return false;
  if (!lesson?.approvedAudioVersionId || !lesson.approvedAudioVersion) return false;
  const deckUsable =
    lesson.approvedSlideDeckVersion.status === "APPROVED" || lesson.approvedSlideDeckVersion.status === "WAIVED";
  const audioUsable =
    lesson.approvedAudioVersion.status === "APPROVED" || lesson.approvedAudioVersion.status === "WAIVED";
  return deckUsable && audioUsable;
}

/**
 * TASK 15A instruction 5: resolves the generation gate and every piece of
 * authoritative context a video-generation job should be built from,
 * exactly once, at quote-creation time - mirrors voice.service.ts's
 * buildVoiceInputSnapshot exactly, just pinning TWO upstream version ids
 * (the lesson's approved SlideDeckVersion and approved AudioVersion)
 * instead of one upstream ScriptVersion. The client supplies only
 * `lessonId` - never deckVersionId/audioVersionId directly (Decision 1's
 * posture, carried forward: never trust a client-supplied dependency id
 * when it is resolvable server-side from the lesson's current approved
 * pointers). This snapshot is copied verbatim into
 * GenerationJob.inputSnapshot at job-creation time, so a later change to
 * Lesson.approved(SlideDeck|Audio)VersionId can never silently change
 * what an already-created video job refers to - see runVideoGeneration's
 * own revalidation at execution time for the other half of that
 * guarantee.
 */
export async function buildVideoInputSnapshot(
  courseId: string,
  stageInput: { lessonId?: string } | undefined,
): Promise<Record<string, unknown>> {
  const lessonId = stageInput?.lessonId;
  if (!lessonId) {
    throw new HttpError(400, "lessonId is required to generate a video");
  }

  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }

  const ready = await isVideoGenerationReady(lessonId);
  if (!ready) {
    throw new HttpError(
      400,
      "This lesson does not have both an approved (or waived) slide deck and an approved (or waived) audio " +
        "track yet; approve or waive both before generating a video",
    );
  }

  return {
    lessonId,
    deckVersionId: lesson.approvedSlideDeckVersionId as string,
    audioVersionId: lesson.approvedAudioVersionId as string,
  };
}

/**
 * TASK 15A instruction 9: approval following existing approval
 * conventions - mirrors slides.service.ts's approveSlideDeckVersion /
 * voice.service.ts's approveAudioVersion exactly. Like AudioVersion
 * (Decision 6), approval here is OPTIONAL and never a generation-
 * readiness gate for anything downstream - there is nothing downstream of
 * video yet. Never deletes a previous VideoVersion.
 */
export async function approveVideoVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<VideoVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.videoVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Video version not found");
  }
  if (version.status === "STALE") {
    throw new HttpError(409, "This video version is stale and cannot be approved");
  }

  // A.4B.2-Fix1 (F11/F12): status fence + in-transaction pointer read + Lesson compare-and-set (Video -> Lesson). Nothing is downstream of video, so no cascade.
  // B5.3 (F41 approval side): Course lock FIRST, then the unchanged protocol.
  const updated = await runCourseFirstApprovalTransaction(prisma, { workspaceId, courseId }, async (tx) => {
    // B5.3-Fix1 / D23: the pinned deck and audio chain is validated under the Course lock, before the status fence.
    await assertVideoApprovalChainCurrent(tx, { id: versionId, lessonId, courseId });
    await fencedApprove(tx, "video", { id: versionId, lessonId, courseId });
    const previousApprovedVideoVersionId = await readLessonPointer(tx, lessonId, "approvedVideoVersionId");
    await moveLessonPointer(tx, lessonId, "approvedVideoVersionId", previousApprovedVideoVersionId, versionId);
    const approved = await tx.videoVersion.findUnique({ where: { id: versionId } });
    if (!approved) throw new HttpError(404, "Video version not found");
    return approved;
  });
  return toWireVideoVersion(updated);
}

/**
 * TASK 15A instruction 10: targeted video staleness keyed to the exact
 * deckVersionId a VideoVersion is pinned to - mirrors
 * slides.service.ts's staleSlideDecksForScriptVersions / voice.service.ts's
 * staleAudioVersionsForScriptVersions exactly in shape (courseId + an
 * exact upstream-id-list + status-in-list -> STALE), just keyed to
 * VideoVersion.deckVersionId instead of *Version.scriptVersionId. Called
 * ONLY from the exact call site where an OLDER approved SlideDeckVersion
 * is superseded by a newly-approved one (slides.service.ts's
 * approveSlideDeckVersion) - never a broad/course-wide invalidation, and
 * never from a script-change call site (script changes already
 * transitively stale slides/audio; a video's own staleness, keyed to
 * these exact deck/audio version ids, naturally follows once a NEW deck
 * version is subsequently approved and supersedes the one this video was
 * pinned to - see this task's own "IMPORTANT" instruction on this point).
 */
// A.4B.2: implementations live in lifecycle/downstreamStaleness.ts (same signatures and semantics).
export { staleVideosForDeckVersions, staleVideosForAudioVersions } from "../lifecycle/downstreamStaleness";

/**
 * TASK 15A instruction 10: the audioVersionId analogue of
 * staleVideosForDeckVersions above - called ONLY from the exact call site
 * where an OLDER approved AudioVersion is superseded by a newly-approved
 * one (voice.service.ts's approveAudioVersion). See that function's own
 * doc comment for the full targeted-staleness rationale, which applies
 * identically here.
 */

/**
 * TASK 15A instruction 7: the "video" analogue of voice.service.ts's
 * runVoiceGeneration - called directly from generation.worker.ts's own
 * "video" special-case branch, exactly mirroring the Voice special case
 * (Decision 5: the render and its durable storage write are the same
 * inseparable unit of external I/O and must both happen BEFORE the
 * worker's own DB success transaction opens). For Task 15A this performs
 * NO real external I/O (MockVideoRenderer invokes no external process),
 * but it is still structured this way so Task 15B's real renderer (real
 * FFmpeg invocation, genuinely slow/external) can be substituted without
 * changing this function's shape or its caller.
 *
 * Revalidates both pinned dependencies (deckVersionId/audioVersionId)
 * still exist and are not STALE at execution time - the job-start half of
 * the "pinned dependencies must be revalidated" requirement whose other
 * half (never silently retargeting a job to a DIFFERENT version) is
 * already guaranteed by buildVideoInputSnapshot copying concrete ids into
 * the job's immutable inputSnapshot at creation time. Mirrors
 * runVoiceGeneration's own re-check of its pinned scriptVersionId.
 */
export async function runVideoGeneration(
  job: PrismaGenerationJob,
): Promise<{ result: GenerationResult; storageKey: string }> {
  const snapshot =
    (job.inputSnapshot as
      | { stageInput?: { lessonId?: string; deckVersionId?: string; audioVersionId?: string } }
      | null
    )?.stageInput ?? {};
  const lessonId = snapshot.lessonId;
  const deckVersionId = snapshot.deckVersionId;
  const audioVersionId = snapshot.audioVersionId;
  if (!lessonId || !deckVersionId || !audioVersionId) {
    throw new GenerationValidationError("video job is missing lessonId/deckVersionId/audioVersionId in its input snapshot");
  }

  const [deckVersion, audioVersion] = await Promise.all([
    prisma.slideDeckVersion.findUnique({ where: { id: deckVersionId } }),
    prisma.audioVersion.findUnique({ where: { id: audioVersionId } }),
  ]);
  if (!deckVersion) {
    throw new GenerationValidationError("video job's pinned slide deck version no longer exists");
  }
  if (!audioVersion) {
    throw new GenerationValidationError("video job's pinned audio version no longer exists");
  }
  if (deckVersion.status === "STALE") {
    throw new GenerationValidationError("video job's pinned slide deck version has gone stale since this job was created");
  }
  if (audioVersion.status === "STALE") {
    throw new GenerationValidationError("video job's pinned audio version has gone stale since this job was created");
  }

  const slideCount = Array.isArray((deckVersion.slideJson as { slides?: unknown[] } | null)?.slides)
    ? ((deckVersion.slideJson as { slides: unknown[] }).slides.length)
    : 0;

  // TASK 15B.5B (Real Video Pipeline Integration): a plain, renderer-
  // agnostic shape every branch below converges on, so the result/
  // usageMetadata construction further down is shared instead of
  // duplicated per branch. Mirrors the existing "mock renderer" shape
  // (mimeType/durationSeconds) plus the storage metadata
  // runVideoGeneration already had to compute inline for the mock path.
  let rendered: { storageKey: string; mimeType: string; size: number; checksum: string; durationSeconds: number; rendererName: string };

  if (env.VIDEO_RENDERER === "ffmpeg") {
    rendered = await renderRealLessonVideo(job.courseId, lessonId, deckVersionId, deckVersion, audioVersion);
  } else {
    let mockRendered: { buffer: Buffer; mimeType: string; durationSeconds: number };
    try {
      mockRendered = await videoRenderer.render({
        lessonId,
        slideCount,
        audioDurationSeconds: audioVersion.durationSeconds ?? null,
        settings: null,
      });
    } catch (err) {
      if (err instanceof VideoRenderError) {
        throw new Error(`Video renderer failure: ${err.message}`);
      }
      throw err;
    }

    if (mockRendered.buffer.length === 0) {
      throw new Error("Video renderer returned an empty file");
    }

    const checksum = createHash("sha256").update(mockRendered.buffer).digest("hex");
    const storageKey = await storageAdapter.put(mockRendered.buffer, "video.mp4");
    rendered = {
      storageKey,
      mimeType: mockRendered.mimeType,
      size: mockRendered.buffer.length,
      checksum,
      durationSeconds: mockRendered.durationSeconds,
      rendererName: videoRenderer.name,
    };
  }

  const result: GenerationResult = {
    output: {
      storageKey: rendered.storageKey,
      mimeType: rendered.mimeType,
      size: rendered.size,
      checksum: rendered.checksum,
      durationSeconds: rendered.durationSeconds,
      deckVersionId,
      audioVersionId,
    },
    // Task 15A instruction 12: no real provider cost exists yet (mock
    // renderer, zero external spend) - actualCreditsUsed intentionally
    // mirrors the same placeholder used to CREATE this job's reservation
    // (VIDEO_CREDITS_PLACEHOLDER_PENDING_PRICING_DECISION), so a video job
    // never reconciles to a different charge than it reserved. TASK
    // 15B.5B: this remains true even for the real ffmpeg renderer - real
    // per-second video pricing is an explicitly separate, still-pending
    // product decision (see this constant's own doc comment above), out
    // of scope for this task, so a real-rendered video still reconciles
    // to the exact same placeholder amount it reserved.
    actualCreditsUsed: VIDEO_CREDITS_PLACEHOLDER_PENDING_PRICING_DECISION,
    usageMetadata: {
      renderer: rendered.rendererName,
      durationSeconds: rendered.durationSeconds,
    },
  };

  return { result, storageKey: rendered.storageKey };
}

/**
 * TASK 15B.5B (Real Video Pipeline Integration). The real-renderer branch
 * of `runVideoGeneration` above, split into its own function purely for
 * readability - NOT exported, NOT called from anywhere else. Composes
 * every Task 15B.1-15B.4 primitive exactly as Task 15B.5A's audit (see
 * docs/video-generation.md and that audit's own "Recommended
 * implementation plan") identified as the one missing link:
 *
 *   1. Re-fetches this lesson's course (for its workspaceId - needed by
 *      the ownership-checked `getSlideDeckPptxForRasterization`;
 *      GenerationJob itself carries no workspaceId column).
 *   2. Prerequisite check (binaryCheck.ts's `checkAllVideoTools`) -
 *      called HERE, not from the generic worker and not for the mock
 *      path, so a missing ffmpeg/ffprobe/soffice/pdftoppm install fails
 *      fast with a clear, actionable error BEFORE any rasterization/
 *      encoding work starts, and so no other generation stage (or a
 *      video job still configured for the mock renderer) ever pays this
 *      check's cost.
 *   3. Retrieves the pinned deck's .pptx (reusing
 *      slides.service.ts's existing helper verbatim) and the pinned
 *      audio's own already-generated narration file (a fresh lookup,
 *      not a new TTS call - Task 15B.5B's explicit "never regenerate
 *      narration during video rendering" requirement).
 *   4. Delegates everything else (temp workspace, rasterization, real
 *      audio-duration probing, timing-plan construction, FFmpeg
 *      assembly + validation, and the durable storage upload) to
 *      `lib/video/renderRealVideo.ts`, passing a closure for
 *      `buildTimingPlan` that calls this file's own
 *      `buildSlideTimingPlanForVideo` with the already-resolved
 *      deck/audio/script rows.
 *
 * Every error this function or anything it calls throws propagates
 * unchanged to `runVideoGeneration`'s caller (generation.worker.ts's
 * `runClaimedJob`), which already has a generic catch-all failure path
 * (release the reservation, mark the job FAILED/FAILED_VALIDATION) - no
 * new error handling is added here beyond what that existing path
 * already does for every other stage.
 */
/**
 * TASK 15B.5B (Real Video Pipeline Integration) section 6: split out of
 * `renderRealLessonVideo` below purely so it can be unit-tested in
 * isolation (mocking `checkAllVideoTools`) without a database - every
 * other step of that function needs real Prisma rows to exercise
 * meaningfully, this one does not. Exported for exactly that reason;
 * not called from anywhere outside `renderRealLessonVideo`. Deliberately
 * called ONLY from the real-renderer branch (never from the generic
 * worker, never for a mock-renderer video job, never for any other
 * generation stage) - per this task's own explicit "do not run binary
 * checks on every unrelated generation job" requirement.
 */
export async function assertVideoRenderPrerequisitesAvailable(): Promise<void> {
  const prerequisites = await checkAllVideoTools();
  if (!prerequisites.allAvailable) {
    const missing = prerequisites.results.filter((r) => !r.available).map((r) => r.tool);
    throw new GenerationValidationError(
      `Cannot render a real video: the following required tool(s) are not available in this environment: ${missing.join(", ")}. ` +
        "Install them (or set their *_PATH overrides - see lib/video/binaryCheck.ts) before retrying, or set VIDEO_RENDERER=mock.",
    );
  }
}

async function renderRealLessonVideo(
  courseId: string,
  lessonId: string,
  deckVersionId: string,
  deckVersion: PrismaSlideDeckVersion,
  audioVersion: PrismaAudioVersion,
): Promise<{ storageKey: string; mimeType: string; size: number; checksum: string; durationSeconds: number; rendererName: string }> {
  await assertVideoRenderPrerequisitesAvailable();

  const course = await prisma.course.findUnique({ where: { id: courseId } });
  if (!course) {
    throw new GenerationValidationError("video job's course no longer exists");
  }

  const [pptx, audioArtifact, scriptVersion] = await Promise.all([
    getSlideDeckPptxForRasterization(course.workspaceId, courseId, lessonId, deckVersionId),
    audioVersion.audioArtifactId
      ? prisma.artifact.findUnique({ where: { id: audioVersion.audioArtifactId } })
      : Promise.resolve(null),
    prisma.scriptVersion.findUnique({ where: { id: deckVersion.scriptVersionId } }),
  ]);
  if (!audioArtifact) {
    throw new GenerationValidationError("video job's pinned audio version has no generated narration file to reuse");
  }

  const audioStream = await storageAdapter.get(audioArtifact.storageKey);

  const rendered = await renderRealVideo({
    pptxStream: pptx.stream,
    audioStream,
    expectedSlideCount: pptx.slideCount,
    buildTimingPlan: (audioDurationSeconds) =>
      buildSlideTimingPlanForVideo(deckVersion, audioVersion, scriptVersion, audioDurationSeconds),
  });

  return { ...rendered, rendererName: "ffmpeg" };
}

/**
 * TASK 15A instruction 8: worker stage-success handler for "video" (see
 * generation.stageHandlers.ts's `stageSuccessHandlers`). Runs INSIDE the
 * same success transaction `runClaimedJob` already wraps reconciliation
 * and the SUCCEEDED transition in - by this point runVideoGeneration above
 * has ALREADY durably written the video file to storage (Decision 5), so
 * this function does no I/O beyond the DB writes: it creates the Artifact
 * row pointing at that already-written storageKey and the new VideoVersion
 * row referencing it, pinned to the EXACT deckVersionId/audioVersionId the
 * job snapshot carried - mirrors handleVoiceSuccess/handleSlideDeckSuccess
 * exactly. Artifact cleanup on a failure AFTER this storage write (but
 * before/during this transaction) is handled by generation.worker.ts's
 * own catch block, the same way it already does for voice - see that
 * file's own doc comment ("Task 14 Decision 5").
 */
export async function handleVideoSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  const snapshot =
    (job.inputSnapshot as
      | { stageInput?: { lessonId?: string; deckVersionId?: string; audioVersionId?: string } }
      | null
    )?.stageInput ?? {};
  const lessonId = snapshot.lessonId;
  const deckVersionId = snapshot.deckVersionId;
  const audioVersionId = snapshot.audioVersionId;
  if (!lessonId || !deckVersionId || !audioVersionId) {
    throw new Error("video job is missing lessonId/deckVersionId/audioVersionId in its input snapshot");
  }

  const output = result.output as {
    storageKey?: string;
    mimeType?: string;
    size?: number;
    checksum?: string;
    durationSeconds?: number | null;
  };
  if (!output.storageKey || typeof output.size !== "number" || !output.checksum) {
    // Defensive only - runVideoGeneration (the only producer of a "video"
    // GenerationResult) always sets all three together; this guards
    // against a future caller shape mismatch rather than a real runtime
    // path.
    throw new Error("video job result is missing required storage metadata (storageKey/size/checksum)");
  }

  const course = await tx.course.findUnique({ where: { id: job.courseId } });
  if (!course) {
    throw new Error("video job's course no longer exists");
  }

  const previous = await tx.videoVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
  const nextVersion = (previous?.version ?? 0) + 1;

  const artifact = await tx.artifact.create({
    data: {
      workspaceId: course.workspaceId,
      type: "lesson_video_mp4",
      storageKey: output.storageKey,
      size: output.size,
      mimeType: output.mimeType ?? "video/mp4",
      checksum: output.checksum,
      status: "active",
    },
  });

  const created = await tx.videoVersion.create({
    data: {
      lessonId,
      courseId: job.courseId,
      deckVersionId,
      audioVersionId,
      generationJobId: job.id,
      version: nextVersion,
      durationSeconds: output.durationSeconds ?? null,
      videoArtifactId: artifact.id,
      videoMimeType: output.mimeType ?? "video/mp4",
      videoFileSize: output.size ?? null,
      videoGeneratedAt: new Date(),
      status: "IN_REVIEW",
    },
  });

  return { targetType: "VideoVersion", targetId: created.id };
}

function videoDownloadFileName(lessonTitle: string, version: number): string {
  const safe = lessonTitle.replace(/[^a-zA-Z0-9-_ ]/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || "lesson-video";
  return `${safe}-v${version}.mp4`;
}

export type VideoDownload = RangeableDownload;

/**
 * TASK 15A instruction 11: byte-range-aware download, following Task
 * 14G's established audio-download shape exactly (now shared via
 * lib/http/rangeDownload.ts - see that module's own doc comment) rather
 * than duplicating a parallel implementation. Preserves the identical
 * 200/206/416/malformed-Range behavior Task 14G's own tests already cover
 * for audio.
 */
async function toVideoDownload(row: PrismaVideoVersion, rangeHeader?: string): Promise<VideoDownload> {
  if (!row.videoArtifactId) {
    throw new HttpError(404, "This video version has not been generated yet");
  }
  const artifact = await prisma.artifact.findUnique({ where: { id: row.videoArtifactId } });
  if (!artifact) {
    throw new HttpError(404, "The generated video file could not be found");
  }
  const lesson = await prisma.lesson.findUnique({ where: { id: row.lessonId } });
  const totalSize = artifact.size ?? null;
  const range = totalSize != null ? parseByteRange(rangeHeader, totalSize) : null;
  const stream = range
    ? await storageAdapter.getRange(artifact.storageKey, range.start, range.end)
    : await storageAdapter.get(artifact.storageKey);
  return {
    stream,
    mimeType: artifact.mimeType ?? "video/mp4",
    fileName: videoDownloadFileName(lesson?.title ?? "lesson-video", row.version),
    size: totalSize,
    range,
  };
}

export async function getVideoDownload(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
  rangeHeader?: string,
): Promise<VideoDownload> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const row = await prisma.videoVersion.findUnique({ where: { id: versionId } });
  if (!row || row.lessonId !== lessonId) {
    throw new HttpError(404, "Video version not found");
  }
  return toVideoDownload(row, rangeHeader);
}

export async function getCurrentVideoDownload(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  rangeHeader?: string,
): Promise<VideoDownload> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const current = await getCurrentVideoVersionRow(lessonId);
  if (!current) {
    throw new HttpError(404, "This lesson has no video yet to download");
  }
  return toVideoDownload(current, rangeHeader);
}

// Re-exported so video.controller.ts can catch this one error type the
// same way voice.controller.ts does, without importing it separately from
// two different modules.
export { RangeNotSatisfiableError };


// ---------------------------------------------------------------------
// TASK 15B.3 (Slide Timing & Audio Alignment). Exposes a clean,
// Prisma-aware integration point for the future Task 15B.4 FFmpeg
// assembly layer to compute a lesson's deterministic slide-timing plan.
// Deliberately ADDITIVE ONLY: not called from `runVideoGeneration` above,
// not wired into the generation worker, and does not change how
// MockVideoRenderer (the only `VideoRenderer` currently selected) runs -
// exactly mirroring how Task 15B.2's `getSlideDeckPptxForRasterization`
// was added to slides.service.ts without being wired into anything yet.
// ---------------------------------------------------------------------

import {
  computeSlideTimingPlan,
  computeSlideWeightsFromScript,
  type SlideTimingPlan,
} from "../../lib/video/slideTimingPlan";
import { ScriptProvenanceMismatchError } from "../../lib/video/slideTimingErrors";

interface SlideDeckContentShapeForTiming {
  slides?: Slide[];
}

interface ScriptContentShapeForTiming {
  sections?: ScriptSection[];
}

/**
 * Builds the deterministic slide-timing plan for one lesson's pinned
 * SlideDeckVersion + AudioVersion pair, given the audio's REAL,
 * ffprobe-measured duration (see lib/video/probeAudioDuration.ts -
 * never `audioVersion.durationSeconds`'s CBR estimate - this function
 * takes the probed value as an explicit parameter rather than reading
 * that column itself, so there is no way to accidentally wire the
 * estimate back in here).
 *
 * Version-consistency / provenance (Task 15B.3 section 7): checks the
 * one provenance signal the existing data model actually supports -
 * `deckVersion.scriptVersionId === audioVersion.scriptVersionId` - and
 * throws `ScriptProvenanceMismatchError` rather than silently computing
 * a plausible-looking but meaningless plan when the pinned slide deck
 * and pinned audio were generated from DIFFERENT script versions. Both
 * `deckVersion`/`audioVersion`/`status !== "STALE"` and "do these rows
 * still exist" are caller responsibilities - `runVideoGeneration` above
 * already performs exactly that revalidation for its own pinned ids, and
 * this function deliberately does not duplicate that business rule (this
 * task's own "do not create a second timing algorithm in the video
 * worker" / "avoid changing the broader generation orchestration").
 *
 * `scriptVersion` may be null only in the defensive case where the
 * pinned ScriptVersion row itself no longer exists (should not happen in
 * practice - ScriptVersion rows are never hard-deleted - but this
 * function does not assume it) - in that case slide weighting falls back
 * to the documented equal-weight policy (see `computeSlideTimingPlan`'s
 * own doc comment), since there is no script text at all to weight by.
 */
export function buildSlideTimingPlanForVideo(
  deckVersion: PrismaSlideDeckVersion,
  audioVersion: PrismaAudioVersion,
  scriptVersion: PrismaScriptVersion | null,
  audioDurationSeconds: number,
): SlideTimingPlan {
  if (deckVersion.scriptVersionId !== audioVersion.scriptVersionId) {
    throw new ScriptProvenanceMismatchError(
      "The pinned slide deck and pinned audio were generated from different script versions; refusing to compute a timing plan against inconsistent provenance.",
    );
  }

  const deckContent = (deckVersion.slideJson ?? {}) as SlideDeckContentShapeForTiming;
  const slides = deckContent.slides ?? [];

  const scriptContent = (scriptVersion?.contentJson ?? {}) as ScriptContentShapeForTiming;
  const sections = scriptContent.sections ?? [];

  const weightedSlides = computeSlideWeightsFromScript(slides, sections);
  return computeSlideTimingPlan(weightedSlides, audioDurationSeconds);
}
