import { describe, expect, it } from "vitest";
import { slideSchema } from "@ai-course-builder/shared";
import { assembleSlidePlans } from "../src/lib/slides/planner/slidePlanAssembler";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";
import {
  faithfulSummaryDraft,
  invalidSourceDraft,
  unsupportedClaimDraft,
  validExactQuoteDraft,
} from "../src/lib/slides/experiments/mockClaudeResponses";
import { validateSlidePlans } from "../src/lib/slides/slidePlanValidator";

const f = getFixture("synthetic-customer-support");
const index = buildSentenceIndex(f.script);
const assemble = (draft = validExactQuoteDraft(index), idx = index) =>
  assembleSlidePlans({ script: f.script, index: idx, draft });

describe("P3A assembler", () => {
  it("assembles the valid draft into v1-compatible slides", () => {
    const r = assemble();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.slides).toHaveLength(6);
    for (const s of r.slides) expect(slideSchema.safeParse(s).success).toBe(true);
    expect(r.slides.map((s) => s.order)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.slides.map((s) => s.id)).toEqual([
      "slide-1",
      "slide-2",
      "slide-3",
      "slide-4",
      "slide-5",
      "slide-6",
    ]);
  });

  it("derives exact-quote text from the script, not from the planner", () => {
    const r = assemble();
    if (!r.ok) throw new Error("assembly failed");
    const clear = r.slides[1]!.plan!;
    expect(clear.title.text).toBe("Habit one: be clear");
    expect(clear.elements[0]!.provenance).toBe("exact-quote");
    expect((clear.elements[0] as { text: string }).text).toBe("Clarity starts with the answer.");
    const clearContent = f.script.sections.find((s) => s.id === "clear")!.content;
    for (const e of clear.elements)
      expect(clearContent.includes((e as { text: string }).text)).toBe(true);
  });

  it("keeps summary text exactly as proposed, with source refs, and never labels it approved", () => {
    const r = assemble(faithfulSummaryDraft(index));
    if (!r.ok) throw new Error("assembly failed");
    const el = r.slides[1]!.plan!.elements.find((e) => e.id === "c1")! as {
      text: string;
      provenance: string;
      sources?: { sectionId: string; quote: string }[];
    };
    expect(el.text).toBe("Put the answer in the first sentence.");
    expect(el.provenance).toBe("faithful-summary");
    expect(el.sources!.length).toBeGreaterThan(0);
    const json = JSON.stringify(r.slides);
    expect(json.includes("user-approved-addition")).toBe(false);
    expect(json.includes("provider-generated-addition")).toBe(false);
  });

  it("collapses whole-section narration to section-body and never writes speaker notes or notes", () => {
    const r = assemble();
    if (!r.ok) throw new Error("assembly failed");
    for (const s of r.slides) {
      const n = s.plan!.narration!;
      expect(n).toHaveLength(1);
      expect(n[0]!.mode).toBe("section-body");
      expect(s.plan!.speakerNotes).toEqual({ mode: "approved-script-excerpt" });
      expect((s as Record<string, unknown>).notes).toBe(undefined);
    }
  });

  it("is deterministic and records a source map for every title and element", () => {
    const a = assemble();
    const b = assemble();
    expect(a).toEqual(b);
    if (!a.ok) throw new Error("assembly failed");
    const draft = validExactQuoteDraft(index);
    const expected = draft.slides.reduce((n, s) => n + 1 + s.elements.length, 0);
    expect(a.sourceMap).toHaveLength(expected);
    expect(a.sourceMap.some((m) => m.elementId === "title")).toBe(true);
  });

  it("blocks unknown and foreign sentence ids instead of guessing", () => {
    const r = assemble(invalidSourceDraft(index));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const codes = r.diagnostics.map((d) => d.code);
    expect(codes).toContain("unknown-sentence-id");
    expect(codes).toContain("foreign-sentence-id");
  });

  it("refuses to assemble from a tampered or mismatched index", () => {
    const tampered = JSON.parse(JSON.stringify(index)) as typeof index;
    tampered.sentences[5]!.text = "Forged.";
    expect(assemble(validExactQuoteDraft(index), tampered).ok).toBe(false);
    const otherIdx = buildSentenceIndex(getFixture("prompt-injection-fixture").script);
    expect(assemble(validExactQuoteDraft(index), otherIdx).ok).toBe(false);
  });

  it("the real P1 validator accepts the exact-quote plan (PASS)", () => {
    const r = assemble();
    if (!r.ok) throw new Error("assembly failed");
    const v = validateSlidePlans(r.slides, f.script);
    expect(v.state).toBe("PASS");
    expect(v.reviewItems).toHaveLength(0);
  });

  it("the real P1 validator routes summaries and relations to human review", () => {
    const r = assemble(faithfulSummaryDraft(index));
    if (!r.ok) throw new Error("assembly failed");
    const v = validateSlidePlans(r.slides, f.script);
    expect(v.state).toBe("NEEDS_HUMAN_REVIEW");
    expect(v.reviewItems.length).toBeGreaterThan(0);
    for (const item of v.reviewItems) expect(/^[0-9a-f]{64}$/.test(item.fingerprint)).toBe(true);
  });

  it("the real P1 validator FAILS the unsupported-claim plan (no override)", () => {
    const r = assemble(unsupportedClaimDraft(index));
    if (!r.ok) throw new Error("assembly failed");
    const v = validateSlidePlans(r.slides, f.script);
    expect(v.state).toBe("FAIL");
    const checks = v.items.filter((i) => i.state === "FAIL").map((i) => i.check);
    expect(checks).toContain("summary-defect");
    expect(checks).toContain("relation-cause");
  });
});
