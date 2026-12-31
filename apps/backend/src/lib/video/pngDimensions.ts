import { open } from "node:fs/promises";

/**
 * TASK 15B.2 (Real PPTX Slide Rasterization). Reads a PNG file's pixel
 * dimensions straight from its own header bytes, so rasterizePptx.ts can
 * validate "the file on disk is actually W x H" rather than trusting
 * what `pdftoppm`'s command-line arguments merely requested (per this
 * task's explicit "ensure dimensions are measured from actual output
 * files, not merely assumed from command arguments").
 *
 * Deliberately NOT a new npm dependency (no `image-size`/`sharp`/etc.):
 * a PNG's width/height are defined, fixed-offset, big-endian 32-bit
 * integers inside its first chunk (the IHDR chunk), always located at
 * the same 24 bytes - see the PNG spec
 * (https://www.w3.org/TR/png/#11IHDR): 8-byte signature, then a 4-byte
 * chunk length, a 4-byte "IHDR" chunk type, then width (4 bytes) and
 * height (4 bytes). Reading just the first 24 bytes is enough; nothing
 * else in the file needs to be read or decoded.
 */
export interface PngDimensions {
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEADER_BYTES = 24;

export class InvalidPngError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPngError";
  }
}

export async function readPngDimensions(filePath: string): Promise<PngDimensions> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
    if (bytesRead < HEADER_BYTES) {
      throw new InvalidPngError("File is too small to be a valid PNG.");
    }
    if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw new InvalidPngError("File does not start with the PNG signature.");
    }
    const chunkType = buffer.toString("ascii", 12, 16);
    if (chunkType !== "IHDR") {
      throw new InvalidPngError("PNG file's first chunk is not IHDR.");
    }
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width <= 0 || height <= 0) {
      throw new InvalidPngError("PNG file reports non-positive dimensions.");
    }
    return { width, height };
  } finally {
    await handle.close();
  }
}
