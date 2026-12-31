import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ListField } from "./ListField";
import { rowsFromValues, type ListRow } from "./intakeModel";

function Harness({ initial = ["One"], minRows = 0, error, rowErrors }: { initial?: string[]; minRows?: number; error?: string; rowErrors?: (rows: ListRow[]) => Record<string, string> }) {
  const [rows, setRows] = useState(() => rowsFromValues(initial, minRows));
  return (
    <ListField
      id="things"
      label="Things"
      itemLabel="thing"
      rows={rows}
      onChange={setRows}
      minRows={minRows}
      required={minRows > 0}
      error={error}
      rowErrors={rowErrors?.(rows)}
      helper="Helpful hint"
    />
  );
}

const values = () => screen.queryAllByRole("textbox").map((input) => (input as HTMLInputElement).value);

describe("ListField", () => {
  it("is a labelled group whose rows have numbered, accessible names", () => {
    render(<Harness initial={["One", "Two"]} />);
    expect(screen.getByRole("group", { name: "Things" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Thing 1" })).toHaveValue("One");
    expect(screen.getByRole("textbox", { name: "Thing 2" })).toHaveValue("Two");
    expect(screen.getByRole("button", { name: "Remove thing 2" })).toBeInTheDocument();
    expect(screen.getByText("Helpful hint")).toBeInTheDocument();
  });

  it("shows only the Add button for an empty optional list", () => {
    render(<Harness initial={[]} />);
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Add thing" }));
    expect(values()).toEqual([""]);
    expect(screen.getByRole("textbox", { name: "Thing 1" })).toHaveFocus();
  });

  it("keeps each input's text while rows are added and removed around it", () => {
    render(<Harness initial={["A", "B", "C"]} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Thing 2" }), { target: { value: "B edited" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove thing 1" }));
    expect(values()).toEqual(["B edited", "C"]);
    fireEvent.click(screen.getByRole("button", { name: "Add thing" }));
    expect(values()).toEqual(["B edited", "C", ""]);
  });

  it("moves focus to the neighbouring row after a removal", () => {
    render(<Harness initial={["A", "B", "C"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove thing 2" }));
    expect(screen.getByRole("textbox", { name: "Thing 2" })).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Thing 2" })).toHaveValue("C");
  });

  it("returns focus to Add when the last row of an optional list is removed", () => {
    render(<Harness initial={["A"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove thing 1" }));
    expect(screen.getByRole("button", { name: "Add thing" })).toHaveFocus();
  });

  it("keeps one empty input for a required list and offers no Remove for it", () => {
    render(<Harness initial={[]} minRows={1} />);
    expect(values()).toEqual([""]);
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Thing 1" })).toHaveAttribute("aria-required", "true");
  });

  it("Enter in a filled row inserts a row below and does not submit; in an empty row it does nothing", () => {
    render(<Harness initial={["A", "C"]} />);
    const first = screen.getByRole("textbox", { name: "Thing 1" });
    const notPrevented = fireEvent.keyDown(first, { key: "Enter" });
    expect(notPrevented).toBe(false);
    expect(values()).toEqual(["A", "", "C"]);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Thing 2" }), { key: "Enter" });
    expect(values()).toEqual(["A", "", "C"]);
  });

  it("ties a list-level error and a row error to their inputs", () => {
    render(<Harness initial={["A", "B"]} error="Fix the list" rowErrors={(rows) => ({ [rows[1]!.id]: "Row two is wrong" })} />);
    expect(screen.getByText("Fix the list")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Thing 1" })).toHaveAttribute("aria-invalid", "true");
    const second = screen.getByRole("textbox", { name: "Thing 2" });
    expect(second).toHaveAttribute("aria-invalid", "true");
    expect(second.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(second.getAttribute("aria-describedby")!)).toHaveTextContent("Row two is wrong");
  });
  describe("pasting several lines", () => {
    const paste = (name: string, text: string) => fireEvent.paste(screen.getByRole("textbox", { name }), { clipboardData: { getData: () => text } });

    it("fills an empty row and adds one row per further line, trimmed and without blank lines", () => {
      render(<Harness initial={[]} minRows={1} />);
      paste("Thing 1", "One\r\n  Two  \n\nThree\n");
      expect(values()).toEqual(["One", "Two", "Three"]);
      expect(screen.getByRole("textbox", { name: "Thing 3" })).toHaveFocus();
    });

    it("keeps a row that already has text and inserts the lines after it", () => {
      render(<Harness initial={["Keep", "End"]} />);
      paste("Thing 1", "A\nB");
      expect(values()).toEqual(["Keep", "A", "B", "End"]);
    });

    it("leaves a single-line paste to the browser", () => {
      render(<Harness initial={["x"]} />);
      expect(paste("Thing 1", "just one line")).toBe(true);
      expect(paste("Thing 1", "one line and a trailing break\n")).toBe(true);
      expect(values()).toEqual(["x"]);
    });
  });
});
