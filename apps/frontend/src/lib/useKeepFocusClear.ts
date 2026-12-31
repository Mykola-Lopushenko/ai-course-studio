import { useEffect } from "react";

/** The app header is sticky at the top of every page (h-16); a focused control is also kept clear of it. */
const HEADER_CLEARANCE = 80;
/** Room kept between a revealed control and the bar: enough for its helper or error line, which sits under the control. */
const BREATHING_ROOM = 64;

/**
 * Keeps a newly focused control fully visible: when the sticky bar (or the app header) would cover it, the page is scrolled just enough to reveal it.
 * This complements the CSS scroll margins (which only apply to scrolling the browser does itself) and covers a Tab onto a control that is already
 * "in view" but sits behind the bar. It never moves focus. A control inside the bar itself is left alone. With no layout (jsdom) it does nothing.
 */
export function useKeepFocusClear(bar: { current: HTMLElement | null }) {
  useEffect(() => {
    function onFocusIn(event: FocusEvent) {
      const target = event.target;
      const element = bar.current;
      if (!(target instanceof HTMLElement) || !element || element.contains(target)) return;
      if (!target.matches("input, select, textarea, button, a[href], [tabindex]")) return;
      const rect = target.getBoundingClientRect();
      const barRect = element.getBoundingClientRect();
      if (rect.height === 0 && rect.width === 0) return;
      // The bar only covers things while it is stuck over the page (it is `static` on short viewports, and at the end of the form it rests below the content).
      const covering = getComputedStyle(element).position === "sticky" && barRect.top < window.innerHeight;
      if (covering && rect.bottom > barRect.top - BREATHING_ROOM && rect.top < barRect.bottom) {
        window.scrollBy({ top: rect.bottom - (barRect.top - BREATHING_ROOM), behavior: "auto" });
      } else if (rect.top < HEADER_CLEARANCE) {
        window.scrollBy({ top: rect.top - HEADER_CLEARANCE, behavior: "auto" });
      }
    }
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [bar]);
}
