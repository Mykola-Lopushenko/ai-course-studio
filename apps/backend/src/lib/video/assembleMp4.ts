import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import {
  runProcess,
  ProcessSpawnError,
  ProcessTimeoutError,
  ProcessAbortedError,
  type RunProcessResult,
} from "../process/processRunner";
import type { VideoWorkspace } from "./tempWorkspace";
import { writeStreamToFile } from "./streamToFile";
import { readPngDimensions, InvalidPngError } from "./pngDimensions";
import { TARGET_SLIDE_WIDTH_PX, TARGET_SLIDE_HEIGHT_PX } from "./pdfToPngConvert";
import { probeAudioDurationSeconds } from "./probeAudioDuration";
import type { SlideTimingPlan } from "./slideTimingPlan";
import { computeFrameAllocation, OUTPUT_FPS, type FrameAllocationPlan } from "./frameAllocation";
import { writeConcatFile, toFfmpegFileUrl, type SlideImageInput } from "./ffmpegConcat";
import { probeVideoOutput, type VideoOutputProbeResult } from "./probeVideoOutput";
import {
  EmptySlideListError,
  DuplicateSlideIndexError,
  MissingSlideImageError,
  SlideImageUnreadableError,
  InvalidSlideImageDimensionsError,
  TimingPlanSlideMismatchError,
  AudioSourceUnavailableError,
  AudioDurationMismatchError,
  MissingFfmpegError,
  FfmpegTimeoutError,
  FfmpegProcessFailedError,
  VideoAssemblyCancelledError,
  OutputMissingError,
  OutputEmptyError,
} from "./videoAssemblyErrors";

/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Combines Task 15B.2's ordered,
 * rasterized slide PNGs, Task 15B.3's deterministic slide timing plan,
 * and the lesson's existing real narration audio into one real, playable
 * MP4, using real `ffmpeg` through the Task 15B.1 process runner (array
 * arguments, never a shell string).
 *
 * Deliberately NOT wired into `runVideoGeneration`/the generation worker
 * in this task (per this task's own explicit scope boundary) - purely
 * additive, independently-testable infrastructure for Task 15B.5 to call.
 * Never regenerates narration or slides, never touches billing/credit/
 * worker-concurrency behavior, and never persists its output itself -
 * the caller (a future Task 15B.5) is responsible for handing the
 * returned workspace-local file to `StorageAdapter.putFile` only AFTER
 * this function's own `probeVideoOutput.ts`-backed validation (performed
 * internally - see `assembleMp4`'s own doc comment below) has confirmed
 * it is a valid, correctly-encoded video.
 */

const DEFAULT_FFMPEG_TIMEOUT_MS = 10 * 60_000; // 10 minutes - encoding is CPU-bound and can legitimately take minutes for a long lesson; see docs/video-generation.md's own "resource considerations" section for the reasoning and Task 15B.5's own job-level timeout as the outer bound.
const FFMPEG_PATH_ENV_VAR = "FFMPEG_PATH";

/**
 * Encoding settings, exactly per this task's own section 6 - documented
 * here, in ONE place, rather than scattered across the argument array
 * below, so the chosen tradeoffs are visible without reading `ffmpeg`
 * flag soup:
 *
 * - `libx264` / `-crf 20` / `-preset medium`: CRF 20 is a commonly-used
 *   "visually lossless for typical viewing" setting for slide/screen-
 *   capture-style content (flat colors, sharp text edges, almost no
 *   motion) - lower than the x264 default (23) because slide text
 *   legibility matters more here than for general video, while still far
 *   above CRF 0 (true lossless)'s file-size cost. `medium` is x264's own
 *   default speed/compression-efficiency tradeoff point - slower presets
 *   (`slow`/`veryslow`) buy only marginal extra compression efficiency
 *   for this kind of low-motion content, at a real multi-x encode-time
 *   cost that is not worth it for an MVP assembly step; `medium` is kept
 *   as the one documented default rather than exposed as a tunable
 *   option this task does not ask for.
 * - `-pix_fmt yuv420p`: the one pixel format guaranteed to play back in
 *   virtually every browser/device H.264 decoder - required explicitly
 *   by this task, and also the input PNGs' own color data (RGB) must be
 *   explicitly converted to it rather than left to libx264's own default
 *   (which can vary).
 * - `-r 30 -vsync cfr`: forces a genuine constant 30 FPS output,
 *   resampling the concat demuxer's own (timestamp-approximate) image
 *   durations onto an exact frame grid - see ffmpegConcat.ts's own doc
 *   comment for why the concat file's `duration` directives alone are
 *   not sufficient on their own.
 * - `-c:a aac -b:a 192k -ar 48000 -ac 2`: a standard, widely-compatible
 *   AAC stereo encode at 48kHz - well above typical narration audio's
 *   own effective bitrate, so this never introduces audible additional
 *   compression artifacts beyond whatever the source narration already
 *   has.
 * - `-movflags +faststart`: required explicitly by this task - moves the
 *   MP4 "moov" atom to the front of the file so playback/streaming can
 *   begin before the whole file has downloaded.
 * - Deliberately NO `-shortest`: per this task's own explicit "do not
 *   blindly apply -shortest if it would truncate the audio" instruction.
 *   The concat-demuxer video's total duration is derived from the SAME
 *   frame grid `assembleMp4` validates against the real, measured audio
 *   duration (see `assertAudioDurationMatchesPlan`), so video and audio
 *   are already within one frame of each other by construction - there
 *   is no legitimate case in this pipeline where one stream would need
 *   to be forcibly truncated to match the other, and doing so
 *   unconditionally would risk cutting off real narration if that
 *   invariant were ever violated by a future caller bug instead of
 *   surfacing it as a loud, typed error.
 */
const VIDEO_CODEC_ARGS = ["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p"];
const AUDIO_CODEC_ARGS = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"];

/**
 * CROSS-VERSION FFMPEG COMPATIBILITY (found via a real Windows 11 /
 * FFmpeg 9.0.2 test run, not assumed): FFmpeg 9.x removed the `-vsync`
 * option entirely (`Unrecognized option 'vsync'.`), while this
 * sandbox's own FFmpeg 4.4.2 predates `-fps_mode` and does not
 * recognize IT either - there is no single flag that works unmodified
 * on both. `-fps_mode` is FFmpeg's own documented direct successor to
 * `-vsync` (same purpose - constant/variable/passthrough frame-rate
 * resampling of the output - same accepted values, including `cfr`;
 * see https://ffmpeg.org/ffmpeg.html#Advanced-options, where `-vsync`
 * is documented as a deprecated alias for `-fps_mode`), so
 * `buildFfmpegArgs` tries it FIRST by default - correct and sufficient
 * on any current or future FFmpeg. `assembleMp4` below falls back to
 * `-vsync cfr` with exactly one retry if, and only if, FFmpeg's own
 * stderr says `fps_mode` itself was the unrecognized option - confirmed
 * empirically on an older FFmpeg to fail in under
 * 30ms at argument-parsing time, before any real encoding work starts,
 * so this fallback is never a wasted double-encode, only a wasted
 * ~30ms argument-parsing attempt on an old FFmpeg build.
 */
export const FPS_SYNC_MODERN_ARGS = ["-fps_mode", "cfr"];
export const FPS_SYNC_LEGACY_ARGS = ["-vsync", "cfr"];

/**
 * True if `stderr` indicates FFmpeg rejected the `fps_mode` option
 * itself (as opposed to some unrelated failure) - the narrow signal
 * `assembleMp4` uses to decide whether retrying with the legacy
 * `-vsync` flag is worth attempting, rather than retrying blindly on
 * every failure (which could mask or duplicate-report a genuinely
 * unrelated error).
 */
export function isFpsModeUnsupportedError(stderr: string): boolean {
  return /unrecognized option/i.test(stderr) && /fps_mode/i.test(stderr);
}

function resolveFfmpegExecutable(): string {
  const override = process.env[FFMPEG_PATH_ENV_VAR];
  if (override && override.trim().length > 0) {
    return override;
  }
  return "ffmpeg";
}

export interface AssembleMp4Options {
  /** Maximum allowed difference between the real, ffprobe-measured
   * duration of the materialized audio file and `plan.audioDurationSeconds`
   * before this function refuses to proceed (`AudioDurationMismatchError`)
   * - defense in depth against a caller accidentally pairing a timing
   * plan with a DIFFERENT audio file than the one it was computed
   * against. Default 50ms - comfortably looser than a single video
   * frame (33.3ms at 30 FPS) so ordinary floating-point/measurement
   * noise never false-positives, while still catching a genuinely wrong
   * pairing (which in practice differs by whole seconds, not
   * milliseconds). */
  audioDurationToleranceSeconds?: number;
  ffmpegTimeoutMs?: number;
  signal?: AbortSignal;
  fps?: number;
}

export interface AssembleMp4Result {
  /** Absolute path to the assembled MP4, inside the caller's workspace.
   * NOT YET VALIDATED as a correct video - see probeVideoOutput.ts; a
   * caller MUST run that validation (or call `assembleAndValidateMp4`
   * below, which does so automatically) before treating this file as a
   * real deliverable. Only valid until the workspace is cleaned up. */
  outputPath: string;
  frameAllocation: FrameAllocationPlan;
}

function assertNoDuplicateAndSortSlides(slides: SlideImageInput[]): SlideImageInput[] {
  if (slides.length === 0) {
    throw new EmptySlideListError();
  }
  const seen = new Set<number>();
  for (const slide of slides) {
    if (seen.has(slide.slideIndex)) {
      throw new DuplicateSlideIndexError(slide.slideIndex);
    }
    seen.add(slide.slideIndex);
  }
  // Defense in depth - same principle as rasterizePptx.ts/slideTimingPlan.ts:
  // never trust the caller already passed slides in order.
  return [...slides].sort((a, b) => a.slideIndex - b.slideIndex);
}

function assertTimingPlanMatchesSlides(slides: SlideImageInput[], plan: SlideTimingPlan): void {
  const slideIndices = slides.map((s) => s.slideIndex);
  const planIndices = plan.slides.map((s) => s.slideIndex);
  if (slideIndices.length !== planIndices.length) {
    throw new TimingPlanSlideMismatchError(
      `Slide image count (${slideIndices.length}) does not match timing plan slide count (${planIndices.length}).`,
    );
  }
  for (let i = 0; i < slideIndices.length; i++) {
    if (slideIndices[i] !== planIndices[i]) {
      throw new TimingPlanSlideMismatchError(
        `Slide image at position ${i} has index ${slideIndices[i]} but the timing plan expects index ${planIndices[i]} there.`,
      );
    }
  }
}

async function assertSlideImagesValid(slides: SlideImageInput[]): Promise<void> {
  for (const slide of slides) {
    let fileInfo;
    try {
      fileInfo = await stat(slide.imagePath);
    } catch (err) {
      throw new MissingSlideImageError(`Slide ${slide.slideIndex}: ${(err as Error).message}`);
    }
    if (fileInfo.size === 0) {
      throw new MissingSlideImageError(`Slide ${slide.slideIndex}'s image file is empty.`);
    }
    let dimensions;
    try {
      dimensions = await readPngDimensions(slide.imagePath);
    } catch (err) {
      if (err instanceof InvalidPngError) {
        throw new SlideImageUnreadableError(`Slide ${slide.slideIndex}: ${err.message}`, err);
      }
      throw err;
    }
    if (dimensions.width !== TARGET_SLIDE_WIDTH_PX || dimensions.height !== TARGET_SLIDE_HEIGHT_PX) {
      throw new InvalidSlideImageDimensionsError(
        `Slide ${slide.slideIndex} is ${dimensions.width}x${dimensions.height}, expected ${TARGET_SLIDE_WIDTH_PX}x${TARGET_SLIDE_HEIGHT_PX}.`,
      );
    }
  }
}

/**
 * Lands `audioSource` (a real file already on disk, or a stream to be
 * written into the workspace first) and independently re-measures its
 * REAL duration with `probeAudioDuration.ts`'s existing ffprobe-based
 * prober - deliberately reusing that one module rather than a second
 * duration-measurement implementation - then checks it against
 * `plan.audioDurationSeconds` (the value Task 15B.3's timing plan was
 * actually computed against). A mismatch beyond `toleranceSeconds`
 * throws `AudioDurationMismatchError` rather than silently assembling a
 * video whose slide timeline no longer corresponds to the audio it will
 * actually be muxed with.
 */
async function materializeAndValidateAudio(
  audioSource: Readable | string,
  workspace: VideoWorkspace,
  plan: SlideTimingPlan,
  toleranceSeconds: number,
): Promise<string> {
  let audioPath: string;
  if (typeof audioSource === "string") {
    audioPath = audioSource;
    try {
      const info = await stat(audioPath);
      if (info.size === 0) {
        throw new AudioSourceUnavailableError(`Audio file at ${audioPath} is empty.`);
      }
    } catch (err) {
      if (err instanceof AudioSourceUnavailableError) throw err;
      throw new AudioSourceUnavailableError(`Audio file could not be read: ${(err as Error).message}`, err);
    }
  } else {
    audioPath = workspace.resolve(`narration-audio-${randomUUID()}.audio`);
    try {
      await writeStreamToFile(audioSource, audioPath);
    } catch (err) {
      throw new AudioSourceUnavailableError(`Failed to materialize narration audio stream: ${(err as Error).message}`, err);
    }
  }

  const measuredDurationSeconds = await probeAudioDurationSeconds(audioPath);
  const divergence = Math.abs(measuredDurationSeconds - plan.audioDurationSeconds);
  if (divergence > toleranceSeconds) {
    throw new AudioDurationMismatchError(
      `Materialized audio's real measured duration (${measuredDurationSeconds}s) differs from the timing plan's audioDurationSeconds (${plan.audioDurationSeconds}s) by ${divergence}s, which exceeds the ${toleranceSeconds}s tolerance.`,
    );
  }
  return audioPath;
}

/**
 * Builds a one-line, actionable diagnostic string from a resolved
 * `RunProcessResult` plus the exact arguments ffmpeg was invoked with -
 * exit code, captured signal, the stderr tail (ffmpeg's own diagnostic
 * output almost always lands on stderr, not stdout), and whether that
 * output was truncated. Used both when ffmpeg's own exit code is
 * non-zero and, defensively, when ffmpeg reports success (exit 0) but
 * the expected output file is still missing or empty - either way, a
 * caller debugging a real failure (see this task's own Windows
 * integration-test follow-up, which hit exactly this gap) gets real
 * captured process output instead of a bare "no output file" message.
 */
function summarizeFfmpegFailure(result: RunProcessResult, args: string[]): string {
  const stderrTail = result.stderr.trim().length > 0 ? result.stderr.trim() : "(empty)";
  return [
    `ffmpeg exited with code ${result.exitCode}${result.signal ? ` (signal ${result.signal})` : ""}.`,
    `stderr${result.stderrTruncated ? " (truncated, showing tail)" : ""}: ${stderrTail}`,
    `args: ${args.join(" ")}`,
  ].join("\n");
}

/**
 * Builds the full `ffmpeg` argument array for one concat-demuxer +
 * narration-audio assembly. Exported for the same "argument construction
 * deserves its own focused unit test" reason as
 * libreOfficeConvert.ts/pdfToPngConvert.ts's own `buildXArgs` helpers -
 * every flag here is independently assertable without actually spawning
 * `ffmpeg`.
 */
export function buildFfmpegArgs(
  concatFilePath: string,
  audioPath: string,
  fps: number,
  targetDurationSeconds: number,
  outputPath: string,
  fpsSyncArgs: string[] = FPS_SYNC_MODERN_ARGS,
): string[] {
  return [
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    toFfmpegFileUrl(concatFilePath),
    "-i",
    toFfmpegFileUrl(audioPath),
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    ...VIDEO_CODEC_ARGS,
    "-r",
    String(fps),
    ...fpsSyncArgs,
    // EMPIRICALLY CONFIRMED FIX (real ffmpeg 4.4.2, not assumed): neither
    // the concat demuxer's own per-file `duration` directives nor the
    // documented "repeat the final file" workaround (see
    // ffmpegConcat.ts's own doc comment) bound the cfr frame-rate
    // resampling above (whichever of `-fps_mode cfr`/`-vsync cfr` was
    // actually used - see that flag's own doc comment) to the intended
    // total length on their own - measured
    // overshoot in testing was +3.2s (96 frames) for a 4-slide, ~12.4s
    // fixture, confirming this task's own warning that "FFmpeg
    // concat-demuxer behavior around the final frame and duration can be
    // subtle" and "do not assume concat file duration directives
    // automatically produce frame-perfect output." The seemingly obvious
    // fix, `-frames:v <totalFrames>`, was tried and REJECTED: it produces
    // a frame-exact video stream but, in the same tested ffmpeg build,
    // has a confirmed side effect of also truncating the separately
    // mapped AUDIO stream (measured: cut from a real 12.345s/580 AAC
    // frames down to 8.64s/406 frames) - exactly the "do not blindly
    // apply a limit that would truncate the audio" failure mode this
    // task explicitly warns against, just arrived at via `-frames:v`
    // instead of `-shortest`. The GLOBAL output option `-t
    // <targetDurationSeconds>` (applied here to the whole output,
    // affecting container-level muxing rather than one stream's encoder)
    // was tested and does NOT exhibit that side effect: in the same
    // fixture, video landed at exactly one frame over the target (372
    // vs. 371 frames - within this task's own "within one frame of the
    // authoritative audio duration when technically feasible"
    // allowance) while audio was measured at its full, untruncated real
    // duration. `targetDurationSeconds` is always
    // `frameAllocation.totalFrames / fps` - the exact value the frame
    // grid (frameAllocation.ts) computed from the real, ffprobe-measured
    // audio duration - never an independent guess.
    "-t",
    targetDurationSeconds.toFixed(6),
    ...AUDIO_CODEC_ARGS,
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    toFfmpegFileUrl(outputPath),
  ];
}

/**
 * Assembles one MP4 from ordered slide images, a validated timing plan,
 * and narration audio. Performs every pre-flight validation this task's
 * own section 4 enumerates, then invokes real `ffmpeg`. Does NOT itself
 * run output validation (see probeVideoOutput.ts) or persist the result
 * to durable storage - both are explicitly the caller's responsibility
 * (Task 15B.5), per this task's own scope boundary.
 */
export async function assembleMp4(
  slides: SlideImageInput[],
  plan: SlideTimingPlan,
  audioSource: Readable | string,
  workspace: VideoWorkspace,
  options: AssembleMp4Options = {},
): Promise<AssembleMp4Result> {
  const fps = options.fps ?? OUTPUT_FPS;
  const orderedSlides = assertNoDuplicateAndSortSlides(slides);
  assertTimingPlanMatchesSlides(orderedSlides, plan);
  await assertSlideImagesValid(orderedSlides);

  const frameAllocation = computeFrameAllocation(plan, fps);

  const audioPath = await materializeAndValidateAudio(
    audioSource,
    workspace,
    plan,
    options.audioDurationToleranceSeconds ?? 0.05,
  );

  const callId = randomUUID();
  const concatFilePath = workspace.resolve(`concat-${callId}.txt`);
  await writeConcatFile(orderedSlides, frameAllocation, concatFilePath);

  const outputPath = workspace.resolve(`assembled-${callId}.mp4`);
  const targetDurationSeconds = frameAllocation.totalFrames / fps;

  const invokeFfmpeg = async (fpsSyncArgs: string[]): Promise<{ args: string[]; result: RunProcessResult }> => {
    const args = buildFfmpegArgs(concatFilePath, audioPath, fps, targetDurationSeconds, outputPath, fpsSyncArgs);
    try {
      const result = await runProcess({
        executable: resolveFfmpegExecutable(),
        args,
        timeoutMs: options.ffmpegTimeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS,
        signal: options.signal,
      });
      return { args, result };
    } catch (err) {
      if (err instanceof ProcessSpawnError) {
        throw new MissingFfmpegError(`ffmpeg could not be launched: ${err.message}`, err);
      }
      if (err instanceof ProcessTimeoutError) {
        throw new FfmpegTimeoutError(`ffmpeg timed out: ${err.message}`, err);
      }
      if (err instanceof ProcessAbortedError) {
        throw new VideoAssemblyCancelledError("ffmpeg assembly was cancelled.", err);
      }
      throw new FfmpegProcessFailedError(`ffmpeg failed: ${(err as Error).message}`, err);
    }
  };

  let { args: ffmpegArgs, result: runResult } = await invokeFfmpeg(FPS_SYNC_MODERN_ARGS);

  // CROSS-VERSION FFMPEG COMPATIBILITY (found via a real Windows 11 /
  // FFmpeg 9.0.2 test run, not assumed - see FPS_SYNC_MODERN_ARGS's own
  // doc comment): FFmpeg 9.x removed `-vsync` entirely
  // (`Unrecognized option 'vsync'.`), so the modern `-fps_mode cfr` is
  // tried FIRST, above. If it was ITSELF the unrecognized option - this
  // sandbox's own FFmpeg 4.4.2 predates `-fps_mode` and fails this way
  // in well under a second, before any real encoding starts - retry
  // exactly once with the legacy `-vsync cfr` flag instead. Any other
  // failure (a genuinely bad input, a real encoding error) is NOT
  // retried, so a real problem is never masked or double-reported.
  if (runResult.exitCode !== 0 && isFpsModeUnsupportedError(runResult.stderr)) {
    ({ args: ffmpegArgs, result: runResult } = await invokeFfmpeg(FPS_SYNC_LEGACY_ARGS));
  }

  // DIAGNOSTIC GAP FOUND AND FIXED (Task 15B.4 Windows-integration-
  // failure follow-up): `runProcess` never THROWS on a non-zero exit
  // code - per its own contract (see processRunner.ts), interpreting an
  // exit code is deliberately the caller's job. This function used to
  // ignore `runResult` entirely and fall straight through to the
  // output-file `stat()` check below, so a real ffmpeg failure (wrong
  // arguments, an unreadable input, anything that makes ffmpeg exit
  // non-zero without crashing the process) surfaced only as a generic,
  // contentless `OutputMissingError` - exactly the failure mode a real
  // Windows run hit, with no way to tell from the error alone whether
  // ffmpeg was never even invoked correctly, crashed, or simply
  // couldn't find/open one of its inputs. Checking the exit code here,
  // explicitly, and attaching the real captured stderr tail (plus the
  // exact arguments used) to a `FfmpegProcessFailedError` makes that
  // failure actionable instead of silent.
  if (runResult.exitCode !== 0) {
    throw new FfmpegProcessFailedError(summarizeFfmpegFailure(runResult, ffmpegArgs));
  }

  let outputInfo;
  try {
    outputInfo = await stat(outputPath);
  } catch (err) {
    // Even here, exitCode was 0 (ffmpeg itself reported success) yet no
    // output file is present - still attach whatever stderr/stdout was
    // captured, since that is real diagnostic signal even on a
    // "successful" exit (e.g. ffmpeg silently writing to a different
    // resolved location than expected).
    throw new OutputMissingError(
      `Expected output was not found at ${outputPath}: ${(err as Error).message}
${summarizeFfmpegFailure(runResult, ffmpegArgs)}`,
    );
  }
  if (outputInfo.size === 0) {
    throw new OutputEmptyError(`Output file at ${outputPath} is empty.
${summarizeFfmpegFailure(runResult, ffmpegArgs)}`);
  }

  return { outputPath, frameAllocation };
}


export interface AssembleAndValidateMp4Result extends AssembleMp4Result {
  probe: VideoOutputProbeResult;
}

/**
 * Convenience wrapper: calls `assembleMp4`, then immediately validates
 * the result with `probeVideoOutput` using the SAME timing plan's
 * `audioDurationSeconds` as the expected container duration - this is
 * the function a caller (Task 15B.5) should normally use, so "assemble,
 * then independently verify before trusting the output" is not a step a
 * caller can accidentally skip. If probing fails, the invalid file is
 * left exactly where `assembleMp4` wrote it (inside the caller's
 * workspace) but this function throws rather than returning it - the
 * caller's own `withTempWorkspace` cleanup removes it along with every
 * other intermediate file; nothing here ever hands an unvalidated file
 * to a storage adapter.
 */
export async function assembleAndValidateMp4(
  slides: SlideImageInput[],
  plan: SlideTimingPlan,
  audioSource: Readable | string,
  workspace: VideoWorkspace,
  options: AssembleMp4Options = {},
): Promise<AssembleAndValidateMp4Result> {
  const assembled = await assembleMp4(slides, plan, audioSource, workspace, options);
  const probe = await probeVideoOutput(assembled.outputPath, {
    expectedFps: options.fps ?? OUTPUT_FPS,
    expectedDurationSeconds: plan.audioDurationSeconds,
    signal: options.signal,
  });
  return { ...assembled, probe };
}
