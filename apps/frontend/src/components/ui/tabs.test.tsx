import { useEffect, useRef, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";

function Counter({ onMount }: { onMount: () => void }) {
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      onMount();
    }
  }, [onMount]);
  return null;
}

function Example({ onMount = () => {}, onSubmit = () => {} }: { onMount?: () => void; onSubmit?: () => void }) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <Tabs defaultValue="one">
        <TabsList aria-label="Sections">
          <TabsTrigger value="one">One</TabsTrigger>
          <TabsTrigger value="two">Two</TabsTrigger>
          <TabsTrigger value="three">Three</TabsTrigger>
        </TabsList>
        <TabsContent value="one">
          <Counter onMount={onMount} />
          <input aria-label="First field" />
        </TabsContent>
        <TabsContent value="two">
          <button type="button">Second action</button>
        </TabsContent>
        <TabsContent value="three">
          <p>Third panel text</p>
        </TabsContent>
      </Tabs>
    </form>
  );
}

const tab = (name: string) => screen.getByRole("tab", { name });

describe("Tabs semantics", () => {
  it("exposes a labelled tablist of tabs, the first selected, each controlling its own tabpanel", () => {
    render(<Example />);
    expect(screen.getByRole("tablist", { name: "Sections" })).toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(tab("One")).toHaveAttribute("aria-selected", "true");
    expect(tab("Two")).toHaveAttribute("aria-selected", "false");
    expect(tab("Three")).toHaveAttribute("aria-selected", "false");

    const panel = screen.getByRole("tabpanel", { name: "One" });
    expect(tab("One")).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("aria-labelledby", tab("One").id);
  });

  it("uses a roving tabindex: only the selected tab is in the Tab order", () => {
    render(<Example />);
    expect(tab("One")).toHaveAttribute("tabindex", "0");
    expect(tab("Two")).toHaveAttribute("tabindex", "-1");
    expect(tab("Three")).toHaveAttribute("tabindex", "-1");
  });

  it("selects a tab by click and shows only its panel", () => {
    render(<Example />);
    fireEvent.click(tab("Two"));
    expect(tab("Two")).toHaveAttribute("aria-selected", "true");
    expect(tab("One")).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("tabpanel", { name: "Two" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Second action" })).toBeVisible();
  });
});

describe("Tabs keyboard navigation", () => {
  it("moves focus and selection with ArrowRight / ArrowLeft, wrapping at both ends", () => {
    render(<Example />);
    tab("One").focus();
    fireEvent.keyDown(tab("One"), { key: "ArrowRight" });
    expect(tab("Two")).toHaveFocus();
    expect(tab("Two")).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(tab("Two"), { key: "ArrowRight" });
    fireEvent.keyDown(tab("Three"), { key: "ArrowRight" });
    expect(tab("One")).toHaveFocus();
    expect(tab("One")).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(tab("One"), { key: "ArrowLeft" });
    expect(tab("Three")).toHaveFocus();
    expect(tab("Three")).toHaveAttribute("aria-selected", "true");
  });

  it("jumps to the first / last tab with Home / End", () => {
    render(<Example />);
    tab("One").focus();
    fireEvent.keyDown(tab("One"), { key: "End" });
    expect(tab("Three")).toHaveFocus();
    expect(tab("Three")).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(tab("Three"), { key: "Home" });
    expect(tab("One")).toHaveFocus();
    expect(tab("One")).toHaveAttribute("aria-selected", "true");
  });

  it("ignores other keys", () => {
    render(<Example />);
    tab("One").focus();
    fireEvent.keyDown(tab("One"), { key: "a" });
    fireEvent.keyDown(tab("One"), { key: "Enter" });
    expect(tab("One")).toHaveFocus();
    expect(tab("One")).toHaveAttribute("aria-selected", "true");
  });
});

describe("Tabs panels", () => {
  it("keeps inactive panels mounted but hidden: nothing focusable inside them is exposed", () => {
    render(<Example />);
    expect(screen.getByRole("textbox", { name: "First field" })).toBeVisible();
    // The inactive panels' content is in the document (not unmounted) yet hidden from the accessibility tree.
    expect(screen.queryByRole("button", { name: "Second action" })).toBeNull();
    expect(screen.getByText("Third panel text")).not.toBeVisible();
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.click(tab("Two"));
    expect(screen.queryByRole("textbox", { name: "First field" })).toBeNull();
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
  });

  it("preserves a panel's local state and does not remount it when switching away and back", () => {
    const onMount = vi.fn();
    render(<Example onMount={onMount} />);
    fireEvent.change(screen.getByRole("textbox", { name: "First field" }), { target: { value: "typed text" } });
    fireEvent.click(tab("Two"));
    fireEvent.click(tab("Three"));
    fireEvent.click(tab("One"));
    expect(screen.getByRole("textbox", { name: "First field" })).toHaveValue("typed text");
    expect(onMount).toHaveBeenCalledTimes(1);
  });

  it("never submits an enclosing form when a tab is activated", () => {
    const onSubmit = vi.fn();
    render(<Example onSubmit={onSubmit} />);
    fireEvent.click(tab("Two"));
    fireEvent.keyDown(tab("Two"), { key: "ArrowRight" });
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("Tabs controlled mode", () => {
  function Controlled({ onChange }: { onChange: (value: string) => void }) {
    const [value, setValue] = useState("b");
    return (
      <Tabs
        value={value}
        onValueChange={(next) => {
          onChange(next);
          setValue(next);
        }}
      >
        <TabsList aria-label="Controlled">
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
        </TabsList>
        <TabsContent value="a">Panel A</TabsContent>
        <TabsContent value="b">Panel B</TabsContent>
      </Tabs>
    );
  }

  it("honours the controlled value and reports changes", () => {
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    expect(tab("B")).toHaveAttribute("aria-selected", "true");
    fireEvent.click(tab("A"));
    expect(onChange).toHaveBeenCalledWith("a");
    expect(tab("A")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Panel A")).toBeVisible();
  });
});
