import { describe, expect, it } from "vitest";
import {
  CANONICAL_BRIEF_FRESHNESS_REASON_ORDER,
  canonicalBriefFreshnessResponseSchema,
  canonicalBriefFreshnessSchema,
  deriveCanonicalBriefFreshnessStatus,
  type CanonicalBriefFreshness,
  type CanonicalBriefFreshnessReason,
} from "../src/index";

const healthy = (): CanonicalBriefFreshness => ({
  schemaVersion: 1,
  status: "FRESH",
  checkedAt: "2026-03-01T00:00:00.000Z",
  currentCanonical: { id: "cb1", version: 2, confirmedAt: "2026-02-03T04:05:06.000Z" },
  reasons: [],
  provenance: { status: "VERIFIED", unknownReason: null },
  analysis: { activeJobCount: 0, publicationPending: false },
  anomalies: [],
});
const withReasons = (o: Partial<CanonicalBriefFreshness>): unknown => ({ ...healthy(), ...o });

describe("canonical brief freshness contract (schemaVersion 1)", () => {
  it("the reason order is the approved precedence", () => {
    expect([...CANONICAL_BRIEF_FRESHNESS_REASON_ORDER]).toEqual([
      "INTAKE_UNREADABLE", "NO_CANONICAL", "INTAKE_DIVERGED", "INTAKE_OUTDATED", "ANALYSIS_ACTIVE", "PUBLICATION_PENDING", "DRAFT_PENDING", "PROVENANCE_UNKNOWN",
    ]);
  });

  const STATUS: [CanonicalBriefFreshnessReason[], string][] = [
    [[], "FRESH"],
    [["PROVENANCE_UNKNOWN"], "FRESH"],
    [["ANALYSIS_ACTIVE"], "UPDATING"],
    [["PUBLICATION_PENDING"], "UPDATING"],
    [["INTAKE_DIVERGED"], "STALE"],
    [["INTAKE_OUTDATED"], "STALE"],
    [["DRAFT_PENDING"], "STALE"],
    [["ANALYSIS_ACTIVE", "DRAFT_PENDING"], "STALE"],
    [["NO_CANONICAL"], "NOT_AVAILABLE"],
    [["NO_CANONICAL", "ANALYSIS_ACTIVE"], "NOT_AVAILABLE"],
    [["INTAKE_UNREADABLE", "NO_CANONICAL"], "UNKNOWN"],
    [["INTAKE_UNREADABLE", "ANALYSIS_ACTIVE", "DRAFT_PENDING"], "UNKNOWN"],
  ];
  it.each(STATUS)("status precedence for %j is %s", (reasons, status) => {
    expect(deriveCanonicalBriefFreshnessStatus(reasons)).toBe(status);
  });

  it("accepts a well-formed response and the envelope", () => {
    expect(canonicalBriefFreshnessSchema.safeParse(healthy()).success).toBe(true);
    expect(canonicalBriefFreshnessResponseSchema.safeParse({ freshness: healthy() }).success).toBe(true);
  });

  const INVALID: [string, unknown][] = [
    ["an unsupported schemaVersion", withReasons({ schemaVersion: 2 as never })],
    ["an extra (internal) field", { ...healthy(), jobId: "job-1" }],
    ["an extra field inside provenance", withReasons({ provenance: { status: "VERIFIED", unknownReason: null, jobId: "j" } as never })],
    ["an unknown status", withReasons({ status: "OK" as never })],
    ["an unknown reason", withReasons({ reasons: ["SOMETHING" as never] })],
    ["reasons out of order", withReasons({ status: "STALE", reasons: ["DRAFT_PENDING", "INTAKE_OUTDATED"] })],
    ["duplicate reasons", withReasons({ status: "STALE", reasons: ["INTAKE_OUTDATED", "INTAKE_OUTDATED"] })],
    ["a status that contradicts the reasons", withReasons({ status: "FRESH", reasons: ["INTAKE_OUTDATED"] })],
    ["INTAKE_UNREADABLE together with INTAKE_DIVERGED", withReasons({ status: "UNKNOWN", reasons: ["INTAKE_UNREADABLE", "INTAKE_DIVERGED"] })],
    ["NO_CANONICAL with a current canonical", withReasons({ status: "NOT_AVAILABLE", reasons: ["NO_CANONICAL"] })],
    ["a null canonical without NO_CANONICAL", withReasons({ currentCanonical: null })],
    ["ANALYSIS_ACTIVE with zero active jobs", withReasons({ status: "UPDATING", reasons: ["ANALYSIS_ACTIVE"] })],
    ["active jobs without ANALYSIS_ACTIVE", withReasons({ analysis: { activeJobCount: 1, publicationPending: false } })],
    ["two active jobs without the anomaly", withReasons({ status: "UPDATING", reasons: ["ANALYSIS_ACTIVE"], analysis: { activeJobCount: 2, publicationPending: false } })],
    ["the anomaly with one active job", withReasons({ status: "UPDATING", reasons: ["ANALYSIS_ACTIVE"], analysis: { activeJobCount: 1, publicationPending: false }, anomalies: ["MULTIPLE_ACTIVE_ANALYSIS_JOBS"] })],
    ["publicationPending without PUBLICATION_PENDING", withReasons({ analysis: { activeJobCount: 0, publicationPending: true } })],
    ["UNKNOWN provenance without the advisory reason", withReasons({ provenance: { status: "UNKNOWN", unknownReason: "AMBIGUOUS" } })],
    ["VERIFIED provenance with an unknownReason", withReasons({ provenance: { status: "VERIFIED", unknownReason: "AMBIGUOUS" } as never })],
    ["a non-ISO checkedAt", withReasons({ checkedAt: "yesterday" })],
    ["a non-positive canonical version", withReasons({ currentCanonical: { id: "cb1", version: 0, confirmedAt: null } })],
  ];
  it.each(INVALID)("rejects %s", (_label, value) => {
    expect(canonicalBriefFreshnessSchema.safeParse(value).success).toBe(false);
  });

  it("accepts a canonical with a null confirmedAt and a research-adopted (unknown provenance) response", () => {
    expect(
      canonicalBriefFreshnessSchema.safeParse(
        withReasons({ currentCanonical: { id: "cb1", version: 1, confirmedAt: null }, reasons: ["PROVENANCE_UNKNOWN"], provenance: { status: "UNKNOWN", unknownReason: "NOT_RECORDED" } }),
      ).success,
    ).toBe(true);
  });

  it("accepts the no-canonical response", () => {
    expect(
      canonicalBriefFreshnessSchema.safeParse(
        withReasons({ status: "NOT_AVAILABLE", currentCanonical: null, reasons: ["NO_CANONICAL"], provenance: { status: "UNKNOWN", unknownReason: "NOT_RECORDED" } }),
      ).success,
    ).toBe(true);
  });
});
