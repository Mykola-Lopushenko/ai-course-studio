import path from "node:path";
import { readdir, stat } from "node:fs/promises";
import { runProcess, ProcessSpawnError, ProcessTimeoutError, ProcessAbortedError } from "../process/processRunner";
import { readPngDimensions } from "./pngDimensions";
import {
  MissingPopplerError,
  PopplerTimeoutError,
  PopplerConversionFailedError,
  PngMissingError,
  InvalidImageDimensionsError,
  RasterizationCancelledError,
} from "./rasterizationErrors";

/**
 * TASK 15B.2 (Real PPTX Slide Rasterization). Converts one PDF (already
 * produced from a real .pptx by libreOfficeConvert.ts) into one ordered
 * PNG per page, using Poppler's `pdftoppm`.
 */

const DEFAULT_PDFTOPPM_TIMEOUT_MS = 60_000;
const PDFTOPPM_PATH_ENV_VAR = "PDFTOPPM_PATH";

/** Target resolution per this task's explicit "1920 x 1080 for 16:9
 * slides" requirement. Both dimensions are passed to `-scale-to-x`/
 * `-scale-to-y` together (never a single `-scale-to`), which makes
 * `pdftoppm` fit the page into exactly this pixel box without
 * distortion for a source page that is already 16:9. */
export const TARGET_SLIDE_WIDTH_PX = 1920;
export const TARGET_SLIDE_HEIGHT_PX = 1080;
/** How far a rasterized slide's measured dimensions may drift from the
 * target before this module treats it as a real aspect-ratio problem
 * rather than one-pixel rounding. */
const DIMENSION_TOLERANCE_PX = 2;

function resolvePdftoppmExecutable(): string {
  const override = process.env[PDFTOPPM_PATH_ENV_VAR];
  if (override && override.trim().length > 0) {
    return override;
  }
  return "pdftoppm";
}

export interface ConvertPdfToPngsOptions {
  /** Directory the PNGs are written into - MUST already exist. */
  outputDir: string;
  /** Filename prefix for pdftoppm's own `-<n>.png` suffix convention. */
  outputPrefix: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  targetWidthPx?: number;
  targetHeightPx?: number;
}

export interface RasterizedPngFile {
  /** 1-based page/slide number, parsed numerically from pdftoppm's own
   * output filename - never assumed from array/directory-listing order
   * (see `parsePageNumber` below for why). */
  pageNumber: number;
  /** Absolute path to this page's PNG file. */
  pngPath: string;
  width: number;
  height: number;
}

/**
 * Builds the `pdftoppm` argument array for one PDF -> PNG conversion.
 */
export function buildPdftoppmArgs(
  pdfPath: string,
  outputPrefix: string,
  targetWidthPx: number,
  targetHeightPx: number,
): string[] {
  return [
    "-png",
    "-scale-to-x",
    String(targetWidthPx),
    "-scale-to-y",
    String(targetHeightPx),
    path.resolve(pdfPath),
    outputPrefix,
  ];
}

/**
 * Parses the 1-based page number out of one of pdftoppm's own output
 * filenames (`<prefix>-<digits>.png`, zero-padded to the input PDF's own
 * page count - e.g. `slide-01.png` .. `slide-12.png`). Deliberately
 * parses the NUMBER rather than trusting that padded lexicographic order
 * happens to match numeric order: `pdftoppm`'s padding width is an
 * internal implementation detail (observed to depend on the PDF's own
 * total page count, not merely the files actually produced - e.g. a
 * single requested page out of a 12-page PDF is still named
 * `<prefix>-01.png`), so this is the only approach that is correct
 * regardless of padding - exactly this task's own explicit "avoid
 * reliance on lexicographic ordering such as slide 1, slide 10, slide
 * 2" requirement.
 */
export function parsePageNumber(fileName: string, outputPrefix: string): number | null {
  const escapedPrefix = outputPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = fileName.match(new RegExp(`^${escapedPrefix}-(\\d+)\\.png$`));
  if (!match) return null;
  return Number.parseInt(match[1], 10);
}

export async function convertPdfToPngs(
  pdfPath: string,
  options: ConvertPdfToPngsOptions,
): Promise<RasterizedPngFile[]> {
  const executable = resolvePdftoppmExecutable();
  const targetWidthPx = options.targetWidthPx ?? TARGET_SLIDE_WIDTH_PX;
  const targetHeightPx = options.targetHeightPx ?? TARGET_SLIDE_HEIGHT_PX;
  const args = buildPdftoppmArgs(pdfPath, options.outputPrefix, targetWidthPx, targetHeightPx);

  try {
    await runProcess({
      executable,
      args,
      cwd: options.outputDir,
      timeoutMs: options.timeoutMs ?? DEFAULT_PDFTOPPM_TIMEOUT_MS,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof ProcessSpawnError) {
      throw new MissingPopplerError(`pdftoppm could not be launched: ${err.message}`, err);
    }
    if (err instanceof ProcessTimeoutError) {
      throw new PopplerTimeoutError(`pdftoppm timed out: ${err.message}`, err);
    }
    if (err instanceof ProcessAbortedError) {
      throw new RasterizationCancelledError("pdftoppm conversion was cancelled.", err);
    }
    throw new PopplerConversionFailedError(`pdftoppm failed: ${(err as Error).message}`, err);
  }

  const entries = await readdir(options.outputDir);
  const pages: RasterizedPngFile[] = [];
  for (const entry of entries) {
    const pageNumber = parsePageNumber(entry, options.outputPrefix);
    if (pageNumber === null) continue;
    const pngPath = path.resolve(options.outputDir, entry);
    const info = await stat(pngPath);
    if (info.size === 0) {
      throw new PngMissingError(`A rasterized slide image was empty (page ${pageNumber}).`);
    }
    const { width, height } = await readPngDimensions(pngPath);
    if (
      Math.abs(width - targetWidthPx) > DIMENSION_TOLERANCE_PX ||
      Math.abs(height - targetHeightPx) > DIMENSION_TOLERANCE_PX
    ) {
      throw new InvalidImageDimensionsError(
        `Slide ${pageNumber} was rasterized at ${width}x${height}, expected ${targetWidthPx}x${targetHeightPx}.`,
      );
    }
    pages.push({ pageNumber, pngPath, width, height });
  }

  if (pages.length === 0) {
    throw new PngMissingError("pdftoppm did not produce any slide images.");
  }

  // Numeric sort by the PARSED page number, never by filename string -
  // see `parsePageNumber`'s own doc comment for why a string sort would
  // be wrong here.
  pages.sort((a, b) => a.pageNumber - b.pageNumber);
  return pages;
}
