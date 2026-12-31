import { useEffect, useRef, type RefObject } from "react";
import { useLocation, useNavigationType } from "react-router-dom";
import { focusRouteTarget } from "./useRouteFocus";

/**
 * Route-change focus and scroll for the public layout (UX-3B.1 / H-01).
 *
 * Runs only when the PATHNAME changes after the first render:
 * - the initial page load, query-string-only changes and same-page hash
 *   changes (`/#pricing` -> `/#faq`) do nothing here, so the Landing page's own
 *   hash scrolling and a user's in-page state are never disturbed;
 * - focus moves to the destination's `h1` (else the `main` landmark) without
 *   scrolling, via the same helper the application shell uses; it never steals
 *   focus from an editable field or while a modal dialog is open;
 * - a destination URL WITH a hash (`/sign-in` -> `/#pricing`) is left entirely to
 *   the Landing page, which scrolls the requested section into view: the hook
 *   neither scrolls nor moves focus there, because focusing the page heading
 *   would leave keyboard and screen-reader position at the top while the
 *   viewport shows another section (focus stays on the link that was used);
 * - otherwise focus moves to the destination's `h1` (else the `main`
 *   landmark) without scrolling, via the same helper the application shell
 *   uses; it never steals focus from an editable field or while a modal
 *   dialog is open;
 * - scroll resets to the top (an instant jump, never animated) only for an
 *   ordinary PUSH/REPLACE navigation. Browser Back/Forward (POP) leaves the
 *   scroll position to the browser; full public scroll restoration remains
 *   deferred (H-12).
 *
 * No timers, polling or DOM observation: the destination route is already
 * committed when this effect runs. StrictMode's mount-time double effect is a
 * no-op because the first render only records the current pathname.
 */
export function usePublicRouteNavigation(mainRef: RefObject<HTMLElement>): void {
  const { pathname, hash } = useLocation();
  const navigationType = useNavigationType();
  const previousPath = useRef(pathname);

  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    if (hash !== "") return; // hash destinations belong to the Landing page's own anchor scrolling
    if (navigationType !== "POP") window.scrollTo(0, 0);
    focusRouteTarget(mainRef.current, { preventScroll: true });
  }, [pathname, hash, navigationType, mainRef]);
}
