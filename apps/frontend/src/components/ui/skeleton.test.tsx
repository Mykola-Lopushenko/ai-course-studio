import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Skeleton } from "./skeleton";

function classesOf(element: HTMLElement): string[] {
  return element.className.split(/\s+/).filter(Boolean);
}

describe("Skeleton", () => {
  it("uses the interactive surface and keeps the pulse animation and rounding", () => {
    render(<Skeleton data-testid="s" />);
    const classes = classesOf(screen.getByTestId("s"));
    expect(classes).toEqual(expect.arrayContaining(["bg-interactive", "animate-pulse", "rounded-md"]));
    expect(classes).not.toContain("bg-muted");
  });

  it("merges consumer sizing classes and passes attributes through", () => {
    render(<Skeleton data-testid="s" className="h-32 w-full" aria-hidden="true" />);
    const element = screen.getByTestId("s");
    expect(classesOf(element)).toEqual(expect.arrayContaining(["h-32", "w-full", "bg-interactive"]));
    expect(element).toHaveAttribute("aria-hidden", "true");
  });

  it("lets a consumer background override win", () => {
    render(<Skeleton data-testid="s" className="bg-surface" />);
    const classes = classesOf(screen.getByTestId("s"));
    expect(classes).toContain("bg-surface");
    expect(classes).not.toContain("bg-interactive");
  });
});
