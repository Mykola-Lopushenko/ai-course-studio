import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { installVisibleListboxTriggerGeometry } from "../../../../tests/popupGeometry";
import { buildSectionLinks } from "./BriefSectionIndex";
import { BriefSectionSelect } from "./BriefSectionSelect";

/**
 * UX-3C.5CD.R5.FIX7. The compact section selector. The trigger's rectangle is a deterministic MOCK (jsdom has no layout; see tests/popupGeometry.ts): these tests prove the
 * interaction, semantics and cleanup, not how a browser positions or paints the list.
 */
installVisibleListboxTriggerGeometry();
afterEach(() => vi.unstubAllGlobals());

const links = buildSectionLinks({ audience: true, outcomes: true, teaching: true, research: false, review: false, details: true }); // the five sections of the approved example
const trigger = () => screen.getByRole("button", { name: /^Course brief sections:/ });
function mount(currentId = links[0]!.id, onSelect = vi.fn()) {
  const utils = render(<BriefSectionSelect links={links} currentId={currentId} onSelect={onSelect} />);
  return { ...utils, onSelect };
}
const openList = async () => {
  fireEvent.click(trigger());
  const list = await screen.findByRole("listbox", { name: "Available sections" });
  await waitFor(() => expect(list).toHaveFocus());
  return list;
};

describe("trigger", () => {
  it("names the current section and its position from the data (not hard-coded) and is a closed listbox disclosure", () => {
    mount(links[2]!.id);
    expect(trigger()).toHaveAccessibleName(`Course brief sections: ${links[2]!.label}, 3 of ${links.length}`);
    expect(trigger()).toHaveAttribute("aria-haspopup", "listbox");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("brief-section-position")).toHaveTextContent(`3 of ${links.length}`);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
  it("the position follows the number of sections (3 sections -> 'x of 3')", () => {
    render(<BriefSectionSelect links={links.slice(0, 3)} currentId={links[0]!.id} onSelect={vi.fn()} />);
    expect(screen.getByTestId("brief-section-position")).toHaveTextContent("1 of 3");
  });
  it("is at least 44px tall, full width of its container, and its motion yields to prefers-reduced-motion", () => {
    mount();
    expect(trigger()).toHaveClass("min-h-11", "w-full", "motion-reduce:transition-none");
    expect(trigger().querySelector("svg.motion-reduce\\:transition-none")).not.toBeNull(); // the chevron rotation
  });
});

describe("list", () => {
  it("opens with every section as an option in order, marks ONLY the current one selected and focuses the list", async () => {
    mount(links[2]!.id);
    const list = await openList();
    const options = within(list).getAllByRole("option");
    expect(options.map((o) => o.textContent?.replace("Current", ""))).toEqual(links.map((l) => l.label));
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(links.map((l) => String(l.id === links[2]!.id)));
    expect(options.every((o) => o.classList.contains("min-h-11"))).toBe(true);
    expect(within(options[2]!).getByText("Current")).toBeInTheDocument();
    expect(list).toHaveAttribute("aria-activedescendant", options[2]!.id); // opening identifies the current section
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(trigger()).toHaveAttribute("aria-controls", list.id);
  });
  it("is portalled to <body> and anchored with fixed positioning, so no sticky container can clip it", async () => {
    mount();
    const list = await openList();
    const panel = list.closest("[data-placement]") as HTMLElement;
    expect(panel.parentElement).toBe(document.body);
    expect(panel.style.position).toBe("fixed");
    expect(panel).toHaveClass("z-40");
  });
  it("keyboard: arrows, Home and End move the highlight (clamped); Enter chooses it and the list closes WITHOUT taking focus back", async () => {
    const { onSelect } = mount();
    const list = await openList();
    const active = () => document.getElementById(list.getAttribute("aria-activedescendant")!)!.textContent;
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(active()).toContain(links[1]!.label);
    fireEvent.keyDown(list, { key: "End" });
    expect(active()).toContain(links[links.length - 1]!.label);
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(active()).toContain(links[links.length - 1]!.label); // clamped
    fireEvent.keyDown(list, { key: "Home" });
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(active()).toContain(links[0]!.label); // clamped
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(links[2]!.id);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger()).not.toHaveFocus(); // the page's jump hands focus to the section; the trigger must not take it back
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
  });
  it("Space chooses too, and a click on an option chooses it", async () => {
    const { onSelect } = mount();
    let list = await openList();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: " " });
    expect(onSelect).toHaveBeenLastCalledWith(links[1]!.id);
    list = await openList();
    fireEvent.click(within(list).getByRole("option", { name: new RegExp(links[4]!.label) }));
    expect(onSelect).toHaveBeenLastCalledWith(links[4]!.id);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onSelect).toHaveBeenCalledTimes(2);
  });
  it("every section can be chosen", async () => {
    const { onSelect } = mount();
    for (const l of links) {
      const list = await openList();
      fireEvent.click(within(list).getByRole("option", { name: new RegExp(l.label) }));
    }
    expect(onSelect.mock.calls.map((c) => c[0])).toEqual(links.map((l) => l.id));
  });
  it("Escape closes and RETURNS focus to the trigger without choosing", async () => {
    const { onSelect } = mount();
    const list = await openList();
    fireEvent.keyDown(list, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger()).toHaveFocus();
    expect(onSelect).not.toHaveBeenCalled();
  });
  it("Tab and an outside press close it without choosing and without stealing focus", async () => {
    const { onSelect } = mount();
    let list = await openList();
    fireEvent.keyDown(list, { key: "Tab" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger()).not.toHaveFocus();
    list = await openList();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger()).not.toHaveFocus();
    expect(onSelect).not.toHaveBeenCalled();
  });
  it("a press INSIDE the list does not dismiss it; the trigger toggles it; ArrowDown on the closed trigger opens it", async () => {
    mount();
    const list = await openList();
    fireEvent.pointerDown(list);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.click(trigger());
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
  });
});

describe("scroll-spy updates (the page moved the current section)", () => {
  it("update the trigger's label and position while closed: nothing opens, focus does not move", () => {
    const { rerender } = mount();
    const before = document.activeElement;
    rerender(<BriefSectionSelect links={links} currentId={links[3]!.id} onSelect={vi.fn()} />);
    expect(trigger()).toHaveAccessibleName(`Course brief sections: ${links[3]!.label}, 4 of ${links.length}`);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(before);
  });
  it("while open, they move the 'Current' marker but never the user's own highlight or the focus", async () => {
    const { rerender } = mount();
    const list = await openList();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    const highlighted = list.getAttribute("aria-activedescendant");
    rerender(<BriefSectionSelect links={links} currentId={links[3]!.id} onSelect={vi.fn()} />);
    const options = within(screen.getByRole("listbox")).getAllByRole("option");
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(links.map((l) => String(l.id === links[3]!.id)));
    expect(screen.getByRole("listbox")).toHaveAttribute("aria-activedescendant", highlighted);
    expect(screen.getByRole("listbox")).toHaveFocus();
  });
});

describe("cleanup and side effects", () => {
  it("every window / document listener added while open is removed on unmount", async () => {
    const addW = vi.spyOn(window, "addEventListener");
    const remW = vi.spyOn(window, "removeEventListener");
    const addD = vi.spyOn(document, "addEventListener");
    const remD = vi.spyOn(document, "removeEventListener");
    try {
      const { unmount } = mount();
      await openList();
      const mine = [
        ...addW.mock.calls.filter(([t]) => t === "resize" || t === "scroll").map(([t, h]) => [t, h] as const),
        ...addD.mock.calls.filter(([t]) => t === "pointerdown").map(([t, h]) => [`document:${t}`, h] as const),
      ];
      expect(mine.map(([t]) => t).sort()).toEqual(["document:pointerdown", "resize", "scroll"]);
      unmount();
      const removed = [
        ...remW.mock.calls.map(([t, h]) => [t, h] as const),
        ...remD.mock.calls.map(([t, h]) => [`document:${t}`, h] as const),
      ];
      for (const entry of mine) expect(removed, `${entry[0]} was not removed`).toContainEqual(entry);
    } finally {
      addW.mockRestore();
      remW.mockRestore();
      addD.mockRestore();
      remD.mockRestore();
    }
  });
  it("closing the list removes its listeners while the trigger stays mounted", async () => {
    const remW = vi.spyOn(window, "removeEventListener");
    const remD = vi.spyOn(document, "removeEventListener");
    try {
      mount();
      const list = await openList();
      fireEvent.keyDown(list, { key: "Escape" });
      expect(remW.mock.calls.map(([t]) => t)).toEqual(expect.arrayContaining(["resize", "scroll"]));
      expect(remD.mock.calls.map(([t]) => t)).toContain("pointerdown");
    } finally {
      remW.mockRestore();
      remD.mockRestore();
    }
  });
  it("opening and choosing make no network request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mount();
    const list = await openList();
    fireEvent.click(within(list).getAllByRole("option")[1]!);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
