/**
 * UX-3C.5CD.R5.FIX5 (F3). Pure placement of a floating panel (the version selector's list) relative to its trigger, in VIEWPORT coordinates (position: fixed).
 * No DOM access: the caller passes measurements, so the rules are unit-testable. The panel is anchored to the trigger, kept inside the viewport on both axes, flips above the
 * trigger when there is not enough room below, never extends under the sticky application header (`topInset`), and reports when the trigger itself has left the viewport so the
 * caller can close the panel instead of leaving it detached.
 */
export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}
export interface PlacementInput {
  trigger: Rect;
  viewport: { width: number; height: number };
  /** Preferred panel width in px (it is narrowed to fit a small viewport). */
  width: number;
  /** The panel's natural height (content, capped at its design maximum). */
  desiredHeight: number;
  /** Space kept free at the viewport's left, right and bottom edges. */
  margin?: number;
  /** Space reserved at the top for sticky chrome (the application header), so the panel never covers it. */
  topInset?: number;
  /** Distance between trigger and panel. */
  gap?: number;
  /** The smallest height worth showing; below it the larger side wins instead. */
  minUsableHeight?: number;
}
export interface Placement {
  placement: "below" | "above";
  left: number;
  width: number;
  /** Set when placed below (distance from the viewport's top). */
  top: number | null;
  /** Set when placed above (distance from the viewport's bottom), so the panel hugs the trigger whatever its final height. */
  bottom: number | null;
  /** The height available to the panel on the chosen side (the list scrolls inside it). */
  maxHeight: number;
  /** False when the trigger is no longer visible inside the area below the sticky inset; the panel should close. */
  triggerVisible: boolean;
}

export function computePlacement(input: PlacementInput): Placement {
  const { trigger, viewport, desiredHeight } = input;
  const margin = input.margin ?? 8;
  const topInset = input.topInset ?? 0;
  const gap = input.gap ?? 8;
  const minUsable = input.minUsableHeight ?? 160;

  const width = Math.max(0, Math.min(input.width, viewport.width - 2 * margin));
  const left = Math.min(Math.max(trigger.left, margin), Math.max(margin, viewport.width - width - margin));

  const spaceBelow = Math.max(0, viewport.height - trigger.bottom - gap - margin);
  const spaceAbove = Math.max(0, trigger.top - gap - Math.max(topInset, margin));
  const fitsBelow = spaceBelow >= Math.min(desiredHeight, minUsable);
  const placeBelow = fitsBelow && (spaceBelow >= desiredHeight || spaceBelow >= spaceAbove);
  const side = placeBelow ? spaceBelow : spaceAbove;
  const maxHeight = Math.max(0, Math.min(desiredHeight, side));

  const triggerVisible = trigger.bottom > topInset && trigger.top < viewport.height && trigger.right > 0 && trigger.left < viewport.width;
  return placeBelow
    ? { placement: "below", left, width, top: trigger.bottom + gap, bottom: null, maxHeight, triggerVisible }
    : { placement: "above", left, width, top: null, bottom: viewport.height - trigger.top + gap, maxHeight, triggerVisible };
}
