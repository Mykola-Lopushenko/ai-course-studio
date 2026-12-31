/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Structured error types for the
 * slide+audio -> MP4 assembly pipeline (assembleMp4.ts, ffmpegConcat.ts)
 * and its independent output validation (probeVideoOutput.ts), mirroring
 * the existing module-scoped-error-class convention already used in
 * lib/video/rasterizationErrors.ts, audioProbeErrors.ts, and
 * slideTimingErrors.ts: a flat set of named subclasses of one base, each
 * with a short, caller-safe `message` (no raw filesystem paths or raw
 * subprocess output) plus an optional `diagnostics` string for
 * server-side-only logging.
 */

export type VideoAssemblyErrorCode =
  // Input validation (assembleMp4's own pre-flight checks).
  | "empty_slide_list"
  | "duplicate_slide_index"
  | "missing_slide_image"
  | "slide_image_unreadable"
  | "invalid_slide_image_dimensions"
  | "timing_plan_slide_mismatch"
  | "timing_plan_invariant_violation"
  | "impossible_frame_allocation"
  | "audio_source_unavailable"
  | "audio_duration_mismatch"
  // FFmpeg invocation.
  | "missing_ffmpeg"
  | "ffmpeg_timeout"
  | "ffmpeg_process_failed"
  | "cancelled"
  // Output probing (probeVideoOutput.ts).
  | "output_missing"
  | "output_empty"
  | "missing_ffprobe_for_output_check"
  | "malformed_probe_output"
  | "missing_video_stream"
  | "missing_audio_stream"
  | "unexpected_video_codec"
  | "unexpected_audio_codec"
  | "unexpected_resolution"
  | "unexpected_pixel_format"
  | "unexpected_frame_rate"
  | "invalid_output_duration"
  | "duration_divergence_too_large";

export class VideoAssemblyError extends Error {
  readonly code: VideoAssemblyErrorCode;
  /** Server-side-only diagnostic detail (may reference real paths /
   * subprocess stderr tails) - never include this in a response sent to
   * an end user. */
  readonly diagnostics?: string;

  constructor(code: VideoAssemblyErrorCode, message: string, options?: { diagnostics?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "VideoAssemblyError";
    this.code = code;
    this.diagnostics = options?.diagnostics;
  }
}

export class EmptySlideListError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("empty_slide_list", "At least one slide image is required to assemble a video.", { diagnostics });
    this.name = "EmptySlideListError";
  }
}

export class DuplicateSlideIndexError extends VideoAssemblyError {
  constructor(slideIndex: number) {
    super("duplicate_slide_index", `Slide index ${slideIndex} appears more than once in the slide image list.`);
    this.name = "DuplicateSlideIndexError";
  }
}

export class MissingSlideImageError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("missing_slide_image", "One or more rasterized slide images could not be found on disk.", { diagnostics });
    this.name = "MissingSlideImageError";
  }
}

export class SlideImageUnreadableError extends VideoAssemblyError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("slide_image_unreadable", "One or more rasterized slide images could not be read.", { diagnostics, cause });
    this.name = "SlideImageUnreadableError";
  }
}

export class InvalidSlideImageDimensionsError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super(
      "invalid_slide_image_dimensions",
      "One or more rasterized slide images do not have the expected 1920x1080 dimensions.",
      { diagnostics },
    );
    this.name = "InvalidSlideImageDimensionsError";
  }
}

export class TimingPlanSlideMismatchError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super(
      "timing_plan_slide_mismatch",
      "The slide timing plan's slide indices do not exactly match the provided slide images.",
      { diagnostics },
    );
    this.name = "TimingPlanSlideMismatchError";
  }
}

export class TimingPlanInvariantViolationError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super(
      "timing_plan_invariant_violation",
      "The slide timing plan does not satisfy the required ordering/continuity invariants.",
      { diagnostics },
    );
    this.name = "TimingPlanInvariantViolationError";
  }
}

export class ImpossibleFrameAllocationError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super(
      "impossible_frame_allocation",
      "This timing plan cannot give every slide at least one video frame at the target frame rate.",
      { diagnostics },
    );
    this.name = "ImpossibleFrameAllocationError";
  }
}

export class AudioSourceUnavailableError extends VideoAssemblyError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("audio_source_unavailable", "The lesson's narration audio could not be read.", { diagnostics, cause });
    this.name = "AudioSourceUnavailableError";
  }
}

export class AudioDurationMismatchError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super(
      "audio_duration_mismatch",
      "The narration audio's real, measured duration does not match the duration the timing plan was computed against.",
      { diagnostics },
    );
    this.name = "AudioDurationMismatchError";
  }
}

export class MissingFfmpegError extends VideoAssemblyError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("missing_ffmpeg", "ffmpeg is not available to assemble this video.", { diagnostics, cause });
    this.name = "MissingFfmpegError";
  }
}

export class FfmpegTimeoutError extends VideoAssemblyError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("ffmpeg_timeout", "Assembling the video took too long and was stopped.", { diagnostics, cause });
    this.name = "FfmpegTimeoutError";
  }
}

export class FfmpegProcessFailedError extends VideoAssemblyError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("ffmpeg_process_failed", "ffmpeg failed to assemble the video.", { diagnostics, cause });
    this.name = "FfmpegProcessFailedError";
  }
}

export class VideoAssemblyCancelledError extends VideoAssemblyError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("cancelled", "Assembling this video was cancelled.", { diagnostics, cause });
    this.name = "VideoAssemblyCancelledError";
  }
}

export class OutputMissingError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("output_missing", "ffmpeg did not produce an output video file.", { diagnostics });
    this.name = "OutputMissingError";
  }
}

export class OutputEmptyError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("output_empty", "The assembled video file is empty.", { diagnostics });
    this.name = "OutputEmptyError";
  }
}

export class MissingFfprobeForOutputCheckError extends VideoAssemblyError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("missing_ffprobe_for_output_check", "ffprobe is not available to validate the assembled video.", {
      diagnostics,
      cause,
    });
    this.name = "MissingFfprobeForOutputCheckError";
  }
}

export class MalformedProbeOutputError extends VideoAssemblyError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("malformed_probe_output", "The video analysis tool returned output that could not be understood.", {
      diagnostics,
      cause,
    });
    this.name = "MalformedProbeOutputError";
  }
}

export class MissingVideoStreamError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("missing_video_stream", "The assembled file does not contain a video stream.", { diagnostics });
    this.name = "MissingVideoStreamError";
  }
}

export class MissingAudioStreamError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("missing_audio_stream", "The assembled file does not contain an audio stream.", { diagnostics });
    this.name = "MissingAudioStreamError";
  }
}

export class UnexpectedVideoCodecError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("unexpected_video_codec", "The assembled video is not encoded as H.264.", { diagnostics });
    this.name = "UnexpectedVideoCodecError";
  }
}

export class UnexpectedAudioCodecError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("unexpected_audio_codec", "The assembled video's audio is not encoded as AAC.", { diagnostics });
    this.name = "UnexpectedAudioCodecError";
  }
}

export class UnexpectedResolutionError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("unexpected_resolution", "The assembled video is not 1920x1080.", { diagnostics });
    this.name = "UnexpectedResolutionError";
  }
}

export class UnexpectedPixelFormatError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("unexpected_pixel_format", "The assembled video's pixel format is not yuv420p.", { diagnostics });
    this.name = "UnexpectedPixelFormatError";
  }
}

export class UnexpectedFrameRateError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("unexpected_frame_rate", "The assembled video is not a constant 30 FPS.", { diagnostics });
    this.name = "UnexpectedFrameRateError";
  }
}

export class InvalidOutputDurationError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super("invalid_output_duration", "The assembled video's measured duration is missing or implausible.", {
      diagnostics,
    });
    this.name = "InvalidOutputDurationError";
  }
}

export class DurationDivergenceTooLargeError extends VideoAssemblyError {
  constructor(diagnostics?: string) {
    super(
      "duration_divergence_too_large",
      "The assembled video's audio and video stream durations diverge by more than is acceptable.",
      { diagnostics },
    );
    this.name = "DurationDivergenceTooLargeError";
  }
}
