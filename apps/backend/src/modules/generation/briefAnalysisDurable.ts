import type { BriefAnalysisResultCheckpoint as CheckpointRow, Prisma, PrismaClient } from "@prisma/client";
import { releaseValidatedReservation, ReservedBalanceGuardError } from "../billing/billing.service";
import {
  BRIEF_ANALYSIS_STAGE,
  CHECKPOINT_LOCK_TIMEOUT,
  CHECKPOINT_TRANSACTION_OPTIONS,
  MAX_RESOLUTION_ATTEMPTS,
  validateCheckpointRow,
  type BriefAnalysisOwnershipToken,
  type OwnershipLostReason,
} from "./briefAnalysisCheckpoint";

/**
 * UX-3C.5A.4A.P2.2 - low-level, shared building blocks for the checkpoint-managed brief_analysis paths: fenced job / checkpoint row locks (job FIRST, checkpoint
 * SECOND, the approved order), the exact ownership comparison, and the ONE atomic terminal-failure transaction (job FAILED + exactly one reservation release +
 * checkpoint ABANDONED where applicable). Nothing here calls a provider.
 */
export type Tx = Prisma.TransactionClient;
export type DurableDb = Pick<PrismaClient, "$transaction">;

export interface LockedJobRow {
  id: string;
  courseId: string;
  stage: string;
  status: string;
  lockedBy: string | null;
  claimedAt: Date | null;
  startedAt: Date | null;
  quoteId: string;
  inputSnapshot: unknown;
}

/** Transaction-local lock timeout, then the job row FOR UPDATE (parameterized). Must be the first data statement of a Course-less transaction. */
export async function lockJobForUpdate(tx: Tx, jobId: string): Promise<LockedJobRow | null> {
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${CHECKPOINT_LOCK_TIMEOUT}, true)`;
  const rows = await tx.$queryRaw<LockedJobRow[]>`
    SELECT "id", "courseId", "stage", "status"::text AS "status", "lockedBy", "claimedAt", "startedAt", "quoteId", "inputSnapshot"
    FROM "GenerationJob" WHERE "id" = ${jobId} FOR UPDATE`;
  return rows[0] ?? null;
}

/** Same lock as above but WITHOUT setting lock_timeout (for a transaction that already set it, e.g. after the Course lock helper). */
export async function lockJobRowOnly(tx: Tx, jobId: string): Promise<LockedJobRow | null> {
  const rows = await tx.$queryRaw<LockedJobRow[]>`
    SELECT "id", "courseId", "stage", "status"::text AS "status", "lockedBy", "claimedAt", "startedAt", "quoteId", "inputSnapshot"
    FROM "GenerationJob" WHERE "id" = ${jobId} FOR UPDATE`;
  return rows[0] ?? null;
}

/** Locks the checkpoint row (job lock must already be held) and returns it freshly read, or null. */
export async function lockCheckpointForUpdate(tx: Tx, jobId: string): Promise<CheckpointRow | null> {
  await tx.$queryRaw`SELECT "id" FROM "BriefAnalysisResultCheckpoint" WHERE "jobId" = ${jobId} FOR UPDATE`;
  return tx.briefAnalysisResultCheckpoint.findUnique({ where: { jobId } });
}

/** Exact episode comparison, in the same order as the P2.1 persistence fence. null = this token owns the (locked) job. */
export function ownershipLostReason(job: LockedJobRow | null, token: BriefAnalysisOwnershipToken): OwnershipLostReason | "WRONG_STAGE" | null {
  if (!job) return "JOB_NOT_FOUND";
  if (job.stage !== BRIEF_ANALYSIS_STAGE) return "WRONG_STAGE";
  if (job.status !== "RUNNING") return "JOB_NOT_RUNNING";
  if (job.lockedBy !== token.lockedBy) return "OWNER_MISMATCH";
  if (!(job.claimedAt instanceof Date) || job.claimedAt.getTime() !== token.claimedAt.getTime()) return "EPOCH_MISMATCH";
  return null;
}

/** Thrown INSIDE a transaction to roll it back with a fixed, content-free reason. Never escapes the module that throws it. */
export class ManagedRefusal extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = "ManagedRefusal";
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Atomic terminal failure
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export interface TerminalFailureSpec {
  status: "FAILED" | "FAILED_VALIDATION";
  /** Stable machine-readable code, also written to the checkpoint's lastErrorCode when it is abandoned (shape ^[A-Z][A-Z0-9_]{0,63}$). */
  errorCode: string;
  errorMessage: string;
  /**
   * NONE_EXPECTED: no checkpoint may exist (provider failure, invalid result, abandoned crash window): a present checkpoint refuses the write (operator resolution).
   * ABANDON_PENDING: a VALID PENDING_PUBLICATION checkpoint must exist and is moved to ABANDONED with its payload retained (30-day retention, P2.1 lifecycle shape).
   */
  checkpoint: "NONE_EXPECTED" | "ABANDON_PENDING";
  /** Provider failure diagnostics only (the legacy failure path stored these in usageMetadataJson, which is never exposed on the wire). */
  diagnosticUsage?: Prisma.InputJsonValue;
}

export type TerminalFailureOutcome =
  | { kind: "APPLIED" }
  | { kind: "OWNERSHIP_LOST"; reason: OwnershipLostReason | "WRONG_STAGE" }
  /** The write was rolled back because the durable state is not the one the policy needs (fixed reason, no content). Operator resolution. */
  | { kind: "REFUSED"; reason: string }
  /** The outcome of the write could not be established within the bounded resolution budget; nothing else was changed. */
  | { kind: "UNRESOLVED"; lastErrorName: string };

/**
 * The writes of the terminal policy, INSIDE a transaction that already holds the job row lock (and nothing else of this job). Order: checkpoint row lock ->
 * checkpoint expectation -> settlement guards -> exactly one RELEASE -> checkpoint ABANDONED (payload retained) -> job terminal write. Throws ManagedRefusal (which rolls
 * the whole transaction back) when the durable state is not the one the policy needs.
 */
export async function applyTerminalFailureInTx(tx: Tx, job: Pick<LockedJobRow, "id" | "quoteId">, spec: TerminalFailureSpec): Promise<void> {
  const cp = await lockCheckpointForUpdate(tx, job.id); // checkpoint row lock (job lock already held by the caller)
  if (spec.checkpoint === "NONE_EXPECTED") {
    if (cp) throw new ManagedRefusal("CHECKPOINT_PRESENT");
  } else {
    if (!cp) throw new ManagedRefusal("CHECKPOINT_ABSENT");
    const v = validateCheckpointRow(cp);
    if (v.kind !== "VALID_PENDING") throw new ManagedRefusal("CHECKPOINT_NOT_PENDING");
  }

  // Settlement: exactly one RELEASE, never after a CHARGE or another RELEASE.
  const settled = await tx.creditLedgerEntry.count({ where: { jobId: job.id, type: { in: ["CHARGE", "RELEASE"] } } });
  if (settled > 0) throw new ManagedRefusal("SETTLEMENT_ALREADY_RECORDED");
  const quote = await tx.generationQuote.findUnique({ where: { id: job.quoteId } });
  if (!quote) throw new ManagedRefusal("QUOTE_MISSING");
  const reserve = await tx.creditLedgerEntry.findFirst({ where: { jobId: job.id, type: "RESERVE" } });
  const reservedAmount = reserve?.amount ?? 0;
  if (reservedAmount !== quote.estimatedCredits) throw new ManagedRefusal("RESERVATION_MISMATCH");
  if (reservedAmount > 0) {
    try {
      await releaseValidatedReservation(tx, { workspaceId: quote.workspaceId, jobId: job.id, quoteId: quote.id, amount: reservedAmount });
    } catch (e) {
      if (e instanceof ReservedBalanceGuardError) throw new ManagedRefusal("RESERVED_BALANCE_INSUFFICIENT");
      throw e;
    }
  }

  if (spec.checkpoint === "ABANDON_PENDING") {
    await tx.briefAnalysisResultCheckpoint.update({
      where: { jobId: job.id },
      data: { state: "ABANDONED", abandonedAt: new Date(), nextPublishAt: null, lastErrorCode: spec.errorCode },
    });
  }
  await tx.generationJob.update({
    where: { id: job.id },
    data: {
      status: spec.status,
      errorCode: spec.errorCode,
      errorMessage: spec.errorMessage,
      completedAt: new Date(),
      usageMetadataJson: spec.diagnosticUsage ?? undefined,
    },
  });
}

async function terminalFailureOnce(db: DurableDb, token: BriefAnalysisOwnershipToken, spec: TerminalFailureSpec): Promise<TerminalFailureOutcome> {
  try {
    return await db.$transaction(async (tx): Promise<TerminalFailureOutcome> => {
      const job = await lockJobForUpdate(tx, token.jobId); // (1) job row lock
      const lost = ownershipLostReason(job, token);
      if (lost) return { kind: "OWNERSHIP_LOST", reason: lost };
      await applyTerminalFailureInTx(tx, job!, spec);
      return { kind: "APPLIED" };
    }, CHECKPOINT_TRANSACTION_OPTIONS);
  } catch (e) {
    if (e instanceof ManagedRefusal) return { kind: "REFUSED", reason: e.reason };
    throw e;
  }
}

/**
 * The atomic terminal-failure write with bounded ambiguity resolution. A thrown error is NOT proof of rollback: the same fenced transaction is re-run (up to
 * MAX_RESOLUTION_ATTEMPTS additional times). A re-run that finds the job no longer RUNNING is interpreted by one synchronized read: if the job is already in
 * this call's terminal state with this call's error code, the ORIGINAL write committed (APPLIED, nothing repeated). Otherwise ownership was lost. Still
 * unknown after the budget -> UNRESOLVED (state and reservation untouched, recovery will observe them).
 */
export async function terminalFailManagedJob(db: DurableDb & Pick<PrismaClient, "generationJob">, token: BriefAnalysisOwnershipToken, spec: TerminalFailureSpec): Promise<TerminalFailureOutcome> {
  let lastErrorName = "Error";
  for (let attempt = 0; attempt <= MAX_RESOLUTION_ATTEMPTS; attempt += 1) {
    try {
      const outcome = await terminalFailureOnce(db, token, spec);
      if (outcome.kind === "OWNERSHIP_LOST" && attempt > 0 && outcome.reason === "JOB_NOT_RUNNING") {
        const row = await db.generationJob.findUnique({ where: { id: token.jobId } });
        if (row && row.status === spec.status && row.errorCode === spec.errorCode) return { kind: "APPLIED" };
      }
      return outcome;
    } catch (e) {
      lastErrorName = e instanceof Error ? e.name : "Error";
    }
  }
  return { kind: "UNRESOLVED", lastErrorName };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Shared outcome / dependency types of the managed run (kept here so execution, publication and recovery do not import each other's modules)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type ManagedRunOutcome =
  | { kind: "PUBLISHED" }
  /** A permanent, safely established terminal failure: job FAILED / FAILED_VALIDATION, one RELEASE, checkpoint ABANDONED where one existed. */
  | { kind: "TERMINAL_FAILED"; errorCode: string }
  | { kind: "OWNERSHIP_LOST"; reason: string }
  /** The episode ended without publishing and the job went back to QUEUED for a later, publication-only episode (checkpoint nextPublishAt carries the backoff). */
  | { kind: "REQUEUED" }
  /** A temporary condition: durable state and reservation untouched; the job stays RUNNING and the checkpoint-aware stale recovery decides later. NEVER a failure. */
  | { kind: "DEFERRED"; reason: string }
  /** An ambiguous database outcome that could not be resolved within the bounded budget. Nothing was inferred, written or released. */
  | { kind: "UNRESOLVED"; reason: string }
  /** Corrupt / conflicting / unsupported / provenance-inconsistent durable evidence: no automatic release or abandonment; an operator resolves it. */
  | { kind: "OPERATOR_RESOLUTION"; reason: string }
  | { kind: "DUPLICATE_ENTRY" };

export const MAX_PERSISTENCE_RETRIES = 3;
export const PERSISTENCE_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000];
