import { z } from "zod";

/**
 * Wire format is lowercase snake_case, same convention as
 * courseStatusSchema / generationJobStatusSchema.
 */
export const creditTransactionTypeSchema = z.enum([
  "grant",
  "reserve",
  "charge",
  "release",
  "refund",
  "adjustment",
  "expiration",
]);
export type CreditTransactionType = z.infer<typeof creditTransactionTypeSchema>;

/**
 * A transactionally-updated cache, not the source of truth - see
 * schema.prisma's WorkspaceCreditBalance model. The ledger
 * (creditLedgerEntrySchema below) remains authoritative; this is what
 * `GET /v1/billing/balance` returns for a fast, concurrency-safe read.
 */
export const workspaceCreditBalanceSchema = z.object({
  availableCredits: z.number().int(),
  reservedCredits: z.number().int(),
  updatedAt: z.string().datetime(),
});
export type WorkspaceCreditBalance = z.infer<typeof workspaceCreditBalanceSchema>;

export const creditLedgerEntrySchema = z.object({
  id: z.string(),
  type: creditTransactionTypeSchema,
  amount: z.number().int().nonnegative(),
  jobId: z.string().nullable(),
  quoteId: z.string().nullable(),
  createdAt: z.string().datetime(),
  // TASK 13A (Billing Foundation + User-Facing Credits): the originating
  // GenerationJob's stage (e.g. "script", "slides", "brief_analysis"),
  // when this entry has a job at all - null for a job-less entry (GRANT,
  // and any future ADJUSTMENT/EXPIRATION). This is a direct, safe join of
  // already-structured data (GenerationJob.stage, schema.prisma) added
  // specifically so the frontend can render an understandable label
  // ("Script generation") without the backend fabricating prose and
  // without the frontend re-deriving anything from job history itself -
  // see billing.service.ts's toWireLedgerEntry and
  // creditTransactionDisplay below for how it's used.
  stage: z.string().nullable(),
});
export type CreditLedgerEntry = z.infer<typeof creditLedgerEntrySchema>;

export const listLedgerQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
});
export type ListLedgerQuery = z.infer<typeof listLedgerQuerySchema>;

/**
 * TASK 13A ("Transaction Sign Semantics" audit requirement): the single,
 * shared source of truth for how a ledger entry's stored, ALWAYS-
 * nonnegative `amount` maps to what the user should see. `amount` itself
 * is never signed on the wire (see creditLedgerEntrySchema above) - sign is
 * entirely a function of `type`, and this is the one place that mapping is
 * defined, so the backend (if it ever needs the sign) and every frontend
 * surface agree by construction rather than by convention.
 *
 * `kind` distinguishes a SETTLED balance movement with a known direction
 * (GRANT/CHARGE/RELEASE/REFUND/EXPIRATION - each one permanently changes
 * availableCredits in a direction the specification states explicitly) from a
 * RESERVATION movement (RESERVE - it only moves credits from available
 * into reserved; nothing is gained or spent yet, and it is always followed
 * by a CHARGE+RELEASE pair for the same job that nets out to the real
 * cost) from a NEUTRAL movement with no known direction (ADJUSTMENT - see
 * below). Reservations are
 * included in history, but a RESERVE must not register as a real,
 * permanent charge - so `kind: "reservation"` lets a renderer give it a
 * visually distinct "held, not spent" treatment instead of the same
 * stark +/- used for settled movements.
 *
 * ADJUSTMENT is `kind: "neutral"`, `sign: 0`, deliberately - a dedicated
 * read-only accounting audit confirmed
 * three things: (1) the domain model describes every other type's direction
 * explicitly (GRANT adds, CHARGE/EXPIRATION remove, RELEASE/REFUND give
 * back) but describes ADJUSTMENT only as "Manual admin correction with
 * mandatory reason" - no stated direction, and a "correction" is
 * bidirectional by nature (e.g. correcting an erroneous over-grant must be
 * able to remove credits, not just add them); (2) there is no production
 * ADJUSTMENT writer anywhere in the backend to confirm a direction against
 * either; and (3) neither the Prisma schema nor the wire schema has any
 * field that could record a sign/direction even if a writer existed -
 * `amount` is one always-nonnegative magnitude for every type. Defaulting
 * ADJUSTMENT to `sign: 1` (the previous behavior) was therefore an
 * unsupported assumption with a concrete failure mode: it would render a
 * future admin credit *removal* as a "+N" credit addition. `sign: 0` with
 * `kind: "neutral"` makes this surface correctly today (a plain "N
 * credits", no +/-) and is also the honest state to leave this in - a
 * real direction convention (a signed amount, a direction field, or split
 * increase/decrease types) is a schema decision for whoever builds the
 * admin-adjustment feature, not something to default past here.
 */
export function creditTransactionDisplay(type: CreditTransactionType): {
  kind: "settled" | "reservation" | "neutral";
  sign: 1 | -1 | 0;
  defaultLabel: string;
} {
  switch (type) {
    case "grant":
      return { kind: "settled", sign: 1, defaultLabel: "Credits added" };
    case "reserve":
      return { kind: "reservation", sign: -1, defaultLabel: "Credits reserved" };
    case "charge":
      return { kind: "settled", sign: -1, defaultLabel: "Generation" };
    case "release":
      // TASK 13A (final UI polish): was "Unused reservation released" -
      // changed to match the task's exact wording ("Unused credits
      // released"), which also reads more naturally once a stage is
      // appended (see creditTransactionLabel below): "Unused credits
      // released — AI script edit".
      return { kind: "settled", sign: 1, defaultLabel: "Unused credits released" };
    case "refund":
      return { kind: "settled", sign: 1, defaultLabel: "Refund" };
    case "adjustment":
      return { kind: "neutral", sign: 0, defaultLabel: "Balance adjustment" };
    case "expiration":
      return { kind: "settled", sign: -1, defaultLabel: "Credits expired" };
  }
}

/** Stage identifiers (GenerationJob.stage) mapped to short, user-facing labels. */
const STAGE_LABELS: Record<string, string> = {
  brief_analysis: "Brief analysis",
  research: "Research",
  strategy: "Strategy",
  outline: "Outline",
  outline_module: "Outline module regeneration",
  outline_lesson: "Outline lesson regeneration",
  script: "Script generation",
  script_edit: "AI script edit",
  slides: "Slides generation",
};

/**
 * The actual user-facing label for one history entry: the stage-specific
 * label when a stage is known (e.g. "Script generation"), otherwise the
 * transaction type's own default label (e.g. "Credits added" for a
 * stage-less GRANT). Centralized here (not duplicated per-frontend-
 * component) so a new generation stage only needs one new map entry, in
 * one place, to show up correctly in history everywhere.
 *
 * TASK 13A (final UI polish) - "RELEASE history labels" fix: manual review
 * found that a RELEASE entry previously inherited its job's bare stage
 * label (e.g. "AI script edit"), with nothing distinguishing it from that
 * same job's own CHARGE entry - a user could easily read "AI script edit
 * +1" as newly-earned credits rather than an unused-reservation refund.
 * CHARGE is deliberately the one exception that keeps the bare stage
 * label: naming the work *is* the label for a charge ("AI script edit
 * -4" reads correctly as "this cost 4 credits for AI script edit"). Every
 * other type that could in principle carry a stage (RELEASE today;
 * REFUND/GRANT/ADJUSTMENT/EXPIRATION have no production writer per the
 * Task 13A accounting audit, so none of them ever actually carries one
 * right now, but defensively if one ever did, the same misreading would
 * apply) leads with its own operation name before the stage, joined with
 * an em dash - "Unused credits released — AI script edit" - so the
 * operation is legible before any ledger/stage knowledge is needed.
 * RESERVE keeps its separate "Reserved for X" treatment (kind:
 * "reservation") since that phrasing already leads with the operation.
 */
export function creditTransactionLabel(entry: Pick<CreditLedgerEntry, "type" | "stage">): string {
  const stageLabel = entry.stage ? STAGE_LABELS[entry.stage] : undefined;
  const { kind, defaultLabel } = creditTransactionDisplay(entry.type);
  if (!stageLabel) return defaultLabel;

  if (kind === "reservation") {
    return `Reserved for ${stageLabel}`;
  }
  if (entry.type === "charge") {
    return stageLabel;
  }
  return `${defaultLabel} — ${stageLabel}`;
}
