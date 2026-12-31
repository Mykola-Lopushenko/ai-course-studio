import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { installVisibleListboxTriggerGeometry } from "../../../../tests/popupGeometry";
import { BriefSectionIndex, buildSectionLinks } from "./BriefSectionIndex";

/** UX-3C.5CD.FIX1 (F8). Authored without execution (Vitest unavailable). */
describe("buildSectionLinks", () => {
  it("lists only the sections that exist, in reading order", () => {
    expect(buildSectionLinks({ audience: false, outcomes: true, teaching: false, research: false, review: false, details: false }).map((l) => l.label)).toEqual(["Overview", "Learning outcomes"]);
    expect(buildSectionLinks({ audience: true, outcomes: true, teaching: true, research: true, review: true, details: true }).map((l) => l.label)).toEqual([
      "Overview", "Audience", "Learning outcomes", "Teaching style", "Research", "Recommendations & questions", "Additional details",
    ]);
  });
});

describe("BriefSectionIndex", () => {
  const links = buildSectionLinks({ audience: true, outcomes: true, teaching: false, research: false, review: false, details: false });
  function renderWithSections() {
    return render(
      <div>
        <BriefSectionIndex links={links} />
        {links.map((l) => (
          <section key={l.id} id={l.id} tabIndex={-1} aria-label={l.label}>
            {l.label} content
          </section>
        ))}
      </div>,
    );
  }
  it("renders nothing for a single section", () => {
    const { container } = render(<BriefSectionIndex links={[links[0]!]} />);
    expect(container).toBeEmptyDOMElement();
  });
  it("is a labelled navigation with one real button per section", () => {
    renderWithSections();
    expect(screen.getByRole("navigation", { name: "Brief sections" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Learning outcomes" }).length).toBeGreaterThan(0);
  });
  it("activating a link scrolls to the section and MOVES FOCUS to it (not only a scroll margin)", () => {
    window.scrollTo = vi.fn() as never;
    renderWithSections();
    fireEvent.click(screen.getAllByRole("button", { name: "Learning outcomes" })[0]!);
    expect(window.scrollTo).toHaveBeenCalled();
    expect(document.activeElement).toBe(document.getElementById("brief-section-outcomes"));
    expect(screen.getAllByRole("button", { name: "Learning outcomes" })[0]).toHaveAttribute("aria-current", "location");
  });
});

/**
 * UX-3C.5CD.R5.FIX7. Below lg the navigation is the horizontal bar when every label fits, otherwise the compact selector. jsdom has NO layout, so the widths below are deterministic MOCKS of
 * the bar's width and of the labels' natural width: these tests prove the mode RULES, the single exposed mode, the wiring to the page's jump and scroll-spy, and cleanup - they do NOT prove
 * how a real browser lays anything out. That needs the browser check at 360, 390, 768, 1024, 1280 and 1440 px in both themes.
 */
installVisibleListboxTriggerGeometry();

describe("compact navigation: mode selection (mocked geometry)", () => {
  const links = buildSectionLinks({ audience: true, outcomes: true, teaching: true, research: false, review: false, details: true });
  const geo = { available: 360, required: 700 };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    geo.available = 360;
    geo.required = 700;
  });

  function renderNav() {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
      return (this as HTMLElement).dataset.layout === "bar" ? geo.available : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "brief-section-measurer" ? geo.required : 0;
    });
    const utils = render(
      <div>
        <BriefSectionIndex links={links} />
        {links.map((l) => (
          <section key={l.id} id={l.id} tabIndex={-1} aria-label={l.label} />
        ))}
      </div>,
    );
    return { ...utils, nav: () => screen.getByRole("navigation", { name: "Brief sections (compact)" }) };
  }
  const resizeTo = (available: number, required = geo.required) => {
    geo.available = available;
    geo.required = required;
    act(() => void window.dispatchEvent(new Event("resize")));
  };
  /** Exactly ONE interactive navigation form is exposed in the compact nav, never both and never a duplicate. */
  function expectOnly(nav: HTMLElement, mode: "bar" | "select") {
    expect(nav).toHaveAttribute("data-mode", mode);
    const buttons = within(nav).getAllByRole("button");
    if (mode === "bar") {
      expect(nav.querySelectorAll("ol")).toHaveLength(1);
      expect(buttons).toHaveLength(links.length);
      expect(nav.querySelector("[aria-haspopup]")).toBeNull();
    } else {
      expect(nav.querySelector("ol")).toBeNull();
      expect(buttons).toHaveLength(1);
      expect(buttons[0]).toHaveAttribute("aria-haspopup", "listbox");
    }
    expect(document.querySelectorAll('[aria-haspopup="listbox"]')).toHaveLength(mode === "select" ? 1 : 0);
  }

  it.each([
    [360, 700, "select"],
    [390, 700, "select"],
    [768, 700, "bar"], // 700 + 16 comfort <= 768
    [768, 760, "select"], // longer labels / zoom: not comfortable
    [1024, 700, "bar"],
    [1280, 700, "bar"],
    [1440, 700, "bar"],
  ] as const)("at %ipx with labels needing %ipx the mode is %s", (available, required, mode) => {
    geo.available = available;
    geo.required = required;
    const { nav } = renderNav();
    expectOnly(nav(), mode);
  });

  it("with no layout (the jsdom default / display:none from lg up) the bar is used and nothing breaks", () => {
    geo.available = 0;
    geo.required = 0;
    const { nav } = renderNav();
    expectOnly(nav(), "bar");
  });

  it("switches in BOTH directions on resize, repeatedly, always exposing exactly one mode (no duplicate controls)", () => {
    const { nav } = renderNav();
    expectOnly(nav(), "select");
    for (let i = 0; i < 3; i += 1) {
      resizeTo(900);
      expectOnly(nav(), "bar");
      resizeTo(360);
      expectOnly(nav(), "select");
    }
    resizeTo(360, 200); // fewer / shorter labels: the same width now fits
    expectOnly(nav(), "bar");
    resizeTo(360, 700);
    expectOnly(nav(), "select");
  });

  it("widening while the list is open closes it with the selector (no orphan popup, no leftover pointer listener)", async () => {
    const { nav } = renderNav();
    fireEvent.click(within(nav()).getByRole("button"));
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
    resizeTo(900);
    expect(screen.queryByRole("listbox")).toBeNull();
    expectOnly(nav(), "bar");
  });

  it("the selector shows the current section and position from the links, and every section can be chosen: the page jumps, focus lands on the section, the list closes", async () => {
    window.scrollTo = vi.fn() as never;
    const { nav } = renderNav();
    for (const [i, l] of links.entries()) {
      fireEvent.click(within(nav()).getByRole("button"));
      const list = await screen.findByRole("listbox");
      fireEvent.click(within(list).getByRole("option", { name: new RegExp(l.label) }));
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(document.activeElement).toBe(document.getElementById(l.id));
      expect(within(nav()).getByRole("button")).toHaveAccessibleName(`Course brief sections: ${l.label}, ${i + 1} of ${links.length}`);
    }
    expect(window.scrollTo).toHaveBeenCalledTimes(links.length);
    expect(vi.mocked(window.scrollTo).mock.calls.every(([o]) => (o as ScrollToOptions).behavior === "auto")).toBe(true); // never animated: reduced motion needs nothing more
  });

  it("the jump clears the sticky header AND the compact bar in both modes (same height), then focuses the section", async () => {
    window.scrollTo = vi.fn() as never;
    Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
    const target = links[3]!;
    for (const mode of ["bar", "select"] as const) {
      geo.available = mode === "bar" ? 900 : 360;
      const { nav, unmount } = renderNav();
      nav().getBoundingClientRect = () => ({ top: 64, bottom: 116, left: 0, right: 360, width: 360, height: 52, x: 0, y: 64, toJSON: () => ({}) }) as DOMRect;
      document.getElementById(target.id)!.getBoundingClientRect = () => ({ top: 1000, bottom: 1200, left: 0, right: 360, width: 360, height: 200, x: 0, y: 1000, toJSON: () => ({}) }) as DOMRect;
      expect(nav()).toHaveClass("h-[3.25rem]"); // one fixed height for both forms: switching never shifts the page
      if (mode === "bar") fireEvent.click(within(nav()).getByRole("button", { name: target.label }));
      else {
        fireEvent.click(within(nav()).getByRole("button"));
        fireEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name: new RegExp(target.label) }));
      }
      expect(window.scrollTo).toHaveBeenLastCalledWith({ top: 1000 - 72 - 52 - 8, behavior: "auto" });
      expect(document.activeElement).toBe(document.getElementById(target.id));
      unmount();
    }
  });

  describe("scroll-spy", () => {
    function stubObserver() {
      let callback: IntersectionObserverCallback = () => undefined;
      class FakeObserver {
        constructor(cb: IntersectionObserverCallback) {
          callback = cb;
        }
        observe = vi.fn();
        disconnect = vi.fn();
        unobserve = vi.fn();
        takeRecords = () => [];
      }
      vi.stubGlobal("IntersectionObserver", FakeObserver);
      return (id: string) =>
        act(() => {
          callback([{ isIntersecting: true, target: document.getElementById(id)!, boundingClientRect: { top: 0 } } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
        });
    }
    it("updates the selector's label and position as the page scrolls, without opening the list or moving focus", () => {
      const spy = stubObserver();
      const { nav } = renderNav();
      const before = document.activeElement;
      for (const [i, l] of links.entries()) {
        spy(l.id);
        expect(within(nav()).getByRole("button")).toHaveAccessibleName(`Course brief sections: ${l.label}, ${i + 1} of ${links.length}`);
        expect(screen.queryByRole("listbox")).toBeNull();
        expect(document.activeElement).toBe(before);
      }
    });
    it("updates the bar's aria-current in bar mode, and the position survives a mode switch", () => {
      const spy = stubObserver();
      geo.available = 900;
      const { nav } = renderNav();
      spy(links[3]!.id);
      expect(within(nav()).getByRole("button", { name: links[3]!.label })).toHaveAttribute("aria-current", "location");
      resizeTo(360);
      expect(within(nav()).getByRole("button")).toHaveAccessibleName(`Course brief sections: ${links[3]!.label}, 4 of ${links.length}`);
    });
  });

  it("the hidden measurer adds no text, no interactive content and no overflow: aria-hidden, zero-size and clipped, labels supplied by CSS", () => {
    const { nav } = renderNav();
    const measurer = screen.getByTestId("brief-section-measurer");
    const box = measurer.parentElement!;
    expect(box).toHaveAttribute("aria-hidden", "true");
    expect(box).toHaveClass("absolute", "h-0", "w-0", "overflow-hidden", "pointer-events-none", "invisible", "lg:hidden");
    expect(measurer.textContent).toBe("");
    expect(measurer.querySelector("button, a, input, [tabindex]")).toBeNull();
    expect([...measurer.children].map((c) => c.getAttribute("data-label"))).toEqual(links.map((l) => l.label));
    expect(nav().contains(box)).toBe(false); // it can never become scrollable overflow of the bar
    for (const el of screen.getAllByText("Overview")) expect(el.closest("button"), "a section label that is not inside a button would be a stray text copy").not.toBeNull(); // no text from the measurer
  });

  it("keeps the sticky, hidden-scrollbar, below-lg structure in both modes; the desktop list is untouched", () => {
    const { nav } = renderNav();
    for (const available of [360, 900]) {
      resizeTo(available);
      expect(nav()).toHaveClass("scrollbar-hidden", "overflow-x-auto", "sticky", "top-16", "lg:hidden");
      expect(nav()).not.toHaveClass("overflow-hidden");
    }
    const desktop = screen.getByRole("navigation", { name: "Brief sections" });
    expect(desktop.querySelector('[aria-haspopup], [data-testid="brief-section-measurer"]')).toBeNull();
    expect(desktop).toHaveClass("hidden", "lg:block");
  });

  it("removes its resize listener and disconnects its observers on unmount", () => {
    const observers: { observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
    class FakeResizeObserver {
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
      constructor() {
        observers.push(this);
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderNav();
    const resize = add.mock.calls.filter(([type]) => type === "resize");
    expect(resize).toHaveLength(1);
    expect(observers).toHaveLength(1);
    expect(observers[0]!.observe).toHaveBeenCalledTimes(2); // the bar and the measurer
    unmount();
    expect(remove.mock.calls.some(([type, handler]) => type === "resize" && handler === resize[0]![1])).toBe(true);
    expect(observers[0]!.disconnect).toHaveBeenCalledTimes(1);
  });

  it("opening or choosing a section makes no network request", async () => {
    window.scrollTo = vi.fn() as never;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { nav } = renderNav();
    fireEvent.click(within(nav()).getByRole("button"));
    fireEvent.click(within(await screen.findByRole("listbox")).getAllByRole("option")[2]!);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
