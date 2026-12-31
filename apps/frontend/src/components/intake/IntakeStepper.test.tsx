import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IntakeStepper, stepStatusText } from "./IntakeStepper";

describe("IntakeStepper", () => {
  const completed = [true, true, false, false, false];

  it("is a labelled navigation with one button per step and the current step marked", () => {
    render(<IntakeStepper currentIndex={2} completed={completed} onSelect={() => {}} />);
    const nav = screen.getByRole("navigation", { name: "Intake progress" });
    const buttons = within(nav).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Step 1 of 5: Basics, completed",
      "Step 2 of 5: Audience, completed",
      "Step 3 of 5: Style, current",
      "Step 4 of 5: Research, not completed",
      "Step 5 of 5: Review, not completed",
    ]);
    expect(buttons.filter((button) => button.getAttribute("aria-current") === "step")).toHaveLength(1);
    expect(buttons[2]).toHaveAttribute("aria-current", "step");
  });

  it("never reports the current step as completed, even when its answers are valid", () => {
    render(<IntakeStepper currentIndex={0} completed={completed} onSelect={() => {}} />);
    expect(screen.getByRole("button", { name: "Step 1 of 5: Basics, current" })).toBeInTheDocument();
  });

  it("reports the selected step and can be disabled while a request is pending", () => {
    const onSelect = vi.fn();
    const { rerender } = render(<IntakeStepper currentIndex={0} completed={completed} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: /^Step 4 of 5/ }));
    expect(onSelect).toHaveBeenCalledWith(3);
    rerender(<IntakeStepper currentIndex={0} completed={completed} disabled onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: /^Step 5 of 5/ }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("keeps every target at least 44px so five fit in a 320px column", () => {
    render(<IntakeStepper currentIndex={0} completed={completed} onSelect={() => {}} />);
    for (const button of screen.getAllByRole("button")) {
      expect(button.className).toContain("min-h-11");
      expect(button.className).toContain("min-w-11");
    }
  });

  it("shows the compact step summary for narrow screens", () => {
    render(<IntakeStepper currentIndex={3} completed={completed} onSelect={() => {}} />);
    expect(screen.getByText("Step 4 of 5 · Research")).toBeInTheDocument();
  });
});

describe("IntakeStepper timeline (UX-3C.5B)", () => {
  it("restates each step's state in a short status line without changing the accessible names", () => {
    render(<IntakeStepper currentIndex={2} completed={[true, true, false, true, false]} onSelect={() => {}} />);
    const nav = screen.getByRole("navigation", { name: "Intake progress" });
    expect(within(nav).getAllByText("Complete")).toHaveLength(2);
    expect(within(nav).getByText("In progress")).toBeInTheDocument();
    expect(within(nav).getByText("Optional · reviewed")).toBeInTheDocument();
    expect(within(nav).getByText("Final check")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Step 4 of 5: Research, completed" })).toBeInTheDocument();
  });

  it("maps states to status text", () => {
    expect(stepStatusText(0, "completed")).toBe("Complete");
    expect(stepStatusText(3, "completed")).toBe("Optional · reviewed");
    expect(stepStatusText(1, "not completed")).toBe("To do");
    expect(stepStatusText(4, "not completed")).toBe("Final check");
    expect(stepStatusText(1, "current")).toBe("In progress");
  });

  it("shows a connector between steps (the horizontal variant under jsdom) that turns green only after a completed step", () => {
    const { container } = render(<IntakeStepper currentIndex={2} completed={[true, false, false, false, false]} onSelect={() => {}} />);
    const connectors = container.querySelectorAll("[data-connector]");
    expect(connectors).toHaveLength(4);
    expect(connectors[0]!.className).toContain("bg-success");
    expect(connectors[1]!.className).not.toContain("bg-success");
  });
});
