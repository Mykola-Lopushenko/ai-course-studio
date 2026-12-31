import type { Readable } from "node:stream";

/**
 * Task 3B. Provider-independence boundary for file storage, mirroring the
 * AI provider abstraction's shape (providers/ai/types.ts): domain/service
 * code depends on this interface and the `storageKey` strings it returns,
 * never on a filesystem path or any other storage-implementation detail.
 * Swapping LocalFilesystemStorageAdapter for an S3/GCS-backed
 * implementation later should not require touching sources.service.ts, the
 * SourceMaterial/Artifact schema, or the sources API contract.
 */
export interface StorageAdapter {
  /** Stores `buffer` under a new key and returns that key. */
  put(buffer: Buffer, suggestedName: string): Promise<string>;
  /**
   * TASK 15B.1 (Real Video Rendering Prerequisites). Memory-safe sibling
   * of `put`: stores the file already on disk at `sourcePath` under a new
   * key, WITHOUT ever reading the whole file into a Node.js `Buffer` -
   * added for Task 15B.4's real FFmpeg renderer, whose output (a real
   * lesson MP4, potentially tens of MB for a long lesson) would otherwise
   * have to be held fully in process memory at least once (and likely
   * twice, once as the file FFmpeg wrote and again as a Buffer read back
   * for `put`) before `runVideoGeneration` could even call `storageAdapter
   * .put(buffer, "video.mp4")`.
   *
   * Every existing Buffer-based `put` caller (voice, slides, sources) is
   * UNCHANGED by this addition - `put` keeps its exact existing signature
   * and behavior; `putFile` is purely additive. Task 15B.4/15B.5 will be
   * the first real callers: the FFmpeg renderer writes its encoded MP4 to
   * a file inside a `withTempWorkspace` workspace (see
   * lib/video/tempWorkspace.ts), then `runVideoGeneration` calls
   * `storageAdapter.putFile(thatPath, "video.mp4")` instead of `put`,
   * exactly swapping one call for the other - `handleVideoSuccess`, the
   * Artifact/VideoVersion persistence, and the worker's existing
   * storedVideoKey cleanup-on-failure pattern (generation.worker.ts) all
   * need NO change, since every one of them only ever handles the
   * returned `storageKey` string, never how it was produced. Checksum/size
   * for a file-backed artifact are computed with
   * `lib/storage/streamingChecksum.ts`'s `computeFileChecksum` (a
   * streaming sha256 + byte-count pass over the same file) rather than
   * `runVideoGeneration`'s current `createHash(...).update(buffer)` -
   * same algorithm/digest format (sha256 hex), just computed without a
   * Buffer.
   *
   * MUST be atomic from a caller's perspective: a reader that successfully
   * resolves this call sees a COMPLETE file at the returned key - a
   * concurrent crash/failure partway through a `putFile` call must never
   * leave a truncated, completed-looking artifact behind (see
   * LocalFilesystemStorageAdapter's implementation: write to a temp file
   * in the destination directory first, then atomically rename into
   * place, and remove the temp file on any failure).
   */
  putFile(sourcePath: string, suggestedName: string): Promise<string>;
  get(storageKey: string): Promise<Readable>;
  /**
   * Task 14G (generated-audio seeking): reads an INCLUSIVE byte range
   * `[start, end]` from the stored object - both offsets inclusive, the
   * same convention as `fs.createReadStream`'s own `{start, end}` options
   * and as HTTP's `Content-Range: bytes <start>-<end>/<total>`, so a
   * caller translating one straight into the other never has an off-by-
   * one. `start`/`end` must already be validated against the object's
   * actual size by the caller (see voice.service.ts's `parseByteRange`) -
   * this method does not itself validate or clamp them. Every
   * `StorageAdapter` implementation must support this, even one that can
   * only do it by reading the whole object and slicing in memory - the
   * PUBLIC CONTRACT of "serves a byte range without touching other bytes"
   * must hold regardless of implementation, so this stays a real
   * interface method (not an optional/local-only extension) and no
   * caller branches on "does this adapter support ranges."
   */
  getRange(storageKey: string, start: number, end: number): Promise<Readable>;
  delete(storageKey: string): Promise<void>;
}
