import type { GenerationInput } from "../types";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  bulletList,
  getStageInput,
  instructionsSection,
  jsonSection,
  joinSections,
  section,
  withBaseSystemPrompt,
  type StagePrompt,
} from "./shared";

/**
 * "script" stage prompt - writes one lesson's instructional script from
 * the full course/module/lesson/outline/strategy/brief context already
 * resolved by scripts.service.ts's buildScriptInputSnapshot, plus optional
 * free-text regeneration `instructions`, producing `scriptAiOutputSchema`'s
 * shape (`lessonTitle`, `objectives`, required non-empty `sections`,
 * optional `sourceReferences`).
 *
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE": this prompt
 * previously asked for BOTH a flat `content` field ("the full script
 * text") AND, separately, `sections` - with nothing defining how the two
 * related. A real, audited truncation (10-minute lesson, ~1,500-word
 * target, truncated at a 4,500-token budget that should have been enough
 * for a single ~1,500-word pass) traced to exactly that ambiguity: nothing
 * stopped Claude from writing the same narration once in `content` and
 * again, broken up, across `sections`. `sections` is now the ONLY
 * narration surface this prompt asks for - there is no `content` field to
 * duplicate into, and the instructions below say so explicitly, repeatedly,
 * and in the output-requirements line itself, not just once in passing.
 *
 * Context excludes `lessonId`/`moduleId`/`outlineVersionId`/
 * `canonicalBriefVersionId`/`strategyVersionId`/`researchRunId` (internal
 * ids never referenced by this stage's output) and `sourceMaterialKeys`'
 * own `id`s (only their labels are shown - this stage's output has no
 * field to echo a source material id back into).
 */
const STAGE_INSTRUCTIONS = `
Your task for this request: write the full instructional script for one specific lesson, using the
lesson/module/outline/strategy/brief context below.

Requirements:
- Actually teach the lesson - explain the concept, walk through a concrete example, and show how it
  applies - rather than restating the lesson title/objective in different words. Avoid generic
  filler ("in this lesson we will learn about...", "let's dive in!") that could apply to any lesson.
- Respect the lesson's own objective and the module/course it belongs to - stay consistent with the
  outline's stated scope for this lesson (do not cover material that belongs to a different lesson).
- Respect the approved strategy's chosen depth, tone, and target learner (e.g. a beginner-focused,
  fast-track strategy should produce a different script than a comprehensive, deep-theory one for
  the same topic).
- Respect the target length given below where one is given - write enough content to naturally cover
  the lesson at that length, without padding just to hit the number exactly; natural coverage of the
  material matters more than hitting an exact word count.
- Write the narration ONCE, as an ordered list of "sections" (each with a "heading" and its own
  "content"), e.g. introduction, explanation, example, practice/application, wrap-up - whatever
  structure actually fits this lesson's content. Sections are how you ORGANIZE the narration, not an
  invitation to write additional narration beyond it - do not require exactly these five parts, and
  do not write the same material again in a different field.
- If source materials are listed below, you may draw on them, but do not fabricate specifics (names,
  numbers, quotes) that aren't actually given to you.
`.trim();

export function buildScriptPrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const lessonTitle = asString(stageInput.lessonTitle) ?? "Untitled lesson";
  const lessonObjective = asString(stageInput.lessonObjective);
  // Task 10 (Outline Workspace), decision 3: lesson topics, now resolved
  // by scripts.service.ts's buildScriptInputSnapshot alongside the
  // lesson's title/objective.
  const lessonTopics = asArray<string>(stageInput.lessonTopics).filter((t): t is string => typeof t === "string");
  // TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS":
  // resolved by scripts.service.ts's buildScriptInputSnapshot from the
  // lesson's own authoritative `duration` field - see that function's doc
  // comment. Both are null when the lesson has no duration set, in which
  // case the "Target length" section below is omitted entirely rather than
  // rendering a confusing "Target lesson duration: null minutes" line.
  const lessonDurationMinutes = asNumber(stageInput.lessonDurationMinutes);
  const lessonTargetWordCount = asNumber(stageInput.lessonTargetWordCount);
  const moduleTitle = asString(stageInput.moduleTitle);
  const outlineTitle = asString(stageInput.outlineTitle);
  const canonicalBriefContent = asRecord(stageInput.canonicalBriefContent);
  const sourceMaterialKeys = asArray<{ label?: string }>(stageInput.sourceMaterialKeys);
  const sourceLabels = sourceMaterialKeys
    .map((s) => (typeof s?.label === "string" ? s.label : null))
    .filter((label): label is string => Boolean(label));

  const user = joinSections(
    "# Lesson to write a script for",
    section("Course / outline", outlineTitle),
    section("Module", moduleTitle),
    section("Lesson title", lessonTitle),
    section("Lesson objective", lessonObjective),
    lessonTopics.length > 0 ? `## Lesson topics to cover\n${bulletList(lessonTopics)}\n` : "",
    lessonDurationMinutes != null
      ? section(
          "Target length",
          `Target lesson duration: ${lessonDurationMinutes} minute${lessonDurationMinutes === 1 ? "" : "s"}` +
            (lessonTargetWordCount != null
              ? `\nTarget narration length: approximately ${lessonTargetWordCount} words TOTAL, across ALL of ` +
                `your "sections" combined - not per section (natural coverage matters more than hitting this ` +
                `number exactly - do not pad). Example/practice/wrap-up sections are ways of structuring this ` +
                `same total narration budget, not additional narration on top of it.`
              : ""),
        )
      : "",
    jsonSection("Canonical brief content (audience, goals, constraints, style)", canonicalBriefContent),
    sourceLabels.length > 0 ? `## Attached source materials (titles only)\n${sourceLabels.join(", ")}\n` : "",
    instructionsSection(stageInput.instructions),
    "## Output requirements",
    "Return `lessonTitle` (matching the lesson above), a non-empty `objectives` array, a non-empty " +
      "`sections` array (each with a non-empty `heading` and non-empty `content` - this is the ENTIRE " +
      "script's narration, written once, organized into sections - see the target length above for how " +
      "much total narration across all sections together), and optionally `sourceReferences` (only for " +
      "sources you were actually given above - never invent a citation). Do NOT return a separate, " +
      "standalone `content` field alongside `sections` - `sections` is the only place your narration " +
      "goes, and nothing you write there should be repeated in another field. Do not include a word " +
      "count or duration estimate - that is computed separately, not part of your output.",
  );

  return {
    system: withBaseSystemPrompt(STAGE_INSTRUCTIONS),
    user,
  };
}
