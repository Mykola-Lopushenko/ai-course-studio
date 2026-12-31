import type { GenerationInput } from "../types";
import type { StagePrompt } from "./shared";
import { buildBriefAnalysisPrompt } from "./briefAnalysis";
import { buildResearchPrompt } from "./research";
import { buildStrategyPrompt } from "./strategy";
import { buildOutlinePrompt, buildOutlineModulePrompt, buildOutlineLessonPrompt } from "./outline";
import { buildScriptPrompt } from "./script";
import { buildScriptEditPrompt } from "./scriptEdit";
import { buildSlidesPrompt } from "./slides";
import { buildLearningOutcomesPrompt } from "./learningOutcomes";

export type { StagePrompt } from "./shared";

/**
 * Phase 3: per-stage prompt builder dispatch table, keyed by the same
 * `stage` string every other stage-keyed table in this codebase uses
 * (openaiProvider.ts's own STAGE_OUTPUT_SCHEMAS, generation.worker.ts's
 * stageSuccessHandlers). openaiProvider.ts looks up this table instead of
 * building a single generic placeholder prompt for every stage.
 */
const STAGE_PROMPT_BUILDERS: Record<string, (input: GenerationInput) => StagePrompt> = {
  brief_analysis: buildBriefAnalysisPrompt,
  research: buildResearchPrompt,
  strategy: buildStrategyPrompt,
  outline: buildOutlinePrompt,
  outline_module: buildOutlineModulePrompt,
  outline_lesson: buildOutlineLessonPrompt,
  script: buildScriptPrompt,
  script_edit: buildScriptEditPrompt,
  slides: buildSlidesPrompt,
  learning_outcomes_edit: buildLearningOutcomesPrompt,
};

/**
 * Builds the `{system, user}` prompt pair for `input.stage`. Returns
 * `undefined` for a stage with no dedicated builder (the caller should
 * have already rejected an unsupported stage via its own schema lookup -
 * see openaiProvider.ts's STAGE_OUTPUT_SCHEMAS check - before ever
 * reaching this call).
 */
export function buildStagePrompt(input: GenerationInput): StagePrompt | undefined {
  const builder = STAGE_PROMPT_BUILDERS[input.stage];
  return builder?.(input);
}
