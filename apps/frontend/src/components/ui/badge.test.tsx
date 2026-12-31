import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Badge } from "./badge";

function classesOf(element: HTMLElement): string[] {
  return element.className.split(/\s+/).filter(Boolean);
}

describe("Badge existing variants (unchanged)", () => {
  it.each([
    ["default", ["bg-primary/10", "text-primary"]],
    ["muted", ["bg-muted", "text-muted-foreground"]],
    ["success", ["bg-success/10", "text-success"]],
    ["warning", ["bg-warning/10", "text-warning"]],
    ["danger", ["bg-danger/10", "text-danger"]],
  ] as const)("%s", (variant, expected) => {
    render(<Badge variant={variant}>Label</Badge>);
    expect(classesOf(screen.getByText("Label"))).toEqual(expect.arrayContaining([...expected]));
  });

  it("falls back to the default variant", () => {
    render(<Badge>Plain</Badge>);
    expect(classesOf(screen.getByText("Plain"))).toEqual(expect.arrayContaining(["bg-primary/10", "text-primary"]));
  });

  it("keeps the base pill shape and 12px type", () => {
    render(<Badge>Pill</Badge>);
    expect(classesOf(screen.getByText("Pill"))).toEqual(
      expect.arrayContaining(["inline-flex", "rounded-full", "px-2.5", "py-0.5", "text-xs", "font-medium"]),
    );
  });
});

describe("Badge additive status variants", () => {
  it.each([
    ["info", "bg-info/[0.06]", "text-info", "ring-info/30"],
    ["pending", "bg-status-pending/[0.06]", "text-status-pending", "ring-status-pending/30"],
    ["generating", "bg-status-generating/[0.06]", "text-status-generating", "ring-status-generating/30"],
    ["stale", "bg-status-stale/[0.06]", "text-status-stale", "ring-status-stale/30"],
    ["cancelled", "bg-status-cancelled/[0.06]", "text-status-cancelled", "ring-status-cancelled/30"],
    ["approved", "bg-success/[0.06]", "text-success", "ring-success/30"],
    ["needs-review", "bg-warning/[0.06]", "text-warning", "ring-warning/30"],
  ] as const)("%s uses a 6%% tint, its semantic text colour and an inset ring", (variant, bg, text, ring) => {
    render(<Badge variant={variant}>Status</Badge>);
    expect(classesOf(screen.getByText("Status"))).toEqual(
      expect.arrayContaining([bg, text, ring, "ring-1", "ring-inset"]),
    );
  });

  it("renders the ai variant as a solid fill with ink text (no tinted ai text)", () => {
    render(<Badge variant="ai">AI</Badge>);
    const classes = classesOf(screen.getByText("AI"));
    expect(classes).toEqual(expect.arrayContaining(["bg-ai", "text-ai-ink"]));
    expect(classes).not.toContain("text-ai");
  });

  it("does not use the 10% tint that fails contrast for info, generating and cancelled", () => {
    for (const variant of ["info", "generating", "cancelled"] as const) {
      const { unmount } = render(<Badge variant={variant}>{variant}</Badge>);
      expect(screen.getByText(variant).className).not.toMatch(/bg-[a-z-]+\/10\b/);
      unmount();
    }
  });
});

describe("Badge overrides and passthrough", () => {
  it("lets consumer size/layout overrides win", () => {
    render(<Badge className="w-fit text-[10px]">Small</Badge>);
    const classes = classesOf(screen.getByText("Small"));
    expect(classes).toEqual(expect.arrayContaining(["w-fit", "text-[10px]"]));
    expect(classes).not.toContain("text-xs");
  });

  it("passes native attributes through", () => {
    render(
      <Badge variant="success" data-testid="b" title="Ready">
        Ready
      </Badge>,
    );
    expect(screen.getByTestId("b")).toHaveAttribute("title", "Ready");
  });

  it("renders a span with the label text unchanged", () => {
    render(<Badge variant="needs-review">Needs review</Badge>);
    expect(screen.getByText("Needs review").tagName).toBe("SPAN");
  });
});
