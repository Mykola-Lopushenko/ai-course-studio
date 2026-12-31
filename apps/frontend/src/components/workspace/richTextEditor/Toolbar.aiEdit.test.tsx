import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { $getRoot, $isElementNode, $isTextNode, type LexicalEditor } from "lexical";
import type { RichTextDoc } from "@ai-course-builder/shared";
import { IconHornet } from "@/components/icons";
import { Dialog, DialogTitle } from "@/components/ui/dialog";
import { LexicalScriptEditor } from "./LexicalScriptEditor";
import type { AiEditRequestPayload } from "./Toolbar";

/**
 * UX-1C.3: the AI Edit control - Tangerine styling, the semantic popup and its
 * keyboard / focus model, and selection preservation.
 *
 * jsdom limits: there is no layout or real hit-testing, `focusout`/Tab order
 * are simulated, and Lexical derives its selection from a DOM selection that a
 * real browser changes when focus moves into the popup's text input. That last
 * interaction (and the glow, colours and real Tab order) is a manual browser
 * validation item; here the stored/frozen selection is exercised through
 * Lexical's own `TextNode.select()` API, as the other editor tests do.
 */

const DOC: RichTextDoc = {
  blocks: [
    { type: "heading", runs: [{ text: "Introduction" }] },
    { type: "paragraph", runs: [{ text: "Welcome to the lesson." }] },
  ],
};

function selectSubstring(editor: LexicalEditor, blockText: string, substring: string): void {
  const start = blockText.indexOf(substring);
  if (start === -1) throw new Error(`"${substring}" not found in "${blockText}"`);
  editor.update(
    () => {
      for (const block of $getRoot().getChildren()) {
        if (!$isElementNode(block)) continue;
        for (const child of block.getChildren()) {
          if ($isTextNode(child) && child.getTextContent() === blockText) {
            child.select(start, start + substring.length);
            return;
          }
        }
      }
      throw new Error(`no text node with content "${blockText}" found`);
    },
    { discrete: true },
  );
}

const selectLesson = (editor: LexicalEditor) => selectSubstring(editor, "Welcome to the lesson.", "lesson");
const selectIntro = (editor: LexicalEditor) => selectSubstring(editor, "Introduction", "Intro");

function mount(options: { aiEditEnabled?: boolean } = {}) {
  const onAiEditRequested = vi.fn<(payload: AiEditRequestPayload) => void>();
  const box: { editor: LexicalEditor | null } = { editor: null };
  render(
    <>
      <button type="button">Elsewhere</button>
      <LexicalScriptEditor
        initialDoc={DOC}
        onChange={vi.fn()}
        aiEditEnabled={options.aiEditEnabled ?? true}
        onAiEditRequested={onAiEditRequested}
        editorRef={(instance) => {
          box.editor = instance;
        }}
      />
    </>,
  );
  if (!box.editor) throw new Error("editorRef callback never fired");
  return { editor: box.editor, onAiEditRequested, elsewhere: screen.getByRole("button", { name: "Elsewhere" }) };
}

const trigger = () => screen.getByRole("button", { name: /^ai edit$/i });
const classesOf = (element: Element) => element.className.toString().split(/\s+/).filter(Boolean);

async function mountWithSelection() {
  const view = mount();
  act(() => selectLesson(view.editor));
  await waitFor(() => expect(trigger()).not.toBeDisabled());
  return view;
}

/** Keyboard opening: focus moves onto the first action. */
function openWithKeyboard(): HTMLElement[] {
  fireEvent.keyDown(trigger(), { key: "ArrowDown" });
  return screen.getAllByRole("menuitem");
}

/** Mouse opening (detail >= 1): focus stays where it was. */
function openWithMouse(): void {
  fireEvent.click(trigger(), { detail: 1 });
}

describe("AI Edit availability", () => {
  it("is not rendered at all unless AI editing is enabled", () => {
    mount({ aiEditEnabled: false });
    expect(screen.queryByRole("button", { name: /^ai edit$/i })).not.toBeInTheDocument();
  });

  it("is disabled without a usable selection and cannot be opened", () => {
    mount();
    expect(trigger()).toBeDisabled();
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger());
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("becomes enabled once text is selected", async () => {
    await mountWithSelection();
    expect(trigger()).not.toBeDisabled();
  });
});

describe("AI Edit trigger and popup semantics", () => {
  it("exposes an accurate name, haspopup, expanded state and a controls reference to an existing menu", async () => {
    await mountWithSelection();
    expect(trigger()).toHaveAccessibleName("AI Edit");
    expect(trigger()).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).not.toHaveAttribute("aria-controls");

    openWithMouse();
    const menu = screen.getByRole("menu", { name: "AI Edit actions" });
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(menu.id).not.toBe("");
    expect(trigger()).toHaveAttribute("aria-controls", menu.id);
    expect(document.getElementById(menu.id)).toBe(menu);
  });

  it("keeps only the four predefined actions inside the menu and the custom instruction beside it", async () => {
    await mountWithSelection();
    openWithMouse();
    const menu = screen.getByRole("menu", { name: "AI Edit actions" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.getAttribute("aria-label"))).toEqual([
      "Make simpler",
      "Make more detailed",
      "Add example",
      "Shorten",
    ]);
    expect(within(menu).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(menu).queryByRole("button", { name: /^go$/i })).not.toBeInTheDocument();

    const input = screen.getByLabelText(/custom instruction/i);
    expect(menu.contains(input)).toBe(false);
    // ...but it is inside the same visual popup.
    const popup = menu.parentElement!;
    expect(popup.contains(input)).toBe(true);
    expect(popup.contains(screen.getByRole("button", { name: /^go$/i }))).toBe(true);
  });

  it("closes the popup and clears the controls reference when toggled shut", async () => {
    await mountWithSelection();
    openWithMouse();
    fireEvent.click(trigger(), { detail: 1 });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).not.toHaveAttribute("aria-controls");
  });
});

describe("AI Edit keyboard opening", () => {
  it("ArrowDown on the trigger opens the menu and focuses the first action", async () => {
    await mountWithSelection();
    expect(fireEvent.keyDown(trigger(), { key: "ArrowDown" })).toBe(false); // default prevented
    expect(screen.getAllByRole("menuitem")[0]).toHaveFocus();
  });

  it("ArrowUp on the trigger opens the menu and focuses the last action", async () => {
    await mountWithSelection();
    fireEvent.keyDown(trigger(), { key: "ArrowUp" });
    const items = screen.getAllByRole("menuitem");
    expect(items[items.length - 1]).toHaveFocus();
  });

  it("a click without a pointer (detail 0, as Enter or Space produce) focuses the first action", async () => {
    await mountWithSelection();
    fireEvent.click(trigger());
    expect(screen.getAllByRole("menuitem")[0]).toHaveFocus();
  });

  it("a real mouse click opens the menu but leaves focus where it was", async () => {
    const { elsewhere } = await mountWithSelection();
    elsewhere.focus();
    openWithMouse();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(elsewhere).toHaveFocus();
  });

  it("ArrowDown while already open moves focus to the first action", async () => {
    const { elsewhere } = await mountWithSelection();
    elsewhere.focus();
    openWithMouse();
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    expect(screen.getAllByRole("menuitem")[0]).toHaveFocus();
  });
});

describe("AI Edit menu keyboard navigation", () => {
  it("moves with ArrowDown / ArrowUp and wraps at both ends", async () => {
    await mountWithSelection();
    const items = openWithKeyboard();
    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1]!, { key: "ArrowDown" });
    fireEvent.keyDown(items[2]!, { key: "ArrowDown" });
    expect(items[3]).toHaveFocus();
    fireEvent.keyDown(items[3]!, { key: "ArrowDown" });
    expect(items[0]).toHaveFocus(); // wraps forward
    fireEvent.keyDown(items[0]!, { key: "ArrowUp" });
    expect(items[3]).toHaveFocus(); // wraps backward
    fireEvent.keyDown(items[3]!, { key: "ArrowUp" });
    expect(items[2]).toHaveFocus();
  });

  it("jumps with Home and End", async () => {
    await mountWithSelection();
    const items = openWithKeyboard();
    expect(fireEvent.keyDown(items[0]!, { key: "End" })).toBe(false);
    expect(items[3]).toHaveFocus();
    fireEvent.keyDown(items[3]!, { key: "Home" });
    expect(items[0]).toHaveFocus();
  });

  it("uses a roving tabindex: exactly the focused action is in the Tab order", async () => {
    await mountWithSelection();
    const items = openWithKeyboard();
    const tabbable = () => items.filter((item) => item.getAttribute("tabindex") === "0");
    expect(tabbable()).toEqual([items[0]]);
    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(tabbable()).toEqual([items[1]]);
    expect(items.filter((item) => item.getAttribute("tabindex") === "-1")).toHaveLength(3);
  });

  it("leaves Enter and Space to the native button, which then activates the action", async () => {
    const { onAiEditRequested } = await mountWithSelection();
    const items = openWithKeyboard();
    // Not default-prevented: the browser turns Enter / Space into a click on the focused button.
    expect(fireEvent.keyDown(items[0]!, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(items[0]!, { key: " " })).toBe(true);
    fireEvent.click(items[0]!);
    expect(onAiEditRequested).toHaveBeenCalledTimes(1);
    expect(onAiEditRequested.mock.calls[0]![0]).toMatchObject({ command: "make_simpler" });
  });

  it("ignores modified arrow keys so browser and assistive shortcuts keep working", async () => {
    await mountWithSelection();
    const items = openWithKeyboard();
    expect(fireEvent.keyDown(items[0]!, { key: "ArrowDown", altKey: true })).toBe(true);
    expect(items[0]).toHaveFocus();
  });
});

describe("AI Edit dismissal and focus restoration", () => {
  it("Escape from a menu action closes the menu, restores focus to the trigger and is consumed", async () => {
    await mountWithSelection();
    openWithKeyboard();
    expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();
  });

  it("Escape from the custom instruction field also restores focus to the trigger", async () => {
    await mountWithSelection();
    openWithKeyboard();
    const input = screen.getByLabelText(/custom instruction/i);
    input.focus();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();
  });

  it("Escape after a mouse opening closes the menu without stealing focus from where it was", async () => {
    const { elsewhere } = await mountWithSelection();
    elsewhere.focus();
    openWithMouse();
    fireEvent.keyDown(elsewhere, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(elsewhere).toHaveFocus();
  });

  it("does not let a handled Escape reach another Escape handler (e.g. a dialog)", async () => {
    await mountWithSelection();
    openWithKeyboard();
    const seen: boolean[] = [];
    const onWindowKeyDown = (event: KeyboardEvent) => seen.push(event.defaultPrevented);
    window.addEventListener("keydown", onWindowKeyDown);
    try {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
    }
    // By the time a window-level listener (the Dialog's) runs, the event is already marked handled.
    expect(seen).toEqual([true]);
  });

  it("does not intercept Tab or Shift+Tab, and does not trap focus in the popup", async () => {
    await mountWithSelection();
    const items = openWithKeyboard();
    expect(fireEvent.keyDown(items[0]!, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(items[0]!, { key: "Tab", shiftKey: true })).toBe(true);
    const input = screen.getByLabelText(/custom instruction/i);
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // The custom field and Go stay in the natural Tab order after the active action.
    expect(input).not.toHaveAttribute("tabindex", "-1");
    fireEvent.change(input, { target: { value: "Make it formal" } });
    expect(screen.getByRole("button", { name: /^go$/i })).not.toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("button", { name: /^go$/i })).not.toBeDisabled();
  });

  it("closes when focus leaves the whole control, but not when it moves within it", async () => {
    const { elsewhere } = await mountWithSelection();
    const items = openWithKeyboard();
    const input = screen.getByLabelText(/custom instruction/i);

    fireEvent.focusOut(items[0]!, { relatedTarget: input });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.focusOut(input, { relatedTarget: trigger() });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // A null relatedTarget (window blur, click on a non-focusable part) is ignored.
    fireEvent.focusOut(input, { relatedTarget: null });
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.focusOut(input, { relatedTarget: elsewhere });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("still closes on an outside mouse down but not on a mouse down inside the popup", async () => {
    await mountWithSelection();
    openWithMouse();
    fireEvent.mouseDown(screen.getByRole("menu"));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("AI Edit custom instruction", () => {
  it("does not treat arrow, Home or End keys in the text field as menu navigation", async () => {
    await mountWithSelection();
    openWithKeyboard();
    const input = screen.getByLabelText(/custom instruction/i);
    input.focus();
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "ArrowLeft"]) {
      expect(fireEvent.keyDown(input, { key }), key).toBe(true);
      expect(input).toHaveFocus();
    }
  });

  it("submits the trimmed instruction with Enter and with Go, using the same selection", async () => {
    const { onAiEditRequested } = await mountWithSelection();
    openWithKeyboard();
    const input = screen.getByLabelText(/custom instruction/i);
    expect(screen.getByRole("button", { name: /^go$/i })).toBeDisabled();
    fireEvent.change(input, { target: { value: "  Make this more formal  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onAiEditRequested).toHaveBeenCalledTimes(1);
    expect(onAiEditRequested.mock.calls[0]![0]).toMatchObject({ command: "custom", instructions: "Make this more formal" });

    openWithKeyboard();
    fireEvent.change(screen.getByLabelText(/custom instruction/i), { target: { value: "Explain more" } });
    fireEvent.click(screen.getByRole("button", { name: /^go$/i }));
    expect(onAiEditRequested).toHaveBeenCalledTimes(2);
    expect(onAiEditRequested.mock.calls[1]![0]).toMatchObject({ command: "custom", instructions: "Explain more" });
    expect(onAiEditRequested.mock.calls[1]![0].selection).toEqual(onAiEditRequested.mock.calls[0]![0].selection);
  });

  it("does not submit an empty or whitespace-only instruction", async () => {
    const { onAiEditRequested } = await mountWithSelection();
    openWithKeyboard();
    const input = screen.getByLabelText(/custom instruction/i);
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onAiEditRequested).not.toHaveBeenCalled();
  });

  it("clears the draft when the menu closes", async () => {
    await mountWithSelection();
    openWithKeyboard();
    fireEvent.change(screen.getByLabelText(/custom instruction/i), { target: { value: "draft" } });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    openWithKeyboard();
    expect(screen.getByLabelText(/custom instruction/i)).toHaveValue("");
  });
});

describe("AI Edit actions and selection preservation", () => {
  it.each([
    ["Make simpler", "make_simpler"],
    ["Make more detailed", "make_more_detailed"],
    ["Add example", "add_example"],
    ["Shorten", "shorten"],
  ])("dispatches %s as %s with the working document and the opened selection", async (label, command) => {
    const { onAiEditRequested } = await mountWithSelection();
    openWithMouse();
    fireEvent.click(screen.getByRole("menuitem", { name: label }));
    expect(onAiEditRequested).toHaveBeenCalledTimes(1);
    const payload = onAiEditRequested.mock.calls[0]![0];
    expect(payload.command).toBe(command);
    expect(payload.instructions).toBeUndefined();
    expect(payload.selection).toBeTruthy();
    expect(payload.workingDoc.blocks).toHaveLength(2);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("applies to the selection the menu was opened with, even if the editor selection changes meanwhile", async () => {
    const { editor, onAiEditRequested } = mount();

    // Baselines for two different selections.
    act(() => selectIntro(editor));
    await waitFor(() => expect(trigger()).not.toBeDisabled());
    openWithMouse();
    fireEvent.click(screen.getByRole("menuitem", { name: "Shorten" }));
    const introSelection = onAiEditRequested.mock.calls[0]![0].selection;

    act(() => selectLesson(editor));
    await waitFor(() => expect(trigger()).not.toBeDisabled());
    openWithMouse();
    fireEvent.click(screen.getByRole("menuitem", { name: "Shorten" }));
    const lessonSelection = onAiEditRequested.mock.calls[1]![0].selection;
    expect(lessonSelection).not.toEqual(introSelection);

    // Open with the lesson selection and focus inside the popup, then move the editor selection.
    act(() => selectLesson(editor));
    await waitFor(() => expect(trigger()).not.toBeDisabled());
    const items = openWithKeyboard();
    act(() => selectIntro(editor));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(items[0]!);
    expect(onAiEditRequested.mock.calls[2]![0].selection).toEqual(lessonSelection);
    expect(onAiEditRequested.mock.calls[2]![0].selection).not.toEqual(introSelection);
  });

  it("closes instead of acting on a stale range when the selection changes while focus is outside the control", async () => {
    const { editor, elsewhere } = await mountWithSelection();
    elsewhere.focus();
    openWithMouse();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    act(() => selectIntro(editor));
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
  });

  it("returns focus to the trigger after a keyboard action when the caller did not move focus", async () => {
    await mountWithSelection();
    const items = openWithKeyboard();
    fireEvent.click(items[0]!);
    expect(trigger()).toHaveFocus();
  });

  it("does not steal focus back when the caller moved it (existing editor focus restoration)", async () => {
    const view = await mountWithSelection();
    view.onAiEditRequested.mockImplementation(() => view.elsewhere.focus());
    const items = openWithKeyboard();
    fireEvent.click(items[0]!);
    expect(view.elsewhere).toHaveFocus();
  });
});

describe("AI Edit Tangerine styling (class contract)", () => {
  it("renders the closed trigger as a dark ink pill with Tangerine text and outline - not an orange fill", async () => {
    await mountWithSelection();
    const classes = classesOf(trigger());
    expect(classes).toEqual(
      expect.arrayContaining([
        "border-ai",
        "bg-ai-ink",
        "text-ai",
        "hover:bg-ai-ink",
        "hover:border-ai-hover",
        "hover:text-ai-hover",
        "active:bg-ai-ink",
        "active:border-ai-active",
        "active:text-ai-active",
      ]),
    );
    expect(classes).not.toContain("bg-ai");
    expect(classes).not.toContain("text-ai-foreground");
  });

  it("adds a restrained, hover-only, static glow on the closed trigger, with no continuous animation", async () => {
    await mountWithSelection();
    const classes = classesOf(trigger());
    expect(classes).toContain("hover:shadow-[0_0_12px_hsl(var(--ai)/0.35)]");
    expect(classes).toContain("active:shadow-none");
    expect(classes).not.toContain("shadow-[0_0_12px_hsl(var(--ai)/0.35)]"); // never at rest
    expect(classes.some((c) => /(^|:)animate-|pulse|ping|bounce/.test(c))).toBe(false);
    expect(classes).toEqual(expect.arrayContaining(["duration-fast", "ease-standard"]));
  });

  it("fills the open trigger with Tangerine and ink, with hover and active tokens and an ink border in Light", async () => {
    await mountWithSelection();
    openWithMouse();
    const classes = classesOf(trigger());
    expect(classes).toEqual(
      expect.arrayContaining([
        "bg-ai",
        "border-ai",
        "text-ai-foreground",
        "hover:bg-ai-hover",
        "active:bg-ai-active",
        "[[data-theme=light]_&]:border-ai-ink",
      ]),
    );
    expect(classes).not.toContain("bg-ai-ink");
    expect(classes).not.toContain("hover:shadow-[0_0_12px_hsl(var(--ai)/0.35)]");
  });

  it("renders the disabled trigger flat: no accent, no hover glow", () => {
    mount();
    const classes = classesOf(trigger());
    expect(classes).toEqual(expect.arrayContaining(["border-border", "bg-transparent", "text-muted-foreground"]));
    // `opacity-60` and `cursor-not-allowed` were removed: Button's `disabled:opacity-50` (selected because the
    // trigger sets its own colours) and `disabled:pointer-events-none` always overrode them. The effective look stays.
    expect(classes).toContain("disabled:opacity-50");
    expect(classes).toContain("disabled:pointer-events-none");
    expect(classes).not.toContain("opacity-60");
    expect(classes).not.toContain("cursor-not-allowed");
    expect(classes.join(" ")).not.toContain("shadow-[");
    expect(classes).not.toContain("bg-ai");
    expect(classes).not.toContain("text-ai");
  });

  it("keeps the global focus ring on the trigger (not replaced by hover-only feedback)", async () => {
    await mountWithSelection();
    expect(classesOf(trigger())).toEqual(
      expect.arrayContaining(["focus-visible:ring-2", "focus-visible:ring-ring", "focus-visible:ring-offset-2"]),
    );
  });

  it("styles the popup, items, custom field and Go action with the Tangerine tokens", async () => {
    await mountWithSelection();
    openWithMouse();
    const popup = screen.getByRole("menu").parentElement!;
    expect(classesOf(popup)).toEqual(expect.arrayContaining(["border-ai/70", "bg-ai-ink", "shadow-xl"]));

    const item = screen.getAllByRole("menuitem")[0]!;
    expect(classesOf(item)).toEqual(
      expect.arrayContaining(["hover:bg-white/5", "focus-visible:bg-white/10", "focus-visible:ring-2", "focus-visible:ring-ai"]),
    );
    expect(item.querySelector(".bg-ai\\/15")).not.toBeNull();

    const input = screen.getByLabelText(/custom instruction/i);
    expect(classesOf(input)).toEqual(
      expect.arrayContaining(["border-ai/60", "placeholder:text-ai-ink-foreground/55", "focus-visible:ring-ai"]),
    );

    fireEvent.change(input, { target: { value: "x" } });
    const go = screen.getByRole("button", { name: /^go$/i });
    expect(classesOf(go)).toEqual(
      expect.arrayContaining(["bg-ai", "text-ai-foreground", "hover:bg-ai-hover", "active:bg-ai-active"]),
    );
    expect(classesOf(go)).not.toContain("text-white");
  });

  it("adds no continuous animation anywhere in the popup", async () => {
    await mountWithSelection();
    openWithMouse();
    const everything = [trigger(), ...Array.from(screen.getByRole("menu").parentElement!.querySelectorAll("*"))];
    for (const element of everything) {
      expect(classesOf(element).some((c) => /(^|:)animate-/.test(c)), element.tagName).toBe(false);
    }
  });

  it("keeps the original Hornet SVG as the trigger icon", async () => {
    await mountWithSelection();
    const expected = render(<IconHornet className="h-4 w-4 shrink-0" strokeWidth={2} />).container.firstElementChild!;
    const actual = trigger().querySelector("svg")!;
    expect(actual.outerHTML).toBe(expected.outerHTML);
    expect(actual.querySelectorAll("path")).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// UX-1C.3D.1 - Escape ownership under an active modal
//
// These use the REAL Dialog and dialog stack. jsdom only reflects the `inert`
// ATTRIBUTE the stack sets on the page; it does not block focus or pointer
// input the way a browser does, so what is verified here is the event
// ownership and the focus decision, not native inert behaviour.
// ---------------------------------------------------------------------------

function mountWithModal(options: { disableDismiss?: boolean } = {}) {
  const onAiEditRequested = vi.fn<(payload: AiEditRequestPayload) => void>();
  const onOpenChange = vi.fn<(open: boolean) => void>();
  const box: { editor: LexicalEditor | null } = { editor: null };
  function Host() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open modal
        </button>
        <LexicalScriptEditor
          initialDoc={DOC}
          onChange={vi.fn()}
          aiEditEnabled
          onAiEditRequested={onAiEditRequested}
          editorRef={(instance) => {
            box.editor = instance;
          }}
        />
        <Dialog
          open={open}
          onOpenChange={(next) => {
            onOpenChange(next);
            setOpen(next);
          }}
          disableDismiss={options.disableDismiss}
        >
          <DialogTitle>Confirm something</DialogTitle>
          <button type="button">Modal action</button>
        </Dialog>
      </>
    );
  }
  render(<Host />);
  return { editor: box.editor!, onOpenChange, onAiEditRequested, openModalButton: screen.getByRole("button", { name: "Open modal" }) };
}

/** A popup opened with the mouse (focus stays on the opener), then a modal opened over it. */
async function openPopupThenModal(options: { disableDismiss?: boolean } = {}) {
  const view = mountWithModal(options);
  act(() => selectLesson(view.editor));
  await waitFor(() => expect(trigger()).not.toBeDisabled());
  view.openModalButton.focus();
  openWithMouse();
  expect(screen.getByRole("menu")).toBeInTheDocument();
  // Escape handlers, in registration order, before the Dialog installs its own: records whether the AI Edit
  // document-level handler (which runs first) consumed the event.
  const defaultPreventedAtWindow: boolean[] = [];
  const probe = (event: KeyboardEvent) => defaultPreventedAtWindow.push(event.defaultPrevented);
  window.addEventListener("keydown", probe);
  fireEvent.click(view.openModalButton);
  await screen.findByRole("dialog", { name: "Confirm something" });
  // The popup is still open behind the modal (the situation being tested), not closed by some other path.
  expect(screen.getByRole("menu")).toBeInTheDocument();
  return { ...view, defaultPreventedAtWindow, removeProbe: () => window.removeEventListener("keydown", probe) };
}

describe("AI Edit Escape ownership under an active modal (UX-1C.3D.1)", () => {
  it("with no modal active, Escape still closes only the popup, is consumed and returns focus to the trigger", async () => {
    await mountWithSelection();
    openWithKeyboard();
    expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();
  });

  it("closes a stale popup inside the inert page without consuming Escape, so the modal receives it", async () => {
    const view = await openPopupThenModal();
    try {
      // Precondition (attribute-based in jsdom): the popup's page is isolated by the open dialog.
      expect(trigger().closest("[inert]")).not.toBeNull();
      expect(screen.getByRole("dialog").closest("[inert]")).toBeNull();

      fireEvent.keyDown(document.activeElement!, { key: "Escape" });

      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(view.defaultPreventedAtWindow).toEqual([false]); // not consumed by the background popup
      expect(view.onOpenChange).toHaveBeenCalledTimes(1);
      expect(view.onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      view.removeProbe();
    }
  });

  it("does not move focus back into an inert page when closing a popup whose focus is still inside it", async () => {
    // jsdom does not blur an element that becomes inert (a browser does, with a null relatedTarget), so the inert
    // attribute is applied by hand to keep focus inside the popup - the case where restoring focus would be wrong.
    await mountWithSelection();
    openWithKeyboard();
    const page = trigger().closest("body > div")!;
    page.setAttribute("inert", "");
    expect(document.activeElement && page.contains(document.activeElement)).toBe(true);

    // No modal is mounted here, so nothing else handles Escape: it must also stay unconsumed.
    expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger()).not.toHaveFocus();
  });

  it("keeps pending-dismissal protection: the modal still receives and consumes Escape without closing", async () => {
    const view = await openPopupThenModal({ disableDismiss: true });
    try {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(); // the stale popup is gone
      expect(view.defaultPreventedAtWindow).toEqual([false]); // the popup did not consume it
      expect(view.onOpenChange).not.toHaveBeenCalled(); // pending: the dialog ignores the dismissal
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    } finally {
      view.removeProbe();
    }
  });
});

// ---------------------------------------------------------------------------
// UX-1C.3D.1 - stale frozen selection protection (real Lexical updates)
// ---------------------------------------------------------------------------

const LESSON_SELECTION = { start: { blockIndex: 1, offset: 15 }, end: { blockIndex: 1, offset: 21 } };
const INTRO_SELECTION = { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } };

/** Mutates the paragraph's TEXT (a genuine content change that shifts the offsets under a frozen range). */
function rewriteParagraph(editor: LexicalEditor): void {
  editor.update(
    () => {
      for (const block of $getRoot().getChildren()) {
        if (!$isElementNode(block)) continue;
        for (const child of block.getChildren()) {
          if ($isTextNode(child) && child.getTextContent() === "Welcome to the lesson.") {
            child.setTextContent("Welcome to the rewritten lesson.");
            return;
          }
        }
      }
      throw new Error("paragraph text node not found");
    },
    { discrete: true },
  );
}

/** Dirties the same text node without changing any text (formatting only). */
function boldParagraph(editor: LexicalEditor): void {
  editor.update(
    () => {
      for (const block of $getRoot().getChildren()) {
        if (!$isElementNode(block)) continue;
        for (const child of block.getChildren()) {
          if ($isTextNode(child) && child.getTextContent() === "Welcome to the lesson.") {
            child.toggleFormat("bold");
            return;
          }
        }
      }
      throw new Error("paragraph text node not found");
    },
    { discrete: true },
  );
}

describe("AI Edit stale selection protection (UX-1C.3D.1)", () => {
  it("keeps the menu and the opened selection through a selection-only editor update while focus is in the popup", async () => {
    const { editor, onAiEditRequested } = await mountWithSelection();
    const items = openWithKeyboard();
    act(() => selectIntro(editor));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(items[0]!);
    expect(onAiEditRequested).toHaveBeenCalledTimes(1);
    expect(onAiEditRequested.mock.calls[0]![0].selection).toEqual(LESSON_SELECTION);
  });

  it("keeps the opened selection while focus moves into the custom instruction field and text is typed", async () => {
    const { onAiEditRequested } = await mountWithSelection();
    openWithKeyboard();
    const input = screen.getByLabelText(/custom instruction/i);
    input.focus();
    fireEvent.change(input, { target: { value: "  Make this friendlier " } });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onAiEditRequested).toHaveBeenCalledTimes(1);
    const payload = onAiEditRequested.mock.calls[0]![0];
    expect(payload.selection).toEqual(LESSON_SELECTION);
    expect(payload.instructions).toBe("Make this friendlier");
  });

  it("keeps the menu through a formatting-only update: nodes are dirty but the block texts are unchanged", async () => {
    const { editor, onAiEditRequested } = await mountWithSelection();
    const items = openWithKeyboard();
    act(() => boldParagraph(editor));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(items[0]!);
    expect(onAiEditRequested).toHaveBeenCalledTimes(1);
    expect(onAiEditRequested.mock.calls[0]![0].selection).toEqual(LESSON_SELECTION);
  });

  it("closes the menu, without moving focus, when the document content changes under the frozen selection", async () => {
    const { editor, onAiEditRequested } = await mountWithSelection();
    openWithKeyboard();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    act(() => rewriteParagraph(editor));
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).not.toHaveFocus();
    expect(onAiEditRequested).not.toHaveBeenCalled();
  });

  it("dispatches nothing when an action is activated before React has flushed the invalidating close", async () => {
    const { editor, onAiEditRequested } = await mountWithSelection();
    const items = openWithKeyboard();
    act(() => {
      rewriteParagraph(editor);
      fireEvent.click(items[0]!); // still the mounted, pre-close action
    });
    expect(onAiEditRequested).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("captures a fresh, valid selection (and document) when the menu is reopened after an invalidation", async () => {
    const { editor, onAiEditRequested } = await mountWithSelection();
    openWithKeyboard();
    act(() => rewriteParagraph(editor));
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

    act(() => selectIntro(editor));
    await waitFor(() => expect(trigger()).not.toBeDisabled());
    const items = openWithKeyboard();
    fireEvent.click(items[0]!);

    expect(onAiEditRequested).toHaveBeenCalledTimes(1);
    const payload = onAiEditRequested.mock.calls[0]![0];
    expect(payload.selection).toEqual(INTRO_SELECTION);
    expect(JSON.stringify(payload.workingDoc)).toContain("rewritten lesson");
  });
});
