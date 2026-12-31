import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { deflateSync } from "node:zlib";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withTempWorkspace } from "../src/lib/video/tempWorkspace";
import {
  buildUserInstallationArg,
  buildLibreOfficeArgs,
  convertPptxToPdf,
  resolveSofficeExecutable,
} from "../src/lib/video/libreOfficeConvert";
import type { RunProcessResult } from "../src/lib/process/processRunner";
import {
  buildPdftoppmArgs,
  parsePageNumber,
  convertPdfToPngs,
  TARGET_SLIDE_WIDTH_PX,
  TARGET_SLIDE_HEIGHT_PX,
} from "../src/lib/video/pdfToPngConvert";
import { readPngDimensions, InvalidPngError } from "../src/lib/video/pngDimensions";
import { pngLikelyHasVisibleContent } from "../src/lib/video/pngContentCheck";
import { rasterizePptx } from "../src/lib/video/rasterizePptx";
import {
  MissingLibreOfficeError,
  PptxInputMissingError,
  PptxInputInvalidError,
  SlideCountMismatchError,
  RasterizationCancelledError,
  LibreOfficeConversionFailedError,
  PdfMissingError,
  PdfInvalidError,
} from "../src/lib/video/rasterizationErrors";
import { ProcessSpawnError, ProcessAbortedError } from "../src/lib/process/processRunner";

/**
 * TASK 15B.2 (fix round). Unit tests for the PPTX -> PDF -> PNG
 * rasterization pipeline's own logic: argument/URI construction, numeric
 * page-number parsing, PNG header/content parsing, and rasterizePptx's
 * own input-validation and slide-count/ordering checks.
 *
 * MODULE-IDENTITY FIX (see this task's own root-cause history): every
 * production module this file touches (`processRunner`,
 * `libreOfficeConvert`, `pdfToPngConvert`, `rasterizePptx`,
 * `rasterizationErrors`) is imported EXACTLY ONCE, statically, at the
 * top of this file - the same as any other test file in this repo.
 * Mocking is done with hoisted `vi.mock(...)` factories (never
 * `vi.doMock` + a later dynamic `import()`, and never
 * `vi.resetModules()`). This keeps exactly ONE module graph alive for
 * the whole file, so every `RasterizationError` subclass thrown by
 * mocked-dependency code and every subclass referenced in a
 * `.rejects.toThrow(SomeError)` assertion are always the SAME class
 * object - `instanceof` cannot silently diverge the way it did when an
 * earlier version of this file mixed a static top-of-file import of
 * these classes with `vi.resetModules()` + a later `await import(...)`
 * of code that transitively re-imports `rasterizationErrors.ts` as a
 * SEPARATE module instance (a real, reproducible ESM module-identity
 * bug - not Windows-specific: it would reproduce identically under
 * Linux Vitest, it simply was never actually exercised here because
 * Vitest itself could not start in the original build environment). Per-test behavior is
 * configured with `mockResolvedValueOnce`/`mockRejectedValueOnce` and
 * cleared with `vi.clearAllMocks()` in `afterEach` - never
 * `vi.resetModules()`, which would reintroduce the exact bug this
 * comment describes.
 */

vi.mock("../src/lib/process/processRunner", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/process/processRunner")>(
    "../src/lib/process/processRunner",
  );
  return { ...actual, runProcess: vi.fn(actual.runProcess) };
});

vi.mock("../src/lib/video/libreOfficeConvert", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/video/libreOfficeConvert")>(
    "../src/lib/video/libreOfficeConvert",
  );
  return { ...actual, convertPptxToPdf: vi.fn(actual.convertPptxToPdf) };
});

vi.mock("../src/lib/video/pdfToPngConvert", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/video/pdfToPngConvert")>(
    "../src/lib/video/pdfToPngConvert",
  );
  return { ...actual, convertPdfToPngs: vi.fn(actual.convertPdfToPngs) };
});

afterEach(() => {
  // Clears call history/mock implementations configured by individual
  // tests (`mockResolvedValueOnce` etc.) WITHOUT tearing down module
  // identity - see this file's own module doc comment on why
  // `vi.resetModules()` must never be used here.
  vi.clearAllMocks();
});

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function minimalValidPngBuffer(width: number, height: number, fillByte: number): Buffer {
  // Builds a tiny, real, valid grayscale (color type 0) PNG by hand -
  // deliberately not using any PNG-writing library (this test file's
  // whole point, mirroring pngDimensions.ts's own "no new dependency"
  // choice, is to prove the dimension/content readers work against a
  // genuinely spec-compliant file, not a library's idea of one).
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 0; // color type: grayscale
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  const raw = Buffer.alloc(height * (1 + width));
  for (let row = 0; row < height; row++) {
    const rowStart = row * (1 + width);
    raw[rowStart] = 0; // filter type: none
    for (let col = 0; col < width; col++) {
      raw[rowStart + 1 + col] = fillByte;
    }
  }
  const idatData = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdrData),
    pngChunk("IDAT", idatData),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function noisyPngBuffer(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 0;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;
  const raw = Buffer.alloc(height * (1 + width));
  let seed = 12345;
  function nextByte(): number {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % 256;
  }
  for (let row = 0; row < height; row++) {
    const rowStart = row * (1 + width);
    raw[rowStart] = 0;
    for (let col = 0; col < width; col++) {
      raw[rowStart + 1 + col] = nextByte();
    }
  }
  const idatData = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdrData),
    pngChunk("IDAT", idatData),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("buildUserInstallationArg", () => {
  it("builds a file:// URI prefixed with -env:UserInstallation=", () => {
    const arg = buildUserInstallationArg("/tmp/some-profile-dir");
    expect(arg.startsWith("-env:UserInstallation=file://")).toBe(true);
  });

  it("percent-encodes spaces in the profile path", () => {
    const arg = buildUserInstallationArg("/tmp/a profile with spaces");
    expect(arg).toContain("%20");
    expect(arg.includes("a%20profile%20with%20spaces")).toBe(true);
  });
});

describe("buildLibreOfficeArgs", () => {
  it("includes headless flags, the profile arg, --convert-to pdf, and resolved paths", () => {
    const args = buildLibreOfficeArgs("/tmp/in/deck.pptx", "/tmp/out", "/tmp/profile");
    expect(args).toContain("--headless");
    expect(args).toContain("--invisible");
    expect(args.some((a) => a.startsWith("-env:UserInstallation="))).toBe(true);
    const convertIdx = args.indexOf("--convert-to");
    expect(convertIdx).toBeGreaterThanOrEqual(0);
    expect(args[convertIdx + 1]).toBe("pdf");
    expect(args).toContain(path.resolve("/tmp/out"));
    expect(args[args.length - 1]).toBe(path.resolve("/tmp/in/deck.pptx"));
  });

  // TASK 15B.5B (Windows LibreOffice Conversion Failure), regression
  // test #2: a space in the fixture directory/profile/output path must
  // survive intact as ONE argv element (never split, never mangled) -
  // this module passes args as an array through processRunner.ts's
  // `spawn(executable, args, ...)` with no shell involved at all, so
  // there is no shell-quoting step that could mishandle a space either
  // way; this test exists to make that invariant explicit and guarded,
  // mirroring ffmpegConcat.test.ts's own space-and-apostrophe coverage
  // for the sibling FFmpeg-invocation module.
  it("preserves a space in the pptx/output/profile paths as single, unmangled argv elements", () => {
    const pptxPath = "/tmp/fixture dir/deck one.pptx";
    const outputDir = "/tmp/fixture dir/out";
    const profileDir = "/tmp/fixture dir/lo-profile";
    const args = buildLibreOfficeArgs(pptxPath, outputDir, profileDir);
    expect(args).toContain(path.resolve(outputDir));
    expect(args[args.length - 1]).toBe(path.resolve(pptxPath));
    // The pptx and output paths are passed as plain filesystem paths:
    // exactly one argv element each, never split at the space.
    expect(args.filter((a) => a.includes("fixture dir"))).toEqual([path.resolve(outputDir), path.resolve(pptxPath)]);
    // The profile is NOT a plain path: it travels inside the single
    // -env:UserInstallation=<file URL> element, where a space is
    // percent-encoded (%20) by pathToFileURL. So it never contains a
    // literal "fixture dir", but must still be exactly one element that
    // decodes back to the resolved profile directory.
    const installArgs = args.filter((a) => a.startsWith("-env:UserInstallation="));
    expect(installArgs).toHaveLength(1);
    const profileUrl = installArgs[0].slice("-env:UserInstallation=".length);
    expect(profileUrl).toMatch(/^file:\/\/\//);
    expect(profileUrl).toContain("fixture%20dir");
    expect(fileURLToPath(profileUrl)).toBe(path.resolve(profileDir));
    // Total argv: 3 path-bearing elements, none duplicated or split.
    expect(args.filter((a) => a.includes("fixture dir") || a.includes("fixture%20dir"))).toHaveLength(3);
  });
});

describe("resolveSofficeExecutable - Windows soffice.com vs soffice.exe selection", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
    delete process.env.SOFFICE_PATH;
  });

  // TASK 15B.5B (Windows LibreOffice Conversion Failure): confirmed on
  // real Windows 11 (LibreOffice 26.8.2.2) that the bare GUI-subsystem
  // launcher `soffice.exe` produces no captured stdout at all, while the
  // console-subsystem launcher `soffice.com` (which LibreOffice ships
  // specifically for this reason) does. See resolveSofficeExecutable's
  // own doc comment.
  it("defaults to soffice.com on win32 when SOFFICE_PATH is not set", () => {
    delete process.env.SOFFICE_PATH;
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(resolveSofficeExecutable()).toBe("soffice.com");
  });

  it("an explicit SOFFICE_PATH override always wins, even on win32", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.SOFFICE_PATH = "C:/Program Files/LibreOffice/program/soffice.exe";
    expect(resolveSofficeExecutable()).toBe("C:/Program Files/LibreOffice/program/soffice.exe");
  });

  it("preserves existing Linux behavior: defaults to plain 'soffice', never soffice.com", () => {
    delete process.env.SOFFICE_PATH;
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(resolveSofficeExecutable()).toBe("soffice");
  });
});

describe("buildPdftoppmArgs", () => {
  it("passes -scale-to-x/-scale-to-y with the requested resolution, pdf path, and prefix in order", () => {
    const args = buildPdftoppmArgs("/tmp/in.pdf", "slide", 1920, 1080);
    expect(args).toEqual(["-png", "-scale-to-x", "1920", "-scale-to-y", "1080", path.resolve("/tmp/in.pdf"), "slide"]);
  });

  it("defaults to the documented 1920x1080 target constants", () => {
    expect(TARGET_SLIDE_WIDTH_PX).toBe(1920);
    expect(TARGET_SLIDE_HEIGHT_PX).toBe(1080);
  });
});

describe("parsePageNumber", () => {
  it("parses the numeric suffix regardless of zero-padding width", () => {
    expect(parsePageNumber("slide-01.png", "slide")).toBe(1);
    expect(parsePageNumber("slide-02.png", "slide")).toBe(2);
    expect(parsePageNumber("slide-10.png", "slide")).toBe(10);
  });

  it("parses double-digit page numbers 10, 11, 12 correctly alongside single digits", () => {
    const files = ["slide-1.png", "slide-2.png", "slide-10.png", "slide-11.png", "slide-12.png"];
    const parsed = files.map((f) => parsePageNumber(f, "slide")!);
    expect(parsed).toEqual([1, 2, 10, 11, 12]);
  });

  it("would sort correctly by the PARSED number even though lexicographic order would not", () => {
    const files = ["slide-10.png", "slide-1.png", "slide-2.png", "slide-9.png"];
    const parsed = files.map((f) => parsePageNumber(f, "slide")!);
    const sorted = [...parsed].sort((a, b) => a - b);
    expect(sorted).toEqual([1, 2, 9, 10]);
    // Demonstrate the bug this guards against: a naive string sort of
    // the SAME filenames does NOT come out in page order.
    const stringSorted = [...files].sort();
    expect(stringSorted).toEqual(["slide-1.png", "slide-10.png", "slide-2.png", "slide-9.png"]);
  });

  it("returns null for a filename that does not match the expected prefix/pattern", () => {
    expect(parsePageNumber("other-1.png", "slide")).toBeNull();
    expect(parsePageNumber("slide-1.jpg", "slide")).toBeNull();
    expect(parsePageNumber("slide-abc.png", "slide")).toBeNull();
  });
});

describe("readPngDimensions", () => {
  let dir = "";

  beforeEach(async () => {
    // `mkdtemp`'s RETURN VALUE is the real, unique directory it created
    // (it appends random characters to the prefix it's given - it does
    // NOT create a directory at the literal prefix string itself). Every
    // test in this describe uses that returned path, never the prefix.
    dir = await mkdtemp(path.join(tmpdir(), "ai-course-builder-png-dims-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads width/height from a real, hand-built PNG's IHDR chunk", async () => {
    const filePath = path.join(dir, "fixture.png");
    await writeFile(filePath, minimalValidPngBuffer(37, 21, 128));
    const dims = await readPngDimensions(filePath);
    expect(dims).toEqual({ width: 37, height: 21 });
  });

  it("rejects a file that is not a PNG at all", async () => {
    const filePath = path.join(dir, "not-a-png.png");
    await writeFile(filePath, Buffer.from("just some text, not a png"));
    await expect(readPngDimensions(filePath)).rejects.toThrow(InvalidPngError);
  });

  it("rejects a truncated file too small to contain an IHDR chunk", async () => {
    const filePath = path.join(dir, "truncated.png");
    await writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await expect(readPngDimensions(filePath)).rejects.toThrow(InvalidPngError);
  });
});

describe("pngLikelyHasVisibleContent", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ai-course-builder-png-content-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reports a flat, single-color PNG as having no visible content", async () => {
    const filePath = path.join(dir, "blank.png");
    await writeFile(filePath, minimalValidPngBuffer(64, 64, 255));
    expect(await pngLikelyHasVisibleContent(filePath)).toBe(false);
  });

  it("reports a PNG with byte-level variation as having visible content", async () => {
    const filePath = path.join(dir, "noisy.png");
    await writeFile(filePath, noisyPngBuffer(64, 64));
    expect(await pngLikelyHasVisibleContent(filePath)).toBe(true);
  });
});

function sofficeResult(overrides: Partial<RunProcessResult> = {}): RunProcessResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 10,
    pid: 123,
    ...overrides,
  };
}

describe("convertPptxToPdf - error mapping (mocked subprocess)", () => {
  it("maps a missing soffice executable to MissingLibreOfficeError", async () => {
    const { runProcess } = await import("../src/lib/process/processRunner");
    vi.mocked(runProcess).mockRejectedValueOnce(
      new ProcessSpawnError("soffice could not be launched", "soffice", { cause: new Error("ENOENT") }),
    );
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      await expect(
        convertPptxToPdf(pptxPath, { profileDir: workspace.resolve("profile"), outputDir: workspace.resolve("out") }),
      ).rejects.toThrow(MissingLibreOfficeError);
    });
  });

  it("maps an AbortSignal-driven cancellation to RasterizationCancelledError", async () => {
    const { runProcess } = await import("../src/lib/process/processRunner");
    vi.mocked(runProcess).mockRejectedValueOnce(
      new ProcessAbortedError("aborted", {
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        pid: undefined,
      }),
    );
    await withTempWorkspace(async (workspace) => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        convertPptxToPdf(workspace.resolve("input.pptx"), {
          profileDir: workspace.resolve("profile"),
          outputDir: workspace.resolve("out"),
          signal: controller.signal,
        }),
      ).rejects.toThrow(RasterizationCancelledError);
    });
  });

  // TASK 15B.5B (Windows LibreOffice Conversion Failure). Previously
  // `convertPptxToPdf` never checked `runProcess`'s exit code at all -
  // a genuine soffice failure (non-zero exit) was indistinguishable
  // from "exited 0 but silently produced nothing" (both surfaced only
  // as a contentless PdfMissingError). The four tests below cover each
  // real outcome now distinguished, with real diagnostics.

  it("maps a non-zero soffice exit code to LibreOfficeConversionFailedError, with exit code/stdout/stderr/args in diagnostics (never in the public message)", async () => {
    const { runProcess } = await import("../src/lib/process/processRunner");
    vi.mocked(runProcess).mockResolvedValueOnce(
      sofficeResult({ exitCode: 1, stdout: "some stdout", stderr: "Error: could not load component" }),
    );
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));

      let caught: unknown;
      try {
        await convertPptxToPdf(pptxPath, { profileDir: workspace.resolve("profile"), outputDir: workspace.resolve("out") });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(LibreOfficeConversionFailedError);
      const err = caught as LibreOfficeConversionFailedError;
      expect(err.message).not.toContain(workspace.root); // public message never leaks real paths
      expect(err.diagnostics).toContain("exit code: 1");
      expect(err.diagnostics).toContain("could not load component");
      expect(err.diagnostics).toContain("some stdout");
      expect(err.diagnostics).toContain("--convert-to");
    });
  });

  it("maps a successful (exit 0) soffice run that produced no PDF to PdfMissingError, with the real exit code/stdout/stderr and expected output path in diagnostics - the exact symptom reported on real Windows 11 / LibreOffice 26.8.2.2", async () => {
    const { runProcess } = await import("../src/lib/process/processRunner");
    vi.mocked(runProcess).mockResolvedValueOnce(
      sofficeResult({ exitCode: 0, stdout: "connected to running instance", stderr: "" }),
    );
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      const outputDir = workspace.resolve("out");

      let caught: unknown;
      try {
        await convertPptxToPdf(pptxPath, { profileDir: workspace.resolve("profile"), outputDir });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(PdfMissingError);
      const err = caught as PdfMissingError;
      expect(err.message).toBe("LibreOffice did not produce a PDF file for this presentation.");
      expect(err.message).not.toContain(workspace.root);
      expect(err.diagnostics).toContain("exit code: 0");
      expect(err.diagnostics).toContain("connected to running instance");
      expect(err.diagnostics).toContain("expected output:");
      expect(err.diagnostics).toContain(path.join(outputDir, "input.pdf"));
    });
  });

  it("maps a produced-but-invalid (non-PDF-signature) output file to PdfInvalidError, with diagnostics", async () => {
    const { runProcess } = await import("../src/lib/process/processRunner");
    vi.mocked(runProcess).mockResolvedValueOnce(sofficeResult({ exitCode: 0 }));
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      const outputDir = workspace.resolve("out");
      await mkdir(outputDir, { recursive: true });
      // soffice "produced" a file at the expected deterministic path,
      // but it does not actually start with the PDF magic bytes.
      await writeFile(path.join(outputDir, "input.pdf"), Buffer.from("not actually a pdf"));

      let caught: unknown;
      try {
        await convertPptxToPdf(pptxPath, { profileDir: workspace.resolve("profile"), outputDir });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(PdfInvalidError);
      expect((caught as PdfInvalidError).diagnostics).toContain("exit code: 0");
    });
  });

  it("still succeeds and returns the real pdfPath on a genuinely successful (exit 0, real PDF produced) conversion - existing/Linux behavior preserved", async () => {
    const { runProcess } = await import("../src/lib/process/processRunner");
    vi.mocked(runProcess).mockResolvedValueOnce(sofficeResult({ exitCode: 0 }));
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      const outputDir = workspace.resolve("out");
      await mkdir(outputDir, { recursive: true });
      await writeFile(path.join(outputDir, "input.pdf"), Buffer.from("%PDF-1.4 real-looking signature"));

      const result = await convertPptxToPdf(pptxPath, { profileDir: workspace.resolve("profile"), outputDir });
      expect(result.pdfPath).toBe(path.join(outputDir, "input.pdf"));
    });
  });
});

describe("rasterizePptx - input validation (no subprocess involved)", () => {
  it("rejects a pptxPath that does not exist with PptxInputMissingError", async () => {
    await withTempWorkspace(async (workspace) => {
      await expect(rasterizePptx(workspace.resolve("does-not-exist.pptx"), workspace)).rejects.toThrow(
        PptxInputMissingError,
      );
    });
  });

  it("rejects an empty file with PptxInputInvalidError", async () => {
    await withTempWorkspace(async (workspace) => {
      const emptyPath = workspace.resolve("empty.pptx");
      await writeFile(emptyPath, Buffer.alloc(0));
      await expect(rasterizePptx(emptyPath, workspace)).rejects.toThrow(PptxInputInvalidError);
    });
  });

  it("rejects a non-ZIP file with PptxInputInvalidError", async () => {
    await withTempWorkspace(async (workspace) => {
      const badPath = workspace.resolve("not-a-pptx.pptx");
      await writeFile(badPath, Buffer.from("this is definitely not a zip file"));
      await expect(rasterizePptx(badPath, workspace)).rejects.toThrow(PptxInputInvalidError);
    });
  });
});

describe("rasterizePptx - slide count / ordering validation (mocked conversion steps)", () => {
  async function mockConversionSteps(pages: { pageNumber: number; pngPath: string; width: number; height: number }[]) {
    vi.mocked(convertPptxToPdf).mockResolvedValueOnce({ pdfPath: "/fake/does-not-matter.pdf" });
    vi.mocked(convertPdfToPngs).mockResolvedValueOnce(pages);
  }

  it("throws SlideCountMismatchError when the rasterized count differs from expectedSlideCount", async () => {
    await mockConversionSteps([
      { pageNumber: 1, pngPath: "/fake/slide-1.png", width: 1920, height: 1080 },
      { pageNumber: 2, pngPath: "/fake/slide-2.png", width: 1920, height: 1080 },
    ]);
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      await expect(rasterizePptx(pptxPath, workspace, { expectedSlideCount: 3 })).rejects.toThrow(
        SlideCountMismatchError,
      );
    });
  });

  it("throws SlideCountMismatchError when page numbers have a gap, even if the count matches", async () => {
    await mockConversionSteps([
      { pageNumber: 1, pngPath: "/fake/slide-1.png", width: 1920, height: 1080 },
      // Pages 1 and 3 present, 2 missing - same length as a correct
      // 2-page result, so only gap-detection (not count alone) catches
      // this.
      { pageNumber: 3, pngPath: "/fake/slide-3.png", width: 1920, height: 1080 },
    ]);
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      await expect(rasterizePptx(pptxPath, workspace)).rejects.toThrow(SlideCountMismatchError);
    });
  });

  it("throws SlideCountMismatchError when a page number is duplicated", async () => {
    await mockConversionSteps([
      { pageNumber: 1, pngPath: "/fake/slide-1.png", width: 1920, height: 1080 },
      { pageNumber: 1, pngPath: "/fake/slide-1-dup.png", width: 1920, height: 1080 },
      { pageNumber: 2, pngPath: "/fake/slide-2.png", width: 1920, height: 1080 },
    ]);
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      await expect(rasterizePptx(pptxPath, workspace)).rejects.toThrow(SlideCountMismatchError);
    });
  });

  it("succeeds and returns slides in ascending order when the conversion step returns them out of order", async () => {
    // Regression test: rasterizePptx() itself MUST guarantee ascending
    // order in its own returned `slides` array, independent of what
    // order the (mocked here) lower-level conversion step returns pages
    // in - see rasterizePptx.ts's own `orderedPages` sort, added as a
    // production fix after this exact scenario (deliberately unordered
    // mock input) surfaced that the orchestration function was
    // previously trusting convertPdfToPngs's own internal sort instead
    // of independently guaranteeing it.
    await mockConversionSteps([
      { pageNumber: 2, pngPath: "/fake/slide-2.png", width: 1920, height: 1080 },
      { pageNumber: 1, pngPath: "/fake/slide-1.png", width: 1920, height: 1080 },
    ]);
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      const result = await rasterizePptx(pptxPath, workspace, { expectedSlideCount: 2 });
      expect(result.slideCount).toBe(2);
      expect(result.slides.map((s) => s.slideIndex)).toEqual([1, 2]);
    });
  });

  it("succeeds and returns slides in ascending order for an unordered 10+ slide mock (1,2,10,11,12 ...)", async () => {
    const unordered = [12, 1, 11, 2, 10, 3, 9, 4, 8, 5, 7, 6].map((pageNumber) => ({
      pageNumber,
      pngPath: `/fake/slide-${pageNumber}.png`,
      width: 1920,
      height: 1080,
    }));
    await mockConversionSteps(unordered);
    await withTempWorkspace(async (workspace) => {
      const pptxPath = workspace.resolve("input.pptx");
      await writeFile(pptxPath, Buffer.from("PK\x03\x04fake zip bytes"));
      const result = await rasterizePptx(pptxPath, workspace, { expectedSlideCount: 12 });
      expect(result.slideCount).toBe(12);
      expect(result.slides.map((s) => s.slideIndex)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    });
  });
});
