import { describe, expect, it } from "vitest";
import { slideSchema } from "@ai-course-builder/shared";
import {
  mockApprovedScript,
  mockPlanCaseA,
  mockPlanCaseB,
  mockPlanCaseC,
} from "../src/lib/slides/mockSlidePlanner";
import { validateSlidePlans } from "../src/lib/slides/slidePlanValidator";

describe("isolated mock planner", () => {
  it("is deterministic and returns fresh objects", () => {
    expect(mockPlanCaseA()).toEqual(mockPlanCaseA());
    expect(mockPlanCaseA()).not.toBe(mockPlanCaseA());
    expect(mockPlanCaseC().map((c) => c.id)).toEqual(mockPlanCaseC().map((c) => c.id));
  });
  it("Case A / B slides are schema-valid Slide objects", () => {
    for (const s of [...mockPlanCaseA(), ...mockPlanCaseB()])
      expect(slideSchema.safeParse(s).success).toBe(true);
  });
  it("Case A: exact quotes all verify; only relations and reading order need review", () => {
    const r = validateSlidePlans(mockPlanCaseA(), mockApprovedScript());
    expect(r.state).toBe("NEEDS_HUMAN_REVIEW");
    expect(r.layers.sourceFidelity).toBe("PASS");
    expect(r.items.filter((i) => i.state === "FAIL")).toHaveLength(0);
    expect(r.reviewItems.filter((i) => i.category === "relation")).toHaveLength(6);
    expect(r.reviewItems.filter((i) => i.category === "reading-order")).toHaveLength(2);
    expect(r.reviewItems).toHaveLength(8);
  });
  it("Case B: 12 faithful summaries, none auto-passes", () => {
    const r = validateSlidePlans(mockPlanCaseB(), mockApprovedScript());
    expect(r.state).toBe("NEEDS_HUMAN_REVIEW");
    expect(r.reviewItems.filter((i) => i.category === "faithful-summary")).toHaveLength(12);
    expect(r.items.filter((i) => i.state === "FAIL")).toHaveLength(0);
  });
  it("Case C: every invalid case produces its expected state and check", () => {
    const cases = mockPlanCaseC();
    expect(cases.length).toBeGreaterThanOrEqual(19);
    for (const c of cases) {
      const r = validateSlidePlans(c.slides, mockApprovedScript());
      expect(r.state, c.id).toBe(c.expectedState);
      expect(
        r.items.some((i) => i.check === c.expectedCheck),
        `${c.id} -> ${c.expectedCheck}`,
      ).toBe(true);
    }
  });
  it("Case C covers every required invalid kind", () => {
    const ids = mockPlanCaseC()
      .map((c) => c.id)
      .join(" ");
    for (const k of [
      "unsupported-number",
      "invalid-quote",
      "missing-section",
      "ambiguous-quote",
      "unsupported-causal-relation",
      "provider-generated-addition",
      "decorative-with-instructional-text",
      "missing-narration",
      "duplicate-narration",
    ]) {
      expect(ids).toContain(k);
    }
  });
});
