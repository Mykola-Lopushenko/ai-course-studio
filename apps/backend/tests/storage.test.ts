import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { LocalFilesystemStorageAdapter } from "../src/lib/storage/LocalFilesystemStorageAdapter";
import { computeFileChecksum } from "../src/lib/storage/streamingChecksum";

/**
 * TASK 15B.1. First dedicated test file for LocalFilesystemStorageAdapter
 * (previously only exercised indirectly through video/voice/slides/
 * sources tests) - covers the existing Buffer-based `put`/`get`/
 * `getRange`/`delete` contract as a REGRESSION baseline, plus the new
 * `putFile` capability this task adds. Uses real temp directories/files
 * throughout - no fs mocking - per this task's own instruction that
 * storage tests must use actual filesystem operations.
 */

let rootDir: string;
let sourceDir: string;

async function freshAdapter(): Promise<LocalFilesystemStorageAdapter> {
  rootDir = await mkdtemp(path.join(tmpdir(), "storage-test-root-"));
  sourceDir = await mkdtemp(path.join(tmpdir(), "storage-test-source-"));
  return new LocalFilesystemStorageAdapter(rootDir);
}

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true }).catch(() => {});
  await rm(sourceDir, { recursive: true, force: true }).catch(() => {});
});

describe("LocalFilesystemStorageAdapter - existing Buffer-based contract (regression)", () => {
  it("put/get round-trips exact bytes", async () => {
    const adapter = await freshAdapter();
    const original = Buffer.from("hello world, this is a regression test", "utf-8");
    const key = await adapter.put(original, "note.txt");
    const stream = await adapter.get(key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks)).toEqual(original);
  });

  it("getRange reads only the requested inclusive byte span", async () => {
    const adapter = await freshAdapter();
    const original = Buffer.from("0123456789");
    const key = await adapter.put(original, "range.bin");
    const stream = await adapter.getRange(key, 2, 5); // inclusive -> "2345"
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("2345");
  });

  it("delete removes the stored object", async () => {
    const adapter = await freshAdapter();
    const key = await adapter.put(Buffer.from("x"), "x.txt");
    await adapter.delete(key);
    await expect(adapter.get(key).then((s) => new Promise((res, rej) => {
      s.on("error", rej);
      s.on("data", () => {});
      s.on("end", res);
    }))).rejects.toThrow();
  });

  it("put returns unique keys for repeated calls", async () => {
    const adapter = await freshAdapter();
    const keys = await Promise.all([1, 2, 3].map(() => adapter.put(Buffer.from("same content"), "f.txt")));
    expect(new Set(keys).size).toBe(3);
  });
});

describe("LocalFilesystemStorageAdapter.putFile", () => {
  it("stores a file from disk and preserves its exact bytes", async () => {
    const adapter = await freshAdapter();
    const sourcePath = path.join(sourceDir, "video.mp4");
    const original = Buffer.from("fake-mp4-bytes-for-testing-putFile-exact-preservation");
    await writeFile(sourcePath, original);

    const key = await adapter.putFile(sourcePath, "video.mp4");
    const stream = await adapter.get(key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks)).toEqual(original);
  });

  it("handles a larger file (several MB) via the streaming path without reading it whole into a Buffer first", async () => {
    const adapter = await freshAdapter();
    const sourcePath = path.join(sourceDir, "large.bin");
    // 5 MB - large enough to meaningfully exercise multiple stream
    // 'data' chunks (Node's default highWaterMark is 64KB), small enough
    // to stay fast and non-flaky in CI. This test asserts correctness of
    // the streaming CODE PATH (chunked copy + rename), not a memory-usage
    // number - per this task's own instruction against flaky heap
        // assertions.
    const chunk = Buffer.alloc(1024 * 1024, 0x42); // 1 MB of 0x42 bytes
    const fh = await import("node:fs/promises").then((m) => m.open(sourcePath, "w"));
    try {
      for (let i = 0; i < 5; i++) {
        await fh.write(chunk);
      }
    } finally {
      await fh.close();
    }
    const expectedChecksum = await computeFileChecksum(sourcePath);
    expect(expectedChecksum.size).toBe(5 * 1024 * 1024);

    const key = await adapter.putFile(sourcePath, "large.bin");
    const stream = await adapter.get(key);
    const hash = createHash("sha256");
    let total = 0;
    for await (const piece of stream) {
      hash.update(piece as Buffer);
      total += (piece as Buffer).length;
    }
    expect(total).toBe(5 * 1024 * 1024);
    expect(hash.digest("hex")).toBe(expectedChecksum.checksum);
  });

  it("rejects when the source file does not exist, and leaves no partial file behind", async () => {
    const adapter = await freshAdapter();
    const missingSource = path.join(sourceDir, "does-not-exist.mp4");
    await expect(adapter.putFile(missingSource, "video.mp4")).rejects.toThrow();
    // No leftover temp (.tmp) files in the storage root.
    const entries = await readdir(rootDir, { recursive: true }).catch(() => [] as string[]);
    const leftoverTempFiles = entries.filter((e) => String(e).endsWith(".tmp"));
    expect(leftoverTempFiles).toEqual([]);
  });

  it("produces a unique storage key per call, even for identical source content", async () => {
    const adapter = await freshAdapter();
    const sourcePath = path.join(sourceDir, "dup.txt");
    await writeFile(sourcePath, "same content every time");
    const keyA = await adapter.putFile(sourcePath, "dup.txt");
    const keyB = await adapter.putFile(sourcePath, "dup.txt");
    expect(keyA).not.toBe(keyB);
  });

  it("existing Buffer-based put/get/getRange/delete still work after putFile is used", async () => {
    const adapter = await freshAdapter();
    const sourcePath = path.join(sourceDir, "mix.bin");
    await writeFile(sourcePath, "file-backed");
    const fileKey = await adapter.putFile(sourcePath, "mix.bin");

    const bufferKey = await adapter.put(Buffer.from("buffer-backed"), "mix2.bin");
    const bufferStream = await adapter.get(bufferKey);
    const chunks: Buffer[] = [];
    for await (const chunk of bufferStream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("buffer-backed");

    const rangeStream = await adapter.get(fileKey);
    const fileChunks: Buffer[] = [];
    for await (const chunk of rangeStream) fileChunks.push(chunk as Buffer);
    expect(Buffer.concat(fileChunks).toString()).toBe("file-backed");

    await adapter.delete(fileKey);
    await adapter.delete(bufferKey);
  });
});

describe("computeFileChecksum", () => {
  it("matches createHash('sha256').update(buffer).digest('hex') for the same bytes", async () => {
    const sourcePath = path.join(await mkdtemp(path.join(tmpdir(), "checksum-test-")), "data.bin");
    const content = Buffer.from("deterministic content for checksum comparison");
    await writeFile(sourcePath, content);
    const streamed = await computeFileChecksum(sourcePath);
    const bufferChecksum = createHash("sha256").update(content).digest("hex");
    expect(streamed.checksum).toBe(bufferChecksum);
    expect(streamed.size).toBe(content.length);
    await rm(path.dirname(sourcePath), { recursive: true, force: true });
  });

  it("rejects for a missing file", async () => {
    await expect(computeFileChecksum("/nonexistent/path/to/file.bin")).rejects.toThrow();
  });

});
