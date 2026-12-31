import { describe, expect, it, vi, afterEach } from "vitest";
import { Readable } from "node:stream";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { withTempWorkspace } from "../src/lib/video/tempWorkspace";
import {
  extractAudioDurationSeconds,
  probeAudioDurationSeconds,
  probeStoredAudioDuration,
} from "../src/lib/video/probeAudioDuration";
import {
  MissingFfprobeError,
  FfprobeTimeoutError,
  FfprobeProcessFailedError,
  MalformedFfprobeOutputError,
  InvalidAudioDurationError,
  AudioProbeCancelledError,
} from "../src/lib/video/audioProbeErrors";
import {
  runProcess,
  ProcessSpawnError,
  ProcessTimeoutError,
  ProcessAbortedError,
  type RunProcessResult,
} from "../src/lib/process/processRunner";

/**
 * TASK 15B.3 (Slide Timing & Audio Alignment). Unit tests for the
 * ffprobe-based real audio-duration prober.
 *
 * MODULE-IDENTITY SAFETY (same discipline as rasterizePptx.test.ts's own
 * doc comment, and this task's own explicit instruction #11: "do not mix
 * static error-class imports with vi.resetModules() and dynamically
 * reimported modules in a way that breaks instanceof"): every production
 * module this file touches (`processRunner`, `probeAudioDuration`,
 * `audioProbeErrors`, `tempWorkspace`) is imported EXACTLY ONCE,
 * statically, at the top of this file. Only `runProcess` is mocked, via
 * a hoisted `vi.mock(...)` factory wrapping `vi.importActual` - never
 * `vi.doMock`/`vi.resetModules()`/a dynamic re-import of an
 * already-statically-imported specifier. Per-test behavior is configured
 * with `mockResolvedValueOnce`/`mockRejectedValueOnce` and cleared with
 * `vi.clearAllMocks()` only.
 */

vi.mock("../src/lib/process/processRunner", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/process/processRunner")>(
    "../src/lib/process/processRunner",
  );
  return { ...actual, runProcess: vi.fn(actual.runProcess) };
});

afterEach(() => {
  vi.clearAllMocks();
});

const mockedRunProcess = vi.mocked(runProcess);

function ffprobeResult(stdout: string, exitCode = 0, stderr = ""): RunProcessResult {
  return {
    exitCode,
    signal: null,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 5,
    pid: 4242,
  };
}

function validOutputJson(durationSeconds: string): string {
  return JSON.stringify({
    streams: [{ codec_type: "audio", duration: durationSeconds }],
    format: { duration: durationSeconds },
  });
}

describe("extractAudioDurationSeconds", () => {
  it("prefers the audio stream's duration over the container duration", () => {
    const value = extractAudioDurationSeconds({
      streams: [{ codec_type: "audio", duration: "3.5" }],
      format: { duration: "99" },
    });
    expect(value).toBe(3.5);
  });

  it("falls back to the container duration when no audio stream duration is usable", () => {
    const value = extractAudioDurationSeconds({
      streams: [{ codec_type: "audio" }],
      format: { duration: "7.25" },
    });
    expect(value).toBe(7.25);
  });

  it("ignores a non-audio stream's duration and uses the container duration instead", () => {
    const value = extractAudioDurationSeconds({
      streams: [{ codec_type: "video", duration: "1000" }],
      format: { duration: "12" },
    });
    expect(value).toBe(12);
  });

  it("returns null when duration is missing everywhere", () => {
    expect(extractAudioDurationSeconds({ streams: [{ codec_type: "audio" }], format: {} })).toBeNull();
    expect(extractAudioDurationSeconds({})).toBeNull();
  });

  it("returns null for a zero duration", () => {
    expect(extractAudioDurationSeconds({ streams: [{ codec_type: "audio", duration: "0" }] })).toBeNull();
  });

  it("returns null for a negative duration", () => {
    expect(extractAudioDurationSeconds({ streams: [{ codec_type: "audio", duration: "-1.2" }] })).toBeNull();
  });

  it("returns null for a non-numeric duration string (ffprobe's own 'N/A')", () => {
    expect(extractAudioDurationSeconds({ streams: [{ codec_type: "audio", duration: "N/A" }] })).toBeNull();
  });

  it("falls back to format.duration when the stream's own value is 'N/A'", () => {
    expect(
      extractAudioDurationSeconds({
        streams: [{ codec_type: "audio", duration: "N/A" }],
        format: { duration: "5.5" },
      }),
    ).toBe(5.5);
  });
});

describe("probeAudioDurationSeconds - success paths", () => {
  it("returns the measured duration from valid ffprobe output", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson("3.422041")));
    const result = await probeAudioDurationSeconds("/fake/audio.mp3");
    expect(result).toBe(3.422041);
  });

  it("invokes ffprobe with the documented flags and a resolved absolute path (no shell interpolation)", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson("1.0")));
    await probeAudioDurationSeconds("relative/audio.mp3");
    expect(mockedRunProcess).toHaveBeenCalledTimes(1);
    const callArgs = mockedRunProcess.mock.calls[0][0];
    expect(callArgs.executable).toBe("ffprobe");
    expect(callArgs.args).toEqual(
      expect.arrayContaining(["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams"]),
    );
    // The path argument must be resolved to an ABSOLUTE path (never a
    // bare caller-supplied relative string handed to a shell), and must
    // never be passed as a single shell-interpolated string - it is one
    // argv array element, exactly as the array-based process runner
    // requires.
    const pathArg = callArgs.args[callArgs.args.length - 1];
    expect(path.isAbsolute(pathArg)).toBe(true);
    expect(pathArg.endsWith(path.join("relative", "audio.mp3"))).toBe(true);
  });

  it("respects a custom timeoutMs option", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson("1.0")));
    await probeAudioDurationSeconds("/fake/audio.mp3", { timeoutMs: 12345 });
    expect(mockedRunProcess.mock.calls[0][0].timeoutMs).toBe(12345);
  });
});

describe("probeAudioDurationSeconds - failure mapping", () => {
  it("maps ProcessSpawnError to MissingFfprobeError", async () => {
    mockedRunProcess.mockRejectedValueOnce(new ProcessSpawnError("ENOENT", "ffprobe"));
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(MissingFfprobeError);
  });

  it("maps ProcessTimeoutError to FfprobeTimeoutError", async () => {
    mockedRunProcess.mockRejectedValueOnce(
      new ProcessTimeoutError(
        "timed out",
        { stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, durationMs: 1, pid: 1 },
        30000,
      ),
    );
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(FfprobeTimeoutError);
  });

  it("maps ProcessAbortedError to AudioProbeCancelledError", async () => {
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
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(AudioProbeCancelledError);
  });

  it("maps a non-zero exit code to FfprobeProcessFailedError (process failure, not malformed output)", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult("", 1, "moov atom not found"));
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(FfprobeProcessFailedError);
  });

  it("maps malformed (non-JSON) stdout on a zero exit code to MalformedFfprobeOutputError", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult("not valid json {{{", 0));
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(MalformedFfprobeOutputError);
  });

  it("maps JSON that parses to a non-object (e.g. a bare number) to MalformedFfprobeOutputError", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult("42", 0));
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(MalformedFfprobeOutputError);
  });

  it("maps empty stdout on a zero exit code to MalformedFfprobeOutputError", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult("", 0));
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(MalformedFfprobeOutputError);
  });

  it("maps well-formed JSON with no usable duration anywhere to InvalidAudioDurationError", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(JSON.stringify({ streams: [], format: {} }), 0));
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(InvalidAudioDurationError);
  });

  it("maps a zero duration value to InvalidAudioDurationError (not accepted as valid)", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson("0")));
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(InvalidAudioDurationError);
  });

  it("maps a negative duration value to InvalidAudioDurationError", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson("-5")));
    await expect(probeAudioDurationSeconds("/fake/audio.mp3")).rejects.toThrow(InvalidAudioDurationError);
  });
});

describe("probeStoredAudioDuration - stream-based (StorageAdapter-shaped) probing", () => {
  it("writes the stream into the given workspace and probes the resulting file, then the workspace is still usable until cleanup", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson("2.75")));
    await withTempWorkspace(async (workspace) => {
      const stream = Readable.from([Buffer.from("fake audio bytes")]);
      const result = await probeStoredAudioDuration(stream, workspace);
      expect(result).toBe(2.75);
      // The probed path passed to ffprobe must be INSIDE this workspace,
      // never some other location - this is what "StorageAdapter-agnostic,
      // land on disk first" actually guarantees.
      const probedPath = mockedRunProcess.mock.calls[0][0].args.at(-1) as string;
      expect(probedPath.startsWith(workspace.root)).toBe(true);
    });
  });

  it("propagates a probing failure from the landed file (e.g. a corrupt/truncated stream) as the same typed error", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult("", 1, "invalid data"));
    await withTempWorkspace(async (workspace) => {
      const stream = Readable.from([Buffer.from("not real audio")]);
      await expect(probeStoredAudioDuration(stream, workspace)).rejects.toThrow(FfprobeProcessFailedError);
    });
  });

  it("the temporary file written from the stream is cleaned up once the workspace is torn down", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson("1.0")));
    let writtenPath = "";
    await withTempWorkspace(async (workspace) => {
      const stream = Readable.from([Buffer.from("fake audio bytes")]);
      await probeStoredAudioDuration(stream, workspace);
      writtenPath = mockedRunProcess.mock.calls[0][0].args.at(-1) as string;
      // Still present while the workspace is alive.
      await expect(readFile(writtenPath)).resolves.toBeInstanceOf(Buffer);
    });
    // Gone once withTempWorkspace's own finally-block cleanup has run -
    // the whole workspace directory (not just this one file) is removed.
    await expect(readFile(writtenPath)).rejects.toThrow();
  });
});
