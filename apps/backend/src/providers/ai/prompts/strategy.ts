import type { GenerationInput } from "../types";
import { asRecord, getStageInput, jsonSection, joinSections, withBaseSystemPrompt, type StagePrompt } from "./shared";

/**
 * "strategy" stage prompt - generates distinct course-positioning options
 * from the confirmed canonical brief (strategy.service.ts's
 * buildStrategyInputSnapshot: `canonicalBriefContent`) and, if a research
 * run was selected, its claims (`researchClaimsSummary`), producing
 * `strategyAiOutputSchema`'s shape (a flat list of `{label, content}`
 * options, `content` matching `strategyOptionContentSchema`).
 *
 * Context excludes `canonicalBriefVersionId`/`researchRunId` (never
 * referenced by this stage's output).
 */
const STAGE_INSTRUCTIONS = `
Your task for this request: propose at least two course-positioning strategy options for the
confirmed canonical brief below, informed by the research findings if any are provided.

The options must be genuinely, meaningfully different from each other - not superficial rewordings
of the same idea. Vary them along real strategic dimensions such as:
- instructional approach (e.g. project-first and hands-on vs. theory-first and comprehensive)
- structure and pacing (e.g. a short, fast track vs. a longer, deeper track)
- emphasis (e.g. practical job-readiness vs. conceptual mastery vs. a specific niche angle)
- delivery format or depth (e.g. concise video lessons with checkpoints vs. longer modules with
  exercises and projects)

Each option needs a short "label" and a "content" object with: "targetLearner", "promise",
"differentiator", "format", "duration", "depth", and optionally "pricingHypothesis",
"assumptions" (array), and "risks" (array). Ground every option in the canonical brief's actual
stated audience, goals, and constraints - do not propose an option that contradicts something the
author already specified. If research findings are provided, use them to sharpen at least one
option's positioning or assumptions (e.g. pricing, competitive differentiation), but do not treat
unsupported findings as more certain than their stated confidence suggests.
`.trim();

export function buildStrategyPrompt(input: GenerationInput): StagePrompt {
  const stageInput = getStageInput(input.payload);
  const canonicalBriefContent = asRecord(stageInput.canonicalBriefContent);
  const researchClaimsSummary = Array.isArray(stageInput.researchClaimsSummary)
    ? stageInput.researchClaimsSummary
    : null;

  const user = joinSections(
    "# Confirmed canonical brief to build strategy options from",
    jsonSection("Canonical brief content", canonicalBriefContent),
    jsonSection("Research findings to inform strategy (if any)", researchClaimsSummary),
    "## Output requirements",
    "Return `options`: at least two entries, each `{label, content}` as described above. " +
      "The options must differ meaningfully in approach, not just wording.",
  );

  return {
    system: withBaseSystemPrompt(STAGE_INSTRUCTIONS),
    user,
  };
}
