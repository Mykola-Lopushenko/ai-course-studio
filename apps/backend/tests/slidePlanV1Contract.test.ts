import { describe, expect, it } from "vitest";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  editSlideDeckInputSchema,
  slideCoreSchema,
  slideDeckAiOutputSchema,
  slideDeckVersionSchema,
  slideSchema,
} from "@ai-course-builder/shared";

/**
 * Pre-15C P1 acceptance fixes F1/F2: Slide Plan v2 must not leak into any LIVE contract (Claude generation
 * output, manual edit input, wire deck shape). These guard the original v1 behaviour.
 */
const legacy = () => ({
  id: "s1",
  order: 1,
  title: "Intro",
  bullets: ["a"],
  mapping: { scriptVersionId: "v1", scriptSectionId: "sec-1" },
});
const validPlan = () => ({
  planVersion: "2.0",
  scriptVersionId: "v1",
  layoutIntent: "process-flow",
  title: {
    text: "Intro",
    provenance: "exact-quote",
    sources: [{ sectionId: "sec-1", quote: "Intro" }],
  },
  elements: [],
  speakerNotes: { mode: "approved-script-excerpt" },
});
const malformedPlans = (): unknown[] => [
  { planVersion: "9.9" },
  "not an object",
  42,
  null,
  [],
  { ...validPlan(), startOffset: 3, validation: { state: "PASS" }, approval: { by: "x" } },
  { ...validPlan(), elements: "nope" },
];
// Exactly the keys the original (pre-P1) slideSchema had.
const V1_KEYS = [
  "bullets",
  "id",
  "layout",
  "mapping",
  "notes",
  "order",
  "subtitle",
  "title",
  "visual",
];

describe("F1: Claude generation contract stays v1", () => {
  it("slideCoreSchema has exactly the original v1 keys and no plan", () => {
    expect(Object.keys(slideCoreSchema.shape).sort()).toEqual(V1_KEYS);
  });
  it("the JSON schema sent to Claude does not advertise plan or any plan field, at any depth", () => {
    // Same call shape as providers/ai/claudeProvider.ts (zodToJsonSchema(schema, "stage_output")).
    const json = JSON.stringify(zodToJsonSchema(slideDeckAiOutputSchema as never, "stage_output"));
    for (const needle of [
      '"plan"',
      "planVersion",
      "layoutIntent",
      "provenance",
      "speakerNotes",
      "decorative-non-text",
      "relations",
    ]) {
      expect(json.includes(needle), needle).toBe(false);
    }
    expect(json).toContain('"mapping"');
  });
  it("sanity: the extended slideSchema does advertise plan (so the test above is meaningful)", () => {
    expect(JSON.stringify(zodToJsonSchema(slideSchema as never, "x"))).toContain("planVersion");
  });
  it("generated output containing a valid plan parses and the plan is stripped", () => {
    const r = slideDeckAiOutputSchema.safeParse({ slides: [{ ...legacy(), plan: validPlan() }] });
    expect(r.success).toBe(true);
    if (r.success) {
      expect("plan" in r.data.slides[0]!).toBe(false);
      expect(r.data.slides[0]).toEqual(legacy());
    }
  });
  it("generated output with a malformed plan never fails generation validation", () => {
    for (const plan of malformedPlans()) {
      const r = slideDeckAiOutputSchema.safeParse({ slides: [{ ...legacy(), plan }] });
      expect(r.success, JSON.stringify(plan)).toBe(true);
      if (r.success) expect("plan" in r.data.slides[0]!).toBe(false);
    }
  });
  it("legacy output without plan is unchanged", () => {
    expect(slideDeckAiOutputSchema.parse({ slides: [legacy()] })).toEqual({ slides: [legacy()] });
  });
  it("v1 invariants still enforced (mapping required, empty deck rejected)", () => {
    const noMapping: Record<string, unknown> = { ...legacy() };
    delete noMapping.mapping;
    expect(slideDeckAiOutputSchema.safeParse({ slides: [noMapping] }).success).toBe(false);
    expect(slideDeckAiOutputSchema.safeParse({ slides: [] }).success).toBe(false);
  });
});

describe("F2: edit input and wire shape stay v1", () => {
  it("edit input strips a valid client-supplied plan", () => {
    const r = editSlideDeckInputSchema.safeParse({ slides: [{ ...legacy(), plan: validPlan() }] });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.slides[0]).toEqual(legacy());
  });
  it("edit input strips malformed client-supplied plans instead of rejecting or persisting them", () => {
    for (const plan of malformedPlans()) {
      const r = editSlideDeckInputSchema.safeParse({ slides: [{ ...legacy(), plan }] });
      expect(r.success, JSON.stringify(plan)).toBe(true);
      if (r.success) expect(JSON.stringify(r.data)).not.toContain("plan");
    }
  });
  it("edit input keeps its v1 rules", () => {
    expect(editSlideDeckInputSchema.safeParse({ slides: [] }).success).toBe(false);
    expect(
      editSlideDeckInputSchema.safeParse({ slides: [{ ...legacy(), title: "" }] }).success,
    ).toBe(false);
    expect(editSlideDeckInputSchema.parse({ slides: [legacy()] })).toEqual({ slides: [legacy()] });
  });
  it("the wire deck shape strips plan", () => {
    const out = slideDeckVersionSchema.shape.slides.parse([{ ...legacy(), plan: validPlan() }]);
    expect(out[0]).toEqual(legacy());
  });
  it("the extended slideSchema keeps a valid plan (for the P1 validator / future P2 only)", () => {
    const r = slideSchema.safeParse({ ...legacy(), plan: validPlan() });
    expect(r.success).toBe(true);
    expect(slideSchema.safeParse({ ...legacy(), plan: { planVersion: "9.9" } }).success).toBe(
      false,
    );
  });
});
