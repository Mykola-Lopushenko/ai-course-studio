import { describe, expect, it } from "vitest";
import {
  evaluatePlanApproval,
  groupLowRiskReviewItemsBySlide,
} from "../src/lib/slides/reviewItems";
import { validateSlidePlans } from "../src/lib/slides/slidePlanValidator";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { assembleSlidePlans } from "../src/lib/slides/planner/slidePlanAssembler";
import { parseClaudeDraft } from "../src/lib/slides/planner/slidePlanDraftSchema";
import { buildSlidePlanPrompt } from "../src/lib/slides/planner/slidePlanPrompt";
import { createOfflineClaudeAdapter } from "../src/lib/slides/planner/offlineClaudeAdapter";
import { planOffline, type AcceptedPlan } from "../src/lib/slides/planner/offlinePlanningPipeline";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";
import { buildScenario } from "../src/lib/slides/experiments/mockClaudeResponses";
import { buildReviewPacket, experimentIdFor } from "../src/lib/slides/experiments/reviewPacket";
import {
  DECISIONS_FORMAT,
  loadOfflineDecisions,
} from "../src/lib/slides/experiments/reviewDecisionLoader";

const f = getFixture("synthetic-customer-support");
const index = buildSentenceIndex(f.script);
const V = f.script.scriptVersionId;
const AT = "2026-01-01T00:00:00.000Z";

async function accepted(name: "A" | "B"): Promise<AcceptedPlan> {
  const sc = buildScenario(name, index);
  const out = await planOffline({
    script: f.script,
    index,
    prompt: buildSlidePlanPrompt({ index, script: f.script }),
    adapter: createOfflineClaudeAdapter({ plan: sc.plan }),
  });
  if (!out.accepted) throw new Error("not accepted");
  return out.accepted;
}
const known = (a: AcceptedPlan) =>
  new Map(a.validation.reviewItems.map((r) => [r.id, r.fingerprint]));
const decision = (a: AcceptedPlan, i: number, d = "approved", reviewerId = "offline-tester") => {
  const r = a.validation.reviewItems[i]!;
  return {
    reviewItemId: r.id,
    fingerprint: r.fingerprint,
    decision: d,
    reviewerId,
    decidedAt: AT,
    scriptVersionId: V,
  };
};
const file = (decisions: unknown[], extra: Record<string, unknown> = {}) => ({
  format: DECISIONS_FORMAT,
  offlineSimulationOnly: true,
  decisions,
  ...extra,
});
const load = (a: AcceptedPlan, raw: unknown) =>
  loadOfflineDecisions(raw, { knownItems: known(a), scriptVersionId: V });
const approval = (a: AcceptedPlan, decisions: unknown[]) =>
  evaluatePlanApproval(validateSlidePlans(a.slides, f.script), decisions, { scriptVersionId: V });

describe("P3A review packet", () => {
  it("lists everything a reviewer must decide and is explicitly not evidence of review", async () => {
    const a = await accepted("B");
    const p = buildReviewPacket({
      experimentId: "exp-test",
      fixtureStatus: f.status,
      index,
      draft: a.draft,
      slides: a.slides,
      sourceMap: a.sourceMap,
      validation: a.validation,
    });
    expect(p.notEvidenceOfReview).toBe(true);
    expect(p.offlineSimulationOnly).toBe(true);
    expect(p.scriptVersionId).toBe(V);
    expect(p.scriptFingerprint).toBe(index.scriptFingerprint);
    expect(p.fixtureStatus).toBe("SYNTHETIC_TEST_FIXTURE_NOT_APPROVED_FOR_EXTERNAL_USE");
    expect(p.validationState).toBe("NEEDS_HUMAN_REVIEW");
    expect(p.slides).toHaveLength(6);
    expect(p.reviewItems).toHaveLength(a.validation.reviewItems.length);
    for (const it of p.reviewItems) {
      expect(/^[0-9a-f]{64}$/.test(it.fingerprint)).toBe(true);
      expect(it.reason.length).toBeGreaterThan(0);
    }
    const s2 = p.slides[1]!;
    expect(s2.title.exactExcerpts[0]).toBe("Habit one: be clear");
    const summaryEl = s2.elements.find((e) => e.provenance === "faithful-summary")!;
    expect(summaryEl.visibleText).toBe("Put the answer in the first sentence.");
    expect(summaryEl.exactExcerpts[0]!.startsWith("Put the answer or the next action")).toBe(true);
    expect(p.slides[4]!.relations[0]!.evidenceExcerpts.length).toBeGreaterThan(1);
  });

  it("grouping is presentation only: every item is still individually listed", async () => {
    const a = await accepted("B");
    const p = buildReviewPacket({
      experimentId: "exp-test",
      fixtureStatus: f.status,
      index,
      draft: a.draft,
      slides: a.slides,
      sourceMap: a.sourceMap,
      validation: a.validation,
    });
    expect(p.reviewGroups).toEqual(groupLowRiskReviewItemsBySlide(a.validation.reviewItems));
    const ids = new Set(p.reviewItems.map((r) => r.reviewItemId));
    for (const g of p.reviewGroups) for (const id of g.itemIds) expect(ids.has(id)).toBe(true);
    expect(p.reviewItems.length).toBeGreaterThan(0);
  });

  it("the decision template is invalid by construction and approves nothing", async () => {
    const a = await accepted("B");
    const p = buildReviewPacket({
      experimentId: "exp-test",
      fixtureStatus: f.status,
      index,
      draft: a.draft,
      slides: a.slides,
      sourceMap: a.sourceMap,
      validation: a.validation,
    });
    expect(p.decisionTemplate.decisions).toHaveLength(a.validation.reviewItems.length);
    const l = load(a, p.decisionTemplate);
    expect(l.decisions).toHaveLength(0);
    expect(l.stats.invalid).toBe(a.validation.reviewItems.length);
    expect(approval(a, l.decisions).status).toBe("PENDING_REVIEW");
  });

  it("experiment ids are deterministic and depend on fixture, scenario and prompt", () => {
    const base = { fixtureFingerprint: "a", scenario: "A", promptFingerprint: "p" };
    expect(experimentIdFor(base)).toBe(experimentIdFor({ ...base }));
    expect(experimentIdFor(base)).not.toBe(experimentIdFor({ ...base, scenario: "B" }));
    expect(experimentIdFor(base)).not.toBe(experimentIdFor({ ...base, promptFingerprint: "q" }));
  });
});

describe("P3A offline decision loader", () => {
  it("accepts complete, valid, current decisions and the real gate then approves", async () => {
    const a = await accepted("B");
    const all = a.validation.reviewItems.map((_, i) => decision(a, i));
    const l = load(a, file(all));
    expect(l.stats.accepted).toBe(all.length);
    expect(l.diagnostics.filter((d) => d.severity === "blocking")).toHaveLength(0);
    const ev = approval(a, l.decisions);
    expect(ev.status).toBe("APPROVED");
    expect(ev.approvable).toBe(true);
  });

  it("a partial set of decisions leaves the plan pending", async () => {
    const a = await accepted("B");
    const l = load(a, file([decision(a, 0)]));
    const ev = approval(a, l.decisions);
    expect(ev.status).toBe("PENDING_REVIEW");
    expect(ev.openReviewItemIds.length).toBe(a.validation.reviewItems.length - 1);
  });

  it("one rejection keeps the plan from being approvable", async () => {
    const a = await accepted("B");
    const all = a.validation.reviewItems.map((_, i) =>
      decision(a, i, i === 0 ? "rejected" : "approved"),
    );
    const ev = approval(a, load(a, file(all)).decisions);
    expect(ev.approvable).toBe(false);
    expect(ev.rejectedReviewItemIds).toHaveLength(1);
  });

  it("requires the offline marker and the exact format", async () => {
    const a = await accepted("B");
    const noMarker = { format: DECISIONS_FORMAT, decisions: [decision(a, 0)] };
    const r1 = load(a, noMarker);
    expect(r1.decisions).toHaveLength(0);
    expect(r1.diagnostics[0]!.code).toBe("decisions-not-offline-marked");
    const r2 = load(a, { ...file([decision(a, 0)]), format: "other" });
    expect(r2.diagnostics[0]!.code).toBe("decisions-format");
    for (const raw of [null, [], "x", 5]) expect(load(a, raw).decisions).toHaveLength(0);
  });

  it("rejects blank reviewer ids, bad values, extra keys and non-date times", async () => {
    const a = await accepted("B");
    const bad = [
      decision(a, 0, "approved", "   "),
      decision(a, 1, "maybe"),
      { ...decision(a, 2), extra: true },
      { ...decision(a, 3), decidedAt: "yesterday" },
    ];
    const l = load(a, file(bad));
    expect(l.decisions).toHaveLength(0);
    expect(l.stats.invalid).toBe(4);
  });

  it("reports unknown items and group-level decisions", async () => {
    const a = await accepted("B");
    const ghost = { ...decision(a, 0), reviewItemId: "no-such-item" };
    const grouped = { groupId: "g", itemIds: ["x"], decision: "approved" };
    const l = load(a, file([ghost, grouped]));
    const codes = l.diagnostics.map((d) => d.code);
    expect(codes).toContain("decision-unknown-item");
    expect(codes).toContain("decision-group-level-rejected");
    expect(l.decisions).toHaveLength(0);
  });

  it("drops inconsistent duplicates but tolerates identical ones", async () => {
    const a = await accepted("B");
    const l = load(a, file([decision(a, 0, "approved"), decision(a, 0, "rejected")]));
    expect(l.stats.conflicting).toBe(1);
    expect(l.decisions).toHaveLength(0);
    const same = load(a, file([decision(a, 0), decision(a, 0)]));
    expect(same.decisions).toHaveLength(1);
  });

  it("stale fingerprints and foreign script versions never count towards approval", async () => {
    const a = await accepted("B");
    const stale = a.validation.reviewItems.map((_, i) => ({
      ...decision(a, i),
      fingerprint: "0".repeat(64),
    }));
    const l = load(a, file(stale));
    expect(l.diagnostics.some((d) => d.severity === "warning")).toBe(true);
    const ev = approval(a, l.decisions);
    expect(ev.approvable).toBe(false);
    const foreign = a.validation.reviewItems.map((_, i) => ({
      ...decision(a, i),
      scriptVersionId: "some-other-version",
    }));
    expect(approval(a, load(a, file(foreign)).decisions).approvable).toBe(false);
  });

  it("a decision file cannot override a REAL P1 FAIL (assembled from Case D)", async () => {
    const draft = buildScenario("D", index);
    const parsed = parseClaudeDraft(draft.plan);
    if (!parsed.ok) throw new Error("draft should parse");
    const asm = assembleSlidePlans({ script: f.script, index, draft: parsed.draft });
    if (!asm.ok) throw new Error("draft should assemble");
    const real = validateSlidePlans(asm.slides, f.script);
    expect(real.state).toBe("FAIL");
    const b = await accepted("B");
    const decisions = b.validation.reviewItems.map((_, i) => decision(b, i));
    const ev = evaluatePlanApproval(real, decisions, { scriptVersionId: V });
    expect(ev.status).toBe("BLOCKED_FAIL");
    expect(ev.approvable).toBe(false);
  });
});
