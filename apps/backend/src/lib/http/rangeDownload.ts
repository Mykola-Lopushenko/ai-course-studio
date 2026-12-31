import type { Response } from "express";
import type { Readable } from "node:stream";

/**
 * TASK 15A (Video Generation Foundation), instruction 11: this module is
 * the extraction of Task 14G's byte-range parsing/response logic out of
 * voice.service.ts/voice.controller.ts, where it was first built (the
 * generated-audio seeking fix) - into a shared HTTP/storage helper once a
 * second consumer (generated-video download) needed the identical
 * behavior. Nothing about the logic itself changed in this extraction;
 * voice.service.ts/voice.controller.ts now import from here instead of
 * defining their own copies, so Task 14G's existing Range/seeking tests
 * continue to exercise the exact same code path, just relocated.
 *
 * Deliberately lives under lib/http rather than lib/storage: this is pure
 * HTTP semantics (RFC 7233 Range/Content-Range/206/416), with no
 * dependency on StorageAdapter or any particular domain model - a caller
 * resolves its own `{stream, mimeType, fileName, size}` however it likes
 * (voice.service.ts's toAudioDownload, video.service.ts's
 * toVideoDownload) and only the generic "given a total size and a raw
 * Range header, what should the HTTP response look like" part lives here.
 */

/**
 * Thrown when a request sends a well-formed, single byte-range `Range`
 * header, but that range doesn't fit inside the resource's actual size
 * (most commonly `start >= totalSize` - e.g. a stale client-side duration
 * estimate, or a deliberately out-of-range request). The caller (a
 * controller) should catch this specifically and respond HTTP 416 with
 * `Content-Range: bytes * /<totalSize>`, per RFC 7233 Section 4.4 - this is
 * NOT the same thing as a malformed Range header (which `parseByteRange`
 * instead treats as "ignore it, serve the full resource" - see that
 * function's own doc comment for why those two cases are deliberately
 * handled differently).
 */
export class RangeNotSatisfiableError extends Error {
  constructor(public readonly totalSize: number) {
    super(`Requested range is not satisfiable for a resource of ${totalSize} bytes`);
    this.name = "RangeNotSatisfiableError";
  }
}

/**
 * Parses a single-range HTTP `Range: bytes=...` header value against a
 * known total resource size, per RFC 7233. This is the ONLY place
 * Range-header syntax is understood - a controller passes the raw header
 * value through unparsed and only ever sees the result (a concrete
 * {start, end} to serve, or null, or a caught RangeNotSatisfiableError).
 *
 * Deliberately returns `null` (meaning: "ignore it, serve the full
 * resource as HTTP 200") rather than throwing, for every one of these
 * cases:
 * - no Range header at all
 * - a Range header that isn't the "bytes" unit, or requests more than
 *   one range (`bytes=0-10,20-30`) - multi-range responses need a
 *   multipart/byteranges body this endpoint doesn't implement
 * - syntactically malformed values ("bytes=", "bytes=-", "bytes=abc-10",
 *   a non-integer, a negative start, or end < start)
 * This matches RFC 7233's own guidance that a server receiving a Range
 * it does not want to (or cannot) honor "MAY ignore the Range header
 * field" and return the full representation - the deterministic, safe
 * behavior Task 14G's own test plan called for, rather than a 4xx for
 * something as harmless as a client sending a Range this endpoint
 * doesn't support.
 *
 * Only ONE case throws `RangeNotSatisfiableError`: a syntactically VALID
 * single byte-range whose start is at or past the end of the resource
 * (`start >= totalSize`) - that is specifically what HTTP 416 exists
 * for, and silently serving the full file instead would hide a real
 * client-side bug (e.g. a stale duration estimate) rather than surfacing
 * it.
 *
 * A valid range's `end` is always clamped to `totalSize - 1` (an
 * open-ended `bytes=1000-` or an `end` past the actual size are both
 * normal, spec-sanctioned ways to ask for "to the end of the resource").
 */
export function parseByteRange(
  rangeHeader: string | undefined,
  totalSize: number,
): { start: number; end: number } | null {
  if (!rangeHeader || totalSize <= 0) return null;

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return null; // Wrong unit, multi-range, or otherwise malformed - ignore.
  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") return null; // "bytes=-" - malformed.

  let start: number;
  let end: number;
  if (startStr === "") {
    // Suffix range - "bytes=-500" means "the last 500 bytes".
    const suffixLength = Number(endStr);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    if (!Number.isInteger(start) || start < 0) return null;
    if (endStr === "") {
      end = totalSize - 1; // Open-ended - "bytes=1000-" means "1000 to the end".
    } else {
      end = Number(endStr);
      if (!Number.isInteger(end) || end < start) return null;
    }
  }

  if (start >= totalSize) {
    throw new RangeNotSatisfiableError(totalSize);
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

/**
 * Generic shape any Range-aware file download resolves to, regardless of
 * domain (audio, video, ...). `range` is set ONLY when `stream` is a
 * partial-content response (the caller should send HTTP 206 +
 * Content-Range); `null` means `stream` is the full object (HTTP 200) -
 * either because no Range header was sent, or because it was
 * malformed/unsupported and was safely ignored (see `parseByteRange`'s own
 * doc comment).
 */
export interface RangeableDownload {
  stream: Readable;
  mimeType: string;
  fileName: string;
  size: number | null;
  range: { start: number; end: number } | null;
}

/**
 * Sends either the full object (HTTP 200) or, when `download.range` is
 * set, a single-part partial response (HTTP 206 + Content-Range) - this is
 * the ONLY branch point; the caller's own resolution function (e.g.
 * voice.service.ts's toAudioDownload / video.service.ts's toVideoDownload)
 * already decided WHICH one this is and already opened the matching
 * stream (whole-file vs. byte-range), so this function only ever needs to
 * reflect that decision in headers/status, never re-derive it.
 * `Accept-Ranges: bytes` is always advertised (even on a full response) so
 * a native <audio>/<video> element's scrubber knows up front that seeking
 * is supported and will issue Range requests for it, rather than only
 * discovering that after a failed attempt.
 */
export function sendRangeableDownload(res: Response, download: RangeableDownload): void {
  res.setHeader("Content-Type", download.mimeType);
  res.setHeader("Content-Disposition", `attachment; filename="${download.fileName}"`);
  res.setHeader("Accept-Ranges", "bytes");
  if (download.range && download.size != null) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${download.range.start}-${download.range.end}/${download.size}`);
    res.setHeader("Content-Length", String(download.range.end - download.range.start + 1));
  } else if (download.size != null) {
    res.setHeader("Content-Length", String(download.size));
  }
  download.stream.on("error", () => {
    res.destroy();
  });
  download.stream.pipe(res);
}

/**
 * RangeNotSatisfiableError is the one error from a Range-aware download
 * path that needs response headers the centralized errorHandler
 * middleware doesn't know how to produce (Content-Range: bytes * /<total>
 * alongside HTTP 416 - see that error's own doc comment above for exactly
 * when it's thrown, vs. a malformed Range header, which is never an error
 * at all). Every other error (HttpError, an unexpected throw) should still
 * bubble to asyncHandler/errorHandler exactly as before - a caller
 * intercepts only this one error type.
 */
export function sendRangeNotSatisfiable(res: Response, err: RangeNotSatisfiableError): void {
  res.status(416);
  res.setHeader("Content-Range", `bytes */${err.totalSize}`);
  res.end();
}
