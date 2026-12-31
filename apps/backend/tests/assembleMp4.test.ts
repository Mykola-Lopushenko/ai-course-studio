import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtemp, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withTempWorkspace } from "../src/lib/video/tempWorkspace";
import { computeSlideTimingPlan } from "../src/lib/video/slideTimingPlan";
import {
  assembleMp4,
  assembleAndValidateMp4,
  buildFfmpegArgs,
  isFpsModeUnsupportedError,
  FPS_SYNC_MODERN_ARGS,
  FPS_SYNC_LEGACY_ARGS,
} from "../src/lib/video/assembleMp4";
import type { SlideImageInput } from "../src/lib/video/ffmpegConcat";
import {
  EmptySlideListError,
  DuplicateSlideIndexError,
  MissingSlideImageError,
  InvalidSlideImageDimensionsError,
  TimingPlanSlideMismatchError,
  AudioSourceUnavailableError,
  AudioDurationMismatchError,
  MissingFfmpegError,
  FfmpegTimeoutError,
  FfmpegProcessFailedError,
  VideoAssemblyCancelledError,
  OutputMissingError,
} from "../src/lib/video/videoAssemblyErrors";
import {
  runProcess,
  ProcessSpawnError,
  ProcessTimeoutError,
  ProcessAbortedError,
  type RunProcessResult,
} from "../src/lib/process/processRunner";
import { readPngDimensions } from "../src/lib/video/pngDimensions";
import { probeAudioDurationSeconds } from "../src/lib/video/probeAudioDuration";
import { probeVideoOutput } from "../src/lib/video/probeVideoOutput";

/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Unit tests for the orchestration
 * layer. MODULE-IDENTITY SAFETY: every production module is imported
 * EXACTLY ONCE, statically; mocking uses only hoisted `vi.mock(...)`
 * factories wrapping `vi.importActual`, cleared with `vi.clearAllMocks()`
 * only - the same discipline every 15B.2/15B.3 test file in this repo
 * uses, and this task's own explicit instruction to avoid the Task 15B.2
 * module-identity bug.
 *
 * `readPngDimensions` and `probeAudioDurationSeconds` are mocked here
 * (they each already have their own independent, dedicated test
 * coverage - rasterizePptx.test.ts and probeAudioDuration.test.ts
 * respectively) so these tests can use tiny placeholder files on disk
 * (real `stat`/existence checks) without needing to construct full
 * 1920x1080 real PNGs or real audio media for every scenario. Real
 * ffmpeg invocation is exercised separately in
 * assembleMp4.integration.test.ts.
 */

vi.mock("../src/lib/process/processRunner", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/process/processRunner")>(
    "../src/lib/process/processRunner",
  );
  return { ...actual, runProcess: vi.fn(actual.runProcess) };
});

vi.mock("../src/lib/video/pngDimensions", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/video/pngDimensions")>(
    "../src/lib/video/pngDimensions",
  );
  return { ...actual, readPngDimensions: vi.fn(actual.readPngDimensions) };
});

vi.mock("../src/lib/video/probeAudioDuration", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/video/probeAudioDuration")>(
    "../src/lib/video/probeAudioDuration",
  );
  return { ...actual, probeAudioDurationSeconds: vi.fn(actual.probeAudioDurationSeconds) };
});

vi.mock("../src/lib/video/probeVideoOutput", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/video/probeVideoOutput")>(
    "../src/lib/video/probeVideoOutput",
  );
  return { ...actual, probeVideoOutput: vi.fn(actual.probeVideoOutput) };
});

afterEach(() => {
  vi.clearAllMocks();
});

const mockedRunProcess = vi.mocked(runProcess);
const mockedReadPngDimensions = vi.mocked(readPngDimensions);
const mockedProbeAudioDuration = vi.mocked(probeAudioDurationSeconds);
const mockedProbeVideoOutput = vi.mocked(probeVideoOutput);

function ffmpegSuccessResult(): RunProcessResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 10,
    pid: 123,
  };
}

/**
 * Production code passes ffmpeg its output path as a `file:`-prefixed
 * URL (see ffmpegConcat.ts's `toFfmpegFileUrl` - fixes a real Windows
 * bug where ffmpeg misread a drive-letter colon as a protocol scheme).
 * A few of this file's mocks simulate ffmpeg actually writing its
 * output by reading that same argument back out of the captured call -
 * this strips the `file:` scheme back off first, so the mock writes to
 * the real filesystem path Node's own `fs` APIs expect, rather than
 * literally trying to open a path like `file:C:\\Users\\...\\out.mp4`
 * (which is exactly the real failure this fixes - three unit tests hit
 * `ENOENT` on Windows because the mock passed the raw `file:`-prefixed
 * argument straight to `writeFile`). This is a TEST-ONLY fix: it never
 * changes what argument ffmpeg itself receives on the real command
 * line, only how the mock locates the real file to simulate writing.
 */
function fsPathFromFfmpegArg(arg: string): string {
  return arg.startsWith("file:") ? arg.slice("file:".length) : arg;
}

let tmpDir: string;
async function placeholderFile(name: string, content = "placeholder"): Promise<string> {
  const filePath = path.join(tmpDir, name);
  await writeFile(filePath, content);
  return filePath;
}

describe("assembleMp4", () => {
  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  async function setup() {
    tmpDir = await mkdtemp(path.join(tmpdir(), "assemble-mp4-test-"));
  }

  describe("input validation", () => {
    it("rejects an empty slide list", async () => {
      await setup();
      await withTempWorkspace(async (workspace) => {
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4([], plan, "/fake/audio.mp3", workspace)).rejects.toThrow(EmptySlideListError);
      });
    });

    it("rejects a duplicate slide index", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [
          { slideIndex: 1, imagePath: img },
          { slideIndex: 1, imagePath: img },
        ];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4(slides, plan, "/fake/audio.mp3", workspace)).rejects.toThrow(
          DuplicateSlideIndexError,
        );
      });
    });

    it("rejects a slide whose image file is missing", async () => {
      await setup();
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: path.join(tmpDir, "does-not-exist.png") }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4(slides, plan, "/fake/audio.mp3", workspace)).rejects.toThrow(
          MissingSlideImageError,
        );
      });
    });

    it("rejects a slide image with incorrect dimensions", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      mockedReadPngDimensions.mockResolvedValueOnce({ width: 1280, height: 720 });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4(slides, plan, "/fake/audio.mp3", workspace)).rejects.toThrow(
          InvalidSlideImageDimensionsError,
        );
      });
    });

    it("rejects when the timing plan's slide indices do not match the provided slide images", async () => {
      await setup();
      const img1 = await placeholderFile("a.png");
      const img2 = await placeholderFile("b.png");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [
          { slideIndex: 1, imagePath: img1 },
          { slideIndex: 2, imagePath: img2 },
        ];
        // Timing plan only covers slide 1 - mismatched slide count.
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4(slides, plan, "/fake/audio.mp3", workspace)).rejects.toThrow(
          TimingPlanSlideMismatchError,
        );
      });
    });

    it("rejects an unreadable/missing audio source", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(
          assembleMp4(slides, plan, path.join(tmpDir, "no-audio-here.mp3"), workspace),
        ).rejects.toThrow(AudioSourceUnavailableError);
      });
    });

    it("rejects when the real measured audio duration diverges from the timing plan's audioDurationSeconds beyond tolerance", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(9.0); // plan says 5s
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4(slides, plan, audio, workspace)).rejects.toThrow(AudioDurationMismatchError);
      });
    });

    it("accepts a small audio duration divergence within the configured tolerance", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5.01); // plan says 5s, 10ms off
      mockedRunProcess.mockResolvedValueOnce(ffmpegSuccessResult());
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        // ffmpeg mock doesn't actually create the output file - stub stat
        // by writing it ourselves right before the call isn't possible,
        // so assert we got past audio validation to the ffmpeg stage by
        // checking the mock was invoked.
        // ffmpeg mock resolves but never actually writes an output file,
        // so the post-invocation existence check must still fail - this
        // confirms audio-duration validation PASSED (reached the ffmpeg
        // stage) without asserting anything about real ffmpeg behavior.
        await expect(assembleMp4(slides, plan, audio, workspace)).rejects.toThrow(OutputMissingError);
        expect(mockedRunProcess).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("FFmpeg invocation", () => {
    it("invokes ffmpeg with the documented codec/format/faststart arguments and no shell", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockImplementationOnce(async (opts) => {
        // Simulate ffmpeg actually producing the output file so the
        // post-invocation stat() check succeeds. The last argument is
        // the file: URL ffmpeg itself receives (see fsPathFromFfmpegArg's
        // own doc comment) - strip it back to a real fs path before
        // writing.
        const outputPath = fsPathFromFfmpegArg(opts.args[opts.args.length - 1]);
        await writeFile(outputPath, "fake mp4 bytes");
        return ffmpegSuccessResult();
      });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        const result = await assembleMp4(slides, plan, audio, workspace);
        expect(result.outputPath).toContain(".mp4");

        const callArgs = mockedRunProcess.mock.calls[0][0];
        expect(callArgs.executable).toBe("ffmpeg");
        expect(callArgs.args).toEqual(expect.arrayContaining(["-c:v", "libx264", "-pix_fmt", "yuv420p"]));
        expect(callArgs.args).toEqual(expect.arrayContaining(["-c:a", "aac"]));
        // CROSS-VERSION FFMPEG COMPATIBILITY (regression for the real
        // Windows 11 / FFmpeg 9.0.2 failure: "Unrecognized option
        // 'vsync'."): the modern -fps_mode flag is tried FIRST by
        // default, so a mock that simply succeeds on the first attempt
        // (as this one does) never reaches the legacy -vsync fallback -
        // see the dedicated "fps_mode/vsync compatibility" tests below
        // for the fallback path itself.
        expect(callArgs.args).toEqual(expect.arrayContaining(["-r", "30", "-fps_mode", "cfr"]));
        expect(callArgs.args).toEqual(expect.arrayContaining(["-movflags", "+faststart"]));
        expect(callArgs.args).toEqual(expect.arrayContaining(["-t"]));
        // No shell interpolation: args is a plain array, never a single
        // concatenated string.
        expect(Array.isArray(callArgs.args)).toBe(true);
        // REGRESSION (real Windows integration-test failure, root-caused
        // to ffmpeg misreading a drive-letter colon as a protocol
        // scheme - see ffmpegConcat.ts's own doc comment): both -i
        // arguments and the output path must be prefixed with the
        // file: scheme, never passed as a bare OS path.
        const iIndexes = callArgs.args.flatMap((a: string, idx: number) => (a === "-i" ? [idx] : []));
        expect(iIndexes.length).toBe(2);
        for (const idx of iIndexes) {
          expect(callArgs.args[idx + 1].startsWith("file:")).toBe(true);
        }
        const lastArg = callArgs.args[callArgs.args.length - 1];
        expect(lastArg.startsWith("file:")).toBe(true);
      });
    });

    it("maps ProcessSpawnError to MissingFfmpegError", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockRejectedValueOnce(new ProcessSpawnError("ENOENT", "ffmpeg"));
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4(slides, plan, audio, workspace)).rejects.toThrow(MissingFfmpegError);
      });
    });

    it("maps ProcessTimeoutError to FfmpegTimeoutError", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockRejectedValueOnce(
        new ProcessTimeoutError(
          "timed out",
          { stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, durationMs: 1, pid: 1 },
          600000,
        ),
      );
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4(slides, plan, audio, workspace)).rejects.toThrow(FfmpegTimeoutError);
      });
    });

    it("maps ProcessAbortedError to VideoAssemblyCancelledError", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockRejectedValueOnce(
        new ProcessAbortedError("aborted", {
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          durationMs: 1,
          pid: 1,
        }),
      );
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleMp4(slides, plan, audio, workspace)).rejects.toThrow(VideoAssemblyCancelledError);
      });
    });

    it("maps a non-zero ffmpeg exit (that still resolves, not rejects) to FfmpegProcessFailedError, with the real exit code and stderr preserved as actionable diagnostics", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      // runProcess resolving with a non-zero exit code never throws on its
      // own (interpreting exit codes is the caller's job, per
      // processRunner's own contract). Before this task's own Windows-
      // integration-failure follow-up, assembleMp4 ignored this entirely
      // and fell through to a generic, contentless OutputMissingError -
      // this test asserts BOTH the specific error class AND that its
      // diagnostics actually carry the real exit code and stderr (which
      // also proves the exit-code check runs BEFORE the output-file
      // stat() check - a run that fell through to the stat() check
      // instead would surface OutputMissingError, not
      // FfmpegProcessFailedError, and this assertion would fail).
      //
      // Exactly ONE call to assembleMp4 is made in this test - each
      // *Once mock (mockedProbeAudioDuration/mockedRunProcess) is only
      // good for a single invocation; calling assembleMp4 a second time
      // in the same test would silently fall through to the REAL,
      // unmocked probeAudioDurationSeconds/runProcess implementations
      // (platform-dependent, and exactly what caused real Windows CI
      // failures - see this task's own Windows regression-fix round).
      mockedRunProcess.mockResolvedValueOnce({
        ...ffmpegSuccessResult(),
        exitCode: 1,
        stderr: "[concat] Impossible to open 'file:/bad/path.png'",
      });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        let caught: unknown;
        try {
          await assembleMp4(slides, plan, audio, workspace);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(FfmpegProcessFailedError);
        const diagnostics = (caught as FfmpegProcessFailedError).diagnostics ?? "";
        expect(diagnostics).toContain("exited with code 1");
        expect(diagnostics).toContain("Impossible to open");
      });
    });
  });

  describe("fps_mode/vsync cross-version compatibility", () => {
    // REGRESSION COVERAGE for the real Windows 11 / FFmpeg 9.0.2 failure:
    // "Unrecognized option 'vsync'. Error splitting the argument list:
    // Option not found." FFmpeg 9.x removed -vsync entirely; this
    // sandbox's own FFmpeg 4.4.2 predates -fps_mode and rejects IT
    // instead (confirmed directly against the real binary - see
    // assembleMp4.ts's FPS_SYNC_MODERN_ARGS doc comment and this task's
    // own real-media verification). assembleMp4 tries the modern
    // -fps_mode flag first and falls back to -vsync with exactly one
    // retry, ONLY when ffmpeg's own stderr says fps_mode itself was the
    // problem - these tests exercise that decision at the mock level
    // (the real retry sequence is additionally verified against real
    // ffmpeg in this task's own real-media regression harness, not just
    // here).

    it("isFpsModeUnsupportedError recognizes the exact real-world FFmpeg 9.0.2 failure text", () => {
      expect(
        isFpsModeUnsupportedError("Unrecognized option 'fps_mode'.\nError splitting the argument list: Option not found"),
      ).toBe(true);
    });

    it("isFpsModeUnsupportedError is case-insensitive", () => {
      expect(isFpsModeUnsupportedError("unrecognized OPTION 'FPS_MODE'.")).toBe(true);
    });

    it("isFpsModeUnsupportedError returns false for an unrelated failure, even with a non-zero exit", () => {
      expect(isFpsModeUnsupportedError("[concat] Impossible to open 'file:/bad/path.png'")).toBe(false);
      expect(isFpsModeUnsupportedError("Unrecognized option 'vsync'.")).toBe(false);
    });

    it("isFpsModeUnsupportedError returns false for empty stderr", () => {
      expect(isFpsModeUnsupportedError("")).toBe(false);
    });

    it("tries -fps_mode first and never retries when it succeeds", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockImplementationOnce(async (opts) => {
        const outputPath = fsPathFromFfmpegArg(opts.args[opts.args.length - 1]);
        await writeFile(outputPath, "fake mp4 bytes");
        return ffmpegSuccessResult();
      });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await assembleMp4(slides, plan, audio, workspace);
        expect(mockedRunProcess).toHaveBeenCalledTimes(1);
        expect(mockedRunProcess.mock.calls[0][0].args).toEqual(expect.arrayContaining(FPS_SYNC_MODERN_ARGS));
      });
    });

    it("retries exactly once with -vsync cfr when ffmpeg rejects -fps_mode as an unrecognized option, and succeeds", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      // First attempt (-fps_mode): real FFmpeg 4.4.2's exact rejection text.
      mockedRunProcess.mockResolvedValueOnce({
        ...ffmpegSuccessResult(),
        exitCode: 1,
        stderr: "Unrecognized option 'fps_mode'.\nError splitting the argument list: Option not found",
      });
      // Second attempt (-vsync fallback): succeeds and writes the output.
      mockedRunProcess.mockImplementationOnce(async (opts) => {
        const outputPath = fsPathFromFfmpegArg(opts.args[opts.args.length - 1]);
        await writeFile(outputPath, "fake mp4 bytes");
        return ffmpegSuccessResult();
      });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        const result = await assembleMp4(slides, plan, audio, workspace);
        expect(result.outputPath).toContain(".mp4");
        expect(mockedRunProcess).toHaveBeenCalledTimes(2);
        expect(mockedRunProcess.mock.calls[0][0].args).toEqual(expect.arrayContaining(FPS_SYNC_MODERN_ARGS));
        expect(mockedRunProcess.mock.calls[1][0].args).toEqual(expect.arrayContaining(FPS_SYNC_LEGACY_ARGS));
        expect(mockedRunProcess.mock.calls[1][0].args).not.toEqual(expect.arrayContaining(FPS_SYNC_MODERN_ARGS));
      });
    });

    it("does not retry, and surfaces the real failure, when ffmpeg fails for a reason unrelated to fps_mode", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockResolvedValueOnce({
        ...ffmpegSuccessResult(),
        exitCode: 1,
        stderr: "[concat] Impossible to open 'file:/bad/path.png'",
      });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        let caught: unknown;
        try {
          await assembleMp4(slides, plan, audio, workspace);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(FfmpegProcessFailedError);
        // Exactly one attempt - a genuinely unrelated failure is never
        // retried, so it is never masked or double-reported.
        expect(mockedRunProcess).toHaveBeenCalledTimes(1);
        const diagnostics = (caught as FfmpegProcessFailedError).diagnostics ?? "";
        expect(diagnostics).toContain("Impossible to open");
      });
    });

    it("surfaces the fallback attempt's own diagnostics (not the first attempt's) if the -vsync retry also fails", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockResolvedValueOnce({
        ...ffmpegSuccessResult(),
        exitCode: 1,
        stderr: "Unrecognized option 'fps_mode'.",
      });
      mockedRunProcess.mockResolvedValueOnce({
        ...ffmpegSuccessResult(),
        exitCode: 1,
        stderr: "a genuinely different real encoding failure on the fallback attempt",
      });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        let caught: unknown;
        try {
          await assembleMp4(slides, plan, audio, workspace);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(FfmpegProcessFailedError);
        expect(mockedRunProcess).toHaveBeenCalledTimes(2);
        const diagnostics = (caught as FfmpegProcessFailedError).diagnostics ?? "";
        expect(diagnostics).toContain("a genuinely different real encoding failure on the fallback attempt");
        expect(diagnostics).not.toContain("Unrecognized option 'fps_mode'");
      });
    });
  });

  describe("buildFfmpegArgs", () => {
    it("places -t immediately before the output file and uses the exact target duration", () => {
      const args = buildFfmpegArgs("/tmp/concat.txt", "/tmp/audio.mp3", 30, 12.366667, "/tmp/out.mp4");
      const tIndex = args.indexOf("-t");
      expect(tIndex).toBeGreaterThan(-1);
      expect(args[tIndex + 1]).toBe("12.366667");
    });

    it("never produces a single concatenated shell string (array-only arguments)", () => {
      const args = buildFfmpegArgs("/tmp/a b/concat.txt", "/tmp/a b/audio.mp3", 30, 5, "/tmp/a b/out.mp4");
      expect(Array.isArray(args)).toBe(true);
      for (const a of args) {
        expect(typeof a).toBe("string");
      }
    });

    it("prefixes both -i inputs and the output path with the file: scheme (regression for the real Windows integration-test failure: ffmpeg misreading a drive-letter colon as a protocol scheme)", () => {
      const args = buildFfmpegArgs("/tmp/concat.txt", "/tmp/audio.mp3", 30, 5, "/tmp/out.mp4");
      const iIndexes = args.flatMap((a, idx) => (a === "-i" ? [idx] : []));
      expect(iIndexes).toHaveLength(2);
      for (const idx of iIndexes) {
        expect(args[idx + 1]).toMatch(/^file:/);
      }
      expect(args[args.length - 1]).toMatch(/^file:/);
      expect(args[args.length - 1]).toBe(`file:${path.resolve("/tmp/out.mp4")}`);
    });

    it("defaults to the modern -fps_mode cfr flag when no fpsSyncArgs override is given", () => {
      const args = buildFfmpegArgs("/tmp/concat.txt", "/tmp/audio.mp3", 30, 5, "/tmp/out.mp4");
      expect(args).toEqual(expect.arrayContaining(["-r", "30", "-fps_mode", "cfr"]));
      expect(args).not.toEqual(expect.arrayContaining(["-vsync"]));
    });

    it("uses the legacy -vsync cfr flag when FPS_SYNC_LEGACY_ARGS is passed explicitly (regression for the real Windows FFmpeg 9.0.2 failure: Unrecognized option vsync)", () => {
      const args = buildFfmpegArgs("/tmp/concat.txt", "/tmp/audio.mp3", 30, 5, "/tmp/out.mp4", FPS_SYNC_LEGACY_ARGS);
      expect(args).toEqual(expect.arrayContaining(["-r", "30", "-vsync", "cfr"]));
      expect(args).not.toEqual(expect.arrayContaining(["-fps_mode"]));
    });
  });

  describe("cleanup", () => {
    it("the output file no longer exists after the caller's workspace is torn down", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      let outputPath = "";
      mockedRunProcess.mockImplementationOnce(async (opts) => {
        // See fsPathFromFfmpegArg's own doc comment: the raw argument is
        // a file: URL, not a bare fs path.
        outputPath = fsPathFromFfmpegArg(opts.args[opts.args.length - 1]);
        await writeFile(outputPath, "fake mp4 bytes");
        return ffmpegSuccessResult();
      });
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        const result = await assembleMp4(slides, plan, audio, workspace);
        expect(result.outputPath).toBe(outputPath);
        await expect(stat(outputPath)).resolves.toBeDefined();
      });
      await expect(stat(outputPath)).rejects.toThrow();
    });

    it("on ffmpeg failure, nothing is left referencing a never-produced output (caller's workspace still cleans up normally)", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockRejectedValueOnce(new ProcessSpawnError("ENOENT", "ffmpeg"));
      let workspaceRoot = "";
      await expect(
        withTempWorkspace(async (workspace) => {
          workspaceRoot = workspace.root;
          const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
          const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
          await assembleMp4(slides, plan, audio, workspace);
        }),
      ).rejects.toThrow(MissingFfmpegError);
      await expect(stat(workspaceRoot)).rejects.toThrow();
    });
  });

  describe("assembleAndValidateMp4", () => {
    it("calls probeVideoOutput with the plan's audioDurationSeconds as the expected duration, and surfaces a probe failure", async () => {
      await setup();
      const img = await placeholderFile("a.png");
      const audio = await placeholderFile("audio.mp3");
      mockedReadPngDimensions.mockResolvedValue({ width: 1920, height: 1080 });
      mockedProbeAudioDuration.mockResolvedValueOnce(5);
      mockedRunProcess.mockImplementationOnce(async (opts) => {
        // See fsPathFromFfmpegArg's own doc comment: the raw argument is
        // a file: URL, not a bare fs path.
        const outputPath = fsPathFromFfmpegArg(opts.args[opts.args.length - 1]);
        await writeFile(outputPath, "fake mp4 bytes");
        return ffmpegSuccessResult();
      });
      mockedProbeVideoOutput.mockRejectedValueOnce(new Error("boom - simulated probe failure"));
      await withTempWorkspace(async (workspace) => {
        const slides: SlideImageInput[] = [{ slideIndex: 1, imagePath: img }];
        const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 5);
        await expect(assembleAndValidateMp4(slides, plan, audio, workspace)).rejects.toThrow(
          "boom - simulated probe failure",
        );
        expect(mockedProbeVideoOutput).toHaveBeenCalledTimes(1);
        const [, probeOptions] = mockedProbeVideoOutput.mock.calls[0];
        expect(probeOptions?.expectedDurationSeconds).toBe(5);
      });
    });
  });
});
