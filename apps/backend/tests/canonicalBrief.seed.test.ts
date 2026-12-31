import { describe, expect, it } from "vitest";
import { hasUnresolvedOutcomesConflict, readCanonicalOutcomes } from "@ai-course-builder/shared";
import {
  contentSha256,
  outcomesSha256,
  predecessorEvidence,
  readFrozenSeedPredecessor,
  seedCanonicalDraft,
  seedManualFork,
  stableStringify,
  type SeedPredecessorRow,
} from "../src/modules/canonicalBrief/canonicalBrief.seed";

/** UX-3C.5C/5D (D5 / D-N3). Pure tests of the ONE shared seeding function (no database). */
const intake = (outcomes: string[], extra: Record<string, unknown> = {}) => ({
  basics: { title: "T", ...extra },
  audienceAndGoals: { learningOutcomes: outcomes },
  styleAndConstraints: {},
  researchAndSources: {},
});
const basis = (id: string, outcomes: string[], extra: Record<string, unknown> = {}) => ({ id, dataJson: intake(outcomes, extra) });
const pred = (o: Partial<SeedPredecessorRow> & { outcomes?: string[]; basisOutcomes?: string[] | null } = {}): SeedPredecessorRow => ({
  id: o.id ?? "P1",
  version: o.version ?? 1,
  status: o.status ?? "APPROVED",
  revision: o.revision ?? 1,
  contentJson: { ...intake(o.outcomes ?? ["A"]), adoptedRecommendations: [{ key: "old" }], clarificationAnswers: [{ q: "old" }] },
  basisBriefVersionId: o.basisBriefVersionId ?? "S1",
  basisDataJson: o.basisOutcomes === null ? null : intake(o.basisOutcomes ?? ["A"]),
});
const frozenOf = (p: SeedPredecessorRow | null) => (p ? predecessorEvidence(p) : null);

describe("fingerprints", () => {
  it("is key-order independent and domain separated", () => {
    expect(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(stableStringify({ a: [2, { c: 2, d: 1 }], b: 1 }));
    expect(contentSha256(["x"])).not.toBe(outcomesSha256(["x"]));
  });
});

describe("seedCanonicalDraft", () => {
  it("no predecessor: content is the analysed snapshot, not stale", () => {
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["N"]), currentPredecessor: null, frozenPredecessor: null });
    expect(readCanonicalOutcomes(r.contentJson)).toEqual(["N"]);
    expect(r.bornStale).toBe(false);
    expect(r.provenance.outcomes.decision).toBe("no_predecessor");
  });

  it("never seeds old adopted recommendations or clarification answers", () => {
    const p = pred();
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["A"]), currentPredecessor: p, frozenPredecessor: frozenOf(p) });
    expect(r.contentJson).not.toHaveProperty("adoptedRecommendations");
    expect(r.contentJson).not.toHaveProperty("clarificationAnswers");
  });

  it("Intake-owned fields come from the analysed snapshot, never from the older canonical content", () => {
    const p = pred({ outcomes: ["A"] });
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["A"], { title: "Renamed" }), currentPredecessor: p, frozenPredecessor: frozenOf(p) });
    expect((r.contentJson as { basics: { title: string } }).basics.title).toBe("Renamed");
  });

  it("three-way rule: brief unchanged since its basis -> adopt the new Setup outcomes", () => {
    const p = pred({ outcomes: ["A"], basisOutcomes: ["A"] });
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["C"]), currentPredecessor: p, frozenPredecessor: frozenOf(p) });
    expect(readCanonicalOutcomes(r.contentJson)).toEqual(["C"]);
    expect(r.provenance.outcomes.decision).toBe("adopt_setup");
  });

  it("three-way rule: Setup unchanged, Brief edited -> preserve the Brief outcomes", () => {
    const p = pred({ outcomes: ["B"], basisOutcomes: ["A"] });
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["A"]), currentPredecessor: p, frozenPredecessor: frozenOf(p) });
    expect(readCanonicalOutcomes(r.contentJson)).toEqual(["B"]);
    expect(r.provenance.outcomes.decision).toBe("preserve_brief");
  });

  it("three-way rule: both changed to the same value -> same_value, no conflict", () => {
    const p = pred({ outcomes: ["X"], basisOutcomes: ["A"] });
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["X"]), currentPredecessor: p, frozenPredecessor: frozenOf(p) });
    expect(r.provenance.outcomes.decision).toBe("same_value");
    expect(hasUnresolvedOutcomesConflict(r.provenance)).toBe(false);
  });

  it("three-way rule: both changed differently -> explicit unresolved conflict carrying both sides", () => {
    const p = pred({ outcomes: ["B"], basisOutcomes: ["A"] });
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["C"]), currentPredecessor: p, frozenPredecessor: frozenOf(p) });
    expect(r.provenance.outcomes.decision).toBe("conflict");
    expect(r.provenance.outcomes.conflict).toMatchObject({ reason: "BOTH_CHANGED", setupOutcomes: ["C"], briefOutcomes: ["B"] });
    expect(hasUnresolvedOutcomesConflict(r.provenance)).toBe(true);
  });

  it("missing predecessor basis is a conservative conflict, never a guess", () => {
    const p = pred({ outcomes: ["B"], basisOutcomes: null });
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["C"]), currentPredecessor: p, frozenPredecessor: frozenOf(p) });
    expect(r.provenance.outcomes.conflict?.reason).toBe("BASIS_MISSING");
  });

  it("a frozen predecessor that no longer matches (ABA safe: revision differs although content is equal) is born STALE", () => {
    const frozen = pred({ revision: 1 });
    const now = pred({ revision: 3 }); // content identical, revision moved
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["A"]), currentPredecessor: now, frozenPredecessor: frozenOf(frozen) });
    expect(r.bornStale).toBe(true);
    expect(r.provenance.outcomes.decision).toBe("predecessor_changed");
  });

  it("a predecessor that appeared after acceptance is born STALE; one that vanished too", () => {
    expect(seedCanonicalDraft({ analysedBasis: basis("S2", ["A"]), currentPredecessor: pred(), frozenPredecessor: null }).bornStale).toBe(true);
    expect(seedCanonicalDraft({ analysedBasis: basis("S2", ["A"]), currentPredecessor: null, frozenPredecessor: frozenOf(pred()) }).bornStale).toBe(true);
  });

  it("a legacy job with no frozen evidence is labelled unverified and never invents provenance", () => {
    const r = seedCanonicalDraft({ analysedBasis: basis("S2", ["A"]), currentPredecessor: pred(), frozenPredecessor: undefined });
    expect(r.provenance.predecessorCheck).toBe("unverified_legacy_job");
    expect(r.provenance.predecessor).toBeNull();
    expect(r.bornStale).toBe(false);
  });

  it("is deterministic: identical inputs give identical output (both publication paths)", () => {
    const p = pred({ outcomes: ["B"], basisOutcomes: ["A"] });
    const input = { analysedBasis: basis("S2", ["C"]), currentPredecessor: p, frozenPredecessor: frozenOf(p) };
    expect(stableStringify(seedCanonicalDraft(input))).toBe(stableStringify(seedCanonicalDraft(input)));
  });
});

describe("seedManualFork", () => {
  it("replaces only the outcomes path and keeps every other field of the confirmed content", () => {
    const p = pred({ outcomes: ["A"] });
    const r = seedManualFork({ confirmed: p, outcomes: ["A", "B"] });
    expect(readCanonicalOutcomes(r.contentJson)).toEqual(["A", "B"]);
    expect(r.contentJson).toHaveProperty("adoptedRecommendations");
    expect(r.provenance.source).toBe("manual_fork");
    expect(r.provenance.predecessor?.id).toBe("P1");
  });
});

describe("readFrozenSeedPredecessor", () => {
  it("distinguishes absent (legacy), explicit null and a parsed object", () => {
    expect(readFrozenSeedPredecessor({ stageInput: {} })).toBeUndefined();
    expect(readFrozenSeedPredecessor({ stageInput: { seedPredecessor: null } })).toBeNull();
    expect(readFrozenSeedPredecessor({ stageInput: { seedPredecessor: { nope: 1 } } })).toBeUndefined();
    expect(readFrozenSeedPredecessor({ stageInput: { seedPredecessor: predecessorEvidence(pred()) } })).toMatchObject({ id: "P1" });
  });
});
