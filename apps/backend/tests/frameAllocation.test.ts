import { describe, expect, it } from "vitest";
import { computeSlideTimingPlan } from "../src/lib/video/slideTimingPlan";
import { computeFrameAllocation, OUTPUT_FPS, type FrameAllocationPlan } from "../src/lib/video/frameAllocation";
import { ImpossibleFrameAllocationError, TimingPlanInvariantViolationError } from "../src/lib/video/videoAssemblyErrors";
import type { SlideTimingPlan } from "../src/lib/video/slideTimingPlan";

/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Pure unit tests for the
 * millisecond-to-30fps-frame-grid conversion. No subprocess, no mocking
 * - every production module here is imported exactly once, statically.
 */

function assertContiguous(fa: FrameAllocationPlan) {
  expect(fa.slides[0].startFrame).toBe(0);
  let cursor = 0;
  for (const s of fa.slides) {
    expect(s.startFrame).toBe(cursor);
    expect(s.frameCount).toBeGreaterThanOrEqual(1);
    expect(s.endFrame).toBe(s.startFrame + s.frameCount);
    cursor = s.endFrame;
  }
  expect(cursor).toBe(fa.totalFrames);
}

describe("computeFrameAllocation", () => {
  it("allocates a single slide to the entire frame range", () => {
    const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 2);
    const fa = computeFrameAllocation(plan);
    assertContiguous(fa);
    expect(fa.totalFrames).toBe(60);
    expect(fa.slides).toHaveLength(1);
  });

  it("allocates two equal slides to exactly half the frames each", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 1 },
        { slideIndex: 2, weight: 1 },
      ],
      10,
    );
    const fa = computeFrameAllocation(plan);
    assertContiguous(fa);
    expect(fa.totalFrames).toBe(300);
    expect(fa.slides.map((s) => s.frameCount)).toEqual([150, 150]);
  });

  it("allocates many (12+) unevenly-weighted slides with the frame-count sum exactly matching totalFrames", () => {
    const slides = Array.from({ length: 14 }, (_, i) => ({ slideIndex: i + 1, weight: i + 1 }));
    const plan = computeSlideTimingPlan(slides, 47.3);
    const fa = computeFrameAllocation(plan);
    assertContiguous(fa);
    expect(fa.totalFrames).toBe(Math.round(47.3 * OUTPUT_FPS));
  });

  it("awkward fractional-ms boundaries never cause cumulative drift (cumulative-boundary rounding, not per-slide rounding)", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 1 },
        { slideIndex: 2, weight: 1 },
        { slideIndex: 3, weight: 1 },
      ],
      1.001,
    );
    const fa = computeFrameAllocation(plan);
    assertContiguous(fa);
    expect(fa.totalFrames).toBe(Math.round(1.001 * OUTPUT_FPS));
  });

  it("handles a very short but feasible slide duration (near the one-frame boundary)", () => {
    // Two slides, 1 second total at 30fps = 30 frames; equal split gives
    // 15 frames each - comfortably >= 1, feasible.
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 1 },
        { slideIndex: 2, weight: 1 },
      ],
      1,
    );
    const fa = computeFrameAllocation(plan);
    assertContiguous(fa);
    expect(fa.slides.every((s) => s.frameCount >= 1)).toBe(true);
  });

  it("rejects a timing plan where a slide would receive zero frames (impossible allocation)", () => {
    // 30 slides sharing 0.3s with an artificially tiny minimum-duration
    // override - most slides get well under one 30fps frame (10ms each).
    const slides = Array.from({ length: 30 }, (_, i) => ({ slideIndex: i + 1, weight: 1 }));
    const plan = computeSlideTimingPlan(slides, 0.3, { minimumSlideDurationSeconds: 0.001 });
    expect(() => computeFrameAllocation(plan)).toThrow(ImpossibleFrameAllocationError);
  });

  it("is deterministic across repeated calls with identical input", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 3 },
        { slideIndex: 2, weight: 5 },
        { slideIndex: 3, weight: 2 },
      ],
      17.777,
    );
    const a = computeFrameAllocation(plan);
    const b = computeFrameAllocation(plan);
    expect(a).toEqual(b);
  });

  it("supports a non-default fps", () => {
    const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 1 }], 2);
    const fa = computeFrameAllocation(plan, 24);
    expect(fa.fps).toBe(24);
    expect(fa.totalFrames).toBe(48);
  });

  it("rejects an invalid fps", () => {
    const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 1 }], 2);
    expect(() => computeFrameAllocation(plan, 0)).toThrow(ImpossibleFrameAllocationError);
    expect(() => computeFrameAllocation(plan, -5)).toThrow(ImpossibleFrameAllocationError);
    expect(() => computeFrameAllocation(plan, NaN)).toThrow(ImpossibleFrameAllocationError);
  });

  it("rejects a plan with zero slides", () => {
    const badPlan: SlideTimingPlan = {
      audioDurationSeconds: 10,
      totalDurationSeconds: 10,
      minimumDurationRelaxed: false,
      slides: [],
    };
    expect(() => computeFrameAllocation(badPlan)).toThrow(TimingPlanInvariantViolationError);
  });

  it("rejects a hand-crafted plan whose first slide does not start at 0", () => {
    const badPlan: SlideTimingPlan = {
      audioDurationSeconds: 10,
      totalDurationSeconds: 10,
      minimumDurationRelaxed: false,
      slides: [{ slideIndex: 1, startSeconds: 1, endSeconds: 10, durationSeconds: 9 }],
    };
    expect(() => computeFrameAllocation(badPlan)).toThrow(TimingPlanInvariantViolationError);
  });

  it("rejects a hand-crafted plan with a gap between slides", () => {
    const badPlan: SlideTimingPlan = {
      audioDurationSeconds: 10,
      totalDurationSeconds: 10,
      minimumDurationRelaxed: false,
      slides: [
        { slideIndex: 1, startSeconds: 0, endSeconds: 4, durationSeconds: 4 },
        { slideIndex: 2, startSeconds: 5, endSeconds: 10, durationSeconds: 5 },
      ],
    };
    expect(() => computeFrameAllocation(badPlan)).toThrow(TimingPlanInvariantViolationError);
  });

  it("rejects a hand-crafted plan with overlapping slides", () => {
    const badPlan: SlideTimingPlan = {
      audioDurationSeconds: 10,
      totalDurationSeconds: 10,
      minimumDurationRelaxed: false,
      slides: [
        { slideIndex: 1, startSeconds: 0, endSeconds: 6, durationSeconds: 6 },
        { slideIndex: 2, startSeconds: 4, endSeconds: 10, durationSeconds: 6 },
      ],
    };
    expect(() => computeFrameAllocation(badPlan)).toThrow(TimingPlanInvariantViolationError);
  });

  it("rejects a hand-crafted plan with a non-positive duration slide", () => {
    const badPlan: SlideTimingPlan = {
      audioDurationSeconds: 10,
      totalDurationSeconds: 10,
      minimumDurationRelaxed: false,
      slides: [
        { slideIndex: 1, startSeconds: 0, endSeconds: 0, durationSeconds: 0 },
        { slideIndex: 2, startSeconds: 0, endSeconds: 10, durationSeconds: 10 },
      ],
    };
    expect(() => computeFrameAllocation(badPlan)).toThrow(TimingPlanInvariantViolationError);
  });

  it("rejects a hand-crafted plan with non-ascending slide indices", () => {
    const badPlan: SlideTimingPlan = {
      audioDurationSeconds: 10,
      totalDurationSeconds: 10,
      minimumDurationRelaxed: false,
      slides: [
        { slideIndex: 2, startSeconds: 0, endSeconds: 5, durationSeconds: 5 },
        { slideIndex: 1, startSeconds: 5, endSeconds: 10, durationSeconds: 5 },
      ],
    };
    expect(() => computeFrameAllocation(badPlan)).toThrow(TimingPlanInvariantViolationError);
  });

  it("the total output duration (totalFrames/fps) is within one frame of the authoritative audio duration", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 2 },
        { slideIndex: 2, weight: 7 },
        { slideIndex: 3, weight: 3 },
      ],
      31.4159,
    );
    const fa = computeFrameAllocation(plan);
    const videoDurationSeconds = fa.totalFrames / fa.fps;
    expect(Math.abs(videoDurationSeconds - plan.audioDurationSeconds)).toBeLessThan(1 / OUTPUT_FPS);
  });
});
