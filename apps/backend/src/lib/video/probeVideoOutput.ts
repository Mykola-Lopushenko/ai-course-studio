import path from "node:path";
import { runProcess, ProcessSpawnError, ProcessTimeoutError, ProcessAbortedError } from "../process/processRunner";
import {
  MissingFfprobeForOutputCheckError,
  MalformedProbeOutputError,
  MissingVideoStreamError,
  MissingAudioStreamError,
  UnexpectedVideoCodecError,
  UnexpectedAudioCodecError,
  UnexpectedResolutionError,
  UnexpectedPixelFormatError,
  UnexpectedFrameRateError,
  InvalidOutputDurationError,
  DurationDivergenceTooLargeError,
  VideoAssemblyCancelledError,
} from "./videoAssemblyErrors";

/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Independently validates an
 * assembled MP4 with real `ffprobe` - the SAME discipline Task 15B.2
 * applies to its own rasterized PNGs and Task 15B.3's prober applies to
 * narration audio: FFmpeg's own zero exit code is never treated as proof
 * the output is correct (this task's own explicit "do not rely on the
 * filename extension or FFmpeg exit code alone" instruction) - only a
 * real, structured `ffprobe` inspection of the actual produced file is.
 */

const DEFAULT_FFPROBE_TIMEOUT_MS = 30_000;
const FFPROBE_PATH_ENV_VAR = "FFPROBE_PATH";
const EXPECTED_VIDEO_CODEC = "h264";
const EXPECTED_AUDIO_CODEC = "aac";
/** How far `r_frame_rate` may drift from the target FPS before this is
 * treated as a real encoding problem rather than parse noise - FFmpeg's
 * own `-r 30` output should report exactly `"30/1"`, so this only needs
 * to tolerate trivial float-parse slop, not a genuinely different frame
 * rate. */
const FRAME_RATE_TOLERANCE = 0.05;

function resolveFfprobeExecutable(): string {
  const override = process.env[FFPROBE_PATH_ENV_VAR];
  if (override && override.trim().length > 0) {
    return override;
  }
  return "ffprobe";
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  r_frame_rate?: string;
  duration?: string;
}

interface FfprobeFormat {
  duration?: string;
  size?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

export interface ProbeVideoOutputOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  expectedWidth?: number;
  expectedHeight?: number;
  expectedFps?: number;
  /** Narration audio's own authoritative duration (Task 15B.3's
   * `plan.audioDurationSeconds`) - the output's measured durations are
   * compared against this, not an arbitrary guess. */
  expectedDurationSeconds?: number;
  /** Maximum allowed divergence between the output's own video-stream
   * duration and audio-stream duration, AND between the container
   * duration and `expectedDurationSeconds`. Default 0.5s - looser than
   * the one-video-frame (33ms) tolerance used elsewhere in this task
   * because AAC encoding introduces a small, normal amount of encoder
   * priming/padding (silence samples added at the start of the encoded
   * stream to let the filterbank fill, typically on the order of one
   * AAC frame = 1024 samples ≈ 21ms at 48kHz, plus container-level
   * rounding) - this task's own "AAC encoding delay/padding is
   * accounted for within reasonable tolerance" instruction - while still
   * catching a genuinely wrong assembly (which in practice diverges by
   * whole seconds, not tens of milliseconds). */
  durationToleranceSeconds?: number;
}

function parsePositiveSeconds(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

/** Parses ffprobe's own `"num/den"` frame-rate string into a plain
 * number, or `null` if it cannot be parsed/is non-finite. */
export function parseFrameRate(rFrameRate: string | undefined): number | null {
  if (!rFrameRate) return null;
  const match = rFrameRate.match(/^(\d+)\/(\d+)$/);
  if (!match) return null;
  const numerator = Number.parseInt(match[1], 10);
  const denominator = Number.parseInt(match[2], 10);
  if (denominator === 0) return null;
  const value = numerator / denominator;
  return Number.isFinite(value) ? value : null;
}

export interface VideoOutputProbeResult {
  videoCodec: string;
  audioCodec: string;
  width: number;
  height: number;
  pixFmt: string;
  fps: number;
  videoDurationSeconds: number;
  audioDurationSeconds: number;
  containerDurationSeconds: number;
}

/**
 * Runs real `ffprobe` against `filePath` and validates every property
 * this task's own section 9 enumerates. Throws a specific, typed
 * `VideoAssemblyError` subclass naming exactly which expectation failed
 * - never a generic "invalid video" error - so a caller can distinguish
 * (for example) a codec problem from a resolution problem.
 */
export async function probeVideoOutput(
  filePath: string,
  options: ProbeVideoOutputOptions = {},
): Promise<VideoOutputProbeResult> {
  const executable = resolveFfprobeExecutable();
  const args = ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", path.resolve(filePath)];

  let result;
  try {
    result = await runProcess({
      executable,
      args,
      timeoutMs: options.timeoutMs ?? DEFAULT_FFPROBE_TIMEOUT_MS,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof ProcessSpawnError) {
      throw new MissingFfprobeForOutputCheckError(`ffprobe could not be launched: ${err.message}`, err);
    }
    if (err instanceof ProcessTimeoutError) {
      throw new MalformedProbeOutputError(`ffprobe timed out: ${err.message}`, err);
    }
    if (err instanceof ProcessAbortedError) {
      throw new VideoAssemblyCancelledError("Output validation was cancelled.", err);
    }
    throw new MalformedProbeOutputError(`ffprobe failed: ${(err as Error).message}`, err);
  }

  if (result.exitCode !== 0) {
    throw new MalformedProbeOutputError(
      `ffprobe exited with code ${result.exitCode} while validating the assembled video.${
        result.stderr ? ` stderr tail: ${result.stderr.slice(-300)}` : ""
      }`,
    );
  }

  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(result.stdout) as FfprobeOutput;
  } catch (err) {
    throw new MalformedProbeOutputError(`ffprobe stdout was not valid JSON: ${(err as Error).message}`, err);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new MalformedProbeOutputError("ffprobe stdout did not parse to a JSON object.");
  }

  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  if (!videoStream) {
    throw new MissingVideoStreamError("No video stream found in the assembled output.");
  }
  const audioStream = streams.find((s) => s.codec_type === "audio");
  if (!audioStream) {
    throw new MissingAudioStreamError("No audio stream found in the assembled output.");
  }

  if (videoStream.codec_name !== EXPECTED_VIDEO_CODEC) {
    throw new UnexpectedVideoCodecError(`Video codec is "${videoStream.codec_name}", expected "${EXPECTED_VIDEO_CODEC}".`);
  }
  if (audioStream.codec_name !== EXPECTED_AUDIO_CODEC) {
    throw new UnexpectedAudioCodecError(`Audio codec is "${audioStream.codec_name}", expected "${EXPECTED_AUDIO_CODEC}".`);
  }

  const expectedWidth = options.expectedWidth ?? 1920;
  const expectedHeight = options.expectedHeight ?? 1080;
  if (videoStream.width !== expectedWidth || videoStream.height !== expectedHeight) {
    throw new UnexpectedResolutionError(
      `Video resolution is ${videoStream.width}x${videoStream.height}, expected ${expectedWidth}x${expectedHeight}.`,
    );
  }

  if (videoStream.pix_fmt !== "yuv420p") {
    throw new UnexpectedPixelFormatError(`Pixel format is "${videoStream.pix_fmt}", expected "yuv420p".`);
  }

  const expectedFps = options.expectedFps ?? 30;
  const fps = parseFrameRate(videoStream.r_frame_rate);
  if (fps === null || Math.abs(fps - expectedFps) > FRAME_RATE_TOLERANCE) {
    throw new UnexpectedFrameRateError(`Frame rate is "${videoStream.r_frame_rate}", expected ${expectedFps} FPS.`);
  }

  const videoDurationSeconds = parsePositiveSeconds(videoStream.duration);
  const audioDurationSeconds = parsePositiveSeconds(audioStream.duration);
  const containerDurationSeconds = parsePositiveSeconds(parsed.format?.duration);
  if (videoDurationSeconds === null || audioDurationSeconds === null || containerDurationSeconds === null) {
    throw new InvalidOutputDurationError(
      "The assembled video's measured video/audio/container duration is missing or not a valid positive number.",
    );
  }

  const durationTolerance = options.durationToleranceSeconds ?? 0.5;
  const videoAudioDivergence = Math.abs(videoDurationSeconds - audioDurationSeconds);
  if (videoAudioDivergence > durationTolerance) {
    throw new DurationDivergenceTooLargeError(
      `Video stream duration (${videoDurationSeconds}s) and audio stream duration (${audioDurationSeconds}s) diverge by ${videoAudioDivergence}s, exceeding the ${durationTolerance}s tolerance.`,
    );
  }
  if (options.expectedDurationSeconds !== undefined) {
    const containerDivergence = Math.abs(containerDurationSeconds - options.expectedDurationSeconds);
    if (containerDivergence > durationTolerance) {
      throw new DurationDivergenceTooLargeError(
        `Container duration (${containerDurationSeconds}s) diverges from the expected narration duration (${options.expectedDurationSeconds}s) by ${containerDivergence}s, exceeding the ${durationTolerance}s tolerance.`,
      );
    }
  }

  return {
    videoCodec: videoStream.codec_name,
    audioCodec: audioStream.codec_name,
    width: videoStream.width,
    height: videoStream.height,
    pixFmt: videoStream.pix_fmt,
    fps,
    videoDurationSeconds,
    audioDurationSeconds,
    containerDurationSeconds,
  };
}
