import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";

/**
 * TASK 15B.2 (Real PPTX Slide Rasterization). A deliberately crude,
 * dependency-free "is this PNG a single flat color (i.e. blank)" check,
 * used only by this task's real-media integration tests to assert that
 * a text-bearing slide's rasterized image is not blank (this task's own
 * explicit instruction: "A basic pixel-content assertion is acceptable;
 * avoid claiming that this proves visual fidelity").
 *
 * How it works: concatenates every IDAT chunk's raw bytes and zlib-
 * inflates them, without ever unfiltering the PNG scanlines into actual
 * RGBA pixels (that would require decoding every one of PNG's five
 * per-row filter types, which a basic content check does not need). For
 * a genuinely blank/solid-color slide, every decoded scanline's pixel
 * bytes are near-identical (the only variation comes from each row's
 * single leading filter-type byte), so the number of DISTINCT byte
 * values across the whole inflated stream stays very small. A slide
 * with real rendered text/shapes produces far more byte variation. This
 * is intentionally NOT a real image decoder and proves nothing about
 * visual correctness beyond "this is not a flat color image".
 */
const PNG_SIGNATURE_LENGTH = 8;
const DISTINCT_BYTE_VALUE_THRESHOLD = 4;

export async function pngLikelyHasVisibleContent(filePath: string): Promise<boolean> {
  const file = await readFile(filePath);
  if (file.length <= PNG_SIGNATURE_LENGTH) {
    return false;
  }
  const idatChunks: Buffer[] = [];
  let offset = PNG_SIGNATURE_LENGTH;
  while (offset + 8 <= file.length) {
    const length = file.readUInt32BE(offset);
    const type = file.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > file.length) break;
    if (type === "IDAT") {
      idatChunks.push(file.subarray(dataStart, dataEnd));
    }
    if (type === "IEND") break;
    offset = dataEnd + 4; // skip the 4-byte CRC
  }
  if (idatChunks.length === 0) {
    return false;
  }
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return false;
  }
  const seen = new Set<number>();
  for (let i = 0; i < inflated.length && seen.size < DISTINCT_BYTE_VALUE_THRESHOLD; i += 7) {
    seen.add(inflated[i]);
  }
  return seen.size >= DISTINCT_BYTE_VALUE_THRESHOLD;
}
