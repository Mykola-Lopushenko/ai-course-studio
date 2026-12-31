import PptxGenJS from "pptxgenjs";
import type { Slide, SlideLayout } from "@ai-course-builder/shared";
import type { PresentationProvider, RenderPresentationInput, RenderedPresentation } from "./types";
import { PresentationRenderError } from "./types";

/**
 * Task 7. The project's initial (and for now, only) PresentationProvider
 * implementation. All PptxGenJS-specific code lives in this one file, per
 * the Task 7 requirement "keep library-specific logic inside the
 * provider" - slides.service.ts and everything upstream of it only ever
 * see the PresentationProvider interface (types.ts) and a Buffer back.
 *
 * Renders native, editable PowerPoint content - real text boxes, shapes,
 * and bullet lists via PptxGenJS's object model - never a screenshot/image
 * pasted onto a blank slide. A small, fixed set of layouts (see
 * SlideLayout in packages/shared/src/schemas/slide.ts) keeps this a
 * "reliable simple layout" rather than a design engine, per Task 7's own
 * instruction.
 */

const THEME = {
  slideWidthIn: 13.333,
  slideHeightIn: 7.5,
  marginIn: 0.6,
  fontFace: "Calibri",
  colors: {
    background: "FFFFFF",
    title: "1F2937",
    body: "374151",
    muted: "9CA3AF",
    accent: "2563EB",
    dividerBackground: "1E3A8A",
    dividerText: "FFFFFF",
    calloutBackground: "EFF6FF",
    calloutBorder: "2563EB",
    placeholderBorder: "9CA3AF",
    placeholderText: "6B7280",
  },
} as const;

const CONTENT_X = THEME.marginIn;
const CONTENT_W = THEME.slideWidthIn - THEME.marginIn * 2;
const TITLE_Y = 0.45;
const TITLE_H = 1.0;
const BODY_Y = 1.7;
const BODY_H = THEME.slideHeightIn - BODY_Y - 0.6;

/**
 * Basic overflow safeguard (Task 7: "implement reasonable safeguards
 * against obvious overflow") - a simple length-based heuristic rather than
 * real text-measurement layout, per "prefer a reliable simple layout over
 * complicated design logic." Long titles/bullet text shrink one or two
 * steps instead of being left to clip or spill off the slide.
 */
function fontSizeFor(text: string, { base, long, veryLong }: { base: number; long: number; veryLong: number }): number {
  if (text.length > 220) return veryLong;
  if (text.length > 110) return long;
  return base;
}

function bulletFontSize(bullets: string[]): number {
  const totalLength = bullets.reduce((sum, b) => sum + b.length, 0);
  if (bullets.length > 7 || totalLength > 500) return 14;
  if (bullets.length > 5 || totalLength > 320) return 16;
  return 18;
}

function addFooter(slide: PptxGenJS.Slide, lessonTitle: string, pageNumber: number, totalPages: number) {
  slide.addText(lessonTitle, {
    x: CONTENT_X,
    y: THEME.slideHeightIn - 0.45,
    w: CONTENT_W - 1.2,
    h: 0.3,
    fontFace: THEME.fontFace,
    fontSize: 10,
    color: THEME.colors.muted,
    align: "left",
  });
  slide.addText(`${pageNumber} / ${totalPages}`, {
    x: THEME.slideWidthIn - THEME.marginIn - 1.0,
    y: THEME.slideHeightIn - 0.45,
    w: 1.0,
    h: 0.3,
    fontFace: THEME.fontFace,
    fontSize: 10,
    color: THEME.colors.muted,
    align: "right",
  });
}

/** Renders the visual-direction placeholder (Task 7 "VISUAL PLACEHOLDERS")
 * as an editable dashed box with its description - never a real image,
 * since no image-generation/sourcing pipeline exists in this repository
 * yet. The underlying `visual` data is preserved as-is on the persisted
 * slide regardless of how it's drawn here, so a future task can replace
 * this box with real media without any schema change. */
function addVisualPlaceholder(
  slide: PptxGenJS.Slide,
  visual: NonNullable<Slide["visual"]>,
  rect: { x: number; y: number; w: number; h: number },
) {
  slide.addShape("rect", {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
    fill: { color: "F9FAFB" },
    line: { color: THEME.colors.placeholderBorder, width: 1, dashType: "dash" },
  });
  const kindLabel = visual.kind.charAt(0).toUpperCase() + visual.kind.slice(1);
  slide.addText(
    [
      { text: `Suggested ${kindLabel.toLowerCase()}\n`, options: { bold: true, breakLine: true } },
      { text: visual.description },
    ],
    {
      x: rect.x + 0.2,
      y: rect.y + 0.2,
      w: rect.w - 0.4,
      h: rect.h - 0.4,
      fontFace: THEME.fontFace,
      fontSize: 12,
      color: THEME.colors.placeholderText,
      align: "center",
      valign: "middle",
      wrap: true,
    },
  );
}

function addBullets(
  slide: PptxGenJS.Slide,
  bullets: string[],
  rect: { x: number; y: number; w: number; h: number },
) {
  if (bullets.length === 0) return;
  slide.addText(
    bullets.map((text) => ({ text, options: { bullet: { indent: 18 }, breakLine: true } })),
    {
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
      fontFace: THEME.fontFace,
      fontSize: bulletFontSize(bullets),
      color: THEME.colors.body,
      valign: "top",
      wrap: true,
      lineSpacingMultiple: 1.25,
    },
  );
}

function renderTitleSlide(pres: PptxGenJS, deck: RenderPresentationInput, slideData: Slide): PptxGenJS.Slide {
  const slide = pres.addSlide();
  slide.background = { color: THEME.colors.background };
  slide.addText(slideData.title, {
    x: THEME.marginIn,
    y: 2.6,
    w: THEME.slideWidthIn - THEME.marginIn * 2,
    h: 1.4,
    fontFace: THEME.fontFace,
    fontSize: fontSizeFor(slideData.title, { base: 40, long: 32, veryLong: 26 }),
    bold: true,
    color: THEME.colors.title,
    align: "center",
    valign: "middle",
  });
  if (slideData.subtitle) {
    slide.addText(slideData.subtitle, {
      x: THEME.marginIn,
      y: 4.05,
      w: THEME.slideWidthIn - THEME.marginIn * 2,
      h: 0.8,
      fontFace: THEME.fontFace,
      fontSize: 20,
      color: THEME.colors.muted,
      align: "center",
    });
  }
  slide.addText(deck.courseTitle, {
    x: THEME.marginIn,
    y: THEME.slideHeightIn - 0.8,
    w: THEME.slideWidthIn - THEME.marginIn * 2,
    h: 0.4,
    fontFace: THEME.fontFace,
    fontSize: 12,
    color: THEME.colors.muted,
    align: "center",
  });
  return slide;
}

function renderSectionDivider(pres: PptxGenJS, slideData: Slide, pageNumber: number, totalPages: number, deck: RenderPresentationInput): PptxGenJS.Slide {
  const slide = pres.addSlide();
  slide.background = { color: THEME.colors.dividerBackground };
  slide.addText(slideData.title, {
    x: THEME.marginIn,
    y: 3.0,
    w: THEME.slideWidthIn - THEME.marginIn * 2,
    h: 1.2,
    fontFace: THEME.fontFace,
    fontSize: fontSizeFor(slideData.title, { base: 34, long: 28, veryLong: 22 }),
    bold: true,
    color: THEME.colors.dividerText,
    align: "center",
    valign: "middle",
  });
  if (slideData.subtitle) {
    slide.addText(slideData.subtitle, {
      x: THEME.marginIn,
      y: 4.2,
      w: THEME.slideWidthIn - THEME.marginIn * 2,
      h: 0.6,
      fontFace: THEME.fontFace,
      fontSize: 16,
      color: "E0E7FF",
      align: "center",
    });
  }
  addFooter(slide, deck.lessonTitle, pageNumber, totalPages);
  return slide;
}

function renderTitleAndContent(
  pres: PptxGenJS,
  deck: RenderPresentationInput,
  slideData: Slide,
  pageNumber: number,
  totalPages: number,
): PptxGenJS.Slide {
  const slide = pres.addSlide();
  slide.background = { color: THEME.colors.background };
  slide.addText(slideData.title, {
    x: CONTENT_X,
    y: TITLE_Y,
    w: CONTENT_W,
    h: TITLE_H,
    fontFace: THEME.fontFace,
    fontSize: fontSizeFor(slideData.title, { base: 28, long: 24, veryLong: 20 }),
    bold: true,
    color: THEME.colors.title,
    valign: "top",
  });
  if (slideData.subtitle) {
    slide.addText(slideData.subtitle, {
      x: CONTENT_X,
      y: TITLE_Y + 0.6,
      w: CONTENT_W,
      h: 0.4,
      fontFace: THEME.fontFace,
      fontSize: 14,
      italic: true,
      color: THEME.colors.muted,
    });
  }

  const bullets = slideData.bullets ?? [];
  const hasVisual = Boolean(slideData.visual) && slideData.layout !== "two_column";

  if (slideData.layout === "two_column" && bullets.length > 0) {
    const mid = Math.ceil(bullets.length / 2);
    const colW = (CONTENT_W - 0.4) / 2;
    addBullets(slide, bullets.slice(0, mid), { x: CONTENT_X, y: BODY_Y, w: colW, h: BODY_H });
    addBullets(slide, bullets.slice(mid), { x: CONTENT_X + colW + 0.4, y: BODY_Y, w: colW, h: BODY_H });
  } else if (slideData.layout === "callout" && bullets.length > 0) {
    const [headline, ...rest] = bullets;
    slide.addShape("roundRect", {
      x: CONTENT_X,
      y: BODY_Y,
      w: CONTENT_W,
      h: 1.6,
      fill: { color: THEME.colors.calloutBackground },
      line: { color: THEME.colors.calloutBorder, width: 1.5 },
      rectRadius: 0.08,
    });
    slide.addText(headline, {
      x: CONTENT_X + 0.3,
      y: BODY_Y + 0.2,
      w: CONTENT_W - 0.6,
      h: 1.2,
      fontFace: THEME.fontFace,
      fontSize: fontSizeFor(headline, { base: 22, long: 18, veryLong: 15 }),
      bold: true,
      color: THEME.colors.accent,
      valign: "middle",
    });
    if (rest.length > 0) {
      addBullets(slide, rest, { x: CONTENT_X, y: BODY_Y + 1.8, w: CONTENT_W, h: BODY_H - 1.8 });
    }
  } else if (hasVisual) {
    const bulletsW = CONTENT_W * 0.55;
    addBullets(slide, bullets, { x: CONTENT_X, y: BODY_Y, w: bulletsW, h: BODY_H });
    addVisualPlaceholder(slide, slideData.visual!, {
      x: CONTENT_X + bulletsW + 0.3,
      y: BODY_Y,
      w: CONTENT_W - bulletsW - 0.3,
      h: BODY_H,
    });
  } else {
    addBullets(slide, bullets, { x: CONTENT_X, y: BODY_Y, w: CONTENT_W, h: BODY_H });
    if (slideData.visual) {
      // two_column layout with a visual direction - Task 7's MVP does not
      // attempt to also fit a placeholder box alongside two text columns
      // (would require shrinking both below a readable width); the visual
      // direction itself is still fully preserved on the persisted slide.
    }
  }

  addFooter(slide, deck.lessonTitle, pageNumber, totalPages);
  return slide;
}

function effectiveLayout(slideData: Slide, index: number, total: number): SlideLayout {
  if (slideData.layout) return slideData.layout;
  if (index === 0) return "title";
  if (index === total - 1 && total > 1) return "title_bullets";
  return "title_bullets";
}

export class PptxGenJsPresentationProvider implements PresentationProvider {
  readonly name = "pptxgenjs";

  async renderPresentation(input: RenderPresentationInput): Promise<RenderedPresentation> {
    if (input.slides.length === 0) {
      throw new PresentationRenderError("Cannot render a presentation with zero slides");
    }

    try {
      const pres = new PptxGenJS();
      pres.defineLayout({ name: "COURSE_BUILDER_16x9", width: THEME.slideWidthIn, height: THEME.slideHeightIn });
      pres.layout = "COURSE_BUILDER_16x9";
      pres.author = "AI Course Builder";
      pres.title = input.lessonTitle;

      const ordered = [...input.slides].sort((a, b) => a.order - b.order);
      const total = ordered.length;

      ordered.forEach((slideData, index) => {
        const layout = effectiveLayout(slideData, index, total);
        const pageNumber = index + 1;

        let slideRef: PptxGenJS.Slide;
        if (layout === "title") {
          slideRef = renderTitleSlide(pres, input, slideData);
        } else if (layout === "section_divider") {
          slideRef = renderSectionDivider(pres, slideData, pageNumber, total, input);
        } else {
          slideRef = renderTitleAndContent(pres, input, slideData, pageNumber, total);
        }

        if (slideData.notes) {
          slideRef.addNotes(slideData.notes);
        }
      });

      const data = await pres.write({ outputType: "nodebuffer" });
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      return {
        buffer,
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      };
    } catch (err) {
      if (err instanceof PresentationRenderError) throw err;
      throw new PresentationRenderError("Failed to render presentation to PPTX", { cause: err });
    }
  }
}

export const pptxGenJsPresentationProvider = new PptxGenJsPresentationProvider();
