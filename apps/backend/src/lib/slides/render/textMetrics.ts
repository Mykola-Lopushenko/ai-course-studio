/**
 * Pre-15C P2. Heuristic text measurement for layout checks.
 *
 * LIMITATION: this is an ESTIMATE, not font shaping. It assumes a Calibri-like proportional font with a fixed average
 * glyph width and simple greedy word wrapping. It is deliberately conservative (slightly wide) so that it more often
 * over- than under-reports overflow, but it can be wrong for unusual glyphs, long unbreakable words, or font
 * substitution. A passing geometry check does NOT prove the slide looks right in desktop PowerPoint.
 */
export const AVG_CHAR_WIDTH_EM = 0.52;
export const AVG_CHAR_WIDTH_EM_BOLD = 0.555;
export const LINE_HEIGHT = 1.2;

/** Text-box insets used by the renderer (points). */
export const INSET_X_PT = 14;
export const INSET_Y_PT = 7;

export interface TextFit {
  lines: number;
  /** Height in inches the text needs, including vertical insets. */
  neededHeight: number;
  /** Longest single word is wider than the box: it would be broken mid-word. */
  wordTooWide: boolean;
}

export function estimateTextFit(
  text: string,
  fontPt: number,
  boxWidthIn: number,
  bold: boolean,
): TextFit {
  const charW = ((bold ? AVG_CHAR_WIDTH_EM_BOLD : AVG_CHAR_WIDTH_EM) * fontPt) / 72;
  const usable = Math.max(0.1, boxWidthIn - (2 * INSET_X_PT) / 72);
  const perLine = Math.max(1, Math.floor(usable / charW));
  let lines = 0;
  let wordTooWide = false;
  for (const para of text.split(/\r?\n/)) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines += 1;
      continue;
    }
    let cur = 0;
    let paraLines = 1;
    for (const w of words) {
      if (w.length > perLine) wordTooWide = true;
      const need = cur === 0 ? w.length : cur + 1 + w.length;
      if (need <= perLine) cur = need;
      else if (cur === 0) {
        paraLines += Math.ceil(w.length / perLine) - 1;
        cur = w.length % perLine || perLine;
      } else {
        paraLines += 1;
        cur = w.length > perLine ? w.length % perLine || perLine : w.length;
        if (w.length > perLine) paraLines += Math.ceil(w.length / perLine) - 1;
      }
    }
    lines += paraLines;
  }
  return {
    lines,
    neededHeight: (lines * fontPt * LINE_HEIGHT) / 72 + (2 * INSET_Y_PT) / 72,
    wordTooWide,
  };
}

export interface FitChoice {
  fontPt: number;
  fits: boolean;
  fit: TextFit;
}

/** Largest size in [minPt, preferredPt] (1pt steps) whose estimated height fits the box. Never truncates text. */
export function chooseFontSize(
  text: string,
  preferredPt: number,
  minPt: number,
  box: { w: number; h: number },
  bold: boolean,
): FitChoice {
  let last: TextFit = estimateTextFit(text, minPt, box.w, bold);
  for (let pt = preferredPt; pt >= minPt; pt -= 1) {
    const fit = estimateTextFit(text, pt, box.w, bold);
    last = fit;
    if (fit.neededHeight <= box.h && !fit.wordTooWide) return { fontPt: pt, fits: true, fit };
  }
  return { fontPt: minPt, fits: false, fit: estimateTextFit(text, minPt, box.w, bold) ?? last };
}
