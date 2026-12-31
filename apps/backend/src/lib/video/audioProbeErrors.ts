/**
 * TASK 15B.3 (Slide Timing & Audio Alignment). Structured error types for
 * real `ffprobe`-based audio duration measurement (probeAudioDuration.ts),
 * mirroring Task 15B.2's `rasterizationErrors.ts` convention: a flat set
 * of named subclasses of one base, each with a short, caller-safe
 * `message` (no raw filesystem paths or raw process output) plus an
 * optional `diagnostics` string for server-side-only logging.
 */

export type AudioProbeErrorCode =
  | "audio_artifact_unavailable"
  | "missing_ffprobe"
  | "ffprobe_timeout"
  | "ffprobe_process_failed"
  | "malformed_ffprobe_output"
  | "invalid_audio_duration"
  | "cancelled";

export class AudioProbeError extends Error {
  readonly code: AudioProbeErrorCode;
  readonly diagnostics?: string;

  constructor(code: AudioProbeErrorCode, message: string, options?: { diagnostics?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AudioProbeError";
    this.code = code;
    this.diagnostics = options?.diagnostics;
  }
}

export class AudioArtifactUnavailableError extends AudioProbeError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("audio_artifact_unavailable", "The lesson's narration audio file could not be read.", {
      diagnostics,
      cause,
    });
    this.name = "AudioArtifactUnavailableError";
  }
}

export class MissingFfprobeError extends AudioProbeError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("missing_ffprobe", "ffprobe is not available to measure the narration audio's duration.", {
      diagnostics,
      cause,
    });
    this.name = "MissingFfprobeError";
  }
}

export class FfprobeTimeoutError extends AudioProbeError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("ffprobe_timeout", "Measuring the narration audio's duration took too long and was stopped.", {
      diagnostics,
      cause,
    });
    this.name = "FfprobeTimeoutError";
  }
}

export class FfprobeProcessFailedError extends AudioProbeError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("ffprobe_process_failed", "Failed to analyze the narration audio file - it may be invalid or corrupt.", {
      diagnostics,
      cause,
    });
    this.name = "FfprobeProcessFailedError";
  }
}

export class MalformedFfprobeOutputError extends AudioProbeError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("malformed_ffprobe_output", "The audio analysis tool returned output that could not be understood.", {
      diagnostics,
      cause,
    });
    this.name = "MalformedFfprobeOutputError";
  }
}

export class InvalidAudioDurationError extends AudioProbeError {
  constructor(diagnostics?: string) {
    super("invalid_audio_duration", "The narration audio's measured duration is missing or not a valid positive number.", {
      diagnostics,
    });
    this.name = "InvalidAudioDurationError";
  }
}

export class AudioProbeCancelledError extends AudioProbeError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("cancelled", "Measuring the narration audio's duration was cancelled.", { diagnostics, cause });
    this.name = "AudioProbeCancelledError";
  }
}
