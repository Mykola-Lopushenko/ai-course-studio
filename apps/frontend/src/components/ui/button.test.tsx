import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Button, buttonVariants, hasColorOverride } from "./button";

function classesOf(element: HTMLElement): string[] {
  return element.className.split(/\s+/).filter(Boolean);
}

describe("Button variants", () => {
  it("renders the default (primary) variant with explicit semantic hover and active tokens", () => {
    render(<Button>Save</Button>);
    const classes = classesOf(screen.getByRole("button", { name: "Save" }));
    expect(classes).toEqual(
      expect.arrayContaining([
        "bg-primary",
        "text-primary-foreground",
        "hover:bg-primary-hover",
        "active:bg-primary-active",
      ]),
    );
    expect(classes).not.toContain("hover:opacity-90");
  });

  it("keeps the literal destructive classes that existing Cancel tests assert on", () => {
    render(<Button variant="destructive">Cancel</Button>);
    const button = screen.getByRole("button", { name: "Cancel" });
    expect(button.className).toContain("bg-danger");
    expect(button.className).toContain("text-danger-foreground");
    expect(button.className).not.toContain("bg-transparent");
    expect(classesOf(button)).toContain("hover:bg-danger-hover");
    expect(classesOf(button)).not.toContain("hover:opacity-90");
  });

  it("renders the additive secondary variant on the interactive surface", () => {
    render(<Button variant="secondary">More</Button>);
    expect(classesOf(screen.getByRole("button", { name: "More" }))).toEqual(
      expect.arrayContaining(["bg-interactive", "text-foreground", "hover:bg-interactive-hover", "border-border"]),
    );
  });

  it("renders outline with the control-border token and the interactive hover surface", () => {
    render(<Button variant="outline">Outline</Button>);
    const classes = classesOf(screen.getByRole("button", { name: "Outline" }));
    expect(classes).toEqual(
      expect.arrayContaining(["border", "border-border-control", "bg-transparent", "hover:bg-interactive"]),
    );
  });

  it("renders ghost with the interactive hover surface and no border", () => {
    render(<Button variant="ghost">Ghost</Button>);
    const classes = classesOf(screen.getByRole("button", { name: "Ghost" }));
    expect(classes).toContain("hover:bg-interactive");
    expect(classes).not.toContain("border");
  });
});

describe("Button sizes", () => {
  it.each([
    ["xs", ["h-8", "text-[13px]"]],
    ["sm", ["h-9", "text-sm"]],
    ["default", ["h-11", "text-sm"]],
    ["lg", ["h-12", "text-base"]],
    ["icon-xs", ["h-8", "w-8", "p-0"]],
    ["icon-sm", ["h-9", "w-9", "p-0"]],
    ["icon", ["h-11", "w-11", "p-0"]],
  ] as const)("size %s", (size, expected) => {
    render(<Button size={size}>Label</Button>);
    expect(classesOf(screen.getByRole("button"))).toEqual(expect.arrayContaining([...expected]));
  });

  it("defaults to the 44px standard height", () => {
    render(<Button>Default size</Button>);
    expect(classesOf(screen.getByRole("button"))).toContain("h-11");
  });

  it("applies the same recipe to non-button elements through buttonVariants", () => {
    const className = buttonVariants({ variant: "outline", size: "lg" });
    expect(className).toContain("border-border-control");
    expect(className).toContain("h-12");
  });
});

describe("Button focus and base styling", () => {
  it("has semantic focus-visible ring classes with the page-coloured offset", () => {
    render(<Button>Focus</Button>);
    const classes = classesOf(screen.getByRole("button"));
    expect(classes).toEqual(
      expect.arrayContaining([
        "focus-visible:outline-none",
        "focus-visible:ring-2",
        "focus-visible:ring-ring",
        "focus-visible:ring-offset-2",
      ]),
    );
  });
});

describe("Button consumer overrides (tailwind-merge)", () => {
  it("lets compact consumer height/padding/text overrides win", () => {
    render(<Button className="h-6 px-2 text-[11px]">Tiny</Button>);
    const classes = classesOf(screen.getByRole("button"));
    expect(classes).toEqual(expect.arrayContaining(["h-6", "px-2", "text-[11px]"]));
    expect(classes).not.toContain("h-11");
    expect(classes).not.toContain("px-5");
    expect(classes).not.toContain("text-sm");
  });

  it("lets h-8 w-8 p-0 icon overrides win over the default size", () => {
    render(
      <Button variant="ghost" aria-label="Bold" className="h-8 w-8 p-0">
        B
      </Button>,
    );
    const classes = classesOf(screen.getByRole("button", { name: "Bold" }));
    expect(classes).toEqual(expect.arrayContaining(["h-8", "w-8", "p-0"]));
    expect(classes).not.toContain("h-11");
    expect(classes).not.toContain("px-5");
  });

  it("lets a consumer background and text colour replace the variant colours", () => {
    render(<Button className="bg-ai text-ai-ink hover:bg-ai/90">AI</Button>);
    const classes = classesOf(screen.getByRole("button"));
    expect(classes).toEqual(expect.arrayContaining(["bg-ai", "text-ai-ink", "hover:bg-ai/90"]));
    expect(classes).not.toContain("bg-primary");
    expect(classes).not.toContain("text-primary-foreground");
    expect(classes).not.toContain("hover:bg-primary-hover");
  });

  it("forwards its ref", () => {
    const ref = createRef<HTMLButtonElement>();
    render(<Button ref={ref}>Ref</Button>);
    expect(ref.current).toBe(screen.getByRole("button", { name: "Ref" }));
  });
});

describe("Button accessible names and native behaviour", () => {
  it("uses its text content as the accessible name", () => {
    render(<Button>Approve slide plan</Button>);
    expect(screen.getByRole("button", { name: "Approve slide plan" })).toBeInTheDocument();
  });

  it("keeps an explicit aria-label for icon-only controls", () => {
    render(
      <Button size="icon" variant="ghost" aria-label="Delete lesson">
        <svg aria-hidden="true" />
      </Button>,
    );
    expect(screen.getByRole("button", { name: "Delete lesson" })).toBeInTheDocument();
  });

  it("calls onClick when enabled", () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Go</Button>);
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("Button disabled state", () => {
  it("is natively disabled and does not call onClick", () => {
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Go
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Go" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("uses explicit semantic disabled styling instead of blanket opacity", () => {
    render(<Button disabled>Go</Button>);
    const classes = classesOf(screen.getByRole("button"));
    expect(classes).toEqual(
      expect.arrayContaining(["disabled:pointer-events-none", "disabled:bg-muted", "disabled:text-muted-foreground"]),
    );
    expect(classes).not.toContain("disabled:opacity-50");
  });

  it.each([
    ["destructive", "disabled:bg-danger/60"],
    ["secondary", "disabled:bg-muted"],
    ["outline", "disabled:border-border"],
    ["ghost", "disabled:text-muted-foreground"],
  ] as const)("%s has its own semantic disabled class", (variant, expected) => {
    render(<Button variant={variant}>Go</Button>);
    const classes = classesOf(screen.getByRole("button"));
    expect(classes).toContain(expected);
    expect(classes).not.toContain("disabled:opacity-50");
  });

  it("keeps a disabled destructive button recognisably red instead of neutral grey", () => {
    render(
      <Button variant="destructive" disabled>
        Cancel
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Cancel" });
    const classes = classesOf(button);
    expect(classes).toEqual(expect.arrayContaining(["bg-danger", "disabled:bg-danger/60", "disabled:text-danger-foreground"]));
    expect(classes).not.toContain("disabled:bg-muted");
    expect(button.className).not.toContain("bg-transparent");
  });

  it("keeps the previous opacity treatment when the consumer sets its own colours", () => {
    render(
      <Button disabled className="bg-ai px-2.5 text-xs font-semibold text-ai-ink">
        Apply
      </Button>,
    );
    const classes = classesOf(screen.getByRole("button"));
    expect(classes).toContain("disabled:opacity-50");
    expect(classes).not.toContain("disabled:bg-muted");
    expect(classes).not.toContain("disabled:text-muted-foreground");
  });

  it("keeps the opacity treatment for ghost buttons with a text colour override", () => {
    render(
      <Button variant="ghost" className="text-danger hover:text-danger">
        Delete
      </Button>,
    );
    const classes = classesOf(screen.getByRole("button"));
    expect(classes).toContain("disabled:opacity-50");
    expect(classes).not.toContain("disabled:text-muted-foreground");
  });
});

describe("hasColorOverride", () => {
  it.each(["bg-ai", "text-ai-ink", "text-danger", "bg-transparent", "h-8 bg-surface px-2", "text-[#fff]"])(
    "detects a colour override in %j",
    (className) => {
      expect(hasColorOverride(className)).toBe(true);
    },
  );

  it.each([undefined, "", "h-6 px-2 text-[11px]", "w-fit", "text-xs", "text-sm font-semibold", "hover:bg-ai/90", "text-center"])(
    "ignores %j",
    (className) => {
      expect(hasColorOverride(className)).toBe(false);
    },
  );
});

describe("Button loading state", () => {
  it("sets aria-busy and aria-disabled but is not natively disabled", () => {
    render(<Button loading>Generate</Button>);
    const button = screen.getByRole("button", { name: "Generate" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
  });

  it("preserves the accessible name and hides the decorative spinner", () => {
    render(<Button loading>Generate</Button>);
    const button = screen.getByRole("button", { name: "Generate" });
    const spinner = button.querySelector("svg");
    expect(spinner).not.toBeNull();
    expect(spinner).toHaveAttribute("aria-hidden", "true");
  });

  it("ignores clicks while loading", () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Generate
      </Button>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    expect(onClick).not.toHaveBeenCalled();
  });

  it("does not submit a form while loading", () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Button type="submit" loading>
          Create
        </Button>
      </form>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("submits normally when not loading", () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Button type="submit">Create</Button>
      </form>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("still honours the existing disabled prop while loading", () => {
    render(
      <Button loading disabled>
        Generate
      </Button>,
    );
    expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled();
  });

  it("adds no busy attributes or spinner when not loading", () => {
    render(<Button>Generate</Button>);
    const button = screen.getByRole("button", { name: "Generate" });
    expect(button).not.toHaveAttribute("aria-busy");
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button.querySelector("svg")).toBeNull();
  });
});

describe("hasColorOverride edge cases (UX-1C.3)", () => {
  it.each([
    "!bg-ai",
    "!text-ai-foreground",
    "h-7 !bg-surface px-2",
    "bg-[#FF8C00]",
    "bg-ai/90",
    "text-[color:var(--x)]",
    "bg-ai text-ai-foreground",
    "bg-danger text-danger-foreground",
  ])("treats %j as a colour override (important modifier, arbitrary and AI/destructive colours)", (className) => {
    expect(hasColorOverride(className)).toBe(true);
  });

  it.each([
    "hover:bg-ai-hover",
    "active:bg-ai-active",
    "md:bg-surface",
    "focus-visible:text-ai",
    "disabled:text-muted-foreground",
    "[[data-theme=light]_&]:border-ai-ink",
    "hover:!bg-ai",
  ])("does not treat the prefixed utility %j as a resting colour override", (className) => {
    expect(hasColorOverride(className)).toBe(false);
  });

  it.each(["text-xs", "text-sm", "text-2xl", "text-[13px]", "text-[0.8rem]", "text-left", "text-center", "text-balance", "h-7 px-2.5 text-xs"])(
    "does not treat the size or alignment utility %j as a colour",
    (className) => {
      expect(hasColorOverride(className)).toBe(false);
    },
  );

  it.each(["bg-cover", "bg-gradient-to-r", "bg-no-repeat"])(
    "conservatively treats the non-colour background utility %j as an override (fails safe: opacity disabled look)",
    (className) => {
      expect(hasColorOverride(className)).toBe(true);
    },
  );

  it("keeps the legacy disabled look for a button whose important background override is disabled", () => {
    render(
      <Button disabled className="!bg-ai px-2.5">
        Apply
      </Button>,
    );
    const classes = classesOf(screen.getByRole("button", { name: "Apply" }));
    expect(classes).toContain("disabled:opacity-50");
    expect(classes).not.toContain("disabled:bg-muted");
  });

  it("keeps the semantic disabled look for a destructive button with no colour override", () => {
    render(
      <Button variant="destructive" disabled className="h-8 px-3">
        Cancel
      </Button>,
    );
    const classes = classesOf(screen.getByRole("button", { name: "Cancel" }));
    expect(classes).toEqual(expect.arrayContaining(["bg-danger", "text-danger-foreground", "disabled:bg-danger/60"]));
    expect(classes).not.toContain("disabled:opacity-50");
  });
});

describe("Button loading hardening (UX-1C.3)", () => {
  it("does not use pointer-events-none while loading, and shows the progress cursor", () => {
    render(<Button loading>Generate</Button>);
    const classes = classesOf(screen.getByRole("button", { name: "Generate" }));
    expect(classes).toContain("cursor-progress");
    expect(classes).not.toContain("pointer-events-none");
    // The native disabled state is unchanged: only `disabled:` variants set pointer-events-none.
    expect(classes).toContain("disabled:pointer-events-none");
  });

  it("does not add cursor-progress when not loading", () => {
    render(<Button>Generate</Button>);
    expect(classesOf(screen.getByRole("button", { name: "Generate" }))).not.toContain("cursor-progress");
  });

  it("stops a loading click from reaching an ancestor handler and from calling its own", () => {
    const onClick = vi.fn();
    const onAncestorClick = vi.fn();
    render(
      <div onClick={onAncestorClick}>
        <Button loading onClick={onClick}>
          Generate
        </Button>
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    expect(onClick).not.toHaveBeenCalled();
    expect(onAncestorClick).not.toHaveBeenCalled();
  });

  it("still lets a normal click bubble to ancestors and call its handler", () => {
    const onClick = vi.fn();
    const onAncestorClick = vi.fn();
    render(
      <div onClick={onAncestorClick}>
        <Button onClick={onClick}>Generate</Button>
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onAncestorClick).toHaveBeenCalledTimes(1);
  });

  it("suppresses repeated loading clicks and reports each click as default-prevented", () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Generate
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Generate" });
    for (let i = 0; i < 3; i += 1) {
      // fireEvent returns false when the event was default-prevented.
      expect(fireEvent.click(button)).toBe(false);
    }
    expect(onClick).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus on the button when it enters the loading state", () => {
    const { rerender } = render(<Button>Generate</Button>);
    const button = screen.getByRole("button", { name: "Generate" });
    button.focus();
    expect(button).toHaveFocus();
    rerender(<Button loading>Generate</Button>);
    expect(screen.getByRole("button", { name: "Generate" })).toHaveFocus();
  });

  it("does not intercept keyboard keys itself (activation reaches the suppressed click)", () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Generate
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Generate" });
    // Enter / Space keydown is not default-prevented by the button; the browser then
    // synthesises a click, which is the guarded path (simulated here by fireEvent.click).
    expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(button, { key: " " })).toBe(true);
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("keeps the label and spinner while loading and removes the loading attributes afterwards", () => {
    const { rerender } = render(<Button loading>Generate</Button>);
    let button = screen.getByRole("button", { name: "Generate" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    rerender(<Button>Generate</Button>);
    button = screen.getByRole("button", { name: "Generate" });
    expect(button).not.toHaveAttribute("aria-busy");
    expect(button).not.toHaveAttribute("aria-disabled");
  });

  it("does NOT claim to block every submission path: requestSubmit() still submits (documented limitation)", () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit} data-testid="form">
        <Button type="submit" loading>
          Create
        </Button>
      </form>,
    );
    (screen.getByTestId("form") as HTMLFormElement).requestSubmit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("keeps the destructive Cancel styling untouched by the loading hardening", () => {
    render(<Button variant="destructive">Cancel</Button>);
    expect(classesOf(screen.getByRole("button", { name: "Cancel" }))).toEqual(
      expect.arrayContaining(["bg-danger", "text-danger-foreground", "hover:bg-danger-hover"]),
    );
  });
});
