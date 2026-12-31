import type { PlanRelation, PlanVisualElement, SlidePlan } from "@ai-course-builder/shared";
import type { ManifestRelation, RenderDiagnostic } from "./renderTypes";
import { chooseFontSize, estimateTextFit } from "./textMetrics";

/**
 * Pre-15C P2. PURE, DETERMINISTIC layout engine: Slide Plan v2 -> boxes in inches on a 13.333 x 7.5 (16:9) slide.
 * No PptxGenJS, no I/O. The renderer draws exactly what this returns, so geometry can be tested without a PPTX.
 *
 * Content rules: this module never invents text. Every placed string is an element's `text` verbatim. Glyphs
 * (arrows, dividers, containers) are drawn only for relationships the plan declares. A layout that cannot hold the
 * declared content returns a blocking `layout-content-mismatch` instead of forcing it.
 */

export const SLIDE_W = 13.333;
export const SLIDE_H = 7.5;
export const MARGIN_X = 0.6;
export const CONTENT_W = SLIDE_W - 2 * MARGIN_X;
export const CONTENT_Y = 1.95;
export const CONTENT_BOTTOM = 6.85;
export const CONTENT_H = CONTENT_BOTTOM - CONTENT_Y;
const EPS = 0.01;
const GROUP_PAD = 0.18; // container padding around the union of member boxes (in)
const GROUP_CLEARANCE = 0.04; // minimum gap between a container border and any non-member (in)

export type LayoutKind =
  | "title-intro"
  | "key-concept"
  | "two-column-comparison"
  | "three-card-overview"
  | "process-sequence"
  | "summary-takeaways"
  | "cards-and-steps";

/** Explicit mapping of plan `layoutIntent` tokens to supported layouts (the P1 schema is not changed). */
export const LAYOUT_ALIASES: Record<string, LayoutKind> = {
  "title-intro": "title-intro",
  "title-agenda": "title-intro",
  "key-concept": "key-concept",
  "two-column-comparison": "two-column-comparison",
  "three-card-overview": "three-card-overview",
  "process-sequence": "process-sequence",
  "process-flow": "process-sequence",
  "summary-takeaways": "summary-takeaways",
  "cards-and-steps": "cards-and-steps",
};
export const SUPPORTED_LAYOUTS: readonly LayoutKind[] = [
  "title-intro",
  "key-concept",
  "two-column-comparison",
  "three-card-overview",
  "process-sequence",
  "summary-takeaways",
  "cards-and-steps",
];

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export type TextStyle =
  | "title"
  | "title-hero"
  | "chip"
  | "card"
  | "step"
  | "panel"
  | "callout"
  | "row"
  | "bullet"
  | "subtitle";

export interface StyleSpec {
  pref: number;
  min: number;
  targetMin: number;
  bold: boolean;
  valign: "top" | "middle";
}
export const STYLE_SPECS: Record<TextStyle, StyleSpec> = {
  title: { pref: 34, min: 24, targetMin: 28, bold: true, valign: "middle" },
  "title-hero": { pref: 40, min: 28, targetMin: 28, bold: true, valign: "middle" },
  chip: { pref: 20, min: 14, targetMin: 16, bold: true, valign: "middle" },
  card: { pref: 26, min: 16, targetMin: 18, bold: false, valign: "middle" },
  step: { pref: 22, min: 16, targetMin: 16, bold: true, valign: "middle" },
  panel: { pref: 32, min: 20, targetMin: 18, bold: true, valign: "middle" },
  callout: { pref: 22, min: 16, targetMin: 18, bold: false, valign: "middle" },
  row: { pref: 26, min: 16, targetMin: 18, bold: false, valign: "middle" },
  bullet: { pref: 24, min: 16, targetMin: 18, bold: false, valign: "middle" },
  subtitle: { pref: 24, min: 16, targetMin: 18, bold: false, valign: "top" },
};

/** Hanging indent of an editable PowerPoint bullet paragraph (points); the text area is this much narrower. */
export const BULLET_INDENT_PT = 24;
const BULLET_INDENT_IN = BULLET_INDENT_PT / 72;

export interface PlacedText {
  id: string; // "title" or element id
  isTitle: boolean;
  type: string;
  text: string;
  provenance: string;
  sources: { sectionId: string; quote: string }[];
  box: Box;
  style: TextStyle;
  fontPt: number;
  bold: boolean;
  valign: "top" | "middle";
  accent: number;
  /** Position in reading order (0 = title). Drives z-order / tab order in the PPTX. */
  readingIndex: number;
}
export type ShapeKind = "decor" | "container" | "connector" | "divider" | "accent";
export interface PlacedShape {
  kind: ShapeKind;
  shape: string; // decor: circle|dots|rect|document ; connector: arrow ; divider: line ; container/accent: rect
  box: Box;
  elementId?: string;
  relationId?: string;
  accent?: number;
}
export interface LayoutOutput {
  layout: LayoutKind;
  dark: boolean;
  texts: PlacedText[];
  shapes: PlacedShape[];
  relations: ManifestRelation[];
  decorative: { elementId: string; shape: string | null; drawn: boolean }[];
  diagnostics: RenderDiagnostic[];
}

const isDecor = (e: PlanVisualElement) => e.provenance === "decorative-non-text";

export function resolveLayout(intent: string): LayoutKind | null {
  return LAYOUT_ALIASES[intent] ?? null;
}

type Diag = (
  severity: RenderDiagnostic["severity"],
  code: RenderDiagnostic["code"],
  elementId: string | null,
  message: string,
) => void;

export function layoutSlide(
  slideId: string,
  plan: SlidePlan,
): LayoutOutput | { diagnostics: RenderDiagnostic[] } {
  const diagnostics: RenderDiagnostic[] = [];
  const diag: Diag = (severity, code, elementId, message) =>
    diagnostics.push({ severity, code, slideId, elementId, message });

  const kind = resolveLayout(plan.layoutIntent);
  if (!kind) {
    diag(
      "blocking",
      "unsupported-layout",
      null,
      `layoutIntent "${plan.layoutIntent}" is not supported (supported: ${Object.keys(LAYOUT_ALIASES).join(", ")})`,
    );
    return { diagnostics };
  }

  // reading order: elements with readingOrder first (ascending), then the rest in declaration order
  const decl = new Map(plan.elements.map((e, i) => [e.id, i]));
  const visible = plan.elements
    .filter((e) => !isDecor(e))
    .sort(
      (a, b) =>
        (a.readingOrder ?? 1e9) - (b.readingOrder ?? 1e9) || decl.get(a.id)! - decl.get(b.id)!,
    );
  const decor = plan.elements.filter(isDecor);
  const readingIndex = new Map<string, number>([
    ["title", 0],
    ...visible.map((e, i): [string, number] => [e.id, i + 1]),
  ]);
  const byType = (t: string) => visible.filter((e) => e.type === t);

  const mismatch = (msg: string) => {
    diag(
      "blocking",
      "layout-content-mismatch",
      null,
      `layout "${kind}" cannot hold this content: ${msg}`,
    );
    return { diagnostics } as { diagnostics: RenderDiagnostic[] };
  };
  const allowOnly = (allowed: string[]) => {
    const bad = visible.filter((e) => !allowed.includes(e.type));
    return bad.length
      ? `unsupported element type(s) ${[...new Set(bad.map((b) => b.type))].join(", ")} (allowed: ${allowed.join(", ")})`
      : null;
  };

  const texts: PlacedText[] = [];
  const shapes: PlacedShape[] = [];
  const dark = kind === "title-intro";
  const place = (e: PlanVisualElement | "title", box: Box, style: TextStyle, accent = 0) => {
    const isTitle = e === "title";
    const t = isTitle ? plan.title : e;
    const spec = STYLE_SPECS[style];
    texts.push({
      id: isTitle ? "title" : (e as PlanVisualElement).id,
      isTitle,
      type: isTitle ? "title" : (e as PlanVisualElement).type,
      text: t.text ?? "",
      provenance: t.provenance,
      sources: (t.sources ?? []).map((s) => ({ sectionId: s.sectionId, quote: s.quote })),
      box,
      style,
      fontPt: spec.pref,
      bold: spec.bold,
      valign: spec.valign,
      accent,
      readingIndex: isTitle ? 0 : (readingIndex.get((e as PlanVisualElement).id) ?? 99),
    });
  };

  // ---- title ----
  if (kind === "title-intro") {
    place("title", { x: MARGIN_X, y: 1.5, w: 10.2, h: 2.2 }, "title-hero");
  } else {
    place("title", { x: MARGIN_X, y: 0.4, w: 10.2, h: 1.2 }, "title");
  }

  const stack = (
    items: PlanVisualElement[],
    area: Box,
    gap: number,
    maxH: number,
    style: TextStyle,
    accentOf: (i: number) => number = () => 0,
  ) => {
    if (!items.length) return;
    const h = Math.min(maxH, (area.h - gap * (items.length - 1)) / items.length);
    items.forEach((e, i) =>
      place(e, { x: area.x, y: area.y + i * (h + gap), w: area.w, h }, style, accentOf(i)),
    );
  };

  /**
   * Content-aware stack. Every row first gets the height its text needs at the role's readability target, so the text
   * is not squeezed below it when the group fits; leftover space then grows rows towards the height the preferred
   * size needs (never above maxH). If even the minimum heights do not fit, they are scaled down together and the
   * font fitting below reports the shrink or overflow: nothing is hidden. The group is centred vertically.
   */
  const stackAuto = (
    items: PlanVisualElement[],
    area: Box,
    gap: number,
    minH: number,
    maxH: number,
    style: TextStyle,
    accentOf: (i: number) => number = () => 0,
  ) => {
    if (!items.length) return;
    const spec = STYLE_SPECS[style];
    const w = style === "bullet" ? area.w - BULLET_INDENT_IN : area.w;
    const need = (e: PlanVisualElement, pt: number) =>
      estimateTextFit(e.text ?? "", pt, w, spec.bold).neededHeight + 0.12;
    const lo = items.map((e) => Math.min(maxH, need(e, spec.targetMin)));
    const hi = items.map((e, i) =>
      Math.min(maxH, Math.max(lo[i]!, minH, need(e, spec.pref) + 0.4)),
    );
    const avail = area.h - gap * (items.length - 1);
    const sumLo = lo.reduce((a, b) => a + b, 0);
    const sumRoom = hi.reduce((a, h, i) => a + (h - lo[i]!), 0);
    let heights: number[];
    if (sumLo >= avail) heights = lo.map((h) => (h * avail) / sumLo);
    else {
      const t = sumRoom > 0 ? Math.min(1, (avail - sumLo) / sumRoom) : 0;
      heights = lo.map((h, i) => h + t * (hi[i]! - h));
    }
    const total = heights.reduce((a, b) => a + b, 0) + gap * (items.length - 1);
    let y = area.y + Math.max(0, (area.h - total) / 2);
    items.forEach((e, i) => {
      place(e, { x: area.x, y, w: area.w, h: heights[i]! }, style, accentOf(i));
      y += heights[i]! + gap;
    });
  };

  let stepsRow: { id: string; box: Box }[] = [];
  let cardPair: { a: string; b: string; gapX: number; y: number; h: number } | null = null;

  const stepsOrdered = (steps: PlanVisualElement[]): PlanVisualElement[] => {
    const ids = new Set(steps.map((s) => s.id));
    const indeg = new Map(steps.map((s) => [s.id, 0]));
    const out = new Map<string, string[]>();
    for (const r of plan.relations ?? []) {
      if ((r.type === "sequence" || r.type === "cause") && ids.has(r.from) && ids.has(r.to)) {
        indeg.set(r.to, (indeg.get(r.to) ?? 0) + 1);
        out.set(r.from, [...(out.get(r.from) ?? []), r.to]);
      }
    }
    const rank = (id: string) => readingIndex.get(id) ?? 99;
    const ready = steps
      .filter((s) => indeg.get(s.id) === 0)
      .map((s) => s.id)
      .sort((a, b) => rank(a) - rank(b));
    const order: string[] = [];
    while (ready.length) {
      const id = ready.shift()!;
      order.push(id);
      for (const m of out.get(id) ?? []) {
        indeg.set(m, (indeg.get(m) ?? 1) - 1);
        if (indeg.get(m) === 0) {
          ready.push(m);
          ready.sort((a, b) => rank(a) - rank(b));
        }
      }
    }
    if (order.length !== steps.length) return [...steps].sort((a, b) => rank(a.id) - rank(b.id));
    return order.map((id) => steps.find((s) => s.id === id)!);
  };

  const placeSteps = (steps: PlanVisualElement[], y: number, h: number) => {
    const n = steps.length;
    const gap = n >= 4 ? 0.5 : 0.65;
    const w = Math.min(4.2, (CONTENT_W - gap * (n - 1)) / n);
    const total = n * w + (n - 1) * gap;
    const x0 = MARGIN_X + (CONTENT_W - total) / 2;
    stepsRow = steps.map((s, i) => ({ id: s.id, box: { x: x0 + i * (w + gap), y, w, h } }));
    stepsRow.forEach((r, i) =>
      place(
        steps.find((s) => s.id === r.id)!,
        r.box,
        "step",
        i % 4,
      ),
    );
  };

  if (kind === "title-intro") {
    const bad = allowOnly(["agenda-chip", "paragraph"]);
    if (bad) return mismatch(bad);
    const chips = byType("agenda-chip"),
      subs = byType("paragraph");
    if (chips.length > 5) return mismatch(`${chips.length} agenda chips (max 5)`);
    if (subs.length > 1) return mismatch("more than one subtitle paragraph");
    if (subs[0]) place(subs[0], { x: MARGIN_X, y: 3.85, w: 10.2, h: 1.45 }, "subtitle");
    const gap = 0.25;
    const w = chips.length ? (CONTENT_W - gap * (chips.length - 1)) / chips.length : 0;
    chips.forEach((c, i) =>
      place(c, { x: MARGIN_X + i * (w + gap), y: 5.45, w, h: 1.25 }, "chip", i % 4),
    );
  } else if (kind === "key-concept") {
    const bad = allowOnly(["key-phrase", "paragraph", "callout", "card"]);
    if (bad) return mismatch(bad);
    const kp = byType("key-phrase");
    const others = visible.filter((e) => e.type !== "key-phrase");
    if (kp.length > 1) return mismatch("more than one key-phrase");
    if (others.length > 4) return mismatch(`${others.length} supporting elements (max 4)`);
    if (kp.length + others.length === 0) return mismatch("no content elements");
    if (kp[0]) {
      place(kp[0], { x: MARGIN_X, y: CONTENT_Y, w: 4.6, h: CONTENT_H }, "panel", 0);
      stackAuto(
        others,
        { x: 5.55, y: CONTENT_Y, w: SLIDE_W - MARGIN_X - 5.55, h: CONTENT_H },
        0.2,
        1.0,
        2.4,
        "card",
        (i) => i % 4,
      );
    } else
      stackAuto(
        others,
        { x: MARGIN_X, y: CONTENT_Y, w: CONTENT_W, h: CONTENT_H },
        0.3,
        1.2,
        4.5,
        "card",
        (i) => i % 4,
      );
  } else if (kind === "two-column-comparison" || kind === "three-card-overview") {
    const need = kind === "two-column-comparison" ? 2 : 3;
    const bad = allowOnly(["card", "paragraph", "callout", "key-phrase"]);
    if (bad) return mismatch(bad);
    const cards = byType("card");
    const band = visible.filter((e) => e.type !== "card");
    if (cards.length !== need)
      return mismatch(`needs exactly ${need} cards, found ${cards.length}`);
    if (band.length > 1) return mismatch("at most one supporting band element");
    const gap = kind === "two-column-comparison" ? 0.7 : 0.35;
    const w = (CONTENT_W - gap * (need - 1)) / need;
    const h = cardHeight(
      cards.map((c) => c.text ?? ""),
      w,
      STYLE_SPECS.card.pref,
      3.0,
      band.length ? 3.6 : 4.5,
    );
    const y0 = band.length ? CONTENT_Y : CONTENT_Y + (CONTENT_H - h) / 2;
    // cards keep reading order left-to-right
    cards.forEach((c, i) => {
      const box = { x: MARGIN_X + i * (w + gap), y: y0, w, h };
      place(c, box, "card", i);
      shapes.push({
        kind: "accent",
        shape: "rect",
        box: { x: box.x, y: box.y, w, h: 0.1 },
        accent: i,
      });
    });
    if (need === 2)
      cardPair = {
        a: cards[0]!.id,
        b: cards[1]!.id,
        gapX: MARGIN_X + w + gap / 2,
        y: y0 + 0.15,
        h: h - 0.3,
      };
    if (band[0])
      place(
        band[0],
        { x: MARGIN_X, y: y0 + h + 0.35, w: CONTENT_W, h: 1.05 },
        band[0].type === "key-phrase" ? "panel" : "callout",
        0,
      );
  } else if (kind === "process-sequence") {
    const bad = allowOnly(["process-step", "key-phrase", "callout", "paragraph", "card"]);
    if (bad) return mismatch(bad);
    const steps = byType("process-step");
    const kp = byType("key-phrase");
    const others = visible.filter((e) => e.type !== "process-step" && e.type !== "key-phrase");
    if (steps.length < 2 || steps.length > 5)
      return mismatch(`needs 2-5 process-steps, found ${steps.length}`);
    if (kp.length > 1) return mismatch("more than one key-phrase");
    if (others.length > 2)
      return mismatch(`${others.length} supporting elements (max 2 below the steps)`);
    const lower = kp.length + others.length > 0;
    // step boxes are as tall as the longest step needs at the readability target (plus air), within [2.0, 2.6]
    const stepW = Math.min(
      4.2,
      (CONTENT_W - (steps.length >= 4 ? 0.5 : 0.65) * (steps.length - 1)) / steps.length,
    );
    const stepNeed = Math.max(
      ...steps.map(
        (st) =>
          estimateTextFit(st.text ?? "", STYLE_SPECS.step.targetMin, stepW, true).neededHeight,
      ),
    );
    const stepH = Math.min(2.6, Math.max(lower ? 2.0 : 2.4, stepNeed + 0.2));
    placeSteps(stepsOrdered(steps), lower ? CONTENT_Y : CONTENT_Y + (CONTENT_H - stepH) / 2, stepH);
    const lowerY = CONTENT_Y + stepH + 0.4;
    const area: Box = { x: MARGIN_X, y: lowerY, w: CONTENT_W, h: CONTENT_BOTTOM - lowerY };
    if (kp[0]) {
      place(kp[0], { x: area.x, y: area.y, w: 4.6, h: area.h }, "panel", 0);
      stack(
        others,
        { x: area.x + 4.95, y: area.y, w: area.w - 4.95, h: area.h },
        0.25,
        1.5,
        "callout",
        (i) => (i + 1) % 4,
      );
    } else stack(others, area, 0.25, 1.2, "callout", (i) => i % 4);
  } else if (kind === "summary-takeaways") {
    const bad = allowOnly(["card", "paragraph", "callout", "key-phrase"]);
    if (bad) return mismatch(bad);
    if (visible.length < 1 || visible.length > 6)
      return mismatch(`needs 1-6 items, found ${visible.length}`);
    // one editable bullet paragraph per takeaway, in the plan's order; no stripes or boxes
    stackAuto(
      visible,
      { x: MARGIN_X, y: CONTENT_Y, w: CONTENT_W, h: CONTENT_H },
      0.16,
      0.6,
      1.0,
      "bullet",
    );
  } else {
    // cards-and-steps
    const bad = allowOnly(["card", "process-step"]);
    if (bad) return mismatch(bad);
    const cards = byType("card"),
      steps = byType("process-step");
    if (cards.length !== 2) return mismatch(`needs exactly 2 cards, found ${cards.length}`);
    if (steps.length < 1 || steps.length > 4)
      return mismatch(`needs 1-4 process-steps, found ${steps.length}`);
    const gap = 0.7,
      w = (CONTENT_W - gap) / 2,
      h = 2.2;
    cards.forEach((c, i) => {
      const box = { x: MARGIN_X + i * (w + gap), y: CONTENT_Y, w, h };
      place(c, box, "card", i);
      shapes.push({
        kind: "accent",
        shape: "rect",
        box: { x: box.x, y: box.y, w, h: 0.1 },
        accent: i,
      });
    });
    cardPair = {
      a: cards[0]!.id,
      b: cards[1]!.id,
      gapX: MARGIN_X + w + gap / 2,
      y: CONTENT_Y + 0.15,
      h: h - 0.3,
    };
    placeSteps(stepsOrdered(steps), CONTENT_Y + h + 0.6, 1.9);
  }

  // ---- decorative elements (non-instructional; at most two, top-right) ----
  const decorative: LayoutOutput["decorative"] = [];
  let drawn = 0;
  for (const d of decor) {
    const shape = normalizeDecor(d.shape ?? null);
    if (!shape) {
      diag(
        "info",
        "decorative-unknown",
        d.id,
        `decorative shape "${d.shape ?? ""}" is not drawn (unknown shape)`,
      );
      decorative.push({ elementId: d.id, shape: d.shape ?? null, drawn: false });
      continue;
    }
    if ((d.shape ?? "").includes("arrow"))
      diag(
        "info",
        "decorative-suppressed",
        d.id,
        `decorative arrow glyph suppressed: arrows are reserved for declared relationships`,
      );
    if (drawn >= 2) {
      diag(
        "warning",
        "decorative-suppressed",
        d.id,
        "more than two decorative shapes: extra decoration not drawn",
      );
      decorative.push({ elementId: d.id, shape: d.shape ?? null, drawn: false });
      continue;
    }
    shapes.push({
      kind: "decor",
      shape,
      box: { x: SLIDE_W - MARGIN_X - 0.75 - drawn * 0.9, y: 0.5, w: 0.75, h: 0.75 },
      elementId: d.id,
      accent: dark ? 2 : 1,
    });
    decorative.push({ elementId: d.id, shape: d.shape ?? null, drawn: true });
    drawn++;
  }

  // ---- relationships: draw only what is declared ----
  const relations: ManifestRelation[] = [];
  const boxOf = (id: string) => texts.find((t) => t.id === id)?.box;
  const groups = new Map<string, string[]>();
  const parent = new Map<string, string>();
  const find = (a: string): string =>
    parent.get(a) === undefined || parent.get(a) === a ? a : find(parent.get(a)!);
  for (const r of plan.relations ?? []) {
    const entry = (rendered: boolean, glyph: ManifestRelation["glyph"]): ManifestRelation => ({
      relationId: r.id,
      type: r.type,
      from: r.from,
      to: r.to,
      rendered,
      glyph,
    });
    if (r.type === "none") {
      relations.push(entry(false, null));
      continue;
    }
    if (r.type === "grouping") {
      parent.set(find(r.from), find(r.to));
      relations.push(entry(false, null));
      continue;
    }
    if (r.type === "sequence" || r.type === "cause") {
      const ia = stepsRow.findIndex((s) => s.id === r.from),
        ib = stepsRow.findIndex((s) => s.id === r.to);
      if (ia >= 0 && ib === ia + 1) {
        const a = stepsRow[ia]!.box,
          b = stepsRow[ib]!.box;
        shapes.push({
          kind: "connector",
          shape: "arrow",
          relationId: r.id,
          box: { x: a.x + a.w + 0.1, y: a.y + a.h / 2, w: b.x - (a.x + a.w) - 0.2, h: 0 },
        });
        relations.push(entry(true, "arrow"));
      } else {
        diag(
          "warning",
          "relation-not-rendered",
          r.id,
          `${r.type} relation ${r.from} -> ${r.to} cannot be drawn in layout "${kind}" (arrows only join adjacent process steps); it is validated but not shown`,
        );
        relations.push(entry(false, null));
      }
      continue;
    }
    // contrast | juxtaposition
    if (
      cardPair &&
      ((r.from === cardPair.a && r.to === cardPair.b) ||
        (r.from === cardPair.b && r.to === cardPair.a))
    ) {
      shapes.push({
        kind: "divider",
        shape: "line",
        relationId: r.id,
        box: { x: cardPair.gapX, y: cardPair.y, w: 0, h: cardPair.h },
      });
      relations.push(entry(true, "divider"));
    } else if (r.type === "juxtaposition") {
      diag(
        "info",
        "relation-no-glyph",
        r.id,
        `juxtaposition ${r.from}/${r.to}: shown by placement only (no glyph in layout "${kind}")`,
      );
      relations.push(entry(false, null));
    } else {
      diag(
        "warning",
        "relation-not-rendered",
        r.id,
        `contrast relation ${r.from}/${r.to} has no separator in layout "${kind}"; it is validated but not shown`,
      );
      relations.push(entry(false, null));
    }
  }
  // grouping containers
  for (const r of plan.relations ?? []) {
    if (r.type !== "grouping") continue;
    for (const id of [r.from, r.to]) {
      const root = find(id);
      groups.set(root, [...new Set([...(groups.get(root) ?? []), id])]);
    }
  }
  for (const [, members] of groups) {
    const rels = (plan.relations ?? []).filter(
      (r) => r.type === "grouping" && members.includes(r.from) && members.includes(r.to),
    );
    const relId = rels[0]?.id ?? null;
    const missing = members.filter((id) => !boxOf(id));
    if (missing.length > 0 || members.length < 2) {
      // A group whose members cannot all be located is never drawn as a (misleading) partial container.
      diag(
        "blocking",
        "grouping-member-unresolved",
        relId,
        `grouping of ${members.join(", ")}: member(s) ${missing.join(", ") || "(none)"} have no placed text box in layout "${kind}"; the group is not drawn`,
      );
      continue;
    }
    const bs = members.map((id) => boxOf(id)!);
    // Container = union of ALL member boxes plus uniform padding.
    const x = Math.min(...bs.map((b) => b.x)) - GROUP_PAD,
      y = Math.min(...bs.map((b) => b.y)) - GROUP_PAD;
    const x2 = Math.max(...bs.map((b) => b.x + b.w)) + GROUP_PAD,
      y2 = Math.max(...bs.map((b) => b.y + b.h)) + GROUP_PAD;
    const container: Box = { x, y, w: x2 - x, h: y2 - y };
    if (x < -EPS || y < -EPS || x2 > SLIDE_W + EPS || y2 > SLIDE_H + EPS) {
      diag(
        "blocking",
        "grouping-out-of-bounds",
        relId,
        `grouping of ${members.join(", ")} needs a container of ${container.w.toFixed(2)}x${container.h.toFixed(2)}in at (${x.toFixed(2)}, ${y.toFixed(2)}) that extends outside the slide; the group is not drawn`,
      );
      continue;
    }
    // A non-member (text or decoration) must clear the container by GROUP_CLEARANCE, otherwise the border would
    // touch or cut through it and read as if that element belonged to (or was excluded from) the group.
    const grown: Box = {
      x: x - GROUP_CLEARANCE,
      y: y - GROUP_CLEARANCE,
      w: container.w + 2 * GROUP_CLEARANCE,
      h: container.h + 2 * GROUP_CLEARANCE,
    };
    const intruder =
      texts.find((t) => !members.includes(t.id) && overlaps(t.box, grown))?.id ??
      shapes.find((sh) => sh.kind === "decor" && overlaps(sh.box, grown))?.elementId ??
      null;
    if (intruder) {
      diag(
        "warning",
        "relation-not-rendered",
        relId,
        `grouping of ${members.join(", ")} cannot be shown as a container: ${intruder} is not a declared member but lies within ${GROUP_CLEARANCE}in of its border; validated but not shown`,
      );
      continue;
    }
    shapes.unshift({
      kind: "container",
      shape: "rect",
      box: container,
      relationId: relId ?? undefined,
    });
    for (const r of rels) {
      const m = relations.find((x) => x.relationId === r.id);
      if (m) {
        m.rendered = true;
        m.glyph = "container";
      }
    }
  }

  // ---- font fitting (never truncates; overflow is a blocking diagnostic) ----
  for (const t of texts) {
    const spec = STYLE_SPECS[t.style];
    const fitBox = t.style === "bullet" ? { w: t.box.w - BULLET_INDENT_IN, h: t.box.h } : t.box;
    const choice = chooseFontSize(t.text, spec.pref, spec.min, fitBox, spec.bold);
    t.fontPt = choice.fontPt;
    if (!choice.fits)
      diag(
        "blocking",
        "text-overflow",
        t.isTitle ? null : t.id,
        `${t.isTitle ? "title" : t.id}: text needs ~${choice.fit.neededHeight.toFixed(2)}in${choice.fit.wordTooWide ? " (a word is wider than the box)" : ""} at the minimum ${spec.min}pt but the box is ${t.box.h.toFixed(2)}in high; the text is NOT truncated`,
      );
    else if (choice.fontPt < spec.pref)
      diag(
        "info",
        "font-shrunk",
        t.isTitle ? null : t.id,
        `${t.isTitle ? "title" : t.id}: font reduced from ${spec.pref}pt to ${choice.fontPt}pt to fit`,
      );
    if (choice.fontPt < spec.targetMin)
      diag(
        "warning",
        "font-below-target",
        t.isTitle ? null : t.id,
        `${t.isTitle ? "title" : t.id}: ${choice.fontPt}pt is below the ${spec.targetMin}pt readability target for this role`,
      );
  }

  // ---- geometry checks ----
  const sized = [
    ...texts.map((t) => ({ id: t.id, box: t.box, text: true })),
    ...shapes
      .filter(
        (s) =>
          s.kind === "decor" ||
          s.kind === "container" ||
          s.kind === "connector" ||
          s.kind === "divider",
      )
      .map((s) => ({ id: s.elementId ?? s.relationId ?? s.kind, box: s.box, text: false })),
  ];
  for (const s of sized) {
    const b = s.box;
    if (b.x < -EPS || b.y < -EPS || b.x + b.w > SLIDE_W + EPS || b.y + b.h > SLIDE_H + EPS)
      diag(
        "blocking",
        "shape-out-of-bounds",
        s.id,
        `${s.id} extends outside the ${SLIDE_W}x${SLIDE_H}in slide`,
      );
    else if (s.text && (b.x < 0.5 - EPS || b.x + b.w > SLIDE_W - 0.5 + EPS))
      diag("warning", "margin-tight", s.id, `${s.id} is closer than 0.5in to a slide edge`);
  }
  const flat = [
    ...texts.map((t) => ({ id: t.id, box: t.box })),
    ...shapes
      .filter((s) => s.kind === "decor")
      .map((s) => ({ id: s.elementId ?? "decor", box: s.box })),
  ];
  for (let i = 0; i < flat.length; i++)
    for (let j = i + 1; j < flat.length; j++) {
      if (overlaps(flat[i]!.box, flat[j]!.box))
        diag("blocking", "shape-overlap", flat[j]!.id, `${flat[i]!.id} overlaps ${flat[j]!.id}`);
    }

  texts.sort((a, b) => a.readingIndex - b.readingIndex);
  return { layout: kind, dark, texts, shapes, relations, decorative, diagnostics };
}

/** Content-aware card height: enough for the longest card at the preferred size plus breathing room, within [minH, maxH]. */
function cardHeight(texts: string[], w: number, pref: number, minH: number, maxH: number): number {
  const need = Math.max(...texts.map((t) => estimateTextFit(t, pref, w, false).neededHeight));
  return Math.min(maxH, Math.max(minH, need + 1.0));
}

function overlaps(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS
  );
}

function normalizeDecor(shape: string | null): string | null {
  const s = (shape ?? "").toLowerCase();
  if (s === "circle" || s === "ellipse") return "circle";
  if (s === "dots") return "dots";
  if (s === "rect" || s === "rectangle" || s === "square") return "rect";
  if (s.startsWith("document")) return "document";
  return null;
}

export function isLayoutOutput(
  x: LayoutOutput | { diagnostics: RenderDiagnostic[] },
): x is LayoutOutput {
  return "layout" in x;
}
export type { PlanRelation };
