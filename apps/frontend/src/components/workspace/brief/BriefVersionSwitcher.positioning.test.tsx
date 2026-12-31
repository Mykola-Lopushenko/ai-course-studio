import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";
import { BriefVersionSwitcher } from "./BriefVersionSwitcher";

/**
 * UX-3C.5CD.R5.FIX5 (F3). PREPARED, NOT RUN by the implementer. jsdom has no layout: the trigger's rectangle is supplied through a mocked getBoundingClientRect, so these tests prove the
 * WIRING (portal, fixed placement, reposition on scroll, close when the trigger leaves the view, dismissal and focus) and NOT real browser geometry or cross-browser appearance.
 */
type V = CanonicalBriefVersionsResponse["versions"][number];
const at = "2026-01-01T00:00:00.000Z";
const v = (id: string, version: number, role: V["role"]): V => ({ id, version, status: "approved", role, revision: 1, basisBriefVersionId: "b", createdAt: at, confirmedAt: null, discardedAt: null, seedSource: null, hasUnresolvedConflict: false }) as unknown as V;
const versions = [v("d5", 5, "active_draft"), v("c2", 2, "current_confirmed"), v("s1", 1, "superseded")];

let rect = { top: 200, bottom: 244, left: 40, right: 220, width: 180, height: 44, x: 40, y: 200, toJSON: () => ({}) };
function mount(onSelect = vi.fn()) {
  const view = render(
    <div style={{ overflow: "hidden" }}>
      <BriefVersionSwitcher versions={versions} displayedId="d5" onSelect={onSelect} />
    </div>,
  );
  const trigger = screen.getByRole("button", { name: /^version/i });
  vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => rect as DOMRect);
  return { ...view, trigger, onSelect };
}
const open = (trigger: HTMLElement) => fireEvent.click(trigger);

afterEach(() => {
  vi.restoreAllMocks();
  rect = { top: 200, bottom: 244, left: 40, right: 220, width: 180, height: 44, x: 40, y: 200, toJSON: () => ({}) };
});

describe("version selector positioning wiring", () => {
  it("renders the list in a portal on <body>, fixed to the viewport, so no ancestor overflow can clip it", () => {
    const { container, trigger } = mount();
    open(trigger);
    const list = screen.getByRole("listbox");
    expect(container.contains(list)).toBe(false);
    const panel = list.parentElement as HTMLElement;
    expect(panel.parentElement).toBe(document.body);
    expect(panel.style.position).toBe("fixed");
    expect(panel).toHaveAttribute("data-placement", "below");
    expect(panel.style.top).toBe(`${244 + 8}px`);
  });

  it("flips above the trigger when it sits near the bottom of the viewport", () => {
    rect = { ...rect, top: window.innerHeight - 60, bottom: window.innerHeight - 16, y: window.innerHeight - 60 };
    const { trigger } = mount();
    open(trigger);
    const panel = screen.getByRole("listbox").parentElement as HTMLElement;
    expect(panel).toHaveAttribute("data-placement", "above");
    expect(panel.style.bottom).not.toBe("");
    expect(panel.style.top).toBe("");
  });

  it("follows the trigger when the page scrolls, and closes (rather than floating detached) once the trigger has left the view", () => {
    const { trigger } = mount();
    open(trigger);
    const panel = () => screen.getByRole("listbox").parentElement as HTMLElement;
    expect(panel().style.top).toBe(`${244 + 8}px`);
    rect = { ...rect, top: 150, bottom: 194, y: 150 };
    act(() => void window.dispatchEvent(new Event("scroll")));
    expect(panel().style.top).toBe(`${194 + 8}px`); // re-anchored
    rect = { ...rect, top: -100, bottom: -56, y: -100 }; // scrolled away
    act(() => void window.dispatchEvent(new Event("scroll")));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps keyboard operation, Escape with focus restoration, grouping and read-only choices after the move to a portal", () => {
    const { trigger, onSelect } = mount();
    open(trigger);
    const list = screen.getByRole("listbox");
    expect(list).toHaveFocus();
    expect(Array.from(list.querySelectorAll('[role="group"]')).map((g) => g.getAttribute("aria-label"))).toEqual(["Current", "History"]);
    fireEvent.keyDown(list, { key: "End" });
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("s1");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger).toHaveFocus();
    open(trigger);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("an outside press closes it, a press inside the list does not, and the portal is removed with the list", () => {
    const { trigger } = mount();
    open(trigger);
    fireEvent.pointerDown(screen.getByRole("listbox"));
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.body.querySelector('[data-placement]')).toBeNull();
  });
});
