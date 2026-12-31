import type { GenerationInput } from "../types";
import {
  asRecord,
  asString,
  getStageInput,
  instructionsSection,
  jsonSection,
  joinSections,
  section,
  withBaseSystemPrompt,
  type StagePrompt,
} from "./shared";

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": "script_edit" stage prompt - a sibling
 * of "script" (prompts/script.ts), NOT a modification of it. Revises only
 * the selected passage already resolved and bounded by
 * scripts.service.ts's `buildScriptEditInputSnapshot` (the selected text
 * itself, plus a small amount of surrounding block context) - this prompt
 * never receives, and must never be asked to return, the rest of the
 * script. The structured output it must produce (`scriptEditAiOutputSchema`
 * - `replacementText` only) is deliberately the smallest possible contract,
 * enforced by claudeProvider.ts's own STAGE_OUTPUT_SCHEMAS entry.
 */
const COMMAND_INSTRUCTIONS: Record<string, string> = {
  make_simpler:
    "Rewrite the selected passage to be SIMPLER and easier to understand - plainer language, shorter " +
    "sentences - while keeping the same core meaning.",
  make_more_detailed:
    "Rewrite the selected passage with MORE DETAIL - expand on the idea with additional explanation, " +
    "staying consistent with the surrounding context.",
  add_example:
    "Rewrite the selected passage to ADD A CONCRETE, CONSISTENT EXAMPLE illustrating the idea, in " +
    "addition to what is already there.",
  shorten:
    "Rewrite the selected passage to be SHORTER and more concise, preserving its essential meaning.",
  custom: "Revise the selected passage according to the course author's custom instruction below.",
};

const STAGE_INSTRUCTIONS = `
Your task for this request: revise ONLY the selected passage of a lesson script below, according to the
requested action.

Requirements:
- Revise ONLY the selected passage. You are not given the rest of the script, and your reply must not
  attempt to reconstruct, summarize, or return it.
- Preserve the passage's meaning and its continuity with the surrounding context shown below, except to
  the extent the requested action itself asks you to change length, detail, or examples.
- Match the tone and style already established by the surrounding context and the course brief below.
- Return ONLY the replacement text for the selected passage, as plain text - no markdown, no formatting
  markup, no surrounding quotation marks, no labels, no explanation of what you changed.
- Do not echo the surrounding context back - it is given only so your replacement reads naturally in
  place; your reply is the replacement passage alone.
`.trim();

export function buildScriptEditPrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const lessonTitle = asString(stageInput.lessonTitle) ?? "Untitled lesson";
  const lessonObjective = asString(stageInput.lessonObjective);
  const moduleTitle = asString(stageInput.moduleTitle);
  const outlineTitle = asString(stageInput.outlineTitle);
  const canonicalBriefContent = asRecord(stageInput.canonicalBriefContent);
  const command = asString(stageInput.command) ?? "custom";
  const selectedText = asString(stageInput.selectedText) ?? "";
  const surrounding = asRecord(stageInput.surroundingContext) ?? {};
  const previousBlockText = asString(surrounding.previousBlockText);
  const blockText = asString(surrounding.blockText);
  const nextBlockText = asString(surrounding.nextBlockText);

  const actionInstruction = COMMAND_INSTRUCTIONS[command] ?? COMMAND_INSTRUCTIONS.custom;

  const user = joinSections(
    "# Targeted script edit",
    section("Course / outline", outlineTitle),
    section("Module", moduleTitle),
    section("Lesson title", lessonTitle),
    section("Lesson objective", lessonObjective),
    jsonSection("Canonical brief content (audience, goals, constraints, style)", canonicalBriefContent),
    "## Requested action",
    actionInstruction,
    instructionsSection(stageInput.instructions),
    "## Surrounding context (for continuity only - do not rewrite this)",
    previousBlockText ? `Preceding text: "${previousBlockText}"\n` : "",
    `Full text of the passage's own block: "${blockText ?? selectedText}"\n`,
    nextBlockText ? `Following text: "${nextBlockText}"\n` : "",
    "## Selected passage to revise",
    `"${selectedText}"`,
    "## Output requirements",
    "Return `replacementText`: the plain text that replaces the selected passage above, and nothing else " +
      "- not the surrounding context, not the rest of the script, no extra fields.",
  );

  return {
    system: withBaseSystemPrompt(STAGE_INSTRUCTIONS),
    user,
  };
}
