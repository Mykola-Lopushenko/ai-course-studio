/**
 * UX-3C.5CD.R5.FIX7. Pure rule that chooses how the Brief's section navigation is shown below `lg`. No DOM access: the caller passes measurements, so the rule is unit-testable
 * (jsdom has no layout; tests of the rule prove the RULE, not how a browser lays the bar out).
 *
 * "bar"    - the horizontal list of section buttons, shown ONLY when every label fits with room to spare (nothing is ever clipped or scrolled).
 * "select" - the compact section selector that replaces the whole bar when the labels do not fit.
 *
 * Both inputs are independent of the chosen mode (the available width is the container's; the required width is measured on a hidden, always-present copy of the labels), so the
 * choice cannot feed back into itself: no oscillation, no flicker.
 */
export type NavMode = "bar" | "select";

/** Slack kept free on top of the labels' natural width, so the bar is only used when it fits "comfortably" (rounding, zoom and font hinting never push it over). */
export const FIT_SLACK_PX = 16;

export function chooseNavMode(m: { available: number; required: number; slack?: number }): NavMode {
  // No layout (the bar is display:none from lg up, or there is no layout engine): nothing to decide, and nothing is shown anyway.
  if (!(m.available > 0) || !(m.required > 0)) return "bar";
  return m.required + (m.slack ?? FIT_SLACK_PX) <= m.available ? "bar" : "select";
}

/** The content width of a box: its client width minus horizontal padding. Unparseable padding (no CSS) counts as 0. */
export function contentWidth(clientWidth: number, paddingLeft: string, paddingRight: string): number {
  const px = (v: string) => {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  };
  return Math.max(0, clientWidth - px(paddingLeft) - px(paddingRight));
}
