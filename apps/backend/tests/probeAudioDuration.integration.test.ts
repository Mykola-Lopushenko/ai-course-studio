import { describe, expect, it } from "vitest";
import { createReadStream } from "node:fs";
import { writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { runProcess } from "../src/lib/process/processRunner";
import { checkVideoTool } from "../src/lib/video/binaryCheck";
import { withTempWorkspace } from "../src/lib/video/tempWorkspace";
import { probeAudioDurationSeconds, probeStoredAudioDuration } from "../src/lib/video/probeAudioDuration";
import { FfprobeProcessFailedError } from "../src/lib/video/audioProbeErrors";

/**
 * TASK 15B.3. MANDATORY real-media integration test: measures a REAL,
 * small, deterministic audio fixture with the REAL `ffprobe` binary - no
 * subprocess mocking anywhere in this file (mirrors
 * rasterizePptx.integration.test.ts's own real-media discipline). The
 * fixture itself is generated with real `ffmpeg` (a fixed-frequency sine
 * tone of an exact requested duration), so the "actual" duration this
 * test compares against is not hand-waved - it is the duration actually
 * requested of ffmpeg when the fixture was generated.
 *
 * If either `ffmpeg` (to generate the fixture) or `ffprobe` (the module
 * under test) is unavailable in the environment these tests run in,
 * every test below reports BLOCKED (an explicit `it.skip` plus a console
 * warning) rather than a false PASS - this task's own "If ffprobe is
 * unavailable, clearly report real-media integration as BLOCKED or
 * SKIPPED. Do not claim a mocked test proves real-media integration."
 */

const REQUESTED_DURATION_SECONDS = 3.37;
/** ffmpeg's own sine-tone duration is not bit-exact to the requested
 * value (encoder framing rounds to whole audio frames), and ffprobe's
 * own measurement of a real encoded file is the GENUINE value this test
 * is allowed to compare against - this tolerance is for ffmpeg's
 * generation rounding only, not for any approximation inside the module
 * under test itself (which must match ffprobe's own reported value
 * exactly - see the "matches real ffprobe exactly" test below). */
const GENERATION_TOLERANCE_SECONDS = 0.1;

async function checkFfmpegAndFfprobeAvailable(): Promise<{ available: boolean; diagnostic: string }> {
  const [ffmpegResult, ffprobeResult] = await Promise.all([checkVideoTool("ffmpeg"), checkVideoTool("ffprobe")]);
  return {
    available: ffmpegResult.available && ffprobeResult.available,
    diagnostic: `ffmpeg available=${ffmpegResult.available}, ffprobe available=${ffprobeResult.available}`,
  };
}

async function generateFixture(destinationPath: string): Promise<void> {
  // A synthetic 440Hz sine tone - no copyrighted/external media, fully
  // deterministic, and tiny (a few KB) to keep this test fast.
  await runProcess({
    executable: "ffmpeg",
    args: [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${REQUESTED_DURATION_SECONDS}`,
      "-codec:a",
      "libmp3lame",
      destinationPath,
    ],
    timeoutMs: 30_000,
  });
}

describe("probeAudioDuration - real ffprobe integration", async () => {
  const { available, diagnostic } = await checkFfmpegAndFfprobeAvailable();

  if (!available) {
    it.skip("BLOCKED: ffmpeg and/or ffprobe are not available in this environment - real-media tests cannot run", () => {});
    // eslint-disable-next-line no-console
    console.warn(
      `[probeAudioDuration.integration.test] BLOCKED - ${diagnostic}. Real-media integration tests were not executed.`,
    );
    return;
  }

  let fixturePath: string;

  it("generates a real audio fixture with ffmpeg", async () => {
    fixturePath = path.join(tmpdir(), `probe-audio-duration-fixture-${randomUUID()}.mp3`);
    await generateFixture(fixturePath);
  });

  it("measures the real fixture's duration within a justified tolerance of the requested duration", async () => {
    const measured = await probeAudioDurationSeconds(fixturePath);
    expect(measured).toBeGreaterThan(0);
    expect(Math.abs(measured - REQUESTED_DURATION_SECONDS)).toBeLessThan(GENERATION_TOLERANCE_SECONDS);
  });

  it("matches real ffprobe's own reported duration exactly (not merely 'close')", async () => {
    const directFfprobe = await runProcess({
      executable: "ffprobe",
      args: ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", fixturePath],
      timeoutMs: 15_000,
    });
    const parsed = JSON.parse(directFfprobe.stdout) as { format?: { duration?: string } };
    const expectedDuration = Number.parseFloat(parsed.format?.duration ?? "NaN");
    const measured = await probeAudioDurationSeconds(fixturePath);
    expect(measured).toBeCloseTo(expectedDuration, 5);
  });

  it("measures the same real fixture via the stream-based (StorageAdapter-shaped) probing path, with real workspace cleanup", async () => {
    let workspaceRoot = "";
    const measured = await withTempWorkspace(async (workspace) => {
      workspaceRoot = workspace.root;
      const stream = createReadStream(fixturePath);
      return probeStoredAudioDuration(stream, workspace);
    });
    expect(Math.abs(measured - REQUESTED_DURATION_SECONDS)).toBeLessThan(GENERATION_TOLERANCE_SECONDS);
    // withTempWorkspace's own finally-block cleanup must have removed the
    // whole workspace directory (including the temp file this call wrote
    // into it) by the time this promise resolves.
    const { stat } = await import("node:fs/promises");
    await expect(stat(workspaceRoot)).rejects.toThrow();
  });

  it("real ffprobe genuinely fails (non-zero exit) against a real, invalid (non-media) file - confirms the FfprobeProcessFailedError mapping against real process behavior, not a mock", async () => {
    const invalidPath = path.join(tmpdir(), `probe-audio-duration-invalid-${randomUUID()}.mp3`);
    await writeFile(invalidPath, "this is not an audio file at all, just plain text bytes");
    try {
      await expect(probeAudioDurationSeconds(invalidPath)).rejects.toThrow(FfprobeProcessFailedError);
    } finally {
      await rm(invalidPath, { force: true });
    }
  });

  it("real ffprobe genuinely fails against a missing file path", async () => {
    const missingPath = path.join(tmpdir(), `probe-audio-duration-missing-${randomUUID()}.mp3`);
    await expect(probeAudioDurationSeconds(missingPath)).rejects.toThrow(FfprobeProcessFailedError);
  });
});
