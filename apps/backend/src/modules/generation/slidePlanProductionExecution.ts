import { performance } from "node:perf_hooks";
import type { GenerationJob as PrismaGenerationJob, GenerationQuote as PrismaGenerationQuote, Prisma, PrismaClient } from "@prisma/client";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { env } from "../../config/env";
import { StageExecutionError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";
import { getSlidePlanAvailability } from "../slidePlanAvailability/slidePlanAvailability";
import { deriveSlidePlanSendBindings } from "../providerSpend/slidePlanSpendBindings";
import { parseFrozenTokenPricing, priceUsageWithFrozenPricing } from "../providerSpend/providerSpend.pricing";
import { buildSentenceIndex, scriptFingerprint } from "../../lib/slides/planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../../lib/slides/planner/slidePlanPrompt";
import { draftWireJsonSchema } from "../../lib/slides/planner/slidePlanDraftSchema";
import { createOfflineClaudeAdapter } from "../../lib/slides/planner/offlineClaudeAdapter";
import { planOffline } from "../../lib/slides/planner/offlinePlanningPipeline";
import { applyPlanningOutcome, type RealPlanningOutcome } from "../../lib/slides/planner/realPlanningPipeline";
import { classifyUnusableResponse } from "../../lib/slides/planner/realClaudeAdapter";
import { mapPlanningOutcome } from "../../lib/slides/planner/slidePlanStageAdapter";
import { createSlidePlanPublicationFinalizer, type ReadWitness } from "./slidePlanPublicationFinalizer";
import { admitSlidePlanSnapshots, type SlidePlanSnapshotExecutionMode } from "./slidePlanSnapshot";
import { createSlidePlanSendCoordinator, type SendSpendPort, type SendTransportPort, type SettlementReaderPort } from "./slidePlanSendCoordinator";
import { runSlidePlanExecution, slidePlanFailure, verifyJobInputs, failureFor, pickVersions, usageCostToCredits, SLIDE_PLAN_EXECUTION_VERSION } from "./slidePlanExecution";

/**
 * A4-R3-4C.5B. The PRODUCTION slide-plan execution path and the single dispatcher the worker calls. PRODUCTION STAYS DISABLED:
 * `PRODUCTION_EXECUTION_READY` is false, no ordinary code installs production dependencies, and the only setter is NODE_ENV=test.
 *
 * PATH SELECTION (R3-4D.4, `selectSlidePlanExecutionPath(mode)`): the path follows the job's FROZEN execution mode, validated by
 * `admitSlidePlanSnapshots` BEFORE any path is chosen. A production-required job runs on the production path when production dependencies are
 * installed and is "unavailable" otherwise; it NEVER falls back to the offline executor, whatever is installed or configured. An
 * `offline_test` job runs only on the offline path (which itself fails closed without the explicitly installed test runtime) and never
 * enters the production coordinator. A historical V1 pair never starts new execution. No environment variable, `NODE_ENV`,
 * readiness constant, `job.provider` or request field defines the required mode.
 *
 * SEQUENCE (C): availability -> verified job inputs -> preflight budget -> server-derived authorization -> coordinator.send
 * (durable acquire, ownership, real authorized transport) -> validate the response WITHOUT publishing -> verdict -> REJECTED: settle FAILED_KNOWN_COST with
 * sealed evidence and CONFIRM it (read-only); ACCEPTED: settle NOTHING here and return the result plus a publication finalizer, so the worker's success
 * transaction publishes the plan AND settles COMPLETED_KNOWN_COST atomically (R3-4C.5B.3)
 * behind the ownership fence. The provider call stays OUTSIDE that local transaction; nothing here claims cross-system atomicity or
 * exactly-once remote execution.
 *
 * AUTHORIZATION (A): the authorization is the server-derived `ProviderSendBindings` (`deriveSlidePlanSendBindings`), compared field by
 * field by the spend service. It is plain data, not a capability: only the spend service's ticket plus the authorized transport can send.
 * `ExperimentalAuthorization` is never created, accepted or bypassed here, and the legacy planner transport is never used.
 *
 * ERRORS (D): only existing StageExecutionError codes and fixed messages; no new public code, status or retry-after.
 */

export interface SlidePlanProductionDeps {
  readonly spend: SendSpendPort & SettlementReaderPort;
  readonly transport: SendTransportPort;
  /** How often the job row is re-read while a send is in progress (ownership/cancellation visibility). Default 1000 ms. */
  readonly cancellationPollMs?: number;
  /** Monotonic clock (ms). Default `performance.now`. */
  readonly monotonicNowMs?: () => number;
  /** Wall clock (ms), the SAME application clock that writes `claimedAt`. Default `Date.now`. */
  readonly wallNowMs?: () => number;
  /** TEST-ONLY seam: replaces the commit-witness read (the default is the real SQL). */
  readonly readWitness?: ReadWitness;
}

let productionDeps: SlidePlanProductionDeps | null = null;

/** TEST-ONLY (NODE_ENV exactly "test"). Nothing else can install production dependencies in this milestone. */
export function installSlidePlanProductionDepsForTests(d: SlidePlanProductionDeps): void {
  if (env.NODE_ENV !== "test") throw new Error("the slide plan production dependencies can only be installed when NODE_ENV is test");
  if (!d || typeof d.spend?.acquireSend !== "function" || typeof d.spend?.settleAttempt !== "function" || typeof d.spend?.readAttemptSettlement !== "function" || typeof d.transport?.execute !== "function")
    throw new Error("production dependencies need a spend port (acquireSend, settleAttempt, readAttemptSettlement) and a transport (execute)");
  productionDeps = Object.freeze({ ...d });
}
export function clearSlidePlanProductionDepsForTests(): void {
  productionDeps = null;
}

/**
 * R3-4C.6B (approved F3, PASS and NEEDS_HUMAN_REVIEW billable): the CUSTOMER credits for one validated production response. Exact integer arithmetic only,
 * from values frozen in the job snapshot (never live configuration): actual provider cost (integer micro-USD, a BigInt derived from the attempt's frozen
 * provider rates), the frozen margin and credit value, capped at the original reservation (never an overage; the platform absorbs any excess provider cost).
 * Returns null (never a silent zero, never a truncated or saturated value) when the cost is not a non-negative integer that converts to a JavaScript number
 * WITHOUT loss, or when the conversion rejects its inputs; the caller then fails closed. Customer credits and provider spend stay independent: this value is
 * never used for any provider counter, and the provider cost is recorded in full whatever this returns.
 */
export function customerCreditsForActualCost(
  actualCostMicroUsd: bigint,
  pricing: { targetGrossMarginPpm: number; microUsdPerCredit: number },
  reservedCredits: number,
): number | null {
  if (typeof actualCostMicroUsd !== "bigint" || actualCostMicroUsd < 0n || actualCostMicroUsd > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const asNumber = Number(actualCostMicroUsd);
  if (BigInt(asNumber) !== actualCostMicroUsd) return null; // the conversion must preserve the exact integer
  try {
    const { credits } = usageCostToCredits(asNumber, pricing, reservedCredits); // exact BigInt arithmetic inside; capped at the reservation
    return Number.isSafeInteger(credits) && credits >= 0 && credits <= reservedCredits ? credits : null;
  } catch {
    return null;
  }
}

export type SlidePlanExecutionPath = "offline" | "production" | "unavailable";
/** Mode-aware, capability-only selection: the frozen mode decides WHICH path may run; installed dependencies decide only whether it CAN. */
export function selectSlidePlanExecutionPath(mode: SlidePlanSnapshotExecutionMode): SlidePlanExecutionPath {
  if (mode === "offline_test") return "offline";
  return productionDeps ? "production" : "unavailable"; // production-required without production dependencies: fail closed, never offline
}

/** The worker's single entry point for a slide_plan job. Admission (frozen V2 quote/job contract) precedes path selection and any acquisition. */
export async function runSlidePlanJob(db: PrismaClient | Prisma.TransactionClient, job: PrismaGenerationJob, quote: PrismaGenerationQuote): Promise<GenerationResult> {
  if (job.quoteId !== quote.id) throw slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID"); // a mislinked quote is never classified as a legacy pair
  const admission = admitSlidePlanSnapshots(job.inputSnapshot, quote.costDriversJson);
  if (admission.kind === "legacy_v1") throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE"); // Q2.3: a historical pair never starts new execution
  if (admission.kind === "invalid") throw slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");
  const path = selectSlidePlanExecutionPath(admission.mode);
  if (path === "offline") return runSlidePlanExecution(db, job, quote);
  if (path === "unavailable" || !productionDeps) throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE");
  try {
    return await executeProduction(db, job, quote, productionDeps);
  } catch (e) {
    if (e instanceof StageExecutionError) throw e;
    throw slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR"); // never forwards e.message
  }
}

/**
 * Preflight (E). Starts when the worker enters this path; the elapsed time is measured on the MONOTONIC clock and the claim age on the
 * application wall clock that wrote `claimedAt` (the same clock stale recovery uses). Included: availability, snapshot verification,
 * script re-resolution, the pure preflight, request construction. Excluded (documentation does not say whether acquisition counts - reported, not invented): `acquireSend` and the provider call
 * (the transport's own deadline arithmetic). Exhaustion BEFORE authorization refuses to authorize or send anything.
 */
function preflightExpired(startMono: number, nowMono: number, claimedAtMs: number, nowWall: number, budgetMs: number): boolean {
  // Fail CLOSED on anything that is not a plain forward reading: non-finite values, a backward monotonic clock, a budget that is not a positive finite number,
  // or a claim stamped in the future of this process's wall clock (divergence; zero tolerance, no new policy value). Either elapsed measure exceeding the budget
  // expires it, so a diverging clock can only shorten, never extend, the permitted budget. The boundary is inclusive: exactly `budgetMs` is still within budget.
  if (![startMono, nowMono, claimedAtMs, nowWall, budgetMs].every(Number.isFinite) || budgetMs <= 0) return true;
  const monoElapsed = nowMono - startMono;
  const claimAge = nowWall - claimedAtMs;
  if (monoElapsed < 0 || claimAge < 0) return true;
  return monoElapsed > budgetMs || claimAge > budgetMs;
}

type OwnershipVerdict = "owned" | "lost" | "unreadable";
interface OwnershipWatch {
  /** One serialized durable read of the claimed job (never concurrent with another read of this execution). "unreadable" is NEVER "owned". */
  verify(): Promise<OwnershipVerdict>;
  /** Idempotent. After this no timer exists and no late read result can abort anything. */
  stop(): void;
}

/**
 * R3-4C.5B.2 ownership watcher. Reads are SERIALIZED (at most one pending read per execution; a timer tick that finds one pending is skipped, and an explicit
 * `verify` queues behind it, so a read that started BEFORE authorization can never vouch for a state AFTER it). Policy by phase:
 *   - before authorization and right after it (explicit `verify`): lost OR unreadable fails CLOSED (nothing is sent; the transport turns the abort into NOT_SENT);
 *   - while the provider call may be in flight (timer ticks): only a positively observed loss aborts; a failed read proves nothing and is never interpreted as
 *     "not sent" (an abort during invocation is the transport's own AMBIGUOUS outcome, i.e. UNKNOWN_COST, exposure retained).
 * A read result that arrives after `stop` is discarded. Polling narrows but does not eliminate the cancellation race.
 */
function createOwnershipWatch(db: PrismaClient | Prisma.TransactionClient, job: PrismaGenerationJob, controller: AbortController, pollMs: number): OwnershipWatch {
  let stopped = false;
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  const readOnce = async (): Promise<OwnershipVerdict> => {
    try {
      const row = await db.generationJob.findUnique({ where: { id: job.id }, select: { status: true, lockedBy: true, claimedAt: true } });
      const lost = !row || row.status !== "RUNNING" || row.lockedBy !== job.lockedBy || row.claimedAt?.getTime() !== job.claimedAt?.getTime();
      return lost ? "lost" : "owned";
    } catch {
      return "unreadable"; // never log content
    }
  };
  const queued = (): Promise<OwnershipVerdict> => {
    pending++;
    const run = tail.then(readOnce, readOnce);
    tail = run.then(() => undefined, () => undefined);
    return run.finally(() => { pending--; });
  };
  const timer = setInterval(() => {
    if (stopped || pending > 0 || controller.signal.aborted) return;
    void queued().then((v) => { if (v === "lost" && !stopped) controller.abort(); });
  }, pollMs);
  const t = timer as { unref?: () => void };
  if (typeof t.unref === "function") t.unref();
  return {
    verify: queued,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function executeProduction(db: PrismaClient | Prisma.TransactionClient, job: PrismaGenerationJob, quote: PrismaGenerationQuote, deps: SlidePlanProductionDeps): Promise<GenerationResult> {
  const mono = deps.monotonicNowMs ?? (() => performance.now());
  const wall = deps.wallNowMs ?? (() => Date.now());
  const startMono = mono();

  // 1. Execution availability (the shared gate; the readiness constant is part of it) and claimed ownership.
  const availability = getSlidePlanAvailability();
  if (!availability.available) throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE");
  const preflightBudgetMs = availability.config.timings.preflightBudgetMs;
  if (job.stage !== SLIDE_PLAN_GENERATION_STAGE || typeof job.lockedBy !== "string" || job.lockedBy.length === 0 || !(job.claimedAt instanceof Date))
    throw slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");
  const claimedAtMs = job.claimedAt.getTime();

  // 2. Verified inputs (frozen snapshot, server-side script, pure preflight) and the immutable request.
  const { snap, script, config, versions } = await verifyJobInputs(db, job, quote, "production");
  const approved = script.input;
  const fp = scriptFingerprint(approved);
  const index = buildSentenceIndex(approved);
  const prompt = buildSlidePlanPrompt({ index, script: approved });
  const request = { model: config.modelId, maxTokens: config.maxOutputTokens, system: prompt.system, user: prompt.user, outputSchema: draftWireJsonSchema() };
  const authorization = deriveSlidePlanSendBindings({
    job: { id: job.id, userId: job.userId, courseId: job.courseId, stage: job.stage, quoteId: job.quoteId, targetType: job.targetType, targetId: job.targetId, inputSnapshot: job.inputSnapshot },
    quote: { id: quote.id, workspaceId: quote.workspaceId, courseId: quote.courseId, stage: quote.stage, estimatedCredits: quote.estimatedCredits, costDriversJson: quote.costDriversJson },
  });
  if (!authorization) throw slidePlanFailure("SLIDE_PLAN_VERSION_MISMATCH");

  // 3. Preflight budget (R3-4C.5B.3: it INCLUDES authorization acquisition). Checkpoints: (1) before authorization, (2) after authorization returns,
  //    (3) after the post-authorization ownership check, (4) immediately before the authorized transport invocation path. Exhaustion BEFORE authorization
  //    refuses; exhaustion once an authorization exists aborts the signal, so the genuine transport abandons its claim (NOT_SENT proof -> PROVEN_NOT_SENT).
  //    Nothing is fabricated, the provider deadline and the authorization lease are never extended, and no clock tolerance exists.
  const exhausted = (): boolean => preflightExpired(startMono, mono(), claimedAtMs, wall(), preflightBudgetMs);
  if (exhausted()) throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE"); // checkpoint 1

  // 4. One coordinated send: durable acquire (ownership, window, limits) -> real authorized transport. Cancellation signal wired in.
  const controller = new AbortController();
  const watch = createOwnershipWatch(db, job, controller, deps.cancellationPollMs ?? 1000);
  try {
    // 3b. Initial durable ownership/status check BEFORE authorization: lost or unreadable fails closed (nothing authorized, nothing sent).
    if ((await watch.verify()) !== "owned") throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE");
    // The preflight budget also covers this read: a delayed read can never extend the permitted budget.
    if (exhausted()) throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE");
    // 3c. Re-verify immediately AFTER the durable authorization and BEFORE the transport can invoke: loss or an unreadable state aborts the signal, so the transport
    //     abandons its claim (genuine NOT_SENT proof). The ticket is passed through untouched.
    const spend = {
      acquireSend: async (input: Parameters<typeof deps.spend.acquireSend>[0]) => {
        const r = await deps.spend.acquireSend(input);
        if (r.status === "ACQUIRED") {
          if (exhausted()) controller.abort(); // checkpoint 2: acquisition itself consumed the budget
          else if ((await watch.verify()) !== "owned") controller.abort();
          // eslint-disable-next-line no-dupe-else-if -- exhausted() reads the clock; the awaited check above can consume the budget
          else if (exhausted()) controller.abort(); // checkpoint 3: the post-authorization ownership read consumed it
        }
        return r;
      },
      settleAttempt: deps.spend.settleAttempt,
      ...(deps.spend.settleAttemptInTransaction ? { settleAttemptInTransaction: deps.spend.settleAttemptInTransaction } : {}),
      readAttemptSettlement: deps.spend.readAttemptSettlement,
      ...(deps.spend.readAttemptSettlementLocked ? { readAttemptSettlementLocked: deps.spend.readAttemptSettlementLocked } : {}),
    };
    const transport = {
      execute: (input: Parameters<typeof deps.transport.execute>[0]) => {
        if (exhausted()) controller.abort(); // checkpoint 4: the last point before the invocation path (the transport checks the signal first)
        return deps.transport.execute(input);
      },
    };
    const coordinator = createSlidePlanSendCoordinator({ spend, transport, reader: spend });
    // R3-4D.5 (Q2 G2-A, Q9). The FINAL ownership verification, awaited by the transport after SDK initialisation and before invocation. It reuses the SAME
    // serialized watch (no independent read: an explicit verify queues behind a pending read) and the SAME preflight budget check as checkpoints 2 and 3.
    // Loss, an unreadable state or an exhausted budget aborts the signal and answers false (the transport then abandons its claim: genuine NOT_SENT proof).
    // It narrows the cancellation race but does not eliminate it, it does not cancel the database read, and it adds no timer or timeout.
    const verifyOwnership = async (): Promise<boolean> => {
      if ((await watch.verify()) !== "owned") { controller.abort(); return false; }
      if (exhausted()) { controller.abort(); return false; }
      return true;
    };
    const sent = await coordinator.send({ job: { jobId: job.id, lockedBy: job.lockedBy, claimedAt: job.claimedAt }, authorization, request, signal: controller.signal, verifyOwnership });
    switch (sent.status) {
      case "NOT_AUTHORIZED":
      case "NOT_SENT":
        throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE"); // nothing was sent (NOT_SENT carries the transport's own proof)
      case "ALREADY_USED":
        throw slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR");
      case "TRANSPORT_REJECTED":
      case "INVOKED_FAILED":
        throw slidePlanFailure("SLIDE_PLAN_TRANSPORT_ERROR"); // exposure stays reserved (UNKNOWN_COST / sweep); never PROVEN_NOT_SENT here
      case "RESPONSE":
        break;
    }

    // 5. Validate and prepare the result WITHOUT publishing it. Shared planner processing only.
    const usage = sent.usage();
    const pricing = parseFrozenTokenPricing(authorization.pricing, { provider: authorization.provider, modelId: authorization.model });
    const priced = usage && pricing ? priceUsageWithFrozenPricing(pricing, { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, cache_creation_input_tokens: usage.cacheCreationInputTokens, cache_read_input_tokens: usage.cacheReadInputTokens }) : null;
    let verdict: "ACCEPTED" | "REJECTED" = "REJECTED";
    let failure: StageExecutionError | null = null;
    let success: GenerationResult | null = null;
    const unusable = classifyUnusableResponse({ rawText: sent.response.rawText, model: sent.response.model, stopReason: sent.response.stopReason }, config);
    if (unusable) {
      failure = slidePlanFailure("SLIDE_PLAN_RESPONSE_REJECTED");
    } else {
      const out = await processResponse(approved, index, prompt, sent.response.rawText, fp, usage, priced?.actualCostMicroUsd);
      const result = mapPlanningOutcome({ out, lessonId: snap.lessonId, script: approved, snap: { fp, index }, versions, ceiling: null });
      // R3-4C.6B: the customer charge is calculated ONCE, here, from the frozen snapshot and the validated usage, before anything can be published.
      // If it cannot be calculated safely the response is NOT published and is resolved through the genuine REJECTED outcome below (known provider cost
      // is still recorded; the worker's fenced failure path releases the whole reservation). No silent fallback to zero.
      const billed = result.kind === "success" && priced
        ? customerCreditsForActualCost(priced.actualCostMicroUsd, { targetGrossMarginPpm: snap.ceiling.targetGrossMarginPpm, microUsdPerCredit: snap.ceiling.microUsdPerCredit }, snap.reservedCredits)
        : null;
      if (result.kind !== "success") {
        failure = failureFor(result);
      } else if (billed === null) {
        failure = slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR");
      } else {
        verdict = "ACCEPTED";
        success = {
          output: { stageResult: result },
          actualCreditsUsed: billed, // PASS or NEEDS_HUMAN_REVIEW: both billable on successful publication; the worker's reconcileJobSuccess charges it and releases the rest
          usageMetadata: {
            slidePlanExecution: {
              executionVersion: SLIDE_PLAN_EXECUTION_VERSION,
              executionMode: "production",
              syntheticUsage: false,
              plannerRequestCount: 1,
              reportedInputTokens: usage?.inputTokens ?? 0,
              reportedOutputTokens: usage?.outputTokens ?? 0,
              reportedCostMicroUsd: Number(priced?.actualCostMicroUsd ?? 0n),
              billedCredits: billed,
              validationState: result.validationState,
              versions: pickVersions(result.versions),
            },
          },
        };
      }
    }
    if (!usage || !priced) throw slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR"); // unreachable for a genuine pending response; fails closed
    const expectation = { usage, actualCostMicroUsd: priced.actualCostMicroUsd.toString(10) };

    // 6. A response that is NOT being published (rejected content, or ownership/cancellation already visible) is a KNOWN cost with no usable outcome: the genuine
    //    REJECTED evidence settles FAILED_KNOWN_COST now and the durable state is CONFIRMED (approved failed-cost policy). Nothing is published.
    const notPublished = verdict === "REJECTED" || controller.signal.aborted;
    if (notPublished) {
      const confirmation = await sent.resolveAndConfirm("REJECTED", expectation);
      if (!confirmation.confirmed) throw slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR");
      throw verdict === "REJECTED" ? (failure ?? slidePlanFailure("SLIDE_PLAN_RESPONSE_REJECTED")) : slidePlanFailure("SLIDE_PLAN_TRANSPORT_ERROR");
    }

    // 7. ACCEPTED: NOTHING is settled yet. The worker's success transaction publishes the result AND (as its last statement) mints the ACCEPTED evidence and
    //    settles in the SAME transaction (atomic financial publication). The finalizer also establishes the real outcome after any ambiguous failure.
    const finalizer = createSlidePlanPublicationFinalizer({
      db,
      job: { id: job.id, lockedBy: job.lockedBy, claimedAt: job.claimedAt },
      response: sent,
      expectation,
      identity: sent.identity,
      reader: deps.spend,
      timings: { persistenceBudgetMs: availability.config.timings.persistenceBudgetMs, lockTimeoutMs: availability.config.timings.lockTimeoutMs },
      monotonicNowMs: mono,
      ...(deps.readWitness ? { readWitness: deps.readWitness } : {}),
      onDiagnostic: (code) => console.error(`[generation-worker] slide plan publication: ${code}`),
    });
    return { ...(success as GenerationResult), publicationFinalizer: finalizer };
  } finally {
    watch.stop();
  }
}

async function processResponse(
  script: Parameters<typeof buildSentenceIndex>[0],
  index: ReturnType<typeof buildSentenceIndex>,
  prompt: ReturnType<typeof buildSlidePlanPrompt>,
  rawText: string,
  fp: string,
  usage: { inputTokens: number; outputTokens: number } | null,
  costMicroUsd: bigint | undefined,
) {
  const planning = await planOffline({ script, index, prompt, adapter: createOfflineClaudeAdapter({ plan: rawText }), allowRepair: false });
  const out: RealPlanningOutcome = {
    status: "BLOCKED_BEFORE_REQUEST",
    requestCount: 1,
    repairRequested: false,
    repairBlocked: false,
    diagnostics: [],
    estimate: null,
    actualCostMicroUsd: Number(costMicroUsd ?? 0n),
    actualUsage: usage ? [{ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }] : [],
    remainingActualMicroUsd: null,
    planning: null,
    approval: null,
    readiness: null,
    strictRenderAllowed: false,
    scriptFingerprint: fp,
    promptFingerprint: prompt.fingerprint,
  };
  out.status = applyPlanningOutcome(out, planning, planning.status, script, []);
  return out;
}
