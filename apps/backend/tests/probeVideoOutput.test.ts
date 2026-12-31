import { describe, expect, it, vi, afterEach } from "vitest";
import {
  probeVideoOutput,
  parseFrameRate,
} from "../src/lib/video/probeVideoOutput";
import {
  MissingFfprobeForOutputCheckError,
  MalformedProbeOutputError,
  MissingVideoStreamError,
  MissingAudioStreamError,
  UnexpectedVideoCodecError,
  UnexpectedAudioCodecError,
  UnexpectedResolutionError,
  UnexpectedPixelFormatError,
  UnexpectedFrameRateError,
  InvalidOutputDurationError,
  DurationDivergenceTooLargeError,
} from "../src/lib/video/videoAssemblyErrors";
import { runProcess, ProcessSpawnError, type RunProcessResult } from "../src/lib/process/processRunner";

/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Unit tests for the real-ffprobe-
 * based output validator. MODULE-IDENTITY SAFETY: every production
 * module is imported exactly once, statically; only `runProcess` is
 * mocked, via a hoisted `vi.mock(...)` factory wrapping
 * `vi.importActual` - never `vi.resetModules()`/a dynamic re-import of an
 * already-statically-imported specifier (same discipline established in
 * the Task 15B.2 fix round and reused by every 15B.3/15B.4 test file).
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

function ffprobeResult(stdout: string, exitCode = 0): RunProcessResult {
  return {
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 5,
    pid: 999,
  };
}

function validOutputJson(overrides: Partial<Record<string, unknown>> = {}) {
  return JSON.stringify({
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1920,
        height: 1080,
        pix_fmt: "yuv420p",
        r_frame_rate: "30/1",
        duration: "12.400000",
      },
      { codec_type: "audio", codec_name: "aac", duration: "12.345000" },
    ],
    format: { duration: "12.400000" },
    ...overrides,
  });
}

describe("parseFrameRate", () => {
  it("parses a plain integer frame rate", () => {
    expect(parseFrameRate("30/1")).toBe(30);
  });
  it("parses a fractional frame rate", () => {
    expect(parseFrameRate("30000/1001")).toBeCloseTo(29.97, 2);
  });
  it("returns null for undefined", () => {
    expect(parseFrameRate(undefined)).toBeNull();
  });
  it("returns null for a malformed string", () => {
    expect(parseFrameRate("not-a-rate")).toBeNull();
  });
  it("returns null for a zero denominator", () => {
    expect(parseFrameRate("30/0")).toBeNull();
  });
});

describe("probeVideoOutput - success path", () => {
  it("returns every validated property for a correctly-encoded output", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson()));
    const result = await probeVideoOutput("/fake/output.mp4", { expectedDurationSeconds: 12.4 });
    expect(result).toEqual({
      videoCodec: "h264",
      audioCodec: "aac",
      width: 1920,
      height: 1080,
      pixFmt: "yuv420p",
      fps: 30,
      videoDurationSeconds: 12.4,
      audioDurationSeconds: 12.345,
      containerDurationSeconds: 12.4,
    });
  });
});

describe("probeVideoOutput - failure mapping", () => {
  it("maps ProcessSpawnError to MissingFfprobeForOutputCheckError", async () => {
    mockedRunProcess.mockRejectedValueOnce(new ProcessSpawnError("ENOENT", "ffprobe"));
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(MissingFfprobeForOutputCheckError);
  });

  it("maps a non-zero exit code to MalformedProbeOutputError", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult("", 1));
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(MalformedProbeOutputError);
  });

  it("maps non-JSON stdout to MalformedProbeOutputError", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult("not json{{{"));
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(MalformedProbeOutputError);
  });

  it("rejects output with no video stream", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(JSON.stringify({ streams: [{ codec_type: "audio", codec_name: "aac", duration: "5" }] })),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(MissingVideoStreamError);
  });

  it("rejects output with no audio stream", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        JSON.stringify({
          streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", r_frame_rate: "30/1", duration: "5" }],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(MissingAudioStreamError);
  });

  it("rejects an unexpected video codec", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        validOutputJson({
          streams: [
            { codec_type: "video", codec_name: "vp9", width: 1920, height: 1080, pix_fmt: "yuv420p", r_frame_rate: "30/1", duration: "12.4" },
            { codec_type: "audio", codec_name: "aac", duration: "12.345" },
          ],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(UnexpectedVideoCodecError);
  });

  it("rejects an unexpected audio codec", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        validOutputJson({
          streams: [
            { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", r_frame_rate: "30/1", duration: "12.4" },
            { codec_type: "audio", codec_name: "mp3", duration: "12.345" },
          ],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(UnexpectedAudioCodecError);
  });

  it("rejects the wrong resolution", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        validOutputJson({
          streams: [
            { codec_type: "video", codec_name: "h264", width: 1280, height: 720, pix_fmt: "yuv420p", r_frame_rate: "30/1", duration: "12.4" },
            { codec_type: "audio", codec_name: "aac", duration: "12.345" },
          ],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(UnexpectedResolutionError);
  });

  it("rejects the wrong pixel format", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        validOutputJson({
          streams: [
            { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv444p", r_frame_rate: "30/1", duration: "12.4" },
            { codec_type: "audio", codec_name: "aac", duration: "12.345" },
          ],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(UnexpectedPixelFormatError);
  });

  it("rejects the wrong frame rate", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        validOutputJson({
          streams: [
            { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", r_frame_rate: "25/1", duration: "12.4" },
            { codec_type: "audio", codec_name: "aac", duration: "12.345" },
          ],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(UnexpectedFrameRateError);
  });

  it("rejects a missing/invalid duration", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        validOutputJson({
          streams: [
            { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", r_frame_rate: "30/1" },
            { codec_type: "audio", codec_name: "aac", duration: "12.345" },
          ],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(InvalidOutputDurationError);
  });

  it("rejects when video/audio stream durations diverge beyond tolerance", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        validOutputJson({
          streams: [
            { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", r_frame_rate: "30/1", duration: "20" },
            { codec_type: "audio", codec_name: "aac", duration: "12.345" },
          ],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4")).rejects.toThrow(DurationDivergenceTooLargeError);
  });

  it("rejects when the container duration diverges from the expected narration duration beyond tolerance", async () => {
    mockedRunProcess.mockResolvedValueOnce(ffprobeResult(validOutputJson({ format: { duration: "20.0" } })));
    await expect(probeVideoOutput("/fake/output.mp4", { expectedDurationSeconds: 12.4 })).rejects.toThrow(
      DurationDivergenceTooLargeError,
    );
  });

  it("accepts a small divergence within the default 0.5s tolerance (AAC priming/container rounding)", async () => {
    mockedRunProcess.mockResolvedValueOnce(
      ffprobeResult(
        validOutputJson({
          streams: [
            { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p", r_frame_rate: "30/1", duration: "12.4" },
            { codec_type: "audio", codec_name: "aac", duration: "12.37" },
          ],
        }),
      ),
    );
    await expect(probeVideoOutput("/fake/output.mp4", { expectedDurationSeconds: 12.4 })).resolves.toBeDefined();
  });
});
