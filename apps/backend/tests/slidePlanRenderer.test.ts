import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Slide } from "@ai-course-builder/shared";
import {
  mockApprovedScript,
  mockPlanCaseA,
  mockPlanCaseC,
} from "../src/lib/slides/mockSlidePlanner";
import { validateSlidePlans } from "../src/lib/slides/slidePlanValidator";
import { sectionText } from "../src/lib/slides/sourceSpanResolver";
import {
  fixtureA,
  fixtureB,
  fixtureC,
  fixtureD,
  allEvaluationFixtures,
} from "../src/lib/slides/render/evaluationFixtures";
import {
  layoutSlide,
  isLayoutOutput,
  LAYOUT_ALIASES,
  SLIDE_H,
  SLIDE_W,
  STYLE_SPECS,
} from "../src/lib/slides/render/layoutEngine";
import { renderSlidePlanV2 } from "../src/lib/slides/render/renderSlidePlanV2";
import { readZip, runTexts, slideNumbers, xmlText } from "./support/pptxZip";

const script = mockApprovedScript;
const planOf = (s: Slide) => s.plan!;
const decisionsFor = (slides: unknown, sc = script()) =>
  validateSlidePlans(slides, sc).reviewItems.map((i) => ({
    reviewItemId: i.id,
    fingerprint: i.fingerprint,
    decision: "approved",
    reviewerId: "reviewer-1",
    decidedAt: "2026-01-01T00:00:00.000Z",
    scriptVersionId: sc.scriptVersionId,
  }));
const evalRender = (slides: unknown, sc = script(), extra = {}) =>
  renderSlidePlanV2({ slides, approvedScript: sc, mode: "evaluation", ...extra });
const strictRender = (slides: unknown, sc = script(), extra = {}) =>
  renderSlidePlanV2({ slides, approvedScript: sc, mode: "strict", ...extra });
const codes = (r: { diagnostics: { code: string; severity: string }[] }, severity?: string) =>
  r.diagnostics.filter((d) => !severity || d.severity === severity).map((d) => d.code);

describe("P2 gating: P1 validation is recomputed and review state is enforced", () => {
  it("evaluation mode renders a review-pending plan and labels it as such", async () => {
    const r = await evalRender(mockPlanCaseA());
    expect(r.status).toBe("rendered");
    expect(r.success).toBe(true);
    expect(r.validationState).toBe("NEEDS_HUMAN_REVIEW");
    expect(r.reviewPending).toBe(true);
    expect(r.approvalEstablished).toBe(false);
    expect(r.manifest!.notApprovedProductionDeck).toBe(true);
    expect(r.manifest!.reviewItemIds).toHaveLength(r.validation.reviewItems.length);
    expect(r.buffer!.length).toBeGreaterThan(1000);
  });
  it("strict mode blocks an unresolved review-pending plan and writes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p2-"));
    const out = join(dir, "x.pptx");
    const r = await strictRender(mockPlanCaseA(), script(), { outputPath: out });
    expect(r.status).toBe("blocked");
    expect(r.success).toBe(false);
    expect(codes(r, "blocking")).toContain("approval-required");
    expect(r.buffer).toBeNull();
    expect(existsSync(out)).toBe(false);
  });
  it("strict mode renders only with valid current decisions from the application", async () => {
    const slides = mockPlanCaseA();
    const ok = await strictRender(slides, script(), { reviewDecisions: decisionsFor(slides) });
    expect(ok.status).toBe("rendered");
    expect(ok.approvalEstablished).toBe(true);
    const stale = decisionsFor(slides).map((d) => ({ ...d, fingerprint: "0".repeat(64) }));
    expect((await strictRender(mockPlanCaseA(), script(), { reviewDecisions: stale })).status).toBe(
      "blocked",
    );
    const partial = decisionsFor(slides).slice(1);
    expect(
      (await strictRender(mockPlanCaseA(), script(), { reviewDecisions: partial })).status,
    ).toBe("blocked");
  });
  it("a plan with nothing to review renders in strict mode", async () => {
    const d = fixtureD();
    const r = await strictRender([d.slides[0]], d.script, {
      validatorOptions: { requireFullNarrationCoverage: false },
    });
    expect(r.validationState).toBe("PASS");
    expect(r.status).toBe("rendered");
  });
  it("FAIL is blocked in both modes, whatever the review decisions say", async () => {
    for (const c of mockPlanCaseC().filter((x) => x.expectedState === "FAIL")) {
      for (const run of [evalRender, strictRender]) {
        const r = await run(c.slides, script(), { reviewDecisions: [{ all: true }] });
        expect(r.status, c.id).toBe("blocked");
        expect(r.buffer, c.id).toBeNull();
        expect(codes(r, "blocking"), c.id).toContain("validation-fail");
      }
    }
  });
  it("INCONCLUSIVE is blocked in both modes", async () => {
    const d = fixtureD();
    const legacy = {
      id: "slide-7",
      order: 7,
      title: "x",
      mapping: { scriptVersionId: d.script.scriptVersionId, scriptSectionId: "d6" },
    };
    for (const run of [evalRender, strictRender]) {
      const r = await run([...d.slides, legacy], d.script);
      expect(r.validationState).toBe("INCONCLUSIVE");
      expect(r.status).toBe("blocked");
      expect(codes(r, "blocking")).toContain("validation-inconclusive");
    }
    expect((await evalRender([], script())).status).toBe("blocked");
  });
  it("provider-generated additions, wrong script version and invalid quotes are blocked", async () => {
    for (const id of [
      "C9-provider-generated-addition",
      "C15-wrong-script-version",
      "C2-invalid-quote",
      "C4-ambiguous-quote",
      "C13-missing-narration",
    ]) {
      const c = mockPlanCaseC().find((x) => x.id === id)!;
      expect((await evalRender(c.slides)).status, id).toBe("blocked");
    }
  });
  it("a caller-supplied validation result or a forged plan result is ignored", async () => {
    const bad = mockPlanCaseC().find((x) => x.id === "C2-invalid-quote")!;
    const r = await renderSlidePlanV2({
      slides: bad.slides,
      approvedScript: script(),
      mode: "evaluation",
      validation: { state: "PASS" },
      approved: true,
    } as never);
    expect(r.status).toBe("blocked");
    const forged = mockPlanCaseC().find((x) => x.id === "C17-forged-validation-result")!;
    expect((await evalRender(forged.slides)).status).toBe("blocked");
  });
  it("an unknown mode fails closed as strict", async () => {
    const r = await renderSlidePlanV2({
      slides: mockPlanCaseA(),
      approvedScript: script(),
      mode: "approved" as never,
    });
    expect(r.mode).toBe("strict");
    expect(r.status).toBe("blocked");
  });
  it("writes the file only when one is produced", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p2-"));
    const out = join(dir, "nested", "a.pptx");
    const r = await evalRender(mockPlanCaseA(), script(), { outputPath: out });
    expect(r.outputPath).toBe(out);
    expect(readFileSync(out).length).toBe(r.buffer!.length);
  });
});

describe("P2 layouts", () => {
  it("supports the six required intents plus cards-and-steps, with explicit aliases", () => {
    for (const k of [
      "title-intro",
      "key-concept",
      "two-column-comparison",
      "three-card-overview",
      "process-sequence",
      "summary-takeaways",
      "cards-and-steps",
    ]) {
      expect(Object.values(LAYOUT_ALIASES)).toContain(k);
    }
    expect(LAYOUT_ALIASES["title-agenda"]).toBe("title-intro");
    expect(LAYOUT_ALIASES["process-flow"]).toBe("process-sequence");
  });
  it("fixture D renders all six required layouts", async () => {
    const d = fixtureD();
    const r = await evalRender(d.slides, d.script);
    expect(r.layouts.map((l) => l.layout)).toEqual([
      "title-intro",
      "key-concept",
      "two-column-comparison",
      "three-card-overview",
      "process-sequence",
      "summary-takeaways",
    ]);
    expect(codes(r, "blocking")).toEqual([]);
  });
  it("Plan C maps its existing intents to distinct layouts", async () => {
    const r = await evalRender(mockPlanCaseA());
    expect(r.layouts.map((l) => l.layout)).toEqual([
      "title-intro",
      "process-sequence",
      "cards-and-steps",
      "process-sequence",
    ]);
  });
  it("unsupported layout intents are blocked, not guessed", async () => {
    const s = mockPlanCaseA();
    planOf(s[1]!).layoutIntent = "radial-burst";
    const r = await evalRender(s);
    expect(r.status).toBe("blocked");
    expect(codes(r, "blocking")).toContain("unsupported-layout");
  });
  it("content a layout cannot hold is blocked rather than forced", async () => {
    const d = fixtureD();
    planOf(d.slides[3]!).elements.pop();
    const r = await evalRender(d.slides, d.script);
    expect(r.status).toBe("blocked");
    expect(codes(r, "blocking")).toContain("layout-content-mismatch");
    // cards are not process steps: the same plan under a process layout is a mismatch, not a forced render
    const e = fixtureD();
    planOf(e.slides[2]!).layoutIntent = "process-sequence";
    expect(codes(await evalRender(e.slides, e.script), "blocking")).toContain(
      "layout-content-mismatch",
    );
  });
  it("a long title is shrunk (never truncated) and reported", async () => {
    const b = fixtureB();
    const r = await evalRender(b.slides, b.script);
    const title = r.manifest!.slides[0]!.elements.find((e) => e.role === "title")!;
    expect(title.text).toBe(b.script.sections[0]!.heading);
    expect(title.fontPt).toBeLessThan(STYLE_SPECS.title.pref);
    expect(title.fontPt).toBeGreaterThanOrEqual(STYLE_SPECS.title.min);
    expect(r.diagnostics.some((d) => d.code === "font-shrunk" && d.slideId === "slide-1")).toBe(
      true,
    );
  });
  it("dense content is shrunk within the minimum and every manifest font size respects it", async () => {
    const b = fixtureB();
    const r = await evalRender(b.slides, b.script);
    for (const s of r.manifest!.slides)
      for (const e of s.elements) expect(e.fontPt).toBeGreaterThanOrEqual(14);
    expect(r.diagnostics.some((d) => d.code === "font-below-target")).toBe(true);
  });
  it("text that cannot fit even at the minimum size is a blocking overflow diagnostic, never silent truncation", async () => {
    const d = fixtureD();
    const long = Array.from({ length: 40 }, (_, i) => `word${i}x`).join(" ");
    d.script.sections[4]!.content = `${long}. Group them into themes. Share the themes with the team. Choose one change to test.`;
    const s5 = planOf(d.slides[4]!);
    s5.elements[0]!.text = `${long}.`;
    s5.elements[0]!.sources = [{ sectionId: "d5", quote: `${long}.` }];
    for (const rel of s5.relations!) delete rel.support;
    const ev = await evalRender(d.slides, d.script);
    expect(ev.status).toBe("rendered-with-layout-errors");
    expect(ev.success).toBe(false);
    expect(codes(ev, "blocking")).toContain("text-overflow");
    expect(ev.buffer).not.toBeNull(); // evaluation still produces the artifact so the failure can be inspected
    expect(ev.manifest!.slides[4]!.elements.some((e) => e.text === `${long}.`)).toBe(true); // full text kept
    const st = await strictRender(d.slides, d.script, {
      reviewDecisions: decisionsFor(d.slides, d.script),
    });
    expect(st.status).toBe("blocked");
    expect(st.buffer).toBeNull();
  });
  it("every fixture keeps all elements inside the slide and with no overlaps", async () => {
    for (const f of allEvaluationFixtures()) {
      const r = await evalRender(f.slides, f.script);
      expect(
        codes(r, "blocking").filter((c) => c === "shape-out-of-bounds" || c === "shape-overlap"),
        f.id,
      ).toEqual([]);
      for (const s of r.manifest!.slides) {
        for (const e of s.elements) {
          expect(e.box.x).toBeGreaterThanOrEqual(0);
          expect(e.box.y).toBeGreaterThanOrEqual(0);
          expect(e.box.x + e.box.w).toBeLessThanOrEqual(SLIDE_W + 0.001);
          expect(e.box.y + e.box.h).toBeLessThanOrEqual(SLIDE_H + 0.001);
        }
        for (let i = 0; i < s.elements.length; i++)
          for (let j = i + 1; j < s.elements.length; j++) {
            const a = s.elements[i]!.box,
              b = s.elements[j]!.box;
            const overlap =
              a.x < b.x + b.w - 0.01 &&
              b.x < a.x + a.w - 0.01 &&
              a.y < b.y + b.h - 0.01 &&
              b.y < a.y + a.h - 0.01;
            expect(
              overlap,
              `${f.id} ${s.slideId} ${s.elements[i]!.elementId}/${s.elements[j]!.elementId}`,
            ).toBe(false);
          }
      }
    }
  });
  it("layout is deterministic and element order follows reading order", async () => {
    const f = fixtureA();
    const p = planOf(f.slides[2]!);
    const a = layoutSlide("s", p),
      b = layoutSlide("s", p);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(isLayoutOutput(a)).toBe(true);
    const r1 = await evalRender(f.slides, f.script),
      r2 = await evalRender(fixtureA().slides, fixtureA().script);
    expect(JSON.stringify(r1.manifest)).toBe(JSON.stringify(r2.manifest));
    for (const s of r1.manifest!.slides)
      expect(s.elements.map((e) => e.readingIndex)).toEqual(
        [...s.elements.map((e) => e.readingIndex)].sort((x, y) => x - y),
      );
    // Plan C slide 3 declares steps before cards in reading order: z/tab order follows it
    expect(r1.manifest!.slides[2]!.elements.map((e) => e.elementId)).toEqual([
      "title",
      "p1",
      "p2",
      "c1",
      "c2",
    ]);
  });
});

describe("P2 PPTX package", () => {
  it("is a valid 16:9 package with one slide per plan slide and native text and shapes only", async () => {
    for (const f of allEvaluationFixtures()) {
      const r = await evalRender(f.slides, f.script);
      const files = readZip(r.buffer!);
      expect(files.has("[Content_Types].xml")).toBe(true);
      expect(xmlText(files.get("ppt/presentation.xml"))).toContain('cx="12192000" cy="6858000"');
      expect(slideNumbers(files)).toHaveLength(f.slides.length);
      for (const n of slideNumbers(files)) {
        const xml = xmlText(files.get(`ppt/slides/slide${n}.xml`));
        expect(xml).not.toContain("<p:pic"); // no rasterised content
        expect(xml).toContain("<p:sp>");
      }
      expect([...files.keys()].some((k) => k.startsWith("ppt/media/") && k !== "ppt/media/")).toBe(
        false,
      );
    }
  });
  it("text in each slide equals exactly the manifest's plan text (nothing invented, nothing dropped)", async () => {
    for (const f of allEvaluationFixtures()) {
      const r = await evalRender(f.slides, f.script);
      const files = readZip(r.buffer!);
      r.manifest!.slides.forEach((s, i) => {
        const drawn = runTexts(xmlText(files.get(`ppt/slides/slide${i + 1}.xml`))).sort();
        const expected = s.elements.map((e) => e.text).sort();
        expect(drawn, `${f.id} ${s.slideId}`).toEqual(expected);
      });
    }
  });
  it("manifest maps every visible text to its plan element id, provenance and sources", async () => {
    const f = fixtureA();
    const r = await evalRender(f.slides, f.script);
    r.manifest!.slides.forEach((ms, i) => {
      const plan = planOf(f.slides[i]!);
      const visible = plan.elements.filter((e) => e.provenance !== "decorative-non-text");
      expect(
        ms.elements
          .filter((e) => e.role === "element")
          .map((e) => e.elementId)
          .sort(),
      ).toEqual(visible.map((e) => e.id).sort());
      for (const e of ms.elements.filter((x) => x.role === "element")) {
        const src = visible.find((v) => v.id === e.elementId)!;
        expect(e.text).toBe(src.text);
        expect(e.provenance).toBe(src.provenance);
        expect(e.sources).toEqual(src.sources);
      }
      expect(ms.elements.find((e) => e.role === "title")!.text).toBe(plan.title.text);
    });
  });
  it("marks evaluation output as not approved in document properties, without a visible watermark", async () => {
    const r = await evalRender(mockPlanCaseA());
    const files = readZip(r.buffer!);
    expect(xmlText(files.get("docProps/core.xml"))).toContain(
      "EVALUATION RENDER - semantic review pending - not an approved deck",
    );
    expect(
      JSON.stringify(r.manifest!.slides.map((s) => s.elements.map((e) => e.text))),
    ).not.toMatch(/EVALUATION RENDER|not an approved|review pending/i);
  });
});

describe("P2 relationships: glyphs only for declared relations", () => {
  const arrowCount = (xml: string) => (xml.match(/<a:tailEnd type="triangle"\/>/g) ?? []).length;
  it("draws one native arrow per declared adjacent sequence relation, and nothing else", async () => {
    const d = fixtureD();
    const r = await evalRender(d.slides, d.script);
    const files = readZip(r.buffer!);
    const counts = r.manifest!.slides.map((_, i) =>
      arrowCount(xmlText(files.get(`ppt/slides/slide${i + 1}.xml`))),
    );
    expect(counts).toEqual([0, 0, 0, 0, 3, 0]);
    expect(r.manifest!.slides[4]!.relations.every((x) => x.rendered && x.glyph === "arrow")).toBe(
      true,
    );
  });
  it("draws no arrows when the plan declares no relations, even for ordered steps", async () => {
    const d = fixtureD();
    delete planOf(d.slides[4]!).relations;
    const r = await evalRender(d.slides, d.script);
    expect(arrowCount(xmlText(readZip(r.buffer!).get("ppt/slides/slide5.xml")))).toBe(0);
    expect(r.manifest!.slides[4]!.relations).toEqual([]);
  });
  it("does not draw a relation it cannot place (non-adjacent) and says so", async () => {
    const d = fixtureD();
    const p = planOf(d.slides[4]!);
    p.relations = [{ id: "far", type: "sequence", from: "s1", to: "s3" }];
    const r = await evalRender(d.slides, d.script);
    expect(arrowCount(xmlText(readZip(r.buffer!).get("ppt/slides/slide5.xml")))).toBe(0);
    expect(
      r.diagnostics.some((x) => x.code === "relation-not-rendered" && x.elementId === "far"),
    ).toBe(true);
  });
  it("a supported causal relation between adjacent steps is drawn and recorded as cause", async () => {
    const d = fixtureD();
    planOf(d.slides[4]!).relations![0]!.type = "cause";
    const r = await evalRender(d.slides, d.script);
    expect(
      r.validation.reviewItems.some((i) => i.severity === "high" && i.relationIds?.includes("r1")),
    ).toBe(true);
    expect(r.manifest!.slides[4]!.relations.find((x) => x.relationId === "r1")).toMatchObject({
      type: "cause",
      glyph: "arrow",
    });
  });
  it("an unsupported causal relation never reaches the renderer (validation blocks it)", async () => {
    const c = mockPlanCaseC().find((x) => x.id === "C6-unsupported-causal-relation")!;
    const r = await evalRender(c.slides);
    expect(r.status).toBe("blocked");
    expect(r.buffer).toBeNull();
  });
  it("contrast/juxtaposition draw a divider only between the two cards; grouping draws a container", async () => {
    const c = fixtureC();
    const r = await evalRender(c.slides, c.script);
    const glyphs = r.manifest!.slides.map((s) => s.relations.map((x) => x.glyph));
    expect(glyphs).toEqual([
      ["arrow", "arrow"],
      ["divider"],
      ["container", "container"],
      ["divider"],
    ]);
  });
  it("decorative arrows are suppressed because arrows are reserved for relations", async () => {
    const r = await evalRender(mockPlanCaseA());
    expect(
      r.diagnostics.some((d) => d.code === "decorative-suppressed" && d.elementId === "d1"),
    ).toBe(true);
    expect(arrowCount(xmlText(readZip(r.buffer!).get("ppt/slides/slide2.xml")))).toBe(2); // only the two declared relations
  });
});

describe("P2 speaker notes: verbatim approved-script excerpts", () => {
  const notesText = (files: Map<string, Buffer>, n: number) =>
    runTexts(xmlText(files.get(`ppt/notesSlides/notesSlide${n}.xml`))).filter(
      (t) => !/^\d+$/.test(t),
    );
  it("notes in the PPTX equal the approved-script section bodies, and the manifest records the spans", async () => {
    const f = fixtureA();
    const r = await evalRender(f.slides, f.script);
    const files = readZip(r.buffer!);
    expect(notesText(files, 1)).toEqual([""]);
    for (const [n, id] of [
      [2, "card-2"],
      [3, "card-3"],
      [4, "card-4"],
    ] as const) {
      const sec = f.script.sections.find((s) => s.id === id)!;
      expect(notesText(files, n)).toEqual([sec.content]);
      const ms = r.manifest!.slides[n - 1]!;
      expect(ms.notes!.text).toBe(sec.content);
      const sp = ms.notes!.sourceSpans[0]!;
      expect(sectionText(sec).slice(sp.startOffset, sp.endOffset)).toBe(sec.content);
    }
  });
  it("a slide without narration gets no notes and a warning", async () => {
    const r = await evalRender(mockPlanCaseA());
    expect(r.manifest!.slides[0]!.notes).toBeNull();
    expect(
      r.diagnostics.some(
        (d) => d.code === "notes-missing" && d.slideId === "slide-1" && d.severity === "warning",
      ),
    ).toBe(true);
  });
  it("partial narration coverage is blocked, never silently padded with other script text", async () => {
    const d = fixtureD();
    planOf(d.slides[1]!).narration = [
      { sectionId: "d2", mode: "quote", quote: "Feedback shows what customers value." },
    ];
    const r = await evalRender(d.slides, d.script);
    expect(r.status).toBe("blocked");
    expect(
      r.diagnostics.some(
        (x) => x.message.includes("narration-gap") || x.message.includes("no slide covers"),
      ),
    ).toBe(true);
  });
  it("declared reuse repeats the same excerpt on both slides and is flagged", async () => {
    const d = fixtureD();
    planOf(d.slides[5]!).narration!.push({ sectionId: "d2", mode: "section-body", reuse: true });
    planOf(d.slides[1]!).narration![0]!.reuse = true;
    const r = await evalRender(d.slides, d.script);
    expect(r.status).toBe("rendered");
    const sec = d.script.sections[1]!.content;
    expect(r.manifest!.slides[1]!.notes!.text).toBe(sec);
    expect(r.manifest!.slides[5]!.notes!.text).toBe(`${d.script.sections[5]!.content}\n\n${sec}`);
    expect(r.diagnostics.some((x) => x.code === "notes-reused")).toBe(true);
  });
  it("undeclared duplicate narration is blocked", async () => {
    const d = fixtureD();
    planOf(d.slides[5]!).narration!.push({ sectionId: "d2", mode: "section-body" });
    expect((await evalRender(d.slides, d.script)).status).toBe("blocked");
  });
});

describe("P2 grouping containers: geometry covers every declared member", () => {
  type Plan = NonNullable<Slide["plan"]>;
  const basePlan = (): Plan => structuredClone(planOf(fixtureC().slides[2]!)) as Plan;
  /** A summary-takeaways plan with the given row texts; `groupIds` are chained with grouping relations. */
  const rowsPlan = (texts: string[], groupIds: string[]): Plan => {
    const p = basePlan();
    const proto = p.elements.find((e) => e.id === "g1")!;
    p.elements = texts.map((t, i) => ({ ...structuredClone(proto), id: `g${i + 1}`, text: t }));
    p.relations = groupIds.slice(1).map((id, i) => ({
      id: `r${i + 1}`,
      type: "grouping" as const,
      from: groupIds[i]!,
      to: id,
    }));
    return p;
  };
  const layoutOf = (p: Plan) => {
    const l = layoutSlide("s", p);
    if (!isLayoutOutput(l)) throw new Error("layout failed: " + JSON.stringify(l.diagnostics));
    return l;
  };
  const container = (l: ReturnType<typeof layoutOf>) =>
    l.shapes.find((s) => s.kind === "container");
  const PAD = 0.18;

  const groupSizes: [string, string[]][] = [
    ["two", ["Alpha point.", "Beta point."]],
    ["three", ["Alpha point.", "Beta point.", "Gamma point."]],
    ["four", ["Alpha.", "Beta.", "Gamma.", "Delta."]],
    ["six (near the slide bottom)", ["A.", "B.", "C.", "D.", "E.", "F."]],
  ];
  for (const [_n, texts] of groupSizes) {
    it(`a group of ${_n} rows is enclosed with uniform padding and stays on the slide`, () => {
      const ids = texts.map((_t, i) => `g${i + 1}`);
      const l = layoutOf(rowsPlan(texts, ids));
      const c = container(l)!;
      expect(c).toBeTruthy();
      const kids = l.texts.filter((t) => ids.includes(t.id));
      expect(kids).toHaveLength(texts.length);
      const minX = Math.min(...kids.map((k) => k.box.x)),
        minY = Math.min(...kids.map((k) => k.box.y)),
        maxX = Math.max(...kids.map((k) => k.box.x + k.box.w)),
        maxY = Math.max(...kids.map((k) => k.box.y + k.box.h));
      expect(Math.abs(minX - c.box.x - PAD) < 1e-5).toBe(true);
      expect(Math.abs(minY - c.box.y - PAD) < 1e-5).toBe(true);
      expect(Math.abs(c.box.x + c.box.w - maxX - PAD) < 1e-5).toBe(true);
      expect(Math.abs(c.box.y + c.box.h - maxY - PAD) < 1e-5).toBe(true);
      expect(c.box.x).toBeGreaterThanOrEqual(0);
      expect(c.box.y + c.box.h).toBeLessThanOrEqual(SLIDE_H);
      expect(c.box.x + c.box.w).toBeLessThanOrEqual(SLIDE_W);
      const title = l.texts.find((t) => t.isTitle)!;
      expect(c.box.y).toBeGreaterThanOrEqual(title.box.y + title.box.h);
      expect(l.diagnostics.filter((d) => d.severity === "blocking")).toEqual([]);
    });
  }

  it("unequal child heights (long vs short text) are all enclosed", () => {
    const long =
      "A much longer takeaway that needs several words to explain what to do next and why.";
    const l = layoutOf(
      rowsPlan(["Short.", long, "Medium length takeaway here."], ["g1", "g2", "g3"]),
    );
    const c = container(l)!;
    for (const t of l.texts.filter((x) => !x.isTitle)) {
      expect(t.box.x).toBeGreaterThanOrEqual(c.box.x + PAD - 1e-6);
      expect(t.box.y).toBeGreaterThanOrEqual(c.box.y + PAD - 1e-6);
      expect(t.box.x + t.box.w).toBeLessThanOrEqual(c.box.x + c.box.w - PAD + 1e-6);
      expect(t.box.y + t.box.h).toBeLessThanOrEqual(c.box.y + c.box.h - PAD + 1e-6);
    }
  });

  it("a partial group that would sit flush against a non-member is NOT drawn (no misleading container)", () => {
    const l = layoutOf(rowsPlan(["One.", "Two.", "Three."], ["g1", "g2"]));
    expect(container(l)).toBeUndefined();
    expect(
      l.diagnostics.some((d) => d.code === "relation-not-rendered" && /g3/.test(d.message)),
    ).toBe(true);
    expect(l.relations.find((r) => r.relationId === "r1")!.rendered).toBe(false);
  });

  it("a missing / non-text group member is a blocking diagnostic and no container is drawn", () => {
    const p = rowsPlan(["One.", "Two.", "Three."], ["g1", "g2", "g3"]);
    p.relations = [{ id: "r1", type: "grouping", from: "g1", to: "ghost" }];
    const l = layoutOf(p);
    expect(container(l)).toBeUndefined();
    expect(
      l.diagnostics.some(
        (d) => d.code === "grouping-member-unresolved" && d.severity === "blocking",
      ),
    ).toBe(true);
  });

  it("a group whose required bounds exceed the slide is a blocking diagnostic, not a clipped container", () => {
    // Six rows of long text are tall; if the padded union leaves the slide the group must be blocked, never clipped.
    const longRow =
      "Rows of long text need several lines of room to explain each reminder in full detail.";
    const l = layoutOf(rowsPlan(Array(6).fill(longRow), ["g1", "g2", "g3", "g4", "g5", "g6"]));
    const c = container(l);
    const oob = l.diagnostics.filter((d) => d.code === "grouping-out-of-bounds");
    if (c) {
      // fits: must be inside the slide and no out-of-bounds diagnostic
      expect(c.box.y + c.box.h).toBeLessThanOrEqual(SLIDE_H + 1e-6);
      expect(oob).toEqual([]);
    } else {
      // does not fit: the failure is loud (blocking), not silent
      expect(
        l.diagnostics.some((d) => d.severity === "blocking" || d.code === "relation-not-rendered"),
      ).toBe(true);
    }
  });

  it("the layout (including containers) is deterministic", () => {
    const p = rowsPlan(["A.", "B.", "C."], ["g1", "g2", "g3"]);
    expect(JSON.stringify(layoutOf(p))).toBe(JSON.stringify(layoutOf(structuredClone(p))));
  });

  it("C slide 3 in the real PPTX: one container whose EMU rectangle encloses all three row boxes", async () => {
    const c = fixtureC();
    const r1 = await evalRender(c.slides, c.script);
    const r2 = await evalRender(c.slides, c.script);
    expect(
      r1.manifest!.slides[2]!.relations.map((x) => [x.relationId, x.rendered, x.glyph]),
    ).toEqual([
      ["r1", true, "container"],
      ["r2", true, "container"],
    ]);
    const xml = xmlText(readZip(r1.buffer!).get("ppt/slides/slide3.xml"));
    const sps = [...xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)].map((m) => m[0]);
    const geo = sps.map((sp) => {
      const o = /<a:off x="(-?\d+)" y="(-?\d+)"\/>\s*<a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(sp)!;
      return {
        text: runTexts(sp).join(""),
        x: +o[1]!,
        y: +o[2]!,
        w: +o[3]!,
        h: +o[4]!,
      };
    });
    const boxes = geo.filter((g) => g.text === "" && g.w > 5_000_000 && g.h > 3_000_000);
    expect(boxes).toHaveLength(1);
    const cont = boxes[0]!;
    const rows = [
      "A greeting sets a friendly tone.",
      "The answer comes first.",
      "A next step closes the message.",
    ].map((t) => geo.find((g) => g.text === t)!);
    const EMU = 914400;
    for (const row of rows) {
      expect(row).toBeTruthy();
      expect(row.x - cont.x).toBeGreaterThanOrEqual(0.18 * EMU - 2);
      expect(row.y - cont.y).toBeGreaterThanOrEqual(0.18 * EMU - 2);
      expect(cont.x + cont.w - (row.x + row.w)).toBeGreaterThanOrEqual(0.18 * EMU - 2);
      expect(cont.y + cont.h - (row.y + row.h)).toBeGreaterThanOrEqual(0.18 * EMU - 2);
    }
    expect(cont.x).toBeGreaterThanOrEqual(0);
    expect(cont.x + cont.w).toBeLessThanOrEqual(12192000);
    expect(cont.y + cont.h).toBeLessThanOrEqual(6858000);
    // the container does not intersect the title text box
    const title = geo.find((g) => g.text === "What a good reply includes")!;
    expect(title.y + title.h).toBeLessThanOrEqual(cont.y);
    // deterministic: identical slide XML across two renders
    expect(xmlText(readZip(r2.buffer!).get("ppt/slides/slide3.xml"))).toBe(xml);
  });
});
