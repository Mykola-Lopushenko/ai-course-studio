import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { runProcess, ProcessSpawnError, ProcessTimeoutError, ProcessAbortedError } from "../process/processRunner";
import { writeStreamToFile } from "./streamToFile";
import type { VideoWorkspace } from "./tempWorkspace";
import {
  MissingFfprobeError,
  FfprobeTimeoutError,
  FfprobeProcessFailedError,
  MalformedFfprobeOutputError,
  InvalidAudioDurationError,
  AudioProbeCancelledError,
} from "./audioProbeErrors";

/**
 * TASK 15B.3 (Slide Timing & Audio Alignment). Measures a real audio
 * file's duration with `ffprobe`, through the Task 15B.1 process runner
 * (never a shell string).
 *
 * This is deliberately the ONLY source of truth this task introduces for
 * "how long is the narration, really." `AudioVersion.durationSeconds`
 * (see voice.service.ts's `measureMp3DurationSeconds`) is a real-bytes-
 * derived but still APPROXIMATE value - it assumes constant bitrate from
 * the first MPEG frame header and rounds to whole seconds - adequate for
 * display, but this task's own explicit instruction is "do not use
 * estimated MP3 duration derived from file size as the authoritative
 * timing source." Every slide-timing calculation in this task uses THIS
 * module's ffprobe-measured value instead, never
 * `AudioVersion.durationSeconds`.
 */

const DEFAULT_FFPROBE_TIMEOUT_MS = 30_000;
const FFPROBE_PATH_ENV_VAR = "FFPROBE_PATH";

function resolveFfprobeExecutable(): string {
  const override = process.env[FFPROBE_PATH_ENV_VAR];
  if (override && override.trim().length > 0) {
    return override;
  }
  return "ffprobe";
}

export interface ProbeAudioDurationOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface FfprobeStream {
  codec_type?: string;
  duration?: string;
}

interface FfprobeFormat {
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

/** Parses a duration string the way ffprobe prints it (`"3.422041"`,
 * occasionally `"N/A"` for a stream with no usable duration) into a
 * finite, strictly positive number of seconds, or `null` if it cannot be
 * trusted. Centralizing this means the "reject missing/NaN/Infinity/
 * zero/negative" requirement is enforced identically for the stream-level
 * and the container-level duration field. */
function parsePositiveSeconds(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * Extracts the most trustworthy duration from ffprobe's own parsed JSON.
 * Prefers the first AUDIO stream's own `duration` (the actual decoded
 * sample count / sample rate for that stream) over the container-level
 * `format.duration` (which can include container padding or be absent
 * for some formats) - falling back to the container duration only when
 * no usable per-stream duration exists. Documented, not silent: callers
 * never see WHICH path was used today (both produce an equally
 * authoritative "measured from real ffprobe output" value), but this is
 * the one place that policy lives.
 */
export function extractAudioDurationSeconds(output: FfprobeOutput): number | null {
  const audioStream = (output.streams ?? []).find((s) => s.codec_type === "audio");
  const streamDuration = parsePositiveSeconds(audioStream?.duration);
  if (streamDuration !== null) return streamDuration;
  return parsePositiveSeconds(output.format?.duration);
}

/**
 * Probes a REAL file already on disk. Low-level primitive - the typical
 * caller is `probeStoredAudioDuration` below, which first lands a
 * `StorageAdapter.get()` stream onto disk inside a `VideoWorkspace`
 * (ffprobe needs a real file path; it cannot read from a Node stream).
 */
export async function probeAudioDurationSeconds(
  filePath: string,
  options: ProbeAudioDurationOptions = {},
): Promise<number> {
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
      throw new MissingFfprobeError(`ffprobe could not be launched: ${err.message}`, err);
    }
    if (err instanceof ProcessTimeoutError) {
      throw new FfprobeTimeoutError(`ffprobe timed out: ${err.message}`, err);
    }
    if (err instanceof ProcessAbortedError) {
      throw new AudioProbeCancelledError("ffprobe was cancelled.", err);
    }
    throw new FfprobeProcessFailedError(`ffprobe failed: ${(err as Error).message}`, err);
  }

  if (result.exitCode !== 0) {
    // ffprobe reliably exits non-zero for a file it cannot open/decode at
    // all (confirmed: missing file, and a plain non-media file both exit
    // 1) - this is the main real-world "invalid media" signal, distinct
    // from a malformed-JSON parse failure below.
    throw new FfprobeProcessFailedError(
      `ffprobe exited with code ${result.exitCode}.${result.stderr ? ` stderr tail: ${result.stderr.slice(-300)}` : ""}`,
    );
  }

  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(result.stdout) as FfprobeOutput;
  } catch (err) {
    throw new MalformedFfprobeOutputError(`ffprobe stdout was not valid JSON: ${(err as Error).message}`, err);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new MalformedFfprobeOutputError("ffprobe stdout did not parse to a JSON object.");
  }

  const durationSeconds = extractAudioDurationSeconds(parsed);
  if (durationSeconds === null) {
    throw new InvalidAudioDurationError(
      "ffprobe produced no usable positive, finite duration on either the audio stream or the container.",
    );
  }
  return durationSeconds;
}

/**
 * Lands a `StorageAdapter.get()` stream on disk inside `workspace` and
 * probes IT - the integration point real callers use. Deliberately takes
 * a `Readable`, never a `StorageAdapter` instance or a storage key
 * directly, so this module stays agnostic to which `StorageAdapter`
 * implementation is configured (per this task's explicit "do not assume
 * all storage is local filesystem storage" - a future S3/GCS-backed
 * adapter's `get()` still returns a plain Node `Readable`, which is all
 * this function needs).
 */
export async function probeStoredAudioDuration(
  audioStream: Readable,
  workspace: VideoWorkspace,
  options: ProbeAudioDurationOptions = {},
): Promise<number> {
  const localPath = workspace.resolve(`narration-audio-${randomUUID()}.audio`);
  await writeStreamToFile(audioStream, localPath);
  return probeAudioDurationSeconds(localPath, options);
}
