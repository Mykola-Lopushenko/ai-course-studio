/**
 * TASK 15B.3 (Slide Timing & Audio Alignment). Structured error types for
 * the deterministic slide-timing-plan algorithm (slideTimingPlan.ts),
 * separate from `audioProbeErrors.ts` (a different failure domain: these
 * are all pure VALIDATION failures of the timing-plan inputs themselves,
 * never a subprocess/IO failure).
 */

export type SlideTimingErrorCode =
  | "empty_slide_deck"
  | "invalid_audio_duration"
  | "invalid_slide_index"
  | "duplicate_slide_index"
  | "script_provenance_mismatch";

export class SlideTimingError extends Error {
  readonly code: SlideTimingErrorCode;

  constructor(code: SlideTimingErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SlideTimingError";
    this.code = code;
  }
}

export class EmptySlideDeckError extends SlideTimingError {
  constructor() {
    super("empty_slide_deck", "Cannot compute a timing plan for a slide deck with no slides.");
    this.name = "EmptySlideDeckError";
  }
}

export class InvalidTimingAudioDurationError extends SlideTimingError {
  constructor(received: number) {
    super(
      "invalid_audio_duration",
      `The audio duration used for timing must be a finite, positive number of seconds (received ${received}).`,
    );
    this.name = "InvalidTimingAudioDurationError";
  }
}

export class InvalidSlideIndexError extends SlideTimingError {
  constructor(message: string) {
    super("invalid_slide_index", message);
    this.name = "InvalidSlideIndexError";
  }
}

export class DuplicateSlideIndexError extends SlideTimingError {
  constructor(slideIndex: number) {
    super("duplicate_slide_index", `Slide index ${slideIndex} appears more than once.`);
    this.name = "DuplicateSlideIndexError";
  }
}

/**
 * Thrown by `buildSlideTimingPlanForVideo` (video.service.ts) when the
 * pinned SlideDeckVersion and AudioVersion were generated from DIFFERENT
 * ScriptVersions (`scriptVersionId` mismatch) - the one provenance check
 * the existing data model actually supports (see this task's own
 * investigation notes in docs/video-generation.md). Never silently
 * computed against mismatched provenance.
 */
export class ScriptProvenanceMismatchError extends SlideTimingError {
  constructor(message: string) {
    super("script_provenance_mismatch", message);
    this.name = "ScriptProvenanceMismatchError";
  }
}
