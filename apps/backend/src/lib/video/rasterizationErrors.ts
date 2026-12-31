/**
 * TASK 15B.2 (Real PPTX Slide Rasterization). Structured error types for
 * the PPTX -> PDF -> PNG rasterization pipeline (rasterizePptx.ts),
 * mirroring the existing module-scoped-error-class convention already
 * used in this codebase (providers/presentation/types.ts's
 * PresentationRenderError, lib/process/processRunner.ts's
 * ProcessSpawnError/ProcessTimeoutError/ProcessAbortedError).
 *
 * Every error carries a short, caller-safe `message` with no raw
 * filesystem paths or raw subprocess output (per this task's explicit
 * "do not leak raw paths or process output" requirement) plus an
 * optional `diagnostics` string intended for server-side logging only -
 * callers decide whether/where to log `diagnostics`, but it is never
 * part of `message` and must never be forwarded to an HTTP response
 * body as-is.
 *
 * Deliberately a flat set of ~14 named subclasses of one
 * `RasterizationError` base (not a deeper hierarchy) - enough to let a
 * caller `switch` on `error.code` for user-facing messaging/retry
 * decisions, without the ceremony of a multi-level exception tree this
 * module's actual failure modes don't need.
 */

export type RasterizationErrorCode =
  | "missing_libreoffice"
  | "missing_poppler"
  | "pptx_input_missing"
  | "pptx_input_invalid"
  | "libreoffice_timeout"
  | "libreoffice_conversion_failed"
  | "pdf_missing"
  | "pdf_invalid"
  | "poppler_timeout"
  | "poppler_conversion_failed"
  | "png_missing"
  | "slide_count_mismatch"
  | "invalid_image_dimensions"
  | "cancelled";

export class RasterizationError extends Error {
  readonly code: RasterizationErrorCode;
  /** Server-side-only diagnostic detail (may reference real paths /
   * subprocess stderr tails) - never include this in a response sent to
   * an end user. */
  readonly diagnostics?: string;

  constructor(code: RasterizationErrorCode, message: string, options?: { diagnostics?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RasterizationError";
    this.code = code;
    this.diagnostics = options?.diagnostics;
  }
}

export class MissingLibreOfficeError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("missing_libreoffice", "LibreOffice (soffice) is not available to rasterize this presentation.", {
      diagnostics,
      cause,
    });
    this.name = "MissingLibreOfficeError";
  }
}

export class MissingPopplerError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("missing_poppler", "Poppler (pdftoppm) is not available to rasterize this presentation.", {
      diagnostics,
      cause,
    });
    this.name = "MissingPopplerError";
  }
}

export class PptxInputMissingError extends RasterizationError {
  constructor(diagnostics?: string) {
    super("pptx_input_missing", "The presentation file to rasterize could not be found.", { diagnostics });
    this.name = "PptxInputMissingError";
  }
}

export class PptxInputInvalidError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("pptx_input_invalid", "The presentation file is empty or not a valid .pptx package.", {
      diagnostics,
      cause,
    });
    this.name = "PptxInputInvalidError";
  }
}

export class LibreOfficeTimeoutError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("libreoffice_timeout", "Converting the presentation to PDF took too long and was stopped.", {
      diagnostics,
      cause,
    });
    this.name = "LibreOfficeTimeoutError";
  }
}

export class LibreOfficeConversionFailedError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("libreoffice_conversion_failed", "LibreOffice failed to convert the presentation to PDF.", {
      diagnostics,
      cause,
    });
    this.name = "LibreOfficeConversionFailedError";
  }
}

export class PdfMissingError extends RasterizationError {
  constructor(diagnostics?: string) {
    super("pdf_missing", "LibreOffice did not produce a PDF file for this presentation.", { diagnostics });
    this.name = "PdfMissingError";
  }
}

export class PdfInvalidError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("pdf_invalid", "The intermediate PDF produced from this presentation is empty or invalid.", {
      diagnostics,
      cause,
    });
    this.name = "PdfInvalidError";
  }
}

export class PopplerTimeoutError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("poppler_timeout", "Converting the presentation's pages to images took too long and was stopped.", {
      diagnostics,
      cause,
    });
    this.name = "PopplerTimeoutError";
  }
}

export class PopplerConversionFailedError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("poppler_conversion_failed", "Failed to convert the presentation's pages to images.", {
      diagnostics,
      cause,
    });
    this.name = "PopplerConversionFailedError";
  }
}

export class PngMissingError extends RasterizationError {
  constructor(diagnostics?: string) {
    super("png_missing", "One or more expected slide images were not produced.", { diagnostics });
    this.name = "PngMissingError";
  }
}

export class SlideCountMismatchError extends RasterizationError {
  constructor(diagnostics?: string) {
    super("slide_count_mismatch", "The number of rasterized slide images did not match the presentation.", {
      diagnostics,
    });
    this.name = "SlideCountMismatchError";
  }
}

export class InvalidImageDimensionsError extends RasterizationError {
  constructor(diagnostics?: string) {
    super("invalid_image_dimensions", "One or more rasterized slide images had unexpected dimensions.", {
      diagnostics,
    });
    this.name = "InvalidImageDimensionsError";
  }
}

export class RasterizationCancelledError extends RasterizationError {
  constructor(diagnostics?: string, cause?: unknown) {
    super("cancelled", "Rasterizing this presentation was cancelled.", { diagnostics, cause });
    this.name = "RasterizationCancelledError";
  }
}
