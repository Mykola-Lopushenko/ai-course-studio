import { mkdir } from "node:fs/promises";
import type { Readable } from "node:stream";
import { withTempWorkspace, type VideoWorkspace } from "./tempWorkspace";
import { writeStreamToFile } from "./streamToFile";
import { rasterizePptx } from "./rasterizePptx";
import { probeAudioDurationSeconds } from "./probeAudioDuration";
import { assembleAndValidateMp4, type AssembleMp4Options } from "./assembleMp4";
import type { SlideImageInput } from "./ffmpegConcat";
import type { SlideTimingPlan } from "./slideTimingPlan";
import { computeFileChecksum } from "../storage/streamingChecksum";
import { storageAdapter } from "../storage";

/**
 * TASK 15B.5B (Real Video Pipeline Integration). Composes every
 * previously-built, individually-tested Task 15B.1-15B.4 primitive into
 * the one real, end-to-end "pinned deck + pinned audio -> durable MP4"
 * operation that Task 15B.5A's audit identified as the sole missing
 * link, deliberately kept Prisma-free (like every other lib/video/*.ts
 * module) - this file never sees a SlideDeckVersion/AudioVersion/
 * ScriptVersion row, only the plain streams/counts/options
 * video.service.ts has already resolved from them. This is what keeps
 * this module composable and unit-testable without a database, and
 * what avoids a circular import back into video.service.ts (which is
 * exactly where the one Prisma-aware step - computing the slide timing
 * plan via buildSlideTimingPlanForVideo, which needs
 * deckVersion/audioVersion/scriptVersion rows - still lives).
 * `buildTimingPlan` below is how that Prisma-aware step is threaded
 * through without this file importing it directly: video.service.ts
 * passes a closure that already has its own deck/audio/script rows
 * captured, and this file calls it with nothing but the one real,
 * ffprobe-measured number (`audioDurationSeconds`) it cannot compute
 * itself - the exact ordering Task 15B.5B's own instructions require
 * (probe the real audio file BEFORE building the plan, never the
 * AudioVersion.durationSeconds CBR estimate).
 *
 * Lifecycle guarantee (Task 15B.5B section 3, "critical temporary
 * workspace requirement"): every step - landing both inputs on disk,
 * rasterizing, probing, assembling, validating, and the final
 * `storageAdapter.putFile` upload - runs inside ONE `withTempWorkspace`
 * call. `putFile` durably persists the assembled MP4 to storage BEFORE
 * this function's promise resolves, which is BEFORE `withTempWorkspace`
 * ever runs its `finally` cleanup - so a caller can never observe a
 * "success" that pointed at a temporary path, and the workspace is
 * guaranteed removed (success, failure, or a thrown error at any stage)
 * without this file needing its own try/finally on top of the one
 * `withTempWorkspace` already provides.
 */

export interface RenderRealVideoInput {
  /** A fresh, not-yet-consumed stream of the pinned SlideDeckVersion's
   * rendered .pptx bytes - typically slides.service.ts's
   * `getSlideDeckPptxForRasterization(...).stream`. */
  pptxStream: Readable;
  /** A fresh, not-yet-consumed stream of the pinned AudioVersion's
   * narration .mp3 bytes - obtained from its own Artifact.storageKey via
   * `storageAdapter.get`, NEVER a newly-generated narration (Task
   * 15B.5B's own explicit instruction: reuse the pinned AudioVersion,
   * never re-run TTS during video rendering). */
  audioStream: Readable;
  /** The pinned SlideDeckVersion's own authoritative slide count (from
   * its slideJson, never guessed) - passed through to `rasterizePptx`
   * so a LibreOffice/Poppler page-count mismatch is caught immediately
   * rather than silently producing a short/long video. */
  expectedSlideCount: number;
  /**
   * Builds the deterministic slide-timing plan from the REAL,
   * ffprobe-measured audio duration this function itself computes -
   * see this file's own doc comment above for why this is a callback
   * rather than a direct call to buildSlideTimingPlanForVideo (keeping
   * this module Prisma-free). Thrown errors (e.g.
   * ScriptProvenanceMismatchError) propagate unchanged - caught by
   * video.service.ts's own caller, exactly like every other step below.
   */
  buildTimingPlan: (audioDurationSeconds: number) => SlideTimingPlan;
  assembleOptions?: AssembleMp4Options;
}

export interface RenderRealVideoResult {
  storageKey: string;
  mimeType: string;
  size: number;
  checksum: string;
  /** The real, ffprobe-measured duration of the assembled container
   * (`VideoOutputProbeResult.containerDurationSeconds`) - never the
   * input timing plan's target duration - mirroring this codebase's
   * existing "measure the real output, never trust the plan/estimate"
   * convention (see probeAudioDuration.ts's own doc comment on the same
   * principle one stage upstream). */
  durationSeconds: number;
}

async function materializeInputs(
  workspace: VideoWorkspace,
  pptxStream: Readable,
  audioStream: Readable,
): Promise<{ pptxPath: string; audioPath: string }> {
  const inputDir = workspace.resolve("input");
  await mkdir(inputDir, { recursive: true });
  const pptxPath = workspace.resolve("input/deck.pptx");
  const audioPath = workspace.resolve("input/narration.mp3");
  // Sequential, not Promise.all: both streams are landed into the SAME
  // freshly-created `input` directory, and there is no benefit to
  // parallelizing two independent disk writes here versus the clarity
  // of a straightforward failure attributable to one specific stream.
  await writeStreamToFile(pptxStream, pptxPath);
  await writeStreamToFile(audioStream, audioPath);
  return { pptxPath, audioPath };
}

export async function renderRealVideo(input: RenderRealVideoInput): Promise<RenderRealVideoResult> {
  return withTempWorkspace(async (workspace) => {
    const { pptxPath, audioPath } = await materializeInputs(workspace, input.pptxStream, input.audioStream);

    const rasterized = await rasterizePptx(pptxPath, workspace, {
      expectedSlideCount: input.expectedSlideCount,
    });

    // Real, ffprobe-measured duration of the materialized narration file
    // - never AudioVersion.durationSeconds's CBR estimate - see this
    // file's own doc comment and probeAudioDuration.ts's.
    const audioDurationSeconds = await probeAudioDurationSeconds(audioPath);

    const plan = input.buildTimingPlan(audioDurationSeconds);

    const slides: SlideImageInput[] = rasterized.slides.map((slide) => ({
      slideIndex: slide.slideIndex,
      imagePath: slide.imagePath,
    }));

    const assembled = await assembleAndValidateMp4(slides, plan, audioPath, workspace, input.assembleOptions);

    // Upload BEFORE returning - this is what makes the upload happen
    // before withTempWorkspace's finally-block cleanup, per Task
    // 15B.5B section 3's explicit requirement.
    const { checksum, size } = await computeFileChecksum(assembled.outputPath);
    const storageKey = await storageAdapter.putFile(assembled.outputPath, "video.mp4");

    return {
      storageKey,
      mimeType: "video/mp4",
      size,
      checksum,
      durationSeconds: assembled.probe.containerDurationSeconds,
    };
  });
}
