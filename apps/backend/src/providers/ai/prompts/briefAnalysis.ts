import type { GenerationInput } from "../types";
import { asRecord, getStageInput, jsonSection, joinSections, withBaseSystemPrompt, type StagePrompt } from "./shared";

/**
 * "brief_analysis" stage prompt - converts the course author's raw intake
 * submission (canonicalBrief.service.ts's buildBriefAnalysisInputSnapshot:
 * `courseBriefContent` = CourseBriefVersion.dataJson, plus any attached
 * source materials) into the AI-surfaced findings
 * (`briefAnalysisAiOutputSchema`: `recommendations` + `clarificationQuestions`)
 * a human then reviews and confirms into the canonical brief.
 *
 * Context deliberately excludes `basisBriefVersionId`/`sourceMaterialIds`
 * (internal DB ids never referenced by this stage's output) and includes
 * only non-binary summaries of each source material (kind/title/url/
 * noteText), not the full intake/source payload's every field.
 */
const STAGE_INSTRUCTIONS = `
Your task for this request: analyze the course author's intake submission below and propose the
findings needed to turn it into a confirmed "canonical brief" - the single source of truth every
later stage (research, strategy, outline, script, slides) will build from.

Produce two kinds of findings:
- "recommendations": one entry per gap, inconsistency, or improvement you notice in the intake.
  Each needs a short unique "key", a "kind" of exactly "missing_information", "inconsistency", or
  "recommendation", a one- or two-sentence "summary" explaining the finding in plain language, and
  an optional "suggestedValueJson" with a concrete proposed value where you have one (e.g. a
  suggested lesson length, or a narrower audience description).
- "clarificationQuestions": one entry per place where the intake is genuinely ambiguous and you
  cannot responsibly proceed without asking the author - each needs a "question" and, where useful,
  a short "reasonContext" explaining why you're asking.

Ground rules:
- Preserve the author's stated intent. Do not invent constraints, audiences, platforms, or goals
  they did not state - "missing_information" and "clarificationQuestions" exist precisely so you
  never have to guess at something unstated.
- Only raise a clarification question for something that actually blocks good downstream decisions
  (e.g. a genuinely mixed-signal answer). Do not ask about things the intake already answers clearly.
- If the intake is already clear and complete on a topic, do not manufacture a recommendation about
  it just to have more findings.
`.trim();

export function buildBriefAnalysisPrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const courseBriefContent = asRecord(stageInput.courseBriefContent);
  const sourceMaterials = Array.isArray(stageInput.sourceMaterials) ? stageInput.sourceMaterials : [];

  const user = joinSections(
    "# Course intake submission to analyze",
    jsonSection("Intake content (basics / audience & goals / style & constraints / research & sources)", courseBriefContent),
    jsonSection("Attached source materials (titles/links/notes the author provided)", sourceMaterials),
    "## Output requirements",
    "Return `recommendations` (possibly empty) and `clarificationQuestions` (possibly empty) as described above. " +
      "Every recommendation needs a unique `key`, a `kind`, and a `summary`. Every clarification question needs a `question`.",
  );

  return {
    system: withBaseSystemPrompt(STAGE_INSTRUCTIONS),
    user,
  };
}
