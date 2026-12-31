import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { FrameAllocationPlan } from "./frameAllocation";

/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Builds the FFmpeg `concat`
 * demuxer's own input list file (`-f concat -i <this file>`) that
 * presents each ordered rasterized slide PNG for exactly the number of
 * frames `frameAllocation.ts` computed for it.
 *
 * WHY THE CONCAT DEMUXER (chosen over an image-input-loop + filter-graph
 * approach): the concat demuxer's `file`/`duration` directive pair is
 * the simplest, most directly auditable way to express "N explicit,
 * independently-durationed still images in sequence" - each slide's
 * intended screen time is a single, readable line in a plain text file,
 * with no filter-graph expression language to get subtly wrong. The
 * documented tradeoff (and the reason a raw `duration` directive is NOT
 * trusted to produce exact output on its own - see `buildConcatFile`'s
 * own doc comment) is that the concat demuxer's `duration` values are
 * only an INPUT hint to FFmpeg's own variable-frame-rate timestamp
 * generation; `assembleMp4.ts` resolves this by forcing `-r 30 -vsync
 * cfr` on the OUTPUT side, which resamples whatever timestamps the
 * concat demuxer produces onto an exact, real 30 FPS constant-frame-rate
 * grid - the actual frame-accurate guarantee comes from that output-side
 * resampling, not from the concat file's own float-second directives
 * (which only need to be close enough that resampling doesn't skip or
 * duplicate an entire slide, not frame-exact themselves).
 *
 * PATH SAFETY: every path is wrapped in single quotes, with embedded
 * single quotes escaped as `'\''` (close-quote, escaped-literal-quote,
 * reopen-quote) - the FFmpeg concat demuxer's own documented escaping
 * convention (https://ffmpeg.org/ffmpeg-formats.html#concat, "the format
 * of the file"). This is NOT a shell - these lines are read directly by
 * FFmpeg's own concat-demuxer parser, so there is no shell-injection
 * concern here the way there would be for a constructed shell command
 * line (and this module never builds one - see processRunner.ts's own
 * "never a shell string" convention, which `assembleMp4.ts` follows when
 * it actually invokes `ffmpeg`). Escaping is still required and tested
 * here because an UNESCAPED single quote or an UNQUOTED path containing
 * a space would otherwise corrupt the concat demuxer's own line parsing
 * (e.g. truncating a path at the first space), which is a real, separate
 * correctness hazard from shell injection.
 *
 * WINDOWS DRIVE-LETTER FIX (found via Task 15B.4's own Windows
 * integration-test failure, root-caused by direct, reproduced evidence -
 * not assumed): FFmpeg's generic URL-opening logic (ffurl_alloc /
 * url_find_protocol) treats a leading "<letter>:" as a PROTOCOL SCHEME
 * prefix unless something tells it otherwise. Reproduced directly
 * against a real ffmpeg binary here with a Windows-style path, which
 * failed with "Protocol not found / Did you mean file:<path>?" - an
 * absolute Windows path like C:\Users\...\slide.png is misread as a
 * request to open protocol "C" with the remainder as its argument,
 * which fails outright. FFmpeg's own suggested remedy ("Did you mean
 * file:...?") is the fix applied here: every path written into the
 * concat list is explicitly prefixed with the file: protocol scheme via
 * toFfmpegFileUrl below, which removes the ambiguity entirely regardless
 * of which ffmpeg build, version, or platform-specific drive-letter
 * heuristic is in play - verified end-to-end (real concat demuxer run,
 * real decoded frames) against a real local file on this sandbox's
 * Linux ffmpeg after applying the fix. The exact same ambiguity and fix
 * apply to the concat LIST file's own path and the audio/output paths
 * on the ffmpeg command line - see assembleMp4.ts's buildFfmpegArgs.
 */

/**
 * Prefixes `filePath` with the ffmpeg `file:` protocol scheme after
 * resolving it to an absolute path, so ffmpeg's own URL-opening logic
 * can never mistake a drive-letter colon (C:\...) - or, in principle,
 * any other colon-containing path - for a protocol scheme. Safe and
 * correct on every platform: the file protocol's handler simply opens
 * whatever raw, OS-native path follows the prefix (backslash separators
 * included on Windows), with no URI percent-decoding or /-translation
 * applied - confirmed empirically against a real local ffmpeg binary
 * (see this module's own doc comment above).
 */
export function toFfmpegFileUrl(filePath: string): string {
  return `file:${path.resolve(filePath)}`;
}

export interface SlideImageInput {
  slideIndex: number;
  imagePath: string;
}

/** Escapes `value` for use inside a concat-demuxer single-quoted field,
 * per FFmpeg's own documented convention. */
export function escapeConcatPath(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds the concat demuxer's input-list text for `slides` (already in
 * final playback order) using the per-slide frame counts from
 * `frameAllocation`, converting each slide's frame count back to a
 * seconds-denominated `duration` directive (`frameCount / fps`) - so the
 * concat file's own numbers are DERIVED from, and therefore consistent
 * with, the exact frame grid the output will actually be resampled onto
 * (never a second, independently-rounded seconds value that could
 * disagree with the frame count).
 *
 * KNOWN CONCAT-DEMUXER QUIRK (documented in FFmpeg's own wiki/mailing
 * list history, and the reason for this function's final two lines):
 * the demuxer does not apply a `duration` directive to the FINAL listed
 * file - only to a file immediately followed by ANOTHER `file`
 * directive. A concat list ending `file 'last.png'\nduration 2.0\n`
 * would silently play `last.png` for a demuxer-chosen default instead of
 * the requested 2 seconds. The standard, documented workaround - used
 * here - is to repeat the LAST file's path one more time after its own
 * `duration` line, with no `duration` directive on that final repeated
 * line; FFmpeg then honors the preceding `duration` value for the
 * segment up to that repeated entry, and the repeated entry itself
 * contributes no additional (and therefore no incorrect) extra time.
 */
export function buildConcatFileContent(slides: SlideImageInput[], frameAllocation: FrameAllocationPlan): string {
  if (slides.length !== frameAllocation.slides.length) {
    throw new Error(
      `buildConcatFileContent: slides.length (${slides.length}) must match frameAllocation.slides.length (${frameAllocation.slides.length}).`,
    );
  }
  const lines: string[] = [];
  let lastImagePath = "";
  for (let i = 0; i < slides.length; i++) {
    const slide = slides[i];
    const allocation = frameAllocation.slides[i];
    if (slide.slideIndex !== allocation.slideIndex) {
      throw new Error(
        `buildConcatFileContent: slide order mismatch at position ${i} (image slideIndex ${slide.slideIndex}, frame allocation slideIndex ${allocation.slideIndex}).`,
      );
    }
    const durationSeconds = allocation.frameCount / frameAllocation.fps;
    lines.push(`file ${escapeConcatPath(toFfmpegFileUrl(slide.imagePath))}`);
    lines.push(`duration ${durationSeconds.toFixed(6)}`);
    lastImagePath = slide.imagePath;
  }
  // The documented final-duration workaround - see this function's own
  // doc comment.
  lines.push(`file ${escapeConcatPath(toFfmpegFileUrl(lastImagePath))}`);
  return lines.join("\n") + "\n";
}

/**
 * Writes the concat list to `destinationPath` (inside the caller's
 * `VideoWorkspace` - see tempWorkspace.ts), overwriting any existing
 * content at that path. Separated from `buildConcatFileContent` purely
 * so the string-construction logic (the part worth its own focused unit
 * tests - escaping, ordering, the final-duration workaround) is
 * independently testable without real file I/O.
 */
export async function writeConcatFile(
  slides: SlideImageInput[],
  frameAllocation: FrameAllocationPlan,
  destinationPath: string,
): Promise<void> {
  const content = buildConcatFileContent(slides, frameAllocation);
  await writeFile(destinationPath, content, "utf-8");
}
