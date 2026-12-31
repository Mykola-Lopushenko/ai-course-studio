import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { computePlacement, type Placement } from "./popupPosition";

/** The application header is sticky and 4rem (64px) tall: a popup never extends under it. */
export const HEADER_INSET_PX = 64;

export interface AnchoredPopupOptions {
  /** The panel's width: a number, or derived from the trigger's rectangle (e.g. as wide as the trigger). */
  width: number | ((trigger: DOMRect) => number);
  /** The panel's natural height (content, capped at its design maximum). */
  desiredHeight: number;
}

/**
 * UX-3C.5CD.R5.FIX7. The positioning and dismissal mechanics of a popup anchored to a trigger and portalled to <body> (so no sticky container's overflow or stacking context can
 * clip it): placement in viewport coordinates from the existing pure `computePlacement` (flip, clamp, never under the sticky header), kept anchored while any ancestor scrolls or the
 * window / visual viewport resizes, closed when the trigger leaves the visible area, and closed by a press outside both the trigger's container and the panel. Keyboard handling and the
 * panel's content stay with the caller. (`BriefVersionSwitcher` carries its own validated copy of this; it was deliberately not refactored in this change.)
 */
export function useAnchoredPopup(options: AnchoredPopupOptions) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const measure = useCallback(() => {
    const trigger = triggerRef.current?.getBoundingClientRect();
    if (!trigger) return;
    const { width, desiredHeight } = optionsRef.current;
    const next = computePlacement({
      trigger: { top: trigger.top, bottom: trigger.bottom, left: trigger.left, right: trigger.right },
      viewport: { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight },
      width: typeof width === "function" ? width(trigger) : width,
      desiredHeight,
      topInset: HEADER_INSET_PX,
    });
    // The trigger scrolled out of view (or behind the sticky header): close instead of leaving a floating list detached from it.
    if (!next.triggerVisible) {
      setOpen(false);
      return;
    }
    setPlacement(next);
  }, []);

  // Positioned BEFORE paint (no flash at the wrong place) and re-anchored on every scroll / resize while open; every listener is removed on close and on unmount.
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true); // capture: scrolling of ANY ancestor container moves the trigger
    window.visualViewport?.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false); // an outside press never steals focus from what the user pressed
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  return { open, setOpen, close, placement, rootRef, triggerRef, panelRef };
}
