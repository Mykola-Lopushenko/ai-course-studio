import type {
  AcquireSendInput,
  AcquireSendResult,
  AttemptSettlementView,
  DenialCode,
  ExpireResult,
  ProviderSendBindings,
  SettleResult,
} from "../providerSpend/providerSpend.service";
import type { FirstSettlementInput, PublicationExecution } from "../providerSpend/providerSpend.evidence";
import type { AuthorizedCallInput, AuthorizedCallResult } from "../claudeTransport/authorizedClaudeTransport";
import { finalizeTentativeCommit, mapOutcomeToSettlement, pendingResponseUsage, resolvePendingResponse, resolvePendingResponseTentatively, supersedeTentativeAfterRollback, type PendingResponseUsage, type SealedTransportOutcome } from "../claudeTransport/claudeTransportOutcome";

/**
 * A4-R3-4C.5. The SEND COORDINATOR: the one place that sequences a single provider send for one claimed job.
 *
 *   acquireSend (durable authorization; fixed lock order; ownership, window and limits verified inside ONE database transaction)
 *     -> transport.execute (the only code that may touch the provider; claim, verification, deadline and clock checks inside)
 *     -> settle the sealed outcome (its own transaction; independent of domain persistence)
 *
 * It owns NO financial arithmetic, NO evidence and NO provider access: it only sequences the existing, validated components, and it
 * imports neither the Anthropic SDK, the planner, Prisma nor the environment (the caller's transaction client is passed through as an opaque value). Both collaborators are injected through narrow ports, so a
 * caller cannot reach the provider except through a genuine ticket from `acquireSend`.
 *
 * GUARANTEES (all in-process; the durable guarantees live in the provider spend service):
 *   - ONE send per coordinator: a second `send` returns ALREADY_USED without touching the service or the transport. There is no retry, no repair
 *     and no automatic second call. Duplicate EXECUTIONS of the same job are refused by the service (a job has at most one authorization).
 *   - Nothing is sent unless `acquireSend` returned ACQUIRED. A denial (limits, ownership, window, duplicate) is returned verbatim and the transport is never called.
 *   - PROVEN_NOT_SENT is never inferred here: it is only the mapping of a transport NOT_SENT outcome (an ABANDONED claim). An HTTP error, timeout,
 *     abort or missing response is mapped by the transport to UNKNOWN_COST (or FAILED_KNOWN_COST with genuine usage), never to PROVEN_NOT_SENT.
 *   - A settlement is attempted once, plus at most ONE re-attempt after a THROWN error (a database fault). The settlement is idempotent in the
 *     service, so a re-attempt cannot double-count. A REJECTED or NOT_APPLIED result is reported, never retried or worked around.
 *   - A TRANSPORT_REJECTED result (a ticket the transport refused) carries no settlement authority: the attempt stays SEND_AUTHORIZED and is
 *     converted to UNKNOWN_COST by the expiry sweep (`expireStaleAuthorizations`). Its exposure is never released.
 *
 * NOT guaranteed (stated, not hidden): exactly-once remote execution, or atomicity between the provider call, the settlement and the domain
 * persistence. A crash after the authorization and before settlement leaves SEND_AUTHORIZED (expired to UNKNOWN_COST, conservatively counted).
 */

/** The narrow view of the provider spend service this module needs. */
export interface SendSpendPort {
  acquireSend(input: AcquireSendInput): Promise<AcquireSendResult>;
  settleAttempt(input: { attemptId: string; settlement: FirstSettlementInput }): Promise<SettleResult>;
  /** R3-4C.5B.3: the SAME first settlement inside the caller's open transaction (no nested transaction, no commit). Genuine sealed evidence only. */
  settleAttemptInTransaction?(tx: unknown, input: { attemptId: string; settlement: FirstSettlementInput }): Promise<SettleResult>;
}
/** R3-4C.5B (C1): READ-ONLY durable confirmation port (persisted, sanitized attempt facts). Never writes. */
export interface SettlementReaderPort {
  readAttemptSettlement(attemptId: string): Promise<AttemptSettlementView | null>;
  /** R3-4C.5B.4: the SAME read inside the caller's open transaction, taking the attempt row lock (`FOR UPDATE`). Used only under the job row lock. */
  readAttemptSettlementLocked?(tx: unknown, attemptId: string): Promise<AttemptSettlementView | null>;
}
export interface MaintenanceSpendPort {
  expireInFlightAuthorizations(opts: { limit: number }): Promise<ExpireResult>;
}
/** The narrow view of the authorized transport. */
export interface SendTransportPort {
  execute(input: AuthorizedCallInput): Promise<AuthorizedCallResult>;
}

/** The claimed job's durable ownership facts, exactly as read from the claimed row. */
export interface ClaimedJobOwnership {
  jobId: string;
  lockedBy: string | null;
  claimedAt: Date | null;
}

export type SettlementReport =
  | { ok: true; status: "APPLIED" | "NOT_APPLIED"; state?: string }
  | { ok: false; reason: "unmappable-outcome" | "settlement-rejected" | "settlement-error"; code?: string };

/** What the durable state must show before a result may be published (C1). Computed by the caller from the frozen pricing and the usage seam. */
export interface SettlementExpectation { usage: PendingResponseUsage; actualCostMicroUsd: string; }
export type ConfirmationFailure =
  | "settlement-rejected" | "settlement-error" | "unmappable-outcome"
  | "state-unreadable" | "attempt-not-found" | "identity-mismatch"
  | "unknown-cost-recorded" | "conflicting-settlement" | "attributes-mismatch" | "reader-missing" | "expectation-invalid";
export type SettlementConfirmation =
  | { confirmed: true; state: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST"; report: SettlementReport }
  | { confirmed: false; reason: ConfirmationFailure; report: SettlementReport | null };

/** Sanitized, fixed-vocabulary failure of an in-transaction settlement (never carries content, costs or database detail). */
export class PublicationSettlementError extends Error {
  constructor(readonly code: "port-missing" | "expectation-invalid" | "verdict-already-fixed" | "unmappable-outcome" | "not-applied" | "rejected" | "unexpected-result" | "supersession-refused") {
    super(`publication settlement failed: ${code}`);
    this.name = "PublicationSettlementError";
  }
}

export type LocalDenialCode = "OWNERSHIP_MISSING" | "INVALID_INPUT";

export type CoordinatedSend =
  /** Nothing was sent and nothing was authorized by this call. */
  | { status: "NOT_AUTHORIZED"; code: DenialCode | LocalDenialCode; retryable: boolean }
  /** A second send on the same coordinator. Nothing was touched. */
  | { status: "ALREADY_USED" }
  /** The transport refused the ticket: no claim, no settlement authority. The attempt stays SEND_AUTHORIZED until the expiry sweep. */
  | { status: "TRANSPORT_REJECTED"; attemptId: string; reason: string }
  /** The legitimate owner failed BEFORE invocation; the PROVEN_NOT_SENT settlement was attempted. */
  | { status: "NOT_SENT"; attemptId: string; reason: string; settlement: SettlementReport }
  /** Invoked without a usable response; the UNKNOWN_COST / FAILED_KNOWN_COST settlement was attempted. */
  | { status: "INVOKED_FAILED"; attemptId: string; terminal: "failure" | "timeout" | "cancelled" | "unusable-response"; settlement: SettlementReport }
  /** A priceable response is pending the PLATFORM's verdict; `resolve` settles it exactly once. */
  | { status: "RESPONSE"; attemptId: string; identity: { readonly attemptId: string; readonly jobId: string; readonly authorizationFingerprint: string }; response: { rawText: string; stopReason: string | null; model: string | null }; resolve(verdict: "ACCEPTED" | "REJECTED"): Promise<SettlementReport>;
      /** Settles (as `resolve`) and then CONFIRMS the durable state. Publication is allowed only for `confirmed: true`. */
      resolveAndConfirm(verdict: "ACCEPTED" | "REJECTED", expectation: SettlementExpectation): Promise<SettlementConfirmation>;
      /** Detached, frozen usage snapshot for response processing ONLY (never settlement evidence). */
      usage(): PendingResponseUsage | null;
      /**
       * R3-4C.5B.3. Mints the genuine ACCEPTED evidence INSIDE the caller's open transaction and applies it through the in-transaction settlement.
       * Resolves only if the result is APPLIED, COMPLETED_KNOWN_COST and the exact expected cost; otherwise it THROWS (the caller's transaction must
       * roll back). The verdict is fixed to ACCEPTED BEFORE the evidence is minted: the evidence is take-once, so even a failure here leaves it consumed
       * and a later REJECTED resolution is refused (an ACCEPTED verdict is never converted).
       */
      settleAcceptedInTransaction(tx: unknown, expectation: SettlementExpectation, publication?: PublicationExecution): Promise<void>;
      /**
       * R3-4C.5B.4. Settles the GENUINE REJECTED evidence (FAILED_KNOWN_COST) inside the caller's open transaction. Only while the pending response is
       * still UNRESOLVED (no ACCEPTED evidence was ever minted). THROWS unless the result is APPLIED, FAILED_KNOWN_COST and the exact expected cost.
       */
      settleRejectedInTransaction(tx: unknown, expectation: SettlementExpectation): Promise<void>;
      /**
       * R3-4C.5B.4. Rollback-bound supersession: ONLY after a TENTATIVE ACCEPTED resolution and ONLY against a genuine unconsumed rollback witness for
       * the same execution, the evidence becomes the genuine REJECTED evidence and settles FAILED_KNOWN_COST inside the caller's open transaction.
       * THROWS (the caller's transaction must roll back) on any refusal or unexpected result. Never converts COMMITTED evidence.
       */
      supersedeAndSettleRejectedInTransaction(tx: unknown, witness: unknown, expectation: SettlementExpectation): Promise<void>;
      /** After a CONFIRMED commit: the tentative ACCEPTED evidence becomes final (never supersedable). */
      finalizeCommitted(): boolean;
      /** Which verdict (if any) was fixed, i.e. whether sealed evidence was already consumed. */
      verdictState(): "NONE" | "ACCEPTED" | "REJECTED" };

export interface SendOnceInput {
  job: ClaimedJobOwnership;
  /** The COMPLETE authorized bindings (the same object is passed to `acquireSend` and to the transport). */
  authorization: ProviderSendBindings;
  /** UNTRUSTED request content; the transport verifies it against the authorization before anything is sent. */
  request: unknown;
  signal?: AbortSignal;
  /**
   * R3-4D.5 (approved G2-C + G2-A, Q9). REQUIRED, with no permissive default: forwarded unchanged to the transport, which awaits it after SDK initialisation
   * and before invocation. A missing or non-function value is refused BEFORE any authorization is acquired.
   */
  verifyOwnership: () => Promise<boolean>;
}

/**
 * PURE check of a persisted attempt view against what a settlement with `verdict` must have produced. Shared by the post-settlement confirmation and by the
 * commit-witness classification (R3-4C.5B.3). Returns null only when identity, state, exact cost, the four token counts, the error category and the absence of
 * a late-reconciliation source ALL match.
 */
export function checkDurableView(
  v: AttemptSettlementView | null,
  identity: { attemptId: string; jobId: string; authorizationFingerprint: string },
  verdict: "ACCEPTED" | "REJECTED",
  exp: SettlementExpectation,
): ConfirmationFailure | null {
  const u = exp?.usage;
  if (!u || typeof exp.actualCostMicroUsd !== "string" || !/^[0-9]+$/.test(exp.actualCostMicroUsd)) return "expectation-invalid";
  if (!v) return "attempt-not-found";
  if (v.attemptId !== identity.attemptId || v.jobId !== identity.jobId || v.authorizationFingerprint !== identity.authorizationFingerprint) return "identity-mismatch";
  if (v.state === "UNKNOWN_COST") return "unknown-cost-recorded"; // e.g. the expiry sweep got there first: exposure stays reserved, nothing is published
  const expectedState = verdict === "ACCEPTED" ? "COMPLETED_KNOWN_COST" : "FAILED_KNOWN_COST";
  if (v.state !== expectedState) return "conflicting-settlement";
  const attributesMatch =
    v.actualCostMicroUsd === exp.actualCostMicroUsd &&
    v.inputTokens === u.inputTokens && v.outputTokens === u.outputTokens &&
    v.cacheCreationInputTokens === u.cacheCreationInputTokens && v.cacheReadInputTokens === u.cacheReadInputTokens &&
    v.reconciliationSource === null &&
    (verdict === "ACCEPTED" ? v.errorCategory === null : v.errorCategory === "response-rejected");
  return attributesMatch ? null : "attributes-mismatch";
}

function validateExpectation(expectation: SettlementExpectation): void {
  if (!expectation?.usage || typeof expectation.actualCostMicroUsd !== "string" || !/^[0-9]+$/.test(expectation.actualCostMicroUsd)) throw new PublicationSettlementError("expectation-invalid");
}

export function createSlidePlanSendCoordinator(deps: { spend: SendSpendPort; transport: SendTransportPort; reader?: SettlementReaderPort }) {
  let used = false;
  let currentAttemptId = ""; // set once per coordinator, right after the durable acquisition

  async function settleOnce(attemptId: string, outcome: SealedTransportOutcome | null): Promise<SettlementReport> {
    const mapped = mapOutcomeToSettlement(outcome);
    if (!mapped.ok) return { ok: false, reason: "unmappable-outcome" };
    for (let attempt = 0; attempt < 2; attempt++) {
      let r: SettleResult;
      try {
        r = await deps.spend.settleAttempt({ attemptId, settlement: mapped.command as FirstSettlementInput });
      } catch {
        continue; // a thrown (database) error: the service settlement is idempotent, so ONE re-attempt cannot double-count
      }
      if (r.status === "APPLIED") return { ok: true, status: "APPLIED", state: r.state };
      if (r.status === "NOT_APPLIED") return { ok: true, status: "NOT_APPLIED", state: r.currentState };
      return { ok: false, reason: "settlement-rejected", code: r.code }; // never retried or worked around
    }
    return { ok: false, reason: "settlement-error" };
  }


  /**
   * C1. NOT_APPLIED is never success by itself. The persisted attempt must show the EXPECTED terminal state AND the immutable
   * attributes of THIS settlement (identity, tokens, exact cost, error category, no late-reconciliation source). Any mismatch, an
   * unreadable state or a missing reader denies publication. Read-only: nothing is written, retried or reclassified here.
   */
  async function confirmDurable(
    identity: { attemptId: string; jobId: string; authorizationFingerprint: string },
    verdict: "ACCEPTED" | "REJECTED",
    exp: SettlementExpectation,
    report: SettlementReport,
  ): Promise<SettlementConfirmation> {
    const fail = (reason: ConfirmationFailure): SettlementConfirmation => ({ confirmed: false, reason, report });
    if (!deps.reader) return fail("reader-missing");
    const u = exp?.usage;
    if (!u || typeof exp.actualCostMicroUsd !== "string" || !/^[0-9]+$/.test(exp.actualCostMicroUsd)) return fail("expectation-invalid");
    let v: AttemptSettlementView | null;
    try { v = await deps.reader.readAttemptSettlement(identity.attemptId); } catch { return fail("state-unreadable"); }
    const mismatch = checkDurableView(v, identity, verdict, exp);
    if (mismatch) return fail(mismatch);
    const expectedState = verdict === "ACCEPTED" ? "COMPLETED_KNOWN_COST" : "FAILED_KNOWN_COST";
    return { confirmed: true, state: expectedState, report };
  }

  /** Maps a genuine sealed outcome and applies it through the in-transaction port; throws unless APPLIED + the expected state + the exact expected cost. */
  async function applyInTransaction(tx: unknown, outcome: SealedTransportOutcome | null, state: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST", expectation: SettlementExpectation, attemptIdOverride?: string): Promise<void> {
    const mapped = mapOutcomeToSettlement(outcome);
    if (!mapped.ok) throw new PublicationSettlementError("unmappable-outcome");
    const r = await deps.spend.settleAttemptInTransaction!(tx, { attemptId: attemptIdOverride ?? currentAttemptId, settlement: mapped.command as FirstSettlementInput });
    if (r.status === "NOT_APPLIED") throw new PublicationSettlementError("not-applied"); // never success by itself, even if the state looks right
    if (r.status !== "APPLIED") throw new PublicationSettlementError("rejected");
    if (r.state !== state || r.actualCostMicroUsd !== expectation.actualCostMicroUsd) throw new PublicationSettlementError("unexpected-result");
  }

  async function send(input: SendOnceInput): Promise<CoordinatedSend> {
    if (used) return { status: "ALREADY_USED" };
    used = true; // set BEFORE any await: concurrent callers on this coordinator cannot both pass
    const job = input?.job;
    if (!job || typeof job.jobId !== "string" || !input.authorization || input.request === undefined || typeof input.verifyOwnership !== "function")
      return { status: "NOT_AUTHORIZED", code: "INVALID_INPUT", retryable: false };
    if (typeof job.lockedBy !== "string" || job.lockedBy.length === 0 || !(job.claimedAt instanceof Date) || Number.isNaN(job.claimedAt.getTime()))
      return { status: "NOT_AUTHORIZED", code: "OWNERSHIP_MISSING", retryable: false };

    const acquired = await deps.spend.acquireSend({ jobId: job.jobId, ownership: { workerId: job.lockedBy, claimedAt: job.claimedAt }, authorization: input.authorization });
    if (acquired.status !== "ACQUIRED") return { status: "NOT_AUTHORIZED", code: acquired.code, retryable: acquired.retryable };
    const attemptId = acquired.attempt.attemptId;
    currentAttemptId = attemptId;
    const identity = { attemptId, jobId: job.jobId, authorizationFingerprint: acquired.attempt.authorizationFingerprint };

    const result = await deps.transport.execute({ ticket: acquired.ticket, authorization: input.authorization, request: input.request, verifyOwnership: input.verifyOwnership, ...(input.signal ? { signal: input.signal } : {}) });
    switch (result.status) {
      case "REJECTED":
        return { status: "TRANSPORT_REJECTED", attemptId, reason: result.reason };
      case "NOT_SENT":
        return { status: "NOT_SENT", attemptId, reason: result.reason, settlement: await settleOnce(attemptId, result.outcome) };
      case "INVOKED_FAILED":
        return { status: "INVOKED_FAILED", attemptId, terminal: result.terminal, settlement: await settleOnce(attemptId, result.outcome) };
      case "RESPONSE_PENDING_VERDICT": {
        const pending = result.pending;
        let verdictSeen: "ACCEPTED" | "REJECTED" | null = null;
        let settled: Promise<SettlementReport> | null = null;
        const memo = (verdict: "ACCEPTED" | "REJECTED"): Promise<SettlementReport> => {
          if (verdict !== "ACCEPTED" && verdict !== "REJECTED") return Promise.resolve<SettlementReport>({ ok: false, reason: "unmappable-outcome" });
          if (verdictSeen !== null) {
            // the first verdict fixes the outcome; a conflicting later verdict is refused and never changes the settlement
            return verdictSeen === verdict && settled ? settled : Promise.resolve<SettlementReport>({ ok: false, reason: "unmappable-outcome" });
          }
          verdictSeen = verdict;
          settled = settleOnce(attemptId, resolvePendingResponse(pending, verdict));
          return settled;
        };
        return {
          status: "RESPONSE",
          attemptId,
          identity: Object.freeze({ ...identity }),
          response: { rawText: pending.rawText, stopReason: pending.stopReason, model: pending.model },
          resolve: memo,
          usage: () => pendingResponseUsage(pending),
          verdictState: () => verdictSeen ?? "NONE",
          async settleAcceptedInTransaction(tx, expectation, publication) {
            if (typeof deps.spend.settleAttemptInTransaction !== "function") throw new PublicationSettlementError("port-missing");
            validateExpectation(expectation);
            if (verdictSeen !== null) throw new PublicationSettlementError("verdict-already-fixed");
            verdictSeen = "ACCEPTED"; // BEFORE minting: take-once evidence is consumed even if the settlement below fails
            const outcome = publication ? resolvePendingResponseTentatively(pending, publication) : resolvePendingResponse(pending, "ACCEPTED");
            await applyInTransaction(tx, outcome, "COMPLETED_KNOWN_COST", expectation);
          },
          async settleRejectedInTransaction(tx, expectation) {
            if (typeof deps.spend.settleAttemptInTransaction !== "function") throw new PublicationSettlementError("port-missing");
            validateExpectation(expectation);
            if (verdictSeen !== null) throw new PublicationSettlementError("verdict-already-fixed");
            verdictSeen = "REJECTED";
            await applyInTransaction(tx, resolvePendingResponse(pending, "REJECTED"), "FAILED_KNOWN_COST", expectation);
          },
          async supersedeAndSettleRejectedInTransaction(tx, witness, expectation) {
            if (typeof deps.spend.settleAttemptInTransaction !== "function") throw new PublicationSettlementError("port-missing");
            validateExpectation(expectation);
            if (verdictSeen !== "ACCEPTED") throw new PublicationSettlementError("verdict-already-fixed");
            const outcome = supersedeTentativeAfterRollback(pending, witness);
            if (!outcome) throw new PublicationSettlementError("supersession-refused"); // forged, copied, mismatched, consumed or already-final: nothing changed
            verdictSeen = "REJECTED";
            await applyInTransaction(tx, outcome, "FAILED_KNOWN_COST", expectation);
          },
          finalizeCommitted: () => verdictSeen === "ACCEPTED" && finalizeTentativeCommit(pending),
          async resolveAndConfirm(verdict, expectation) {
            const report = await memo(verdict);
            if (!report.ok) return { confirmed: false, reason: report.reason, report };
            return confirmDurable(identity, verdict, expectation, report);
          },
        };
      }
    }
  }

  return Object.freeze({ send });
}

/**
 * Converts every expired SEND_AUTHORIZED attempt to UNKNOWN_COST (database time; exposure stays reserved; never zero cost, never a release).
 * Database-wide and bounded. Failures are contained: a maintenance fault must never break job claiming.
 */
export async function expireStaleAuthorizations(spend: MaintenanceSpendPort, limit = 100, onFailure?: () => void): Promise<number> {
  try {
    return (await spend.expireInFlightAuthorizations({ limit })).expiredAttemptIds.length;
  } catch {
    try { onFailure?.(); } catch { /* sanitized and contained */ }
    return 0;
  }
}
