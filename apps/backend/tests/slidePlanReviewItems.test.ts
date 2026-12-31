import { describe, expect, it } from "vitest";
import {
  mockApprovedScript,
  mockPlanCaseA,
  mockPlanCaseB,
  mockPlanCaseC,
} from "../src/lib/slides/mockSlidePlanner";
import { validateSlidePlans } from "../src/lib/slides/slidePlanValidator";
import {
  canonicalJson,
  evaluatePlanApproval,
  groupLowRiskReviewItemsBySlide,
  reviewFingerprint,
  sha256Hex,
} from "../src/lib/slides/reviewItems";

const validate = (slides: unknown) => validateSlidePlans(slides, mockApprovedScript());
const decide = (
  item: { id: string; fingerprint: string },
  extra: Record<string, unknown> = {},
) => ({
  reviewItemId: item.id,
  fingerprint: item.fingerprint,
  decision: "approved",
  reviewerId: "user-1",
  decidedAt: "2026-01-01T00:00:00.000Z",
  scriptVersionId: "script-v1",
  ...extra,
});
const ctx = { scriptVersionId: "script-v1" };

describe("review items", () => {
  it("have stable unique ids, fingerprints and required fields", () => {
    const r = validate(mockPlanCaseB());
    expect(new Set(r.reviewItems.map((i) => i.id)).size).toBe(r.reviewItems.length);
    for (const i of r.reviewItems) {
      expect(i.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(i.slideId).toBeTruthy();
      expect(i.reason).toBeTruthy();
      expect(i.suggestedAction).toBeTruthy();
    }
    expect(JSON.stringify(validate(mockPlanCaseB()).reviewItems)).toBe(
      JSON.stringify(r.reviewItems),
    );
  });
  it("fingerprints carry no timestamps and change with content, source, endpoints and script version", () => {
    const base = validate(mockPlanCaseB()).reviewItems;
    expect(JSON.stringify(base)).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    const s = mockPlanCaseB();
    s[1]!.plan!.elements.find((e) => e.id === "s1")!.text = "Start with some bullet points";
    const changed = validate(s).reviewItems.find(
      (i) => i.elementIds.includes("s1") && i.slideId === "slide-2",
    )!;
    expect(changed.fingerprint).not.toBe(
      base.find((i) => i.elementIds.includes("s1") && i.slideId === "slide-2")!.fingerprint,
    );
    const s2 = mockPlanCaseB();
    s2[1]!.plan!.relations![0]!.to = "co";
    const rel = validate(s2).reviewItems.find(
      (i) => i.relationIds?.includes("r1") && i.slideId === "slide-2",
    )!;
    expect(rel.fingerprint).not.toBe(
      base.find((i) => i.relationIds?.includes("r1") && i.slideId === "slide-2")!.fingerprint,
    );
    const other = validateSlidePlans(
      mockPlanCaseB().map((x) => ({
        ...x,
        mapping: { ...x.mapping, scriptVersionId: "script-v2" },
        plan: { ...x.plan!, scriptVersionId: "script-v2" },
      })),
      { ...mockApprovedScript(), scriptVersionId: "script-v2" },
    ).reviewItems;
    expect(other[0]!.fingerprint).not.toBe(base[0]!.fingerprint);
  });
  it("a changed source text changes the fingerprint", () => {
    const script2 = mockApprovedScript();
    script2.sections[1]!.content =
      script2.sections[1]!.content.replace("Teams often", "Teams sometimes").replace(
        "Teams sometimes reuse the best drafts as templates.",
        "Teams often reuse the best drafts as templates.",
      ) + " ";
    const a = validate(mockPlanCaseB()).reviewItems[0]!;
    const b = validateSlidePlans(mockPlanCaseB(), script2).reviewItems[0]!;
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
  it("low-risk grouping is presentation only and keeps every individual item", () => {
    const r = validate(mockPlanCaseA());
    const grouped = r.reviewGroups.flatMap((g) => g.itemIds);
    expect(grouped.length).toBe(r.reviewItems.filter((i) => i.severity === "low").length);
    expect(r.reviewItems).toHaveLength(8);
    expect(groupLowRiskReviewItemsBySlide(r.reviewItems)).toEqual(r.reviewGroups);
  });
  it("helpers are deterministic", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(
      canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }),
    );
    expect(sha256Hex("x")).toBe(sha256Hex("x"));
    expect(reviewFingerprint).toBeTypeOf("function");
  });
});

describe("approval evaluation (pure, not wired to any endpoint)", () => {
  it("FAIL is never overridden, even with decisions for everything", () => {
    const bad = mockPlanCaseA();
    bad[1]!.plan!.scriptVersionId = "x";
    const r = validate(bad);
    const ev = evaluatePlanApproval(
      r,
      r.reviewItems.map((i) => decide(i)),
      ctx,
    );
    expect(ev.status).toBe("BLOCKED_FAIL");
    expect(ev.approvable).toBe(false);
  });
  it("INCONCLUSIVE is not approval", () => {
    const r = validate([]);
    expect(evaluatePlanApproval(r, [], ctx).status).toBe("BLOCKED_INCONCLUSIVE");
  });
  it("approves only when every item has a valid current attributable decision", () => {
    const r = validate(mockPlanCaseA());
    expect(evaluatePlanApproval(r, [], ctx).status).toBe("PENDING_REVIEW");
    const partial = evaluatePlanApproval(
      r,
      r.reviewItems.slice(1).map((i) => decide(i)),
      ctx,
    );
    expect(partial.status).toBe("PENDING_REVIEW");
    expect(partial.openReviewItemIds).toHaveLength(1);
    expect(
      evaluatePlanApproval(
        r,
        r.reviewItems.map((i) => decide(i)),
        ctx,
      ).approvable,
    ).toBe(true);
  });
  it("there is no global override: a single blanket decision does not approve", () => {
    const r = validate(mockPlanCaseA());
    const ev = evaluatePlanApproval(
      r,
      [
        { ...decide(r.reviewItems[0]!), reviewItemId: "*" },
        { all: true, decision: "approved" },
      ],
      ctx,
    );
    expect(ev.approvable).toBe(false);
    expect(ev.invalidDecisionCount).toBeGreaterThan(0);
  });
  it("a rejected item blocks; the latest decision wins", () => {
    const r = validate(mockPlanCaseA());
    const all = r.reviewItems.map((i) => decide(i));
    const rejected = [
      ...all,
      decide(r.reviewItems[0]!, { decision: "rejected", decidedAt: "2026-02-01T00:00:00.000Z" }),
    ];
    expect(evaluatePlanApproval(r, rejected, ctx).rejectedReviewItemIds).toHaveLength(1);
    const reapproved = [
      ...rejected,
      decide(r.reviewItems[0]!, { decidedAt: "2026-03-01T00:00:00.000Z" }),
    ];
    expect(evaluatePlanApproval(r, reapproved, ctx).approvable).toBe(true);
  });
  it("approval is invalidated when content or script version changes", () => {
    const r1 = validate(mockPlanCaseB());
    const decisions = r1.reviewItems.map((i) => decide(i));
    const edited = mockPlanCaseB();
    edited[1]!.plan!.elements.find((e) => e.id === "s1")!.text = "Start with some bullet points";
    const r2 = validate(edited);
    const ev = evaluatePlanApproval(r2, decisions, ctx);
    expect(ev.approvable).toBe(false);
    expect(ev.staleDecisionItemIds.length).toBeGreaterThan(0);
    expect(
      evaluatePlanApproval(
        r1,
        decisions.map((d) => ({ ...d, scriptVersionId: "script-v0" })),
        ctx,
      ).approvable,
    ).toBe(false);
  });
  it("ignores unattributable or forged decisions", () => {
    const r = validate(mockPlanCaseA());
    const noReviewer = r.reviewItems.map((i) => decide(i, { reviewerId: "" }));
    expect(evaluatePlanApproval(r, noReviewer, ctx).approvable).toBe(false);
    const forged = r.reviewItems.map((i) => decide(i, { override: true }));
    expect(evaluatePlanApproval(r, forged, ctx).approvable).toBe(false);
  });
});

describe("approval evaluator rejects inconsistent results (F4)", () => {
  const real = () => validate(mockPlanCaseA());
  const approveAll = (r: ReturnType<typeof real>) => r.reviewItems.map((i) => decide(i));
  it("NEEDS_HUMAN_REVIEW with no review items is never approved", () => {
    const ev = evaluatePlanApproval({ state: "NEEDS_HUMAN_REVIEW", reviewItems: [] }, [], ctx);
    expect(ev.status).toBe("BLOCKED_INCONSISTENT");
    expect(ev.approvable).toBe(false);
  });
  it("PASS with review items is inconsistent", () => {
    const r = real();
    const ev = evaluatePlanApproval(
      { state: "PASS", reviewItems: r.reviewItems },
      approveAll(r),
      ctx,
    );
    expect(ev.status).toBe("BLOCKED_INCONSISTENT");
  });
  it("unknown state, missing/non-array items, malformed items and duplicate ids are inconsistent", () => {
    const r = real();
    const bad: unknown[] = [
      { state: "APPROVED", reviewItems: r.reviewItems },
      { state: "NEEDS_HUMAN_REVIEW" },
      { state: "NEEDS_HUMAN_REVIEW", reviewItems: "x" },
      { state: "NEEDS_HUMAN_REVIEW", reviewItems: [{ id: "x" }] },
      { state: "NEEDS_HUMAN_REVIEW", reviewItems: [r.reviewItems[0], r.reviewItems[0]] },
      { state: "NEEDS_HUMAN_REVIEW", reviewItems: [{ ...r.reviewItems[0], fingerprint: "zz" }] },
    ];
    for (const b of bad) {
      const ev = evaluatePlanApproval(b as never, approveAll(r), ctx);
      expect(ev.approvable, JSON.stringify(b).slice(0, 80)).toBe(false);
      expect(ev.status).toBe("BLOCKED_INCONSISTENT");
    }
  });
  it("an empty script version context is inconsistent", () => {
    const r = real();
    expect(evaluatePlanApproval(r, approveAll(r), { scriptVersionId: "  " }).status).toBe(
      "BLOCKED_INCONSISTENT",
    );
  });
  it("FAIL and INCONCLUSIVE still win over everything, even with an empty item list", () => {
    expect(evaluatePlanApproval({ state: "FAIL", reviewItems: [] }, [], ctx).status).toBe(
      "BLOCKED_FAIL",
    );
    expect(evaluatePlanApproval({ state: "INCONCLUSIVE", reviewItems: [] }, [], ctx).status).toBe(
      "BLOCKED_INCONCLUSIVE",
    );
  });
  it("every genuine validator result (Case A, B and all Case C) is consistent, never mis-flagged", () => {
    for (const slides of [
      mockPlanCaseA(),
      mockPlanCaseB(),
      ...mockPlanCaseC().map((c) => c.slides),
    ]) {
      const r = validate(slides);
      const ev = evaluatePlanApproval(r, approveAll(r), ctx);
      expect(ev.status === "BLOCKED_INCONSISTENT", `${r.state}`).toBe(false);
    }
  });
  it("genuine results with valid current decisions still approve; whitespace-padded reviewer ids still count once trimmed", () => {
    const r = real();
    expect(
      evaluatePlanApproval(
        r,
        r.reviewItems.map((i) => decide(i, { reviewerId: "  user-1 " })),
        ctx,
      ).approvable,
    ).toBe(true);
    expect(
      evaluatePlanApproval(
        r,
        r.reviewItems.map((i) => decide(i, { reviewerId: "   " })),
        ctx,
      ).approvable,
    ).toBe(false);
  });
});
