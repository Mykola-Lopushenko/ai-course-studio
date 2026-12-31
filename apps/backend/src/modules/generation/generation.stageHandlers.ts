import type { Prisma, GenerationJob as PrismaGenerationJob } from "@prisma/client";
import { buildLearningOutcomesResultPayload } from "../canonicalBrief/learningOutcomes.service";
import type { GenerationResult } from "../../providers/ai/types";
import { handleBriefAnalysisSuccess } from "../canonicalBrief/canonicalBrief.service";
import { handleResearchSuccess } from "../research/research.service";
import { handleStrategySuccess } from "../strategy/strategy.service";
import {
  handleOutlineSuccess,
  handleOutlineModuleSuccess,
  handleOutlineLessonSuccess,
} from "../outline/outline.service";
import { handleScriptSuccess, buildScriptEditResultPayload } from "../scripts/scripts.service";
import { handleSlideDeckSuccess } from "../slides/slides.service";
import { handleVoiceSuccess } from "../voice/voice.service";
import { handleVideoSuccess } from "../video/video.service";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { handleSlidePlanSuccess } from "./slidePlanExecution";

type Tx = Prisma.TransactionClient;

export type StageSuccessHandler = (
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
  /** B5.4: set by the Course-first completion for a dependent stage whose basis was superseded while generating (born-STALE publication). */
  context?: { staleOnArrival: boolean },
) => Promise<{ targetType: string; targetId: string }>;

/**
 * Dispatch table consumed by generation.worker.ts's single completion
 * transaction (Task 3B, final correction 2: stage-specific output
 * persistence, credit reconciliation, and the SUCCEEDED transition are one
 * transactional success boundary). A stage with no entry here - Task 3A's
 * placeholder/default stages, or any future stage not yet implemented -
 * gets no target row; the job still completes exactly as it did before
 * Task 3B existed. Adding a stage here is the only change
 * generation.worker.ts itself needs for a new stage to persist output.
 */
export const stageSuccessHandlers: Record<string, StageSuccessHandler> = {
  brief_analysis: handleBriefAnalysisSuccess,
  research: handleResearchSuccess,
  strategy: handleStrategySuccess,
  outline: handleOutlineSuccess,
  // Task 10 (Outline Workspace), decision 8: targeted module/lesson
  // regeneration stages - same dispatch-table mechanism, new entries only.
  outline_module: handleOutlineModuleSuccess,
  outline_lesson: handleOutlineLessonSuccess,
  script: handleScriptSuccess,
  slides: handleSlideDeckSuccess,
  voice: handleVoiceSuccess,
  // TASK 15A (Video Generation Foundation): same dispatch-table mechanism,
  // one more entry - see video.service.ts's handleVideoSuccess.
  video: handleVideoSuccess,
  // A4-R3-4B: persists the validated stage result through R3-3 inside the worker's success transaction.
  [SLIDE_PLAN_GENERATION_STAGE]: handleSlidePlanSuccess,
  // Deliberately NO "script_edit" entry here - see stageResultPayloadBuilders
  // below for why.
};

export type StageResultPayloadBuilder = (
  job: PrismaGenerationJob,
  result: GenerationResult,
) => Record<string, unknown> | undefined;

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": a second, parallel, optional dispatch
 * table alongside `stageSuccessHandlers` above - for a stage whose success
 * is a small, user-facing PROPOSAL rather than an immediately-persisted
 * domain row. `stageSuccessHandlers` exists specifically to create a target
 * row and return `{targetType, targetId}`; forcing a proposal-only stage
 * into that same shape would mean either fabricating a fake target row (one
 * that doesn't correspond to any real persisted entity) or awkwardly
 * special-casing "this handler sometimes returns undefined" into every
 * caller of that table. A separate table keeps both mechanisms simple and
 * keeps generation.worker.ts itself completely generic: it never checks
 * `job.stage === "script_edit"` by name anywhere, only looks up both tables
 * by stage.
 *
 * A stage listed here has its builder's return value written onto that
 * job's own `resultPayloadJson` column (see generation.worker.ts's
 * `runClaimedJob`) - never a domain table, never exposed on the wire
 * wholesale (generation.service.ts's `toWireJob` only ever derives a narrow,
 * already-validated, stage-specific field from it, e.g.
 * `scriptEditProposal`). A stage with no entry here (every stage except
 * "script_edit" today) simply leaves that column `null`, exactly as before
 * this task. Like `stageSuccessHandlers`, a builder that throws rolls back
 * the whole success transaction and is treated as an ordinary generation
 * failure (credits released, job marked FAILED/FAILED_VALIDATION) - see
 * `buildScriptEditResultPayload`'s own doc comment in scripts.service.ts.
 */
export const stageResultPayloadBuilders: Record<string, StageResultPayloadBuilder> = {
  script_edit: buildScriptEditResultPayload,
  // UX-3C.5C/5D: proposal-only stage, same mechanism (validated proposal on the job row, never a Brief write).
  learning_outcomes_edit: buildLearningOutcomesResultPayload,
};
