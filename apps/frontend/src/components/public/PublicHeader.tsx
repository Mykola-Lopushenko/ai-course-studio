import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { IconMenu, IconX } from "@/components/icons";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PUBLIC_NAV_ITEMS } from "./landingContent";
import { usePublicCta } from "./usePublicCta";

const MENU_ID = "public-menu";
/** Matches Tailwind's `xl`: from here the section links sit inline in the bar. */
const DESKTOP_QUERY = "(min-width: 1280px)";

const navLinkClass =
  "inline-flex min-h-11 items-center rounded-md px-3 text-[15px] font-medium text-muted-foreground transition-colors " +
  "hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

/** A plain primary-button click (no modifier, main button): the only kind that navigates in this tab. */
function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * Public site header. From `xl` it shows the section links, Sign in and one
 * primary call to action inline. Below `xl` the links move into a NON-modal
 * disclosure menu (no focus trap, no second dialog architecture): the trigger
 * owns `aria-expanded`/`aria-controls`, the closed menu is `hidden` (so it is
 * not focusable), and it closes on activation, route change, Escape and when
 * the viewport grows to the desktop layout.
 *
 * Focus (UX-2G.5): whenever the menu closes while focus is inside it, focus is
 * moved to a VISIBLE element instead of falling back to the document body -
 * the trigger (with `preventScroll`, so the LandingPage hash scroll is never
 * disturbed) or, once the viewport is desktop-sized and the trigger is hidden,
 * the brand link. Focus is never taken from an element outside the menu, and
 * no timers or route-focus infrastructure are involved.
 *
 * Height (UX-2G.5): the header is a column capped at the viewport height and
 * the open menu is the shrinkable, scrollable part, so the menu always fits
 * below whatever height the bar actually has (no 64px assumption).
 */
export function PublicHeader() {
  const cta = usePublicCta();
  const { pathname, hash } = useLocation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const brandRef = useRef<HTMLAnchorElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const focusIsInMenu = () => {
    const active = document.activeElement;
    return active !== null && menuRef.current?.contains(active) === true;
  };

  /** Closes the menu; if focus is inside it (about to be hidden) it moves to the visible trigger. */
  const closeMenu = () => {
    if (focusIsInMenu()) triggerRef.current?.focus({ preventScroll: true });
    setOpen(false);
  };

  /** Activation of a menu link: close (and keep focus visible) only for a plain click that navigates here. */
  const onMenuLinkClick = (event: MouseEvent) => {
    if (isPlainClick(event)) closeMenu();
  };

  // A real navigation (any pathname change) always closes the menu.
  useEffect(() => {
    if (menuRef.current && document.activeElement && menuRef.current.contains(document.activeElement)) {
      triggerRef.current?.focus({ preventScroll: true });
    }
    setOpen(false);
  }, [pathname]);

  // Escape dismisses the open menu and puts focus back on its trigger.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  // Growing to the desktop layout closes the (now invisible) menu so no stale open state remains. The trigger
  // is hidden at that size, so focus that was inside the menu or on the trigger goes to the visible brand link.
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(DESKTOP_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      if (!event.matches) return;
      const active = document.activeElement;
      if (active && (menuRef.current?.contains(active) || active === triggerRef.current)) {
        brandRef.current?.focus({ preventScroll: true });
      }
      setOpen(false);
    };
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);

  const isHomeCurrent = pathname === "/" && !hash;

  return (
    <header className="sticky top-0 z-40 flex max-h-screen flex-col border-b border-border bg-background/80 backdrop-blur supports-[height:100dvh]:max-h-dvh">
      <div className="mx-auto flex min-h-16 w-full max-w-[1280px] shrink-0 items-center justify-between gap-3 px-gutter py-2">
        <Link
          ref={brandRef}
          to="/"
          className="flex min-h-11 items-center gap-2 rounded-md text-lg font-semibold tracking-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary text-sm font-bold text-primary-foreground">
            A
          </span>
          {/* Visible from 440px: icon + wordmark + theme toggle + menu trigger + gutters need about 400px, so
              below that the wordmark is visually hidden (still the link's accessible name) rather than wrapping. */}
          <span className="sr-only whitespace-nowrap min-[440px]:not-sr-only">AI Course Builder</span>
        </Link>

        <nav aria-label="Primary" className="hidden items-center gap-1 xl:flex">
          {PUBLIC_NAV_ITEMS.map((item) => (
            <Link key={item.label} to={item.to} aria-current={item.to === "/" && isHomeCurrent ? "page" : undefined} className={navLinkClass}>
              {item.label}
            </Link>
          ))}
        </nav>

        <div className="flex items-center gap-2 sm:gap-3">
          <ThemeToggle />
          <div className="hidden items-center gap-2 xl:flex">
            {cta.secondary && (
              <Link to={cta.secondary.to} className={buttonVariants({ variant: "ghost" })}>
                {cta.secondary.label}
              </Link>
            )}
            <Link to={cta.to} className={buttonVariants()}>
              {cta.label}
            </Link>
          </div>
          <button
            ref={triggerRef}
            type="button"
            aria-expanded={open}
            aria-controls={MENU_ID}
            onClick={() => setOpen((value) => !value)}
            className={cn(
              "inline-flex h-11 w-11 items-center justify-center rounded-md border border-border-control transition-colors xl:hidden",
              "hover:bg-interactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
            )}
          >
            {open ? <IconX aria-hidden="true" className="h-5 w-5" /> : <IconMenu aria-hidden="true" className="h-5 w-5" />}
            <span className="sr-only">Menu</span>
          </button>
        </div>
      </div>

      <div
        ref={menuRef}
        id={MENU_ID}
        hidden={!open}
        className="min-h-0 overflow-y-auto overscroll-contain border-t border-border-subtle xl:hidden"
      >
        <nav aria-label="Primary menu" className="mx-auto flex w-full max-w-[1280px] flex-col px-gutter py-3">
          {PUBLIC_NAV_ITEMS.map((item) => (
            <Link key={item.label} to={item.to} onClick={onMenuLinkClick} className={cn(navLinkClass, "w-full")}>
              {item.label}
            </Link>
          ))}
          <div className="mt-3 flex flex-col gap-2 border-t border-border-subtle pt-3">
            {cta.secondary && (
              <Link to={cta.secondary.to} onClick={onMenuLinkClick} className={cn(buttonVariants({ variant: "outline" }), "w-full")}>
                {cta.secondary.label}
              </Link>
            )}
            <Link to={cta.to} onClick={onMenuLinkClick} className={cn(buttonVariants(), "w-full")}>
              {cta.label}
            </Link>
          </div>
        </nav>
      </div>
    </header>
  );
}
