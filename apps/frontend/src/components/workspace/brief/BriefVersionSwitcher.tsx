import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";
import { IconChevronDown } from "@/components/icons";
import { cn } from "@/lib/utils";
import { computePlacement, type Placement } from "./popupPosition";

export type VersionSummary = CanonicalBriefVersionsResponse["versions"][number];

export const ROLE_LABEL: Record<VersionSummary["role"], string> = {
  current_confirmed: "Confirmed",
  active_draft: "Draft",
  discarded_draft: "Discarded draft",
  superseded: "Superseded",
  other: "Earlier version",
};

/** Current work first (the confirmed brief and the active draft), everything else is history. Derived from the persisted role, never from a version number. */
export function isCurrentRole(role: VersionSummary["role"]): boolean {
  return role === "current_confirmed" || role === "active_draft";
}

/** The application header is sticky and 4rem (64px) tall: the list never extends under it. */
const HEADER_INSET_PX = 64;
const PANEL_WIDTH_PX = 352; // 22rem
const PANEL_MAX_HEIGHT_PX = 400; // 24rem list + padding
const PANEL_CHROME_PX = 18; // the panel's padding and border around the scrolling list

function shortDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/**
 * An accessible single-select listbox built on the disclosure pattern (button + role="listbox", aria-activedescendant), with no new dependency:
 * ArrowUp/Down, Home/End move, Enter/Space choose, Escape closes and returns focus to the button, Tab and an outside press close. The options are grouped
 * "Current" and "History" so the confirmed brief and the active draft are never mixed up with discarded or superseded versions.
 */
export function BriefVersionSwitcher({
  versions,
  displayedId,
  onSelect,
}: {
  versions: VersionSummary[];
  displayedId: string;
  onSelect: (versionId: string) => void;
}) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const displayed = versions.find((v) => v.id === displayedId) ?? null;
  const current = versions.filter((v) => isCurrentRole(v.role));
  const history = versions.filter((v) => !isCurrentRole(v.role));
  const flat = [...current, ...history];
  const [activeId, setActiveId] = useState<string>(displayedId);

  const measure = useCallback(() => {
    const trigger = buttonRef.current?.getBoundingClientRect();
    if (!trigger) return;
    const next = computePlacement({
      trigger: { top: trigger.top, bottom: trigger.bottom, left: trigger.left, right: trigger.right },
      viewport: { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight },
      width: PANEL_WIDTH_PX,
      desiredHeight: PANEL_MAX_HEIGHT_PX,
      topInset: HEADER_INSET_PX,
    });
    // The trigger scrolled out of view (or behind the sticky header): close instead of leaving a floating list detached from it.
    if (!next.triggerVisible) {
      setOpen(false);
      return;
    }
    setPlacement(next);
  }, []);

  // Positioned BEFORE paint (no flash at the wrong place), and kept anchored through scrolling of any ancestor, resizing and mobile browser-chrome changes.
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

  const positioned = open && placement !== null;
  useEffect(() => {
    if (positioned) listRef.current?.focus({ preventScroll: true }); // the page must not jump while the list takes focus
  }, [positioned]);

  useEffect(() => {
    if (!open) return;
    setActiveId(flat.some((v) => v.id === displayedId) ? displayedId : (flat[0]?.id ?? displayedId));
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      // The list lives in a portal (outside rootRef), so both the trigger's container and the panel count as "inside".
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
    // The list is re-derived on every render; only opening (and the displayed version at that moment) decides where the highlight starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }
  function choose(id: string) {
    close(true);
    if (id !== displayedId) onSelect(id);
  }
  function onListKeyDown(event: React.KeyboardEvent) {
    const index = flat.findIndex((v) => v.id === activeId);
    const move = (to: number) => {
      const next = flat[Math.min(flat.length - 1, Math.max(0, to))];
      if (next) {
        setActiveId(next.id);
        document.getElementById(`${uid}-opt-${next.id}`)?.scrollIntoView?.({ block: "nearest" });
      }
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
        move(flat.length - 1);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        if (activeId) choose(activeId);
        break;
      case "Escape":
        event.preventDefault();
        close(true);
        break;
      case "Tab":
        close(false);
        break;
    }
  }

  const option = (v: VersionSummary) => {
    const selected = v.id === displayedId;
    const active = v.id === activeId;
    const secondary = !isCurrentRole(v.role);
    return (
      <li
        key={v.id}
        id={`${uid}-opt-${v.id}`}
        role="option"
        aria-selected={selected}
        data-active={active || undefined}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => choose(v.id)}
        onMouseMove={() => setActiveId(v.id)}
        className={cn(
          "flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-base",
          active ? "bg-interactive" : "bg-transparent",
          selected && "font-semibold",
          secondary ? "text-foreground-secondary" : "text-foreground",
        )}
      >
        <span className="flex min-w-0 flex-col">
          <span>Version {v.displayNumber}</span>
          <span className="text-sm text-foreground-secondary">
            {ROLE_LABEL[v.role]}
            {v.status === "waived" ? " (waived)" : ""}
            {shortDate(v.createdAt) ? ` · ${shortDate(v.createdAt)}` : ""}
          </span>
        </span>
        {selected && <span className="text-sm font-medium text-primary">Viewing</span>}
      </li>
    );
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${uid}-list` : undefined}
        id={`${uid}-button`}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        className="inline-flex min-h-11 items-center gap-3 rounded-lg border border-border-control bg-surface px-4 py-2 text-left transition-colors duration-fast hover:bg-interactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
      >
        <span className="flex flex-col leading-tight">
          <span className="text-xs font-medium uppercase tracking-[0.12em] text-foreground-secondary">Version</span>
          <span className="text-lg font-semibold">{displayed ? displayed.displayNumber : "—"}</span>
        </span>
        <span className="text-sm text-foreground-secondary">{displayed ? ROLE_LABEL[displayed.role] : ""}</span>
        <IconChevronDown className={cn("h-4 w-4 shrink-0 text-foreground-secondary", open && "rotate-180")} aria-hidden="true" />
      </button>
      {open && placement !== null && createPortal(
        <div
          ref={panelRef}
          data-placement={placement.placement}
          // Fixed to the viewport and portalled to <body>: no ancestor's overflow or stacking context can clip it. z-40 sits above the sticky header (z-30) and below dialogs (z-50).
          style={{ position: "fixed", left: placement.left, width: placement.width, top: placement.top ?? undefined, bottom: placement.bottom ?? undefined }}
          className="z-40 rounded-lg border border-border bg-surface p-2 shadow-lg"
        >
          <ul
            ref={listRef}
            id={`${uid}-list`}
            role="listbox"
            tabIndex={-1}
            aria-labelledby={`${uid}-button`}
            aria-activedescendant={`${uid}-opt-${activeId}`}
            onKeyDown={onListKeyDown}
            style={{ maxHeight: Math.max(0, placement.maxHeight - PANEL_CHROME_PX) }}
            className="flex flex-col gap-1 overflow-y-auto overscroll-contain focus:outline-none"
          >
            {current.length > 0 && (
              <li role="presentation">
                <ul role="group" aria-label="Current" className="flex flex-col gap-1">
                  <li role="presentation" className="px-3 pt-1 text-xs font-medium uppercase tracking-[0.12em] text-foreground-secondary">
                    Current
                  </li>
                  {current.map(option)}
                </ul>
              </li>
            )}
            {history.length > 0 && (
              <li role="presentation">
                <ul role="group" aria-label="History" className="flex flex-col gap-1">
                  <li role="presentation" className="px-3 pt-2 text-xs font-medium uppercase tracking-[0.12em] text-foreground-secondary">
                    History
                  </li>
                  {history.map(option)}
                </ul>
              </li>
            )}
          </ul>
        </div>,
        document.body,
      )}
    </div>
  );
}
