import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ListField } from "./ListField";
import { rowsFromValues } from "./intakeModel";

function Harness({ initial = ["One"] }: { initial?: string[] }) {
  const [rows, setRows] = useState(() => rowsFromValues(initial, 1));
  return <ListField id="things" label="Things" itemLabel="thing" rows={rows} onChange={setRows} minRows={1} required numbered multiline />;
}

const boxes = () => screen.getAllByRole("textbox") as HTMLTextAreaElement[];

/** UX-3C.5B: multiline entries (auto-growing text areas) keep the single-line list's names, values and keyboard behaviour. */
describe("ListField multiline", () => {
  it("renders text areas with the same accessible names and values", () => {
    render(<Harness initial={["One", "Two"]} />);
    expect(boxes().map((box) => box.tagName)).toEqual(["TEXTAREA", "TEXTAREA"]);
    expect(screen.getByRole("textbox", { name: "Thing 1" })).toHaveValue("One");
    expect(screen.getByRole("textbox", { name: "Thing 2" })).toHaveValue("Two");
    expect(screen.getByRole("button", { name: "Remove thing 2" })).toBeInTheDocument();
  });

  it("adds a row below on Enter instead of inserting a line break", () => {
    render(<Harness />);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Thing 1" }), { key: "Enter" });
    expect(boxes()).toHaveLength(2);
    expect(boxes()[0]!.value).toBe("One");
  });

  it("never stores a line break typed or pasted into one entry", () => {
    render(<Harness initial={[""]} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Thing 1" }), { target: { value: "A long\nsentence" } });
    expect(boxes()[0]!.value).toBe("A long sentence");
  });

  it("turns a multi-line paste into one row per line", () => {
    render(<Harness initial={[""]} />);
    fireEvent.paste(screen.getByRole("textbox", { name: "Thing 1" }), { clipboardData: { getData: () => "First\nSecond\nThird" } });
    expect(boxes().map((box) => box.value)).toEqual(["First", "Second", "Third"]);
  });
});
