import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * TASK 15B.5B (Real Video Pipeline Integration). Unit-level coverage for
 * `lib/video/renderRealVideo.ts` - the composition function that wires
 * every Task 15B.1-15B.4 primitive together. Every primitive it calls is
 * mocked here (real-media behavior for each one is already covered by
 * its OWN dedicated test file - rasterizePptx.test.ts/.integration.test.ts,
 * probeAudioDuration.test.ts/.integration.test.ts, assembleMp4.test.ts/
 * .integration.test.ts); this file exists specifically to verify the
 * ORDER those calls happen in and the CONTRACT between them, which no
 * single primitive's own test file can exercise on its own. A real,
 * non-mocked, end-to-end run of this exact file (real ffmpeg/ffprobe/
 * soffice/pdftoppm, real storage) is covered separately by
 * renderRealVideo.integration.test.ts.
 */

const writeStreamToFileMock = vi.fn(async () => undefined);
const rasterizePptxMock = vi.fn();
const probeAudioDurationSecondsMock = vi.fn();
const assembleAndValidateMp4Mock = vi.fn();
const computeFileChecksumMock = vi.fn();
const putFileMock = vi.fn();

vi.mock("../src/lib/video/streamToFile", () => ({
  writeStreamToFile: writeStreamToFileMock,
}));
vi.mock("../src/lib/video/rasterizePptx", () => ({
  rasterizePptx: rasterizePptxMock,
}));
vi.mock("../src/lib/video/probeAudioDuration", () => ({
  probeAudioDurationSeconds: probeAudioDurationSecondsMock,
}));
vi.mock("../src/lib/video/assembleMp4", () => ({
  assembleAndValidateMp4: assembleAndValidateMp4Mock,
}));
vi.mock("../src/lib/storage/streamingChecksum", () => ({
  computeFileChecksum: computeFileChecksumMock,
}));
vi.mock("../src/lib/storage", () => ({
  storageAdapter: { putFile: putFileMock },
}));

// Real withTempWorkspace - deliberately NOT mocked, so this test also
// exercises the real "cleanup happens in a finally, after the upload
// already resolved" guarantee (Task 15B.5B section 3) against a real
// temporary directory on disk (just never touching real ffmpeg/
// LibreOffice - every call that would need them is mocked above).
const { renderRealVideo } = await import("../src/lib/video/renderRealVideo");
const { Readable } = await import("node:stream");

function fakeStream(label: string) {
  return Readable.from([Buffer.from(label)]);
}

describe("renderRealVideo - pipeline composition", () => {
  const callOrder: string[] = [];

  beforeEach(() => {
    callOrder.length = 0;
    vi.clearAllMocks();

    writeStreamToFileMock.mockImplementation(async () => {
      callOrder.push("writeStreamToFile");
    });
    rasterizePptxMock.mockImplementation(async () => {
      callOrder.push("rasterizePptx");
      return {
        slideCount: 2,
        slides: [
          { slideIndex: 1, imagePath: "/ws/png/1.png", width: 1920, height: 1080 },
          { slideIndex: 2, imagePath: "/ws/png/2.png", width: 1920, height: 1080 },
        ],
      };
    });
    probeAudioDurationSecondsMock.mockImplementation(async () => {
      callOrder.push("probeAudioDurationSeconds");
      return 12.5;
    });
    assembleAndValidateMp4Mock.mockImplementation(async () => {
      callOrder.push("assembleAndValidateMp4");
      return {
        outputPath: "/ws/output.mp4",
        frameAllocation: { fps: 30, slides: [] },
        probe: {
          videoCodec: "h264",
          audioCodec: "aac",
          width: 1920,
          height: 1080,
          pixFmt: "yuv420p",
          fps: 30,
          videoDurationSeconds: 12.5,
          audioDurationSeconds: 12.5,
          containerDurationSeconds: 12.5,
        },
      };
    });
    computeFileChecksumMock.mockImplementation(async () => {
      callOrder.push("computeFileChecksum");
      return { checksum: "deadbeef", size: 999 };
    });
    putFileMock.mockImplementation(async () => {
      callOrder.push("putFile");
      return "storage-key-123.mp4";
    });
  });

  it("calls every primitive in the correct order: materialize inputs -> rasterize -> probe audio -> build timing plan -> assemble+validate -> checksum -> upload", async () => {
    const buildTimingPlan = vi.fn((audioDurationSeconds: number) => {
      callOrder.push("buildTimingPlan");
      expect(audioDurationSeconds).toBe(12.5);
      return {
        audioDurationSeconds,
        totalDurationSeconds: audioDurationSeconds,
        slides: [
          { slideIndex: 1, startSeconds: 0, endSeconds: 6, durationSeconds: 6 },
          { slideIndex: 2, startSeconds: 6, endSeconds: 12.5, durationSeconds: 6.5 },
        ],
        minimumDurationRelaxed: false,
      };
    });

    const result = await renderRealVideo({
      pptxStream: fakeStream("pptx"),
      audioStream: fakeStream("audio"),
      expectedSlideCount: 2,
      buildTimingPlan,
    });

    expect(callOrder).toEqual([
      "writeStreamToFile", // pptx
      "writeStreamToFile", // audio
      "rasterizePptx",
      "probeAudioDurationSeconds",
      "buildTimingPlan",
      "assembleAndValidateMp4",
      "computeFileChecksum",
      "putFile",
    ]);

    // Upload happened and resolved before this function's own promise
    // resolved - the exact ordering Task 15B.5B section 3 requires -
    // which the callOrder assertion above already proves ("putFile" is
    // the LAST entry, and this line only runs after renderRealVideo's
    // own promise has already settled).
    expect(putFileMock).toHaveBeenCalledWith("/ws/output.mp4", "video.mp4");

    expect(result).toEqual({
      storageKey: "storage-key-123.mp4",
      mimeType: "video/mp4",
      size: 999,
      checksum: "deadbeef",
      // The real, ffprobe-measured container duration - never the input
      // timing plan's target duration - see this file's own and
      // renderRealVideo.ts's doc comments on this point.
      durationSeconds: 12.5,
    });
  });

  it("passes rasterizePptx's returned slides to assembleAndValidateMp4 as plain {slideIndex, imagePath} pairs (never the raw RasterizedSlide width/height fields)", async () => {
    const buildTimingPlan = vi.fn(() => ({
      audioDurationSeconds: 12.5,
      totalDurationSeconds: 12.5,
      slides: [],
      minimumDurationRelaxed: false,
    }));

    await renderRealVideo({
      pptxStream: fakeStream("pptx"),
      audioStream: fakeStream("audio"),
      expectedSlideCount: 2,
      buildTimingPlan,
    });

    const [slidesArg] = assembleAndValidateMp4Mock.mock.calls[0];
    expect(slidesArg).toEqual([
      { slideIndex: 1, imagePath: "/ws/png/1.png" },
      { slideIndex: 2, imagePath: "/ws/png/2.png" },
    ]);
  });

  it("propagates a thrown error from any stage without calling later stages, and never uploads a partial result", async () => {
    rasterizePptxMock.mockImplementation(async () => {
      callOrder.push("rasterizePptx");
      throw new Error("rasterization boom");
    });

    await expect(
      renderRealVideo({
        pptxStream: fakeStream("pptx"),
        audioStream: fakeStream("audio"),
        expectedSlideCount: 2,
        buildTimingPlan: vi.fn(),
      }),
    ).rejects.toThrow("rasterization boom");

    expect(probeAudioDurationSecondsMock).not.toHaveBeenCalled();
    expect(assembleAndValidateMp4Mock).not.toHaveBeenCalled();
    expect(putFileMock).not.toHaveBeenCalled();
  });

  it("propagates a thrown error from buildTimingPlan (e.g. a provenance mismatch) without calling assembleAndValidateMp4 or uploading", async () => {
    const buildTimingPlan = vi.fn(() => {
      throw new Error("ScriptProvenanceMismatchError: boom");
    });

    await expect(
      renderRealVideo({
        pptxStream: fakeStream("pptx"),
        audioStream: fakeStream("audio"),
        expectedSlideCount: 2,
        buildTimingPlan,
      }),
    ).rejects.toThrow("ScriptProvenanceMismatchError");

    expect(assembleAndValidateMp4Mock).not.toHaveBeenCalled();
    expect(putFileMock).not.toHaveBeenCalled();
  });

  it("propagates a thrown error from the final upload step (storageAdapter.putFile) after assembly/validation already succeeded", async () => {
    putFileMock.mockImplementation(async () => {
      callOrder.push("putFile");
      throw new Error("storage boom");
    });

    await expect(
      renderRealVideo({
        pptxStream: fakeStream("pptx"),
        audioStream: fakeStream("audio"),
        expectedSlideCount: 2,
        buildTimingPlan: vi.fn(() => ({
          audioDurationSeconds: 12.5,
          totalDurationSeconds: 12.5,
          slides: [],
          minimumDurationRelaxed: false,
        })),
      }),
    ).rejects.toThrow("storage boom");

    expect(assembleAndValidateMp4Mock).toHaveBeenCalledTimes(1);
  });
});
