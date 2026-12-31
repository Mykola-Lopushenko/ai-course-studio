import type { Slide } from "@ai-course-builder/shared";

/**
 * Task 7. Provider-independence boundary for turning a structured slide
 * deck into a real presentation file, mirroring providers/ai/types.ts's
 * role for AI generation and lib/storage/StorageAdapter.ts's role for file
 * storage: domain/service code (slides.service.ts) depends only on this
 * interface, never on a specific rendering library's API. Swapping the
 * initial PptxGenJS-backed implementation for a different one later (or
 * adding a second provider, e.g. a Gamma-backed renderer per the project's
 * specification) should not require touching slides.service.ts or its API contract.
 */
export interface PresentationProvider {
  readonly name: string;
  renderPresentation(input: RenderPresentationInput): Promise<RenderedPresentation>;
}

/**
 * Deliberately narrow: only what a renderer actually needs to draw slides
 * (lesson/course title for the title slide and footer, plus the validated
 * slide array). Never the raw ScriptVersion, generation job, or any
 * Prisma row - resolving those is slides.service.ts's job, not the
 * renderer's.
 */
export interface RenderPresentationInput {
  lessonTitle: string;
  courseTitle: string;
  slides: Slide[];
}

export interface RenderedPresentation {
  /** Raw .pptx file bytes - a real, valid Office Open XML package. */
  buffer: Buffer;
  mimeType: string;
}

/**
 * Thrown for a rendering failure that is the renderer's own problem (a
 * malformed input it can't lay out, or the underlying library throwing) -
 * mirrors providers/ai/types.ts's GenerationValidationError in spirit, but
 * named distinctly since this is not about AI output validation. Mapped to
 * an HttpError by the caller (slides.service.ts) rather than leaking the
 * underlying library's error/stack trace through the API.
 */
export class PresentationRenderError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PresentationRenderError";
  }
}
