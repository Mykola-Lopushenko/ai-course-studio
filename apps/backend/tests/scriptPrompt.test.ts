import { describe, expect, it } from "vitest";
import { buildScriptPrompt } from "../src/providers/ai/prompts/script";
import type { GenerationInput } from "../src/providers/ai/types";

/**
 * TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS",
 * item B: the Script prompt's own instructions have always told Claude to
 * "respect the lesson's expected duration" - but the prior audit found
 * that no actual duration ever reached this prompt, because
 * buildScriptInputSnapshot() never resolved one (fixed separately in
 * scripts.service.ts). This file asserts directly against the prompt text
 * buildScriptPrompt() sends a real provider: given a target
 * duration/word count in stageInput, the user-message text actually
 * states both a target duration and an approximate target word count -
 * independent of the mock provider, which would mask this the same way
 * outlinePrompt.test.ts's doc comment describes for topics.
 */
describe("buildScriptPrompt - target length context", () => {
  function minimalInput(overrides: Record<string, unknown> = {}): GenerationInput {
    return {
      stage: "script",
      payload: {
        stageInput: {
          lessonTitle: "Variables and data types",
          lessonObjective: "Understand how variables store data",
          moduleTitle: "Programming fundamentals",
          outlineTitle: "Intro to Testing",
          ...overrides,
        },
      },
    };
  }

  it("states the target lesson duration and an approximate target word count when both are given", () => {
    const prompt = buildScriptPrompt(
      minimalInput({ lessonDurationMinutes: 10, lessonTargetWordCount: 1500 }),
    );

    expect(prompt.user).toContain("Target lesson duration: 10 minutes");
    expect(prompt.user).toContain("Target narration length: approximately 1500 words");
  });

  it("uses singular 'minute' for a 1-minute lesson", () => {
    const prompt = buildScriptPrompt(
      minimalInput({ lessonDurationMinutes: 1, lessonTargetWordCount: 150 }),
    );

    expect(prompt.user).toContain("Target lesson duration: 1 minute");
    expect(prompt.user).not.toContain("1 minutes");
  });

  it("omits the target-length section entirely when no duration is given, rather than rendering a confusing 'null minutes' line", () => {
    const prompt = buildScriptPrompt(minimalInput());

    expect(prompt.user).not.toContain("Target lesson duration");
    expect(prompt.user).not.toContain("Target narration length");
    expect(prompt.user).not.toContain("null");
  });

  it("tells the model natural coverage matters more than hitting the word count exactly (no padding instruction)", () => {
    const prompt = buildScriptPrompt(
      minimalInput({ lessonDurationMinutes: 10, lessonTargetWordCount: 1500 }),
    );

    expect(prompt.user.toLowerCase()).toContain("do not pad");
  });
});

/**
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", tests D/E/F:
 * the prompt must unambiguously say the word target is a TOTAL across all
 * sections (not per section), and must tell Claude not to return a
 * standalone `content` field - the exact ambiguity the prior audit traced
 * a real truncation to.
 */
describe("buildScriptPrompt - sections-only narration contract", () => {
  function minimalInput(overrides: Record<string, unknown> = {}): GenerationInput {
    return {
      stage: "script",
      payload: {
        stageInput: {
          lessonTitle: "Variables and data types",
          lessonObjective: "Understand how variables store data",
          moduleTitle: "Programming fundamentals",
          outlineTitle: "Intro to Testing",
          ...overrides,
        },
      },
    };
  }

  // Test D: the target applies to the TOTAL narration across all sections.
  it("states the target word count is a TOTAL across all sections combined", () => {
    const prompt = buildScriptPrompt(
      minimalInput({ lessonDurationMinutes: 10, lessonTargetWordCount: 1500 }),
    );

    expect(prompt.user).toContain("approximately 1500 words TOTAL, across ALL of your \"sections\" combined");
  });

  // Test E: explicitly says the target is NOT per section.
  it("explicitly states the word target is not per section", () => {
    const prompt = buildScriptPrompt(
      minimalInput({ lessonDurationMinutes: 10, lessonTargetWordCount: 1500 }),
    );

    expect(prompt.user.toLowerCase()).toContain("not per section");
  });

  // Test F: tells Claude not to return a standalone `content` field, and not
  // to duplicate narration into another field.
  it("tells the model to return sections only, never a separate standalone content field", () => {
    const prompt = buildScriptPrompt(minimalInput());

    expect(prompt.system).toContain(
      "Write the narration ONCE, as an ordered list of \"sections\"",
    );
    expect(prompt.user.toLowerCase()).toContain("do not return a separate, standalone `content` field");
    expect(prompt.user.toLowerCase()).not.toContain("the full script text");
  });

  // Confirms the prompt no longer offers `sections` as merely optional, and
  // that the five illustrative structure names remain just examples, not a
  // fixed required count (task's explicit "do not require exactly five
  // sections").
  it("keeps the intro/explanation/example/practice/wrap-up structure illustrative, not a required fixed count", () => {
    const prompt = buildScriptPrompt(minimalInput());

    expect(prompt.system).toContain("do not require exactly these five parts");
    expect(prompt.system.toLowerCase()).not.toContain("exactly five sections");
    expect(prompt.user.toLowerCase()).not.toContain("optionally `sections`");
  });
});
