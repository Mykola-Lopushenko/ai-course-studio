import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { IconChevronDown, IconListBulleted } from "@/components/icons";
import { cn } from "@/lib/utils";
import type { BriefSectionLink } from "./BriefSectionIndex";
import { useAnchoredPopup } from "./useAnchoredPopup";

const OPTION_HEIGHT_PX = 44;
const PANEL_CHROME_PX = 18; // the panel's padding and border around the scrolling list
const HEADING_PX = 28;
const PANEL_MAX_HEIGHT_PX = 360;

/**
 * UX-3C.5CD.R5.FIX7. The compact section selector that REPLACES the horizontal section bar when its labels do not fit. A single-select listbox on the disclosure pattern (button +
 * role="listbox", aria-activedescendant), the same interaction model as the version switcher: ArrowUp/Down, Home/End move; Enter/Space choose; Escape closes and returns focus to
 * the trigger; Tab and an outside press close without taking focus. Choosing a section closes the list and hands focus to that section (exactly what the horizontal bar does), it never
 * returns focus to the trigger afterwards. The current section and the position ("2 of 5") come from the links and the current id - nothing is hard-coded - and the page's scroll-spy
 * updates them without opening the list or touching focus. The list is portalled to <body> (never clipped by the sticky bar) and no request, mutation or job is involved.
 */
export function BriefSectionSelect({ links, currentId, onSelect }: { links: BriefSectionLink[]; currentId: string; onSelect: (id: string) => void }) {
  const uid = useId();
  const popup = useAnchoredPopup({ width: (trigger) => trigger.width, desiredHeight: Math.min(PANEL_MAX_HEIGHT_PX, links.length * OPTION_HEIGHT_PX + PANEL_CHROME_PX + HEADING_PX) });
  const { open, placement } = popup;
  const listRef = useRef<HTMLUListElement | null>(null);
  const [activeId, setActiveId] = useState(currentId);
  const position = Math.max(0, links.findIndex((l) => l.id === currentId));
  const current = links[position];

  const positioned = open && placement !== null;
  useEffect(() => {
    if (positioned) listRef.current?.focus({ preventScroll: true }); // the page must not jump while the list takes focus
  }, [positioned]);

  function toggle() {
    if (!open) setActiveId(links.some((l) => l.id === currentId) ? currentId : (links[0]?.id ?? currentId));
    popup.setOpen(!open);
  }
  function choose(id: string) {
    popup.close(false);
    onSelect(id);
  }
  function onListKeyDown(event: KeyboardEvent) {
    const index = links.findIndex((l) => l.id === activeId);
    const move = (to: number) => {
      const next = links[Math.min(links.length - 1, Math.max(0, to))];
      if (!next) return;
      setActiveId(next.id);
      document.getElementById(`${uid}-opt-${next.id}`)?.scrollIntoView?.({ block: "nearest" });
    };
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(index + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(index - 1);
        break;
      case "Home":
        event.preventDefault();
        move(0);
        break;
      case "End":
        event.preventDefault();
        move(links.length - 1);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        if (activeId) choose(activeId);
        break;
      case "Escape":
        event.preventDefault();
        popup.close(true);
        break;
      case "Tab":
        popup.close(false);
        break;
    }
  }

  return (
    <div ref={popup.rootRef} className="relative min-w-0 flex-1">
      <button
        ref={popup.triggerRef}
        type="button"
        id={`${uid}-button`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${uid}-list` : undefined}
        aria-label={`Course brief sections: ${current?.label ?? ""}, ${position + 1} of ${links.length}`}
        onClick={toggle}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            toggle();
          }
        }}
        className="flex min-h-11 w-full items-center gap-3 rounded-lg border border-border-control bg-surface px-3 text-left transition-colors duration-fast hover:bg-interactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 motion-reduce:transition-none"
      >
        <IconListBulleted className="h-4 w-4 shrink-0 text-foreground-secondary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{current?.label}</span>
        <span aria-hidden className="shrink-0 text-xs tabular-nums text-foreground-secondary" data-testid="brief-section-position">
          {position + 1} of {links.length}
        </span>
        <IconChevronDown className={cn("h-4 w-4 shrink-0 text-foreground-secondary transition-transform duration-fast motion-reduce:transition-none", open && "rotate-180")} aria-hidden="true" />
      </button>
      {positioned &&
        createPortal(
          <div
            ref={popup.panelRef}
            data-placement={placement.placement}
            // Fixed to the viewport and portalled to <body>: no ancestor's overflow or stacking context can clip it. z-40 sits above the sticky header (z-30) and below dialogs (z-50).
            style={{ position: "fixed", left: placement.left, width: placement.width, top: placement.top ?? undefined, bottom: placement.bottom ?? undefined }}
            className="z-40 rounded-lg border border-border bg-surface p-2 shadow-lg"
          >
            <p id={`${uid}-heading`} className="px-3 pb-1 pt-1 text-xs font-medium uppercase tracking-[0.12em] text-foreground-secondary">
              Available sections
            </p>
            <ul
              ref={listRef}
              id={`${uid}-list`}
              role="listbox"
              tabIndex={-1}
              aria-labelledby={`${uid}-heading`}
              aria-activedescendant={`${uid}-opt-${activeId}`}
              onKeyDown={onListKeyDown}
              style={{ maxHeight: Math.max(0, placement.maxHeight - PANEL_CHROME_PX - HEADING_PX) }}
              className="flex flex-col gap-1 overflow-y-auto overscroll-contain focus:outline-none"
            >
              {links.map((l) => {
                const selected = l.id === currentId;
                const active = l.id === activeId;
                return (
                  <li
                    key={l.id}
                    id={`${uid}-opt-${l.id}`}
                    role="option"
                    aria-selected={selected}
                    data-active={active || undefined}
                    onPointerDown={(e) => e.preventDefault()}
                    onClick={() => choose(l.id)}
                    onMouseMove={() => setActiveId(l.id)}
                    className={cn("flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-base text-foreground", active ? "bg-interactive" : "bg-transparent", selected && "font-semibold")}
                  >
                    <span className="min-w-0">{l.label}</span>
                    {selected && <span className="shrink-0 text-sm font-medium text-primary">Current</span>}
                  </li>
                );
              })}
            </ul>
          </div>,
          document.body,
        )}
    </div>
  );
}
