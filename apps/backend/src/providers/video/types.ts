/**
 * TASK 15A (Video Generation Foundation). Provider-independence boundary
 * for turning an already-approved SlideDeckVersion + AudioVersion into a
 * rendered lesson video, mirroring providers/presentation/types.ts's role
 * for slide rendering and providers/ai/types.ts's role for AI generation:
 * domain/service code (video.service.ts) depends only on this interface,
 * never on a specific rendering technology. Task 15A's only implementation
 * is MockVideoRenderer (see mockVideoRenderer.ts) - Task 15B can plug a
 * real FFmpeg/slide-rasterization-backed renderer in later without
 * touching video.service.ts or its API contract, exactly how
 * PresentationProvider was designed to let a future Gamma-backed renderer
 * replace PptxGenJS without touching slides.service.ts.
 *
 * Deliberately NOT modeled as an AiProvider (providers/ai/types.ts):
 * video rendering is not a text-completion/structured-output problem the
 * way brief/research/strategy/outline/script/slides-content-generation
 * are, and forcing it through that interface would mean inventing a fake
 * "prompt" for a deterministic assembly step that has none - see this
 * task's own explicit instruction, "do not pretend FFmpeg is an AI
 * provider."
 */
export interface VideoRenderer {
  readonly name: string;
  render(input: RenderVideoInput): Promise<RenderedVideo>;
}

/**
 * Deliberately narrow and already-resolved - mirrors
 * RenderPresentationInput's own convention (lessonTitle/courseTitle/
 * slides, never raw Prisma rows or bare ids the renderer would have to
 * look up itself). video.service.ts resolves/validates the pinned
 * SlideDeckVersion/AudioVersion rows and passes down only what a renderer
 * actually needs to produce output and metadata - never the raw rows,
 * never a database handle.
 */
export interface RenderVideoInput {
  lessonId: string;
  /** How many slides the pinned SlideDeckVersion has - Task 15A has no
   * real rasterization/timing to do with this yet; carried through purely
   * so MockVideoRenderer's output is deterministic and derived from real
   * input shape rather than a hardcoded constant unrelated to the lesson. */
  slideCount: number;
  /** The pinned AudioVersion's own measured duration, if known. Task 15A's
   * mock output duration is derived from this (the lesson's real
   * narration length) rather than invented - see RenderedVideo.durationSeconds
   * and MockVideoRenderer's own doc comment for why. */
  audioDurationSeconds: number | null;
  /**
   * Opaque passthrough of VideoVersion.settingsJson (Task 15A adds no
   * concrete settings yet - no resolution/transitions/watermark - so this
   * is always undefined today; present only so a future settings field
   * doesn't require changing this interface's shape).
   */
  settings?: Record<string, unknown> | null;
}

export interface RenderedVideo {
  /** Raw video file bytes. */
  buffer: Buffer;
  mimeType: string;
  /**
   * Task 15A: for MockVideoRenderer, a deterministic value derived from
   * the input (never a real encoded duration - see that file's own doc
   * comment). Task 15B's real renderer will measure this from the actual
   * rendered file, the same way voice.service.ts's
   * measureMp3DurationSeconds measures AudioVersion.durationSeconds from
   * real returned bytes - never an AI-authoritative guess.
   */
  durationSeconds: number;
}

/**
 * Thrown for a rendering failure that is the renderer's own problem -
 * mirrors providers/presentation/types.ts's PresentationRenderError in
 * spirit (and providers/ai/types.ts's GenerationValidationError, one
 * layer over). Mapped to an HttpError by the caller (video.service.ts)
 * rather than leaking the underlying renderer's error/stack trace through
 * the API.
 */
export class VideoRenderError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VideoRenderError";
  }
}
