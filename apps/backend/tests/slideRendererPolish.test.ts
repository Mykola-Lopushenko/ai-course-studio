import { describe, expect, it } from "vitest";
import type { Slide } from "@ai-course-builder/shared";
import {
  allEvaluationFixtures,
  fixtureC,
  fixtureD,
} from "../src/lib/slides/render/evaluationFixtures";
import {
  BULLET_INDENT_PT,
  isLayoutOutput,
  layoutSlide,
  STYLE_SPECS,
  type LayoutOutput,
} from "../src/lib/slides/render/layoutEngine";
import { renderSlidePlanV2 } from "../src/lib/slides/render/renderSlidePlanV2";
import { readZip, runTexts, slideNumbers, xmlText } from "./support/pptxZip";
import { inspectPptx } from "../scripts/inspect-pptx-editability";

// P3B-2B.7: renderer polish. Synthetic fixtures only; no provider call of any kind.
type Plan = NonNullable<Slide["plan"]>;
const render = (
  slides: unknown,
  script: Parameters<typeof renderSlidePlanV2>[0]["approvedScript"],
) => renderSlidePlanV2({ slides, approvedScript: script, mode: "evaluation" });
const layoutOf = (id: string, p: Plan): LayoutOutput => {
  const l = layoutSlide(id, p);
  if (!isLayoutOutput(l)) throw new Error("layout failed: " + JSON.stringify(l.diagnostics));
  return l;
};
const TINTS = ["E6F4F1", "E8E7FA", "FEF3C7", "FDE8EC"];
const shapesOf = (xml: string): string[] => xml.match(/<p:sp[ >][\s\S]*?<\/p:sp>/g) ?? [];

function takeawayPlan(texts: string[]): Plan {
  const p = structuredClone(fixtureC().slides[2]!.plan!) as Plan;
  const proto = p.elements.find((e) => e.id === "g1")!;
  p.elements = texts.map((t, i) => ({ ...structuredClone(proto), id: `g${i + 1}`, text: t }));
  p.relations = [];
  return p;
}

describe("P3B-2B.7 renderer polish", () => {
  it("draws no decorative heading bar on any layout, including the title slide", async () => {
    const d = fixtureD();
    for (const s of d.slides) {
      const l = layoutOf(s.id, s.plan as Plan);
      const bars = l.shapes.filter(
        (x) => x.kind === "accent" && x.box.h < 0.1 && Math.abs(x.box.w - 1.2) < 1e-6,
      );
      expect(bars, s.id).toEqual([]);
    }
    const r = await render(d.slides, d.script);
    const files = readZip(r.buffer!);
    const first = xmlText(files.get("ppt/slides/slide1.xml"));
    // no textless thin strip about 1.2in wide survives in the title slide's XML
    for (const sp of shapesOf(first).filter((x) => !/<a:t>/.test(x))) {
      const m = /<a:ext cx="(\d+)" cy="(\d+)"/.exec(sp);
      const thin =
        m !== null && Number(m[2]) < 100_000 && Math.abs(Number(m[1]) - 1_097_280) < 20_000;
      expect(thin).toBe(false);
    }
  });

  it("renders takeaways as editable native bullet paragraphs, texts and order unchanged", async () => {
    const texts = ["First point.", "Second point.", "Third point.", "Fourth point."];
    const l = layoutOf("s", takeawayPlan(texts));
    expect(l.texts.filter((t) => !t.isTitle).map((t) => t.text)).toEqual(texts);
    expect(l.texts.filter((t) => !t.isTitle).every((t) => t.style === "bullet")).toBe(true);
    expect(l.shapes.filter((s) => s.kind === "accent")).toEqual([]);

    const d = fixtureD();
    const r = await render(d.slides, d.script);
    const ins = inspectPptx(r.buffer!);
    const last = ins.slides[ins.slides.length - 1]!;
    const manifestRows = r.manifest!.slides[5]!.elements.filter((e) => e.role === "element");
    expect(last.bulletParagraphs).toBe(manifestRows.length);
    expect(last.textlessShapes).toBe(0);
    const files = readZip(r.buffer!);
    const xml = xmlText(files.get(`ppt/slides/slide${slideNumbers(files).length}.xml`));
    expect(runTexts(xml).slice(1)).toEqual(manifestRows.map((e) => e.text));
    expect(BULLET_INDENT_PT).toBeGreaterThan(0);
    // each bullet paragraph sits in its own native rounded card: very light grey fill, no accent colour or stripe
    const cards = shapesOf(xml).filter((x) => /<a:buChar /.test(x));
    expect(cards).toHaveLength(manifestRows.length);
    for (const sp of cards) {
      expect(/prstGeom prst="roundRect"/.test(sp)).toBe(true);
      expect(sp.includes("F1F5F9")).toBe(true);
      for (const t of [...TINTS, "0F766E", "4338CA", "B45309", "BE123C"])
        expect(sp.includes(t)).toBe(false);
    }
    // consistent spacing: equal gaps between consecutive cards, and cards never touch
    const rows = r
      .manifest!.slides[5]!.elements.filter((e) => e.role === "element")
      .map((e) => e.box);
    const gaps = rows.slice(1).map((b, i) => b.y - (rows[i]!.y + rows[i]!.h));
    for (const g of gaps) expect(Math.abs(g - gaps[0]!)).toBeLessThan(1e-6);
    expect(gaps[0]!).toBeGreaterThan(0.1);
    // no overflow and no font below the readability target in the takeaways layout
    const lay = r.diagnostics.filter((d) => d.slideId === r.manifest!.slides[5]!.slideId);
    expect(lay.filter((d) => d.severity !== "info")).toEqual([]);
  });

  it("draws secondary callouts neutrally (white fill, light border, no accent tint)", async () => {
    let seen = 0;
    for (const f of allEvaluationFixtures()) {
      const r = await render(f.slides, f.script);
      const files = readZip(r.buffer!);
      for (const n of slideNumbers(files)) {
        const xml = xmlText(files.get(`ppt/slides/slide${n}.xml`));
        const man = r.manifest!.slides[n - 1]!;
        for (const e of man.elements.filter((x) => x.type === "callout")) {
          const sp = shapesOf(xml).find((x) => runTexts(x).join(" ").includes(e.text.slice(0, 20)));
          expect(sp, e.elementId).toBeTruthy();
          seen++;
          for (const t of TINTS) expect(sp!.includes(t), `${e.elementId} ${t}`).toBe(false);
          expect(sp!.includes("FFFFFF")).toBe(true);
        }
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  it("keeps process arrows as native editable connectors", async () => {
    const d = fixtureD();
    const r = await render(d.slides, d.script);
    const ins = inspectPptx(r.buffer!);
    const rendered = r.manifest!.slides.map(
      (s) => s.relations.filter((x) => x.rendered && x.glyph === "arrow").length,
    );
    expect(rendered[4]).toBeGreaterThan(0);
    r.manifest!.slides.forEach((_s, i) => expect(ins.slides[i]!.arrowConnectors).toBe(rendered[i]));
  });

  it("does not change content: manifest texts equal the plan texts; notes and no images are kept", async () => {
    const d = fixtureD();
    const r = await render(d.slides, d.script);
    d.slides.forEach((s, i) => {
      const plan = s.plan as Plan;
      const expected = [
        plan.title.text,
        ...plan.elements.filter((e) => e.provenance !== "decorative-non-text").map((e) => e.text),
      ]
        .map(String)
        .sort();
      const got = r.manifest!.slides[i]!.elements.map((e) => e.text).sort();
      expect(got, s.id).toEqual(expected);
    });
    const ins = inspectPptx(r.buffer!);
    expect(ins.anyPictureOnSlide).toBe(false);
    expect(ins.editableTextOnEverySlide).toBe(true);
    const files = readZip(r.buffer!);
    const noteXml = [...files.keys()]
      .filter((k) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(k))
      .map((k) => runTexts(xmlText(files.get(k))).join(" "));
    for (const s of r.manifest!.slides.filter((x) => x.notes))
      expect(noteXml.some((x) => x.includes(s.notes!.text.slice(0, 30)))).toBe(true);
  });

  it("still reports overflow and never goes below the role minimum font", async () => {
    const huge = "word ".repeat(600).trim();
    const l = layoutOf("s", takeawayPlan([huge, "Short."]));
    expect(l.diagnostics.some((x) => x.code === "text-overflow" && x.severity === "blocking")).toBe(
      true,
    );
    expect(l.texts.find((t) => t.text === huge)!.fontPt).toBe(STYLE_SPECS.bullet.min);
    for (const s of fixtureD().slides) {
      const out = layoutOf(s.id, s.plan as Plan);
      for (const t of out.texts)
        expect(t.fontPt, t.id).toBeGreaterThanOrEqual(STYLE_SPECS[t.style].min);
    }
  });

  it("keeps strict mode gated, makes no network call, and is deterministic", async () => {
    const d = fixtureD();
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      throw new Error("network is forbidden");
    }) as typeof fetch;
    try {
      const strict = await renderSlidePlanV2({
        slides: d.slides,
        approvedScript: d.script,
        mode: "strict",
      });
      expect(strict.status).toBe("blocked");
      expect(strict.approvalEstablished).toBe(false);
      expect(strict.buffer).toBeNull();
      const a = await render(d.slides, d.script);
      const b = await render(d.slides, d.script);
      expect(a.approvalEstablished).toBe(false);
      expect(a.manifest!.notApprovedProductionDeck).toBe(true);
      expect(JSON.stringify(a.manifest)).toBe(JSON.stringify(b.manifest));
      expect(JSON.stringify(a.diagnostics)).toBe(JSON.stringify(b.diagnostics));
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
