import { Prisma } from "@prisma/client";
import type { Course as PrismaCourse, GenerationJob as PrismaGenerationJob } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { GenerationValidationError, StageExecutionError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";
import { getAiProvider } from "../../providers/ai/registry";
import {
  ReservedBalanceGuardError,
  reconcileJobSuccess,
  releaseFullReservation,
  releaseValidatedReservation,
} from "../billing/billing.service";
import { stageSuccessHandlers, stageResultPayloadBuilders } from "./generation.stageHandlers";
import { runVoiceGeneration } from "../voice/voice.service";
import { runVideoGeneration } from "../video/video.service";
import { storageAdapter } from "../../lib/storage";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { normalizeSlidePlanError } from "./slidePlanExecution";
import { runSlidePlanJob } from "./slidePlanProductionExecution";
import { runSlidePlanPublicationTransaction } from "./slidePlanPublicationLock";
import { validateSlidePlanReservation, SlidePlanReservationRefusal as StaleRecoveryRefusal } from "./slidePlanReservationValidation";
import { expireStaleAuthorizations, type MaintenanceSpendPort } from "./slidePlanSendCoordinator";
import { isBriefAnalysisCheckpointExecutionReady } from "./briefAnalysisGate";
import { decideBriefAnalysisClaim, isEpisodeOwner, newEpisodeLockedBy, nextEpisodeClaimedAt } from "./briefAnalysisOwnership";
import { runCheckpointManagedBriefAnalysis } from "./briefAnalysisExecution";
import { recoverStaleBriefAnalysis } from "./briefAnalysisRecovery";
import { BRIEF_ANALYSIS_STAGE } from "./briefAnalysisCheckpoint";
import { cleanUpOrphanedStageFile, decideOrphanCleanup, type BodyResult, type FailureFence, type PublicationPhase } from "./storageCleanup";
import { preflightDependentBasis } from "./preflightBasis";
import { classifyAcceptedBasis } from "../lifecycle/scriptEditClassification";
import { DEPENDENT_COMPLETION_STAGES, assertCompletionConsistency, markStaleOnArrival, requiresCourseFirstCompletion, runCourseFirstCompletion } from "./completionConsistency";
import { HOLD_REASON_CODES, OperatorHoldRequired, holdData, isOperationalCompletionFailure, persistHoldFenced, type HoldWrite } from "./operatorHold";
import { withCourseLockedTransaction } from "../courses/courses.canonicalLock";
import { LEARNING_OUTCOMES_EDIT_STAGE } from "@ai-course-builder/shared";
import { LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE_CODE, isLearningOutcomesExecutionAvailable } from "./learningOutcomesGate";

/**
 * DB-backed worker for Task 3A's generation pipeline. Deliberately not a
 * separate process/queue (no BullMQ, no Redis) - see the Task 3A plan's
 * "job execution mechanism" section: a poller inside the existing backend
 * process, claiming persisted PostgreSQL rows, is the simplest mechanism
 * that satisfies "jobs survive browser refresh/disconnect" and "job state
 * is persisted" without adding infrastructure Task 3A has no concrete need
 * for yet.
 *
 * `pollOnce` (and the `claimNextJob` it calls) are exported directly so
 * tests can drive the worker deterministically - calling them explicitly -
 * rather than depending on `startGenerationWorker`'s real setInterval timer.
 */

const CLAIM_CANDIDATE_LIMIT = 5;

/**
 * Atomically claims the oldest QUEUED job, if any. Safe against any number
 * of concurrent callers (multiple worker instances, or a cancellation
 * request racing a claim) because the actual state transition is a single
 * conditional UPDATE guarded by `WHERE id = ... AND status = 'QUEUED'`:
 * Postgres serializes concurrent UPDATEs to the same row, so at most one
 * caller's `updateMany` can ever affect a given row (count === 1); every
 * other concurrent caller targeting that same row sees count === 0 once its
 * UPDATE proceeds, because the row's status has already changed. Looking at
 * up to CLAIM_CANDIDATE_LIMIT candidates (rather than just the single
 * oldest) lets a worker move on to the next-oldest job in the rare case
 * where it loses the race for the oldest one, instead of returning "no work"
 * when work actually exists.
 */
/**
 * F39: the claim-time eligibility predicate. A QUEUED checkpoint-managed brief_analysis job whose publication backoff / lease is not yet due is NOT claimable.
 * The SAME predicate is applied (1) in the candidate query, BEFORE the bounded `take`, so not-due jobs can never occupy the candidate window (no starvation of
 * eligible jobs behind them), and (2) inside the claim UPDATE itself, so eligibility is revalidated atomically at the moment of the claim. The publication
 * acquisition still re-checks the due time against the DATABASE clock (this one uses the application clock).
 */
export function notDueManagedPublicationFilter(now: Date): Prisma.GenerationJobWhereInput {
  // R3 Fix3 (F44): NULL-SAFE disjunction. The earlier `NOT { stage, checkpoint is { nextPublishAt > now } }` was evaluated by PostgreSQL through a LEFT JOIN in the
  // candidate SELECT, where an existing checkpoint with nextPublishAt = NULL made the inner comparison UNKNOWN and `NOT UNKNOWN` is UNKNOWN, so a DUE job was silently
  // excluded. Every branch below is a definite TRUE/FALSE for every row shape (no checkpoint / NULL / past / equal-to-now / future / other stage).
  return {
    OR: [
      { stage: { not: BRIEF_ANALYSIS_STAGE } },
      { briefAnalysisResultCheckpoint: { is: null } },
      { briefAnalysisResultCheckpoint: { is: { nextPublishAt: null } } },
      { briefAnalysisResultCheckpoint: { is: { nextPublishAt: { lte: now } } } },
    ],
  };
}

export async function claimNextJob(workerId: string): Promise<PrismaGenerationJob | null> {
  const candidates = await prisma.generationJob.findMany({
    where: { status: "QUEUED", ...notDueManagedPublicationFilter(new Date()) },
    orderBy: { createdAt: "asc" },
    take: CLAIM_CANDIDATE_LIMIT,
  });

  for (const candidate of candidates) {
    if (candidate.stage === BRIEF_ANALYSIS_STAGE) {
      // UX-3C.5A.4A.P2.2: checkpoint-managed brief_analysis jobs get a UNIQUE ownership episode (lockedBy = bacp1:<worker>:<uuid>, strictly later claimedAt,
      // startedAt = first claimedAt, never rewritten). An already-managed job (episode marker or existing checkpoint) is ALWAYS claimed this way, whatever the
      // gate says; a never-started job only when the gate is open. Everything else keeps the legacy claim below, unchanged.
      const hasCheckpoint = (await prisma.briefAnalysisResultCheckpoint.count({ where: { jobId: candidate.id } })) > 0;
      const kind = decideBriefAnalysisClaim(candidate, hasCheckpoint, isBriefAnalysisCheckpointExecutionReady());
      if (kind !== "LEGACY") {
        const claimedAt = nextEpisodeClaimedAt(candidate.claimedAt, new Date());
        const managedClaim = await prisma.generationJob.updateMany({
          where: { id: candidate.id, status: "QUEUED", claimedAt: candidate.claimedAt, lockedBy: candidate.lockedBy, ...notDueManagedPublicationFilter(new Date()) },
          data: {
            status: "RUNNING",
            claimedAt,
            lockedBy: newEpisodeLockedBy(workerId),
            ...(kind === "MANAGED_FIRST" ? { startedAt: claimedAt } : {}),
          },
        });
        if (managedClaim.count === 1) return prisma.generationJob.findUnique({ where: { id: candidate.id } });
        continue;
      }
    }
    const claim = await prisma.generationJob.updateMany({
      where: { id: candidate.id, status: "QUEUED" },
      data: { status: "RUNNING", claimedAt: new Date(), lockedBy: workerId, startedAt: new Date() },
    });
    if (claim.count === 1) {
      return prisma.generationJob.findUnique({ where: { id: candidate.id } });
    }
    // count === 0: another worker or a cancellation won the race for this
    // specific row between our findMany read and this update - move on to
    // the next candidate rather than treating this poll as empty.
  }

  return null;
}

/**
 * R3-4C.5 durable ownership fence. For slide_plan jobs the terminal-state
 * guard also pins the claim identity (`lockedBy` + `claimedAt`), so a worker
 * whose claim was superseded can never publish over newer state. `lockedBy`
 * alone is not unique (default "worker-1"); `claimedAt` is the discriminator.
 * Other stages keep the historical `status = RUNNING` guard unchanged.
 */
export function ownedRunningWhere(job: PrismaGenerationJob): Prisma.GenerationJobWhereInput {
  // P2.2: a checkpoint-managed brief_analysis job (episode-unique lockedBy) pins its ownership episode exactly like slide_plan.
  const pinsEpisode = job.stage === SLIDE_PLAN_GENERATION_STAGE || (job.stage === BRIEF_ANALYSIS_STAGE && isEpisodeOwner(job.lockedBy));
  if (!pinsEpisode || !job.claimedAt || job.lockedBy == null) {
    return { id: job.id, status: "RUNNING" };
  }
  return { id: job.id, status: "RUNNING", lockedBy: job.lockedBy, claimedAt: job.claimedAt };
}

/**
 * Runs a job this worker has already claimed (status is RUNNING, set by
 * claimNextJob above) through the provider and reconciles credits.
 *
 * Task 3B (final correction 2): stage-specific output persistence,
 * successful credit reconciliation, and the job's terminal SUCCEEDED state
 * are one transactional success boundary. The stage handler (if this stage
 * has one - see generation.stageHandlers.ts) runs first, inside the same
 * `prisma.$transaction` that already wrapped reconciliation and the status
 * update in Task 3A. If the handler throws, Prisma rolls back everything in
 * this transaction - no partial target row, no committed reconciliation,
 * no SUCCEEDED status - and the throw propagates to the existing outer
 * catch below, which runs the normal failure path (release the full
 * reservation, mark the job FAILED/FAILED_VALIDATION). This preserves the
 * existing claim mechanism, idempotency, cancellation semantics, and credit
 * arithmetic untouched: the only change is one more call inside a
 * transaction that already existed, plus recording targetType/targetId
 * (present on GenerationJob since Task 3A, unused until now) when a handler
 * ran.
 *
 * AUDIT FINDING #1 ("stale/stuck RUNNING generation jobs"): this provider
 * call (`await provider.generate(...)`) can take an arbitrarily long time
 * from this worker's perspective, and the process can crash or restart at
 * any point while it's in flight - `recoverStaleRunningJobs` below may then
 * conclude this job was abandoned and move it to a terminal FAILED state
 * (releasing its reservation) WHILE this exact call is still actually
 * running (e.g. it wasn't really abandoned, just slower than the configured
 * timeout, or the recovery sweep ran in a brief overlap window). If this
 * worker's own result then arrives afterward, it must NOT clobber that
 * recovery - no double credit action (the reservation was already released)
 * and no overwriting a job that has already reached a terminal state. Both
 * the success and failure completion paths below therefore make their FIRST
 * write an atomic, status-guarded `updateMany` (`WHERE status = 'RUNNING'`)
 * that doubles as an ownership check - the same "claim via conditional
 * UPDATE, then do the real work only if it affected a row" idiom
 * claimNextJob/recoverStaleRunningJob/cancelGenerationJob already use one
 * level up/down the same lifecycle. If that guard finds the job is no
 * longer RUNNING (count === 0), this worker has lost ownership: it discards
 * the result/error entirely and takes no further action (no domain row, no
 * ledger entry, no status write) - whoever already moved the job out of
 * RUNNING already resolved it.
 */
export async function runClaimedJob(job: PrismaGenerationJob): Promise<void> {
  // UX-3C.5A.4A.P2.2: an episode-owned brief_analysis job runs ONLY the checkpoint-managed path (provider at most once in its first episode, never again in a
  // reclaim). It never reaches the legacy provider / success / failure code below, whatever the gate says.
  if (job.stage === BRIEF_ANALYSIS_STAGE && isEpisodeOwner(job.lockedBy)) {
    const managed = await runCheckpointManagedBriefAnalysis(job);
    if (managed.kind !== "PUBLISHED") {
      // Fixed codes only: never payloads, usage, credit amounts or error text.
      console.warn("[generation-worker] checkpoint-managed brief_analysis episode ended", { jobId: job.id, outcome: managed.kind, reason: "reason" in managed ? managed.reason : "errorCode" in managed ? managed.errorCode : undefined });
    }
    return;
  }
  if (job.stage === BRIEF_ANALYSIS_STAGE) {
    // F37: a job that already has a durable checkpoint is checkpoint-managed FOR LIFE. If it somehow runs without an episode marker it must NEVER reach the legacy
    // provider execution (which could pay for a second result): leave it RUNNING and untouched for the checkpoint-aware stale recovery.
    const durable = await prisma.briefAnalysisResultCheckpoint.count({ where: { jobId: job.id } });
    if (durable > 0) {
      console.warn("[generation-worker] checkpointed brief_analysis job without an ownership episode was not executed", { jobId: job.id });
      return;
    }
  }
  const quote = await prisma.generationQuote.findUniqueOrThrow({ where: { id: job.quoteId } });

  // Task 14 Decision 5: for a "voice" job, the billed TTS provider call and
  // the durable storage write of its output are the SAME step - there is
  // no decoupling point the way slides' separate, non-credit PPTX render
  // action has (see slides.service.ts's renderSlideDeckVersionRow). So
  // `runVoiceGeneration` performs BOTH the provider call and the storage
  // write itself, BEFORE this function's own DB success transaction below
  // ever opens - exactly Decision 5's required ordering. `storedAudioKey`
  // is tracked here, outside the try block, specifically so the catch
  // block below can best-effort clean up an orphaned file if the
  // transaction that follows (which persists the Artifact/AudioVersion
  // pointer to it) fails - mirroring renderSlideDeckVersionRow's own
  // storage-write-then-transaction cleanup idiom, relocated into this
  // generic worker because voice has no separate render step to put it in.
  let storedAudioKey: string | undefined;
  // TASK 15A (Video Generation Foundation): same Decision-5 reasoning as
  // storedAudioKey above, one stage further down the pipeline - the
  // eventual real video render (Task 15B) is external I/O with no
  // decoupling point from its own durable storage write, so
  // runVideoGeneration performs both before this function's own DB
  // success transaction ever opens, and this tracks the written key
  // outside the try block so the catch/lost-ownership paths below can
  // best-effort clean it up if the transaction that follows fails.
  let storedVideoKey: string | undefined;
  // UX-3C.5A.4B.5.2 (F45): what the publication transaction of THIS execution is observed to have done, so cleanup of the files above is decided from the outcome and never
  // from "an error was thrown" (a thrown error is not proof of rollback: the COMMIT may have succeeded with its acknowledgement lost). See storageCleanup.ts for the rule.
  const publication: { phase: PublicationPhase; bodyResult: BodyResult } = { phase: "NOT_ENTERED", bodyResult: "NONE" };
  // Fix2B (D30): set INSIDE the Course-locked body the moment the protective hold has been decided, BEFORE the hold is written. If the transaction then throws, the ordinary failure path
  // (which releases the reservation) must not run: the ambiguous-outcome protocol (operatorHold.persistHoldFenced) decides instead.
  const holdIntent: { hold: HoldWrite | null } = { hold: null };
  const cleanUpStagedFiles = async (fence: FailureFence): Promise<void> => {
    const verdict = decideOrphanCleanup({ phase: publication.phase, bodyResult: publication.bodyResult, fence });
    const staged: { kind: string; storageKey: string }[] = [];
    if (storedAudioKey) staged.push({ kind: "voice_audio", storageKey: storedAudioKey });
    if (storedVideoKey) staged.push({ kind: "video_file", storageKey: storedVideoKey });
    for (const file of staged) {
      try {
        await cleanUpOrphanedStageFile({ db: prisma, storage: storageAdapter }, { context: file.kind, jobId: job.id, stage: job.stage, storageKey: file.storageKey }, verdict);
      } catch {
        // Defence in depth (the helper never throws): a cleanup or diagnostic failure must never replace a committed result, re-enter settlement or turn a handled failure into a thrown one.
        console.error("[storage-cleanup] cleanup could not run; the file is left in place", { jobId: job.id, stage: job.stage, context: file.kind });
      }
    }
  };

  try {
    // UX-3C.5A.4B.5.6 (F47 / D69): short read-only Course-first basis preflight BEFORE any provider, renderer or storage step (script, slides, voice, video). It never settles money itself:
    // a confirmed-superseded basis is refused through the ORDINARY fenced failure path below (exactly one release); corrupt / unconfirmed evidence is held (reservation preserved); a
    // database / lock failure, a lost ownership or a hold leaves the job to the existing ownership fences and protective stale recovery - and the provider is NOT called in any of those cases.
    const preflight = await preflightDependentBasis(prisma, job, quote.workspaceId, ownedRunningWhere(job));
    if (preflight.kind === "REFUSE") throw new StageExecutionError("FAILED_VALIDATION", preflight.code, preflight.message);
    if (preflight.kind !== "PROCEED") {
      console.warn("[generation-worker] pre-provider basis preflight did not authorize execution; the provider was not called", { jobId: job.id, stage: job.stage, outcome: preflight.kind });
      return;
    }
    let result: GenerationResult;
    if (job.stage === SLIDE_PLAN_GENERATION_STAGE) {
      // A4-R3-4B. slide_plan NEVER reaches the generic provider path below (getAiProvider / provider.generate), whatever
      // job.provider or AI_PROVIDER say. The execution module runs the offline-only planner through an explicitly
      // injected runtime, and fails closed (typed StageExecutionError -> the normal failure transaction releases the
      // full reservation) when none is installed. No database transaction is open here, so no lock is held while it runs.
      result = await runSlidePlanJob(prisma, job, quote);
    } else if (job.stage === "voice") {
      const voiceOutcome = await runVoiceGeneration(job);
      result = voiceOutcome.result;
      storedAudioKey = voiceOutcome.storageKey;
    } else if (job.stage === "video") {
      // TASK 15A instruction 7: follows the Voice special-case pattern -
      // do NOT force video through the generic AI-provider abstraction
      // below (there is no "prompt", no AI provider involved, and
      // MockVideoRenderer invokes no external process at all in Task
      // 15A; Task 15B's real renderer will be genuinely external I/O,
      // which is exactly why this branch exists rather than treating
      // FFmpeg as an AI provider).
      const videoOutcome = await runVideoGeneration(job);
      result = videoOutcome.result;
      storedVideoKey = videoOutcome.storageKey;
    } else {
      // UX-3C.5C/5D (H21 / D-N7): execution-time defence for the AI Learning Outcomes stage. Acceptance already refuses a closed gate; this refuses again BEFORE any send, so a
      // job that somehow exists for a real provider while the gate is closed never reaches it. Nothing was sent, so the ordinary fenced failure path (one full release) is exact.
      if (job.stage === LEARNING_OUTCOMES_EDIT_STAGE && !isLearningOutcomesExecutionAvailable(job.provider ?? "mock")) {
        throw new StageExecutionError("FAILED_VALIDATION", LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE_CODE, "AI learning outcome suggestions are not available, so nothing was sent and the reserved credits were released.");
      }
      const provider = getAiProvider(job.provider ?? "mock");
      result = await provider.generate({
        stage: job.stage,
        payload: {
          ...(job.inputSnapshot as Record<string, unknown> | null),
          estimatedCredits: quote.estimatedCredits,
        },
      });
    }

    // A4-R3-4C.5B.3: a stage may attach a PublicationFinalizer (today only slide_plan production) so its own financial bookkeeping commits or rolls
    // back TOGETHER with this transaction. `begin()` returns explicit transaction bounds for THIS transaction only (the global Prisma defaults are untouched).
    const finalizer = result.publicationFinalizer;
    // F70 (D58): the monotonic reading BEFORE begin() starts the shared absolute publication deadline (never later than the finalizer's own start).
    const publicationNow = finalizer?.monotonicNowMs ?? (() => performance.now());
    const publicationStartedAtMs = publicationNow();
    const txOptions = finalizer ? finalizer.begin() : undefined;
    let outcome: { ownershipLost: boolean; held?: boolean };
    // UX-3C.5A.4A.2c / B2: for the canonical-dependent stages `course` is the LOCKED Course row (the Course lock was taken FIRST, before this body's job fence).
    const successBody = async (tx: Prisma.TransactionClient, course?: PrismaCourse): Promise<{ ownershipLost: boolean; held?: boolean }> => {
      // Ownership guard - see this function's own doc comment above. Must
      // be the FIRST write in this transaction, before the stage handler or
      // any credit reconciliation, so a lost race never partially applies.
      const claim = await tx.generationJob.updateMany({
        where: ownedRunningWhere(job),
        data: { status: "SUCCEEDED" },
      });
      if (claim.count === 0) return { ownershipLost: true } as const;

      // B2: revalidate the immutable generation basis / exact target identity under the Course lock BEFORE the handler writes anything. A refusal throws a fixed-code
      // StageExecutionError (FAILED_VALIDATION): this whole transaction rolls back and the normal failure path releases the reservation exactly once.
      let completion: { staleOnArrival: boolean };
      try {
        completion = course ? await assertCompletionConsistency(tx, job, course) : { staleOnArrival: false };
      } catch (completionError) {
        if (!(completionError instanceof OperatorHoldRequired)) throw completionError;
        // Fix2B / D30: the original accepted evidence is corrupt or unconfirmed. PROTECT the job in THIS transaction (Course lock + job fence already held): the intermediate SUCCEEDED written by
        // the fence is overwritten by OPERATOR_HOLD (completedAt NULL, heldAt set) before COMMIT, so a held job is never visible as succeeded. The stage handler, markStaleOnArrival,
        // reconcileJobSuccess and the finalizer never run: no result, no pointer, no CHARGE, no RELEASE. Usage already in memory is preserved.
        const hold: HoldWrite = { code: completionError.holdCode, usage: (result.usageMetadata as Prisma.InputJsonValue | undefined) ?? undefined };
        holdIntent.hold = hold; // BEFORE the write: a throw from here on must never reach the ordinary failure settlement
        await tx.generationJob.update({ where: { id: job.id }, data: holdData(hold) });
        return { ownershipLost: false, held: true } as const;
      }
      const handler = stageSuccessHandlers[job.stage];
      const target = handler ? await handler(tx, job, result, { staleOnArrival: completion.staleOnArrival }) : undefined;
      if (completion.staleOnArrival && target) await markStaleOnArrival(tx, job.stage, target.targetId);

      // TASK "AI-ASSISTED SCRIPT EDITING": a stage whose success is a small
      // user-facing proposal rather than a persisted domain row (today,
      // only "script_edit" - see generation.stageHandlers.ts's own doc
      // comment on this table) has its validated output computed here, in
      // the same success transaction as the domain-row handler above. This
      // is a synchronous call, not an awaited DB write, but a throw from it
      // still rejects this transaction and propagates to the catch block
      // below exactly like a `stageSuccessHandlers` throw already does - so
      // a "script_edit" job whose provider output fails validation fails
      // this job (credits released, no ScriptVersion, no resultPayloadJson
      // write) exactly as a whole-script generation failure already does.
      const resultPayloadBuilder = stageResultPayloadBuilders[job.stage];
      const resultPayload = resultPayloadBuilder?.(job, result);

      // reconcileJobSuccess returns the amount ACTUALLY charged, which may
      // be less than result.actualCreditsUsed if the defensive overage
      // clamp kicked in (design decision 7 - see billing.service.ts). We
      // persist that real, possibly-clamped amount onto the job, not the
      // raw provider-computed figure, so GenerationJob.actualCreditsUsed
      // stays a faithful denormalized mirror of the immutable ledger CHARGE
      // entry it mirrors (design decision 8) rather than drifting from it.
      const { chargedAmount } = await reconcileJobSuccess(tx, {
        workspaceId: quote.workspaceId,
        jobId: job.id,
        quoteId: quote.id,
        reservedAmount: quote.estimatedCredits,
        actualCost: result.actualCreditsUsed,
      });
      await tx.generationJob.update({
        where: { id: job.id },
        data: {
          // status already set to SUCCEEDED by the claim above.
          completedAt: new Date(),
          actualCreditsUsed: chargedAmount,
          // Phase 2: persist whatever usage/token metadata the provider
          // returned (mock returns none, so this is null for mock jobs -
          // `model` itself is already written at job-creation time, see
          // generation.service.ts's createGenerationJob).
          usageMetadataJson: (result.usageMetadata as Prisma.InputJsonValue | undefined) ?? undefined,
          // TASK "AI-ASSISTED SCRIPT EDITING": see this column's own doc
          // comment in schema.prisma - deliberately separate from
          // usageMetadataJson above, written only for a stage listed in
          // stageResultPayloadBuilders (today, only "script_edit"); every
          // other stage's job simply leaves it undefined/unchanged here,
          // exactly as before this task.
          resultPayloadJson: (resultPayload as Prisma.InputJsonValue | undefined) ?? undefined,
          ...(target ? { targetType: target.targetType, targetId: target.targetId } : {}),
        },
      });
      // The stage's financial settlement is the LAST statement: its counter locks are held only until commit, and any earlier failure happens before it.
      if (finalizer) await finalizer.inTransaction(tx);
      return { ownershipLost: false } as const;
    };
    // F45: the observable phase of the publication transaction. A body that THREW is rolled back (COMMIT is never issued); a body that COMPLETED and then saw an error from the commit
    // is AMBIGUOUS. Retries (Course-first) re-enter the body, which resets the phase.
    const trackedBody = async (tx: Prisma.TransactionClient, course?: PrismaCourse): Promise<{ ownershipLost: boolean; held?: boolean }> => {
      publication.phase = "IN_BODY";
      publication.bodyResult = "NONE";
      holdIntent.hold = null; // each attempt decides afresh (a retried body re-classifies)
      try {
        const result = await successBody(tx, course);
        publication.bodyResult = result.ownershipLost ? "NO_WRITES_OWNERSHIP_LOST" : "WROTE";
        publication.phase = "BODY_COMPLETED";
        return result;
      } catch (bodyError) {
        publication.phase = "BODY_THREW";
        throw bodyError;
      }
    };
    try {
    outcome = requiresCourseFirstCompletion(job.stage)
      ? await runCourseFirstCompletion(quote.workspaceId, job.courseId, (tx, course) => trackedBody(tx, course))
      : job.stage === SLIDE_PLAN_GENERATION_STAGE
        ? // F70 / D57: the Slide Plan publication transaction takes Course FOR KEY SHARE BEFORE the ownership fence (production AND offline / mock use this one path). Its own persistence
          // budget, bounded Course-lock timeout and single bounded retry live in slidePlanPublicationLock.ts; runCourseFirstCompletion is deliberately NOT used here.
          await runSlidePlanPublicationTransaction({
            db: prisma,
            courseId: job.courseId,
            workspaceId: quote.workspaceId,
            body: (tx) => trackedBody(tx),
            ...(txOptions ? { bounds: txOptions } : {}),
            ...(finalizer?.lockTimeoutMs !== undefined ? { lockTimeoutMs: finalizer.lockTimeoutMs } : {}),
            nowMs: publicationNow,
            startedAtMs: publicationStartedAtMs,
          })
        : job.stage === "brief_analysis"
          ? // UX-3C.5C/5D (D-N3 / checkpoint A item 4): the LEGACY brief_analysis publication reads the seed predecessor and allocates the canonical version number. It now runs
            // Course-FIRST like every other canonical writer (the job fence is taken inside, after the Course lock - never job -> Course). requiresCourseFirstCompletion is
            // deliberately unchanged: this stage has no completion-consistency verdict.
            await runCourseFirstCompletion(quote.workspaceId, job.courseId, (tx, course) => trackedBody(tx, course))
          : await prisma.$transaction((tx) => trackedBody(tx), ...(txOptions ? [{ maxWait: txOptions.maxWaitMs, timeout: txOptions.timeoutMs }] : []));
    } catch (txError) {
      // A thrown error is NOT proof of rollback: the finalizer establishes the real outcome (it never throws). If the transaction in fact committed,
      // the job is already SUCCEEDED and there is nothing more to do; otherwise the normal failure path below runs (it is fenced, so it cannot override a commit).
      if (finalizer && (await finalizer.afterTransactionError()) === "COMMITTED") return;
      if (holdIntent.hold) {
        // Fix2B: the hold was decided and the transaction then threw (rollback, lost acknowledgement, dropped connection). The outcome is unknown, so the ORDINARY failure path - which would
        // release the reservation - must not run. A bounded, ownership-fenced, idempotent confirmation / retry decides; it never re-runs the completion body and never calls the provider.
        const persisted = await persistHoldFenced(prisma, job.id, ownedRunningWhere(job), holdIntent.hold);
        console.warn("[generation-worker] protective hold outcome after a failed completion transaction", { jobId: job.id, stage: job.stage, outcome: persisted });
        await cleanUpStagedFiles("UNCONFIRMED"); // any staged file is PRESERVED while the hold / publication outcome is ambiguous (F45 / F50)
        return;
      }
      if (DEPENDENT_COMPLETION_STAGES.has(job.stage) && isOperationalCompletionFailure(txError)) {
        // Fix2C (F57): an operational database / lock failure proves nothing about the original evidence (the classification may not have run). Releasing the reservation here could pay back
        // a job whose accepted evidence is corrupt. The job is left RUNNING and its reservation intact; protective stale recovery re-classifies it under the Course lock (corrupt -> hold,
        // valid -> the existing recovery release). Staged files are preserved while the outcome is unconfirmed (F45 / F50). No provider call is repeated.
        console.warn("[generation-worker] completion transaction failed operationally; the job is left RUNNING for protective recovery (no settlement, no release)", { jobId: job.id, stage: job.stage });
        await cleanUpStagedFiles("UNCONFIRMED");
        return;
      }
      throw txError;
    }
    if (finalizer && !outcome.ownershipLost) finalizer.afterCommit?.(); // committed WITHOUT error: tentative evidence becomes final
    if (finalizer && outcome.ownershipLost) await finalizer.afterOwnershipLost();
    if (outcome.held) {
      console.warn("[generation-worker] job placed in OPERATOR_HOLD: original accepted evidence is not safe to complete against; nothing was published, charged or released.", { jobId: job.id, stage: job.stage });
      await cleanUpStagedFiles("NOT_RUN"); // the hold committed: the file is NOT proven unreferenced-by-intent, it is preserved (decideOrphanCleanup: fence NOT_RUN -> PRESERVE)
      return;
    }
    if (outcome.ownershipLost) {
      console.warn(
        "[generation-worker] this worker no longer owns the job (it is no longer RUNNING: stale recovery, cancellation or " +
          "another execution may have finalized it) - discarding this execution's successful result. This execution " +
          "performed no domain write and no credit action.",
        { jobId: job.id, stage: job.stage },
      );
      // F45: the body returned normally having written nothing (the ownership fence is its first statement), so nothing can reference the file this execution staged
      // (voice audio / video, written BEFORE this transaction - Decision 5). The cleanup is verdict-driven and still verifies that no Artifact references the key.
      await cleanUpStagedFiles("NOT_RUN");
    }
  } catch (thrown) {
    // A4-R3-4B: for slide_plan ONLY, every error is reduced to a typed StageExecutionError (fixed code and message).
    const err: unknown = job.stage === SLIDE_PLAN_GENERATION_STAGE ? normalizeSlidePlanError(thrown) : thrown;
    // TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS",
    // items 3/4/5: billing semantics below are completely UNCHANGED - the
    // reservation is still always fully released and the job still always
    // fails with no charge, exactly as before this task (item 9's explicit
    // requirement: "provider cost occurred != customer charged for
    // unusable output"). What's new is purely diagnostic: a
    // GenerationValidationError may now carry the real provider usage and
    // a bounded failed-output snippet captured before the failure (see
    // claudeProvider.ts) - when present, it's recorded in the SAME
    // usageMetadataJson column already used for a SUCCEEDED job's usage
    // (that column has never been exposed on the wire - see
    // generation.service.ts's toWireJob - so this never reaches the
    // frontend), rather than adding a new column. A failure with no
    // captured usage (every non-GenerationValidationError failure, and any
    // GenerationValidationError thrown before a provider call ever
    // happened) simply leaves this column null/undefined, exactly as
    // before.
    const validationError = err instanceof GenerationValidationError ? err : undefined;
    // A4-R3-4B: a StageExecutionError states its own safe terminal status, stable code and FIXED message (and optional
    // content-free usage). Only that class takes this branch; every other error behaves exactly as before.
    const stageError = err instanceof StageExecutionError ? err : undefined;
    const isValidationFailure = stageError ? stageError.terminalStatus === "FAILED_VALIDATION" : Boolean(validationError);
    const errorCode = stageError?.code ?? validationError?.code ?? "PROVIDER_FAILURE";
    const diagnosticMetadata = stageError
      ? stageError.usageMetadata
      : validationError?.usageMetadata
        ? { ...validationError.usageMetadata, diagnostics: validationError.diagnostics ?? undefined }
        : undefined;

    // F45: the staged voice / video file is NOT deleted here any more. Deleting it before the fenced failure transaction destroyed the file of a publication that had in fact
    // committed (lost acknowledgement). Cleanup now runs AFTER the fenced failure handling below, decided from the observed outcome (storageCleanup.ts).
    let outcome: { ownershipLost: boolean };
    try {
    outcome = await prisma.$transaction(async (tx) => {
      // Ownership guard - see this function's own doc comment above. Must
      // be the FIRST write, before the reservation is touched, so a lost
      // race releases nothing.
      const claim = await tx.generationJob.updateMany({
        where: ownedRunningWhere(job),
        data: { status: isValidationFailure ? "FAILED_VALIDATION" : "FAILED" },
      });
      if (claim.count === 0) return { ownershipLost: true } as const;

      await releaseFullReservation(tx, {
        workspaceId: quote.workspaceId,
        jobId: job.id,
        quoteId: quote.id,
        reservedAmount: quote.estimatedCredits,
      });
      await tx.generationJob.update({
        where: { id: job.id },
        data: {
          // status already set above.
          errorCode,
          errorMessage: err instanceof Error ? err.message : "Unknown provider error",
          completedAt: new Date(),
          usageMetadataJson: (diagnosticMetadata as Prisma.InputJsonValue | undefined) ?? undefined,
        },
      });
      return { ownershipLost: false } as const;
    });
    } catch (failureTxError) {
      // The fenced failure handling itself errored: the job state is UNKNOWN, so a staged file is preserved (bounded diagnostic) and the original error propagates unchanged.
      await cleanUpStagedFiles("UNCONFIRMED");
      throw failureTxError;
    }
    // F45: cleanup runs only now, after the fenced failure transaction returned.
    await cleanUpStagedFiles(outcome.ownershipLost ? "OWNERSHIP_LOST" : "CLAIMED");
    if (outcome.ownershipLost) {
      console.warn(
        "[generation-worker] this worker no longer owns the job (it is no longer RUNNING: stale recovery, cancellation or " +
          "another execution may have finalized it) - discarding this execution's failure. This execution performed no " +
          "domain write and no credit action.",
        { jobId: job.id, stage: job.stage },
      );
    }
  }
}

// AUDIT FINDING #1 ("stale/stuck RUNNING generation jobs"): how many
// candidate stale-RUNNING jobs one sweep examines, mirroring
// CLAIM_CANDIDATE_LIMIT's own reasoning above - bounds one sweep's work
// while still making progress on more than one stuck job per tick if
// several have accumulated (e.g. after an extended outage).
const STALE_RECOVERY_CANDIDATE_LIMIT = 20;

export const WORKER_ABANDONED_ERROR_CODE = "WORKER_ABANDONED";

/**
 * AUDIT FINDING #1 ("stale/stuck RUNNING generation jobs"): recovers
 * GenerationJob rows that have been RUNNING for longer than
 * `env.GENERATION_JOB_STALE_TIMEOUT_MS` - the only reliable signal
 * available in this architecture that a job's claiming worker crashed or
 * was restarted mid-flight (there is no heartbeat; `claimedAt`, set
 * atomically by claimNextJob, is the one timestamp that marks "since when
 * has a worker owned this row"). Each candidate is recovered via its own
 * atomic, status-guarded `updateMany` (`WHERE status = 'RUNNING' AND
 * claimedAt < staleThreshold`) - the SAME "conditional UPDATE as the
 * concurrency primitive" pattern claimNextJob/cancelGenerationJob already
 * use, re-evaluated fresh against the database (never trusting the
 * `findMany` snapshot's own field values) for each row, one at a time. This
 * makes every concern the design explicitly called out safe by
 * construction, not by coordination:
 *  - two overlapping sweeps (multiple ticks, multiple worker processes)
 *    recovering the same job twice: only the first sweep's updateMany can
 *    still find `status = 'RUNNING'`; by the time a second reaches the same
 *    row, status is already FAILED and its updateMany matches zero rows.
 *  - releasing the same reservation twice: `releaseFullReservation` is only
 *    ever called after this function's own updateMany affected exactly one
 *    row, so at most one caller per job can reach it.
 *  - overwriting a legitimately completed job: if the job already reached
 *    SUCCEEDED/FAILED/FAILED_VALIDATION/CANCELLED (including a `runClaimedJob`
 *    call that finished between the findMany snapshot and this updateMany),
 *    `status = 'RUNNING'` no longer matches and this is a no-op.
 *  - racing a worker that is still legitimately processing the job: the
 *    SAME scenario in the other direction - see runClaimedJob's own doc
 *    comment above for how its completion paths guard against THIS
 *    function winning first.
 *
 * Deliberately NOT retried automatically (see this task's "RETRY POLICY" -
 * re-running an arbitrary stage is not provably idempotent/duplicate-safe
 * across every current stage handler, several of which persist a new
 * domain row unconditionally): recovered jobs are terminal FAILED, with a
 * clear machine-readable `errorCode` (`WORKER_ABANDONED_ERROR_CODE`), and
 * the existing credit/UX "failed job" paths (frontend polling already stops
 * on any terminal status; a user may explicitly request a new generation)
 * handle the rest unchanged.
 */
export async function recoverStaleRunningJobs(now: Date = new Date()): Promise<number> {
  const staleThreshold = new Date(now.getTime() - env.GENERATION_JOB_STALE_TIMEOUT_MS);

  // R3-4D.1A fair, bounded traversal. A candidate whose recovery is refused (inconsistent reservation) or errors stays RUNNING
  // and stale; with a claimedAt-ordered window that always started at the head, STALE_RECOVERY_MAX_PAGES x LIMIT permanently
  // refused jobs would occupy every sweep and starve all later ones. Candidates are therefore walked by a deterministic keyset
  // (claimedAt, id) and a sweep that exhausts its page budget REMEMBERS (in memory only, no database state) where it stopped;
  // the next sweep resumes after that position and the walk wraps to the head when it reaches the end. Work per sweep stays
  // bounded, nothing is retried within a sweep, nothing is persisted and nothing is repaired. Newly stale jobs always have a
  // claimedAt later than every earlier stale job, so they are never behind the resume position. The cursor is a progress
  // optimisation only: losing it (restart) just restarts from the head, which is safe because every recovery is fenced.
  let after = staleSweepResumeAfter;
  let recoveredCount = 0;
  let reachedEnd = false;
  for (let page = 0; page < STALE_RECOVERY_MAX_PAGES; page += 1) {
    const candidates = await prisma.generationJob.findMany({
      where: {
        status: "RUNNING",
        claimedAt: { lt: staleThreshold },
        ...(after
          ? { OR: [{ claimedAt: { gt: after.claimedAt } }, { claimedAt: after.claimedAt, id: { gt: after.id } }] }
          : {}),
      },
      orderBy: [{ claimedAt: "asc" }, { id: "asc" }],
      take: STALE_RECOVERY_CANDIDATE_LIMIT,
    });

    for (const candidate of candidates) {
      if (candidate.claimedAt) after = { claimedAt: candidate.claimedAt, id: candidate.id };
      try {
        const outcome = await recoverStaleRunningJobOutcome(candidate, staleThreshold);
        if (outcome === "RECOVERED") recoveredCount += 1;
        else if (outcome === "HELD") logStaleRecoveryDiagnostic(candidate.id, candidate.stage, "HELD_FOR_REVIEW");
      } catch (err) {
        // One failing candidate (e.g. a transient DB error that rolled its transaction back) must not stop the sweep. The job
        // is unchanged and stays eligible for a later sweep. No retry loop here.
        logStaleRecoveryDiagnostic(candidate.id, candidate.stage, "RECOVERY_TRANSACTION_FAILED", err);
      }
    }
    if (candidates.length < STALE_RECOVERY_CANDIDATE_LIMIT) {
      reachedEnd = true;
      break;
    }
  }
  staleSweepResumeAfter = reachedEnd ? null : after;
  return recoveredCount;
}

let staleSweepResumeAfter: { claimedAt: Date; id: string } | null = null;
const STALE_RECOVERY_MAX_PAGES = 5;
const STALE_DIAGNOSTIC_INTERVAL_MS = 5 * 60 * 1000;
const STALE_DIAGNOSTIC_MAX_TRACKED = 1000;
const staleDiagnosticLastLoggedAt = new Map<string, number>();

/** Test hook: clears the per-process diagnostic throttle and the sweep resume position so tests are order independent. */
export function resetStaleRecoveryDiagnosticThrottleForTests(): void {
  staleDiagnosticLastLoggedAt.clear();
  staleSweepResumeAfter = null;
}

/**
 * Sanitized, throttled diagnostic: job id, stage and a fixed reason code only - never credit amounts, ledger contents,
 * prompts or error text from the database. Throttled per (job, reason) so a permanently refused job does not flood logs
 * on every poll. The throttle is a log-volume control only; it is not part of any correctness guarantee.
 */
function logStaleRecoveryDiagnostic(jobId: string, stage: string, reason: string, err?: unknown): void {
  const key = `${jobId}:${reason}`;
  const nowMs = Date.now();
  const last = staleDiagnosticLastLoggedAt.get(key);
  if (last !== undefined && nowMs - last < STALE_DIAGNOSTIC_INTERVAL_MS) return;
  if (staleDiagnosticLastLoggedAt.size >= STALE_DIAGNOSTIC_MAX_TRACKED) staleDiagnosticLastLoggedAt.clear();
  staleDiagnosticLastLoggedAt.set(key, nowMs);
  console.error(
    "[generation-worker] stale job recovery did not complete; the job was left unchanged and remains eligible for a later sweep.",
    { jobId, stage, reason, errorName: err instanceof Error ? err.name : undefined },
  );
}

export type StaleRecoveryOutcome = "RECOVERED" | "SKIPPED" | "REFUSED" | "HELD";

/**
 * Exported (like claimNextJob/runClaimedJob/pollOnce above) so tests can drive one candidate's recovery attempt
 * deterministically. Boolean wrapper over recoverStaleRunningJobOutcome: true only when this call transitioned the job.
 */
export async function recoverStaleRunningJob(candidate: PrismaGenerationJob, staleThreshold: Date): Promise<boolean> {
  return (await recoverStaleRunningJobOutcome(candidate, staleThreshold)) === "RECOVERED";
}

/**
 * R3-4D.1 atomic stale recovery. ONE transaction, in this exact order: (1) the fenced `UPDATE ... SET status = FAILED`
 * (WORKER_ABANDONED) guarded by status RUNNING, the slide-plan claim epoch lockedBy+claimedAt and staleness: it is BOTH the
 * first row lock (the job row) and the terminal-state write, and a count of 0 ends the call with no financial effect; the write
 * is uncommitted until the end; (2) quote read; (3) slide-plan only: identity, quote and ledger validation (reads); (4) the RELEASE
 * ledger insert; (5) the balance move as ONE conditional UPDATE (reservedCredits >= amount), the second row lock; (6) commit.
 * Any throw or refusal rolls back every pending write, including the FAILED write: no terminal state, no balance change, no
 * partial RELEASE, the job stays RUNNING and eligible. Other stages keep their historical release of the frozen quote amount
 * (releaseFullReservation), now atomically. A repeated recovery after a lost commit acknowledgement finds the job no longer
 * RUNNING (fence count 0) and performs nothing, so idempotency comes from durable job state. No provider call, attempt,
 * UNKNOWN_COST or requeue is touched.
 *
 * R3-4D.3.C (slide-plan only), between (1) and (2): a READ-ONLY provider-attempt guard under the job row lock already held.
 * SEND_AUTHORIZED with inFlightUntil strictly after PostgreSQL clock_timestamp() -> SKIPPED (the FAILED write is rolled back; nothing
 * durable changes; the job becomes recoverable once the authorization expires). COMPLETED_KNOWN_COST on a RUNNING job -> REFUSED with the
 * fixed reason COMPLETED_ATTEMPT_ON_RUNNING_JOB (inconsistent durable state; unreachable through the atomic publication path). Expired
 * SEND_AUTHORIZED, UNKNOWN_COST, FAILED_KNOWN_COST, PROVEN_NOT_SENT and no attempt continue unchanged; the attempt and the provider
 * counters are never written here (expiry maintenance remains responsible for SEND_AUTHORIZED -> UNKNOWN_COST).
 */
export async function recoverStaleRunningJobOutcome(
  candidate: PrismaGenerationJob,
  staleThreshold: Date,
): Promise<StaleRecoveryOutcome> {
  const isSlidePlan = candidate.stage === SLIDE_PLAN_GENERATION_STAGE;
  if (candidate.stage === BRIEF_ANALYSIS_STAGE) {
    // UX-3C.5A.4A.P2.2: checkpoint-aware recovery FIRST. A job that is not checkpoint-managed continues unchanged into the generic path below.
    const managed = await recoverStaleBriefAnalysis(prisma, candidate, staleThreshold);
    if (managed.kind === "RECOVERED") return "RECOVERED";
    if (managed.kind === "SKIPPED") return "SKIPPED";
    if (managed.kind === "REFUSED") {
      logStaleRecoveryDiagnostic(candidate.id, candidate.stage, managed.reason);
      return "REFUSED";
    }
  }
  // UX-3C.5C/5D (D-N7): a stale RUNNING learning_outcomes_edit job on a REAL provider may have been sent and may be billed by the provider: the generic fail-and-release below is
  // not allowed. Leave it untouched (REFUSED = skipped with a diagnostic, reservation preserved) for operator reconciliation. A mock job never spends: the generic path is exact.
  if (candidate.stage === LEARNING_OUTCOMES_EDIT_STAGE && (candidate.provider ?? "mock") !== "mock") {
    // FIX1 (F4): leaving the row RUNNING made every sweep re-select it forever (a repeating diagnostic, never resolved). It is now PROTECTED through the existing evidence-aware
    // hold contract: ONE fenced, stale-guarded write moves it to OPERATOR_HOLD (not claimable, not recoverable, not cancellable, outside the active-job indexes). The reservation is
    // preserved (nothing released, charged or settled) and no provider call is repeated. A lost fence (the owner finished meanwhile) is SKIPPED, never overridden.
    try {
      const held = await prisma.generationJob.updateMany({
        where: { AND: [ownedRunningWhere(candidate), { claimedAt: { lt: staleThreshold } }] },
        data: holdData({ code: HOLD_REASON_CODES.EVIDENCE_UNCONFIRMED }),
      });
      if (held.count === 0) return "SKIPPED";
      logStaleRecoveryDiagnostic(candidate.id, candidate.stage, "REAL_PROVIDER_EVIDENCE_REQUIRED_HELD");
      return "HELD";
    } catch {
      logStaleRecoveryDiagnostic(candidate.id, candidate.stage, "REAL_PROVIDER_HOLD_WRITE_FAILED");
      return "REFUSED"; // the row is untouched: the next sweep retries the same single idempotent write
    }
  }
  // Fix2B / D40: the four dependent stages are PROTECTIVELY recovered (Course lock first, then the job fence, then evidence validation, then the applicable settlement).
  // D74: script_edit is NOT a publishing stage (it is not in DEPENDENT_COMPLETION_STAGES) but its reservation is protected by the same evidence-aware recovery.
  if (DEPENDENT_COMPLETION_STAGES.has(candidate.stage) || candidate.stage === "script_edit") return recoverStaleDependentJobOutcome(candidate, staleThreshold);
  try {
    return await prisma.$transaction(async (tx): Promise<StaleRecoveryOutcome> => {
      const claim = await tx.generationJob.updateMany({
        where: { AND: [ownedRunningWhere(candidate), { claimedAt: { lt: staleThreshold } }] },
        data: {
          status: "FAILED",
          errorCode: WORKER_ABANDONED_ERROR_CODE,
          errorMessage:
            "This generation was abandoned by the worker process that claimed it (most likely a server " +
            "restart) and was automatically recovered after exceeding the stale-job timeout.",
          completedAt: new Date(),
        },
      });
      if (claim.count === 0) return "SKIPPED";

      // R3-4D.3.C. Provider-attempt guards, evaluated AFTER the fenced UPDATE above: that statement holds the job row lock until
      // this transaction ends, and acquireSend takes the same job row lock FIRST (FOR UPDATE) before it inserts the attempt, so no
      // acquisition can commit an attempt between this read and our commit. In READ COMMITTED (pinned explicitly through
      // RECOVERY_TRANSACTION_OPTIONS) the read below is a NEW statement with its own snapshot, so an attempt committed by an acquisition that held the
      // job lock while this UPDATE waited IS visible to it. A guard decision rolls the FAILED write back (see the catch below).
      if (isSlidePlan) {
        const attempt = await readRecoveryAttemptGuard(tx, candidate.id);
        if (attempt !== null) {
          if (attempt.state === "SEND_AUTHORIZED") {
            if (attempt.unexpired) throw new StaleRecoveryDeferred();
          } else if (attempt.state === "COMPLETED_KNOWN_COST") {
            throw new StaleRecoveryRefusal(COMPLETED_ATTEMPT_ON_RUNNING_JOB_REASON);
          } else if (!RECOVERABLE_ATTEMPT_STATES.has(attempt.state)) {
            throw new StaleRecoveryRefusal(UNRECOGNIZED_ATTEMPT_STATE_REASON);
          }
        }
      }

      const quote = await tx.generationQuote.findUnique({ where: { id: candidate.quoteId } });
      if (isSlidePlan) {
        const amount = await validateSlidePlanReservation(tx, candidate, quote);
        try {
          await releaseValidatedReservation(tx, {
            workspaceId: quote!.workspaceId,
            jobId: candidate.id,
            quoteId: quote!.id,
            amount,
          });
        } catch (guardErr) {
          if (guardErr instanceof ReservedBalanceGuardError) throw new StaleRecoveryRefusal("RESERVED_BALANCE_INSUFFICIENT");
          throw guardErr;
        }
      } else if (quote) {
        // Non-slide-plan stages: unchanged amount semantics (frozen quote amount); only atomicity is new. A missing quote is
        // defensive only (required FK) and keeps the historical behaviour of a terminal transition with nothing to release.
        await releaseFullReservation(tx, {
          workspaceId: quote.workspaceId,
          jobId: candidate.id,
          quoteId: quote.id,
          reservedAmount: quote.estimatedCredits,
        });
      }
      return "RECOVERED";
    }, RECOVERY_TRANSACTION_OPTIONS);
  } catch (err) {
    if (err instanceof StaleRecoveryDeferred) return "SKIPPED"; // transaction rolled back: no durable change, no diagnostic (a legitimate temporary state)
    if (err instanceof StaleRecoveryRefusal) {
      logStaleRecoveryDiagnostic(candidate.id, candidate.stage, err.reason);
      return "REFUSED";
    }
    throw err;
  }
}

/**
 * UX-3C.5A.4B.5.4-Fix2B / D40. PROTECTIVE stale recovery of a script / slides / voice / video job. The existing recovery contract (fail WORKER_ABANDONED + release the full reservation) is
 * unchanged for a job whose ORIGINAL accepted evidence is confirmed valid; a job whose evidence is corrupt or cannot be confirmed is moved to OPERATOR_HOLD WITHOUT any release.
 *
 * LOCK ORDER: Course (FOR NO KEY UPDATE) -> job row (the same ownership + staleness fenced write the generic path uses) -> evidence reads -> settlement. The Course lock is NEVER acquired after
 * the job row. Everything is one transaction: any throw (a transient database error, a Course lock timeout = 503 INTAKE_BUSY, a classification read failure) rolls the fenced write back, so
 * the job stays RUNNING and stale for a later sweep: NO blind release. The 600 s timeout, the heartbeat-free design and the sweep traversal are unchanged. The candidate is re-fenced by status,
 * claim identity and staleness INSIDE the transaction (count 0 -> SKIPPED, no mutation), so a job that completed, was held, was cancelled or was reclaimed in the meantime is not touched.
 */
async function recoverStaleDependentJobOutcome(candidate: PrismaGenerationJob, staleThreshold: Date): Promise<StaleRecoveryOutcome> {
  const owner = await prisma.course.findUnique({ where: { id: candidate.courseId }, select: { workspaceId: true } });
  if (!owner) {
    logStaleRecoveryDiagnostic(candidate.id, candidate.stage, "COURSE_MISSING");
    return "REFUSED"; // unreachable (required foreign key); the job is left untouched
  }
  return withCourseLockedTransaction(prisma, owner.workspaceId, candidate.courseId, async (tx, course): Promise<StaleRecoveryOutcome> => {
    const claim = await tx.generationJob.updateMany({
      where: { AND: [ownedRunningWhere(candidate), { claimedAt: { lt: staleThreshold } }] },
      data: {
        status: "FAILED",
        errorCode: WORKER_ABANDONED_ERROR_CODE,
        errorMessage:
          "This generation was abandoned by the worker process that claimed it (most likely a server " +
          "restart) and was automatically recovered after exceeding the stale-job timeout.",
        completedAt: new Date(),
      },
    });
    if (claim.count === 0) return "SKIPPED";
    const verdict = await classifyAcceptedBasis(tx, candidate, course);
    if (verdict.kind === "CORRUPT" || verdict.kind === "UNCONFIRMED") {
      // Protect instead of release. The row currently carries this transaction's own uncommitted FAILED write; the hold overwrites it (completedAt NULL, heldAt set) before COMMIT.
      await tx.generationJob.update({
        where: { id: candidate.id },
        data: holdData({ code: verdict.kind === "CORRUPT" ? HOLD_REASON_CODES.EVIDENCE_CORRUPT : HOLD_REASON_CODES.EVIDENCE_UNCONFIRMED }),
      });
      return "HELD";
    }
    const quote = await tx.generationQuote.findUnique({ where: { id: candidate.quoteId } });
    if (quote) {
      await releaseFullReservation(tx, { workspaceId: quote.workspaceId, jobId: candidate.id, quoteId: quote.id, reservedAmount: quote.estimatedCredits });
    }
    return "RECOVERED";
  });
}

/**
 * R3-4D.3.C.1. The recovery transaction is PINNED to READ COMMITTED (explicit, not the database default): the provider-attempt guard is a SEPARATE
 * statement executed after the fenced UPDATE obtained the job row lock, and it must take a FRESH statement snapshot so that an attempt committed by an
 * acquisition that held the job lock while the UPDATE waited is visible. Under REPEATABLE READ or SERIALIZABLE the snapshot would be fixed at the first
 * statement (before the wait) and the guard could miss that attempt. Only the isolation level is specified: Prisma's default timeout and maxWait are unchanged,
 * and no other transaction and no database-wide setting is affected.
 */
export const RECOVERY_TRANSACTION_OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted } as const;

/** R3-4D.3.C. Thrown inside the recovery transaction to roll back the fenced FAILED write while a provider authorization is unexpired. Never escapes. */
class StaleRecoveryDeferred extends Error {
  constructor() {
    super("PROVIDER_AUTHORIZATION_UNEXPIRED");
    this.name = "StaleRecoveryDeferred";
  }
}

/** Fixed, sanitized refusal reasons (AD3). Never include attempt contents, amounts or ledger data. */
export const COMPLETED_ATTEMPT_ON_RUNNING_JOB_REASON = "COMPLETED_ATTEMPT_ON_RUNNING_JOB";
export const UNRECOGNIZED_ATTEMPT_STATE_REASON = "PROVIDER_ATTEMPT_STATE_UNRECOGNIZED";
/** Attempt states from which recovery continues unchanged; recovery never reads or writes anything else of the attempt. */
const RECOVERABLE_ATTEMPT_STATES: ReadonlySet<string> = new Set(["UNKNOWN_COST", "FAILED_KNOWN_COST", "PROVEN_NOT_SENT"]);

/**
 * R3-4D.3.C. READ-ONLY inspection of the job's provider attempt (at most one: UNIQUE jobId). `unexpired` is decided by PostgreSQL in the
 * same statement with the SAME convention as the provider-spend service's readNowFor (`clock_timestamp()` AT TIME ZONE 'UTC', truncated to
 * milliseconds, compared with the TIMESTAMP(3) UTC column): `inFlightUntil > now` is STRICT, so an authorization whose inFlightUntil equals
 * the evaluation time is expired. No application clock and no transaction-start time is involved, and no row lock is taken here (the job row
 * lock already held serializes against acquisition; a plain read cannot invert the lock order against settlement or expiry, which lock the
 * attempt row and then the counters).
 */
async function readRecoveryAttemptGuard(
  tx: Prisma.TransactionClient,
  jobId: string,
): Promise<{ state: string; unexpired: boolean } | null> {
  const rows = await tx.$queryRaw<Array<{ state: string; unexpired: boolean }>>`
    SELECT a."state"::text AS "state",
           (a."inFlightUntil" > date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')) AS "unexpired"
      FROM "ProviderExecutionAttempt" a
     WHERE a."jobId" = ${jobId}`;
  return rows[0] ?? null;
}

let spendMaintenancePort: MaintenanceSpendPort | undefined;
let maintenanceRunning = false;
let maintenanceShutdown = false;

/**
 * R3-4C.5B (Decision I). Installs the provider-spend expiry sweeper port from the composition root (`src/index.ts`). Maintenance is
 * deliberately INDEPENDENT of `PRODUCTION_EXECUTION_READY`: disabling new production generation must not stop the maintenance of
 * attempts that already exist. It only converts expired SEND_AUTHORIZED attempts to UNKNOWN_COST (exposure preserved, never released),
 * makes no provider call and adds no accounting. Without a port it is a no-op.
 */
export function installSpendMaintenancePort(port: MaintenanceSpendPort | undefined): void {
  spendMaintenancePort = port;
}

/** One bounded sweep. Never overlaps within this worker instance; multiple instances are safe (the service transition is conditional). */
export async function runSpendMaintenance(): Promise<number> {
  const port = spendMaintenancePort;
  if (!port || maintenanceRunning || maintenanceShutdown) return 0;
  maintenanceRunning = true;
  try {
    return await expireStaleAuthorizations(port, 100, () => console.error("[generation-worker] spend maintenance failed"));
  } finally {
    maintenanceRunning = false;
  }
}

/**
 * One poll tick: recover any stale-RUNNING jobs (AUDIT FINDING #1 - see
 * recoverStaleRunningJobs's own doc comment), then claim at most one QUEUED
 * job and run it to completion. Reuses the existing poll cadence/interval
 * rather than a second timer - the smallest change compatible with this
 * worker's existing in-process DB-polling design (no new queue system, no
 * separate scheduler). Running the sweep every tick is deliberately cheap
 * when there is nothing stale: it is a single bounded `findMany` on an
 * ordinarily tiny RUNNING-row count, a no-op the overwhelming majority of
 * ticks. Returns whether a QUEUED job was found/run, purely so callers/
 * tests can tell "did work happen" apart from "queue was empty" - the same
 * meaning this already had before the sweep was added; a tick that only
 * recovered stale jobs still returns `false` if no QUEUED job was claimed.
 */
export async function pollOnce(workerId = "worker-1"): Promise<boolean> {
  await recoverStaleRunningJobs();
  await runSpendMaintenance();
  const job = await claimNextJob(workerId);
  if (!job) return false;
  await runClaimedJob(job);
  return true;
}

let pollTimer: ReturnType<typeof setInterval> | undefined;

/**
 * Starts the real polling loop. Called once from src/index.ts alongside
 * `app.listen(...)` - not from createApp()/app.ts, so importing the app for
 * tests (see tests/courses.test.ts) never starts a background timer.
 */
export function startGenerationWorker(intervalMs = 2000): void {
  if (pollTimer) return;
  maintenanceShutdown = false;
  pollTimer = setInterval(() => {
    pollOnce().catch((err) => {
      console.error("[generation-worker] poll failed:", err);
    });
  }, intervalMs);
  pollTimer.unref?.();
}

export function stopGenerationWorker(): void {
  maintenanceShutdown = true; // an in-flight sweep finishes; no new sweep starts
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}
