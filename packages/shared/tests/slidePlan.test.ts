import { describe, expect, it } from "vitest";
import {
  planReviewDecisionSchema,
  slidePlanSchema,
  slideSchema,
  slideDeckAiOutputSchema,
} from "../src";

const validPlan = () => ({
  planVersion: "2.0" as const,
  scriptVersionId: "v1",
  layoutIntent: "process-flow",
  title: {
    text: "Hello",
    provenance: "exact-quote" as const,
    sources: [{ sectionId: "s1", quote: "Hello" }],
  },
  elements: [
    {
      id: "a",
      type: "process-step" as const,
      text: "One",
      provenance: "exact-quote" as const,
      sources: [{ sectionId: "s1", quote: "One" }],
    },
    {
      id: "b",
      type: "process-step" as const,
      text: "Two",
      provenance: "faithful-summary" as const,
      sources: [{ sectionId: "s1", quote: "Two" }],
    },
    {
      id: "d",
      type: "decorative-shape" as const,
      provenance: "decorative-non-text" as const,
      shape: "circle",
    },
  ],
  relations: [{ id: "r1", type: "sequence" as const, from: "a", to: "b" }],
  narration: [{ sectionId: "s1", mode: "section-body" as const }],
  speakerNotes: { mode: "approved-script-excerpt" as const },
});
const legacySlide = () => ({
  id: "x1",
  order: 1,
  title: "Intro",
  bullets: ["a"],
  mapping: { scriptVersionId: "v1", scriptSectionId: "s1" },
});
const codes = (r: ReturnType<typeof slidePlanSchema.safeParse>) =>
  r.success
    ? []
    : r.error.issues.map((i) =>
        i.code === "custom" ? (i.params as { code?: string })?.code : i.code,
      );

describe("slide plan schema", () => {
  it("accepts a valid plan", () => {
    expect(slidePlanSchema.safeParse(validPlan()).success).toBe(true);
  });
  it("legacy v1 slides (no plan) parse unchanged and gain no plan key", () => {
    const p = slideSchema.parse(legacySlide());
    expect(p).toEqual(legacySlide());
    expect("plan" in p).toBe(false);
  });
  it("a plan survives slide parsing and a JSON round-trip exactly", () => {
    const s = { ...legacySlide(), plan: validPlan() };
    const parsed = slideSchema.parse(s);
    expect(parsed.plan).toEqual(validPlan());
    expect(slideSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });
  it("a deck mixing legacy and plan slides parses", () => {
    expect(
      slideDeckAiOutputSchema.safeParse({
        slides: [legacySlide(), { ...legacySlide(), id: "x2", order: 2, plan: validPlan() }],
      }).success,
    ).toBe(true);
  });
  it("rejects unknown keys at every level (strict)", () => {
    expect(slidePlanSchema.safeParse({ ...validPlan(), extra: 1 }).success).toBe(false);
    const p = validPlan();
    (p.elements[0] as Record<string, unknown>).startOffset = 4;
    expect(slidePlanSchema.safeParse(p).success).toBe(false);
    const q = validPlan();
    (q.title.sources[0] as Record<string, unknown>).endOffset = 4;
    expect(slidePlanSchema.safeParse(q).success).toBe(false);
  });
  it("rejects planner-forged validation, approval and resolved data", () => {
    for (const key of ["validation", "approval", "resolved", "reviewDecisions"]) {
      expect(slidePlanSchema.safeParse({ ...validPlan(), [key]: { state: "PASS" } }).success).toBe(
        false,
      );
    }
  });
  it("rejects invalid provenance and plan version", () => {
    const p = validPlan();
    (p.elements[0] as { provenance: string }).provenance = "trust-me";
    expect(slidePlanSchema.safeParse(p).success).toBe(false);
    expect(slidePlanSchema.safeParse({ ...validPlan(), planVersion: "1.0" }).success).toBe(false);
  });
  it("rejects duplicate element ids and relation ids", () => {
    const p = validPlan();
    p.elements.push({ ...p.elements[0]! });
    expect(codes(slidePlanSchema.safeParse(p))).toContain("duplicate-element-id");
    const q = validPlan();
    q.relations.push({ ...q.relations[0]! });
    expect(codes(slidePlanSchema.safeParse(q))).toContain("duplicate-relation-id");
  });
  it("rejects relation endpoints that do not exist and self relations", () => {
    const p = validPlan();
    p.relations = [{ id: "r1", type: "sequence", from: "a", to: "zzz" }];
    expect(codes(slidePlanSchema.safeParse(p))).toContain("relation-endpoint-missing");
    const q = validPlan();
    q.relations = [{ id: "r1", type: "sequence", from: "a", to: "a" }];
    expect(codes(slidePlanSchema.safeParse(q))).toContain("relation-self");
  });
  it("rejects bad source refs (empty quote, missing section id)", () => {
    const p = validPlan();
    (p.elements[0] as { sources: unknown[] }).sources = [{ sectionId: "s1", quote: "" }];
    expect(slidePlanSchema.safeParse(p).success).toBe(false);
    const q = validPlan();
    (q.elements[0] as { sources: unknown[] }).sources = [{ quote: "x" }];
    expect(slidePlanSchema.safeParse(q).success).toBe(false);
  });
  it("decorative elements may not carry text or sources; visible elements need text", () => {
    const p = validPlan();
    (p.elements[2] as { text?: string }).text = "Click here";
    expect(codes(slidePlanSchema.safeParse(p))).toContain("decorative-has-text");
    const q = validPlan();
    (q.elements[2] as { sources?: unknown[] }).sources = [{ sectionId: "s1", quote: "x" }];
    expect(codes(slidePlanSchema.safeParse(q))).toContain("decorative-has-sources");
    const r = validPlan();
    (r.elements[0] as { text?: string | null }).text = "  ";
    expect(codes(slidePlanSchema.safeParse(r))).toContain("visible-text-missing");
  });
  it("narration quote mode requires a quote; section-body forbids one", () => {
    const p = validPlan();
    p.narration = [{ sectionId: "s1", mode: "quote" as never }];
    expect(codes(slidePlanSchema.safeParse(p))).toContain("narration-quote-missing");
    const q = validPlan();
    (q.narration[0] as { quote?: string }).quote = "x";
    expect(codes(slidePlanSchema.safeParse(q))).toContain("narration-quote-unexpected");
  });
});

describe("review decision reviewer identity (F3)", () => {
  const decision = (reviewerId: unknown) => ({
    reviewItemId: "rv:slide-1:relation:a+b",
    fingerprint: "a".repeat(64),
    decision: "approved",
    reviewerId,
    decidedAt: "2026-01-01T00:00:00.000Z",
    scriptVersionId: "v1",
  });
  it("rejects an empty reviewer id", () => {
    expect(planReviewDecisionSchema.safeParse(decision("")).success).toBe(false);
  });
  it("rejects whitespace-only reviewer ids", () => {
    for (const v of ["   ", "\t", "\n ", "\u00a0"])
      expect(planReviewDecisionSchema.safeParse(decision(v)).success, JSON.stringify(v)).toBe(
        false,
      );
  });
  it("accepts a valid reviewer id", () => {
    const r = planReviewDecisionSchema.safeParse(decision("user-123"));
    expect(r.success).toBe(true);
  });
  it("trims leading/trailing whitespace", () => {
    const r = planReviewDecisionSchema.safeParse(decision("  user-123 \n"));
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.reviewerId).toBe("user-123");
  });
  it("rejects an excessively long reviewer id and non-strings", () => {
    expect(planReviewDecisionSchema.safeParse(decision("x".repeat(129))).success).toBe(false);
    expect(planReviewDecisionSchema.safeParse(decision("x".repeat(128))).success).toBe(true);
    expect(planReviewDecisionSchema.safeParse(decision(123)).success).toBe(false);
  });
});
