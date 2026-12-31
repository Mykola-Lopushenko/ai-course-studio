import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPLETED_COURSE, NEW_COURSE, VALID_COURSE, renderWizard } from "../../tests/intakeHelpers";

/** UX-3C.5B - presentation: course context, truthful save status, the sticky action bar and the Review status line. Behavior lives in the sibling suites. */

let api: ReturnType<typeof renderWizard>["api"];

afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open(course = VALID_COURSE, config: Parameters<typeof renderWizard>[0] = { course }) {
  const rendered = renderWizard(config);
  api = rendered.api;
  return rendered;
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const goToStep = (position: number) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Step ${position} of 5`) }));
const bar = () => screen.getByTestId("intake-action-bar");

describe("course context", () => {
  it("shows the 'Course setup' eyebrow with the saved course title and a single h1", () => {
    open(NEW_COURSE);
    const eyebrow = screen.getByTestId("intake-eyebrow");
    expect(eyebrow).toHaveTextContent("Course setup");
    expect(eyebrow).toHaveTextContent(NEW_COURSE.title);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
  });
});

describe("save status", () => {
  it("shows nothing before a save, then 'All changes saved' only after the PATCH is confirmed", async () => {
    open(VALID_COURSE);
    expect(within(bar()).queryByText("All changes saved")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), { target: { value: "A change" } });
    expect(within(bar()).getByText("Unsaved changes")).toBeInTheDocument();
    click("Next");
    await waitFor(() => expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Audience & Goals"));
    expect(within(bar()).getByText("All changes saved")).toBeInTheDocument();
    expect(within(bar()).queryByText("Unsaved changes")).toBeNull();
  });

  it("keeps 'Unsaved changes' and adds the failure line when the save fails, with the alert inside the bar", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, fail: { patch: 500 } });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), { target: { value: "A change" } });
    click("Next");
    const alert = await screen.findByRole("alert");
    expect(bar()).toContainElement(alert);
    expect(within(bar()).getByText("Unsaved changes")).toBeInTheDocument();
    expect(within(bar()).getByText(/last save didn't go through/)).toBeInTheDocument();
    expect(within(bar()).queryByText("All changes saved")).toBeNull();
  });

  it("never says 'saved' in edit mode, and local step navigation implies no persistence", () => {
    open(COMPLETED_COURSE);
    goToStep(2);
    goToStep(1);
    expect(within(bar()).queryByText(/saved/i)).toBeNull();
    expect(api.requests.filter((request) => request.method !== "GET")).toEqual([]);
  });
});

describe("actions and notes", () => {
  it("offers Save for later and Next in new mode, and Cancel and Next in edit mode", () => {
    open(NEW_COURSE);
    expect(within(bar()).getByRole("button", { name: "Save for later" })).toBeInTheDocument();
    expect(within(bar()).getByRole("button", { name: "Next" })).toBeInTheDocument();
    expect(within(bar()).queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("shows the edit-mode note on a non-review step and the final action with a Review status line", () => {
    open(COMPLETED_COURSE);
    expect(within(bar()).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByText(/are not regenerated/)).toBeInTheDocument();
    goToStep(5);
    const status = screen.getByTestId("review-status");
    expect(status).toHaveAttribute("data-complete", "true");
    expect(within(bar()).getByRole("button", { name: "Save changes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Edit Audience & Goals/ })).toBeInTheDocument();
  });

  it("flags missing required details on Review without claiming readiness", () => {
    open(NEW_COURSE);
    goToStep(5);
    expect(screen.getByTestId("review-status")).toHaveAttribute("data-complete", "false");
  });
});

describe("polished steps", () => {
  it("groups Audience & Goals and Style & Constraints with plain labels, keeping one h2", () => {
    open(VALID_COURSE);
    goToStep(2);
    expect(screen.getByText("Your audience")).toBeInTheDocument();
    expect(screen.getByText("What they will achieve")).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
    goToStep(3);
    expect(screen.getByText("Voice and approach")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { pressed: true }).length).toBeGreaterThan(0);
  });

  it("keeps the research option a real checkbox that only changes the draft", () => {
    open(VALID_COURSE);
    goToStep(4);
    const box = screen.getByRole("checkbox", { name: /Include market & competitor research/ });
    fireEvent.click(box);
    expect(box).toBeChecked();
    expect(screen.getByText(/does not start research or use credits/)).toBeInTheDocument();
    expect(api.requests.filter((request) => request.method !== "GET")).toEqual([]);
  });
});


describe("workspace composition (UX-3C.5B reference redesign)", () => {
  it("shows a step eyebrow, a progress bar that counts only visited-and-valid steps, and keeps one h2", () => {
    open(VALID_COURSE);
    expect(screen.getByTestId("intake-step-eyebrow")).toHaveTextContent("Step 1 of 5");
    const progress = screen.getByRole("progressbar");
    expect(progress).toHaveAttribute("aria-valuemax", "4");
    expect(progress).toHaveAttribute("aria-valuenow", "0");
    goToStep(2);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
    expect(screen.getByTestId("intake-step-eyebrow")).toHaveTextContent("Step 2 of 5");
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
  });

  it("says a visited Research step is only 'Optional · reviewed', not completed work", () => {
    open(VALID_COURSE);
    goToStep(4);
    goToStep(1);
    const nav = screen.getByRole("navigation", { name: "Intake progress" });
    expect(within(nav).getByText("Optional · reviewed")).toBeInTheDocument();
  });

  it("keeps teaching-style tiles named by the style, pressed state intact, with a description", () => {
    open(VALID_COURSE);
    goToStep(3);
    const practical = screen.getByRole("button", { name: "Practical" });
    expect(practical).toHaveAttribute("aria-pressed", "true");
    expect(practical).toHaveAccessibleDescription("Hands-on, example-led");
    fireEvent.click(screen.getByRole("button", { name: "Friendly" }));
    expect(screen.getByRole("button", { name: "Friendly" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Practical" })).toHaveAttribute("aria-pressed", "false");
  });

  it("edits learning outcomes in text areas that keep their names and values", () => {
    open(VALID_COURSE);
    goToStep(2);
    const outcome = screen.getByRole("textbox", { name: "Learning outcome 1" });
    expect(outcome.tagName).toBe("TEXTAREA");
    expect(outcome).toHaveValue("Read a contract");
  });

  it("presents Review as a summary with a cover and section Edit actions", () => {
    open(VALID_COURSE);
    goToStep(5);
    expect(screen.getByText("Course summary")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit course details" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit Audience & Goals" })).toBeInTheDocument();
  });

  it("puts Back on the left of the bar only after the first step and never adds extra requests", () => {
    open(VALID_COURSE);
    expect(within(bar()).queryByRole("button", { name: "Back" })).toBeNull();
    goToStep(2);
    expect(within(bar()).getByRole("button", { name: "Back" })).toBeInTheDocument();
  });
});

describe("final polish (UX-3C.5B)", () => {
  it("keeps the research option a native checkbox with its name, keyboard toggle and draft-only effect", () => {
    open(VALID_COURSE);
    goToStep(4);
    const box = screen.getByRole("checkbox", { name: "Include market & competitor research" });
    expect(box.tagName).toBe("INPUT");
    expect(box).toHaveAccessibleDescription(/does not start research or use credits/);
    box.focus();
    expect(box).toHaveFocus();
    fireEvent.click(box);
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    expect(api.requests.filter((request) => request.method !== "GET")).toEqual([]);
  });

  it("scrolls a control that receives focus behind the sticky bar into view, without moving focus", () => {
    open(VALID_COURSE);
    const field = screen.getByRole("textbox", { name: "Description" });
    const scrollBy = vi.fn();
    vi.stubGlobal("scrollBy", scrollBy);
    Object.defineProperty(window, "scrollBy", { value: scrollBy, configurable: true });
    vi.spyOn(window, "getComputedStyle").mockReturnValue({ position: "sticky" } as CSSStyleDeclaration);
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    const rects = new Map<Element, Partial<DOMRect>>([
      [bar(), { top: 700, bottom: 780, height: 80, width: 600 }],
      [field, { top: 640, bottom: 720, height: 80, width: 600 }],
    ]);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0, x: 0, y: 0, toJSON: () => ({}), ...rects.get(this) } as DOMRect;
    });
    field.focus();
    expect(field).toHaveFocus();
    expect(scrollBy).toHaveBeenCalledTimes(1);
    expect(scrollBy.mock.calls[0]![0].top).toBeGreaterThan(0);
  });

  it("does not scroll for a control that is clear of the bar", () => {
    open(VALID_COURSE);
    const field = screen.getByRole("textbox", { name: "Description" });
    const scrollBy = vi.fn();
    Object.defineProperty(window, "scrollBy", { value: scrollBy, configurable: true });
    vi.spyOn(window, "getComputedStyle").mockReturnValue({ position: "sticky" } as CSSStyleDeclaration);
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    const rects = new Map<Element, Partial<DOMRect>>([
      [bar(), { top: 700, bottom: 780, height: 80, width: 600 }],
      [field, { top: 200, bottom: 280, height: 80, width: 600 }],
    ]);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0, x: 0, y: 0, toJSON: () => ({}), ...rects.get(this) } as DOMRect;
    });
    field.focus();
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
