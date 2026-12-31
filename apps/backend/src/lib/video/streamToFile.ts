import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";

/**
 * TASK 15B.2 (Real PPTX Slide Rasterization). Small, reusable "write a
 * Readable to a file" helper, used to land a `StorageAdapter.get()`
 * stream (see slides.service.ts's `getSlideDeckPptxForRasterization`)
 * onto disk inside a `VideoWorkspace` before `rasterizePptx` (which
 * needs a real file path for LibreOffice to open, not a stream) runs.
 * Streams rather than buffering the whole .pptx in memory first - same
 * memory-safety motivation as Task 15B.1's `StorageAdapter.putFile`.
 */
export async function writeStreamToFile(source: Readable, destinationPath: string): Promise<void> {
  await pipeline(source, createWriteStream(destinationPath));
}
