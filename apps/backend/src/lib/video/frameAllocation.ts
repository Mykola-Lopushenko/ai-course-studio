import type { SlideTimingPlan } from "./slideTimingPlan";
import { ImpossibleFrameAllocationError, TimingPlanInvariantViolationError } from "./videoAssemblyErrors";

/**
 * TASK 15B.4 (Real FFmpeg MP4 Assembly). Converts Task 15B.3's
 * integer-MILLISECOND `SlideTimingPlan` into a deterministic integer-
 * FRAME grid at a fixed output frame rate (30 FPS per this task's own
 * encoding settings) - the input `ffmpegConcat.ts`'s concat-file builder
 * and `assembleMp4.ts`'s FFmpeg invocation both consume.
 *
 * WHY A SEPARATE FRAME-ROUNDING STEP IS NEEDED: a millisecond boundary
 * (15B.3's own internal timebase) essentially never lands exactly on a
 * 30 FPS frame boundary (1 frame = 33.3333...ms) - e.g. a slide
 * scheduled to end at 1500ms ends at frame 45 exactly, but one ending at
 * 1234ms must round to either frame 37 (1233.33ms) or 38 (1266.67ms).
 * This task's own instruction is explicit that this must be handled with
 * a DOCUMENTED, DETERMINISTIC policy, not left to FFmpeg's own internal
 * rounding of the concat demuxer's `duration` directives (which are
 * themselves floating-point seconds, not frame-aligned at all).
 *
 * POLICY (cumulative-boundary rounding - the same family of technique
 * slideTimingPlan.ts's own millisecond allocation already uses, for the
 * same reason): round each slide's CUMULATIVE END time to the nearest
 * frame, never round each slide's own duration independently.
 *
 *   frameEnd[i] = round(cumulativeEndMs[i] / 1000 * fps)
 *   frameDuration[i] = frameEnd[i] - frameEnd[i-1]   (frameEnd[-1] = 0)
 *
 * This guarantees:
 *   - The total frame count is EXACTLY `frameEnd[last]` - there is no
 *     separate "sum of independently-rounded durations" that could ever
 *     disagree with the final boundary (no cumulative drift).
 *   - `frameEnd[last]` is always within 0.5 frame (~16.7ms) of the
 *     plan's own total duration in frames, so the assembled video's
 *     duration is within one frame of the authoritative audio duration
 *     whenever the per-slide minimums below are feasible - exactly this
 *     task's own "within one frame of the authoritative audio duration
 *     when technically feasible" requirement.
 *   - Deterministic: identical input always produces identical output
 *     (no randomness, no wall-clock dependency, no float accumulation
 *     across iterations - each `frameEnd[i]` is computed directly from
 *     the ORIGINAL cumulative millisecond boundary, never from the
 *     previous frame boundary plus a rounded delta).
 *
 * FEASIBILITY: if any slide's resulting `frameDuration` would be 0 (a
 * slide shorter than ~1 frame after rounding - only possible for an
 * extremely short slide, since slideTimingPlan.ts's own minimum-duration
 * policy already keeps ordinary slides well above one frame), this
 * module REJECTS the whole plan with `ImpossibleFrameAllocationError`
 * rather than silently dropping that slide from the assembled video or
 * giving it a 0-duration (and therefore invisible) segment - exactly
 * this task's own "reject it explicitly rather than silently dropping
 * slides" requirement.
 */

export const OUTPUT_FPS = 30;

export interface SlideFrameAllocation {
  slideIndex: number;
  startFrame: number;
  /** Exclusive end frame - i.e. this slide occupies frames
   * [startFrame, endFrame). */
  endFrame: number;
  frameCount: number;
}

export interface FrameAllocationPlan {
  fps: number;
  totalFrames: number;
  slides: SlideFrameAllocation[];
}

/**
 * Re-validates the exact continuity invariants `slideTimingPlan.ts`
 * itself already guarantees (ascending order, no gaps, first slide
 * starts at 0, positive durations) - defense in depth, the same
 * "never trust a lower-level module's own guarantee at a boundary where
 * this module re-exposes it in its own contract" principle already
 * applied in rasterizePptx.ts (its own independent page-order re-sort)
 * and slideTimingPlan.ts (its own independent slide-index re-sort). A
 * caller could in principle hand-construct a `SlideTimingPlan`-shaped
 * object that skips `computeSlideTimingPlan`'s own validation (e.g. in a
 * future caller or a test) - this function never assumes that didn't
 * happen.
 */
function assertPlanInvariants(plan: SlideTimingPlan): void {
  if (plan.slides.length === 0) {
    throw new TimingPlanInvariantViolationError("Timing plan has no slides.");
  }
  if (plan.slides[0].startSeconds !== 0) {
    throw new TimingPlanInvariantViolationError(
      `First slide must start at 0 seconds; got ${plan.slides[0].startSeconds}.`,
    );
  }
  for (let i = 0; i < plan.slides.length; i++) {
    const s = plan.slides[i];
    if (!(s.durationSeconds > 0)) {
      throw new TimingPlanInvariantViolationError(`Slide ${s.slideIndex} has a non-positive duration.`);
    }
    if (!(s.endSeconds > s.startSeconds)) {
      throw new TimingPlanInvariantViolationError(`Slide ${s.slideIndex} has endSeconds <= startSeconds.`);
    }
    if (i > 0) {
      const prev = plan.slides[i - 1];
      if (prev.endSeconds !== s.startSeconds) {
        throw new TimingPlanInvariantViolationError(
          `Gap or overlap between slide ${prev.slideIndex} (ends ${prev.endSeconds}) and slide ${s.slideIndex} (starts ${s.startSeconds}).`,
        );
      }
      if (!(s.slideIndex > prev.slideIndex)) {
        throw new TimingPlanInvariantViolationError("Slides are not in strictly ascending slideIndex order.");
      }
    }
  }
}

/**
 * Computes the deterministic 30 FPS frame grid for a validated
 * `SlideTimingPlan`. Throws `TimingPlanInvariantViolationError` if the
 * plan itself does not satisfy the continuity invariants it is supposed
 * to, and `ImpossibleFrameAllocationError` if any slide would receive
 * zero frames at `fps`.
 */
export function computeFrameAllocation(plan: SlideTimingPlan, fps: number = OUTPUT_FPS): FrameAllocationPlan {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new ImpossibleFrameAllocationError(`Invalid frame rate: ${fps}.`);
  }
  assertPlanInvariants(plan);

  const slides: SlideFrameAllocation[] = [];
  let previousEndFrame = 0;
  for (const slide of plan.slides) {
    const endFrame = Math.round(slide.endSeconds * fps);
    const frameCount = endFrame - previousEndFrame;
    if (frameCount < 1) {
      throw new ImpossibleFrameAllocationError(
        `Slide ${slide.slideIndex} (duration ${slide.durationSeconds}s) would receive ${frameCount} frame(s) at ${fps} FPS - every slide must get at least one frame.`,
      );
    }
    slides.push({
      slideIndex: slide.slideIndex,
      startFrame: previousEndFrame,
      endFrame,
      frameCount,
    });
    previousEndFrame = endFrame;
  }

  return { fps, totalFrames: previousEndFrame, slides };
}
