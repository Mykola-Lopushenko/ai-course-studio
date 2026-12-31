import { describe, expect, it } from "vitest";
import type { Slide } from "@ai-course-builder/shared";
import {
  mockApprovedScript,
  mockPlanCaseA,
  mockPlanCaseB,
} from "../src/lib/slides/mockSlidePlanner";
import {
  analyzeSummary,
  numbersIn,
  userAdditionTextHash,
  validateSlidePlans,
} from "../src/lib/slides/slidePlanValidator";

const script = mockApprovedScript;
const run = (slides: unknown, opts = {}) => validateSlidePlans(slides, script(), opts);
const plan = (s: Slide[], n: number) => s[n - 1]!.plan!;
const el = (s: Slide[], n: number, id: string) => plan(s, n).elements.find((e) => e.id === id)!;
const checks = (r: ReturnType<typeof run>, state?: string) =>
  r.items.filter((i) => !state || i.state === state).map((i) => i.check);

describe("exact quotes", () => {
  it("passes when text equals a unique substring", () => {
    expect(checks(run(mockPlanCaseA()))).toContain("exact-quote");
  });
  it("fails when text differs from its quote", () => {
    const s = mockPlanCaseA();
    el(s, 2, "s1").text = "a few bullet points!";
    expect(checks(run(s), "FAIL")).toContain("exact-mismatch");
  });
  it("fails an exact quote with two sources", () => {
    const s = mockPlanCaseA();
    el(s, 2, "s1").sources!.push({ sectionId: "card-2", quote: "in seconds" });
    expect(checks(run(s), "FAIL")).toContain("exact-mismatch");
  });
});

describe("summaries", () => {
  it("analyzeSummary flags new numbers (with number-word normalisation)", () => {
    expect(analyzeSummary("Cuts time by 80%", "turn bullets into email").hardFail.join()).toContain(
      "80",
    );
    expect(analyzeSummary("Three examples", "two or three examples").hardFail).toHaveLength(0);
    expect(analyzeSummary("3 examples", "three examples").hardFail).toHaveLength(0);
    expect([...numbersIn("three and 4%")].sort()).toEqual(["3", "4"]);
  });
  it("flags strengthening, negation, new entities and low overlap as high risk", () => {
    expect(
      analyzeSummary("Messages always stay on brand", "This keeps every message on brand.").highRisk
        .length,
    ).toBeGreaterThan(0);
    expect(
      analyzeSummary("Do not reuse drafts", "Teams often reuse drafts").highRisk.join(),
    ).toContain("negation");
    expect(
      analyzeSummary("Teams use Salesforce drafts", "Teams reuse drafts").highRisk.join(),
    ).toContain("Salesforce");
  });
  it("never lets a summary pass without review", () => {
    const r = run(mockPlanCaseB());
    expect(r.state).toBe("NEEDS_HUMAN_REVIEW");
    expect(
      r.items.filter((i) => i.layer === "summaries").every((i) => i.state === "NEEDS_HUMAN_REVIEW"),
    ).toBe(true);
  });
  it("an unrelated summary fails", () => {
    const s = mockPlanCaseB();
    el(s, 2, "s1").text = "Quarterly revenue targets";
    expect(run(s).state).toBe("FAIL");
  });
});

describe("user additions and provider text", () => {
  const mk = () => {
    const s = mockPlanCaseA();
    plan(s, 2).elements.push({
      id: "ua",
      type: "callout",
      text: "Proofread first.",
      provenance: "user-approved-addition",
    });
    return s;
  };
  it("fails without an application approval record", () => {
    expect(checks(run(mk()), "FAIL")).toContain("user-addition-unapproved");
  });
  it("passes only with a matching trusted record for slide, element and exact text hash", () => {
    const rec = {
      slideId: "slide-2",
      elementId: "ua",
      textHash: userAdditionTextHash("Proofread first."),
      approvedBy: "u1",
      approvedAt: "2026-01-01T00:00:00Z",
    };
    expect(
      run(mk(), { trustedUserAdditionApprovals: [rec] }).items.some(
        (i) => i.check === "user-addition" && i.state === "PASS",
      ),
    ).toBe(true);
    expect(
      checks(
        run(mk(), {
          trustedUserAdditionApprovals: [{ ...rec, textHash: userAdditionTextHash("Other") }],
        }),
        "FAIL",
      ),
    ).toContain("user-addition-unapproved");
    expect(
      checks(run(mk(), { trustedUserAdditionApprovals: [{ ...rec, elementId: "other" }] }), "FAIL"),
    ).toContain("user-addition-unapproved");
  });
  it("provider-generated additions always fail", () => {
    const s = mockPlanCaseA();
    plan(s, 2).elements.push({
      id: "pg",
      type: "callout",
      text: "Extra",
      provenance: "provider-generated-addition",
    });
    expect(checks(run(s), "FAIL")).toContain("provider-addition");
  });
});

describe("relationships", () => {
  it("sequence with support is low-risk review; without support it is medium", () => {
    const r = run(mockPlanCaseA());
    expect(
      r.reviewItems.filter((i) => i.category === "relation").every((i) => i.severity === "low"),
    ).toBe(true);
    const s = mockPlanCaseA();
    delete plan(s, 2).relations![0]!.support;
    const r2 = run(s);
    expect(
      r2.reviewItems.find((i) => i.relationIds?.includes("r1") && i.slideId === "slide-2")
        ?.severity,
    ).toBe("medium");
  });
  it("cause needs support and is always high risk; contrast likewise", () => {
    for (const type of ["cause", "contrast"] as const) {
      const s = mockPlanCaseA();
      plan(s, 2).relations!.push({ id: "x", type, from: "s1", to: "s3" });
      expect(checks(run(s), "FAIL")).toContain(`relation-${type}`);
      plan(s, 2).relations![2]!.support = [
        { sectionId: "card-2", quote: "bullet points into a clear" },
      ];
      const r = run(s);
      expect(r.reviewItems.find((i) => i.relationIds?.includes("x"))?.severity).toBe("high");
    }
  });
  it("support quote that does not resolve fails", () => {
    const s = mockPlanCaseA();
    plan(s, 2).relations![0]!.support = [{ sectionId: "card-2", quote: "nonexistent text" }];
    expect(checks(run(s), "FAIL")).toContain("relation-support-missing");
  });
  it("grouping and none claim nothing; juxtaposition is low-risk review", () => {
    const s = mockPlanCaseA();
    plan(s, 2).relations!.push({ id: "g", type: "grouping", from: "s1", to: "s2" });
    const r = run(s);
    expect(r.reviewItems.some((i) => i.relationIds?.includes("g"))).toBe(false);
    expect(
      r.reviewItems.find((i) => i.slideId === "slide-3" && i.relationIds?.includes("r1"))?.severity,
    ).toBe("low");
  });
  it("duplicates, contradictions, cycles and decorative endpoints fail", () => {
    let s = mockPlanCaseA();
    plan(s, 2).relations!.push({ id: "dup", type: "sequence", from: "s1", to: "s2" });
    expect(checks(run(s), "FAIL")).toContain("relation-duplicate");
    s = mockPlanCaseA();
    plan(s, 2).relations!.push({ id: "rev", type: "sequence", from: "s2", to: "s1" });
    expect(checks(run(s), "FAIL")).toContain("relation-contradiction");
    s = mockPlanCaseA();
    plan(s, 2).relations!.push({ id: "cyc", type: "sequence", from: "s3", to: "s1" });
    expect(checks(run(s), "FAIL")).toEqual(expect.arrayContaining(["relation-cycle"]));
    s = mockPlanCaseA();
    plan(s, 2).relations!.push({ id: "dec", type: "sequence", from: "d1", to: "s1" });
    expect(checks(run(s), "FAIL")).toContain("relation-decorative-endpoint");
  });
  it("relations are never auto-approved: every relation yields its own review item", () => {
    const r = run(mockPlanCaseA());
    const rel = r.reviewItems.filter((i) => i.category === "relation");
    expect(new Set(rel.map((i) => i.id)).size).toBe(rel.length);
    expect(rel.every((i) => i.relationIds && i.relationIds.length === 1)).toBe(true);
  });
});

describe("narration", () => {
  it("allows a slide without narration (title slide)", () => {
    expect(plan(mockPlanCaseA(), 1).narration).toBeUndefined();
    expect(checks(run(mockPlanCaseA()), "FAIL")).toHaveLength(0);
  });
  it("fails on a gap, on duplicate narration, and on narrating an empty section body", () => {
    let s = mockPlanCaseA();
    delete plan(s, 3).narration;
    expect(checks(run(s), "FAIL")).toContain("narration-gap");
    s = mockPlanCaseA();
    plan(s, 4).narration!.push({ sectionId: "card-3", mode: "section-body" });
    expect(checks(run(s), "FAIL")).toContain("narration-duplicate");
    s = mockPlanCaseA();
    plan(s, 1).narration = [{ sectionId: "card-1", mode: "section-body" }];
    expect(checks(run(s), "FAIL")).toContain("narration-empty-section");
  });
  it("declared reuse becomes a medium review item; unused reuse only warns", () => {
    let s = mockPlanCaseA();
    plan(s, 4).narration!.push({ sectionId: "card-3", mode: "section-body", reuse: true });
    const r = run(s);
    expect(checks(r, "FAIL")).toHaveLength(0);
    expect(
      r.reviewItems.some((i) => i.category === "narration-reuse" && i.severity === "medium"),
    ).toBe(true);
    s = mockPlanCaseA();
    plan(s, 3).narration![0]!.reuse = true;
    expect(run(s).warnings.some((w) => w.check === "narration-reuse-unused")).toBe(true);
  });
  it("quote-mode narration resolves; partial coverage leaves a gap", () => {
    const s = mockPlanCaseA();
    plan(s, 3).narration = [
      {
        sectionId: "card-3",
        mode: "quote",
        quote: "Customers notice when messages sound different from person to person.",
      },
    ];
    const r = run(s);
    expect(checks(r, "FAIL")).toContain("narration-gap");
    expect(r.resolved["slide-3"]!.narration[0]!.status).toBe("unique");
  });
  it("out-of-order narration is a low-risk review item", () => {
    const s = mockPlanCaseA();
    const a = plan(s, 3).narration,
      b = plan(s, 4).narration;
    plan(s, 3).narration = b!.map((n) => ({ ...n, sectionId: "card-4" }));
    plan(s, 4).narration = a!.map((n) => ({ ...n, sectionId: "card-3" }));
    expect(run(s).reviewItems.some((i) => i.category === "narration-order")).toBe(true);
  });
});

describe("repetition, order and density", () => {
  it("duplicate visible text fails unless allowRepeat (then review)", () => {
    const s = mockPlanCaseA();
    plan(s, 3).elements.push({
      id: "dupe",
      type: "card",
      text: "This keeps every message on brand.",
      provenance: "exact-quote",
      sources: [{ sectionId: "card-3", quote: "This keeps every message on brand." }],
    });
    expect(checks(run(s), "FAIL")).toContain("repeated-text");
    el(s, 3, "dupe").allowRepeat = true;
    const r = run(s);
    expect(r.reviewItems.some((i) => i.category === "repetition")).toBe(true);
  });
  it("duplicate readingOrder fails", () => {
    const s = mockPlanCaseA();
    el(s, 2, "s2").readingOrder = 1;
    expect(checks(run(s), "FAIL")).toContain("reading-order-duplicate");
  });
  it("density is a warning by default and FAIL only when declared blocking", () => {
    const r = run(mockPlanCaseA(), { limits: { maxWordsPerSlide: 5 } });
    expect(r.warnings.some((w) => w.check === "density-words")).toBe(true);
    expect(r.state).toBe("NEEDS_HUMAN_REVIEW");
    expect(
      run(mockPlanCaseA(), { limits: { maxWordsPerSlide: 5 }, densityBlocking: true }).state,
    ).toBe("FAIL");
  });
});

describe("validation state", () => {
  it("precedence FAIL > INCONCLUSIVE > NEEDS_HUMAN_REVIEW > PASS", () => {
    const fail = run(
      mockPlanCaseA().map((s, i) =>
        i === 1 ? { ...s, plan: { ...s.plan!, scriptVersionId: "x" } } : s,
      ),
    );
    expect(fail.state).toBe("FAIL");
    const mixed = mockPlanCaseA();
    delete (mixed[3] as { plan?: unknown }).plan;
    expect(run(mixed).state).toBe("INCONCLUSIVE");
    const mixedAndBad = mockPlanCaseA();
    delete (mixedAndBad[3] as { plan?: unknown }).plan;
    el(mixedAndBad, 2, "s1").text = "wrong";
    expect(run(mixedAndBad).state).toBe("FAIL");
    expect(run(mockPlanCaseA()).state).toBe("NEEDS_HUMAN_REVIEW");
  });
  it("PASS is reachable when nothing needs review", () => {
    const s = mockPlanCaseA().slice(0, 1);
    s[0]!.plan!.narration = undefined;
    const r = run(s, { requireFullNarrationCoverage: false });
    expect(r.reviewItems).toHaveLength(0);
    expect(r.state).toBe("PASS");
  });
  it("INCONCLUSIVE for invalid script, no slides, legacy-only decks, and internal errors", () => {
    expect(validateSlidePlans(mockPlanCaseA(), { scriptVersionId: "", sections: [] }).state).toBe(
      "INCONCLUSIVE",
    );
    expect(run([]).state).toBe("INCONCLUSIVE");
    expect(run("nope").state).toBe("INCONCLUSIVE");
    const legacy = [
      {
        id: "l",
        order: 1,
        title: "t",
        mapping: { scriptVersionId: "script-v1", scriptSectionId: "card-2" },
      },
    ];
    expect(run(legacy).state).toBe("INCONCLUSIVE");
    const hostile = [
      {
        get id(): string {
          throw new Error("boom");
        },
      },
    ];
    expect(run(hostile).state).toBe("INCONCLUSIVE");
  });
  it("wrong mapping version / unknown mapping section fail", () => {
    const s = mockPlanCaseA();
    s[1]!.mapping.scriptVersionId = "old";
    s[2]!.mapping.scriptSectionId = "card-77";
    const c = checks(run(s), "FAIL");
    expect(c).toContain("mapping-script-version");
    expect(c).toContain("mapping-section");
  });
  it("rejects non-sequential slide orders and duplicate slide ids", () => {
    const s = mockPlanCaseA();
    s[2]!.order = 9;
    expect(checks(run(s), "FAIL")).toContain("slide-order");
    const t = mockPlanCaseA();
    t[2]!.id = t[1]!.id;
    expect(checks(run(t), "FAIL")).toContain("duplicate-slide-id");
  });
});

describe("regression / purity", () => {
  it("does not mutate its input and is deterministic", () => {
    const s = mockPlanCaseB();
    const before = JSON.stringify(s);
    const a = run(s),
      b = run(s);
    expect(JSON.stringify(s)).toBe(before);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
  it("messages do not leak whole script sections", () => {
    const s = mockPlanCaseA();
    el(s, 2, "s1").text = "wrong";
    const all = run(s)
      .items.map((i) => i.message)
      .join(" ");
    expect(all).not.toContain(
      "An AI assistant can turn a few bullet points into a clear, friendly email in seconds. You still review",
    );
  });
  it("resolved spans are application-computed and present for exact elements", () => {
    const r = run(mockPlanCaseA());
    expect(r.resolved["slide-2"]!.elements["s1"]![0]!.status).toBe("unique");
  });
  it("legacy slides without a plan still parse through the shared schema (no behaviour change)", () => {
    expect(
      validateSlidePlans(
        [
          {
            id: "l",
            order: 1,
            title: "t",
            mapping: { scriptVersionId: "script-v1", scriptSectionId: "card-2" },
          },
        ],
        script(),
      ).stats.legacySlides,
    ).toBe(1);
  });
});
