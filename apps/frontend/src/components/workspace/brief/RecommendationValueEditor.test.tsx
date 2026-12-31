import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RecommendationValueEditor, type RecommendationValueEditorProps } from "./RecommendationValueEditor";

function setup(overrides: Partial<RecommendationValueEditorProps> = {}) {
  const props: RecommendationValueEditorProps = {
    initial: { preferredLessonMinutes: 10 },
    isSaving: false,
    blocked: false,
    error: null,
    onSave: vi.fn(),
    onCancel: vi.fn(),
    ...overrides,
  };
  render(<RecommendationValueEditor {...props} />);
  return props;
}

describe("RecommendationValueEditor", () => {
  it("shows a labelled numeric field with the suggested value and no JSON editor by default", () => {
    setup();
    expect(screen.getByLabelText("Preferred lesson minutes")).toHaveValue("10");
    expect(screen.queryByRole("button", { name: /advanced/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/json/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
  });

  it("exposes no raw JSON control or wording, even for nested, null and mixed values", () => {
    const { container } = render(
      <RecommendationValueEditor initial={{ name: "Intro", nested: { x: [1, 2] }, nothing: null, mixed: ["a", 1] }} isSaving={false} blocked={false} error={null} onSave={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(container.querySelector("textarea")).toBeNull();
    expect(screen.queryByRole("button", { name: /advanced|json/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/json/i)).not.toBeInTheDocument();
    expect(container.textContent ?? "").not.toMatch(/json/i);
    // Only the supported field is a textbox; the rest is shown read-only.
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
  });

  it("keeps Save changes disabled for an untouched value and sends nothing", () => {
    const props = setup();
    const save = screen.getByRole("button", { name: "Save changes" });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(props.onSave).not.toHaveBeenCalled();
    expect(screen.queryByText(/unsaved/i)).not.toBeInTheDocument();
  });

  it("enables Save changes for a valid change and returns to the clean state when the change is reverted", () => {
    const props = setup();
    const field = screen.getByLabelText("Preferred lesson minutes");
    const save = screen.getByRole("button", { name: "Save changes" });
    fireEvent.change(field, { target: { value: "12" } });
    expect(save).not.toBeDisabled();
    fireEvent.change(field, { target: { value: "10" } });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("saves an edited number as a number, not text", () => {
    const props = setup();
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "7.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(props.onSave).toHaveBeenCalledWith({ preferredLessonMinutes: 7.5 });
  });

  it("blocks saving and explains an invalid number next to its field", () => {
    const props = setup();
    const field = screen.getByLabelText("Preferred lesson minutes");
    fireEvent.change(field, { target: { value: "abc" } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Enter a number, for example 10 or 7.5.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(props.onSave).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "0" } });
    expect(screen.getByRole("button", { name: "Save changes" })).not.toBeDisabled();
  });

  it("edits text, booleans and lists while preserving false, zero, null, nested and unknown values", () => {
    const initial = { name: "Intro", enabled: false, count: 0, tags: ["a"], nothing: null, nested: { x: [1, 2] }, mixed: ["a", 1] };
    const props = setup({ initial });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Intro v2" } });
    fireEvent.click(screen.getByLabelText("Enabled"));
    fireEvent.change(screen.getByLabelText("Tags item 1"), { target: { value: "b" } });
    fireEvent.click(screen.getByRole("button", { name: "Add item" }));
    fireEvent.change(screen.getByLabelText("Tags item 2"), { target: { value: "c" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(props.onSave).toHaveBeenCalledWith({
      name: "Intro v2",
      enabled: true,
      count: 0,
      tags: ["b", "c"],
      nothing: null,
      nested: { x: [1, 2] },
      mixed: ["a", 1],
    });
    expect(initial).toEqual({ name: "Intro", enabled: false, count: 0, tags: ["a"], nothing: null, nested: { x: [1, 2] }, mixed: ["a", 1] });
  });

  it("removes a list item and keeps the rest", () => {
    const props = setup({ initial: { tags: ["a", "b"] } });
    fireEvent.click(screen.getByRole("button", { name: "Remove Tags item 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(props.onSave).toHaveBeenCalledWith({ tags: ["b"] });
  });

  it("shows properties it cannot edit safely as read-only and kept as they are", () => {
    setup({ initial: { name: "Intro", nested: { x: 1 }, nothing: null } });
    expect(screen.getByText("Not set")).toBeInTheDocument();
    expect(screen.getAllByText("This part can't be edited here. It is kept as it is.")).toHaveLength(2);
    expect(screen.queryByLabelText("Nested")).not.toBeInTheDocument();
  });

  it("cancels without saving", () => {
    const props = setup();
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("shows Saving…, keeps the draft and disables the controls while a save is in flight", () => {
    setup({ isSaving: true });
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByLabelText("Preferred lesson minutes")).toBeDisabled();
  });

  it("disables saving while another request is in flight, but keeps the draft editable", () => {
    setup({ blocked: true });
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "15" } });
    expect(screen.getByLabelText("Preferred lesson minutes")).toHaveValue("15");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    expect(screen.getByLabelText("Preferred lesson minutes")).not.toBeDisabled();
  });

  it("shows a failed save inline", () => {
    setup({ error: "We couldn't save this decision." });
    expect(screen.getByRole("alert")).toHaveTextContent("We couldn't save this decision.");
  });

  it("treats an unchanged copy of the saved edit as nothing to save, until it changes", () => {
    setup({ initial: { a: 1 } });
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("A"), { target: { value: "2" } });
    expect(screen.getByRole("button", { name: "Save changes" })).not.toBeDisabled();
  });

  it("keeps an invalid number entry exactly as typed, with its error and Save paused, until it is fixed", () => {
    setup();
    const field = screen.getByLabelText("Preferred lesson minutes");
    fireEvent.change(field, { target: { value: "abc" } });
    expect(field).toHaveValue("abc");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Save is paused until the problem above is fixed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.change(field, { target: { value: "20" } });
    expect(screen.queryByText("Save is paused until the problem above is fixed.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).not.toBeDisabled();
  });

  it("explains an unsafe or overflowing number typed into a number field", () => {
    setup();
    const field = screen.getByLabelText("Preferred lesson minutes");
    fireEvent.change(field, { target: { value: "9007199254740993" } });
    expect(screen.getByText(/whole numbers can't be larger/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.change(field, { target: { value: "1e999" } });
    expect(screen.getByText(/too large to store/i)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "9007199254740991" } });
    expect(screen.getByRole("button", { name: "Save changes" })).not.toBeDisabled();
  });

  it("refuses to save a stored number that cannot be sent exactly, and says which one", () => {
    const props = setup({ initial: { big: 2 ** 60 } });
    expect(screen.getByText(/value\.big is a whole number too large to save exactly/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    // Replacing it with a number that can be stored exactly is the way out.
    fireEvent.change(screen.getByLabelText("Big"), { target: { value: "5" } });
    expect(screen.queryByText(/too large to save exactly/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(props.onSave).toHaveBeenCalledWith({ big: 5 });
  });
});
