import type { CreditLedgerEntry as PrismaLedgerEntry, WorkspaceCreditBalance as PrismaBalance } from "@prisma/client";
import { Prisma } from "@prisma/client";
import type {
  CreditLedgerEntry,
  CreditTransactionType,
  ListLedgerQuery,
  WorkspaceCreditBalance,
} from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";

/**
 * A subset of PrismaClient sufficient for these functions to also run
 * inside a `prisma.$transaction(async (tx) => ...)` callback - every
 * function here takes its client explicitly rather than importing the
 * singleton directly, so a caller can pass either `prisma` itself or a `tx`
 * and get the same atomicity guarantees the caller's own transaction
 * provides. See generation.service.ts / generation.worker.ts for callers
 * that always pass `tx`.
 */
type Db = Pick<typeof prisma, "workspaceCreditBalance" | "creditLedgerEntry">;
// TASK 13B. Separate alias (rather than widening Db above) so every
// pre-existing function's signature is untouched - only the two new
// Purchase-aware functions below need the `purchase` client.
type PurchaseDb = Db & Pick<typeof prisma, "purchase">;

const LEDGER_TYPE_TO_WIRE: Record<string, CreditTransactionType> = {
  GRANT: "grant",
  RESERVE: "reserve",
  CHARGE: "charge",
  RELEASE: "release",
  REFUND: "refund",
  ADJUSTMENT: "adjustment",
  EXPIRATION: "expiration",
};

export function toWireBalance(balance: PrismaBalance | null): WorkspaceCreditBalance {
  if (!balance) {
    return { availableCredits: 0, reservedCredits: 0, updatedAt: new Date(0).toISOString() };
  }
  return {
    availableCredits: balance.availableCredits,
    reservedCredits: balance.reservedCredits,
    updatedAt: balance.updatedAt.toISOString(),
  };
}

// TASK 13A: `entry.job` is an OPTIONAL include (see listLedger below) - a
// plain `creditLedgerEntry.findUnique`/`.create` result (no `include`) has
// no `job` property at all, so this accepts it as optional and treats
// "not included" the same as "no job" (stage: null), rather than requiring
// every call site to remember to include it.
export function toWireLedgerEntry(entry: PrismaLedgerEntry & { job?: { stage: string } | null }): CreditLedgerEntry {
  return {
    id: entry.id,
    type: LEDGER_TYPE_TO_WIRE[entry.type],
    amount: entry.amount,
    jobId: entry.jobId,
    quoteId: entry.quoteId,
    createdAt: entry.createdAt.toISOString(),
    stage: entry.job?.stage ?? null,
  };
}

export class InsufficientCreditsError extends Error {
  constructor(public available: number, public requested: number) {
    super(`Insufficient credits: requested ${requested}, ${available} available`);
    this.name = "InsufficientCreditsError";
  }
}

/**
 * Dev/seed/admin credit grant. Not exposed over HTTP in Task 3A (no admin
 * dashboard, no Stripe) - called directly by a seed script or by tests. A
 * grant both writes an immutable ledger entry and upserts the cached
 * balance in one transaction, since the cache must never observably lag
 * the ledger even by one request.
 */
/**
 * Shared GRANT primitive: writes the immutable ledger entry and upserts the
 * cached balance, using whichever `db`/`tx` the caller passes. Extracted
 * (TASK 13B) out of grantCredits below so a Stripe-purchase completion can
 * run the exact same grant logic inside ITS OWN transaction (alongside the
 * Purchase-row CAS update - see reconcilePurchaseCompletion) without
 * duplicating the balance-mutation system or introducing a second wallet.
 * grantCredits's own public signature/behavior is unchanged by this
 * extraction - it is now a one-line wrapper that opens its own transaction
 * and delegates here, exactly as before from every existing caller's
 * perspective.
 */
async function applyGrant(
  db: Db,
  workspaceId: string,
  amount: number,
  metadata?: Prisma.InputJsonValue,
): Promise<void> {
  await db.creditLedgerEntry.create({
    data: { workspaceId, type: "GRANT", amount, metadataJson: metadata },
  });
  await db.workspaceCreditBalance.upsert({
    where: { workspaceId },
    create: { workspaceId, availableCredits: amount, reservedCredits: 0 },
    update: { availableCredits: { increment: amount } },
  });
}

export async function grantCredits(
  workspaceId: string,
  amount: number,
  metadata?: Prisma.InputJsonValue,
): Promise<void> {
  if (amount <= 0) {
    throw new Error("grantCredits amount must be positive");
  }
  await prisma.$transaction(async (tx) => {
    await applyGrant(tx, workspaceId, amount, metadata);
  });
}

/**
 * The one and only concurrency-safe entry point for moving credits from
 * available into reserved. Implemented as a single conditional UPDATE
 * (`updateMany` guarded by `availableCredits >= amount`) rather than a
 * read-then-write pair, so it is atomic under Postgres's row-level locking
 * with no explicit application-level lock needed: two concurrent callers
 * reserving against the same workspace serialize on this one UPDATE
 * statement, and the second to run re-evaluates the WHERE clause against
 * the first's already-committed result. Must be called with `tx` from
 * inside the caller's own transaction so the reservation and whatever it
 * gates (creating a GenerationJob + a RESERVE ledger entry) commit or roll
 * back together - see generation.service.ts's createGenerationJob.
 */
export async function reserveCredits(db: Db, workspaceId: string, amount: number): Promise<void> {
  if (amount <= 0) {
    throw new Error("reserveCredits amount must be positive");
  }
  const result = await db.workspaceCreditBalance.updateMany({
    where: { workspaceId, availableCredits: { gte: amount } },
    data: { availableCredits: { decrement: amount }, reservedCredits: { increment: amount } },
  });
  if (result.count === 0) {
    const balance = await db.workspaceCreditBalance.findUnique({ where: { workspaceId } });
    throw new InsufficientCreditsError(balance?.availableCredits ?? 0, amount);
  }
}

/**
 * Records the RESERVE ledger entry for an amount that was just reserved via
 * reserveCredits above. Split out as its own step (rather than folded into
 * reserveCredits) because the caller also needs to create the GenerationJob
 * row referencing this same amount/quote inside the same transaction - see
 * generation.service.ts.
 */
export async function recordReserveEntry(
  db: Db,
  params: { workspaceId: string; amount: number; jobId?: string; quoteId?: string },
): Promise<void> {
  await db.creditLedgerEntry.create({
    data: {
      workspaceId: params.workspaceId,
      type: "RESERVE",
      amount: params.amount,
      jobId: params.jobId,
      quoteId: params.quoteId,
    },
  });
}

/**
 * Successful-job reconciliation: CHARGE the actual cost, RELEASE whatever
 * of the original reservation was not used. Enforces the invariant
 * reservedAmount = actualCost + releasedAmount by construction - it is not
 * possible to call this and have the two ledger entries not sum to the
 * original reservation. CHARGE never touches availableCredits (that
 * deduction already happened at RESERVE time - see the Task 3A plan's
 * worked example); only the RELEASE portion (if any) returns credits to
 * availableCredits. Only creates a RELEASE entry when there is something to
 * release, so a job that used its entire reservation produces exactly one
 * ledger entry (CHARGE), not a CHARGE plus a zero-amount RELEASE.
 */
/**
 * Design decision 7 (interim safeguard, NOT the final intended behavior):
 * because the quote now uses a conservative worst-case ceiling (see
 * generation.service.ts's estimateCreditsForStage), `actualCost` should
 * normally be <= `reservedAmount`. If a real-provider job's actual usage
 * nonetheless computes to MORE than was reserved - the estimate missed -
 * this function does NOT silently charge beyond the reservation and does
 * NOT throw/fail the job. Instead it caps the CHARGE at `reservedAmount`
 * (so `releasedAmount` becomes exactly 0, never negative) and emits a
 * clear, loud server-side warning with enough detail to investigate the
 * miss. This is a deliberate placeholder for the future usage-based
 * PAUSED_FOR_CREDITS/top-up flow (not built yet, per design decision 7)
 * - it is intentionally structured so that flow can replace this clamp
 * cleanly later without this function's callers needing to change.
 *
 * Returns the actually-charged and actually-released amounts so callers
 * (generation.worker.ts) can persist what was REALLY charged - which,
 * under the clamp, may differ from the raw computed actualCost - onto
 * GenerationJob.actualCreditsUsed, keeping that denormalized snapshot
 * consistent with the immutable ledger CHARGE entry it mirrors.
 */
export async function reconcileJobSuccess(
  db: Db,
  params: { workspaceId: string; jobId: string; quoteId: string; reservedAmount: number; actualCost: number },
): Promise<{ chargedAmount: number; releasedAmount: number }> {
  const { workspaceId, jobId, quoteId, reservedAmount, actualCost } = params;

  const isOverage = actualCost > reservedAmount;
  const chargedAmount = isOverage ? reservedAmount : actualCost;
  const releasedAmount = reservedAmount - chargedAmount;

  if (isOverage) {
    // Do not hide this condition (design decision 7, explicit). This
    // indicates the quote-time ceiling estimate (generation.service.ts)
    // under-estimated real usage for this job - worth investigating if it
    // recurs, since the ceiling is supposed to make this the rare
    // exception, not the normal path.
    console.warn(
      "[billing] actualCost exceeded reservedAmount - charge capped at the reservation " +
        "(interim safeguard, not the final PAUSED_FOR_CREDITS behavior).",
      {
        workspaceId,
        jobId,
        quoteId,
        reservedAmount,
        uncappedActualCost: actualCost,
        chargedAmount,
        overageAmount: actualCost - reservedAmount,
      },
    );
  }

  await db.creditLedgerEntry.create({
    data: { workspaceId, type: "CHARGE", amount: chargedAmount, jobId, quoteId },
  });
  if (releasedAmount > 0) {
    await db.creditLedgerEntry.create({
      data: { workspaceId, type: "RELEASE", amount: releasedAmount, jobId, quoteId },
    });
  }
  await db.workspaceCreditBalance.update({
    where: { workspaceId },
    data: {
      availableCredits: { increment: releasedAmount },
      reservedCredits: { decrement: reservedAmount },
    },
  });

  return { chargedAmount, releasedAmount };
}

/**
 * Full-reservation release: used both for a pre-provider failure (validation
 * failure, provider rejection before any billable work happened) and for
 * cancelling a QUEUED job. No CHARGE entry is ever written on this path -
 * a job that never reached provider execution incurs no cost.
 */
export async function releaseFullReservation(
  db: Db,
  params: { workspaceId: string; jobId: string; quoteId: string; reservedAmount: number },
): Promise<void> {
  const { workspaceId, jobId, quoteId, reservedAmount } = params;
  if (reservedAmount <= 0) return;

  await db.creditLedgerEntry.create({
    data: { workspaceId, type: "RELEASE", amount: reservedAmount, jobId, quoteId },
  });
  await db.workspaceCreditBalance.update({
    where: { workspaceId },
    data: {
      availableCredits: { increment: reservedAmount },
      reservedCredits: { decrement: reservedAmount },
    },
  });
}

/**
 * R3-4D.1A. Thrown by `releaseValidatedReservation` when the balance row does not hold at least the amount to release in
 * `reservedCredits` at the moment of the (atomic, conditional) UPDATE. The caller's transaction must roll back.
 */
export class ReservedBalanceGuardError extends Error {
  constructor() {
    super("The workspace's reserved balance is lower than the reservation to release.");
    this.name = "ReservedBalanceGuardError";
  }
}

/**
 * Guarded full-reservation release, used ONLY by stale-job recovery of a ledger-validated reservation (the caller has already
 * proven `amount` from the durable RESERVE entry). Same ledger shape as `releaseFullReservation` (one RELEASE entry, available
 * += amount, reserved -= amount, same statement order: ledger insert then balance), but the balance move is ONE conditional
 * UPDATE (`reservedCredits >= amount`, the same pattern as `reserveCredits`). Under PostgreSQL READ COMMITTED the UPDATE takes
 * the balance row lock and re-evaluates the condition against the latest committed value after any lock wait, so a concurrent
 * settlement of another job in the same workspace cannot make this decrement drive `reservedCredits` negative. Relative
 * arithmetic (no read-modify-write) means no lost update. Throws ReservedBalanceGuardError when the guard fails; the caller's
 * transaction rolls the already-inserted RELEASE entry back. `releaseFullReservation` itself is deliberately unchanged.
 */
export async function releaseValidatedReservation(
  db: Db,
  // Fix2B: `metadataJson` is OPTIONAL and additive (operator resolution writes its audit record on the RELEASE entry); every existing caller omits it and is unchanged.
  params: { workspaceId: string; jobId: string; quoteId: string; amount: number; metadataJson?: Prisma.InputJsonValue },
): Promise<void> {
  const { workspaceId, jobId, quoteId, amount, metadataJson } = params;
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new RangeError("releaseValidatedReservation amount must be a positive safe integer");
  }
  await db.creditLedgerEntry.create({
    data: { workspaceId, type: "RELEASE", amount, jobId, quoteId, ...(metadataJson !== undefined ? { metadataJson } : {}) },
  });
  const moved = await db.workspaceCreditBalance.updateMany({
    where: { workspaceId, reservedCredits: { gte: amount } },
    data: { availableCredits: { increment: amount }, reservedCredits: { decrement: amount } },
  });
  if (moved.count === 0) throw new ReservedBalanceGuardError();
}

export async function getBalance(workspaceId: string): Promise<WorkspaceCreditBalance> {
  const balance = await prisma.workspaceCreditBalance.findUnique({ where: { workspaceId } });
  return toWireBalance(balance);
}

// TASK 13B (Credit Packages + Stripe Checkout) -----------------------------

/**
 * Creates the PENDING Purchase row for a just-created Stripe Checkout
 * Session, before redirecting the user to Stripe. Credits/amount are the
 * server-resolved catalog values at the moment of checkout (an immutable
 * snapshot - see schema.prisma's Purchase model doc comment), never
 * client-supplied.
 */
export async function createPendingPurchase(params: {
  workspaceId: string;
  userId: string;
  packageId: string;
  credits: number;
  amountUsdCents: number;
  currency: string;
  providerCheckoutSessionId: string;
}): Promise<{ id: string }> {
  return prisma.purchase.create({
    data: {
      workspaceId: params.workspaceId,
      userId: params.userId,
      packageId: params.packageId,
      credits: params.credits,
      amountUsdCents: params.amountUsdCents,
      currency: params.currency,
      status: "PENDING",
      providerCheckoutSessionId: params.providerCheckoutSessionId,
    },
  });
}

export async function findPurchaseByCheckoutSessionId(providerCheckoutSessionId: string) {
  return prisma.purchase.findUnique({ where: { providerCheckoutSessionId } });
}

/**
 * The webhook's one and only path to granting purchased credits (TASK 13B
 * §7/§8 - the non-negotiable idempotency requirement). Flips the Purchase
 * row PENDING -> COMPLETED via a single conditional `updateMany` (the same
 * database-level compare-and-swap idiom reserveCredits/
 * WorkspaceCreditBalance.updateMany and generation.worker.ts's claimNextJob
 * already use for correctness under concurrency - see this module's Db
 * type doc comment and fake-prisma.ts's module doc comment for why this
 * guarantee also holds in the in-memory Prisma test double). Only the ONE
 * delivery that successfully flips the row (`count === 1`) proceeds to
 * grant credits; every duplicate/concurrent delivery for the same
 * Checkout Session finds `count === 0` and no-ops, returning
 * `granted: false` - so "exactly one credit grant per successful purchase"
 * holds even under duplicate webhook delivery, concurrent delivery, or a
 * success-page refresh racing the webhook.
 *
 * Must be called with a Checkout Session id that has already been verified
 * (an authentic, signature-checked Stripe webhook event) and whose payment
 * is confirmed complete - this function does not itself check payment
 * status; see billing.controller.ts's webhook handler for that check,
 * which happens before this is ever called.
 */
export async function reconcilePurchaseCompletion(
  providerCheckoutSessionId: string,
  providerPaymentIntentId: string | null,
): Promise<{ granted: boolean }> {
  return prisma.$transaction(async (tx) => {
    const db = tx as unknown as PurchaseDb;
    const purchase = await db.purchase.findUnique({
      where: { providerCheckoutSessionId },
    });
    if (!purchase) {
      // Nothing to reconcile - a webhook for a Checkout Session this app
      // never created (shouldn't happen for a correctly-scoped Stripe
      // account, but never grant credits for an unrecognized session).
      return { granted: false };
    }

    const result = await db.purchase.updateMany({
      where: { providerCheckoutSessionId, status: "PENDING" },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        providerPaymentIntentId: providerPaymentIntentId ?? undefined,
      },
    });
    if (result.count === 0) {
      // Already COMPLETED (or FAILED) by an earlier delivery - no-op.
      return { granted: false };
    }

    await applyGrant(db, purchase.workspaceId, purchase.credits, {
      source: "stripe_purchase",
      purchaseId: purchase.id,
      packageId: purchase.packageId,
    });
    return { granted: true };
  });
}

/**
 * Records a Stripe-reported payment failure (or an expired/abandoned
 * Checkout Session) so the Purchase row doesn't sit PENDING forever. Same
 * CAS discipline as reconcilePurchaseCompletion - only transitions a
 * still-PENDING row, never overwrites an already-COMPLETED one (a
 * COMPLETED purchase's credits were already granted; a late/duplicate
 * failure event for the same session must never undo that). No ledger
 * entry is written on this path - failed/cancelled payments never touch
 * the credit ledger.
 */
export async function markPurchaseFailed(providerCheckoutSessionId: string): Promise<void> {
  await prisma.purchase.updateMany({
    where: { providerCheckoutSessionId, status: "PENDING" },
    data: { status: "FAILED" },
  });
}

export async function listLedger(
  workspaceId: string,
  query: ListLedgerQuery,
): Promise<{ entries: CreditLedgerEntry[]; nextCursor: string | null }> {
  const limit = query.limit ?? 20;
  const entries = await prisma.creditLedgerEntry.findMany({
    where: { workspaceId },
    orderBy: { createdAt: "desc" },
    take: limit + 1,
    // TASK 13A: resolve each entry's originating job's `stage` in the same
    // query, so the frontend gets an understandable label ("Script
    // generation") without a second round-trip and without re-deriving
    // anything from generation-job history itself - see toWireLedgerEntry.
    // A GRANT (and any future ADJUSTMENT/EXPIRATION) has no jobId at all,
    // so `job` is simply null for those, same as today.
    include: { job: { select: { stage: true } } },
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
  });
  const hasMore = entries.length > limit;
  const page = hasMore ? entries.slice(0, limit) : entries;
  return {
    entries: page.map(toWireLedgerEntry),
    nextCursor: hasMore ? page[page.length - 1].id : null,
  };
}
