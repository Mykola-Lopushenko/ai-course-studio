import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./card";

function classesOf(element: HTMLElement): string[] {
  return element.className.split(/\s+/).filter(Boolean);
}

describe("Card surfaces", () => {
  it("defaults to a visible surface (not the page background) with a border and standard shadow", () => {
    render(<Card data-testid="card">Body</Card>);
    const classes = classesOf(screen.getByTestId("card"));
    expect(classes).toEqual(expect.arrayContaining(["rounded-lg", "border", "border-border", "bg-surface", "shadow-sm"]));
    expect(classes).not.toContain("bg-background");
  });

  it.each([
    ["raised", ["bg-surface-raised", "border-border-strong", "shadow-md"]],
    ["interactive", ["bg-surface", "hover:bg-interactive", "hover:border-border-strong"]],
    ["selected", ["bg-selected", "text-selected-foreground", "border-border-strong"]],
  ] as const)("%s surface", (surface, expected) => {
    render(
      <Card surface={surface} data-testid="card">
        Body
      </Card>,
    );
    expect(classesOf(screen.getByTestId("card"))).toEqual(expect.arrayContaining([...expected]));
  });

  it("uses no gradients or glows", () => {
    render(<Card data-testid="card">Body</Card>);
    expect(screen.getByTestId("card").className).not.toMatch(/gradient|glow|shadow-(lg|xl|2xl)/);
  });

  it("forwards its ref", () => {
    const ref = createRef<HTMLDivElement>();
    render(<Card ref={ref}>Body</Card>);
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
  });
});

describe("Card sections", () => {
  it("renders header, title, description, content and footer", () => {
    render(
      <Card>
        <CardHeader data-testid="header">
          <CardTitle>Course title</CardTitle>
          <CardDescription>Short description</CardDescription>
        </CardHeader>
        <CardContent data-testid="content">Content</CardContent>
        <CardFooter data-testid="footer">Footer</CardFooter>
      </Card>,
    );
    expect(screen.getByRole("heading", { level: 3, name: "Course title" })).toBeInTheDocument();
    expect(screen.getByText("Short description").tagName).toBe("P");
    expect(classesOf(screen.getByTestId("header"))).toEqual(expect.arrayContaining(["flex", "flex-col", "p-6"]));
    expect(classesOf(screen.getByTestId("content"))).toEqual(expect.arrayContaining(["p-6", "pt-0"]));
    expect(classesOf(screen.getByTestId("footer"))).toEqual(
      expect.arrayContaining(["border-t", "border-border-subtle", "px-6", "py-4"]),
    );
  });

  it("sets an 18px title and a 14px muted description", () => {
    render(
      <>
        <CardTitle>Title</CardTitle>
        <CardDescription>Description</CardDescription>
      </>,
    );
    expect(classesOf(screen.getByText("Title"))).toEqual(expect.arrayContaining(["text-lg", "font-semibold"]));
    expect(classesOf(screen.getByText("Description"))).toEqual(
      expect.arrayContaining(["text-sm", "text-muted-foreground"]),
    );
  });
});

describe("Card className merging (consumer overrides preserved)", () => {
  it("lets Card width/height utilities through", () => {
    render(
      <Card className="h-full w-full max-w-2xl" data-testid="card">
        Body
      </Card>,
    );
    expect(classesOf(screen.getByTestId("card"))).toEqual(
      expect.arrayContaining(["h-full", "w-full", "max-w-2xl", "bg-surface"]),
    );
  });

  it("lets CardContent padding overrides win", () => {
    render(
      <>
        <CardContent className="p-4" data-testid="a">
          A
        </CardContent>
        <CardContent className="pt-3" data-testid="b">
          B
        </CardContent>
        <CardContent className="gap-4" data-testid="c">
          C
        </CardContent>
      </>,
    );
    expect(classesOf(screen.getByTestId("a"))).toContain("p-4");
    expect(classesOf(screen.getByTestId("a"))).not.toContain("p-6");
    expect(classesOf(screen.getByTestId("b"))).toContain("pt-3");
    expect(classesOf(screen.getByTestId("b"))).not.toContain("pt-0");
    expect(classesOf(screen.getByTestId("c"))).toEqual(expect.arrayContaining(["gap-4", "p-6", "pt-0"]));
  });

  it("lets CardTitle and CardHeader overrides win", () => {
    render(
      <>
        <CardTitle className="text-base">Small</CardTitle>
        <CardTitle className="text-[11px]">Tiny</CardTitle>
        <CardHeader className="text-center" data-testid="header" />
      </>,
    );
    expect(classesOf(screen.getByText("Small"))).toContain("text-base");
    expect(classesOf(screen.getByText("Small"))).not.toContain("text-lg");
    expect(classesOf(screen.getByText("Tiny"))).toContain("text-[11px]");
    expect(classesOf(screen.getByTestId("header"))).toContain("text-center");
  });
});
