import { z } from "zod";
import { canonicalBriefStatusSchema } from "./canonicalBrief";

/**
 * TASK 15A (Video Generation Foundation). Same StageStatus-derived wire
 * enum every other stage's version row already uses (see slide.ts's
 * slideDeckStatusSchema / voice.ts's audioVersionStatusSchema, which this
 * is modeled on directly) - a VideoVersion's `status` follows the
 * identical NOT_STARTED/IN_REVIEW/APPROVED/STALE/WAIVED lifecycle.
 * Approval here is optional, exactly like AudioVersion's (Decision 6) -
 * never a generation-readiness gate for anything downstream, since there
 * is nothing downstream of video yet.
 */
export const videoVersionStatusSchema = canonicalBriefStatusSchema;
export type VideoVersionStatus = z.infer<typeof videoVersionStatusSchema>;

/**
 * Metadata about this version's generated video file, if generation has
 * succeeded at least once - null until then. Mirrors voice.ts's
 * audioVersionFileSchema exactly: carries no storageKey (an internal
 * StorageAdapter detail) and no raw bytes - the file itself is retrieved
 * through the dedicated download endpoint, never inlined here.
 */
export const videoVersionFileSchema = z.object({
  artifactId: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative().nullable(),
  durationSeconds: z.number().int().nonnegative().nullable(),
  generatedAt: z.string().datetime(),
});
export type VideoVersionFile = z.infer<typeof videoVersionFileSchema>;

/**
 * Wire representation of a persisted VideoVersion row, returned from
 * every video.* endpoint (list/get/current/approve/download). Unlike
 * SlideDeckVersion/AudioVersion (each pinned to exactly one upstream
 * ScriptVersion), a VideoVersion is pinned to exactly TWO upstream
 * versions - `deckVersionId`/`audioVersionId` - reflecting Task 15's
 * architecture: one lesson-level SlideDeckVersion + one lesson-level
 * AudioVersion => one lesson-level VideoVersion, never per-slide. Both
 * are resolved server-side from the lesson's approved pointers at
 * quote/job-creation time and never change afterward - see
 * video.service.ts's buildVideoInputSnapshot.
 */
export const videoVersionSchema = z.object({
  id: z.string(),
  lessonId: z.string(),
  courseId: z.string(),
  deckVersionId: z.string(),
  audioVersionId: z.string(),
  generationJobId: z.string().nullable(),
  version: z.number().int().positive(),
  status: videoVersionStatusSchema,
  videoFile: videoVersionFileSchema.nullable(),
  approvedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type VideoVersion = z.infer<typeof videoVersionSchema>;

/**
 * Starting a video generation is always scoped to one lesson - the
 * backend resolves the lesson's approved SlideDeckVersion AND approved
 * AudioVersion server-side (never trusted from the client, never merely
 * "the latest" of either - same Decision-1-style posture as every other
 * stage's generate input). Unlike script/slides/voice, there is no
 * free-text `instructions` field here: Task 15A's MockVideoRenderer (and
 * Task 15B's eventual real renderer) perform a deterministic assembly of
 * already-approved material, not an AI generation a user might want to
 * steer with a prompt.
 */
export const generateVideoInputSchema = z.object({
  lessonId: z.string().min(1),
});
export type GenerateVideoInput = z.infer<typeof generateVideoInputSchema>;
