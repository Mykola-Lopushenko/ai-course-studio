import { describe, expect, it } from "vitest";
import { MAX_MANUAL_FORK_DEPTH, resolveCanonicalBriefProvenance } from "../src/modules/canonicalBrief/canonicalBrief.provenance";

/**
 * UX-3C.5CD.FIX1 (F2). The provenance resolver follows VERIFIED manual_fork ancestry to the producing analysis, and fails closed on every malformed / unverifiable link. Pure: the
 * transaction is a hand-made stub (no database, no provider). Authored without execution (Vitest unavailable).
 */
interface Row {
  id: string;
  courseId: string;
  version: number;
  basisBriefVersionId: string | null;
  confirmedAt: Date | null;
  seedProvenanceJson: unknown;
}
interface Job {
  id: string;
  courseId: string;
  stage: string;
  status: string;
  targetId: string;
  inputSnapshot: unknown;
}

/** A SCHEMA-VALID persisted provenance (the same shape seedManualFork writes): the resolver parses it with the real shared schema, so a hand-made partial object would be MALFORMED. */
const SHA = "a".repeat(64);
const fork = (predecessorId: string | null) => ({
  v: 1,
  algorithm: "canonical-seed-v1",
  source: "manual_fork",
  analysedBasisId: "S1",
  predecessor: predecessorId === null ? null : { id: predecessorId, version: 1, status: "approved", revision: 2, contentSha256: SHA, basisBriefVersionId: "S1" },
  predecessorCheck: predecessorId === null ? "not_applicable" : "verified",
  outcomes: { decision: "manual_fork", conflict: null, resolution: null },
});

function makeTx(rows: Row[], jobs: Job[], snapshots: { id: string; courseId: string }[] = [{ id: "S1", courseId: "C1" }]) {
  return {
    generationJob: { findMany: async ({ where }: { where: { targetId: string } }) => jobs.filter((j) => j.targetId === where.targetId) },
    courseBriefVersion: { findUnique: async ({ where }: { where: { id: string } }) => snapshots.find((s) => s.id === where.id) ?? null },
    canonicalBriefVersion: { findUnique: async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null },
  } as never;
}
const analysisJob = (targetId: string, basis = "S1"): Job => ({ id: `job-${targetId}`, courseId: "C1", stage: "brief_analysis", status: "SUCCEEDED", targetId, inputSnapshot: { stageInput: { basisBriefVersionId: basis } } });
const row = (id: string, version: number, extra: Partial<Row> = {}): Row => ({ id, courseId: "C1", version, basisBriefVersionId: "S1", confirmedAt: new Date(), seedProvenanceJson: null, ...extra });
const ref = (r: Row) => ({ id: r.id, courseId: r.courseId, basisBriefVersionId: r.basisBriefVersionId });

describe("manual-fork provenance (F2)", () => {
  it("an analysis-generated version resolves exactly as before (depth 0)", async () => {
    const a = row("A", 1);
    const r = await resolveCanonicalBriefProvenance(makeTx([a], [analysisJob("A")]), ref(a));
    expect(r).toEqual({ status: "VERIFIED", jobId: "job-A", basisBriefVersionId: "S1" });
  });

  it("a confirmed manual fork resolves VERIFIED through its confirmed predecessor", async () => {
    const a = row("A", 1);
    const b = row("B", 2, { seedProvenanceJson: fork("A") });
    const r = await resolveCanonicalBriefProvenance(makeTx([a, b], [analysisJob("A")]), ref(b));
    expect(r).toMatchObject({ status: "VERIFIED", jobId: "job-A", manualForkDepth: 1 });
  });

  it("follows a chain of forks (fork of a fork)", async () => {
    const a = row("A", 1);
    const b = row("B", 2, { seedProvenanceJson: fork("A") });
    const c = row("C", 3, { seedProvenanceJson: fork("B") });
    const r = await resolveCanonicalBriefProvenance(makeTx([a, b, c], [analysisJob("A")]), ref(c));
    expect(r).toMatchObject({ status: "VERIFIED", manualForkDepth: 2 });
  });

  it("an analysis-generated version without a producing job stays UNKNOWN (no fabrication)", async () => {
    const a = row("A", 1, { seedProvenanceJson: { ...fork(null), source: "analysis" } });
    expect(await resolveCanonicalBriefProvenance(makeTx([a], []), ref(a))).toEqual({ status: "UNKNOWN", reason: "NO_PRODUCING_JOB" });
  });

  it("a fork whose ancestry reaches a version with no job is UNKNOWN, never FRESH-by-default", async () => {
    const a = row("A", 1);
    const b = row("B", 2, { seedProvenanceJson: fork("A") });
    expect(await resolveCanonicalBriefProvenance(makeTx([a, b], []), ref(b))).toEqual({ status: "UNKNOWN", reason: "NO_PRODUCING_JOB" });
  });

  it.each([
    ["unparsable provenance", { garbage: true }, "MALFORMED_EVIDENCE"],
    ["fork without a predecessor", fork(null), "MALFORMED_EVIDENCE"],
    ["predecessor missing", fork("NOPE"), "EVIDENCE_CONFLICT"],
  ])("fails closed: %s", async (_label, provenance, reason) => {
    const a = row("A", 1);
    const b = row("B", 2, { seedProvenanceJson: provenance });
    expect(await resolveCanonicalBriefProvenance(makeTx([a, b], [analysisJob("A")]), ref(b))).toEqual({ status: "UNKNOWN", reason });
  });

  it("fails closed on a cross-course predecessor", async () => {
    const a = row("A", 1, { courseId: "OTHER" });
    const b = row("B", 2, { seedProvenanceJson: fork("A") });
    expect(await resolveCanonicalBriefProvenance(makeTx([a, b], [analysisJob("A")]), ref(b))).toMatchObject({ status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" });
  });

  it("fails closed when the predecessor is not older, was never confirmed, or records a different basis", async () => {
    const newer = row("A", 5);
    const unconfirmed = row("A", 1, { confirmedAt: null });
    const otherBasis = row("A", 1, { basisBriefVersionId: "S2" });
    for (const pred of [newer, unconfirmed, otherBasis]) {
      const b = row("B", 2, { seedProvenanceJson: fork("A") });
      const r = await resolveCanonicalBriefProvenance(makeTx([pred, b], [analysisJob("A", pred.basisBriefVersionId ?? "S1")]), ref(b));
      expect(r.status).toBe("UNKNOWN");
    }
  });

  it("fails closed on a cycle", async () => {
    const a = row("A", 1, { seedProvenanceJson: fork("B") });
    const b = row("B", 2, { seedProvenanceJson: fork("A") });
    const r = await resolveCanonicalBriefProvenance(makeTx([a, b], []), ref(b));
    expect(r.status).toBe("UNKNOWN");
  });

  it("fails closed on a chain deeper than the bound", async () => {
    const rows: Row[] = [row("R0", 1)];
    for (let i = 1; i <= MAX_MANUAL_FORK_DEPTH + 2; i += 1) rows.push(row(`R${i}`, i + 1, { seedProvenanceJson: fork(`R${i - 1}`) }));
    const tip = rows[rows.length - 1]!;
    expect(await resolveCanonicalBriefProvenance(makeTx(rows, [analysisJob("R0")]), ref(tip))).toEqual({ status: "UNKNOWN", reason: "MALFORMED_EVIDENCE" });
  });

  it("an ancestor claimed by two analysis jobs is AMBIGUOUS (not guessed)", async () => {
    const a = row("A", 1);
    const b = row("B", 2, { seedProvenanceJson: fork("A") });
    const r = await resolveCanonicalBriefProvenance(makeTx([a, b], [analysisJob("A"), { ...analysisJob("A"), id: "job-A2" }]), ref(b));
    expect(r).toEqual({ status: "UNKNOWN", reason: "AMBIGUOUS_PRODUCING_JOBS" });
  });
});
