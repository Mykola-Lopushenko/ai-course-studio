import type { GenerationInput } from "../types";
import { asRecord, asString, getStageInput, jsonSection, joinSections, section, withBaseSystemPrompt, type StagePrompt } from "./shared";

/**
 * "research" stage prompt - generates findings from the confirmed
 * canonical brief (research.service.ts's buildResearchInputSnapshot:
 * `canonicalBriefContent`) plus an optional scope note, producing
 * `researchAiOutputSchema`'s shape (`sources` + `claims`, claims citing
 * sources by a provider-invented `key`).
 *
 * Research Limitation (bakes the constraint directly into the prompt,
 * per this phase's requirement, rather than only hoping the model
 * behaves): this model has NO live web access in this task. It must never
 * claim to have browsed, searched, or retrieved anything live. Any
 * "source" it cites must come from material already present in the
 * context below (e.g. the author's own source materials) or must be
 * avoided entirely in favor of marking the underlying statement as an
 * "inference" rather than a "fact".
 *
 * Context excludes `canonicalBriefVersionId` (never referenced by this
 * stage's output).
 */
const STAGE_INSTRUCTIONS = `
Your task for this request: generate research findings to support building a course from the
confirmed canonical brief below, optionally narrowed by the scope note.

IMPORTANT - Research Limitation: you have NO live web access in this task. You cannot browse,
search, or retrieve anything in real time, and you must never claim to have done so. This changes
how you should produce "sources" and "claims":
- Only include a "source" entry (with a "url") when you are citing something that was actually
  given to you in the context below (e.g. one of the author's own source materials or research
  notes). Never invent a URL, publisher, or publication you cannot support from context.
- If you want to state something you believe to be generally true from your own background
  knowledge (not something you can point to a given source for), mark its claim as type
  "inference" with a "confidence" of "low" or "medium" and leave its "citationSourceKeys" empty.
  Do not represent general background knowledge as a cited "fact".
- Use type "fact" only for a claim backed by a "citationSourceKeys" entry pointing at a "sources"
  entry that is itself grounded in the given context - never a fact claim with no real citation.
- Clearly keep findings (what you observed/believe to be true) separate from strategic recommendations
  or course-design opinions - this stage reports findings only; it does not decide course strategy.

Each source needs a unique "key" (your own short id for this response, e.g. "src-1"), a "url", and
optionally a "title"/"publisher". Each claim needs "text", a "type" of "fact" or "inference", an
optional "confidence", and "citationSourceKeys" (the source keys it's citing - empty for an
inference with no backing source).
`.trim();

export function buildResearchPrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const canonicalBriefContent = asRecord(stageInput.canonicalBriefContent);
  const scopeNote = asString(stageInput.scopeNote);

  const user = joinSections(
    "# Confirmed canonical brief to research against",
    jsonSection("Canonical brief content", canonicalBriefContent),
    section("Scope note from the course author (optional - narrows what to focus research on)", scopeNote),
    "## Output requirements",
    "Return `sources` (possibly empty) and `claims` (possibly empty) as described above, " +
      "respecting the Research Limitation: no fabricated sources or URLs, and no claim of live web access.",
  );

  return {
    system: withBaseSystemPrompt(STAGE_INSTRUCTIONS),
    user,
  };
}
