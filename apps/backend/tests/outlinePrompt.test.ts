import { describe, expect, it } from "vitest";
import { buildOutlinePrompt, buildOutlineModulePrompt, buildOutlineLessonPrompt } from "../src/providers/ai/prompts/outline";
import type { GenerationInput } from "../src/providers/ai/types";

/**
 * Regression coverage for a real bug (manual browser review, post-Task
 * 10): a fresh whole-outline generation was persisting lessons with zero
 * topics, even though outlineAiOutputSchema has always allowed a provider
 * to supply them and handleOutlineSuccess has always persisted whatever a
 * provider returns. The schema/stage-handler/persistence/API layers were
 * never the bug - outline.test.ts's "persists each lesson's generated
 * topics as Topic rows, in order" test already exercises all of those,
 * end to end, through the HTTP API. It still passed throughout this
 * regression because it runs against the MOCK provider, whose
 * buildOutlineOutput() fixture (mockProvider.ts) hardcodes topics on every
 * lesson regardless of what the prompt actually says. That test proves
 * persistence is correct; it cannot prove the prompt asks for topics in
 * the first place - a real provider only produces what it's told to.
 *
 * This file closes that gap by asserting directly against the prompt
 * text buildOutlinePrompt() sends a real provider, independent of any
 * mock. Note: the system instructions already contained the bare word
 * "topics" before the fix, in an unrelated phrase ("not a random
 * grab-bag of topics") - a plain `.toContain("topics")` check against the
 * whole system prompt would therefore pass even on the buggy code and
 * prove nothing. To actually catch the regression, these tests check the
 * structured "Output requirements" section specifically - the part that
 * tells the model what the lessons array must contain, which had zero
 * mention of topics before this fix (verified against the pre-fix
 * committed version) and does now.
 */
describe("buildOutlinePrompt - the whole-outline prompt must ask for lesson topics", () => {
  function minimalInput(): GenerationInput {
    return {
      stage: "outline",
      payload: {
        stageInput: {
          canonicalBriefContent: { basics: { title: "Intro to Testing" } },
          strategyOptionsContent: { approach: "project-based" },
          researchClaimsSummary: null,
        },
      },
    };
  }

  function outputRequirementsOf(text: string): string {
    const marker = "Output requirements";
    const idx = text.indexOf(marker);
    expect(idx).toBeGreaterThanOrEqual(0);
    return text.slice(idx);
  }

  it("requires a `topics` array per lesson in its output-requirements text", () => {
    const prompt = buildOutlinePrompt(minimalInput());
    const outputRequirements = outputRequirementsOf(prompt.user);

    // This is the actual bug: before the fix, this section described the
    // lessons array as "(each with a title and optional objective/
    // duration)" - no mention of topics anywhere, so a real provider had
    // no reason to produce them for a fresh whole-outline generation.
    expect(outputRequirements.toLowerCase()).toContain("topics");
    expect(outputRequirements).toContain("`topics`");
  });

  it("tells the model every lesson needs 1-3 topics in the system instructions, not just as an incidental word", () => {
    const prompt = buildOutlinePrompt(minimalInput());

    // Specifically the quoted "topics" (plain titles) requirement phrasing
    // this fix added - distinct from the pre-existing, unrelated "a random
    // grab-bag of topics" phrase that was already in the system prompt
    // and would otherwise make a bare `.toContain("topics")` check here
    // pass regardless of whether the fix is present.
    expect(prompt.system).toContain('"topics"');
    expect(prompt.system.toLowerCase()).toMatch(/1-3 short "topics"/);
  });

  it("asks for lesson topics the same way whole-outline, targeted-module, and targeted-lesson generation each do", () => {
    const wholeOutline = buildOutlinePrompt(minimalInput());

    const moduleInput: GenerationInput = {
      stage: "outline_module",
      payload: {
        stageInput: {
          ...minimalInput().payload.stageInput,
          currentModule: { title: "Module One", lessons: [] },
        },
      },
    };
    const lessonInput: GenerationInput = {
      stage: "outline_lesson",
      payload: {
        stageInput: {
          ...minimalInput().payload.stageInput,
          currentLesson: { title: "Lesson One" },
        },
      },
    };
    const moduleRegen = buildOutlineModulePrompt(moduleInput);
    const lessonRegen = buildOutlineLessonPrompt(lessonInput);

    // All three stages' own output-requirements text must mention topics -
    // targeted module/lesson regeneration always did; whole-outline
    // generation now does too. Checking all three together guards against
    // this gap reopening for any one of them in the future.
    for (const p of [wholeOutline, moduleRegen, lessonRegen]) {
      expect(outputRequirementsOf(p.user).toLowerCase()).toContain("topics");
    }
  });
});
