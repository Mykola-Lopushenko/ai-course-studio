import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { takeRollbackWitnessMinter } from "../providerSpend/providerSpend.evidence";
import type { PublicationFinalizer } from "../../providers/ai/types";
/** Held privately (granted by caller identity: this file). Only this module can mint a rollback witness, and only after the durable verification below. */
const mintRollbackWitness = takeRollbackWitnessMinter();
import { checkDurableView, type CoordinatedSend, type SettlementExpectation, type SettlementReaderPort } from "./slidePlanSendCoordinator";

/**
 * A4-R3-4C.5B.3. ATOMIC FINANCIAL PUBLICATION for a validated provider response (approved Option A, D-C4.46).
 *
 * The provider call is already over and holds no database lock. The worker's success transaction runs, in this order:
 *   fenced job update -> R3-3 slide-plan persistence (job, script, lesson locks) -> customer-credit reconciliation -> terminal job fields
 *   -> `inTransaction` (THIS module): mint the genuine ACCEPTED evidence and apply the in-transaction provider settlement (attempt row, then counters).
 * The settlement is the LAST statement, so the financial counter locks are held for the shortest practical time, and a failure of ANY earlier step (persistence,
 * credit, terminal update) happens BEFORE any evidence exists. Everything commits or rolls back together; nothing is visible before the commit.
 *
 * EVIDENCE LIFECYCLE (sealed evidence is take-once; nothing is fabricated, converted or reconstructed from raw usage):
 *   The ACCEPTED evidence is minted TENTATIVELY for THIS publication execution (random execution id + ownership epoch).
 *   A. persistence/credit/terminal failure BEFORE any evidence exists: the pending response is still unresolved; after a VERIFIED rollback the genuine
 *      REJECTED evidence settles FAILED_KNOWN_COST.
 *   B. failure AFTER the tentative ACCEPTED settlement ran (or any rollback of the transaction that minted it): after a VERIFIED rollback a ROLLBACK WITNESS is
 *      minted (take-once capability held only here, bound to attempt, job, fingerprint, execution id and ownership epoch, consumed at most once) and the
 *      tentative evidence is superseded ONCE by the genuine REJECTED evidence (same sealed usage), which settles FAILED_KNOWN_COST.
 *   After a CONFIRMED commit the evidence is finalized and can never be superseded. An unresolved or conflicting outcome supersedes NOTHING.
 *
 * VERIFICATION AND SETTLEMENT IN ONE LOCKED TRANSACTION. A thrown error is not proof of rollback. `afterTransactionError` opens ONE transaction that
 *   1. takes the job row lock (`FOR UPDATE`, bounded by the financial lock timeout): the success transaction took that lock as its FIRST write, so once it is
 *      granted the original transaction has ENDED (committed or rolled back) and no straggler can commit afterwards;
 *   2. counts the plan and takes the attempt row lock (`FOR UPDATE`, approved order job -> attempt) reading the attempt (sweeper and settlers are excluded);
 *   3. classifies from that ONE coherent picture:
 *        committed   = job SUCCEEDED with the same claim AND exactly one plan AND attempt COMPLETED_KNOWN_COST with every attribute of THIS settlement;
 *        rolled back = no plan AND job not SUCCEEDED AND attempt still SEND_AUTHORIZED with the right identity;
 *        anything else (conflict, UNKNOWN_COST, unreadable, lock timeout, exhausted budget) = UNRESOLVED: nothing is settled, exposure retained;
 *   4. only for "rolled back", in the SAME transaction (still holding both locks), mints the witness and settles FAILED_KNOWN_COST through the in-transaction
 *      settlement (attempt row already locked, then counters). If anything fails the whole verification transaction rolls back: nothing is settled, the
 *      evidence stays consumed (no retry, no second witness) and the sweeper later makes the attempt UNKNOWN_COST. The settlement is a conditional UPDATE
 *      (`state = SEND_AUTHORIZED`), so it can never overwrite a COMPLETED or UNKNOWN_COST row.
 *
 * TIME. ONE shared persistence budget (approved 10,000 ms) starts at `begin()`, BEFORE the publication transaction is acquired, and covers acquisition, the
 * publication transaction, the verification transaction and the failure settlement. The publication transaction is capped at half of it (maxWait = budget/10,
 * timeout = budget/2 - maxWait) so a timeout leaves time to establish the outcome. Prisma's `maxWait` (acquiring the transaction) and `timeout` (running it)
 * are SEPARATE, consecutive intervals, so bounding each one by the remainder does NOT bound their sum. The verification transaction therefore splits the
 * remaining whole milliseconds W into maxWait + timeout <= W (both positive integers; lock timeout >= 1 and <= timeout), and it is not started when W < 2
 * (see `splitRemainingBudget`). Global Prisma defaults are untouched. An application deadline cannot guarantee that the
 * database stops work already issued; exposure is therefore retained whenever the outcome is unestablished.
 */

export interface CommitWitness {
  job: { status: string; lockedBy: string | null; claimedAt: Date | null } | null;
  planCount: number;
}
/** Runs INSIDE the verification transaction: takes the job row lock, then reads the job and the plan count. TEST seam: replaceable to inject read failures. */
export type ReadWitness = (tx: Prisma.TransactionClient, jobId: string, b: { lockTimeoutMs: number }) => Promise<CommitWitness>;

export const readCommitWitness: ReadWitness = async (tx, jobId, b) => {
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${b.lockTimeoutMs}ms`}, true)`;
  const rows = await tx.$queryRaw<{ status: string; lockedBy: string | null; claimedAt: Date | null }[]>`
    SELECT "status"::text AS "status", "lockedBy", "claimedAt" FROM "GenerationJob" WHERE "id" = ${jobId} FOR UPDATE`;
  const plans = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" FROM "SlidePlanVersion" WHERE "generationJobId" = ${jobId}`;
  return { job: rows[0] ?? null, planCount: plans[0]?.n ?? -1 };
};

export type FinalizerResponse = Extract<CoordinatedSend, { status: "RESPONSE" }>;
export type PublicationDiagnostic =
  | "budget-exhausted" | "witness-unreadable" | "outcome-conflict" | "evidence-consumed" | "failure-settlement-unconfirmed" | "ownership-lost-settlement-unconfirmed" | "committed-confirmed" | "rollback-confirmed";

export interface PublicationFinalizerDeps {
  db: PrismaClient | Prisma.TransactionClient;
  job: { id: string; lockedBy: string; claimedAt: Date };
  response: Pick<FinalizerResponse, "settleAcceptedInTransaction" | "settleRejectedInTransaction" | "supersedeAndSettleRejectedInTransaction" | "finalizeCommitted" | "resolveAndConfirm" | "verdictState">;
  expectation: SettlementExpectation;
  identity: { attemptId: string; jobId: string; authorizationFingerprint: string };
  reader: SettlementReaderPort;
  timings: { persistenceBudgetMs: number; lockTimeoutMs: number };
  monotonicNowMs: () => number;
  readWitness?: ReadWitness;
  /** Fixed-vocabulary diagnostics only (no content, no identifiers, no amounts). */
  onDiagnostic?: (code: PublicationDiagnostic) => void;
}

export function derivePublicationBounds(persistenceBudgetMs: number): { maxWaitMs: number; timeoutMs: number } {
  const maxWaitMs = Math.floor(persistenceBudgetMs / 10);
  return { maxWaitMs, timeoutMs: Math.floor(persistenceBudgetMs / 2) - maxWaitMs };
}

/**
 * Splits the REMAINING shared persistence budget into the bounds of ONE interactive transaction. Prisma's `maxWait` (waiting for a connection/transaction to
 * start) and `timeout` (running it) are separate, consecutive intervals, so the guarantee is on their SUM: `maxWaitMs + timeoutMs <= floor(remaining)`.
 * maxWait gets a tenth of the remainder (at least 1 ms, at most the standard publication maxWait); the rest is the execution timeout. The PostgreSQL lock
 * timeout is clamped to [1, timeoutMs] (0 would DISABLE the lock timeout). Returns null (the caller must not start a transaction) when fewer than 2 whole
 * milliseconds remain, or the remainder is not a finite number. An application deadline cannot stop work the database already accepted.
 */
export function splitRemainingBudget(remainingMs: number, persistenceBudgetMs: number, configuredLockTimeoutMs: number): { timeoutMs: number; maxWaitMs: number; lockTimeoutMs: number } | null {
  if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs)) return null;
  const whole = Math.floor(remainingMs);
  if (whole < 2) return null;
  const maxWaitMs = Math.max(1, Math.min(derivePublicationBounds(persistenceBudgetMs).maxWaitMs, Math.floor(whole / 10)));
  const timeoutMs = whole - maxWaitMs;
  if (!Number.isSafeInteger(maxWaitMs) || !Number.isSafeInteger(timeoutMs) || maxWaitMs < 1 || timeoutMs < 1) return null;
  const lock = Number.isFinite(configuredLockTimeoutMs) ? Math.floor(configuredLockTimeoutMs) : 1;
  return { timeoutMs, maxWaitMs, lockTimeoutMs: Math.max(1, Math.min(lock, timeoutMs)) };
}

export function createSlidePlanPublicationFinalizer(deps: PublicationFinalizerDeps): PublicationFinalizer {
  const readWitness = deps.readWitness ?? readCommitWitness;
  const budget = deps.timings.persistenceBudgetMs;
  let startMono = Number.NaN;
  const diag = (c: PublicationDiagnostic): void => {
    try { deps.onDiagnostic?.(c); } catch { /* contained */ }
  };
  /** Remaining shared budget; 0 for anything that is not a plain forward reading (fail closed). */
  const remaining = (): number => {
    const now = deps.monotonicNowMs();
    if (!Number.isFinite(startMono) || !Number.isFinite(now) || now < startMono) return 0;
    return Math.max(0, budget - (now - startMono));
  };
  const sameClaim = (j: NonNullable<CommitWitness["job"]>): boolean => j.lockedBy === deps.job.lockedBy && j.claimedAt instanceof Date && j.claimedAt.getTime() === deps.job.claimedAt.getTime();

  /** Bounds for one transaction from the remaining shared budget; null = it must NOT start. See `splitRemainingBudget`. */
  const deriveBounds = (rem: number) => splitRemainingBudget(rem, budget, deps.timings.lockTimeoutMs);

  /** The genuine REJECTED evidence, only while the pending response is still unresolved. Never throws. true = FAILED_KNOWN_COST durably confirmed. */
  async function settleFailure(): Promise<boolean> {
    if (deps.response.verdictState() !== "NONE") { diag("evidence-consumed"); return false; }
    if (remaining() <= 0) { diag("budget-exhausted"); return false; }
    try {
      const c = await deps.response.resolveAndConfirm("REJECTED", deps.expectation);
      return c.confirmed;
    } catch {
      return false;
    }
  }

  const executionId = randomUUID();
  const publication = () => ({ executionId, workerId: deps.job.lockedBy, claimedAtMs: deps.job.claimedAt.getTime() });

  type Verified = "COMMITTED" | "SETTLED" | "UNRESOLVED";
  /** ONE locked transaction: verify (job lock, attempt lock, coherent reads) and, only for a verified rollback, settle FAILED_KNOWN_COST. Never throws. */
  async function verifyAndSettle(): Promise<Verified> {
    const bounds = deriveBounds(remaining()); // checked immediately before the transaction is acquired
    if (!bounds) { diag("budget-exhausted"); return "UNRESOLVED"; }
    const client = deps.db as PrismaClient;
    if (typeof client.$transaction !== "function" || typeof deps.reader.readAttemptSettlementLocked !== "function") { diag("witness-unreadable"); return "UNRESOLVED"; }
    let verdict: Verified = "UNRESOLVED";
    try {
      await client.$transaction(
        async (tx) => {
          verdict = "UNRESOLVED";
          const w = await readWitness(tx, deps.job.id, { lockTimeoutMs: bounds.lockTimeoutMs });
          const view = await deps.reader.readAttemptSettlementLocked!(tx, deps.identity.attemptId);
          if (remaining() <= 0) { diag("budget-exhausted"); return; } // fail closed: nothing is written
          if (!w.job || !Number.isSafeInteger(w.planCount) || w.planCount < 0 || !view) { diag("outcome-conflict"); return; }
          if (w.job.status === "SUCCEEDED" && sameClaim(w.job) && w.planCount === 1 && checkDurableView(view, deps.identity, "ACCEPTED", deps.expectation) === null) { verdict = "COMMITTED"; return; }
          const identityOk = view.attemptId === deps.identity.attemptId && view.jobId === deps.identity.jobId && view.authorizationFingerprint === deps.identity.authorizationFingerprint;
          if (!(identityOk && w.planCount === 0 && w.job.status !== "SUCCEEDED" && view.state === "SEND_AUTHORIZED")) { diag("outcome-conflict"); return; }
          // VERIFIED ROLLBACK (both locks held, original transaction ended): settle in THIS transaction, but only while budget remains.
          if (Math.floor(remaining()) < 1) { diag("budget-exhausted"); return; } // immediately before the evidence is superseded: nothing is minted or settled
          const state = deps.response.verdictState();
          if (state === "NONE") await deps.response.settleRejectedInTransaction(tx, deps.expectation);
          else if (state === "ACCEPTED") {
            const witness = mintRollbackWitness({ ...deps.identity, ...publication() });
            if (!witness) throw new Error("witness-refused");
            await deps.response.supersedeAndSettleRejectedInTransaction(tx, witness, deps.expectation);
          } else { diag("evidence-consumed"); return; }
          verdict = "SETTLED";
          diag("rollback-confirmed");
        },
        { timeout: bounds.timeoutMs, maxWait: bounds.maxWaitMs },
      );
    } catch {
      diag("failure-settlement-unconfirmed"); // the verification transaction rolled back (or its commit is unknown): nothing is claimed, exposure is retained
      return "UNRESOLVED";
    }
    return verdict;
  }

  return {
    lockTimeoutMs: deps.timings.lockTimeoutMs,
    monotonicNowMs: deps.monotonicNowMs,
    begin() {
      startMono = deps.monotonicNowMs();
      return derivePublicationBounds(budget);
    },
    async inTransaction(tx) {
      await deps.response.settleAcceptedInTransaction(tx, deps.expectation, publication());
    },
    async afterOwnershipLost() {
      if (!(await settleFailure())) diag("ownership-lost-settlement-unconfirmed");
    },
    async afterTransactionError() {
      try {
        const r = await verifyAndSettle();
        if (r === "COMMITTED") { deps.response.finalizeCommitted(); diag("committed-confirmed"); return "COMMITTED"; }
        return "NOT_PUBLISHED"; // SETTLED (FAILED_KNOWN_COST applied) or UNRESOLVED (nothing settled, exposure retained)
      } catch {
        return "NOT_PUBLISHED";
      }
    },
    afterCommit() {
      try { deps.response.finalizeCommitted(); } catch { /* contained */ }
    },
  };
}
