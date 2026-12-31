import type {
  GenerationJob as PrismaGenerationJob,
  GenerationJobStatus as PrismaGenerationJobStatus,
  GenerationQuote as PrismaGenerationQuote,
} from "@prisma/client";
import { Prisma } from "@prisma/client";
import type {
  CreateGenerationJobInput,
  GenerationJob,
  GenerationJobStatus,
  GenerationQuote,
} from "@ai-course-builder/shared";
import { scriptEditProposalSchema } from "@ai-course-builder/shared";
import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { INTAKE_TRANSACTION_OPTIONS, lockAndReadOwnedCourse, mapIntakeDbError, withIntakeTransaction } from "../courses/courses.intakeLock";
import { readCurrentCanonicalBrief } from "../courses/courses.canonicalLock";
import {
  InsufficientCreditsError,
  recordReserveEntry,
  releaseFullReservation,
  releaseValidatedReservation,
  ReservedBalanceGuardError,
  reserveCredits,
} from "../billing/billing.service";
import { SlidePlanReservationRefusal, validateSlidePlanReservation } from "./slidePlanReservationValidation";
import {
  ActiveBriefAnalysisIndexViolation,
  BRIEF_ANALYSIS_STAGE,
  activeBriefAnalysisJobExists,
  findActiveBriefAnalysisJob,
  isActiveBriefAnalysisIndexViolation,
} from "./briefAnalysisActiveJob";
import { archivedCourseError, assertCourseLanguageSupported, assertOutlineTargetEditable, assertScriptBasisCurrent, assertSourcesFresh, isCourseArchived } from "./creationGuards";
import { assertFrozenDependenciesCurrent } from "../lifecycle/dependencyValidators";
import { assertNoHeldConflict, assertNoLearningOutcomesHoldOrActive } from "./heldJobGuard";
import { isEpisodeOwner } from "./briefAnalysisOwnership";
import { buildBriefAnalysisInputSnapshot } from "../canonicalBrief/canonicalBrief.service";
import { assertLearningOutcomesBaseCurrent, buildLearningOutcomesInputSnapshot, toWireLearningOutcomesProposal } from "../canonicalBrief/learningOutcomes.service";
import { predecessorEvidence, readFrozenSeedPredecessor } from "../canonicalBrief/canonicalBrief.seed";
import { selectSeedPredecessor } from "../canonicalBrief/canonicalBrief.predecessor";
import { buildResearchInputSnapshot } from "../research/research.service";
import { assertResearchRunUsableForStrategy, assertStrategyBasisForOutline, buildStrategyInputSnapshot } from "../strategy/strategy.service";
import {
  buildOutlineInputSnapshot,
  buildOutlineModuleInputSnapshot,
  buildOutlineLessonInputSnapshot,
} from "../outline/outline.service";
import { buildScriptInputSnapshot, buildScriptEditInputSnapshot } from "../scripts/scripts.service";
import { buildSlideDeckInputSnapshot } from "../slides/slides.service";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { assertSlidePlanQuoteBasisCurrent, buildSlidePlanQuote, createSlidePlanJob, resolveSlidePlanProvider } from "./slidePlanGeneration";
import { buildVoiceInputSnapshot } from "../voice/voice.service";
import {
  buildVideoInputSnapshot,
  VIDEO_CREDITS_PLACEHOLDER_PENDING_PRICING_DECISION,
} from "../video/video.service";
import { ttsCharacterCountToCredits } from "../../providers/tts/pricing";
import { buildStagePrompt } from "../../providers/ai/prompts";
import { computeProviderUsdCost, usdCostToCredits } from "../../providers/ai/pricing";
import { resolveMaxOutputTokensForStage } from "../../providers/ai/claudeProvider";

/**
 * Fixed-rate MVP cost model, kept ONLY for stages that will actually run on
 * the mock provider - i.e. whenever `resolveProviderForStage(stage)`
 * resolves to anything other than "anthropic" (today: `AI_PROVIDER=mock`,
 * or the "slides" stage, which is always pinned to mock regardless of
 * `AI_PROVIDER` - see resolveProviderForStage below). There is no real
 * provider cost to derive a token-based estimate from in that case, so
 * this flat placeholder remains exactly as it always has (there is no cost
 * driver for a stage with no real provider
 * cost). See estimateCreditsForStage below for the real-provider path,
 * which replaces this flat number with a token-ceiling estimate instead.
 */
const FLAT_RATE_ESTIMATED_CREDITS = 100;
const QUOTE_TTL_MINUTES = 15;

/**
 * Conservative safety margin applied to the character-based input-token
 * approximation used by the real-provider quote ceiling below (see
 * estimateInputTokensForPrompt). A plain chars/4 heuristic is a rough
 * average, not a worst case; this multiplier biases the estimate upward
 * so the reservation stays a true ceiling even when a given prompt's
 * actual tokenization is less efficient than that average (e.g. denser
 * punctuation/JSON structure, non-English content).
 */
const INPUT_TOKEN_ESTIMATE_SAFETY_MARGIN = 1.2;

/**
 * Rough, deliberately conservative input-token estimate for a resolved
 * stage prompt, used only to compute a quote-time reservation CEILING -
 * never the actual charge (see claudeProvider.ts, which prices the real
 * usage Claude reports). Approximates ~4 characters per token (a common,
 * widely-used rule of thumb for English text) and then inflates that by
 * INPUT_TOKEN_ESTIMATE_SAFETY_MARGIN, rounding up, so the estimate errs
 * toward reserving slightly too much rather than too little.
 */
function estimateInputTokensForPrompt(system: string, user: string): number {
  const charCount = system.length + user.length;
  return Math.ceil((charCount / 4) * INPUT_TOKEN_ESTIMATE_SAFETY_MARGIN);
}

/**
 * Task 3B: resolves each stage's rich, stage-specific input once at
 * quote-creation time and embeds it under `costDriversJson.stageInput`.
 * This is the integration mechanism that lets Task 3B stages carry resolved
 * input (which canonical brief version, which research run, ...) through
 * Task 3A's existing, unmodified job-creation/reservation code path:
 * `createGenerationJob` already copies `quote.costDriversJson` verbatim into
 * `GenerationJob.inputSnapshot` and needs no changes at all for this to
 * work. Each stage's own `buildXInputSnapshot` function (in that stage's own
 * module) is the single place that knows how to resolve its input; this
 * function only dispatches to it. A stage with no case here (Task 3A's
 * placeholder stages, or any future stage not yet implemented) gets the
 * unchanged Task 3A flat-rate envelope with no `stageInput` key at all.
 */
async function estimateCreditsForStage(
  courseId: string,
  stage: string,
  stageInput: Record<string, unknown> | undefined,
): Promise<{ estimatedCredits: number; costDriversJson: Prisma.InputJsonValue }> {
  // A4-R3-4A: slide_plan has its OWN quote path (R3-1 integer ceiling). It must never reach the generic estimator below.
  if (stage === SLIDE_PLAN_GENERATION_STAGE) {
    return buildSlidePlanQuote(prisma, courseId, stageInput);
  }

  const base = { model: "flat-rate-v0", baseCredits: FLAT_RATE_ESTIMATED_CREDITS };

  let resolvedStageInput: Record<string, unknown> | undefined;
  switch (stage) {
    case "brief_analysis":
      resolvedStageInput = await buildBriefAnalysisInputSnapshot(courseId);
      break;
    case "research":
      resolvedStageInput = await buildResearchInputSnapshot(courseId, {
        scopeNote: typeof stageInput?.scopeNote === "string" ? stageInput.scopeNote : undefined,
      });
      break;
    case "strategy":
      resolvedStageInput = await buildStrategyInputSnapshot(courseId, {
        researchRunId: typeof stageInput?.researchRunId === "string" ? stageInput.researchRunId : undefined,
      });
      break;
    case "outline":
      // Task 4: no client-supplied stageInput - always resolved from the
      // course's current approved upstream artifacts. See
      // outline.service.ts's buildOutlineInputSnapshot doc comment.
      resolvedStageInput = await buildOutlineInputSnapshot(courseId);
      break;
    case "outline_module":
      // Task 10 (Outline Workspace), decision 8/9: targeted module
      // regeneration - the client supplies `moduleId` (and optional
      // instructions); every other piece of context is resolved
      // server-side exactly like the whole-outline "outline" stage above.
      // See outline.service.ts's buildOutlineModuleInputSnapshot.
      resolvedStageInput = await buildOutlineModuleInputSnapshot(courseId, {
        moduleId: typeof stageInput?.moduleId === "string" ? stageInput.moduleId : undefined,
        instructions: typeof stageInput?.instructions === "string" ? stageInput.instructions : undefined,
      });
      break;
    case "outline_lesson":
      // Task 10 (Outline Workspace), decision 8/9: targeted lesson
      // regeneration - same pattern as "outline_module" above, one level
      // down. See outline.service.ts's buildOutlineLessonInputSnapshot.
      resolvedStageInput = await buildOutlineLessonInputSnapshot(courseId, {
        lessonId: typeof stageInput?.lessonId === "string" ? stageInput.lessonId : undefined,
        instructions: typeof stageInput?.instructions === "string" ? stageInput.instructions : undefined,
      });
      break;
    case "script":
      // Task 5: the only client-supplied input is which lesson (and
      // optional instructions) - every other piece of context (approved
      // outline version, brief, strategy, research) is resolved from the
      // course's current approved upstream artifacts. See
      // scripts.service.ts's buildScriptInputSnapshot doc comment.
      resolvedStageInput = await buildScriptInputSnapshot(courseId, {
        lessonId: typeof stageInput?.lessonId === "string" ? stageInput.lessonId : undefined,
        instructions: typeof stageInput?.instructions === "string" ? stageInput.instructions : undefined,
      });
      break;
    case "learning_outcomes_edit":
      // UX-3C.5C/5D: the client supplies only {baseVersionId, baseRevision, operation, scope, instructions}; the outcomes themselves come from the SAVED draft. The execution
      // gate is evaluated inside the builder, so a disabled stage never writes a quote row.
      resolvedStageInput = await buildLearningOutcomesInputSnapshot(courseId, stageInput);
      break;
    case "script_edit":
      // TASK "AI-ASSISTED SCRIPT EDITING": a targeted edit of a SELECTION
      // within the lesson's current working draft - a sibling of "script"
      // above, not a replacement for it. `stageInput` here is the FULL
      // client-supplied payload (lessonId, baseScriptVersionId, the
      // current working RichTextDoc, selection, command, optional
      // instructions) - validated in full by
      // `buildScriptEditInputSnapshot` (via `scriptEditRequestInputSchema`)
      // rather than picked apart field-by-field here, since this stage's
      // input is materially richer than every other stage's. See that
      // function's own doc comment in scripts.service.ts for why the
      // selected text is extracted from THIS submitted document rather
      // than from the persisted ScriptVersion.
      resolvedStageInput = await buildScriptEditInputSnapshot(courseId, stageInput);
      break;
    case "slides":
      // Task 6: the only client-supplied input is which lesson (and
      // optional instructions) - the lesson's approved ScriptVersion and
      // all other context are resolved server-side. See
      // slides.service.ts's buildSlideDeckInputSnapshot doc comment.
      resolvedStageInput = await buildSlideDeckInputSnapshot(courseId, {
        lessonId: typeof stageInput?.lessonId === "string" ? stageInput.lessonId : undefined,
        instructions: typeof stageInput?.instructions === "string" ? stageInput.instructions : undefined,
      });
      break;
    case "voice":
      // Task 14: the only client-supplied input is which lesson, which
      // voice, and optional voiceSettings/instructions - the lesson's
      // approved ScriptVersion and the narration character count are
      // resolved server-side. See voice.service.ts's
      // buildVoiceInputSnapshot doc comment.
      resolvedStageInput = await buildVoiceInputSnapshot(courseId, {
        lessonId: typeof stageInput?.lessonId === "string" ? stageInput.lessonId : undefined,
        voiceId: typeof stageInput?.voiceId === "string" ? stageInput.voiceId : undefined,
        voiceSettings:
          stageInput?.voiceSettings && typeof stageInput.voiceSettings === "object"
            ? (stageInput.voiceSettings as Record<string, unknown>)
            : undefined,
        instructions: typeof stageInput?.instructions === "string" ? stageInput.instructions : undefined,
      });
      break;
    case "video":
      // TASK 15A (Video Generation Foundation): the only client-supplied
      // input is which lesson - the lesson's approved SlideDeckVersion
      // and approved AudioVersion are both resolved server-side. See
      // video.service.ts's buildVideoInputSnapshot doc comment.
      resolvedStageInput = await buildVideoInputSnapshot(courseId, {
        lessonId: typeof stageInput?.lessonId === "string" ? stageInput.lessonId : undefined,
      });
      break;
    default:
      resolvedStageInput = undefined;
  }

  // Design decision 6: real-provider stages get a conservative,
  // backend-computed reservation CEILING instead of the flat-rate
  // placeholder - never calculated on the frontend. Mock-provider stages
  // (today: every stage while AI_PROVIDER=mock, plus "slides" always -
  // see resolveProviderForStage) keep the exact, unmodified flat-rate
  // envelope below, because there is no real provider cost to derive a
  // ceiling from and existing tests assert this exact shape (e.g.
  // outline.test.ts's "estimatedCredits === 100" / "costDriversJson.
  // stageInput.moduleId" assertions for a mock-provider outline_module
  // quote).
  const { provider, model } = resolveProviderForStage(stage);

  // Task 14 Decision 4: voice's cost driver (characters) is structurally
  // different from both the real-provider token-ceiling path and the
  // flat-rate placeholder path below, so it gets its own dedicated
  // early-return BEFORE either of those - never pressed through the
  // anthropic-token-ceiling logic (there is no "anthropic" provider
  // involved here at all), and never the flat-rate placeholder (there IS
  // a real, known, per-character provider cost to compute, even for the
  // mock provider's own deterministic pricing entry).
  if (stage === "voice") {
    const characterCount =
      resolvedStageInput && typeof resolvedStageInput.characterCount === "number"
        ? resolvedStageInput.characterCount
        : 0;
    const estimatedCredits = ttsCharacterCountToCredits(provider, model, characterCount);
    return {
      estimatedCredits,
      costDriversJson: {
        model: `${provider}:${model}`,
        pricingModel: "tts-character-rate-v1",
        characterCount,
        targetGrossMargin: env.TARGET_GROSS_MARGIN,
        usdPerCredit: env.USD_PER_CREDIT,
        ...(resolvedStageInput ? { stageInput: resolvedStageInput } : {}),
      } as Prisma.InputJsonValue,
    };
  }

  // TASK 15A instruction 12: video's cost driver has no real provider
  // spend yet (MockVideoRenderer, zero external cost) and no decided
  // business price - a dedicated early-return, mirroring voice's own
  // early-return immediately above, so video never falls through to
  // either the real-provider token-ceiling path (there is no AI provider
  // involved) or gets silently treated as just another flat-rate
  // placeholder stage indistinguishable from one that simply has no
  // pricing model written yet. See video.service.ts's
  // VIDEO_CREDITS_PLACEHOLDER_PENDING_PRICING_DECISION for exactly where
  // this unresolved pricing decision lives and why.
  if (stage === "video") {
    return {
      estimatedCredits: VIDEO_CREDITS_PLACEHOLDER_PENDING_PRICING_DECISION,
      costDriversJson: {
        model: `${provider}:${model}`,
        pricingModel: "video-placeholder-pending-decision-v0",
        ...(resolvedStageInput ? { stageInput: resolvedStageInput } : {}),
      } as Prisma.InputJsonValue,
    };
  }

  const prompt = provider === "anthropic"
    ? buildStagePrompt({ stage, payload: { stageInput: resolvedStageInput ?? {} } })
    : undefined;

  if (provider === "anthropic" && prompt) {
    // A stage with no real prompt builder (e.g. a synthetic/placeholder
    // test stage with no actual generation logic yet - see
    // generation.test.ts's GENERIC_TEST_STAGE) has nothing for a
    // real-provider ceiling to be computed from, regardless of
    // AI_PROVIDER - it falls through to the same flat-rate placeholder
    // every mock-provider stage gets below, rather than failing. Only a
    // stage that genuinely has a dedicated prompt builder (every real
    // pipeline stage - brief_analysis/research/strategy/outline/script)
    // takes the real-usage-ceiling path.
    const estimatedInputTokens = estimateInputTokensForPrompt(prompt.system, prompt.user);
    // resolveMaxOutputTokensForStage() is the EXACT SAME function
    // claudeProvider.ts calls to pick this request's real max_tokens (see
    // that file) - calling it here too, with the same (stage,
    // resolvedStageInput) this quote already resolved, is what guarantees
    // the quote can never reserve for fewer output tokens than the
    // provider is actually allowed to generate (the task's CRITICAL
    // requirement) - a single shared formula, not two independently
    // maintained ones. For every stage except "script" this still
    // resolves to DEFAULT_MAX_TOKENS, exactly as before.
    const maxOutputTokens = resolveMaxOutputTokensForStage(stage, resolvedStageInput);

    const providerUsdCost = computeProviderUsdCost(
      provider,
      model,
      { inputTokens: estimatedInputTokens, outputTokens: maxOutputTokens },
      "none", // No cache_control is ever set on this request today - see pricing.ts's CacheTtl doc comment.
    );
    const estimatedCredits = usdCostToCredits(providerUsdCost);

    // Design decision 6: record the calculation inputs in costDriversJson
    // so the quote is auditable after the fact (what tokens/rates/margin
    // produced this ceiling), without exposing raw provider pricing
    // calculations to the frontend beyond the final estimatedCredits
    // number (design decision 8) - costDriversJson is a server-side/audit
    // field, not rendered as a pricing breakdown in the UI.
    const realProviderBase = {
      model: `${provider}:${model}`,
      pricingModel: "real-usage-ceiling-v1",
      estimatedInputTokens,
      maxOutputTokens,
      providerUsdCost,
      targetGrossMargin: env.TARGET_GROSS_MARGIN,
      usdPerCredit: env.USD_PER_CREDIT,
      baseCredits: estimatedCredits,
    };

    return {
      estimatedCredits,
      costDriversJson: (resolvedStageInput
        ? { ...realProviderBase, stageInput: resolvedStageInput }
        : realProviderBase) as Prisma.InputJsonValue,
    };
  }

  return {
    estimatedCredits: FLAT_RATE_ESTIMATED_CREDITS,
    costDriversJson: (resolvedStageInput ? { ...base, stageInput: resolvedStageInput } : base) as Prisma.InputJsonValue,
  };
}

/**
 * Resolves which AI provider/model a newly created GenerationJob should be
 * recorded with, for a given stage.
 *
 * For every stage except "slides", this is simply the globally configured
 * `env.AI_PROVIDER` (and its matching model, if real).
 *
 * "slides" is a deliberate, hardcoded exception: it ALWAYS gets
 * provider="mock"/model="mock", regardless of what `env.AI_PROVIDER` is
 * set to. Why: Gamma is the intended production slide-generation
 * provider, but Gamma is not yet implemented (an architecture conflict
 * being resolved separately, out of scope here) - so slides must stay on
 * the deterministic mock provider in production until that's resolved.
 * Without this guard, setting AI_PROVIDER=anthropic globally would silently
 * route slide-generation jobs to the Anthropic text provider too, which is
 * explicitly NOT what should happen (slides are not a text-completion
 * problem the way brief/research/strategy/outline/script are, and Claude
 * is not the designated slide provider).
 *
 * Deliberately NOT introducing a `SLIDES_PROVIDER` env var yet - that is
 * explicitly out of scope for this change. This is a small, local,
 * clearly-named override so it's easy to find and replace with a real
 * Gamma-aware resolver later, without having to go hunt for an inline
 * conditional buried inside `createGenerationJob`.
 */
export function resolveProviderForStage(stage: string): { provider: string; model: string } {
  // A4-R3-4A: explicit, server-only decision; never inherits the generic default below.
  if (stage === SLIDE_PLAN_GENERATION_STAGE) {
    return resolveSlidePlanProvider();
  }
  if (stage === "slides") {
    return { provider: "mock", model: "mock" };
  }
  // TASK 15A (Video Generation Foundation): "video" is always mock in
  // Task 15A - there is no real renderer yet (see providers/video/
  // registry.ts), so there is nothing env.AI_PROVIDER could meaningfully
  // select between. Mirrors the "slides" exemption immediately above for
  // the same reason: this is not a text-completion/AI-provider concept at
  // all, and letting AI_PROVIDER leak into it would be a silent, wrong
  // behavior change the moment someone sets AI_PROVIDER=anthropic.
  if (stage === "video") {
    return { provider: "mock", model: "mock" };
  }
  // Task 14 Decision 2: Voice is never routed through AI_PROVIDER at all -
  // it reads its own, independent TTS_PROVIDER env var, mirroring exactly
  // how "slides" above is deliberately exempted from the global
  // AI_PROVIDER switch (a different, unrelated kind of provider entirely).
  if (stage === "voice") {
    return {
      provider: env.TTS_PROVIDER,
      model: env.TTS_PROVIDER === "elevenlabs" ? env.ELEVENLABS_MODEL_ID : "mock",
    };
  }
  return {
    provider: env.AI_PROVIDER,
    model: env.AI_PROVIDER === "anthropic" ? env.ANTHROPIC_MODEL : "mock",
  };
}

const JOB_STATUS_TO_WIRE: Record<PrismaGenerationJobStatus, GenerationJobStatus> = {
  QUEUED: "queued",
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  FAILED_VALIDATION: "failed_validation",
  PAUSED_FOR_CREDITS: "paused_for_credits",
  CANCEL_REQUESTED: "cancel_requested",
  CANCELLED: "cancelled",
  // Fix2B / D46: a protective hold is its own wire status (never reported as failed or succeeded; the reservation is still held).
  OPERATOR_HOLD: "operator_hold",
};

export function toWireQuote(quote: PrismaGenerationQuote): GenerationQuote {
  return {
    id: quote.id,
    workspaceId: quote.workspaceId,
    courseId: quote.courseId,
    stage: quote.stage,
    estimatedCredits: quote.estimatedCredits,
    costDriversJson: quote.costDriversJson as Record<string, unknown>,
    expiresAt: quote.expiresAt.toISOString(),
    createdAt: quote.createdAt.toISOString(),
  };
}

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": derives the narrow, validated
 * `scriptEditProposal` wire field from the job's raw, internal
 * `resultPayloadJson` column - the ONLY thing ever exposed from that
 * column. Deliberately `null` for every stage other than "script_edit",
 * and deliberately `safeParse` (never `.parse`/throw): a read path must
 * never 500 on a job whose stored payload doesn't happen to match the
 * current schema (e.g. hypothetically, a future schema change) - it simply
 * reports no proposal rather than failing the whole job read.
 */
function toWireScriptEditProposal(job: PrismaGenerationJob): GenerationJob["scriptEditProposal"] {
  if (job.stage !== "script_edit" || !job.resultPayloadJson) {
    return null;
  }
  const parsed = scriptEditProposalSchema.safeParse(job.resultPayloadJson);
  return parsed.success ? parsed.data : null;
}

export function toWireJob(job: PrismaGenerationJob): GenerationJob {
  return {
    id: job.id,
    courseId: job.courseId,
    userId: job.userId,
    stage: job.stage,
    status: JOB_STATUS_TO_WIRE[job.status],
    quoteId: job.quoteId,
    idempotencyKey: job.idempotencyKey,
    attempt: job.attempt,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
    // Design decision 8: denormalized job-result snapshot of the actual
    // whole-credit charge (the immutable ledger CHARGE entry remains the
    // billing source of truth - this is only an audit/UI convenience
    // mirror of it). Null until the job succeeds and reconciliation runs.
    actualCreditsUsed: job.actualCreditsUsed,
    scriptEditProposal: toWireScriptEditProposal(job),
    learningOutcomesProposal: toWireLearningOutcomesProposal(job),
    startedAt: job.startedAt?.toISOString() ?? null,
    completedAt: job.completedAt?.toISOString() ?? null,
    createdAt: job.createdAt.toISOString(),
  };
}

export async function createGenerationQuote(
  workspaceId: string,
  courseId: string,
  stage: string,
  stageInput?: Record<string, unknown>,
): Promise<GenerationQuote> {
  const owned = await getOwnedCourse(workspaceId, courseId); // 404s if not owned.

  // F46: slide_plan keeps its OWN quote body (R3-1 integer ceiling, cost drivers, fingerprint and generation-mode semantics, all UNCHANGED) but is persisted exactly like the generic stages: the quote is
  // built OUTSIDE the lock (read-only, no provider), then ONE short transaction takes the Course lock FIRST, decides archive, REVALIDATES the frozen script basis against the current approved
  // script under that lock and only then writes the quote row. No credit, ledger or job row is touched, and no external call happens inside the transaction.
  if (stage === SLIDE_PLAN_GENERATION_STAGE) {
    const { estimatedCredits, costDriversJson } = await estimateCreditsForStage(courseId, stage, stageInput);
    const slideQuote = await withIntakeTransaction(prisma, async (tx) => {
      const course = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
      if (isCourseArchived(course)) throw archivedCourseError();
      assertCourseLanguageSupported(course); // R5.FIX2: the slide_plan quote refuses a non-English course too, before anything is written
      await assertSlidePlanQuoteBasisCurrent(tx, courseId, costDriversJson);
      return tx.generationQuote.create({
        data: { workspaceId, courseId, stage, estimatedCredits, costDriversJson, expiresAt: new Date(Date.now() + QUOTE_TTL_MINUTES * 60 * 1000) },
      });
    });
    return toWireQuote(slideQuote);
  }

  // F71: the early, NON-authoritative archive refusal applies to the GENERIC stages only, exactly as before F46 (after ownership, before the estimate). slide_plan keeps its pre-F46 error
  // precedence (input validation, script/lesson resolution, availability first); its archive decision is the authoritative one made under the Course lock above.
  if (isCourseArchived(owned)) throw archivedCourseError();

  // The stage snapshot and the estimate are built OUTSIDE the lock (they only read, and nothing here calls a provider); the Course lock is never held across that work.
  const { estimatedCredits, costDriversJson } = await estimateCreditsForStage(courseId, stage, stageInput);

  // AUTHORITATIVE acceptance of the quote: one short transaction, Course lock FIRST (the lock archive and restore take). Under it the course is re-read, archive is decided, and the
  // snapshot built above is REVALIDATED against the current authoritative state with the same validators job creation uses - a stale snapshot is refused, never persisted. The
  // quote row is written through the transaction client. No nested transaction, no provider call, no financial row is touched.
  const quote = await withIntakeTransaction(prisma, async (tx) => {
    const course = await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    if (isCourseArchived(course)) throw archivedCourseError();
    await assertGenericCreationValid(tx, courseId, course, { stage, costDriversJson: costDriversJson as Prisma.JsonValue });
    return tx.generationQuote.create({
      data: { workspaceId, courseId, stage, estimatedCredits, costDriversJson, expiresAt: new Date(Date.now() + QUOTE_TTL_MINUTES * 60 * 1000) },
    });
  });
  return toWireQuote(quote);
}

async function findExistingJobByIdempotencyKey(
  courseId: string,
  stage: string,
  idempotencyKey: string,
): Promise<PrismaGenerationJob | null> {
  return prisma.generationJob.findUnique({
    where: { courseId_stage_idempotencyKey: { courseId, stage, idempotencyKey } },
  });
}

/**
 * UX-3C.5A.4A.2a (C). The stages whose job creation consumes a canonical-dependent quote. Their job-creation transaction takes the Course row lock FIRST (the A.3 protocol,
 * courses.intakeLock.ts) and re-validates the quote's recorded basis against the CURRENT state read under that lock; every other stage is unchanged.
 *
 * TRANSACTION AND LOCK ORDER of the existing job creation (inspected before this change): reserveCredits (one conditional UPDATE on the workspace balance row) -> GenerationJob insert
 * (foreign-key KEY SHARE on Course, Quote, User) -> RESERVE ledger insert. Nothing in that path or in any other path takes the balance row (or a job row) and THEN the Course row, so adding
 * the Course lock as the new first step creates Course -> Balance -> Job, never a reverse order. Quote validation, idempotency (the pre-transaction lookup and the unique-key race fallback),
 * the credit reservation and the job lifecycle are unchanged. No provider call or other external operation happens inside the transaction.
 *
 * WHAT IS (NOT) RECONSTRUCTED: the snapshot is still built at QUOTE time (it prices the stage and is copied verbatim into the job, unchanged). This transaction does not rebuild it; it verifies
 * that the basis the snapshot recorded is still the current one: brief_analysis -> the latest CourseBriefVersion; research / strategy / outline -> the current canonical brief (and, for a
 * strategy with research, a still-usable, compatible research run). A superseded basis is refused (409 QUOTE_BASIS_SUPERSEDED) and the caller must request a new quote; a quote without a
 * readable recorded basis is refused too (fail closed).
 */
const CANONICAL_BEARING_STAGES: ReadonlySet<string> = new Set(["brief_analysis", "research", "strategy", "outline", "outline_module", "outline_lesson"]);

/** F32: the outline stage family. outline_module / outline_lesson quotes embed the SAME upstream snapshot as "outline" (buildOutlineInputSnapshot) plus a target id, so they are revalidated the same way. */
const OUTLINE_STAGE_FAMILY: ReadonlySet<string> = new Set(["outline", "outline_module", "outline_lesson"]);

export async function assertQuoteBasisCurrent(
  tx: Prisma.TransactionClient,
  courseId: string,
  quote: { stage: string; costDriversJson: Prisma.JsonValue | null },
): Promise<void> {
  const supersededError = () =>
    new CodedHttpError(409, "QUOTE_BASIS_SUPERSEDED", "The course changed since this quote was created. Request a new quote and try again.");
  const stageInput = (quote.costDriversJson as { stageInput?: Record<string, unknown> } | null)?.stageInput;

  if (quote.stage === "brief_analysis") {
    const expected = stageInput?.basisBriefVersionId;
    if (typeof expected !== "string") throw supersededError();
    const latest = await tx.courseBriefVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
    if (!latest || latest.id !== expected) throw supersededError();
    return;
  }

  const expected = stageInput?.canonicalBriefVersionId;
  if (typeof expected !== "string") throw supersededError();
  const current = await readCurrentCanonicalBrief(tx, courseId);
  if (!current || current.id !== expected) throw supersededError();

  // UX-3C.5A.4A.2b (F29): an outline quote records the Strategy it was built on; the job may only be created while that Strategy is still the valid approved one.
  if (OUTLINE_STAGE_FAMILY.has(quote.stage)) {
    const strategyVersionId = typeof stageInput?.strategyVersionId === "string" ? stageInput.strategyVersionId : null;
    const course = await tx.course.findUnique({ where: { id: courseId } });
    await assertStrategyBasisForOutline(tx, {
      courseId,
      strategyVersionId,
      approvedStrategyVersionId: course?.approvedStrategyVersionId ?? null,
      currentCanonicalId: current.id,
    });
    // F32 + Fix2/F36: a targeted regeneration may only run against the EXACT target identity the immutable quote recorded. Durable chain, all re-read under the Course lock:
    //   Course -> (current canonical, checked above) -> Strategy (checked above) -> OutlineVersion (recorded outlineVersionId) -> Module (recorded moduleId) -> Lesson (recorded lessonId).
    // Any missing recorded id, mismatch, superseded outline version or unverifiable row is refused with QUOTE_BASIS_SUPERSEDED; nothing is invented and the quote is never rebased.
    if (quote.stage === "outline_module" || quote.stage === "outline_lesson") {
      const recordedOutlineId = stageInput?.outlineVersionId;
      const recordedModuleId = stageInput?.moduleId;
      if (typeof recordedOutlineId !== "string" || typeof recordedModuleId !== "string") throw supersededError();
      let moduleId = recordedModuleId;
      if (quote.stage === "outline_lesson") {
        const lessonId = stageInput?.lessonId;
        if (typeof lessonId !== "string") throw supersededError();
        const lesson = await tx.lesson.findUnique({ where: { id: lessonId } });
        if (!lesson || lesson.courseId !== courseId || lesson.moduleId !== recordedModuleId) throw supersededError();
        moduleId = lesson.moduleId;
      }
      const mod = await tx.module.findUnique({ where: { id: moduleId } });
      if (!mod || mod.courseId !== courseId || mod.outlineVersionId !== recordedOutlineId) throw supersededError();
      const outlineVersion = await tx.outlineVersion.findUnique({ where: { id: recordedOutlineId } });
      if (!outlineVersion || outlineVersion.courseId !== courseId || outlineVersion.canonicalBriefVersionId !== current.id) throw supersededError();
      // The outline version's OWN Strategy must still be valid (null = the supported Strategy-independent shape, not checked) and agree with the Strategy the quote recorded.
      if (outlineVersion.strategyVersionId !== null) {
        if (strategyVersionId !== null && outlineVersion.strategyVersionId !== strategyVersionId) throw supersededError();
        await assertStrategyBasisForOutline(tx, {
          courseId,
          strategyVersionId: outlineVersion.strategyVersionId,
          approvedStrategyVersionId: course?.approvedStrategyVersionId ?? null,
          currentCanonicalId: current.id,
        });
      }
      // Superseded: a newer outline version (a fork / regeneration) exists, so this module is no longer part of the course's current outline.
      const latest = await tx.outlineVersion.findFirst({ where: { courseId }, orderBy: { version: "desc" } });
      if (!latest || latest.id !== outlineVersion.id) throw supersededError();
    }
  }

  if (quote.stage === "strategy" && typeof stageInput?.researchRunId === "string") {
    const run = await tx.researchRun.findUnique({ where: { id: stageInput.researchRunId } });
    if (!run || run.courseId !== courseId) throw new HttpError(404, "Research run not found");
    assertResearchRunUsableForStrategy(run, current.id);
  }
}

/**
 * UX-3C.5A.4B.3(-Fix1). The validators that decide whether a frozen snapshot may still be ACCEPTED (as a quote, F23, or as a job). Runs inside a Course-locked transaction, after the
 * archive decision. Order: existing canonical/outline basis (canonical-bearing stages), G-C outline target, effective source evidence, script chain. Read-only; takes no further lock.
 */
export { assertCourseLanguageSupported }; // R5.FIX2: the guard lives in creationGuards (shared with the slide_plan path); re-exported here for existing importers

async function assertGenericCreationValid(
  tx: Prisma.TransactionClient,
  courseId: string,
  course: Awaited<ReturnType<typeof lockAndReadOwnedCourse>>,
  quote: { stage: string; costDriversJson: Prisma.JsonValue | null },
): Promise<void> {
  assertCourseLanguageSupported(course); // R5.FIX: English is the only supported course language; a legacy non-English course is refused BEFORE any reservation
  if (CANONICAL_BEARING_STAGES.has(quote.stage)) await assertQuoteBasisCurrent(tx, courseId, quote);
  await assertOutlineTargetEditable(tx, courseId, quote.stage, (quote.costDriversJson as { stageInput?: Record<string, unknown> } | null)?.stageInput);
  await assertSourcesFresh(tx, courseId, quote);
  await assertSeedPredecessorCurrent(tx, courseId, quote);
  await assertLearningOutcomesBaseCurrent(tx, courseId, course, quote);
  await assertScriptBasisCurrent(tx, course, quote);
  // B5.3 (F39 / F42 / F43 / F48): the frozen dependency chains of script (outline + strategy basis), script_edit, slides, voice and video, still under the same Course lock and before any reservation.
  await assertFrozenDependenciesCurrent(tx, course, quote);
  // Fix2B / D43: a held job of the same stage for the same lesson blocks a NEW paid request (quote and acceptance), before any reservation. Replay is decided before this function runs.
  await assertNoHeldConflict(tx, courseId, quote.stage, (quote.costDriversJson as { stageInput?: Record<string, unknown> } | null)?.stageInput);
  await assertNoLearningOutcomesHoldOrActive(tx, courseId, quote.stage); // FIX2 (item 3)
}

/**
 * UX-3C.5C/5D (D-N3). A brief_analysis quote freezes the seed predecessor (identity, status, monotonic revision, content fingerprint). It may be accepted only while that evidence is
 * still exactly the current predecessor; otherwise the NEW quote is refused before any reservation (the user requests a fresh quote explicitly - never a silent re-selection).
 * A quote without the key (created before this change) fails closed.
 */
async function assertSeedPredecessorCurrent(
  tx: Prisma.TransactionClient,
  courseId: string,
  quote: { stage: string; costDriversJson: Prisma.JsonValue | null },
): Promise<void> {
  if (quote.stage !== "brief_analysis") return;
  const stageInput = (quote.costDriversJson as { stageInput?: Record<string, unknown> } | null)?.stageInput;
  const frozen = readFrozenSeedPredecessor({ stageInput });
  if (frozen === undefined) {
    throw new CodedHttpError(409, "QUOTE_BASIS_SUPERSEDED", "The brief changed since this estimate was prepared. Request a new estimate.");
  }
  const current = await selectSeedPredecessor(tx, courseId);
  const same =
    frozen === null
      ? current === null
      : current !== null && JSON.stringify(predecessorEvidence(current)) === JSON.stringify(frozen);
  if (!same) throw new CodedHttpError(409, "QUOTE_BASIS_SUPERSEDED", "The brief changed since this estimate was prepared. Request a new estimate.");
}

/**
 * UX-3C.5A.4B.3 (D3 / F9). A job already accepted for this (course, stage, idempotencyKey) is returned ONLY when it was created from the SAME quote; the same key with a
 * different quote is a 409 IDEMPOTENCY_KEY_CONFLICT. Replay never reserves, inserts a ledger row, creates a job or calls a provider.
 */
function replayOrConflict(existing: PrismaGenerationJob, quoteId: string): GenerationJob {
  if (existing.quoteId !== quoteId) {
    throw new CodedHttpError(409, "IDEMPOTENCY_KEY_CONFLICT", "This idempotency key was already used with a different quote.");
  }
  return toWireJob(existing);
}

/**
 * Creates a GenerationJob by atomically reserving the quote's estimated
 * credits. Never invokes the AI provider - that happens later, out of band,
 * in generation.worker.ts. Idempotent: a duplicate request carrying the
 * same idempotencyKey for the same course/stage returns the job created by
 * the first request rather than reserving credits a second time.
 *
 * ORDER (generic stages), UX-3C.5A.4B.3 + Fix1 (F24):
 *   1. ownership: the course is owned; the quote exists and belongs to this workspace and course (404 otherwise) - before ANY replay is revealed.
 *   2. FAST REPLAY (a hit only): an existing job for (course, quote.stage, key) is returned (same quote) or refused (409 conflict), EVEN IF the quote has since expired, the course
 *      was archived or its dependencies changed. A MISS decides nothing: no rejection is made outside the lock.
 *   3. ONE transaction, Course lock FIRST for every generic stage (Course -> Balance -> Job -> Ledger): replay is re-checked AFTER the lock; only then, for a genuinely new request:
 *      expired quote (400), consumed quote (409), D7 archive (409), basis / outline target / source / script guards, then (A.4B.4 / D1, brief_analysis only) an existing ACTIVE job of the
 *      Course -> 409 ACTIVE_JOB_EXISTS before anything is reserved (unless a same-key twin is then visible: D9 replay re-check), then reserve + job + ledger atomically. The partial unique index is the final authority: its exact violation on the
 *      brief_analysis insert rolls everything back and, after the same-key lookup of step 4, is reported as the same 409.
 *   4. an unexpected error (unique violation, lost commit acknowledgement, dropped connection) looks the key up again: the same-quote job is returned; one absent read is NOT
 *      proof of rollback, so otherwise the ORIGINAL error is rethrown and the client's same-key retry either replays a committed job or creates exactly one.
 * slide_plan keeps its own contract (createSlidePlanJob, effective-key replay) UNCHANGED.
 */
export async function createGenerationJob(
  workspaceId: string,
  userId: string,
  courseId: string,
  input: CreateGenerationJobInput,
): Promise<GenerationJob> {
  await getOwnedCourse(workspaceId, courseId);

  const quote = await prisma.generationQuote.findUnique({ where: { id: input.quoteId } });
  if (!quote || quote.workspaceId !== workspaceId || quote.courseId !== courseId) {
    throw new HttpError(404, "Quote not found");
  }

  // A4-R3-4A: slide_plan has bound idempotency (D12), active-job uniqueness (D6) and a script-snapshot check, so it
  // is created by its own module (its expiry-before-replay contract is preserved exactly; D3 does not change it).
  if (quote.stage === SLIDE_PLAN_GENERATION_STAGE) {
    if (quote.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(400, "Quote has expired; request a new quote");
    }
    const { job } = await createSlidePlanJob(prisma, {
      workspaceId,
      userId,
      courseId,
      quote,
      clientRequestId: input.idempotencyKey,
    });
    return toWireJob(job);
  }

  // FAST PATH ONLY: a confirmed existing job for this authorised (course, stage, key) is decided here. A MISS decides nothing - no expiry, consumed-quote, archive or dependency
  // rejection happens outside the Course lock (UX-3C.5A.4B.3-Fix1 / F24), because a competing request may commit the matching job after this read and an early rejection would
  // hide it. Every rejection for a genuinely new request is made below, under the lock, after the authoritative replay re-check.
  const existingJob = await findExistingJobByIdempotencyKey(courseId, quote.stage, input.idempotencyKey);
  if (existingJob) {
    return replayOrConflict(existingJob, quote.id);
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const course = await lockAndReadOwnedCourse(tx, workspaceId, courseId); // 1. Course lock FIRST, ownership re-confirmed (404 if gone)
      // 2-4. authoritative replay: the authorised idempotency scope (course, quote.stage, key). Same quote -> existing job; different quote -> conflict (decided by the caller below).
      const replay = await tx.generationJob.findUnique({
        where: { courseId_stage_idempotencyKey: { courseId, stage: quote.stage, idempotencyKey: input.idempotencyKey } },
      });
      if (replay) return { job: replay, replayed: true as const };
      // 5. a genuinely new request: the pre-existing precedence (expiry 400, then consumed-quote 409) and then archive, dependency and source guards.
      if (quote.expiresAt.getTime() <= Date.now()) throw new HttpError(400, "Quote has expired; request a new quote");
      // A quote may only ever back one job. If it's already consumed by a *different* idempotency key, this is a genuinely new request trying to reuse a spent quote.
      const consumed = await tx.generationJob.findUnique({ where: { quoteId: quote.id } });
      if (consumed) throw new HttpError(409, "This quote has already been used to create a job");
      // D7: authoritative archive guard, under the same lock archive and restore take.
      if (isCourseArchived(course)) throw archivedCourseError();
      // basis / G-C / D6 / D4 (creation-time only, read-only, no extra lock).
      await assertGenericCreationValid(tx, courseId, course, quote);
      // 6. A.4B.4 / D1: at most one ACTIVE brief_analysis job per Course. Decided under the Course lock, AFTER the replay re-check above (so it can never hide a valid replay) and BEFORE
      // any credit is reserved. Only this stage is restricted. The partial unique index remains the final authority (see the job insert below).
      if (quote.stage === BRIEF_ANALYSIS_STAGE && (await findActiveBriefAnalysisJob(tx, courseId))) {
        // A.4B.4-Fix4 / D9: the active job may be this very request's same-key twin, committed by a writer that bypasses the Course lock after the replay check above. Repeat the SAME authoritative
        // same-key lookup before refusing: a hit is a replay (replayOrConflict then decides same quote -> job / different quote -> IDEMPOTENCY_KEY_CONFLICT). An arbitrary active job is never
        // returned as a replay: without a same-key match the refusal stands. Nothing has been reserved at this point.
        const twin = await tx.generationJob.findUnique({
          where: { courseId_stage_idempotencyKey: { courseId, stage: quote.stage, idempotencyKey: input.idempotencyKey } },
        });
        if (twin) return { job: twin, replayed: true as const };
        throw activeBriefAnalysisJobExists();
      }
      // Atomic compare-and-swap: succeeds only if availableCredits >=
      // estimatedCredits, and is safe under concurrent callers reserving
      // against the same workspace (see billing.service.ts's
      // reserveCredits doc comment). Throwing InsufficientCreditsError here
      // aborts the whole transaction - no job row, no ledger entry.
      await reserveCredits(tx, workspaceId, quote.estimatedCredits);

      // Phase 2: the active AI provider is config-driven (env.ts), not
      // hardcoded - see providers/ai/registry.ts. `model` is written
      // alongside it here (rather than at job-success time in
      // generation.worker.ts) because, for a config-driven single model
      // per provider, the model is already fully known at job creation -
      // the same reasoning that already applies to `provider` itself.
      // resolveProviderForStage is the one place that also hardcodes the
      // "slides never reaches a real LLM provider" override - see its own
      // doc comment above.
      const { provider, model } = resolveProviderForStage(quote.stage);

      let createdJob: PrismaGenerationJob;
      try {
        createdJob = await tx.generationJob.create({
          data: {
            courseId,
            userId,
            stage: quote.stage,
            quoteId: quote.id,
            idempotencyKey: input.idempotencyKey,
            provider,
            model,
            inputSnapshot: quote.costDriversJson ?? undefined,
            status: "QUEUED",
          },
        });
      } catch (insertError) {
        // A.4B.4: ONLY the brief_analysis INSERT, ONLY the exact active-job index violation. The marker aborts this transaction (reservation rolled back with it); every other error is rethrown untouched.
        if (quote.stage === BRIEF_ANALYSIS_STAGE && isActiveBriefAnalysisIndexViolation(insertError)) throw new ActiveBriefAnalysisIndexViolation(insertError);
        throw insertError;
      }

      await recordReserveEntry(tx, {
        workspaceId,
        amount: quote.estimatedCredits,
        jobId: createdJob.id,
        quoteId: quote.id,
      });

      return { job: createdJob, replayed: false as const };
    }, { ...INTAKE_TRANSACTION_OPTIONS });

    // A replay found UNDER the lock gets the same same-quote / conflict decision as the lookup before it.
    return result.replayed ? replayOrConflict(result.job, quote.id) : toWireJob(result.job);
  } catch (err) {
    if (err instanceof InsufficientCreditsError) {
      throw new HttpError(402, err.message);
    }
    // A deliberate refusal decided UNDER the lock, after the locked replay re-check (archive, stale basis, expired / consumed quote, 404): final.
    if (err instanceof HttpError) throw err;
    // Anything else (a unique-constraint race with a concurrent duplicate, a lost commit acknowledgement, a dropped connection, a lock timeout) may or may not have committed:
    // look the key up again. A same-quote job is the (single) result; a different-quote job is a conflict. ONE absent read proves nothing about rollback, so the original
    // error is rethrown and the client's same-key retry replays a committed job or creates exactly one (the unique keys guarantee at most one reservation).
    const raced = await findExistingJobByIdempotencyKey(courseId, quote.stage, input.idempotencyKey).catch(() => null);
    if (raced) {
      return replayOrConflict(raced, quote.id);
    }
    // A.4B.4: the active-job index refused the insert and no same-key job exists: a DIFFERENT request owns the active slot. Nothing was reserved (the transaction rolled back).
    if (err instanceof ActiveBriefAnalysisIndexViolation) throw activeBriefAnalysisJobExists();
    // A Course lock timeout becomes the existing 503 INTAKE_BUSY; any other error is rethrown unchanged.
    throw mapIntakeDbError(err);
  }
}

async function getOwnedJob(workspaceId: string, jobId: string): Promise<PrismaGenerationJob> {
  const job = await prisma.generationJob.findUnique({ where: { id: jobId } });
  if (!job) {
    throw new HttpError(404, "Job not found");
  }
  // 404 (not 403) whether the job doesn't exist or belongs to another
  // workspace's course - same "don't confirm existence" reasoning as
  // courses.service.ts's findOwnedCourse.
  try {
    await getOwnedCourse(workspaceId, job.courseId);
  } catch {
    throw new HttpError(404, "Job not found");
  }
  return job;
}

/**
 * UX-3C.5C/5D. Minimal owner-scoped, course- and stage-scoped RECOVERY read: the newest jobs of ONE stage of ONE course, so a paid proposal that completed while the user was away
 * (closed tab, reload) can be found again without a new quote or a new charge. Bounded (default 10, max 20), newest first, read-only, no lock, no ledger, no provider. Exposes only the
 * existing narrow wire job (never the raw snapshot or result payload).
 */
export async function listCourseStageJobs(workspaceId: string, courseId: string, stage: string, limit: number, quoteId?: string, userId?: string): Promise<GenerationJob[]> {
  const course = await prisma.course.findFirst({ where: { id: courseId, workspaceId }, select: { id: true } });
  if (!course) throw new HttpError(404, "Course not found");
  const take = Math.min(Math.max(Math.trunc(limit) || 10, 1), 20);
  // FIX1 (F5): `quoteId` selects the job accepted FROM that quote (unique per quote), so a pending paid acceptance is recovered exactly - never "the latest job". Course- and stage-scoped.
  const jobs = await prisma.generationJob.findMany({ where: { courseId, stage, ...(quoteId !== undefined ? { quoteId } : {}), ...(userId !== undefined ? { userId } : {}) }, orderBy: { createdAt: "desc" }, take });
  return jobs.map(toWireJob);
}

export async function getGenerationJob(workspaceId: string, jobId: string): Promise<GenerationJob> {
  const job = await getOwnedJob(workspaceId, jobId);
  return toWireJob(job);
}

/**
 * Cancellation (approved Task 3A semantics, made atomic by R3-4D.2, extended to RUNNING slide-plan jobs by R3-4D.5 / D-C4.75):
 *  - QUEUED: ONE database transaction performs the CANCELLED transition AND the full credit release. In order: (1) the
 *    fenced `UPDATE ... SET status = CANCELLED WHERE id = ... AND status = QUEUED` - the job row lock and the terminal write
 *    (uncommitted until the end; it is also what makes this race-safe against the worker's claim, which uses the same
 *    guard - whichever conditional UPDATE the database serializes first wins and the other sees count 0); (2) quote read;
 *    (3) slide_plan only: identity / quote / ledger validation (shared with stale recovery) then the RELEASE insert and the
 *    guarded balance UPDATE (`releaseValidatedReservation`); other stages keep their historical release of the first RESERVE
 *    entry's amount; (4) commit. Any refusal or failure rolls back the CANCELLED write too: the job stays QUEUED with its
 *    reservation intact. A repeated cancel after a lost commit acknowledgement finds a terminal job and releases nothing.
 *  - QUEUED -> RUNNING race (Q8): ONLY a definitive zero-row fenced update in a transaction that then completed normally enters the
 *    single fresh-read path (one workspace-authorized `getOwnedJob`). A job that is now an eligible RUNNING slide-plan job gets exactly
 *    ONE RUNNING cancellation attempt (at most two cancellation attempts in total); anything else keeps the existing 409. No retry
 *    follows a refusal, an exception, a failed transaction or an ambiguous commit outcome.
 *  - RUNNING, slide_plan ONLY (Q1, Q3, Q4a): ONE READ COMMITTED transaction. (1) the fenced UPDATE (status RUNNING, slide-plan stage and
 *    the observed lockedBy + claimedAt claim epoch, the inline equivalent of the worker's `ownedRunningWhere`) is the first job
 *    mutation and takes the job row lock; it writes only status CANCELLED and completedAt (lockedBy and claimedAt are retained,
 *    actualCreditsUsed stays null, no error fields); (2) a plain, lock-free read of the job's provider attempt state (a NEW statement
 *    snapshot under READ COMMITTED, after the job lock: `acquireSend` takes the same job lock first, so no authorization can commit
 *    between this read and our commit); (3) the cancellation policy below; (4) the reservation validation and the single full RELEASE with
 *    the guarded balance move; (5) commit. Provider attempts, counters and the send gate are NEVER written or locked here. A worker that
 *    loses the fenced race discards its result and settles any known provider cost independently (FAILED_KNOWN_COST, existing behavior).
 *    Attempt policy: none, SEND_AUTHORIZED (expired or not), UNKNOWN_COST, FAILED_KNOWN_COST, PROVEN_NOT_SENT proceed;
 *    COMPLETED_KNOWN_COST on a RUNNING job and any unsupported state fail closed (409, whole transaction rolled back). This is a
 *    cancellation policy, deliberately NOT the stale-recovery policy (recovery defers on an unexpired SEND_AUTHORIZED).
 *  - RUNNING for any other stage, or any terminal state: rejected with the existing 409.
 */
const CANCEL_RUNNING_MESSAGE = "Job is already running and cannot be cancelled in Task 3A";
const CANCEL_FINISHED_MESSAGE = "Job has already finished and cannot be cancelled";
/** Fix2B: a held job is NOT finished and is not cancellable by ordinary user operations (its reservation is released only by a controlled operator resolution). */
export const CANCEL_HELD_CODE = "JOB_HELD_FOR_REVIEW";
const CANCEL_HELD_MESSAGE = "This generation is held for review and cannot be cancelled. Its credits remain reserved until the review is resolved.";
const heldCancelError = () => new CodedHttpError(409, CANCEL_HELD_CODE, CANCEL_HELD_MESSAGE);
const CANCEL_UNVERIFIED_MESSAGE =
  "Job could not be cancelled because its credit reservation could not be verified; it was left unchanged";

/** READ COMMITTED is explicit (not the database default): the attempt read must be a fresh statement snapshot after the job lock. */
const RUNNING_CANCEL_TRANSACTION_OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted } as const;

/** Fixed, sanitized refusal reasons of the RUNNING cancellation attempt policy. Never include attempt contents, amounts or ledger data. */
const CANCEL_COMPLETED_ATTEMPT_REASON = "COMPLETED_ATTEMPT_ON_RUNNING_JOB";
const CANCEL_UNRECOGNIZED_ATTEMPT_REASON = "PROVIDER_ATTEMPT_STATE_UNRECOGNIZED";
/** Attempt states (or no attempt) from which a RUNNING cancellation proceeds. Provider accounting is independent of customer credits. */
const CANCEL_PROCEEDING_ATTEMPT_STATES: ReadonlySet<string> = new Set(["SEND_AUTHORIZED", "UNKNOWN_COST", "FAILED_KNOWN_COST", "PROVEN_NOT_SENT"]);

class RunningCancelRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "RunningCancelRefusal";
  }
}

type FencedCancelOutcome = "CANCELLED" | "FENCE_MISSED";

/**
 * R3-4D.5.C.3 (approved Q10, Option B): a RUNNING slide-plan job is eligible for customer cancellation by status and stage only. The fence in
 * `cancelRunningSlidePlanJob` uses the EXACT observed `lockedBy` and `claimedAt` values, including `null` and an empty-string `lockedBy`, so the conditional
 * UPDATE is never weaker than the observed row and a concurrent ownership change still makes it match zero rows. A row without a complete claim identity is
 * outside the normal claim lifecycle (`claimNextJob` writes `lockedBy` and `claimedAt` together, and the schema merely allows null); it is NOT presented as a
 * normal state. The stale-recovery scan (`claimedAt < threshold`) never matches a null `claimedAt`, which is why such a row must stay cancellable by the customer.
 * Provider authorization is unchanged and still strict (`OWNERSHIP_MISSING` in the send coordinator and the ownership check in `acquireSend`). Every other
 * integrity requirement (workspace authorization, reservation validation, attempt-state policy) still applies and still rolls the whole transaction back.
 */
function isEligibleRunningSlidePlan(job: PrismaGenerationJob): boolean {
  return job.status === "RUNNING" && job.stage === SLIDE_PLAN_GENERATION_STAGE;
}

/** Shared slide-plan release (QUEUED and RUNNING): validation, the single full RELEASE and the guarded balance move. Unchanged behavior. */
async function releaseSlidePlanReservationOnCancel(tx: Prisma.TransactionClient, job: PrismaGenerationJob): Promise<void> {
  const quote = await tx.generationQuote.findUnique({ where: { id: job.quoteId } });
  const amount = await validateSlidePlanReservation(tx, job, quote);
  try {
    await releaseValidatedReservation(tx, { workspaceId: quote!.workspaceId, jobId: job.id, quoteId: quote!.id, amount });
  } catch (guardErr) {
    if (guardErr instanceof ReservedBalanceGuardError) throw new SlidePlanReservationRefusal("RESERVED_BALANCE_INSUFFICIENT");
    throw guardErr;
  }
}

/**
 * Read-only inspection of the job's provider attempt (at most one: `ProviderExecutionAttempt.jobId` is UNIQUE). A plain SELECT: no FOR UPDATE or other
 * explicit row-locking clause and never a write, so the cancellation transaction does not lock or mutate provider attempt rows and creates no row-lock
 * ordering with settlement or expiry (which lock the attempt row, then the counters). (A plain SELECT still takes PostgreSQL's ordinary table-level
 * ACCESS SHARE lock; this is NOT a claim that it acquires no database lock at all.)
 */
async function readCancelAttemptStates(tx: Prisma.TransactionClient, jobId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ state: string }>>`
    SELECT a."state"::text AS "state" FROM "ProviderExecutionAttempt" a WHERE a."jobId" = ${jobId}`;
  return rows.map((r) => r.state);
}

/** Maps the two known, sanitized refusals to the existing safe 409; anything else (including database errors) propagates unchanged. */
function mapCancelRefusal(err: unknown, job: PrismaGenerationJob, phase: "QUEUED" | "RUNNING"): never {
  if (err instanceof SlidePlanReservationRefusal || err instanceof RunningCancelRefusal) {
    // Sanitized: identifiers and a fixed reason code only; the transaction was rolled back (the job keeps its previous state).
    console.error(`[generation] ${phase} cancellation refused; the job was left unchanged.`, { jobId: job.id, stage: job.stage, reason: err.reason });
    throw new HttpError(409, CANCEL_UNVERIFIED_MESSAGE);
  }
  throw err;
}

async function cancelQueuedJob(workspaceId: string, job: PrismaGenerationJob): Promise<FencedCancelOutcome> {
  try {
    return await prisma.$transaction(async (tx): Promise<FencedCancelOutcome> => {
      const result = await tx.generationJob.updateMany({
        where: { id: job.id, status: "QUEUED" },
        data: { status: "CANCELLED", completedAt: new Date() },
      });
      // Definitive zero rows: a worker claimed the job (or another cancellation won) between the read and this update. NOTHING was written and
      // nothing is released here; the transaction completes empty and the caller performs the single approved fresh read.
      if (result.count === 0) return "FENCE_MISSED";

      if (job.stage === "brief_analysis") {
        // UX-3C.5A.4A.P2.2 protected cancellation. The fenced write above holds the job row lock, so this re-read cannot race checkpoint persistence, publication
        // or recovery. A job with ANY prior execution evidence (a checkpoint, an episode-owned claim, a first-claim timestamp) is a checkpoint-managed
        // publication-only job: its reservation may only be settled by publication or the approved terminal policy, never by ordinary cancellation. Throwing rolls the
        // CANCELLED write back (the job stays QUEUED, nothing is released) and maps to the existing safe 409. A fresh, never-started job cancels exactly as before.
        const fresh = await tx.generationJob.findUnique({ where: { id: job.id } });
        const checkpoints = await tx.briefAnalysisResultCheckpoint.count({ where: { jobId: job.id } });
        if (checkpoints > 0 || (fresh && (fresh.startedAt != null || isEpisodeOwner(fresh.lockedBy)))) {
          throw new RunningCancelRefusal("CHECKPOINT_MANAGED_JOB");
        }
      }

      if (job.stage === SLIDE_PLAN_GENERATION_STAGE) {
        await releaseSlidePlanReservationOnCancel(tx, job);
        return "CANCELLED";
      }

      // Other stages: historical semantics (amount = first RESERVE ledger entry, none = nothing to release), now atomic.
      const reserveEntry = await tx.creditLedgerEntry.findFirst({ where: { jobId: job.id, type: "RESERVE" } });
      const reservedAmount = reserveEntry?.amount ?? 0;
      if (reservedAmount > 0) {
        await releaseFullReservation(tx, { workspaceId, jobId: job.id, quoteId: job.quoteId, reservedAmount });
      }
      return "CANCELLED";
    });
  } catch (err) {
    return mapCancelRefusal(err, job, "QUEUED");
  }
}

async function cancelRunningSlidePlanJob(job: PrismaGenerationJob): Promise<FencedCancelOutcome> {
  try {
    return await prisma.$transaction(async (tx): Promise<FencedCancelOutcome> => {
      // (1) FIRST job mutation = row lock + terminal write. Inline equivalent of `ownedRunningWhere` (generation.worker.ts) plus the stage restriction;
      // the worker module is deliberately not imported here (it already depends on this module: an import cycle).
      const fenced = await tx.generationJob.updateMany({
        // Q10: the EXACT observed ownership values, null included (never omitted, never converted to undefined, never truthiness-tested).
        where: { id: job.id, status: "RUNNING", stage: SLIDE_PLAN_GENERATION_STAGE, lockedBy: job.lockedBy, claimedAt: job.claimedAt },
        data: { status: "CANCELLED", completedAt: new Date() },
      });
      if (fenced.count === 0) return "FENCE_MISSED"; // publication, failure, recovery or another cancellation won: nothing was written

      // (2)+(3) fresh, lock-free provider attempt read and the cancellation-specific policy
      const states = await readCancelAttemptStates(tx, job.id);
      // Defensive integrity checks, NOT supported lifecycle states: `jobId` is UNIQUE (so more than one row cannot exist) and the database enum has exactly
      // the five states above (so an unrecognized value cannot exist). Both fail closed rather than release against an unexplained provider record.
      if (states.length > 1) throw new RunningCancelRefusal(CANCEL_UNRECOGNIZED_ATTEMPT_REASON);
      const state = states[0];
      if (state !== undefined) {
        if (state === "COMPLETED_KNOWN_COST") throw new RunningCancelRefusal(CANCEL_COMPLETED_ATTEMPT_REASON);
        if (!CANCEL_PROCEEDING_ATTEMPT_STATES.has(state)) throw new RunningCancelRefusal(CANCEL_UNRECOGNIZED_ATTEMPT_REASON);
      }

      // (4) reservation validation, one full RELEASE and the guarded balance move (existing helpers, unchanged)
      await releaseSlidePlanReservationOnCancel(tx, job);
      return "CANCELLED";
    }, RUNNING_CANCEL_TRANSACTION_OPTIONS);
  } catch (err) {
    return mapCancelRefusal(err, job, "RUNNING");
  }
}

export async function cancelGenerationJob(workspaceId: string, jobId: string): Promise<GenerationJob> {
  const job = await getOwnedJob(workspaceId, jobId);
  if (job.status === "OPERATOR_HOLD") throw heldCancelError();

  if (job.status === "QUEUED") {
    if ((await cancelQueuedJob(workspaceId, job)) === "FENCE_MISSED") {
      // Q8: the ONE fresh, workspace-authorized read. Only an eligible RUNNING slide-plan job gets the ONE RUNNING cancellation attempt.
      const fresh = await getOwnedJob(workspaceId, jobId);
      if (isEligibleRunningSlidePlan(fresh)) {
        if ((await cancelRunningSlidePlanJob(fresh)) === "FENCE_MISSED") throw new HttpError(409, CANCEL_FINISHED_MESSAGE);
      } else {
        if (fresh.status === "OPERATOR_HOLD") throw heldCancelError();
        throw new HttpError(409, fresh.status !== "QUEUED" && fresh.status !== "RUNNING" ? CANCEL_FINISHED_MESSAGE : CANCEL_RUNNING_MESSAGE);
      }
    }
  } else if (isEligibleRunningSlidePlan(job)) {
    if ((await cancelRunningSlidePlanJob(job)) === "FENCE_MISSED") throw new HttpError(409, CANCEL_FINISHED_MESSAGE);
  } else {
    throw new HttpError(409, job.status === "RUNNING" ? CANCEL_RUNNING_MESSAGE : CANCEL_FINISHED_MESSAGE);
  }

  const updated = await prisma.generationJob.findUnique({ where: { id: jobId } });
  return toWireJob(updated!);
}
