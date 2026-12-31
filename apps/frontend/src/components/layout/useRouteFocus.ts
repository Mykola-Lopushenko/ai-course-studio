import { useCallback, useEffect, useRef, type RefObject } from "react";
import { useLocation } from "react-router-dom";
import { documentTitleFor } from "./navigation";

/** Keeps `document.title` in step with the current pathname (query-string changes do not matter). */
export function useDocumentTitle(): void {
  const { pathname } = useLocation();
  useEffect(() => {
    document.title = documentTitleFor(pathname);
  }, [pathname]);
}

function schedule(callback: () => void): () => void {
  if (typeof window.requestAnimationFrame === "function") {
    const id = window.requestAnimationFrame(callback);
    return () => window.cancelAnimationFrame(id);
  }
  const id = window.setTimeout(callback, 0);
  return () => window.clearTimeout(id);
}

function isEditable(element: Element): boolean {
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
    return true;
  }
  return element instanceof HTMLElement && element.isContentEditable;
}

/**
 * Moves focus to the page heading (`h1` inside `main`), else to `main`
 * itself. Never runs while a modal owns the page, and never takes focus away
 * from a field the user is editing. `preventScroll` defaults to false (the
 * application shell's behaviour); the public layout passes true because it
 * owns its own scroll policy.
 */
export function focusRouteTarget(main: HTMLElement | null, options: { preventScroll?: boolean } = {}): boolean {
  if (!main || !main.isConnected) return false;
  if (main.closest("[inert]")) return false;
  if (document.querySelector('[role="dialog"][aria-modal="true"]')) return false;
  const active = document.activeElement;
  if (active && active !== document.body && isEditable(active) && !active.closest("[inert]")) return false;

  const target = main.querySelector<HTMLElement>("h1") ?? main;
  const hadTabIndex = target.hasAttribute("tabindex");
  const previousOutline = target.style.outline;
  if (!hadTabIndex) target.setAttribute("tabindex", "-1");
  target.style.outline = "none";
  target.addEventListener(
    "blur",
    () => {
      if (!hadTabIndex) target.removeAttribute("tabindex");
      target.style.outline = previousOutline;
    },
    { once: true },
  );
  target.focus({ preventScroll: options.preventScroll ?? false });
  return document.activeElement === target;
}

/**
 * Route-change focus management (UX-2B / D9).
 *
 * - Reacts to `pathname` changes only: query-string and hash changes (filters,
 *   sorting, in-page state) never move focus, and neither does the initial
 *   page load (so initial authentication loading is not disturbed).
 * - `isBlocked` lets the shell defer while the navigation drawer is open or
 *   still animating closed. The deferred focus runs when the caller invokes
 *   the returned `flush` (the drawer's `onExitComplete`), i.e. AFTER the
 *   dialog infrastructure has restored focus, so the two never compete.
 */
export function useRouteFocus(
  mainRef: RefObject<HTMLElement>,
  isBlocked: () => boolean,
): { flush: () => void } {
  const { pathname } = useLocation();
  const previousPath = useRef(pathname);
  const pending = useRef(false);
  const isBlockedRef = useRef(isBlocked);
  isBlockedRef.current = isBlocked;

  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    if (isBlockedRef.current()) {
      pending.current = true;
      return;
    }
    pending.current = false;
    return schedule(() => {
      focusRouteTarget(mainRef.current);
    });
  }, [pathname, mainRef]);

  const flush = useCallback(() => {
    if (!pending.current) return;
    pending.current = false;
    schedule(() => {
      focusRouteTarget(mainRef.current);
    });
  }, [mainRef]);

  return { flush };
}
