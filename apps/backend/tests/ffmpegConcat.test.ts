import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  escapeConcatPath,
  buildConcatFileContent,
  writeConcatFile,
  toFfmpegFileUrl,
  type SlideImageInput,
} from "../src/lib/video/ffmpegConcat";
import type { FrameAllocationPlan } from "../src/lib/video/frameAllocation";

/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Unit tests for the concat
 * demuxer input-list builder: escaping, ordering, and the documented
 * final-duration workaround. Pure string/file-content tests - no
 * subprocess, no mocking.
 *
 * CROSS-PLATFORM TEST-FIXTURE POLICY (fixed after a real Windows test
 * run surfaced hardcoded POSIX-path expectations failing on Windows -
 * see this task's own Windows regression-fix round): `toFfmpegFileUrl`
 * calls the platform's own `path.resolve`, which is CORRECT production
 * behavior (Windows should resolve Windows-style, POSIX should resolve
 * POSIX-style) - the bug was in these TESTS assuming `path.resolve`
 * always behaves like POSIX. Every test below that needs an absolute
 * path now computes its expectation via the same, actual `path.resolve`
 * this test run's OS provides (through the `fileLine`/`fileUrl` helpers
 * below, which independently reimplement the file:-prefixing and
 * escaping logic rather than calling the production functions to build
 * their own oracle), so the test is equally meaningful and equally
 * strict on both platforms. Separately, a few tests use `path.win32`/
 * `path.posix` explicitly to pin down deterministic, OS-independent
 * fixtures for drive-letter and POSIX-style inputs specifically, per
 * this task's own instruction to use those namespaces "where
 * necessary" - those tests exercise the same escaping logic on both
 * platforms regardless of which OS is actually running the suite.
 */

function fa(entries: { slideIndex: number; frameCount: number }[], fps = 30): FrameAllocationPlan {
  let cursor = 0;
  const slides = entries.map((e) => {
    const startFrame = cursor;
    cursor += e.frameCount;
    return { slideIndex: e.slideIndex, startFrame, endFrame: cursor, frameCount: e.frameCount };
  });
  return { fps, totalFrames: cursor, slides };
}

/** Independently reimplements the concat-demuxer escaping convention
 * (single-quote wrap, `'\''` for an embedded quote) - deliberately NOT
 * calling `escapeConcatPath` itself, so these tests still catch a
 * regression in that function rather than just restating it. */
function manualEscape(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Builds the expected `file 'file:<resolved-path>'` line for `rawPath`
 * using THIS test run's actual, platform-native `path.resolve` - the
 * same resolution `toFfmpegFileUrl` performs in production - so the
 * expectation is correct on whichever OS the suite is actually running
 * on, never a hardcoded POSIX assumption. */
function fileLine(rawPath: string): string {
  return `file ${manualEscape(`file:${path.resolve(rawPath)}`)}`;
}

describe("escapeConcatPath", () => {
  it("wraps a plain path in single quotes", () => {
    expect(escapeConcatPath("/tmp/plain.png")).toBe("'/tmp/plain.png'");
  });

  it("leaves a path containing spaces intact inside the quotes", () => {
    expect(escapeConcatPath("/tmp/with space.png")).toBe("'/tmp/with space.png'");
  });

  it("escapes an embedded single quote per the concat-demuxer convention", () => {
    expect(escapeConcatPath("/tmp/it's.png")).toBe("'/tmp/it'\\''s.png'");
  });

  it("escapes multiple embedded single quotes", () => {
    expect(escapeConcatPath("/tmp/it's a 'test'.png")).toBe("'/tmp/it'\\''s a '\\''test'\\''.png'");
  });

  it("quotes a Windows-style backslash path without misinterpreting the backslashes", () => {
    expect(escapeConcatPath("C:\\Users\\dev\\slide.png")).toBe("'C:\\Users\\dev\\slide.png'");
  });

  it("escapes a Windows-style absolute path with an embedded apostrophe deterministically, regardless of host OS (explicit path.win32 fixture)", () => {
    // escapeConcatPath performs no path resolution of its own - it only
    // quotes/escapes whatever string it is given - so path.win32 is used
    // here purely to construct a deterministic, realistic Windows-style
    // input that is identical no matter which OS runs this test.
    const winPath = path.win32.join("C:\\Users\\dev", "fixture dir", "slide red's test.png");
    expect(winPath).toBe("C:\\Users\\dev\\fixture dir\\slide red's test.png");
    expect(escapeConcatPath(winPath)).toBe("'C:\\Users\\dev\\fixture dir\\slide red'\\''s test.png'");
  });

  it("escapes a POSIX-style absolute path with an embedded apostrophe deterministically, regardless of host OS (explicit path.posix fixture)", () => {
    const posixPath = path.posix.join("/tmp", "fixture dir", "slide red's test.png");
    expect(posixPath).toBe("/tmp/fixture dir/slide red's test.png");
    expect(escapeConcatPath(posixPath)).toBe("'/tmp/fixture dir/slide red'\\''s test.png'");
  });
});

/**
 * REGRESSION COVERAGE for the Windows integration-test failure
 * (`OutputMissingError`, root-caused to FFmpeg's generic URL-opening
 * logic misreading a drive-letter colon, e.g. `C:\...`, as a protocol
 * scheme - reproduced directly against a real `ffmpeg` binary, which
 * failed with "Protocol not found / Did you mean file:<path>?"). The
 * fix is to always prefix every path handed to `ffmpeg` with the
 * `file:` protocol scheme, via `toFfmpegFileUrl`.
 */
describe("toFfmpegFileUrl", () => {
  it("prefixes an absolute path with the file: scheme, using this platform's own path resolution", () => {
    // Deliberately NOT a hardcoded "file:/tmp/plain.png" - on Windows,
    // path.resolve("/tmp/plain.png") resolves against the current
    // drive (e.g. "C:\tmp\plain.png"), which is correct production
    // behavior, not a bug; this computes the same expectation
    // dynamically so the test is meaningful on every platform.
    expect(toFfmpegFileUrl("/tmp/plain.png")).toBe(`file:${path.resolve("/tmp/plain.png")}`);
  });

  it("resolves a relative path to absolute before prefixing", () => {
    const result = toFfmpegFileUrl("relative.png");
    expect(result.startsWith("file:")).toBe(true);
    expect(result.slice("file:".length)).toBe(path.resolve("relative.png"));
  });

  it("preserves a Windows-style drive-letter path verbatim after the prefix, without reinterpreting its colon or backslashes", () => {
    // path.resolve() on whichever OS runs this test performs that OS's
    // own, correct resolution; this only asserts that toFfmpegFileUrl
    // adds exactly the file: prefix and nothing else.
    const winPath = "C:\\Users\\dev\\Projects\\slide.png";
    expect(toFfmpegFileUrl(winPath)).toBe(`file:${path.resolve(winPath)}`);
  });
});

describe("buildConcatFileContent", () => {
  it("builds the correct file/duration lines for two slides, converting frame counts back to seconds", () => {
    const slides: SlideImageInput[] = [
      { slideIndex: 1, imagePath: "/tmp/a.png" },
      { slideIndex: 2, imagePath: "/tmp/b.png" },
    ];
    const frameAllocation = fa([
      { slideIndex: 1, frameCount: 60 },
      { slideIndex: 2, frameCount: 30 },
    ]);
    const content = buildConcatFileContent(slides, frameAllocation);
    expect(content.trim().split("\n")).toEqual([
      fileLine("/tmp/a.png"),
      "duration 2.000000",
      fileLine("/tmp/b.png"),
      "duration 1.000000",
      fileLine("/tmp/b.png"),
    ]);
  });

  it("repeats the final slide's path once more with no duration directive (the documented concat-demuxer workaround)", () => {
    const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: "/tmp/only.png" }];
    const frameAllocation = fa([{ slideIndex: 1, frameCount: 45 }]);
    const content = buildConcatFileContent(slides, frameAllocation);
    const lines = content.trim().split("\n");
    expect(lines).toEqual([fileLine("/tmp/only.png"), "duration 1.500000", fileLine("/tmp/only.png")]);
  });

  it("handles 10+ slides, preserving order and producing one duration line per slide plus the final repeat", () => {
    const slides: SlideImageInput[] = Array.from({ length: 12 }, (_, i) => ({
      slideIndex: i + 1,
      imagePath: `/tmp/slide-${i + 1}.png`,
    }));
    const frameAllocation = fa(slides.map((s) => ({ slideIndex: s.slideIndex, frameCount: 10 })));
    const content = buildConcatFileContent(slides, frameAllocation);
    const lines = content.trim().split("\n");
    // 12 slides * 2 lines each + 1 final repeat line = 25 lines.
    expect(lines).toHaveLength(25);
    expect(lines[0]).toBe(fileLine("/tmp/slide-1.png"));
    expect(lines.at(-1)).toBe(fileLine("/tmp/slide-12.png"));
  });

  it("produces a path with embedded spaces and apostrophes correctly escaped in context", () => {
    const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: "/tmp/slide one's deck.png" }];
    const frameAllocation = fa([{ slideIndex: 1, frameCount: 30 }]);
    const content = buildConcatFileContent(slides, frameAllocation);
    expect(content).toContain(fileLine("/tmp/slide one's deck.png"));
  });

  it("throws when the slides array and frame allocation have a different length", () => {
    const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: "/tmp/a.png" }];
    const frameAllocation = fa([]);
    expect(() => buildConcatFileContent(slides, frameAllocation)).toThrow();
  });

  it("throws on a slide/frame-allocation order mismatch", () => {
    const slides: SlideImageInput[] = [{ slideIndex: 2, imagePath: "/tmp/b.png" }];
    const frameAllocation = fa([{ slideIndex: 1, frameCount: 10 }]);
    expect(() => buildConcatFileContent(slides, frameAllocation)).toThrow();
  });

  it("prefixes every slide path with the file: scheme, defeating FFmpeg's drive-letter/protocol misdetection (regression for the real Windows integration-test failure)", () => {
    const winPath = "C:\\Users\\dev\\Projects\\fixture dir\\slide red's test.png";
    const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: winPath }];
    const frameAllocation = fa([{ slideIndex: 1, frameCount: 30 }]);
    const content = buildConcatFileContent(slides, frameAllocation);
    expect(content).toContain(fileLine(winPath));
    // The resolved URL must still begin with "file:" immediately
    // followed by the drive letter - never with a bare drive letter
    // that FFmpeg's generic URL parser could mistake for a protocol
    // scheme on its own.
    expect(toFfmpegFileUrl(winPath).startsWith("file:")).toBe(true);
  });

  it("is deterministic for identical input", () => {
    const slides: SlideImageInput[] = [
      { slideIndex: 1, imagePath: "/tmp/a.png" },
      { slideIndex: 2, imagePath: "/tmp/b.png" },
    ];
    const frameAllocation = fa([
      { slideIndex: 1, frameCount: 37 },
      { slideIndex: 2, frameCount: 41 },
    ]);
    expect(buildConcatFileContent(slides, frameAllocation)).toBe(buildConcatFileContent(slides, frameAllocation));
  });
});

describe("writeConcatFile", () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("writes the built content to the given path, readable back verbatim", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ffmpeg-concat-test-"));
    const destinationPath = path.join(dir, "concat.txt");
    const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: "/tmp/a.png" }];
    const frameAllocation = fa([{ slideIndex: 1, frameCount: 30 }]);
    await writeConcatFile(slides, frameAllocation, destinationPath);
    const written = await readFile(destinationPath, "utf-8");
    expect(written).toBe(buildConcatFileContent(slides, frameAllocation));
  });

  it("overwrites any existing content at destinationPath", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ffmpeg-concat-test-"));
    const destinationPath = path.join(dir, "concat.txt");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(destinationPath, "stale content that must be replaced", "utf-8");
    const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: "/tmp/a.png" }];
    const frameAllocation = fa([{ slideIndex: 1, frameCount: 15 }]);
    await writeConcatFile(slides, frameAllocation, destinationPath);
    const written = await readFile(destinationPath, "utf-8");
    expect(written).not.toContain("stale content");
    expect(written).toContain(fileLine("/tmp/a.png"));
  });
});
