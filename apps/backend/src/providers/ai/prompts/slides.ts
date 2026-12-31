import type { GenerationInput } from "../types";
import {
  asArray,
  asRecord,
  asString,
  getStageInput,
  instructionsSection,
  jsonSection,
  joinSections,
  withBaseSystemPrompt,
  type StagePrompt,
} from "./shared";

/**
 * "slides" stage prompt - builds a slide deck primarily from the lesson's
 * approved script (slides.service.ts's buildSlideDeckInputSnapshot:
 * `scriptContent`/`scriptSections`), mapping every slide back to the exact
 * script section it was built from, producing `slideDeckAiOutputSchema`'s
 * shape (`slides`, each a full `slideSchema` entry including `mapping`).
 *
 * Unlike the other upstream-content ids, `scriptVersionId` and each
 * script section's own `id` ARE kept in context and must be echoed back
 * verbatim in every slide's `mapping` - the output schema requires them
 * there (see slide.ts's slideScriptMappingSchema), so omitting them would
 * make a correct mapping impossible. `canonicalBriefVersionId`/
 * `strategyVersionId` are excluded (never referenced by this stage's
 * output). This stage never attempts .pptx/file generation - rendering an
 * approved deck to a file is a separate presentation-provider concern
 * (providers/presentation/*), not part of this prompt or this stage's job.
 */
const STAGE_INSTRUCTIONS = `
Your task for this request: build a slide deck for one lesson, based primarily on its approved
script below. You are producing structured slide data only - never attempt to generate an actual
.pptx file or any binary output; that is handled by a separate rendering step after your response.

Requirements:
- Base the deck primarily on the approved script - do not introduce lesson content that isn't
  supported by the script.
- Slides support the narration; they must NOT duplicate it verbatim. Each slide's "bullets" should
  be concise, scannable key points (a few words to a short phrase each), not full sentences copied
  from the script.
- Use the "layout" field to choose an appropriate layout per slide from exactly this set: "title",
  "title_body", "title_bullets", "section_divider", "callout", "two_column", "summary". Use "title"
  for the opening slide, "summary" for the closing slide, "section_divider" only for a genuine topic
  break within the lesson, and "callout"/"two_column" only where they genuinely fit the content -
  default to "title_bullets" for ordinary content slides.
- Add a "visual" suggestion (kind: "image", "diagram", "chart", or "icon", plus a short
  "description") only where a visual would genuinely help (e.g. illustrating a process or
  comparison) - not on every slide, and never a real image URL (none exists; this is a non-
  authoritative suggestion only).
- "notes" (speaker notes) should complement the slide, not repeat its bullets - add delivery
  guidance, extra detail from the script the slide itself omits, or a transition cue.
- EVERY slide must include a "mapping" with the exact "scriptVersionId" given below and the
  "scriptSectionId" of the script section it was built from (copy these ids exactly as given - do
  not invent or alter them). Include a short "excerpt" of the relevant script text in the mapping.
  No slide may be left without a mapping.
`.trim();

export function buildSlidesPrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const lessonTitle = asString(stageInput.lessonTitle) ?? "Untitled lesson";
  const scriptVersionId = asString(stageInput.scriptVersionId) ?? "unknown-script-version";
  const scriptContent = asString(stageInput.scriptContent);
  const scriptSections = asArray<{ id?: string; heading?: string; content?: string }>(stageInput.scriptSections);
  const canonicalBriefContent = asRecord(stageInput.canonicalBriefContent);

  const user = joinSections(
    `# Lesson: ${lessonTitle}`,
    `## scriptVersionId to use in every slide's mapping (copy exactly)\n${scriptVersionId}\n`,
    jsonSection(
      "Approved script's sections (each has a stable `id` - use it as `mapping.scriptSectionId` for the slide(s) built from it)",
      scriptSections,
    ),
    scriptContent ? `## Full approved script text (for reference/narration context)\n${scriptContent}\n` : "",
    jsonSection("Canonical brief content (audience, goals, constraints, style - for tone/level only)", canonicalBriefContent),
    instructionsSection(stageInput.instructions),
    "## Output requirements",
    "Return `slides`: a non-empty array, each with `id`, `order` (1-based, sequential), `title`, " +
      "optional `subtitle`/`layout`/`bullets`/`notes`/`visual`, and a required `mapping` " +
      "(`scriptVersionId`, `scriptSectionId`, optional `excerpt`) as described above.",
  );

  return {
    system: withBaseSystemPrompt(STAGE_INSTRUCTIONS),
    user,
  };
}
