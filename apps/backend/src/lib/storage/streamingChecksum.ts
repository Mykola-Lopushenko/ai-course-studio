import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";

/**
 * TASK 15B.1 (Real Video Rendering Prerequisites). Streaming sha256
 * checksum + byte-count helper for a file already on disk - the
 * file-backed counterpart of `runVideoGeneration`'s existing
 * `createHash("sha256").update(buffer).digest("hex")` pattern
 * (video.service.ts), without ever holding the whole file in memory.
 * Same algorithm and digest format (sha256, lowercase hex) as every other
 * checksum this codebase already computes - callers switching from a
 * buffer to a file (Task 15B.4's real FFmpeg renderer, pairing this with
 * `StorageAdapter.putFile`) get byte-for-byte identical checksum VALUES
 * to what `createHash("sha256").update(wholeFileAsBuffer).digest("hex")`
 * would have produced; only how the bytes are fed to the hash changes.
 */
export interface FileChecksumResult {
  checksum: string;
  size: number;
}

export function computeFileChecksum(filePath: string): Promise<FileChecksumResult> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let size = 0;
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      hash.update(buf);
    });
    stream.on("error", (err) => reject(err));
    stream.on("end", () => resolve({ checksum: hash.digest("hex"), size }));
  });
}
