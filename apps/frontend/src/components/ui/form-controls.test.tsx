import { createRef, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Input } from "./input";
import { Label } from "./label";
import { Select } from "./select";
import { Textarea } from "./textarea";

function classesOf(element: HTMLElement): string[] {
  return element.className.split(/\s+/).filter(Boolean);
}

const SHARED_FIELD_CLASSES = [
  "w-full",
  "rounded-md",
  "border",
  "border-border-control",
  "bg-input",
  "text-[15px]",
  "text-foreground",
  "placeholder:text-muted-foreground",
  "focus-visible:outline-none",
  "focus-visible:ring-2",
  "focus-visible:ring-ring",
  "focus-visible:ring-offset-1",
  "aria-[invalid=true]:border-danger-text",
  "disabled:cursor-not-allowed",
  "disabled:bg-muted",
  "disabled:text-muted-foreground",
];

describe("Input", () => {
  it("uses the approved input background, control border, 15px text and a 44px height", () => {
    render(<Input aria-label="Title" />);
    const classes = classesOf(screen.getByRole("textbox", { name: "Title" }));
    expect(classes).toEqual(expect.arrayContaining([...SHARED_FIELD_CLASSES, "h-11"]));
  });

  it("does not use opacity for its disabled state", () => {
    render(<Input aria-label="Title" disabled />);
    const input = screen.getByRole("textbox", { name: "Title" });
    expect(input).toBeDisabled();
    expect(input.className).not.toContain("opacity-50");
  });

  it("passes native props through (placeholder, type, name, required, maxLength)", () => {
    render(<Input aria-label="Email" type="email" name="email" placeholder="you@example.com" required maxLength={80} />);
    const input = screen.getByPlaceholderText("you@example.com");
    expect(input).toHaveAttribute("type", "email");
    expect(input).toHaveAttribute("name", "email");
    expect(input).toBeRequired();
    expect(input).toHaveAttribute("maxlength", "80");
  });

  it("stays controllable", () => {
    function Controlled() {
      const [value, setValue] = useState("a");
      return <Input aria-label="Name" value={value} onChange={(e) => setValue(e.target.value)} />;
    }
    render(<Controlled />);
    const input = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(input, { target: { value: "abc" } });
    expect(input).toHaveValue("abc");
  });

  it("supports uncontrolled defaultValue and forwards its ref", () => {
    const ref = createRef<HTMLInputElement>();
    render(<Input aria-label="Name" defaultValue="initial" ref={ref} />);
    expect(ref.current).toHaveValue("initial");
  });

  it("styles the invalid state through aria-invalid without changing validation", () => {
    render(<Input aria-label="Name" aria-invalid="true" />);
    const input = screen.getByRole("textbox", { name: "Name" });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input.className).toContain("aria-[invalid=true]:border-danger-text");
  });

  it("lets a consumer height override win", () => {
    render(<Input aria-label="Small" className="h-8" />);
    const classes = classesOf(screen.getByRole("textbox", { name: "Small" }));
    expect(classes).toContain("h-8");
    expect(classes).not.toContain("h-11");
  });
});

describe("Textarea", () => {
  it("shares the field recipe but keeps a flexible height", () => {
    render(<Textarea aria-label="Notes" />);
    const classes = classesOf(screen.getByRole("textbox", { name: "Notes" }));
    expect(classes).toEqual(expect.arrayContaining([...SHARED_FIELD_CLASSES, "min-h-24"]));
    expect(classes).not.toContain("h-11");
    expect(classes.some((c) => /^h-/.test(c))).toBe(false);
  });

  it("keeps its multiline behaviour and native props", () => {
    render(<Textarea aria-label="Notes" rows={4} defaultValue={"line 1\nline 2"} />);
    const textarea = screen.getByRole("textbox", { name: "Notes" });
    expect(textarea.tagName).toBe("TEXTAREA");
    expect(textarea).toHaveAttribute("rows", "4");
    expect(textarea).toHaveValue("line 1\nline 2");
  });

  it("is disabled without opacity and forwards its ref", () => {
    const ref = createRef<HTMLTextAreaElement>();
    render(<Textarea aria-label="Notes" disabled ref={ref} />);
    expect(ref.current).toBeDisabled();
    expect(ref.current?.className).not.toContain("opacity-50");
  });

  it("styles the invalid state", () => {
    render(<Textarea aria-label="Notes" aria-invalid="true" />);
    expect(screen.getByRole("textbox", { name: "Notes" }).className).toContain("aria-[invalid=true]:border-danger-text");
  });
});

describe("Select", () => {
  it("shares the field recipe with a 44px height", () => {
    render(
      <Select aria-label="Level">
        <option value="beginner">Beginner</option>
        <option value="expert">Expert</option>
      </Select>,
    );
    const classes = classesOf(screen.getByRole("combobox", { name: "Level" }));
    expect(classes).toEqual(expect.arrayContaining([...SHARED_FIELD_CLASSES, "h-11"]));
  });

  it("renders options, reports changes and supports defaultValue", () => {
    const onChange = vi.fn();
    render(
      <Select aria-label="Level" defaultValue="expert" onChange={onChange}>
        <option value="beginner">Beginner</option>
        <option value="expert">Expert</option>
      </Select>,
    );
    const select = screen.getByRole("combobox", { name: "Level" });
    expect(select).toHaveValue("expert");
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.change(select, { target: { value: "beginner" } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(select).toHaveValue("beginner");
  });

  it("is disabled without opacity", () => {
    render(
      <Select aria-label="Level" disabled>
        <option>One</option>
      </Select>,
    );
    const select = screen.getByRole("combobox", { name: "Level" });
    expect(select).toBeDisabled();
    expect(select.className).not.toContain("opacity-50");
  });
});

describe("Label", () => {
  it("is a 14px medium label associated with its control", () => {
    render(
      <>
        <Label htmlFor="title">Course title</Label>
        <Input id="title" />
      </>,
    );
    const label = screen.getByText("Course title");
    expect(label.tagName).toBe("LABEL");
    expect(classesOf(label)).toEqual(expect.arrayContaining(["text-sm", "font-medium"]));
    expect(screen.getByLabelText("Course title")).toBe(screen.getByRole("textbox"));
  });

  it("dims through semantic tokens next to a disabled peer, not through opacity", () => {
    render(<Label htmlFor="x">Locked</Label>);
    const classes = classesOf(screen.getByText("Locked"));
    expect(classes).toEqual(expect.arrayContaining(["peer-disabled:text-muted-foreground", "peer-disabled:cursor-not-allowed"]));
    expect(classes).not.toContain("peer-disabled:opacity-50");
  });

  it("keeps consumer className overrides", () => {
    render(<Label className="gap-1">Custom</Label>);
    expect(classesOf(screen.getByText("Custom"))).toContain("gap-1");
  });
});
