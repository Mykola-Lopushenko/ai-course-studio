import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { BriefSectionSelect } from "./BriefSectionSelect";
import { chooseNavMode, contentWidth, type NavMode } from "./briefSectionMode";

export interface BriefSectionLink {
  /** DOM id of the section wrapper (the focus / scroll target). */
  id: string;
  label: string;
}

/** The app header is sticky (h-16): a jumped-to section starts below it and below this sub-navigation on small screens. */
const HEADER = 72;
const MOBILE_BAR = 52;

/**
 * UX-3C.5CD.FIX1 (F8). The pure list of sections a Brief actually has - an entry exists only when its content does, and only what the page shows. Order is the reading order.
 */
export function buildSectionLinks(has: { audience: boolean; outcomes: boolean; teaching: boolean; research: boolean; review: boolean; details: boolean }): BriefSectionLink[] {
  const links: BriefSectionLink[] = [{ id: "brief-section-vision", label: "Overview" }];
  if (has.audience) links.push({ id: "brief-section-audience", label: "Audience" });
  if (has.outcomes) links.push({ id: "brief-section-outcomes", label: "Learning outcomes" });
  if (has.teaching) links.push({ id: "brief-section-teaching", label: "Teaching style" });
  if (has.research) links.push({ id: "brief-section-research", label: "Research" });
  if (has.review) links.push({ id: "brief-section-review", label: "Recommendations & questions" });
  if (has.details) links.push({ id: "brief-section-details", label: "Additional details" });
  return links;
}

/**
 * Sticky section index. Desktop (lg+): a quiet vertical list beside the document. Below lg: a bar pinned under the app header whose form depends on the room it has (R5.FIX7):
 * the horizontal list of section buttons when EVERY label fits comfortably, otherwise ONE compact section selector in its place - never a clipped or scrolling list, and never both
 * at once. The choice is made from the container's real width and the labels' natural width (measured on a hidden copy, so it cannot depend on its own result), and follows resizing,
 * zoom and font loading. Activating a section (button or selector) scrolls it to just below the sticky chrome (computed in JS from the real header / bar geometry - never from
 * scroll-margin alone) and MOVES FOCUS to the section so keyboard and screen-reader users land where the page does. The current section follows the page (scroll-spy) in every mode and
 * is announced with aria-current (bar) / aria-selected (selector). No layout (jsdom) -> the bar mode is used and the jump still focuses the section.
 */
export function BriefSectionIndex({ links }: { links: BriefSectionLink[] }) {
  const [current, setCurrent] = useState(links[0]?.id ?? "");
  const [mode, setMode] = useState<NavMode>("bar");
  const barRef = useRef<HTMLElement | null>(null);
  const measurerRef = useRef<HTMLOListElement | null>(null);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const targets = links.map((l) => document.getElementById(l.id)).filter((el): el is HTMLElement => el !== null);
    if (targets.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (visible) setCurrent(visible.target.id);
      },
      { rootMargin: `-${HEADER + MOBILE_BAR}px 0px -60% 0px`, threshold: 0 },
    );
    targets.forEach((t) => observer.observe(t));
    return () => observer.disconnect();
  }, [links]);

  const decide = useCallback(() => {
    const bar = barRef.current;
    const measurer = measurerRef.current;
    if (!bar || !measurer) return;
    const style = getComputedStyle(bar);
    setMode(chooseNavMode({ available: contentWidth(bar.clientWidth, style.paddingLeft, style.paddingRight), required: measurer.offsetWidth }));
  }, []);

  // Decided BEFORE paint (no flash of the wrong form) and kept current through resizing, zoom (a resize) and webfont / label changes (the measurer's own size).
  useLayoutEffect(() => {
    decide();
    window.addEventListener("resize", decide);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(decide) : null;
    if (observer && barRef.current && measurerRef.current) {
      observer.observe(barRef.current);
      observer.observe(measurerRef.current);
    }
    return () => {
      window.removeEventListener("resize", decide);
      observer?.disconnect();
    };
  }, [links, decide]);

  function jump(id: string) {
    const target = document.getElementById(id);
    if (!target) return;
    const bar = barRef.current;
    // The mobile bar only covers content while it is the sticky strip (it is display:none on lg+, so its height is 0 there).
    const barHeight = bar && getComputedStyle(bar).display !== "none" && bar.dataset.layout === "bar" ? bar.getBoundingClientRect().height : 0;
    const top = target.getBoundingClientRect().top + window.scrollY - HEADER - barHeight - 8;
    window.scrollTo({ top: Math.max(0, top), behavior: "auto" });
    target.focus({ preventScroll: true });
    setCurrent(id);
  }

  if (links.length < 2) return null;
  return (
    <>
      {/* Desktop: vertical index */}
      <nav aria-label="Brief sections" className="hidden lg:sticky lg:top-24 lg:block lg:self-start" data-testid="brief-section-index">
        <ol className="flex flex-col gap-0.5 border-l border-border">
          {links.map((l) => (
            <li key={l.id}>
              <button
                type="button"
                aria-current={current === l.id ? "location" : undefined}
                onClick={() => jump(l.id)}
                className={cn(
                  "-ml-px block w-full border-l-2 py-1.5 pl-4 pr-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  current === l.id ? "border-primary font-medium text-foreground" : "border-transparent text-foreground-secondary hover:text-foreground",
                )}
              >
                {l.label}
              </button>
            </li>
          ))}
        </ol>
      </nav>
      {/*
        Below lg: a pinned bar. Both forms have the SAME height (a fixed 3.25rem), so switching form never shifts the page (and so can never toggle a scrollbar and re-trigger the decision).
        The bar keeps its hidden scrollbar and horizontal scrolling only as a safety net for the instant before a measurement lands; when it is decided, nothing overflows.
      */}
      <nav
        ref={barRef}
        aria-label="Brief sections (compact)"
        data-layout="bar"
        data-mode={mode}
        className="scrollbar-hidden sticky top-16 z-10 -mx-4 flex h-[3.25rem] items-center overflow-x-auto border-b border-border bg-background/95 px-4 backdrop-blur sm:-mx-6 sm:px-6 lg:hidden"
      >
        {mode === "bar" ? (
          <ol className="flex w-max shrink-0 gap-1">
            {links.map((l) => (
              <li key={l.id}>
                <button
                  type="button"
                  aria-current={current === l.id ? "location" : undefined}
                  onClick={() => jump(l.id)}
                  className={cn(
                    "h-9 whitespace-nowrap rounded-full px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    current === l.id ? "bg-muted font-medium text-foreground" : "text-foreground-secondary",
                  )}
                >
                  {l.label}
                </button>
              </li>
            ))}
          </ol>
        ) : (
          <BriefSectionSelect links={links} currentId={current} onSelect={jump} />
        )}
      </nav>
      {/*
        Hidden, inert measurer: the bar's labels laid out at their natural width, text supplied by CSS (data-label), so it adds no text to the document, nothing for assistive technology and
        nothing focusable. A zero-size clipped box keeps it from ever creating page-level overflow. Its classes mirror the bar's buttons (h-9 px-3 text-sm, gap-1).
      */}
      <div aria-hidden="true" className="pointer-events-none invisible absolute h-0 w-0 overflow-hidden lg:hidden">
        <ol ref={measurerRef} data-testid="brief-section-measurer" className="flex w-max gap-1">
          {links.map((l) => (
            <li key={l.id} className="whitespace-nowrap rounded-full px-3 text-sm font-medium after:content-[attr(data-label)]" data-label={l.label} />
          ))}
        </ol>
      </div>
    </>
  );
}
