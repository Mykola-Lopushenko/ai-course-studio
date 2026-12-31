import type { GenerationJob as PrismaGenerationJob, Prisma } from "@prisma/client";

/**
 * R3-4D.2. Shared, behavior-preserving extraction of the slide-plan reservation validation introduced by R3-4D.1 in
 * generation.worker.ts. It lives in its own module because generation.service.ts (QUEUED cancellation) needs it and
 * generation.worker.ts already depends on generation.service transitively (stage handlers), so importing the worker from the
 * service would create an import cycle. No logic was changed by the move.
 */
export class SlidePlanReservationRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "SlidePlanReservationRefusal";
  }
}

/**
 * Validates, from the durable state, the reservation of a slide-plan job (stale recovery or QUEUED cancellation) and returns the validated RESERVE amount to
 * release. Throws SlidePlanReservationRefusal for anything missing, duplicated, inconsistent or already settled; it never infers an
 * amount and never repairs the ledger. Reads only; runs inside the caller transaction after its job-row fence, so the
 * job row is already locked and its terminal write is pending in this same transaction (a refusal rolls that write back).
 */
export async function validateSlidePlanReservation(
  tx: Prisma.TransactionClient,
  job: PrismaGenerationJob,
  quote: { id: string; workspaceId: string; courseId: string; stage: string; estimatedCredits: number } | null,
): Promise<number> {
  if (!quote) throw new SlidePlanReservationRefusal("QUOTE_MISSING");
  // Identity chain job -> quote -> course -> workspace (GenerationJob has no workspace column of its own: its workspace is the
  // course's, and the quote must agree). Every link must hold or nothing is released.
  if (quote.id !== job.quoteId || quote.courseId !== job.courseId || quote.stage !== job.stage) {
    throw new SlidePlanReservationRefusal("JOB_QUOTE_MISMATCH");
  }
  const course = await tx.course.findUnique({ where: { id: job.courseId }, select: { workspaceId: true } });
  if (!course) throw new SlidePlanReservationRefusal("COURSE_MISSING");
  if (course.workspaceId !== quote.workspaceId) throw new SlidePlanReservationRefusal("COURSE_QUOTE_WORKSPACE_MISMATCH");

  // A Slide Plan V2 reservation is always a POSITIVE integer: the frozen snapshot requires reservedCredits > 0 equal to the quote,
  // reserveCredits rejects amount <= 0, and the financial verifier reports a job without a RESERVE (or a zero-amount entry) as a
  // defect. There is therefore no legitimate zero-credit slide-plan job, and no zero exception exists here.
  const expected = quote.estimatedCredits;
  if (!Number.isSafeInteger(expected) || expected <= 0) throw new SlidePlanReservationRefusal("QUOTE_AMOUNT_INVALID");

  const entries = await tx.creditLedgerEntry.findMany({ where: { jobId: job.id } });
  if (entries.some((e) => e.workspaceId !== quote.workspaceId)) throw new SlidePlanReservationRefusal("LEDGER_WORKSPACE_MISMATCH");
  if (entries.some((e) => e.type === "CHARGE" || e.type === "RELEASE")) throw new SlidePlanReservationRefusal("ALREADY_SETTLED");
  const reserves = entries.filter((e) => e.type === "RESERVE");
  if (entries.length !== reserves.length) throw new SlidePlanReservationRefusal("LEDGER_UNEXPECTED_ENTRY");
  if (reserves.length === 0) throw new SlidePlanReservationRefusal("RESERVE_MISSING");
  if (reserves.length > 1) throw new SlidePlanReservationRefusal("RESERVE_DUPLICATED");
  const reserve = reserves[0];
  if (reserve.quoteId !== quote.id) throw new SlidePlanReservationRefusal("RESERVE_QUOTE_MISMATCH");
  if (!Number.isSafeInteger(reserve.amount) || reserve.amount !== expected) throw new SlidePlanReservationRefusal("RESERVE_AMOUNT_MISMATCH");
  // The amount released is the validated durable RESERVE amount (equal to the quote), never an inferred one. The balance is
  // checked atomically by the conditional UPDATE inside releaseValidatedReservation, not by a read here.
  return reserve.amount;
}
