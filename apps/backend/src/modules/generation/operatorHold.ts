import { Prisma, type PrismaClient } from "@prisma/client";
import { StageExecutionError } from "../../providers/ai/types";
import { CodedHttpError } from "../../middleware/errorHandler";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.5.4-Fix2B / D30 / D38. THE PROTECTIVE HOLD of a dependent-stage job (script, slides, voice, video).
 *
 * WHAT A HOLD IS. The job's ORIGINAL accepted evidence is corrupt or cannot be confirmed (completionClassification.ts: CORRUPT / UNCONFIRMED). The job is moved to OPERATOR_HOLD:
 *   - no result version, Artifact or pointer is written (the stage handler is never called);
 *   - the RESERVE ledger entry, the workspace balance, the quote and the idempotency key are untouched (no CHARGE, no RELEASE);
 *   - the original claim identity (lockedBy, claimedAt, startedAt) is retained, `heldAt` is stamped, `completedAt` stays NULL (the job did not complete);
 *   - the fixed machine-readable hold reason goes to `errorCode` (the established "why this job did not succeed" field) with a fixed, safe `errorMessage`;
 *   - any provider usage metadata that is in hand is preserved in `usageMetadataJson` (the established usage / diagnostic column).
 * A held job is neither QUEUED nor RUNNING: it cannot be claimed, recovered, cancelled or resumed. It leaves the hold only through the operator resolution service.
 */

export const HOLD_REASON_CODES = {
  /** Original evidence contradicts itself or the persisted rows (CORRUPT). */
  EVIDENCE_CORRUPT: "COMPLETION_SNAPSHOT_INVALID",
  /** Original acceptance evidence could not be confirmed (quote / snapshot copy / reservation disagree). */
  EVIDENCE_UNCONFIRMED: "COMPLETION_EVIDENCE_UNCONFIRMED",
} as const;
export type HoldReasonCode = (typeof HOLD_REASON_CODES)[keyof typeof HOLD_REASON_CODES];

export const HOLD_ERROR_MESSAGE =
  "This generation was held for review: the accepted request could not be safely verified, so no result was applied. The reserved credits remain reserved and nothing has been charged.";

/** Thrown inside the Course-locked completion (or recovery) transaction by the classification step when the job must be protected, never failed. Caught by its caller; never escapes. */
export class OperatorHoldRequired extends Error {
  constructor(
    readonly holdCode: HoldReasonCode,
    readonly detail: string,
  ) {
    super(`OPERATOR_HOLD_REQUIRED:${holdCode}`);
    this.name = "OperatorHoldRequired";
  }
}

export interface HoldWrite {
  code: HoldReasonCode;
  /** Provider usage that is already in memory (completion path). Undefined on the recovery path (no result exists). */
  usage?: Prisma.InputJsonValue;
}

/** The ONE field set that defines a held row. completedAt is explicitly NULL; no financial column exists here by construction. */
export function holdData(hold: HoldWrite, now: Date = new Date()): Prisma.GenerationJobUpdateManyMutationInput {
  return {
    status: "OPERATOR_HOLD",
    heldAt: now,
    completedAt: null,
    errorCode: hold.code,
    errorMessage: HOLD_ERROR_MESSAGE,
    ...(hold.usage !== undefined ? { usageMetadataJson: hold.usage } : {}),
  };
}

export type HoldPersistOutcome = "HELD" | "OWNERSHIP_LOST" | "UNPERSISTED";

export interface HoldPersistDeps {
  sleep: (ms: number) => Promise<void>;
  /** Delay before attempt 2, 3, ...; the number of attempts is delays.length + 1. A fixed, small, bounded budget (never reset). */
  delaysMs: readonly number[];
}
export const defaultHoldPersistDeps = (): HoldPersistDeps => ({ sleep: (ms) => new Promise((r) => setTimeout(r, ms)), delaysMs: [250, 1_000, 3_000] });

/**
 * AMBIGUOUS-OUTCOME PROTOCOL (D38 / section 6). Used when the Course-locked completion transaction THREW after the hold had been decided: the hold write may have committed (lost
 * acknowledgement), may have rolled back, or may never have run. The ordinary failure path must NOT run (it would release a reservation the evidence says is not safe to touch).
 * Each attempt is ONE small ownership-fenced transaction (job row only; no Course lock, no ledger, no balance):
 *   - the fenced UPDATE (`ownedRunning`: the job is still RUNNING and still this execution's claim) -> count 1: the hold is now durable -> HELD;
 *   - count 0: read the row: already OPERATOR_HOLD (this execution's earlier commit, or recovery's) -> HELD; anything else (recovery failed it, cancelled it, another claim) -> OWNERSHIP_LOST,
 *     no mutation;
 *   - an error: the attempt's outcome is unknown, so the NEXT attempt re-reads state through the same fenced statement (it is idempotent: a second UPDATE after a commit matches nothing and
 *     the read then reports HELD). Nothing is ever blindly re-run as "the same write".
 * After the bounded attempts: UNPERSISTED. The job is then still RUNNING with its claim; it is protected only by protective stale recovery (D40), which re-classifies the same evidence under
 * the Course lock before it may release anything. The caller leaves staged files in place.
 */
export async function persistHoldFenced(
  db: Pick<PrismaClient, "$transaction">,
  jobId: string,
  ownedRunning: Prisma.GenerationJobWhereInput,
  hold: HoldWrite,
  deps: HoldPersistDeps = defaultHoldPersistDeps(),
): Promise<HoldPersistOutcome> {
  for (let attempt = 0; attempt <= deps.delaysMs.length; attempt += 1) {
    if (attempt > 0) await deps.sleep(deps.delaysMs[attempt - 1]!);
    try {
      return await db.$transaction(async (tx: Tx): Promise<HoldPersistOutcome> => {
        const r = await tx.generationJob.updateMany({ where: ownedRunning, data: holdData(hold) });
        if (r.count === 1) return "HELD";
        const current = await tx.generationJob.findUnique({ where: { id: jobId } });
        return current?.status === "OPERATOR_HOLD" ? "HELD" : "OWNERSHIP_LOST";
      });
    } catch {
      // Unknown outcome of this attempt (rollback or lost acknowledgement): the next attempt re-reads through the fenced statement. Error text is never logged (it may carry connection details).
    }
  }
  return "UNPERSISTED";
}

/**
 * UX-3C.5A.4B.5.4-Fix2C (F57). Is this error from the Course-first completion transaction of a dependent stage an OPERATIONAL database / lock failure (connection, pool, serialization,
 * statement or lock timeout, retry-exhausted INTAKE_BUSY)? Such a failure says NOTHING about the original evidence - the classification may not even have run - so it must never be turned into
 * an ordinary FAILED settlement that releases the reservation: the job stays RUNNING and the protective stale recovery (which re-classifies under the Course lock) decides later.
 * Typed domain refusals (StageExecutionError), hold requests and deterministic data errors (e.g. P2002) are NOT operational and keep the established ordinary settlement.
 */
const OPERATIONAL_PRISMA_CODES: ReadonlySet<string> = new Set(["P2010", "P2024", "P2028", "P2034"]);
export function isOperationalCompletionFailure(e: unknown): boolean {
  if (e instanceof StageExecutionError || e instanceof OperatorHoldRequired) return false;
  if (e instanceof CodedHttpError) return e.errorCode === "INTAKE_BUSY";
  if (e instanceof Prisma.PrismaClientInitializationError || e instanceof Prisma.PrismaClientRustPanicError || e instanceof Prisma.PrismaClientUnknownRequestError) return true;
  if (e instanceof Prisma.PrismaClientKnownRequestError) return e.code.startsWith("P1") || OPERATIONAL_PRISMA_CODES.has(e.code);
  return false;
}
