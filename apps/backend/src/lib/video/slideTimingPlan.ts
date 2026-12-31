import type { Slide, ScriptSection } from "@ai-course-builder/shared";
import {
  EmptySlideDeckError,
  InvalidTimingAudioDurationError,
  InvalidSlideIndexError,
  DuplicateSlideIndexError,
} from "./slideTimingErrors";

/**
 * TASK 15B.3 (Slide Timing & Audio Alignment). A deterministic, estimated
 * slide-pacing plan, aligned to the lesson's ACTUAL total narration
 * duration (measured by probeAudioDuration.ts, never
 * `AudioVersion.durationSeconds`'s CBR estimate).
 *
 * What this IS: a division of the single lesson-level narration track's
 * real total duration into per-slide segments, weighted (where possible)
 * by how much of the approved script's text each slide represents. This
 * is the input Task 15B.4's FFmpeg assembly step needs to know how long
 * to hold each rasterized slide image on screen.
 *
 * What this is NOT, and must never be described as: word-level or
 * sentence-level audio alignment, forced alignment, or exact spoken-word
 * synchronization. Only a single lesson-level audio file and TEXT
 * metadata (word counts, section mappings) are available - there is no
 * timestamp data tying any specific word to any specific moment in the
 * audio. Every slide's narration "window" is an ESTIMATE of pacing, not
 * a measurement of when that slide's content is actually spoken.
 *
 * PRECISION POLICY: all arithmetic happens in integer MILLISECONDS
 * internally (`Math.round(audioDurationSeconds * 1000)` once, up front),
 * using a largest-remainder allocation (see `allocateMilliseconds`) so
 * the per-slide integer-ms durations always sum to EXACTLY the total -
 * never a rounding-induced drift from rounding each slide independently.
 * Only the final `SlideTiming`/`SlideTimingPlan` fields convert back to
 * seconds (dividing by 1000), for callers that want seconds.
 */

export interface SlideTiming {
  slideIndex: number;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
}

export interface SlideTimingPlan {
  audioDurationSeconds: number;
  totalDurationSeconds: number;
  slides: SlideTiming[];
  /**
   * True when `minimumSlideDurationSeconds` could not be honored for
   * every slide (the audio is shorter than `slideCount *
   * minimumSlideDurationSeconds`) and this plan fell back to a plain
   * equal-weight split instead - see `allocateWithMinimum`'s own doc
   * comment for the full fallback policy. Callers (and Task 15B.4) can
   * use this to decide whether to warn the user that very short audio
   * produced evenly-paced rather than content-weighted slides.
   */
  minimumDurationRelaxed: boolean;
}

export interface TimingSlideInput {
  slideIndex: number;
  /** Non-negative relative weight for this slide's share of the total
   * narration - typically a mapped script section's word count (see
   * `computeSlideWeightsFromScript`), or 0 when no usable weight exists
   * for this slide (unmapped, orphaned mapping, or empty section text -
   * the deterministic fallback below still gives it a fair share). */
  weight: number;
}

/** Conservative default, chosen because there is no specified
 * minimum slide duration (investigated: no numeric minimum-slide-
 * duration requirement exists in the product requirements' Video Generator or Voice
 * Generator sections) - long enough that no slide flashes by
 * imperceptibly, short enough to remain feasible for a short lesson with
 * many slides. Documented here as the ONE place this policy lives. */
export const DEFAULT_MINIMUM_SLIDE_DURATION_SECONDS = 1.5;

function countWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Derives a per-slide weight from the approved script's own section text,
 * via each slide's EXISTING `mapping.scriptSectionId` (packages/shared's
 * `slideScriptMappingSchema` - every slide already carries exactly ONE
 * section mapping; there is no array of multiple section mappings per
 * slide in the current schema, so "multiple sections map to one slide"
 * cannot occur today and needs no special handling here).
 *
 * Deterministic fallback rules (investigated against every case this
 * task's own instructions enumerate):
 * - One section -> one slide: that section's word count.
 * - One section -> many slides (including literal duplicate mappings):
 *   the section's word count is split EVENLY across however many slides
 *   reference it - so the section's total contribution to the overall
 *   weight sum stays the same regardless of how many slides share it.
 * - A slide's `scriptSectionId` does not match any section in `sections`
 *   (orphaned mapping, e.g. after a manual script edit removed that
 *   section) -> weight 0 for that slide.
 * - A matched section's `content` is empty or whitespace-only (e.g.
 *   emptied by a manual edit) -> weight 0 for that slide.
 * - Section mapping ORDER is irrelevant - lookup is always by id, never
 *   by array position, so "out of order" mappings need no handling.
 * - If EVERY slide ends up with weight 0 (no sections at all, or no
 *   mapping resolves to any real text), `computeSlideTimingPlan` below
 *   falls back to equal weights for every slide - see its own doc
 *   comment.
 */
export function computeSlideWeightsFromScript(slides: Slide[], sections: ScriptSection[]): TimingSlideInput[] {
  const sectionWordCounts = new Map<string, number>();
  for (const section of sections) {
    if (!section.id) continue;
    sectionWordCounts.set(section.id, countWords(section.content));
  }
  const referenceCounts = new Map<string, number>();
  for (const slide of slides) {
    const id = slide.mapping.scriptSectionId;
    referenceCounts.set(id, (referenceCounts.get(id) ?? 0) + 1);
  }
  return slides.map((slide) => {
    const id = slide.mapping.scriptSectionId;
    const sectionWords = sectionWordCounts.get(id) ?? 0;
    const refCount = referenceCounts.get(id) ?? 1;
    return { slideIndex: slide.order, weight: sectionWords / refCount };
  });
}

/**
 * Distributes `totalMs` across `weights` (same length/order) using the
 * largest-remainder method: each slot's exact proportional share is
 * computed as a float, floored to get a provisional integer allocation,
 * and the few leftover milliseconds (always fewer than `weights.length`)
 * are handed out one at a time to the slots with the largest fractional
 * remainder - ties broken by lowest index, for full determinism. This is
 * the standard apportionment technique for "integers that must sum to an
 * exact total without independently rounding each one" (the same family
 * of method used for distributing parliamentary seats), and is what this
 * task's own "avoid floating-point accumulation errors... do not round
 * every slide independently in a way that causes total-duration drift"
 * requirement calls for.
 */
function allocateMilliseconds(totalMs: number, weights: number[]): number[] {
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  if (totalWeight <= 0 || weights.length === 0) {
    // Equal split - same largest-remainder technique, just with uniform
    // weights, so it is exact here too.
    return allocateMilliseconds(
      totalMs,
      weights.map(() => 1),
    );
  }
  const exact = weights.map((w) => (totalMs * w) / totalWeight);
  const floors = exact.map(Math.floor);
  const allocated = floors.reduce((sum, v) => sum + v, 0);
  const remaining = totalMs - allocated;
  const remainders = exact.map((v, i) => ({ i, frac: v - floors[i] }));
  remainders.sort((a, b) => b.frac - a.frac || a.i - b.i);
  const result = [...floors];
  for (let k = 0; k < remaining; k++) {
    result[remainders[k % remainders.length].i] += 1;
  }
  return result;
}

/**
 * Enforces `minimumMs` as a floor on every allocation from
 * `allocateMilliseconds`, using water-filling: repeatedly clamp any slot
 * below the floor up to the floor and remove it from the "free" pool,
 * then redistribute the remaining budget proportionally (by original
 * weight) across whatever is still free; repeat until nothing in the
 * free pool is below the floor. Terminates in at most `weights.length`
 * passes (each pass permanently clamps at least one more slot).
 *
 * FALLBACK POLICY when the floor is mathematically infeasible
 * (`weights.length * minimumMs > totalMs` - i.e. the audio is shorter
 * than every slide's guaranteed minimum combined): falls back to a
 * plain equal-weight split of `totalMs` instead of throwing. A short
 * lesson with many slides must still produce a VALID, usable plan (every
 * duration positive, invariants hold) rather than fail outright - this
 * is the "documented fallback... remains feasible for short audio"
 * policy this task calls for. The returned `relaxed` flag tells the
 * caller this happened.
 */
function allocateWithMinimum(
  totalMs: number,
  weights: number[],
  minimumMs: number,
): { ms: number[]; relaxed: boolean } {
  const n = weights.length;
  if (minimumMs <= 0 || n * minimumMs > totalMs) {
    return { ms: allocateMilliseconds(totalMs, weights.map(() => 1)), relaxed: minimumMs > 0 && n * minimumMs > totalMs };
  }

  const clamped = new Array<boolean>(n).fill(false);
  const clampedValue = new Array<number>(n).fill(0);

  for (let pass = 0; pass < n; pass++) {
    const freeIndices = weights.map((_, i) => i).filter((i) => !clamped[i]);
    if (freeIndices.length === 0) break;
    const freeBudget = totalMs - clampedValue.reduce((sum, v) => sum + v, 0);
    const freeWeights = freeIndices.map((i) => weights[i]);
    const freeAllocation = allocateMilliseconds(freeBudget, freeWeights);

    let anyNewlyClamped = false;
    freeIndices.forEach((originalIndex, k) => {
      if (freeAllocation[k] < minimumMs) {
        clamped[originalIndex] = true;
        clampedValue[originalIndex] = minimumMs;
        anyNewlyClamped = true;
      }
    });
    if (!anyNewlyClamped) {
      // Stable: write this pass's free allocation back and stop.
      freeIndices.forEach((originalIndex, k) => {
        clampedValue[originalIndex] = freeAllocation[k];
      });
      break;
    }
  }

  return { ms: clampedValue, relaxed: false };
}

export interface ComputeSlideTimingPlanOptions {
  minimumSlideDurationSeconds?: number;
}

/**
 * Pure, deterministic core of Task 15B.3: given an authoritative list of
 * slide weights and the lesson's real, ffprobe-measured audio duration,
 * returns a validated `SlideTimingPlan`. Takes no Prisma rows, no
 * storage, no network - fully unit-testable in isolation (the Prisma-
 * aware integration point is `buildSlideTimingPlanForVideo` in
 * video.service.ts).
 *
 * Invariants guaranteed for any valid input (enforced, not merely
 * hoped for): slides sorted ascending by `slideIndex`; first slide's
 * `startSeconds === 0`; every slide's `endSeconds === ` the next slide's
 * `startSeconds`; the final slide's `endSeconds === audioDurationSeconds`
 * (to within floating-point display rounding from the exact integer-ms
 * total); no negative or zero duration for any slide when
 * `audioDurationSeconds > 0` (the fallback-to-equal-split policy above
 * guarantees this even when the minimum-duration floor had to be
 * relaxed); deterministic output for identical input, every run.
 */
export function computeSlideTimingPlan(
  slides: TimingSlideInput[],
  audioDurationSeconds: number,
  options: ComputeSlideTimingPlanOptions = {},
): SlideTimingPlan {
  if (slides.length === 0) {
    throw new EmptySlideDeckError();
  }
  if (!Number.isFinite(audioDurationSeconds) || audioDurationSeconds <= 0) {
    throw new InvalidTimingAudioDurationError(audioDurationSeconds);
  }

  const seen = new Set<number>();
  for (const slide of slides) {
    if (!Number.isInteger(slide.slideIndex) || slide.slideIndex < 1) {
      throw new InvalidSlideIndexError(`Slide index ${slide.slideIndex} must be a positive integer.`);
    }
    if (seen.has(slide.slideIndex)) {
      throw new DuplicateSlideIndexError(slide.slideIndex);
    }
    seen.add(slide.slideIndex);
  }

  // Defense in depth, exactly the lesson learned from Task 15B.2's own
  // production ordering bug: never trust that the caller already passed
  // `slides` in ascending order - sort a COPY here, independent of
  // whatever order the input arrived in.
  const ordered = [...slides].sort((a, b) => a.slideIndex - b.slideIndex);

  const totalMs = Math.round(audioDurationSeconds * 1000);
  const minimumMs = Math.round((options.minimumSlideDurationSeconds ?? DEFAULT_MINIMUM_SLIDE_DURATION_SECONDS) * 1000);

  const { ms: durationsMs, relaxed } = allocateWithMinimum(
    totalMs,
    ordered.map((s) => s.weight),
    minimumMs,
  );

  const timings: SlideTiming[] = [];
  let cursorMs = 0;
  for (let i = 0; i < ordered.length; i++) {
    const startMs = cursorMs;
    const endMs = i === ordered.length - 1 ? totalMs : cursorMs + durationsMs[i];
    timings.push({
      slideIndex: ordered[i].slideIndex,
      startSeconds: startMs / 1000,
      endSeconds: endMs / 1000,
      durationSeconds: (endMs - startMs) / 1000,
    });
    cursorMs = endMs;
  }

  return {
    audioDurationSeconds,
    totalDurationSeconds: totalMs / 1000,
    slides: timings,
    minimumDurationRelaxed: relaxed,
  };
}
