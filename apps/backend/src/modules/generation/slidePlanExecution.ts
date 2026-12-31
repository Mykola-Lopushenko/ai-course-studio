import type {
  GenerationJob as PrismaGenerationJob,
  GenerationQuote as PrismaGenerationQuote,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { env } from "../../config/env";
import { CodedHttpError, HttpError } from "../../middleware/errorHandler";
import { StageExecutionError } from "../../providers/ai/types";
import { SlidePlanCourseLockTimeoutError, SlidePlanCourseUnavailableError } from "./slidePlanPublicationLock";
import type { GenerationResult } from "../../providers/ai/types";
import type { PlannerTransport } from "../../lib/slides/planner/realClaudeAdapter";
import { microUsdToReservedCredits } from "../../lib/slides/planner/quoteCeiling";
import type {
  ExperimentalAuthorization,
  RealPlannerConfig,
} from "../../lib/slides/planner/realPlannerConfig";
import {
  preflightSlidePlanStage,
  runSlidePlanStage,
  type SlidePlanStageResult,
  type StageUsage,
} from "../../lib/slides/planner/slidePlanStageAdapter";
import {
  persistSlidePlanStageResultIn,
  SlidePlanStagePersistenceError,
} from "../lessonPlans/slidePlans.stageResult.service";
import {
  SLIDE_PLAN_TARGET_TYPE,
  resolveApprovedScript,
} from "./slidePlanGeneration";

/**
 * A4-R3-4B. OFFLINE execution of a `slide_plan` generation job and its safe persistence. Real Claude generation is NOT
 * enabled by this module and there is no path from here to it.
 *
 * RUNTIME INJECTION (the only way anything can execute)
 *  - The runtime ({ transport, authorizationFor }) is absent by default. No bootstrap, route, environment variable or
 *    configuration installs one. `installSlidePlanOfflineRuntimeForTests` is the only setter, it throws unless
 *    NODE_ENV is "test", and no production source file references it (a source-scan test pins that).
 *  - Without a runtime the job fails closed (SLIDE_PLAN_EXECUTION_UNAVAILABLE) before any script is read or transport used.
 *  - The execution mode is the constant "offline_test". AI_PROVIDER, ANTHROPIC_API_KEY and `job.provider` are never read:
 *    the job's provider column is metadata written at creation (R3-4A) and is ignored here.
 *  - This module imports no SDK, provider registry, Claude transport or authorization-phrase constant. The authorization
 *    the existing gated planner insists on is built by the injected runtime, bound to the EXACT model, prompt, script,
 *    wire-schema fingerprints, call count and spend cap of THIS job; R3-2's gate still verifies every binding.
 *
 * ORDER (no database transaction is open while the planner runs, so no lock is held during transport execution):
 *   runtime -> strict snapshot -> server-side script re-resolution + fingerprint -> pure preflight must reproduce the frozen
 *   versions and ceiling -> runSlidePlanStage -> explicit outcome mapping -> (worker success tx) R3-3 persistence.
 *
 * BILLING. Offline generation charges ZERO actual credits (`billedCredits: 0`): the worker's existing reconcile then
 * releases the whole reservation. `usageCostToCredits` is the pure future (R3-4C) mapping; it is never applied here.
 *
 * PRIVACY. Every error leaving this module is a StageExecutionError with a stable code and a FIXED message. Raw exception
 * text, model output, prompts, script text and planner diagnostics are never copied into errors or usage metadata.
 */

export const SLIDE_PLAN_EXECUTION_VERSION = "r3-4b-slide-plan-offline-execution-1";
const EXECUTION_MODE = "offline_test" as const;

export interface SlidePlanAuthorizationBindings {
  modelId: string;
  promptFingerprint: string;
  scriptFingerprint: string;
  wireSchemaFingerprint: string;
  maxCalls: number;
  maxEstimatedCostMicroUsd: number;
}

export interface SlidePlanOfflineRuntime {
  readonly transport: PlannerTransport;
  /** Builds the explicit authorization for exactly these bindings. Supplied only by tests. */
  authorizationFor(bindings: SlidePlanAuthorizationBindings): ExperimentalAuthorization;
}

let runtime: SlidePlanOfflineRuntime | null = null;

/**
 * TEST-ONLY. Allowed solely when NODE_ENV is exactly "test" (Vitest sets it); production, development, an unset or any other
 * value is refused. Nothing outside tests may call this, and no environment variable can turn execution on.
 */
export function installSlidePlanOfflineRuntimeForTests(candidate: SlidePlanOfflineRuntime): void {
  if (env.NODE_ENV !== "test")
    throw new Error("the slide plan offline runtime can only be installed when NODE_ENV is test");
  if (
    !candidate ||
    typeof (candidate as { authorizationFor?: unknown }).authorizationFor !== "function" ||
    typeof (candidate.transport as { send?: unknown } | undefined)?.send !== "function"
  )
    throw new Error(
      "an offline runtime needs a transport with send() and an authorizationFor() function",
    );
  runtime = candidate;
}

export function clearSlidePlanOfflineRuntimeForTests(): void {
  runtime = null;
}

// ---- failure classification -------------------------------------------------------------------------------------

export type SlidePlanExecutionCode =
  | "SLIDE_PLAN_EXECUTION_UNAVAILABLE"
  | "SLIDE_PLAN_SNAPSHOT_INVALID"
  | "SLIDE_PLAN_SCRIPT_CHANGED"
  | "SLIDE_PLAN_VERSION_MISMATCH"
  | "SLIDE_PLAN_TRANSPORT_ERROR"
  | "SLIDE_PLAN_RESPONSE_REJECTED"
  | "SLIDE_PLAN_INVALID_PLAN"
  | "SLIDE_PLAN_NOT_PLANNABLE"
  | "SLIDE_PLAN_PERSISTENCE_CONFLICT"
  | "SLIDE_PLAN_PERSISTENCE_FAILED"
  | "SLIDE_PLAN_INTERNAL_ERROR";

/** Fixed, non-sensitive messages. The ONLY text that ever reaches a job's errorMessage from this stage. */
export const SLIDE_PLAN_EXECUTION_MESSAGES: Record<SlidePlanExecutionCode, string> = {
  SLIDE_PLAN_EXECUTION_UNAVAILABLE: "Slide plan generation is not available right now.",
  SLIDE_PLAN_SNAPSHOT_INVALID: "The slide plan job could not be verified.",
  SLIDE_PLAN_SCRIPT_CHANGED: "The lesson's approved script changed; request a new slide plan.",
  SLIDE_PLAN_VERSION_MISMATCH:
    "The slide plan configuration changed since it was quoted; request a new quote.",
  SLIDE_PLAN_TRANSPORT_ERROR: "The slide plan could not be generated. Please try again.",
  SLIDE_PLAN_RESPONSE_REJECTED: "The generated slide plan response was not usable.",
  SLIDE_PLAN_INVALID_PLAN: "The generated slide plan did not pass validation.",
  SLIDE_PLAN_NOT_PLANNABLE: "This lesson's script cannot be planned.",
  SLIDE_PLAN_PERSISTENCE_CONFLICT: "A different slide plan is already recorded for this job.",
  SLIDE_PLAN_PERSISTENCE_FAILED: "The slide plan could not be saved.",
  SLIDE_PLAN_INTERNAL_ERROR: "Slide plan generation failed unexpectedly.",
};

const TERMINAL: Record<SlidePlanExecutionCode, "FAILED" | "FAILED_VALIDATION"> = {
  SLIDE_PLAN_EXECUTION_UNAVAILABLE: "FAILED",
  SLIDE_PLAN_SNAPSHOT_INVALID: "FAILED_VALIDATION",
  SLIDE_PLAN_SCRIPT_CHANGED: "FAILED_VALIDATION",
  SLIDE_PLAN_VERSION_MISMATCH: "FAILED_VALIDATION",
  SLIDE_PLAN_TRANSPORT_ERROR: "FAILED",
  SLIDE_PLAN_RESPONSE_REJECTED: "FAILED_VALIDATION",
  SLIDE_PLAN_INVALID_PLAN: "FAILED_VALIDATION",
  SLIDE_PLAN_NOT_PLANNABLE: "FAILED_VALIDATION",
  SLIDE_PLAN_PERSISTENCE_CONFLICT: "FAILED",
  SLIDE_PLAN_PERSISTENCE_FAILED: "FAILED",
  SLIDE_PLAN_INTERNAL_ERROR: "FAILED",
};

export function slidePlanFailure(
  code: SlidePlanExecutionCode,
  usage?: Record<string, unknown>,
): StageExecutionError {
  return new StageExecutionError(TERMINAL[code], code, SLIDE_PLAN_EXECUTION_MESSAGES[code], usage);
}

/**
 * Anything thrown while a slide_plan job runs that is not already a typed StageExecutionError (a database, billing or driver
 * error in the shared success transaction, say) becomes a fixed internal error: raw exception text is never stored.
 */
export function normalizeSlidePlanError(e: unknown): StageExecutionError {
  if (e instanceof StageExecutionError) return e;
  // F70: the Course-first publication transaction's own typed outcomes (slidePlanPublicationLock.ts). Fixed codes only; nothing was written in either case.
  if (e instanceof SlidePlanCourseLockTimeoutError) return slidePlanFailure("SLIDE_PLAN_PERSISTENCE_FAILED");
  if (e instanceof SlidePlanCourseUnavailableError) return slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");
  return slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR");
}

/** Maps an R3-3 persistence error to a stable, safe failure. Anything not typed by R3-3 is an internal error. */
export function mapPersistenceError(e: unknown): StageExecutionError {
  if (e instanceof StageExecutionError) return e;
  if (!(e instanceof SlidePlanStagePersistenceError))
    return slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR");
  switch (e.code) {
    case "SNAPSHOT_CHANGED":
    case "SCRIPT_INVALID":
      return slidePlanFailure("SLIDE_PLAN_SCRIPT_CHANGED");
    case "INCONSISTENT_RESULT":
    case "TOO_MANY_SLIDES":
    case "INVALID_INPUT":
      return slidePlanFailure("SLIDE_PLAN_INVALID_PLAN");
    case "JOB_MISMATCH":
    case "JOB_STATE":
    case "NOT_FOUND":
      return slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");
    case "CONFLICT":
      return slidePlanFailure("SLIDE_PLAN_PERSISTENCE_CONFLICT");
    default:
      return slidePlanFailure("SLIDE_PLAN_PERSISTENCE_FAILED");
  }
}

// ---- strict job snapshot: moved to the neutral ./slidePlanSnapshot (A4-R3-4C.3, D-C3.2); re-exported for compatibility ----
export {
  slidePlanExecutionSnapshotSchema,
  parseSlidePlanExecutionSnapshot,
  type SlidePlanExecutionSnapshot,
} from "./slidePlanSnapshot";
import {
  admitSlidePlanSnapshots,
  parseSlidePlanSettlementSnapshot,
  type SlidePlanSnapshotExecutionMode,
} from "./slidePlanSnapshot";

// ---- billing: pure future mapping (R3-4C) --------------------------------------------------------------------------

/**
 * Pure usage-to-credits mapping for the FUTURE real-usage billing (R3-4C). NOT applied to offline jobs, which bill zero.
 * Integer micro-USD in, whole credits out, using the margin and price frozen in the quote. Rejects anything that is not a
 * non-negative safe integer and never returns more than the reservation (`capped` says whether it had to).
 */
export function usageCostToCredits(
  actualCostMicroUsd: number,
  pricing: { targetGrossMarginPpm: number; microUsdPerCredit: number },
  reservedCredits: number,
): { credits: number; capped: boolean } {
  if (!Number.isSafeInteger(actualCostMicroUsd) || actualCostMicroUsd < 0)
    throw new RangeError("invalid actual cost");
  if (!Number.isSafeInteger(reservedCredits) || reservedCredits < 1)
    throw new RangeError("invalid reservation");
  if (actualCostMicroUsd === 0) return { credits: 0, capped: false };
  const credits = microUsdToReservedCredits(
    actualCostMicroUsd,
    pricing.targetGrossMarginPpm,
    pricing.microUsdPerCredit,
  );
  if (credits === null || !Number.isSafeInteger(credits) || credits < 0)
    throw new RangeError("cost cannot be converted");
  return credits > reservedCredits
    ? { credits: reservedCredits, capped: true }
    : { credits, capped: false };
}

// ---- execution -----------------------------------------------------------------------------------------------------

type Db = PrismaClient | Prisma.TransactionClient;

const canonical = (v: unknown): string => {
  const norm = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(norm)
      : x && typeof x === "object"
        ? Object.fromEntries(
            Object.entries(x as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([k, val]) => [k, norm(val)]),
          )
        : x;
  return JSON.stringify(norm(JSON.parse(JSON.stringify(v))));
};

function contentFreeUsage(
  u: StageUsage | undefined,
  billedCredits: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const tokens = (u?.actualUsage ?? []).reduce(
    (a, x) => ({
      inputTokens: a.inputTokens + (Number(x.inputTokens) || 0),
      outputTokens: a.outputTokens + (Number(x.outputTokens) || 0),
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
  return {
    slidePlanExecution: {
      executionVersion: SLIDE_PLAN_EXECUTION_VERSION,
      executionMode: EXECUTION_MODE,
      syntheticUsage: true,
      plannerRequestCount: u?.requestCount ?? 0,
      reportedInputTokens: tokens.inputTokens,
      reportedOutputTokens: tokens.outputTokens,
      reportedCostMicroUsd: u?.actualCostMicroUsd ?? 0,
      billedCredits,
      ...extra,
    },
  };
}

/** Explicit mapping of every non-success stage outcome. Detailed planner diagnostics are deliberately dropped here. */
export function failureFor(r: Exclude<SlidePlanStageResult, { kind: "success" }>): StageExecutionError {
  const usage = "usage" in r ? r.usage : undefined;
  const meta = contentFreeUsage(usage, 0);
  const has = (code: string) => r.diagnostics.some((d) => d.code === code);
  switch (r.kind) {
    case "blocked":
      if (r.reason === "authorization-mismatch")
        return slidePlanFailure("SLIDE_PLAN_VERSION_MISMATCH", meta);
      if (r.reason === "gate-blocked") return slidePlanFailure("SLIDE_PLAN_NOT_PLANNABLE", meta);
      return slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE", meta);
    case "rejected-request":
      return slidePlanFailure(
        has("stage-snapshot-mismatch") ? "SLIDE_PLAN_SCRIPT_CHANGED" : "SLIDE_PLAN_NOT_PLANNABLE",
        meta,
      );
    case "preflight-failure":
      return slidePlanFailure(
        r.diagnostics.some((d) => String(d.code).startsWith("config-"))
          ? "SLIDE_PLAN_VERSION_MISMATCH"
          : "SLIDE_PLAN_NOT_PLANNABLE",
        meta,
      );
    case "invalid-plan":
      if (r.planStatus === "SNAPSHOT_CHANGED")
        return slidePlanFailure("SLIDE_PLAN_SCRIPT_CHANGED", meta);
      if (r.planStatus === "PROMPT_MISMATCH")
        return slidePlanFailure("SLIDE_PLAN_VERSION_MISMATCH", meta);
      return slidePlanFailure("SLIDE_PLAN_INVALID_PLAN", meta); // FAIL / INCONCLUSIVE / invalid draft / inconsistent: never persisted
    case "provider-failure":
      if (r.phase === "transport") return slidePlanFailure("SLIDE_PLAN_TRANSPORT_ERROR", meta);
      if (r.phase === "response-rejected")
        return slidePlanFailure("SLIDE_PLAN_RESPONSE_REJECTED", meta);
      return slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR", meta);
    default:
      return slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR", meta);
  }
}

/**
 * Runs the offline slide plan stage for a claimed job and returns the in-memory result for the worker's success transaction
 * (`output.stageResult` holds lesson content and is never persisted outside R3-3). Throws only StageExecutionError.
 */
export async function runSlidePlanExecution(
  db: Db,
  job: PrismaGenerationJob,
  quote: PrismaGenerationQuote,
): Promise<GenerationResult> {
  try {
    return await execute(db, job, quote);
  } catch (e) {
    if (e instanceof StageExecutionError) throw e;
    throw slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR"); // never forwards e.message
  }
}

/**
 * R3-4C.5B. Steps 2-4 of `execute`, extracted UNCHANGED so the offline path and the production worker path verify a job identically:
 * strict frozen snapshot, job/quote/target cross-checks, server-side approved-script re-resolution and fingerprint, and a pure preflight that
 * must reproduce the frozen versions and ceiling. Reads only; throws only StageExecutionError (never forwards raw exception text).
 */
export async function verifyJobInputs(
  db: Db,
  job: PrismaGenerationJob,
  quote: PrismaGenerationQuote,
  expectedMode: SlidePlanSnapshotExecutionMode,
) {
  // 2. The frozen snapshot is the only execution input. Nothing is substituted from the environment.
  // R3-4D.4 (path-local mode contract): the job and its quote must be a consistent V2 pair whose frozen execution mode is the mode of THIS path,
  // so a direct caller of either path cannot bypass the worker admission. A historical V1 pair never starts new execution (unavailable, the
  // approved legacy policy); a malformed, unsupported or inconsistent pair is a snapshot-validation failure; a valid pair frozen for the OTHER
  // mode (a production-required job reaching the offline path, or the reverse) is unavailable and nothing is read or sent.
  // The job/quote LINK is verified first: only a consistently linked pair can be classified as legacy. (`job.quoteId !== quote.id` is redundant for the
  // worker, which loads the quote by that id, but this function is exported and the identity check is kept as a cheap defensive invariant.)
  if (
    job.stage !== SLIDE_PLAN_GENERATION_STAGE ||
    quote.stage !== SLIDE_PLAN_GENERATION_STAGE ||
    quote.courseId !== job.courseId ||
    job.quoteId !== quote.id
  )
    throw slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");
  const admission = admitSlidePlanSnapshots(job.inputSnapshot, quote.costDriversJson);
  if (admission.kind === "legacy_v1") throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE");
  if (admission.kind === "invalid") throw slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");
  if (admission.mode !== expectedMode) throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE");
  const snap = admission.snap;
  if (
    job.targetType !== SLIDE_PLAN_TARGET_TYPE ||
    job.targetId !== snap.lessonId ||
    quote.estimatedCredits !== snap.reservedCredits
  )
    throw slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");

  // 3. Course in the quoting workspace; the script re-resolved SERVER-SIDE with the quote's own logic, no locks held.
  const course = await db.course.findFirst({
    where: { id: job.courseId, workspaceId: quote.workspaceId },
  });
  if (!course) throw slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");
  let script;
  try {
    script = await resolveApprovedScript(db, job.courseId, snap.lessonId);
  } catch (e) {
    if (e instanceof CodedHttpError) throw slidePlanFailure("SLIDE_PLAN_SCRIPT_CHANGED");
    if (e instanceof HttpError && e.status === 404)
      throw slidePlanFailure("SLIDE_PLAN_SNAPSHOT_INVALID");
    throw e;
  }
  if (
    script.scriptVersionId !== snap.stageInput.scriptVersionId ||
    script.fingerprint !== snap.stageInput.scriptFingerprint
  )
    throw slidePlanFailure("SLIDE_PLAN_SCRIPT_CHANGED");

  // 4. The pure preflight must reproduce the frozen versions and ceiling exactly; no new price is ever computed or reserved.
  const config: RealPlannerConfig = { ...snap.generationConfig };
  const pre = preflightSlidePlanStage({
    lessonId: snap.lessonId,
    script: script.input,
    scriptSnapshot: {
      scriptVersionId: script.scriptVersionId,
      scriptFingerprint: script.fingerprint,
    },
    config,
    quote: snap.quoteSettings,
  });
  if (!pre.ok) {
    if (pre.kind === "rejected-request") throw slidePlanFailure("SLIDE_PLAN_SCRIPT_CHANGED");
    throw slidePlanFailure(
      pre.diagnostics.some((d) => String(d.code).startsWith("config-"))
        ? "SLIDE_PLAN_VERSION_MISMATCH"
        : "SLIDE_PLAN_NOT_PLANNABLE",
    );
  }
  const { versions, ceiling } = pre.preflight;
  if (
    canonical(versions) !== canonical(snap.versions) ||
    ceiling.reservedCredits !== quote.estimatedCredits ||
    canonical(ceiling) !== canonical(snap.ceiling)
  )
    throw slidePlanFailure("SLIDE_PLAN_VERSION_MISMATCH");

  return { snap, script, config, versions, ceiling };
}

async function execute(
  db: Db,
  job: PrismaGenerationJob,
  quote: PrismaGenerationQuote,
): Promise<GenerationResult> {
  // 1. Fail closed without an injected runtime: before the script is read and before anything can reach a transport.
  const rt = runtime;
  if (!rt) throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE");

  // 2-4. Frozen snapshot, server-side script re-resolution and the pure preflight (shared with the production path).
  const { snap, script, config, versions } = await verifyJobInputs(db, job, quote, "offline_test");

  // 5. Authorization for exactly these bindings (supplied by the injected runtime; R3-2's gate re-verifies every binding).
  let authorization: ExperimentalAuthorization;
  try {
    authorization = rt.authorizationFor({
      modelId: config.modelId,
      promptFingerprint: versions.promptFingerprint,
      scriptFingerprint: versions.scriptFingerprint,
      wireSchemaFingerprint: versions.wireSchemaFingerprint,
      maxCalls: config.maxCalls,
      maxEstimatedCostMicroUsd: config.maxEstimatedCostMicroUsd,
    });
  } catch {
    throw slidePlanFailure("SLIDE_PLAN_EXECUTION_UNAVAILABLE");
  }

  // 6. The existing stage adapter. Offline mode only; repair is impossible (maxCalls 1, allowRepair false); no retry here.
  let result: SlidePlanStageResult;
  try {
    result = await runSlidePlanStage({
      lessonId: snap.lessonId,
      script: script.input,
      scriptSnapshot: {
        scriptVersionId: script.scriptVersionId,
        scriptFingerprint: script.fingerprint,
      },
      config,
      executionMode: EXECUTION_MODE,
      transport: rt.transport,
      authorization,
      quote: snap.quoteSettings,
    });
  } catch {
    throw slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR");
  }
  if (result.kind !== "success") throw failureFor(result);

  // 7. Success: PASS or NEEDS_HUMAN_REVIEW. Offline generation bills ZERO credits; the worker releases the whole reservation.
  return {
    output: { stageResult: result },
    actualCreditsUsed: 0,
    usageMetadata: contentFreeUsage(result.usage, 0, {
      validationState: result.validationState,
      versions: pickVersions(result.versions),
    }),
  };
}

export function pickVersions(v: {
  adapterVersion: string;
  promptVersion: string;
  promptFingerprint: string;
  wireSchemaFingerprint: string;
  modelId: string;
}) {
  return {
    adapterVersion: v.adapterVersion,
    promptVersion: v.promptVersion,
    promptFingerprint: v.promptFingerprint,
    wireSchemaFingerprint: v.wireSchemaFingerprint,
    modelId: v.modelId,
  };
}

/**
 * Worker success-transaction handler. Called AFTER the worker's conditional RUNNING -> SUCCEEDED write and BEFORE reconcile and
 * the final update that sets `completedAt` (R3-3's xmin guard requires exactly this position). It persists through R3-3 in the
 * SAME transaction, so a failure rolls back the status change and every billing write. The job target stays the lesson.
 */
export async function handleSlidePlanSuccess(
  tx: Prisma.TransactionClient,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  // R3-4D.4: HISTORICAL settlement reader. Publication accepts a valid V1 (legitimately authorized historical work) or a valid V2 snapshot; it is
  // deliberately NOT the new-execution admission, so already-authorized work is never invalidated retroactively.
  const snap = parseSlidePlanSettlementSnapshot(job.inputSnapshot)?.snap ?? null;
  const stageResult = (result.output as { stageResult?: unknown } | undefined)?.stageResult;
  if (!snap || !stageResult || typeof stageResult !== "object")
    throw slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR");
  let workspaceId: string;
  try {
    workspaceId = (await tx.generationQuote.findUniqueOrThrow({ where: { id: job.quoteId } }))
      .workspaceId;
  } catch {
    throw slidePlanFailure("SLIDE_PLAN_INTERNAL_ERROR");
  }
  try {
    await persistSlidePlanStageResultIn(
      tx,
      { workspaceId, courseId: job.courseId },
      {
        generationJobId: job.id,
        lessonId: snap.lessonId,
        expectedScriptVersionId: snap.stageInput.scriptVersionId,
        expectedScriptFingerprint: snap.stageInput.scriptFingerprint,
        stageResult: stageResult as never,
      },
    );
  } catch (e) {
    throw mapPersistenceError(e);
  }
  return { targetType: SLIDE_PLAN_TARGET_TYPE, targetId: snap.lessonId };
}
