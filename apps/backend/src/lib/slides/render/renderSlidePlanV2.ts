import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import PptxGenJS from "pptxgenjs";
import { slideSchema, type PlanValidationState, type Slide } from "@ai-course-builder/shared";
import { evaluatePlanApproval } from "../reviewItems";
import { validateSlidePlans, type PlanValidationResult } from "../slidePlanValidator";
import {
  BULLET_INDENT_PT,
  isLayoutOutput,
  layoutSlide,
  type LayoutOutput,
  type PlacedShape,
  type PlacedText,
} from "./layoutEngine";
import type {
  ContentManifest,
  ManifestSlide,
  RenderDiagnostic,
  RenderResult,
  RenderSlidePlanInput,
  RenderStatus,
} from "./renderTypes";
import { INSET_X_PT, INSET_Y_PT } from "./textMetrics";
import { resolveSpeakerNotes } from "./speakerNotes";

/**
 * Pre-15C Milestone P2. ISOLATED, EXPERIMENTAL PptxGenJS renderer for validated Slide Plan v2.
 *
 * - Not wired into slides.service, any route, worker or provider registry. Gamma stays the intended slide provider and the
 *   existing `pptxgenjsProvider` is untouched. Output is an evaluation artifact, never a persisted approved deck.
 * - Does NOT accept a validation result: P1 `validateSlidePlans` is recomputed here from the slides and the
 *   authoritative approved script.
 * - Draws only text that exists in the plan (verbatim) and glyphs for declared relationships. No LLM, no network.
 */
export const RENDERER_VERSION = "p2-experimental-1";
export const FONT_FACE = "Calibri";

const ACC = ["0F766E", "4338CA", "B45309", "BE123C"];
const TINT = ["E6F4F1", "E8E7FA", "FEF3C7", "FDE8EC"];
const INK = "1E293B";
const NAVY = "14213D";
const MUTED = "475569";
const BORDER = "CBD5E1";
const BG_LIGHT = "F8FAFC";
const BG_DARK = "0F1B33";

export async function renderSlidePlanV2(input: RenderSlidePlanInput): Promise<RenderResult> {
  const mode = input.mode === "evaluation" ? "evaluation" : "strict"; // anything else fails closed
  const diagnostics: RenderDiagnostic[] = [];
  const emptyValidation = (state: PlanValidationState): PlanValidationResult => ({
    state,
    layers: {},
    items: [],
    reviewItems: [],
    reviewGroups: [],
    warnings: [],
    resolved: {},
    stats: { slides: 0, planSlides: 0, legacySlides: 0, elements: 0, relations: 0 },
  });
  let validation: PlanValidationResult = emptyValidation("INCONCLUSIVE");
  const base = (status: RenderStatus, extra: Partial<RenderResult> = {}): RenderResult => ({
    success: false,
    status,
    mode,
    validationState: validation.state,
    reviewPending: false,
    approvalEstablished: false,
    outputPath: null,
    buffer: null,
    slideCount: 0,
    layouts: [],
    diagnostics,
    manifest: null,
    validation,
    ...extra,
  });

  try {
    // 1. Recompute P1 validation. Any caller-supplied validation result is not even part of the input type.
    validation = validateSlidePlans(
      input.slides,
      input.approvedScript,
      input.validatorOptions ?? {},
    );
    if (validation.state === "FAIL" || validation.state === "INCONCLUSIVE") {
      const code = validation.state === "FAIL" ? "validation-fail" : "validation-inconclusive";
      for (const it of validation.items.filter((i) => i.state === validation.state).slice(0, 25)) {
        diagnostics.push({
          severity: "blocking",
          code,
          slideId: it.slideId,
          elementId: it.elementId,
          message: `${it.check}: ${it.message}`,
        });
      }
      return base("blocked");
    }

    // 2. Review gate.
    const reviewPending = validation.state === "NEEDS_HUMAN_REVIEW";
    let approvalEstablished = false;
    if (mode === "strict") {
      const ev = evaluatePlanApproval(validation, input.reviewDecisions ?? [], {
        scriptVersionId: input.approvedScript.scriptVersionId,
      });
      if (!ev.approvable) {
        diagnostics.push({
          severity: "blocking",
          code: "approval-required",
          slideId: null,
          elementId: null,
          message: `strict mode needs verified approval (${ev.status}): ${ev.reason}`,
        });
        return base("blocked", { reviewPending });
      }
      approvalEstablished = true;
    }

    // 3. Parse (guaranteed to succeed after a non-FAIL validation) and lay out every slide.
    const slides = (input.slides as unknown[]).map((s) => slideSchema.parse(s)) as Slide[];
    const layouts: { slide: Slide; out: LayoutOutput }[] = [];
    const layoutSummary: RenderResult["layouts"] = [];
    let unplaceable = false;
    for (const slide of slides) {
      const plan = slide.plan!;
      const out = layoutSlide(slide.id, plan);
      diagnostics.push(...out.diagnostics);
      if (!isLayoutOutput(out)) {
        unplaceable = true;
        layoutSummary.push({ slideId: slide.id, layoutIntent: plan.layoutIntent, layout: null });
        continue;
      }
      layoutSummary.push({
        slideId: slide.id,
        layoutIntent: plan.layoutIntent,
        layout: out.layout,
      });
      layouts.push({ slide, out });
    }
    diagnostics.push({
      severity: "info",
      code: "font-fallback-risk",
      slideId: null,
      elementId: null,
      message: `text is set in ${FONT_FACE}; machines without it substitute another font and wrapping can differ. Geometry checks are estimates (see textMetrics.ts).`,
    });
    if (unplaceable)
      return base("blocked", { reviewPending, slideCount: slides.length, layouts: layoutSummary });

    // 4. Speaker notes (verbatim script excerpts).
    const notesBySlide = new Map<string, ReturnType<typeof resolveSpeakerNotes>>();
    for (const { slide } of layouts) {
      const plan = slide.plan!;
      const notes = resolveSpeakerNotes(input.approvedScript, validation, slide.id, plan);
      notesBySlide.set(slide.id, notes);
      if (!notes)
        diagnostics.push({
          severity: (plan.narration ?? []).length ? "blocking" : "warning",
          code: "notes-missing",
          slideId: slide.id,
          elementId: null,
          message: (plan.narration ?? []).length
            ? "narration references could not be resolved to script text"
            : "slide has no narration references; no speaker notes written",
        });
      else if (notes.reused)
        diagnostics.push({
          severity: "info",
          code: "notes-reused",
          slideId: slide.id,
          elementId: null,
          message: "notes reuse narration declared as intentionally reused",
        });
    }

    const blockingLayout = diagnostics.some((d) => d.severity === "blocking");
    if (blockingLayout && mode === "strict")
      return base("blocked", { reviewPending, slideCount: slides.length, layouts: layoutSummary });

    // 5. Draw.
    const pptx = new PptxGenJS();
    pptx.layout = "LAYOUT_WIDE";
    pptx.title = input.deckTitle ?? "Slide Plan v2 evaluation render";
    pptx.subject = approvalEstablished
      ? "Rendered from a validated and approved Slide Plan v2"
      : reviewPending
        ? "EVALUATION RENDER - semantic review pending - not an approved deck"
        : "EVALUATION RENDER - not an approved deck";
    pptx.company = "AI Course Builder (P2 experimental)";
    for (const { slide, out } of layouts)
      drawSlide(pptx, out, notesBySlide.get(slide.id)?.text ?? null);

    const buffer = (await pptx.write({ outputType: "nodebuffer" })) as Buffer;
    let outputPath: string | null = null;
    if (input.outputPath) {
      mkdirSync(dirname(input.outputPath), { recursive: true });
      writeFileSync(input.outputPath, buffer);
      outputPath = input.outputPath;
    }

    const manifest = buildManifest(
      layouts,
      notesBySlide,
      validation,
      input,
      mode,
      reviewPending,
      approvalEstablished,
    );
    return base(blockingLayout ? "rendered-with-layout-errors" : "rendered", {
      success: !blockingLayout,
      reviewPending,
      approvalEstablished,
      outputPath,
      buffer,
      slideCount: slides.length,
      layouts: layoutSummary,
      manifest,
    });
  } catch (error) {
    diagnostics.push({
      severity: "blocking",
      code: "render-failure",
      slideId: null,
      elementId: null,
      message: `rendering failed: ${error instanceof Error ? error.message : "unknown error"}`,
    });
    return base("failed");
  }
}

function drawSlide(pptx: PptxGenJS, out: LayoutOutput, notes: string | null): void {
  const slide = pptx.addSlide();
  slide.background = { color: out.dark ? BG_DARK : BG_LIGHT };
  const order: Record<PlacedShape["kind"], number> = {
    container: 0,
    accent: 1,
    decor: 2,
    divider: 3,
    connector: 4,
  };
  const pre = out.shapes
    .filter((s) => s.kind === "container" || s.kind === "decor")
    .sort((a, b) => order[a.kind] - order[b.kind]);
  for (const s of pre) drawShape(pptx, slide, s, out.dark);
  for (const t of out.texts) drawText(pptx, slide, t);
  // accent strips/bars sit ON TOP of the cards they decorate (cards inset their text, so they never cover it)
  for (const s of out.shapes.filter((x) => x.kind === "accent"))
    drawShape(pptx, slide, s, out.dark);
  for (const s of out.shapes.filter((x) => x.kind === "divider" || x.kind === "connector"))
    drawShape(pptx, slide, s, out.dark);
  if (notes) slide.addNotes(notes);
}

function drawShape(pptx: PptxGenJS, slide: PptxGenJS.Slide, s: PlacedShape, dark: boolean): void {
  const T = pptx.ShapeType;
  const b = s.box;
  const accent = ACC[(s.accent ?? 0) % 4]!;
  const tint = TINT[(s.accent ?? 0) % 4]!;
  if (s.kind === "container") {
    slide.addShape(T.roundRect, {
      x: b.x,
      y: b.y,
      w: b.w,
      h: b.h,
      rectRadius: 0.12,
      fill: { color: "DCE4EE" },
      line: { color: "94A3B8", width: 1.25 },
    });
  } else if (s.kind === "accent") {
    slide.addShape(T.rect, {
      x: b.x,
      y: b.y,
      w: b.w,
      h: b.h,
      fill: { color: accent },
      line: { color: accent, width: 0 },
    });
  } else if (s.kind === "decor") {
    const line = dark ? "5B6B8C" : accent;
    if (s.shape === "circle")
      slide.addShape(T.ellipse, {
        x: b.x,
        y: b.y,
        w: b.w,
        h: b.h,
        fill: { color: dark ? "1E3A5F" : tint },
        line: { color: line, width: 1.5 },
      });
    else if (s.shape === "dots")
      for (let i = 0; i < 3; i++)
        slide.addShape(T.ellipse, {
          x: b.x + i * 0.27,
          y: b.y + b.h / 2 - 0.1,
          w: 0.2,
          h: 0.2,
          fill: { color: line },
          line: { color: line, width: 0 },
        });
    else if (s.shape === "document")
      slide.addShape(T.snip1Rect, {
        x: b.x + 0.1,
        y: b.y,
        w: b.w - 0.2,
        h: b.h,
        fill: { color: dark ? "1E3A5F" : tint },
        line: { color: line, width: 1.5 },
      });
    else
      slide.addShape(T.roundRect, {
        x: b.x,
        y: b.y,
        w: b.w,
        h: b.h,
        rectRadius: 0.1,
        line: { color: line, width: 1.5 },
      });
  } else if (s.kind === "divider") {
    slide.addShape(T.line, {
      x: b.x,
      y: b.y,
      w: 0,
      h: b.h,
      line: { color: BORDER, width: 1.5, dashType: "dash" },
    });
  } else {
    slide.addShape(T.line, {
      x: b.x,
      y: b.y,
      w: b.w,
      h: 0,
      line: { color: MUTED, width: 2.5, endArrowType: "triangle" },
    });
  }
}

function drawText(pptx: PptxGenJS, slide: PptxGenJS.Slide, t: PlacedText): void {
  const T = pptx.ShapeType;
  const accent = ACC[t.accent % 4]!;
  const tint = TINT[t.accent % 4]!;
  const common = {
    x: t.box.x,
    y: t.box.y,
    w: t.box.w,
    h: t.box.h,
    fontFace: FONT_FACE,
    fontSize: t.fontPt,
    bold: t.bold,
    align: "left" as const,
    valign: t.valign,
    fit: "none" as const,
    wrap: true,
    margin: [INSET_Y_PT, INSET_X_PT, INSET_Y_PT, INSET_X_PT] as [number, number, number, number],
  };
  switch (t.style) {
    case "title":
      slide.addText(t.text, { ...common, color: NAVY });
      break;
    case "title-hero":
      slide.addText(t.text, { ...common, color: "FFFFFF" });
      break;
    case "subtitle":
      slide.addText(t.text, { ...common, color: "CBD5E1" });
      break;
    case "chip":
      slide.addText(t.text, {
        ...common,
        shape: T.roundRect,
        rectRadius: 0.12,
        align: "center",
        color: "FFFFFF",
        fill: { color: "1E3A5F" },
        line: { color: ACC[t.accent % 4]!, width: 2 },
      });
      break;
    case "card":
      slide.addText(t.text, {
        ...common,
        shape: T.roundRect,
        rectRadius: 0.06,
        color: INK,
        fill: { color: "FFFFFF" },
        line: { color: BORDER, width: 1 },
      });
      break;
    case "step":
      slide.addText(t.text, {
        ...common,
        shape: T.roundRect,
        rectRadius: 0.1,
        align: "center",
        color: NAVY,
        fill: { color: tint },
        line: { color: accent, width: 2 },
      });
      break;
    case "panel":
      slide.addText(t.text, {
        ...common,
        shape: T.roundRect,
        rectRadius: 0.06,
        color: "FFFFFF",
        fill: { color: accent },
        line: { color: accent, width: 0 },
        margin: [12, 16, 12, 16],
      });
      break;
    case "callout":
      slide.addText(t.text, {
        ...common,
        shape: T.roundRect,
        rectRadius: 0.06,
        color: INK,
        fill: { color: "FFFFFF" },
        line: { color: BORDER, width: 1 },
      });
      break;
    case "bullet":
      // a native, editable bullet paragraph inside one very light neutral rounded card (no per-item colour)
      slide.addText(t.text, {
        ...common,
        shape: T.roundRect,
        rectRadius: 0.06,
        color: INK,
        fill: { color: "F1F5F9" },
        line: { color: "E2E8F0", width: 0.75 },
        bullet: { indent: BULLET_INDENT_PT },
      });
      break;
    default:
      slide.addText(t.text, {
        ...common,
        shape: T.rect,
        color: INK,
        fill: { color: "FFFFFF" },
        line: { color: BORDER, width: 1 },
      });
      break;
  }
}

function buildManifest(
  layouts: { slide: Slide; out: LayoutOutput }[],
  notesBySlide: Map<string, ReturnType<typeof resolveSpeakerNotes>>,
  validation: PlanValidationResult,
  input: RenderSlidePlanInput,
  mode: "strict" | "evaluation",
  reviewPending: boolean,
  approvalEstablished: boolean,
): ContentManifest {
  const slides: ManifestSlide[] = layouts.map(({ slide, out }) => {
    const notes = notesBySlide.get(slide.id) ?? null;
    return {
      slideId: slide.id,
      order: slide.order,
      layoutIntent: slide.plan!.layoutIntent,
      layout: out.layout,
      elements: out.texts.map((t) => ({
        elementId: t.id,
        role: t.isTitle ? ("title" as const) : ("element" as const),
        type: t.type,
        provenance: t.provenance,
        text: t.text,
        sources: t.sources,
        readingIndex: t.readingIndex,
        box: { ...t.box },
        fontPt: t.fontPt,
      })),
      decorative: out.decorative,
      relations: out.relations,
      notes: notes
        ? { text: notes.text, sourceSpans: notes.sourceSpans, reused: notes.reused }
        : null,
    };
  });
  return {
    rendererVersion: RENDERER_VERSION,
    mode,
    scriptVersionId: input.approvedScript.scriptVersionId,
    validationState: validation.state,
    reviewPending,
    approvalEstablished,
    notApprovedProductionDeck: true,
    reviewItemIds: validation.reviewItems.map((r) => r.id),
    slides,
  };
}
