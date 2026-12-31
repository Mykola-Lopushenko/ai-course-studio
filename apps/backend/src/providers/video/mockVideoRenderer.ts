import type { RenderVideoInput, RenderedVideo, VideoRenderer } from "./types";

/**
 * TASK 15A (Video Generation Foundation). Always-available stand-in used
 * for the backend/domain foundation and tests - mirrors
 * providers/tts/mockTtsProvider.ts's MockTtsProvider and
 * providers/ai/mockProvider.ts's MockAiProvider exactly: returns
 * instantly, invokes no external process (no ffmpeg, no ffprobe, no
 * LibreOffice, no Chromium/Playwright/Puppeteer - this task's explicit
 * "Task 15A must remain independent of system video tooling"), and
 * produces the exact same deterministic bytes for the exact same input
 * every time (so a test can assert on size/checksum deterministically).
 *
 * The returned "video" is NOT a real, playable MP4 - Task 15A explicitly
 * does not implement slide rasterization, A/V muxing, or any encoding at
 * all (those are Task 15B). It is a small, deterministic fixture buffer
 * (an MP4 `ftyp` box header followed by a short marker payload describing
 * the exact inputs it was "rendered" from) - enough for the storage-
 * write/Artifact/VideoVersion/download path (including HTTP Range
 * serving) to be exercised for real, with a real file of a real,
 * predictable size, without ever claiming to be an actually decodable
 * video.
 *
 * `durationSeconds` is deliberately derived from the pinned AudioVersion's
 * own measured duration (`input.audioDurationSeconds`) rather than
 * invented: a lesson's video is assembled from its own narration track,
 * so "how long is this video" should already equal "how long is this
 * audio" even before Task 15B's real A/V muxing exists. Falls back to a
 * small positive constant only when no audio duration was resolved (never
 * actually expected in practice - readiness requires an approved,
 * generated AudioVersion - but kept total/defensive rather than throwing,
 * since a mock renderer's own job is never to enforce readiness; that is
 * video.service.ts's job, checked before this is ever called).
 */
const FALLBACK_DURATION_SECONDS = 1;

function buildDeterministicFixture(input: RenderVideoInput, durationSeconds: number): Buffer {
  // A minimal, syntactically-real MP4 "ftyp" box header (not a complete,
  // decodable file) followed by a short, human-readable marker payload
  // describing exactly which inputs this fixture was "rendered" from -
  // deterministic and inspectable, never random/time-based.
  const ftypBox = Buffer.from([
    0x00, 0x00, 0x00, 0x18, // box size
    0x66, 0x74, 0x79, 0x70, // "ftyp"
    0x69, 0x73, 0x6f, 0x6d, // major brand "isom"
    0x00, 0x00, 0x02, 0x00, // minor version
    0x69, 0x73, 0x6f, 0x6d, // compatible brand
    0x6d, 0x70, 0x34, 0x31, // compatible brand "mp41"
  ]);
  const marker = Buffer.from(
    `MOCK_VIDEO_FIXTURE lessonId=${input.lessonId} slideCount=${input.slideCount} durationSeconds=${durationSeconds}`,
    "utf-8",
  );
  return Buffer.concat([ftypBox, marker]);
}

export const mockVideoRenderer: VideoRenderer = {
  name: "mock",
  async render(input: RenderVideoInput): Promise<RenderedVideo> {
    const durationSeconds =
      input.audioDurationSeconds != null && input.audioDurationSeconds > 0
        ? input.audioDurationSeconds
        : FALLBACK_DURATION_SECONDS;
    return {
      buffer: buildDeterministicFixture(input, durationSeconds),
      mimeType: "video/mp4",
      durationSeconds,
    };
  },
};
