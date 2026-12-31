import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IntakeStepper } from "./IntakeStepper";
import { IntakeStepperMobile } from "./IntakeStepperMobile";

/** Structure, semantics and behaviour of the narrow-screen Stepper. jsdom does not lay anything out or apply colours. */

afterEach(() => {
  vi.unstubAllGlobals();
});

const completed = [true, true, false, false, false];
const TOGGLE = /^Progress: step/;

function showMobile(overrides: Partial<{ currentIndex: number; completed: boolean[]; disabled: boolean }> = {}) {
  const onSelect = vi.fn();
  const utils = render(<IntakeStepperMobile currentIndex={2} completed={completed} onSelect={onSelect} {...overrides} />);
  return { onSelect, ...utils };
}

const toggle = () => screen.getByRole("button", { name: TOGGLE });
const expand = () => fireEvent.click(toggle());
const rows = () => within(screen.getByRole("list")).getAllByRole("button");

/** A controllable `matchMedia`: `set(false)` simulates the window growing past the breakpoint. */
function stubViewport(narrow: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: narrow,
    addEventListener: (_type: string, listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      listeners.delete(listener);
    },
  };
  const matchMedia = vi.fn((_query: string) => query);
  vi.stubGlobal("matchMedia", matchMedia);
  return {
    matchMedia,
    listeners,
    set(matches: boolean) {
      query.matches = matches;
      for (const listener of [...listeners]) listener();
    },
  };
}

describe("IntakeStepperMobile collapsed state", () => {
  it("is one labelled navigation whose only visible control is the progress button, collapsed by default", () => {
    showMobile();
    const nav = screen.getByRole("navigation", { name: "Intake progress" });
    expect(within(nav).getAllByRole("button")).toHaveLength(1);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle()).toHaveAttribute("type", "button");
    expect(screen.getByRole("list", { hidden: true })).toHaveAttribute("hidden");
  });

  it("shows 'Step X of 5' and the current step's name, and no percentage", () => {
    showMobile({ currentIndex: 3 });
    expect(toggle()).toHaveTextContent("Step 4 of 5");
    expect(toggle()).toHaveTextContent("Research");
    expect(document.body.textContent).not.toMatch(/%/);
  });

  it("gives the progress button an accessible name with the position and the real completed count", () => {
    showMobile();
    expect(toggle()).toHaveAccessibleName("Progress: step 3 of 5, Style, 2 of 5 steps completed");
  });

  it("draws five segments that follow the real state, and never counts the current step as completed", () => {
    const states = (container: HTMLElement) => Array.from(container.querySelectorAll("[data-segment]")).map((segment) => segment.getAttribute("data-segment"));
    const first = showMobile();
    expect(states(first.container)).toEqual(["completed", "completed", "current", "upcoming", "upcoming"]);
    first.unmount();
    const second = showMobile({ currentIndex: 0, completed: [true, false, true, false, false] });
    expect(states(second.container)).toEqual(["current", "upcoming", "completed", "upcoming", "upcoming"]);
    second.unmount();
    const third = showMobile({ completed: [false, false, false, false, false] });
    expect(third.container.querySelectorAll('[data-segment="completed"]')).toHaveLength(0);
    for (const segment of Array.from(third.container.querySelectorAll("[data-segment]"))) expect(segment.parentElement).toHaveAttribute("aria-hidden", "true");
  });
});

describe("IntakeStepperMobile expanded state", () => {
  it("expands and collapses with aria-expanded and aria-controls", () => {
    showMobile();
    const list = screen.getByRole("list", { hidden: true });
    expect(toggle().getAttribute("aria-controls")).toBe(list.id);
    expand();
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(list).not.toHaveAttribute("hidden");
    expect(rows()).toHaveLength(5);
    expand();
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(list).toHaveAttribute("hidden");
  });

  it("lists all five steps in order with the same accessible names as the desktop Stepper", () => {
    showMobile();
    expand();
    expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual([
      "Step 1 of 5: Basics, completed",
      "Step 2 of 5: Audience, completed",
      "Step 3 of 5: Style, current",
      "Step 4 of 5: Research, not completed",
      "Step 5 of 5: Review, not completed",
    ]);
  });

  it("keeps the number in every row's circle, and adds a separate outlined check only to completed rows", () => {
    showMobile();
    expand();
    rows().forEach((row, index) => {
      const circle = row.querySelector("span");
      expect(circle).toHaveAttribute("aria-hidden", "true");
      expect(circle?.textContent).toBe(String(index + 1));
      expect(circle?.querySelector("svg")).toBeNull();
      const checks = row.querySelectorAll("svg");
      if (index < 2) {
        expect(checks).toHaveLength(1);
        expect(circle?.contains(checks[0])).toBe(false);
        expect(checks[0]).toHaveClass("h-6", "w-6");
        expect(checks[0].getAttribute("stroke-width")).toBe("2.5");
        expect(checks[0]).toHaveAttribute("aria-hidden", "true");
      } else {
        expect(checks).toHaveLength(0);
      }
    });
  });

  it("marks the current step with aria-current, a highlighted row and the visible word 'Current'", () => {
    showMobile();
    expand();
    const current = rows().filter((row) => row.getAttribute("aria-current") === "step");
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAccessibleName("Step 3 of 5: Style, current");
    expect(current[0].className).toContain("bg-selected");
    expect(current[0]).toHaveTextContent("Current");
    expect(rows().filter((row) => row.textContent?.includes("Current"))).toHaveLength(1);
  });

  it("does not let a step that is valid and visited look completed while it is the current one", () => {
    showMobile({ currentIndex: 0 });
    expand();
    expect(rows()[0]).toHaveAccessibleName("Step 1 of 5: Basics, current");
    expect(rows()[0].querySelector("svg")).toBeNull();
  });

  it("does not treat earlier steps as completed just because they come earlier", () => {
    showMobile({ currentIndex: 4, completed: [false, false, false, false, false] });
    expand();
    expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual([
      "Step 1 of 5: Basics, not completed",
      "Step 2 of 5: Audience, not completed",
      "Step 3 of 5: Style, not completed",
      "Step 4 of 5: Research, not completed",
      "Step 5 of 5: Review, current",
    ]);
    expect(document.querySelectorAll("svg[stroke-width='2.5']")).toHaveLength(0);
  });

  it("shows upcoming steps in a neutral circle with their name, and still reports a selection exactly like the desktop Stepper", () => {
    const { onSelect } = showMobile();
    expand();
    const upcoming = rows()[3];
    expect(upcoming).toHaveTextContent("Research");
    expect(upcoming.className).not.toContain("bg-selected");
    fireEvent.click(upcoming);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(3);
  });

  it("collapses after a step is chosen", () => {
    showMobile();
    expand();
    fireEvent.click(rows()[0]);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
  });

  it("disables every step row while a request is pending, so nothing is selected", () => {
    const { onSelect } = showMobile({ disabled: true });
    expand();
    for (const row of rows()) {
      expect(row).toBeDisabled();
      fireEvent.click(row);
    }
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("IntakeStepperMobile keyboard and targets", () => {
  it("uses native buttons throughout, with 44px (or larger) targets and no nested controls", () => {
    showMobile();
    expand();
    expect(toggle().className).toContain("min-h-11");
    for (const row of rows()) expect(row.className).toContain("min-h-12");
    for (const button of screen.getAllByRole("button")) {
      expect(button.tagName).toBe("BUTTON");
      expect(button).toHaveAttribute("type", "button");
      expect(within(button).queryAllByRole("button")).toHaveLength(0);
      expect(button.className).toContain("focus-visible:ring-2");
    }
  });

  it("closes on Escape and returns focus to the progress button", () => {
    showMobile();
    expand();
    rows()[1].focus();
    fireEvent.keyDown(rows()[1], { key: "Escape" });
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle()).toHaveFocus();
  });

  it("ignores Escape while it is already collapsed, and other keys while expanded", () => {
    showMobile();
    fireEvent.keyDown(toggle(), { key: "Escape" });
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expand();
    fireEvent.keyDown(toggle(), { key: "ArrowDown" });
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
  });

  it("respects reduced motion by not animating: the only transition is a colour change that is switched off", () => {
    showMobile();
    expand();
    for (const row of rows()) {
      expect(row.className).toContain("motion-reduce:transition-none");
      expect(row.className).not.toMatch(/animate-|duration-/);
    }
  });
});

describe("IntakeStepper chooses one layout at a time", () => {
  it("keeps the desktop Stepper when the viewport cannot be measured (no matchMedia)", () => {
    render(<IntakeStepper currentIndex={3} completed={completed} onSelect={() => {}} />);
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    expect(screen.getAllByRole("button")).toHaveLength(5);
    expect(screen.queryByRole("button", { name: TOGGLE })).toBeNull();
    expect(screen.getByText("Step 4 of 5 · Research")).toBeInTheDocument();
  });

  it("keeps the desktop Stepper on a wide viewport", () => {
    const viewport = stubViewport(false);
    render(<IntakeStepper currentIndex={0} completed={completed} onSelect={() => {}} />);
    expect(viewport.matchMedia).toHaveBeenCalledWith("(max-width: 639px)");
    expect(screen.getAllByRole("button")).toHaveLength(5);
    expect(screen.queryByRole("button", { name: TOGGLE })).toBeNull();
  });

  it("shows only the mobile Stepper on a narrow viewport, with no second set of step buttons", () => {
    stubViewport(true);
    render(<IntakeStepper currentIndex={3} completed={completed} onSelect={() => {}} />);
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByText("Step 4 of 5 · Research")).toBeNull();
    expand();
    expect(screen.getAllByRole("button")).toHaveLength(6);
    expect(screen.getAllByRole("button", { name: /^Step 4 of 5/ })).toHaveLength(1);
  });

  it("swaps layouts when the window crosses the breakpoint, still one navigation at a time, and cleans up its listener", () => {
    const viewport = stubViewport(true);
    const { unmount } = render(<IntakeStepper currentIndex={1} completed={completed} onSelect={() => {}} />);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    act(() => viewport.set(false));
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    expect(screen.getAllByRole("button")).toHaveLength(5);
    act(() => viewport.set(true));
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    unmount();
    expect(viewport.listeners.size).toBe(0);
  });

  it("passes selections from the mobile rows straight through", () => {
    stubViewport(true);
    const onSelect = vi.fn();
    render(<IntakeStepper currentIndex={0} completed={completed} onSelect={onSelect} />);
    expand();
    fireEvent.click(screen.getByRole("button", { name: /^Step 5 of 5/ }));
    expect(onSelect).toHaveBeenCalledWith(4);
  });
});
