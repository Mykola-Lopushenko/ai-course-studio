import type { GenerationJob, Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { GenerationValidationError, StageExecutionError, type AiProvider, type GenerationResult } from "../../providers/ai/types";
import { getAiProvider } from "../../providers/ai/registry";
import { mockAiProvider } from "../../providers/ai/mockProvider";
import {
  BRIEF_ANALYSIS_STAGE,
  CHECKPOINT_TRANSACTION_OPTIONS,
  classifyCheckpointOutcome,
  persistBriefAnalysisCheckpoint,
  toSanitizedCheckpointDiagnostic,
  validateCheckpointRow,
  type BriefAnalysisCheckpointInput,
  type BriefAnalysisOwnershipToken,
  type CheckpointOutcome,
} from "./briefAnalysisCheckpoint";
import {
  MAX_PERSISTENCE_RETRIES,
  PERSISTENCE_RETRY_DELAYS_MS,
  lockJobForUpdate,
  ownershipLostReason,
  terminalFailManagedJob,
  type DurableDb,
  type ManagedRunOutcome,
} from "./briefAnalysisDurable";
import { enterEpisodeOnce, isFirstEpisode } from "./briefAnalysisOwnership";
import { drivePublication } from "./briefAnalysisPublication";

/**
 * UX-3C.5A.4A.P2.2 - execution of ONE ownership episode of a checkpoint-managed brief_analysis job.
 *
 * ORDER (never changed, never re-entered within an episode):
 *   1. in-process duplicate-entry guard (an episode runs this path at most once per process; episodes are random-UUID unique);
 *   2. FENCED pre-provider inspection: ONE short transaction, job row FOR UPDATE first, exact (stage, RUNNING, lockedBy, claimedAt) comparison, then the
 *      checkpoint is read and validated. Only a FIRST episode (startedAt === claimedAt) with NO checkpoint may execute the provider; every other combination
 *      is publication-only, a fail-closed terminal (reclaim without evidence) or an operator-resolution case - the provider is NEVER called again;
 *   3. the provider call, OUTSIDE any database transaction, at most once;
 *   4. usage evidence: real-provider usage is passed through UNCHANGED (missing / incomplete / malformed evidence stays ineligible and is judged by the P2.1
 *      assessment); explicit synthetic usage exists ONLY for the actual mock provider instance;
 *   5. durable persistence through the P2.1 implementation: bounded retries ONLY after a confirmed rollback (max 3 additional), the P2.1 ambiguity resolution
 *      (max 3 additional resolution attempts) is never reset by those retries, and an unresolved outcome preserves state and reservation;
 *   6. publication starts only after the checkpoint is CONFIRMED durable.
 */

export interface ManagedRunDeps {
  db: DurableDb & Pick<typeof prisma, "generationJob" | "generationQuote">;
  getProvider: (name: string) => AiProvider;
  sleep: (ms: number) => Promise<void>;
  persist: typeof persistBriefAnalysisCheckpoint;
  now: () => Date;
}

export function defaultManagedRunDeps(): ManagedRunDeps {
  return { db: prisma, getProvider: getAiProvider, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), persist: persistBriefAnalysisCheckpoint, now: () => new Date() };
}

/** Fixed, content-free codes written to GenerationJob.errorCode by this module. */
export const BRIEF_ANALYSIS_ERROR_CODES = {
  RESULT_INVALID: "BRIEF_ANALYSIS_RESULT_INVALID",
  RESULT_NOT_STORABLE: "BRIEF_ANALYSIS_RESULT_NOT_STORABLE",
  USAGE_EVIDENCE_INELIGIBLE: "BRIEF_ANALYSIS_USAGE_INELIGIBLE",
  PUBLICATION_EXHAUSTED: "BRIEF_ANALYSIS_PUBLICATION_EXHAUSTED",
  PROVIDER_FAILURE: "PROVIDER_FAILURE",
} as const;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Synthetic usage evidence (MOCK PROVIDER ONLY)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** True ONLY for the one actual mock provider instance (identity, not a name or a job field). A real provider can never satisfy this. */
export function isActualMockProvider(provider: AiProvider): boolean {
  return provider === mockAiProvider;
}

/**
 * Explicit, disclosed synthetic evidence for the mock provider, which returns no usage. It satisfies the P2.1 assessment (positive credits <-> positive
 * counts, zero credits <-> all-zero counts) and is marked `synthetic: true` with the invoked mock provider's name. It is NEVER applied to another provider.
 */
export function buildSyntheticMockUsage(provider: AiProvider, actualCreditsUsed: number, model: string | null): Record<string, unknown> {
  return {
    model: model && model.trim().length > 0 ? model : "mock",
    inputTokens: actualCreditsUsed > 0 ? actualCreditsUsed : 0,
    outputTokens: 0,
    synthetic: true,
    syntheticProvider: provider.name,
  };
}

/** What the checkpoint receives as `usageMetadata`: real usage verbatim; synthetic ONLY for the actual mock provider AND only when it returned none. */
export function resolveCheckpointUsage(provider: AiProvider, result: Pick<GenerationResult, "usageMetadata" | "actualCreditsUsed">, model: string | null): unknown {
  if (result.usageMetadata === undefined && isActualMockProvider(provider)) {
    return buildSyntheticMockUsage(provider, result.actualCreditsUsed, model);
  }
  return result.usageMetadata;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Fenced pre-provider inspection
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type Inspection =
  | { kind: "OWNERSHIP_LOST"; reason: string }
  | { kind: "NO_CHECKPOINT"; firstEpisode: boolean }
  | { kind: "PENDING"; publishAttempts: number }
  | { kind: "TERMINAL_CHECKPOINT"; state: string }
  | { kind: "UNUSABLE_CHECKPOINT"; reason: string }
  | { kind: "DEFERRED" };

const INSPECTION_RETRIES = 3;

export async function inspectEpisode(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken): Promise<Inspection> {
  for (let attempt = 0; attempt <= INSPECTION_RETRIES; attempt += 1) {
    try {
      return await deps.db.$transaction(async (tx): Promise<Inspection> => {
        const job = await lockJobForUpdate(tx, token.jobId);
        const lost = ownershipLostReason(job, token);
        if (lost) return { kind: "OWNERSHIP_LOST", reason: lost };
        const row = await tx.briefAnalysisResultCheckpoint.findUnique({ where: { jobId: token.jobId } });
        if (!row) return { kind: "NO_CHECKPOINT", firstEpisode: isFirstEpisode(job!) };
        const v = validateCheckpointRow(row);
        if (v.kind === "VALID_PENDING") return { kind: "PENDING", publishAttempts: v.checkpoint.publishAttempts };
        if (v.kind === "VALID_TERMINAL") return { kind: "TERMINAL_CHECKPOINT", state: v.state };
        if (v.kind === "UNSUPPORTED_SCHEMA_VERSION") return { kind: "UNUSABLE_CHECKPOINT", reason: "UNSUPPORTED_SCHEMA_VERSION" };
        return { kind: "UNUSABLE_CHECKPOINT", reason: `CORRUPT_${v.code}` };
      }, CHECKPOINT_TRANSACTION_OPTIONS);
    } catch {
      if (attempt < INSPECTION_RETRIES) await deps.sleep(PERSISTENCE_RETRY_DELAYS_MS[Math.min(attempt, PERSISTENCE_RETRY_DELAYS_MS.length - 1)]!);
    }
  }
  return { kind: "DEFERRED" };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Persistence with bounded retries
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Re-runs the idempotent P2.1 persistence ONLY after a CONFIRMED rollback (TRANSIENT_DB_FAILURE / UNEXPECTED_FAILURE: the transaction provably did not commit),
 * at most MAX_PERSISTENCE_RETRIES (3) additional times. These retries are separate from publication attempts and from the P2.1 resolution budget. An ambiguous
 * outcome is NEVER retried here: persistBriefAnalysisCheckpoint already spent its own bounded resolution budget on it, and starting another persistence call
 * would reset that budget. No provider request is ever made.
 */
export async function persistWithBoundedRetries(deps: ManagedRunDeps, input: BriefAnalysisCheckpointInput): Promise<{ outcome: CheckpointOutcome; rollbackRetries: number }> {
  let rollbackRetries = 0;
  for (;;) {
    const outcome = await deps.persist(deps.db, input);
    const policy = classifyCheckpointOutcome(outcome);
    const confirmedRollback = (policy.category === "TRANSIENT" || policy.category === "UNEXPECTED") && policy.confirmedNotPersistedByThisCall && !policy.originalCommitAmbiguous;
    if (confirmedRollback && rollbackRetries < MAX_PERSISTENCE_RETRIES) {
      await deps.sleep(PERSISTENCE_RETRY_DELAYS_MS[Math.min(rollbackRetries, PERSISTENCE_RETRY_DELAYS_MS.length - 1)]!);
      rollbackRetries += 1;
      continue;
    }
    return { outcome, rollbackRetries };
  }
}

function logOutcome(jobId: string, outcome: CheckpointOutcome): void {
  console.error("[generation-worker] brief_analysis checkpoint outcome", toSanitizedCheckpointDiagnostic(jobId, outcome));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The managed run
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

function tokenOf(job: GenerationJob): BriefAnalysisOwnershipToken | null {
  if (job.lockedBy === null || job.claimedAt === null) return null;
  return { jobId: job.id, lockedBy: job.lockedBy, claimedAt: job.claimedAt };
}

export async function runCheckpointManagedBriefAnalysis(job: GenerationJob, deps: ManagedRunDeps = defaultManagedRunDeps()): Promise<ManagedRunOutcome> {
  if (job.stage !== BRIEF_ANALYSIS_STAGE) return { kind: "OPERATOR_RESOLUTION", reason: "WRONG_STAGE" };
  const token = tokenOf(job);
  if (!token) return { kind: "OPERATOR_RESOLUTION", reason: "OWNERSHIP_FIELDS_MISSING" };
  if (!enterEpisodeOnce(job)) return { kind: "DUPLICATE_ENTRY" };

  const inspection = await inspectEpisode(deps, token);
  switch (inspection.kind) {
    case "OWNERSHIP_LOST":
      return { kind: "OWNERSHIP_LOST", reason: inspection.reason };
    case "DEFERRED":
      return { kind: "DEFERRED", reason: "INSPECTION_UNAVAILABLE" };
    case "TERMINAL_CHECKPOINT":
      return { kind: "OPERATOR_RESOLUTION", reason: `CHECKPOINT_${inspection.state}_ON_RUNNING_JOB` };
    case "UNUSABLE_CHECKPOINT":
      return { kind: "OPERATOR_RESOLUTION", reason: inspection.reason };
    case "PENDING":
      // A reclaimed (or first-episode-with-checkpoint) job: publication ONLY. The baseline B is the durable counter observed under the job lock at episode start.
      return drivePublication(deps, token, inspection.publishAttempts);
    case "NO_CHECKPOINT":
      if (!inspection.firstEpisode) {
        // A RECLAIM without its checkpoint: the provider must never run again. The reclaim fence plus the job lock prove no episode can still persist one
        // (a previous episode's persistence is fenced out by the episode mismatch), so the approved WORKER_ABANDONED handling applies.
        return abandonReclaimWithoutCheckpoint(deps, token);
      }
      return executeProviderOnce(job, token, deps);
  }
}

async function abandonReclaimWithoutCheckpoint(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken): Promise<ManagedRunOutcome> {
  const r = await terminalFailManagedJob(deps.db, token, {
    status: "FAILED",
    errorCode: "WORKER_ABANDONED",
    errorMessage: "This generation was abandoned by the worker process that claimed it and no durable result existed to publish.",
    checkpoint: "NONE_EXPECTED",
  });
  return mapTerminal(r, "WORKER_ABANDONED");
}

export function mapTerminal(r: Awaited<ReturnType<typeof terminalFailManagedJob>>, errorCode: string): ManagedRunOutcome {
  switch (r.kind) {
    case "APPLIED":
      return { kind: "TERMINAL_FAILED", errorCode };
    case "OWNERSHIP_LOST":
      return { kind: "OWNERSHIP_LOST", reason: r.reason };
    case "REFUSED":
      return { kind: "OPERATOR_RESOLUTION", reason: r.reason };
    case "UNRESOLVED":
      return { kind: "UNRESOLVED", reason: "TERMINAL_WRITE_OUTCOME_UNKNOWN" };
  }
}

async function executeProviderOnce(job: GenerationJob, token: BriefAnalysisOwnershipToken, deps: ManagedRunDeps): Promise<ManagedRunOutcome> {
  const quote = await deps.db.generationQuote.findUnique({ where: { id: job.quoteId } });
  if (!quote) return { kind: "OPERATOR_RESOLUTION", reason: "QUOTE_MISSING" };

  let provider: AiProvider;
  let result: GenerationResult;
  try {
    provider = deps.getProvider(job.provider ?? "mock");
    result = await provider.generate({
      stage: job.stage,
      payload: { ...(job.inputSnapshot as Record<string, unknown> | null), estimatedCredits: quote.estimatedCredits },
    });
  } catch (thrown) {
    // No result was obtained: the legacy failure semantics apply (job failed, full reservation released exactly once, no charge), fenced to THIS episode.
    const validationError = thrown instanceof GenerationValidationError ? thrown : undefined;
    const stageError = thrown instanceof StageExecutionError ? thrown : undefined;
    const isValidation = stageError ? stageError.terminalStatus === "FAILED_VALIDATION" : Boolean(validationError);
    const errorCode = stageError?.code ?? validationError?.code ?? BRIEF_ANALYSIS_ERROR_CODES.PROVIDER_FAILURE;
    const diagnostic = stageError
      ? stageError.usageMetadata
      : validationError?.usageMetadata
        ? { ...validationError.usageMetadata, diagnostics: validationError.diagnostics ?? undefined }
        : undefined;
    const r = await terminalFailManagedJob(deps.db, token, {
      status: isValidation ? "FAILED_VALIDATION" : "FAILED",
      errorCode,
      errorMessage: thrown instanceof Error ? thrown.message : "Unknown provider error",
      checkpoint: "NONE_EXPECTED",
      diagnosticUsage: diagnostic as Prisma.InputJsonValue | undefined,
    });
    return mapTerminal(r, errorCode);
  }

  const usageMetadata = resolveCheckpointUsage(provider, result, job.model);
  const input: BriefAnalysisCheckpointInput = { token, output: result.output, actualCreditsUsed: result.actualCreditsUsed, usageMetadata };
  const { outcome } = await persistWithBoundedRetries(deps, input);
  return handlePersistOutcome(deps, token, outcome);
}

async function handlePersistOutcome(deps: ManagedRunDeps, token: BriefAnalysisOwnershipToken, outcome: CheckpointOutcome): Promise<ManagedRunOutcome> {
  const policy = classifyCheckpointOutcome(outcome);
  switch (outcome.kind) {
    case "CREATED":
    case "EXISTING_EQUIVALENT": {
      if (!outcome.publicationEligible) {
        // P-D1: a valid result with ineligible usage evidence is preserved (ABANDONED, payload retained) and the reservation released exactly once; never published, never charged.
        const r = await terminalFailManagedJob(deps.db, token, {
          status: "FAILED",
          errorCode: BRIEF_ANALYSIS_ERROR_CODES.USAGE_EVIDENCE_INELIGIBLE,
          errorMessage: "The provider did not supply verifiable usage for this analysis, so it was not published or charged.",
          checkpoint: "ABANDON_PENDING",
        });
        return mapTerminal(r, BRIEF_ANALYSIS_ERROR_CODES.USAGE_EVIDENCE_INELIGIBLE);
      }
      // The checkpoint is CONFIRMED durable. A first episode starts with the counter at 0 (no checkpoint existed before this episode created it).
      return drivePublication(deps, token, 0);
    }
    case "OWNERSHIP_LOST":
    case "WRONG_STAGE":
      return { kind: "OWNERSHIP_LOST", reason: outcome.kind === "OWNERSHIP_LOST" ? outcome.reason : "WRONG_STAGE" };
    case "INVALID_INPUT": {
      if (outcome.code === "TOKEN_INVALID" || outcome.code === "INPUT_SNAPSHOT_INVALID") {
        logOutcome(token.jobId, outcome);
        return { kind: "OPERATOR_RESOLUTION", reason: outcome.code };
      }
      const r = await terminalFailManagedJob(deps.db, token, {
        status: "FAILED_VALIDATION",
        errorCode: BRIEF_ANALYSIS_ERROR_CODES.RESULT_INVALID,
        errorMessage: "The provider returned a result that is not a valid brief analysis.",
        checkpoint: "NONE_EXPECTED",
      });
      return mapTerminal(r, BRIEF_ANALYSIS_ERROR_CODES.RESULT_INVALID);
    }
    case "CHECKPOINT_CONSTRAINT_VIOLATION": {
      // F22 matrix: ONLY a confirmed initial RESULT_PAYLOAD violation is a permanent failure. A USAGE_PAYLOAD violation means valid evidence could not be safely
      // persisted: hold and escalate (operator resolution, reservation preserved). Lifecycle / OTHER violations are never classified as a provider failure.
      if (policy.permanentValidationFailure && outcome.constraint === "RESULT_PAYLOAD") {
        const r = await terminalFailManagedJob(deps.db, token, {
          status: "FAILED_VALIDATION",
          errorCode: BRIEF_ANALYSIS_ERROR_CODES.RESULT_NOT_STORABLE,
          errorMessage: "The provider's result cannot be stored.",
          checkpoint: "NONE_EXPECTED",
        });
        return mapTerminal(r, BRIEF_ANALYSIS_ERROR_CODES.RESULT_NOT_STORABLE);
      }
      logOutcome(token.jobId, outcome);
      return { kind: "OPERATOR_RESOLUTION", reason: "CHECKPOINT_CONSTRAINT_VIOLATION" };
    }
    case "TRANSIENT_DB_FAILURE":
    case "UNEXPECTED_FAILURE":
      // Retries exhausted after confirmed rollbacks. NOT a permanent failure: the in-memory result is lost with this process, the reservation is preserved and the
      // stale recovery (checkpoint-aware, no provider call) observes the real durable state later.
      logOutcome(token.jobId, outcome);
      return { kind: "DEFERRED", reason: "PERSISTENCE_RETRIES_EXHAUSTED" };
    case "UNRESOLVED_COMMIT_OUTCOME":
      logOutcome(token.jobId, outcome);
      return { kind: "UNRESOLVED", reason: "CHECKPOINT_COMMIT_OUTCOME_UNKNOWN" };
    case "CONFLICT":
    case "CORRUPT_EXISTING":
    case "UNSUPPORTED_SCHEMA_VERSION":
    case "INPUT_PROVENANCE_MISMATCH":
    case "EXISTING_TERMINAL":
      logOutcome(token.jobId, outcome);
      return { kind: "OPERATOR_RESOLUTION", reason: outcome.kind };
  }
}
