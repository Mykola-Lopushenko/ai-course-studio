import { describe, expect, it } from "vitest";
import {
  creditLedgerEntrySchema,
  creditTransactionDisplay,
  creditTransactionLabel,
} from "../src/schemas/billing";

/**
 * TASK 13A (Billing Foundation + User-Facing Credits), "Transaction Sign
 * Semantics" audit requirement: creditTransactionDisplay/
 * creditTransactionLabel are the ONE place that maps a ledger entry's
 * always-unsigned `amount` + `type` to what the user should see. These
 * tests pin that mapping down explicitly so it can't silently drift.
 */
describe("creditLedgerEntrySchema", () => {
  it("accepts an entry with a known stage", () => {
    const result = creditLedgerEntrySchema.safeParse({
      id: "entry-1",
      type: "charge",
      amount: 18,
      jobId: "job-1",
      quoteId: "quote-1",
      createdAt: new Date().toISOString(),
      stage: "script",
    });
    expect(result.success).toBe(true);
  });

  it("accepts an entry with no job at all (stage: null)", () => {
    const result = creditLedgerEntrySchema.safeParse({
      id: "entry-2",
      type: "grant",
      amount: 1000,
      jobId: null,
      quoteId: null,
      createdAt: new Date().toISOString(),
      stage: null,
    });
    expect(result.success).toBe(true);
  });

  it("rejects a negative amount - the wire contract is always an unsigned magnitude", () => {
    const result = creditLedgerEntrySchema.safeParse({
      id: "entry-3",
      type: "charge",
      amount: -18,
      jobId: "job-1",
      quoteId: "quote-1",
      createdAt: new Date().toISOString(),
      stage: "script",
    });
    expect(result.success).toBe(false);
  });
});

describe("creditTransactionDisplay", () => {
  it("GRANT is a positive, settled balance movement", () => {
    expect(creditTransactionDisplay("grant")).toEqual({ kind: "settled", sign: 1, defaultLabel: "Credits added" });
  });

  it("CHARGE is a negative, settled balance movement", () => {
    expect(creditTransactionDisplay("charge").sign).toBe(-1);
    expect(creditTransactionDisplay("charge").kind).toBe("settled");
  });

  it("RELEASE is positive but must never be confused with a grant", () => {
    const display = creditTransactionDisplay("release");
    expect(display.sign).toBe(1);
    expect(display.kind).toBe("settled");
    expect(display.defaultLabel).not.toBe(creditTransactionDisplay("grant").defaultLabel);
  });

  it("REFUND is positive, settled", () => {
    expect(creditTransactionDisplay("refund")).toEqual({ kind: "settled", sign: 1, defaultLabel: "Refund" });
  });

  it("RESERVE is a negative RESERVATION movement, not a settled one - it must be distinguishable from a real charge", () => {
    const display = creditTransactionDisplay("reserve");
    expect(display.kind).toBe("reservation");
    expect(display.sign).toBe(-1);
  });

  it("EXPIRATION is negative, settled", () => {
    expect(creditTransactionDisplay("expiration")).toEqual({
      kind: "settled",
      sign: -1,
      defaultLabel: "Credits expired",
    });
  });

  // Read-only accounting audit: ADJUSTMENT
  // has no production writer anywhere in the backend, and the product requirements
  // describes it only as "Manual admin correction with mandatory reason" -
  // no stated direction, unlike every other type. A "correction" is
  // bidirectional by nature (it could add credits back OR remove credits
  // that were granted in error), and neither the Prisma schema nor the
  // wire schema has any field that could record which. Defaulting to
  // sign: 1 (as this code previously did) would misrepresent a future
  // credit *removal* as an addition. `kind: "neutral"` + `sign: 0` is the
  // only honest mapping until a real direction convention is designed
  // alongside an actual ADJUSTMENT writer.
  it("ADJUSTMENT is neutral/unknown-direction - it must NOT default to positive or negative", () => {
    expect(creditTransactionDisplay("adjustment")).toEqual({
      kind: "neutral",
      sign: 0,
      defaultLabel: "Balance adjustment",
    });
  });

  it("every transaction type the shared schema knows about has a display mapping", () => {
    const allTypes: Array<Parameters<typeof creditTransactionDisplay>[0]> = [
      "grant",
      "reserve",
      "charge",
      "release",
      "refund",
      "adjustment",
      "expiration",
    ];
    for (const type of allTypes) {
      const display = creditTransactionDisplay(type);
      expect(["settled", "reservation", "neutral"]).toContain(display.kind);
      expect([1, -1, 0]).toContain(display.sign);
      expect(display.defaultLabel.length).toBeGreaterThan(0);
    }
  });
});

describe("creditTransactionLabel", () => {
  it("uses the stage-specific label for a CHARGE with a known stage", () => {
    expect(creditTransactionLabel({ type: "charge", stage: "script" })).toBe("Script generation");
  });

  it("prefixes a RESERVE's stage label so it reads distinctly from the settled CHARGE for the same job", () => {
    const reserveLabel = creditTransactionLabel({ type: "reserve", stage: "script" });
    const chargeLabel = creditTransactionLabel({ type: "charge", stage: "script" });
    expect(reserveLabel).not.toBe(chargeLabel);
    expect(reserveLabel).toBe("Reserved for Script generation");
  });

  it("falls back to the transaction type's default label when there is no stage (e.g. GRANT)", () => {
    expect(creditTransactionLabel({ type: "grant", stage: null })).toBe("Credits added");
  });

  it("falls back to the default label for an unmapped/unknown stage string", () => {
    expect(creditTransactionLabel({ type: "charge", stage: "some_future_stage_not_yet_mapped" })).toBe("Generation");
  });

  // Manual review finding (Task 13A final UI polish): a RELEASE entry
  // previously inherited the bare stage label ("AI script edit"), which
  // read identically to that job's own CHARGE entry and could be
  // misunderstood as newly-earned credits. The operation ("Unused credits
  // released") must be clear before any stage context.
  it("leads RELEASE with its own operation name before the stage - never the bare stage label", () => {
    const releaseLabel = creditTransactionLabel({ type: "release", stage: "script_edit" });
    const chargeLabel = creditTransactionLabel({ type: "charge", stage: "script_edit" });
    expect(releaseLabel).toBe("Unused credits released — AI script edit");
    expect(releaseLabel).not.toBe(chargeLabel);
    expect(releaseLabel).not.toBe("AI script edit");
  });

  it("falls back to RELEASE's plain default label when there is no stage", () => {
    expect(creditTransactionLabel({ type: "release", stage: null })).toBe("Unused credits released");
  });

  // Same class of bug as RELEASE: REFUND has no production writer today
  // (confirmed by the Task 13A accounting audit), but if a future refund
  // entry ever did carry a job's stage, it must not silently read as that
  // stage's bare name either.
  it("leads REFUND with its own operation name before the stage, defensively, same as RELEASE", () => {
    expect(creditTransactionLabel({ type: "refund", stage: "script" })).toBe("Refund — Script generation");
  });
});
