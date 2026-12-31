import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import type { VideoWorkspace } from "./tempWorkspace";
import { convertPptxToPdf } from "./libreOfficeConvert";
import { convertPdfToPngs, TARGET_SLIDE_WIDTH_PX, TARGET_SLIDE_HEIGHT_PX } from "./pdfToPngConvert";
import { PptxInputMissingError, PptxInputInvalidError, SlideCountMismatchError } from "./rasterizationErrors";

/**
 * TASK 15B.2 (Real PPTX Slide Rasterization). Top-level orchestration for
 * turning one real .pptx file into an ordered set of PNG slide images:
 *
 *   real .pptx (already rendered by the existing pptxgenjs provider -
 *               see providers/presentation/pptxgenjsProvider.ts)
 *     -> PDF, via headless LibreOffice      (libreOfficeConvert.ts)
 *     -> one PNG per page, via pdftoppm     (pdfToPngConvert.ts)
 *
 * This module never draws, lays out, or otherwise generates slide
 * content itself - it only shells out to real LibreOffice/Poppler
 * binaries through the Task 15B.1 process runner and validates their
 * real output. The existing pptxgenjs PresentationProvider remains the
 * only thing that decides what a slide actually looks like; this module
 * answers "what does LibreOffice draw when it opens that exact file",
 * which is the closest this codebase can get to the real PowerPoint
 * rendering without PowerPoint itself (see this module's own
 * "Known limitations" note below).
 *
 * Known limitations (do not conceal - this task's own explicit
 * instruction): LibreOffice Impress's rendering of a given .pptx is NOT
 * pixel-identical to Microsoft PowerPoint's. Font substitution, minor
 * spacing differences, and rare advanced-feature gaps between the two
 * renderers are expected and are a property of using a real, open-source
 * office suite rather than PowerPoint itself - not a bug in this module.
 * The validation this module performs (slide count, ordering, image
 * dimensions, non-corrupt files, and - in this task's own integration
 * tests only - a crude non-blank check) establishes that rasterization
 * ran correctly and produced real content, not that the result is
 * pixel-identical to what PowerPoint itself would have drawn.
 *
 * The caller owns the `VideoWorkspace` this function writes PDF/PNG
 * intermediates into (see lib/video/tempWorkspace.ts) and MUST consume
 * the returned PNG paths before that workspace is cleaned up - this
 * function never copies them anywhere more durable, and explicitly does
 * NOT persist them as permanent Artifacts (per this task's own scope
 * restriction).
 */

export interface RasterizedSlide {
  /** 1-based slide position, matching the source PPTX's own slide
   * order - never pdftoppm's raw filename order. */
  slideIndex: number;
  /** Absolute path to this slide's PNG, inside the caller's workspace.
   * Only valid until the workspace is cleaned up. */
  imagePath: string;
  width: number;
  height: number;
}

export interface RasterizationResult {
  slides: RasterizedSlide[];
  slideCount: number;
}

export interface RasterizationOptions {
  /**
   * The authoritative number of slides this presentation is expected to
   * contain (per this task's "prefer deriving the expected slide count
   * from the authoritative SlideDeckVersion" requirement). When
   * provided, a resulting PDF with more or fewer pages - or any missing
   * page number in the 1..expectedSlideCount range - throws
   * `SlideCountMismatchError` instead of silently returning a truncated
   * or padded result. When omitted, this function trusts whatever page
   * count LibreOffice's own PDF actually contains (every page is still
   * individually validated) - acceptable only for a low-level caller
   * that genuinely has no authoritative count of its own; the
   * integration boundary that DOES know the count (see
   * slides.service.ts's `getSlideDeckPptxForRasterization`) must pass
   * it.
   */
  expectedSlideCount?: number;
  libreOfficeTimeoutMs?: number;
  popplerTimeoutMs?: number;
  signal?: AbortSignal;
  targetWidthPx?: number;
  targetHeightPx?: number;
}

/** Cheap, dependency-free sanity check that `pptxPath` is at least a
 * non-empty ZIP container (every OOXML file, including .pptx, is a ZIP
 * archive signed with the bytes "PK\x03\x04") before ever invoking
 * LibreOffice. This exists because LibreOffice's own exit code is NOT a
 * reliable "this wasn't a real presentation" signal - it has been
 * observed to exit 0 and silently convert a plain text file into a
 * one-page Writer-document PDF rather than failing (see
 * libreOfficeConvert.ts's own doc comment on `looksLikeNonEmptyPdf`).
 * This check catches the common "empty file" / "not a zip at all" cases
 * early, with a clear diagnostic, rather than relying solely on the
 * downstream slide-count mismatch to surface the problem. */
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

async function assertValidPptxInput(pptxPath: string): Promise<void> {
  let size: number;
  try {
    size = (await stat(pptxPath)).size;
  } catch (err) {
    throw new PptxInputMissingError(`No file at ${pptxPath}: ${(err as Error).message}`);
  }
  if (size === 0) {
    throw new PptxInputInvalidError(`File at ${pptxPath} is empty.`);
  }
  const { open } = await import("node:fs/promises");
  const handle = await open(pptxPath, "r");
  try {
    const header = Buffer.alloc(4);
    await handle.read(header, 0, 4, 0);
    if (!header.equals(ZIP_SIGNATURE)) {
      throw new PptxInputInvalidError(`File at ${pptxPath} is not a valid .pptx (ZIP) package.`);
    }
  } finally {
    await handle.close();
  }
}

function assertNoGapsAndMatchesExpectedCount(pageNumbers: number[], expectedSlideCount: number | undefined): void {
  const actual = pageNumbers.length;
  if (expectedSlideCount !== undefined && actual !== expectedSlideCount) {
    throw new SlideCountMismatchError(
      `Rasterized ${actual} slide image(s) but expected ${expectedSlideCount}.`,
    );
  }
  const sorted = [...pageNumbers].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    const expectedPageNumber = i + 1;
    if (sorted[i] !== expectedPageNumber) {
      throw new SlideCountMismatchError(
        `Slide images are not a contiguous 1..N sequence (expected slide ${expectedPageNumber}, found ${sorted[i]}).`,
      );
    }
  }
}

/**
 * Rasterizes `pptxPath` into one PNG per slide, writing all intermediate
 * files (the converted PDF and the PNGs themselves) inside `workspace`
 * (see lib/video/tempWorkspace.ts). Every
 * call uses a freshly-generated subdirectory name (never a name derived
 * from caller-supplied content) for its own pdf/png subdirectories, so
 * two concurrent `rasterizePptx` calls - even against two DIFFERENT
 * `VideoWorkspace`s - can never collide on a filename, per this task's
 * own concurrency-safety requirement. (The LibreOffice profile is NOT in
 * the workspace - see the comment at the `convertPptxToPdf` call below.)
 */
export async function rasterizePptx(
  pptxPath: string,
  workspace: VideoWorkspace,
  options: RasterizationOptions = {},
): Promise<RasterizationResult> {
  await assertValidPptxInput(pptxPath);

  const callId = randomUUID();
  const pdfDir = workspace.resolve(path.join("pdf", callId));
  const pngDir = workspace.resolve(path.join("png", callId));
  await mkdir(pdfDir, { recursive: true });
  await mkdir(pngDir, { recursive: true });

  // TASK 15B.5B (Windows LibreOffice crash): no `profileDir` is passed on
  // purpose. The LibreOffice profile used to live inside this workspace
  // (`.../ai-course-builder-video-<uuid>-xxxxxx/lo-profiles/<uuid>`, ~150
  // chars on a typical Windows temp dir), and real-Windows diagnostics
  // showed soffice crashing (0xC0000409) on profile paths that long.
  // `convertPptxToPdf` now creates, and always removes, its own SHORT,
  // unique profile outside the workspace - see
  // libreOfficeConvert.ts's `createShortLibreOfficeProfile`. The PDF and
  // PNG locations below are unchanged.
  const { pdfPath } = await convertPptxToPdf(pptxPath, {
    outputDir: pdfDir,
    timeoutMs: options.libreOfficeTimeoutMs,
    signal: options.signal,
  });

  const pages = await convertPdfToPngs(pdfPath, {
    outputDir: pngDir,
    outputPrefix: "slide",
    timeoutMs: options.popplerTimeoutMs,
    signal: options.signal,
    targetWidthPx: options.targetWidthPx ?? TARGET_SLIDE_WIDTH_PX,
    targetHeightPx: options.targetHeightPx ?? TARGET_SLIDE_HEIGHT_PX,
  });

  assertNoGapsAndMatchesExpectedCount(pages.map((p) => p.pageNumber), options.expectedSlideCount);

  // Orchestration-level ordering GUARANTEE, independent of whatever order
  // `convertPdfToPngs` happened to return its array in. The real
  // `convertPdfToPngs` already sorts by parsed page number itself (see
  // its own doc comment), but this function must not simply trust that -
  // `pages` is a value this function only CONSUMES, and a defense-in-
  // depth sort here is what actually makes "RasterizationResult.slides
  // is always in ascending slideIndex order" a property of this
  // function's own contract rather than an accident of whichever
  // lower-level implementation happens to be wired in underneath it.
  const orderedPages = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);

  const slides: RasterizedSlide[] = orderedPages.map((page) => ({
    slideIndex: page.pageNumber,
    imagePath: page.pngPath,
    width: page.width,
    height: page.height,
  }));

  return { slides, slideCount: slides.length };
}

export * from "./rasterizationErrors";
