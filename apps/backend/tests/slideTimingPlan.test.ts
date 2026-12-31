import { describe, expect, it } from "vitest";
import type { Slide, ScriptSection } from "@ai-course-builder/shared";
import {
  computeSlideTimingPlan,
  computeSlideWeightsFromScript,
  DEFAULT_MINIMUM_SLIDE_DURATION_SECONDS,
  type TimingSlideInput,
} from "../src/lib/video/slideTimingPlan";
import {
  EmptySlideDeckError,
  InvalidTimingAudioDurationError,
  InvalidSlideIndexError,
  DuplicateSlideIndexError,
  ScriptProvenanceMismatchError,
} from "../src/lib/video/slideTimingErrors";
import { buildSlideTimingPlanForVideo } from "../src/modules/video/video.service";

/**
 * TASK 15B.3 (Slide Timing & Audio Alignment). Pure unit tests for the
 * deterministic timing-allocation algorithm and the script-to-slide
 * weighting function. No subprocess, no mocking, no module-identity
 * concerns here at all - every production module this file imports is
 * imported exactly once, statically, the same as any other plain unit
 * test in this repo (see the Task 15B.2 fix round for why that matters).
 */

function mapping(scriptVersionId: string, sectionId: string) {
  return { scriptVersionId, scriptSectionId: sectionId, excerpt: "e" };
}

function slide(order: number, sectionId: string, title = `Slide ${order}`): Slide {
  return { id: `slide-${order}`, order, title, mapping: mapping("sv1", sectionId) };
}

function section(id: string, content: string): ScriptSection {
  return { id, heading: `Heading ${id}`, content };
}

function totalMsOf(slides: ReturnType<typeof computeSlideTimingPlan>["slides"]): number {
  return slides.reduce((sum, s) => sum + Math.round(s.durationSeconds * 1000), 0);
}

function assertContiguousAndBounded(plan: ReturnType<typeof computeSlideTimingPlan>, audioDurationSeconds: number) {
  expect(plan.slides[0].startSeconds).toBe(0);
  for (let i = 0; i < plan.slides.length; i++) {
    expect(plan.slides[i].durationSeconds).toBeGreaterThan(0);
    expect(plan.slides[i].endSeconds).toBeGreaterThan(plan.slides[i].startSeconds);
    if (i > 0) expect(plan.slides[i - 1].endSeconds).toBe(plan.slides[i].startSeconds);
  }
  const last = plan.slides[plan.slides.length - 1];
  expect(Math.abs(last.endSeconds - audioDurationSeconds)).toBeLessThan(0.001);
  const indexes = plan.slides.map((s) => s.slideIndex);
  expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
}

describe("computeSlideTimingPlan - allocation", () => {
  it("handles a single slide: it spans the entire audio duration", () => {
    const plan = computeSlideTimingPlan([{ slideIndex: 1, weight: 0 }], 12.5);
    assertContiguousAndBounded(plan, 12.5);
    expect(plan.slides).toHaveLength(1);
    expect(plan.slides[0].durationSeconds).toBeCloseTo(12.5);
  });

  it("handles two slides with equal weights: exact half each", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 1 },
        { slideIndex: 2, weight: 1 },
      ],
      20,
    );
    assertContiguousAndBounded(plan, 20);
    expect(plan.slides.map((s) => s.durationSeconds)).toEqual([10, 10]);
  });

  it("handles 10+ slides with equal weights, each getting an exact equal share", () => {
    const slides: TimingSlideInput[] = Array.from({ length: 12 }, (_, i) => ({ slideIndex: i + 1, weight: 1 }));
    const plan = computeSlideTimingPlan(slides, 120);
    assertContiguousAndBounded(plan, 120);
    expect(plan.slides.map((s) => s.durationSeconds)).toEqual(Array(12).fill(10));
  });

  it("handles unequal weights proportionally with the total exact to the millisecond", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 1 },
        { slideIndex: 2, weight: 2 },
        { slideIndex: 3, weight: 7 },
      ],
      10,
    );
    assertContiguousAndBounded(plan, 10);
    expect(totalMsOf(plan.slides)).toBe(10000);
    // Weight-7 slide gets noticeably more than weight-1.
    expect(plan.slides[2].durationSeconds).toBeGreaterThan(plan.slides[0].durationSeconds);
  });

  it("gives one very long section/slide a proportionally larger share among many short ones", () => {
    const slides: TimingSlideInput[] = Array.from({ length: 12 }, (_, i) => ({
      slideIndex: i + 1,
      weight: i === 5 ? 500 : 1,
    }));
    const plan = computeSlideTimingPlan(slides, 600);
    assertContiguousAndBounded(plan, 600);
    expect(plan.slides[5].durationSeconds).toBeGreaterThan(plan.slides[0].durationSeconds * 10);
  });

  it("falls back to an equal split when every slide has zero weight (no usable mapping)", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 0 },
        { slideIndex: 2, weight: 0 },
        { slideIndex: 3, weight: 0 },
      ],
      30,
    );
    assertContiguousAndBounded(plan, 30);
    expect(plan.slides.map((s) => s.durationSeconds)).toEqual([10, 10, 10]);
  });

  it("handles short audio (still positive, feasible without relaxing the minimum)", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 1 },
        { slideIndex: 2, weight: 1 },
      ],
      4,
      { minimumSlideDurationSeconds: 1.5 },
    );
    assertContiguousAndBounded(plan, 4);
    expect(plan.minimumDurationRelaxed).toBe(false);
  });

  it("handles long narration with few slides without losing precision", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 1 },
        { slideIndex: 2, weight: 1 },
      ],
      3600.123,
    );
    assertContiguousAndBounded(plan, 3600.123);
    expect(totalMsOf(plan.slides)).toBe(Math.round(3600.123 * 1000));
  });

  it("handles fractional audio durations exactly at the final boundary", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 1, weight: 3 },
        { slideIndex: 2, weight: 5 },
        { slideIndex: 3, weight: 2 },
      ],
      17.777,
    );
    assertContiguousAndBounded(plan, 17.777);
    expect(plan.slides[plan.slides.length - 1].endSeconds).toBeCloseTo(17.777, 3);
  });

  it("produces identical output across repeated executions with identical input (determinism)", () => {
    const input: TimingSlideInput[] = [
      { slideIndex: 1, weight: 3 },
      { slideIndex: 2, weight: 5 },
      { slideIndex: 3, weight: 2 },
    ];
    const planA = computeSlideTimingPlan(input, 17.777);
    const planB = computeSlideTimingPlan(input, 17.777);
    expect(planA).toEqual(planB);
  });

  it("sorts a defensively-unordered input array by slideIndex before allocating", () => {
    const plan = computeSlideTimingPlan(
      [
        { slideIndex: 3, weight: 1 },
        { slideIndex: 1, weight: 1 },
        { slideIndex: 2, weight: 1 },
      ],
      9,
    );
    assertContiguousAndBounded(plan, 9);
    expect(plan.slides.map((s) => s.slideIndex)).toEqual([1, 2, 3]);
  });

  it("enforces the minimum slide duration when weights are highly skewed but feasible", () => {
    const slides: TimingSlideInput[] = Array.from({ length: 5 }, (_, i) => ({
      slideIndex: i + 1,
      weight: i === 0 ? 1000 : 1,
    }));
    const plan = computeSlideTimingPlan(slides, 20, { minimumSlideDurationSeconds: 3 });
    assertContiguousAndBounded(plan, 20);
    for (const s of plan.slides) {
      expect(s.durationSeconds).toBeGreaterThanOrEqual(3 - 0.001);
    }
    expect(plan.minimumDurationRelaxed).toBe(false);
  });

  it("relaxes the minimum (equal split) when the minimum is mathematically infeasible for this audio length", () => {
    const slides: TimingSlideInput[] = Array.from({ length: 10 }, (_, i) => ({ slideIndex: i + 1, weight: 1 }));
    // 10 slides * 3s minimum = 30s > 5s of actual audio: infeasible.
    const plan = computeSlideTimingPlan(slides, 5, { minimumSlideDurationSeconds: 3 });
    assertContiguousAndBounded(plan, 5);
    expect(plan.minimumDurationRelaxed).toBe(true);
    for (const s of plan.slides) {
      expect(s.durationSeconds).toBeGreaterThan(0);
    }
  });

  it("uses the documented default minimum when none is supplied", () => {
    expect(DEFAULT_MINIMUM_SLIDE_DURATION_SECONDS).toBeGreaterThan(0);
    const slides: TimingSlideInput[] = [
      { slideIndex: 1, weight: 1000 },
      { slideIndex: 2, weight: 1 },
    ];
    const plan = computeSlideTimingPlan(slides, 20);
    for (const s of plan.slides) {
      expect(s.durationSeconds).toBeGreaterThanOrEqual(DEFAULT_MINIMUM_SLIDE_DURATION_SECONDS - 0.001);
    }
  });
});

describe("computeSlideTimingPlan - validation", () => {
  it("rejects zero slides", () => {
    expect(() => computeSlideTimingPlan([], 10)).toThrow(EmptySlideDeckError);
  });

  it("rejects zero audio duration", () => {
    expect(() => computeSlideTimingPlan([{ slideIndex: 1, weight: 1 }], 0)).toThrow(InvalidTimingAudioDurationError);
  });

  it("rejects negative audio duration", () => {
    expect(() => computeSlideTimingPlan([{ slideIndex: 1, weight: 1 }], -3)).toThrow(InvalidTimingAudioDurationError);
  });

  it("rejects NaN audio duration", () => {
    expect(() => computeSlideTimingPlan([{ slideIndex: 1, weight: 1 }], NaN)).toThrow(InvalidTimingAudioDurationError);
  });

  it("rejects Infinity audio duration", () => {
    expect(() => computeSlideTimingPlan([{ slideIndex: 1, weight: 1 }], Infinity)).toThrow(
      InvalidTimingAudioDurationError,
    );
  });

  it("rejects an invalid (non-positive) slide index", () => {
    expect(() => computeSlideTimingPlan([{ slideIndex: 0, weight: 1 }], 10)).toThrow(InvalidSlideIndexError);
    expect(() => computeSlideTimingPlan([{ slideIndex: -1, weight: 1 }], 10)).toThrow(InvalidSlideIndexError);
    expect(() => computeSlideTimingPlan([{ slideIndex: 1.5, weight: 1 }], 10)).toThrow(InvalidSlideIndexError);
  });

  it("rejects a duplicate slide index", () => {
    expect(() =>
      computeSlideTimingPlan(
        [
          { slideIndex: 1, weight: 1 },
          { slideIndex: 1, weight: 1 },
        ],
        10,
      ),
    ).toThrow(DuplicateSlideIndexError);
  });
});

describe("computeSlideWeightsFromScript", () => {
  it("weights a 1:1 slide-to-section mapping by the section's word count", () => {
    const slides = [slide(1, "s1")];
    const sections = [section("s1", "one two three four five")];
    expect(computeSlideWeightsFromScript(slides, sections)).toEqual([{ slideIndex: 1, weight: 5 }]);
  });

  it("splits one section's weight evenly across multiple slides that map to it (fan-out / duplicate mapping)", () => {
    const slides = [slide(1, "s1"), slide(2, "s1")];
    const sections = [section("s1", "one two three four")]; // 4 words
    expect(computeSlideWeightsFromScript(slides, sections)).toEqual([
      { slideIndex: 1, weight: 2 },
      { slideIndex: 2, weight: 2 },
    ]);
  });

  it("gives weight 0 to a slide whose mapping references a section id not present in sections (orphaned mapping)", () => {
    const slides = [slide(1, "does-not-exist")];
    const sections = [section("s1", "some content here")];
    expect(computeSlideWeightsFromScript(slides, sections)).toEqual([{ slideIndex: 1, weight: 0 }]);
  });

  it("gives weight 0 to a slide mapped to a section whose content is empty or whitespace-only", () => {
    const slides = [slide(1, "s1"), slide(2, "s2")];
    const sections = [section("s1", ""), section("s2", "   ")];
    expect(computeSlideWeightsFromScript(slides, sections)).toEqual([
      { slideIndex: 1, weight: 0 },
      { slideIndex: 2, weight: 0 },
    ]);
  });

  it("gives weight 0 for every slide when sections is empty (script has no section metadata)", () => {
    const slides = [slide(1, "s1"), slide(2, "s2")];
    expect(computeSlideWeightsFromScript(slides, [])).toEqual([
      { slideIndex: 1, weight: 0 },
      { slideIndex: 2, weight: 0 },
    ]);
  });

  it("is unaffected by section array order - lookup is always by id", () => {
    const slides = [slide(1, "s2"), slide(2, "s1")];
    const sectionsInOrder = [section("s1", "aaa bbb"), section("s2", "ccc ddd eee")];
    const sectionsOutOfOrder = [section("s2", "ccc ddd eee"), section("s1", "aaa bbb")];
    expect(computeSlideWeightsFromScript(slides, sectionsInOrder)).toEqual(
      computeSlideWeightsFromScript(slides, sectionsOutOfOrder),
    );
  });

  it("feeds directly into computeSlideTimingPlan to produce a valid, bounded plan end-to-end", () => {
    const slides = [slide(1, "s1"), slide(2, "s2"), slide(3, "s2")];
    const sections = [section("s1", "a b c d e f g h"), section("s2", "x y")];
    const weights = computeSlideWeightsFromScript(slides, sections);
    const plan = computeSlideTimingPlan(weights, 10);
    assertContiguousAndBounded(plan, 10);
    // s1 (8 words) should get noticeably more than either half of s2 (2 words / 2 slides = 1 each).
    expect(plan.slides[0].durationSeconds).toBeGreaterThan(plan.slides[1].durationSeconds);
  });
});

describe("buildSlideTimingPlanForVideo - pinned-version provenance", () => {
  function deckVersion(scriptVersionId: string, slides: unknown[]) {
    return { scriptVersionId, slideJson: { slides } } as never;
  }
  function audioVersion(scriptVersionId: string) {
    return { scriptVersionId } as never;
  }
  function scriptVersion(sections: unknown[]) {
    return { contentJson: { sections } } as never;
  }

  it("throws ScriptProvenanceMismatchError when the pinned deck and pinned audio were generated from different script versions", () => {
    const deck = deckVersion("sv-A", [slide(1, "s1")]);
    const audio = audioVersion("sv-B");
    const script = scriptVersion([section("s1", "a b c")]);
    expect(() => buildSlideTimingPlanForVideo(deck, audio, script, 10)).toThrow(ScriptProvenanceMismatchError);
  });

  it("computes a valid plan when deck and audio share the same pinned script version", () => {
    const deck = deckVersion("sv-A", [slide(1, "s1"), slide(2, "s2")]);
    const audio = audioVersion("sv-A");
    const script = scriptVersion([section("s1", "a b"), section("s2", "c d e f")]);
    const plan = buildSlideTimingPlanForVideo(deck, audio, script, 12);
    assertContiguousAndBounded(plan, 12);
    expect(plan.slides[1].durationSeconds).toBeGreaterThan(plan.slides[0].durationSeconds);
  });

  it("falls back to equal weighting (never throws) when the pinned ScriptVersion row is unexpectedly null", () => {
    const deck = deckVersion("sv-A", [slide(1, "s1"), slide(2, "s2")]);
    const audio = audioVersion("sv-A");
    const plan = buildSlideTimingPlanForVideo(deck, audio, null, 10);
    assertContiguousAndBounded(plan, 10);
    expect(plan.slides.map((s) => s.durationSeconds)).toEqual([5, 5]);
  });
});
