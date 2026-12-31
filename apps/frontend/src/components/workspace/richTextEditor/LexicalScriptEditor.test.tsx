import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { $getRoot, $isTextNode, FORMAT_TEXT_COMMAND, type ElementNode, type LexicalEditor } from "lexical";
import type { RichTextDoc } from "@ai-course-builder/shared";
import { LexicalScriptEditor } from "./LexicalScriptEditor";

/**
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL": component-
 * level integration coverage for `LexicalScriptEditor` itself - the
 * toolbar, the adapter, and a real (jsdom) rendered Lexical
 * `ContentEditable` wired together as one React component. This complements
 * (does not duplicate) `adapter.test.ts`'s headless/no-DOM adapter coverage
 * and `LessonScriptPanel.test.tsx`'s coverage of the surrounding panel's
 * save/version wiring.
 *
 * Driving a genuine mouse-drag text selection is not reliable in jsdom (no
 * layout engine, so a click/drag can't hit-test into specific characters) -
 * the task's own instructions explicitly call this out as a browser/manual-
 * QA concern, not something to force here. These tests instead use the
 * `editorRef` escape hatch to obtain the real `LexicalEditor` instance and
 * set a real `RangeSelection` via Lexical's own supported `TextNode.select()`
 * API (exactly as `adapter.test.ts` does for the adapter alone), then let
 * the ACTUAL toolbar buttons/commands act on that selection - proving the
 * mounted component (not just the adapter in isolation) produces the right
 * `RichTextDoc` end-to-end, and that `onChange` only ever receives our
 * `RichTextDoc`, never Lexical JSON/HTML/EditorState.
 *
 * `editorRef` is a test-only prop - `LessonScriptPanel.tsx` never passes it.
 */

/** Places a real collapsed selection inside the editor's first top-level
 * block's text (paragraph or heading) - `$insertList`/`$setBlocksType`
 * read off `$getSelection()` and no-op entirely with no selection at all,
 * which jsdom never creates on its own merely from rendering/mounting. */
function selectFirstBlockText(editor: LexicalEditor): void {
  editor.update(
    () => {
      const block = $getRoot().getFirstChildOrThrow<ElementNode>();
      const textNode = block.getFirstChildOrThrow();
      if (!$isTextNode(textNode)) throw new Error("expected a text node");
      textNode.select(0, 0);
    },
    { discrete: true },
  );
}

/** Places a real collapsed selection inside the first list item's text, so
 * `$readToolbarState` (which reads off the CURRENT selection) has something
 * to read before any click - needed for tests that assert the toolbar's
 * initial active state on a document that already starts as a list. */
function selectFirstListItemText(editor: LexicalEditor): void {
  editor.update(
    () => {
      const list = $getRoot().getFirstChildOrThrow<ElementNode>();
      const listItem = list.getFirstChildOrThrow<ElementNode>();
      const textNode = listItem.getFirstChildOrThrow();
      if (!$isTextNode(textNode)) throw new Error("expected a text node");
      textNode.select(0, 0);
    },
    { discrete: true },
  );
}

function renderEditor(initialDoc: RichTextDoc, onChange: (doc: RichTextDoc) => void): LexicalEditor {
  const box: { editor: LexicalEditor | null } = { editor: null };
  render(
    <LexicalScriptEditor
      initialDoc={initialDoc}
      onChange={onChange}
      editorRef={(instance) => {
        box.editor = instance;
      }}
    />,
  );
  if (!box.editor) throw new Error("editorRef callback never fired - editor instance unavailable");
  return box.editor;
}

describe("LexicalScriptEditor (TASK: REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL)", () => {
  it("renders as one document surface with the AI section heading reconstructed as a real heading element", () => {
    const doc: RichTextDoc = {
      blocks: [
        { type: "heading", runs: [{ text: "Introduction" }] },
        { type: "paragraph", runs: [{ text: "Welcome to the lesson." }] },
      ],
    };
    renderEditor(doc, vi.fn());

    const editable = screen.getByLabelText("Script content");
    const heading = editable.querySelector("h2");
    expect(heading?.textContent).toBe("Introduction");
    const paragraph = editable.querySelector("p");
    expect(paragraph?.textContent).toBe("Welcome to the lesson.");
  });

  it("shows exactly five toolbar controls: Bold, Italic, Heading, Bulleted list, Numbered list", () => {
    renderEditor({ blocks: [{ type: "paragraph", runs: [{ text: "x" }] }] }, vi.fn());

    const toolbar = screen.getByRole("toolbar", { name: /formatting/i });
    const buttons = within(toolbar).getAllByRole("button");
    expect(buttons).toHaveLength(5);
    expect(screen.getByRole("button", { name: /^bold$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^italic$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^heading$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^bulleted list$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^numbered list$/i })).toBeInTheDocument();
  });

  it("bolding a real partial selection ('very' inside a sentence) renders <strong> around only that text and reports the correct RichTextDoc via onChange - not HTML/Lexical JSON", async () => {
    const onChange = vi.fn();
    const doc: RichTextDoc = { blocks: [{ type: "paragraph", runs: [{ text: "This is very important." }] }] };
    const editor = renderEditor(doc, onChange);

    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        textNode.select(8, 12); // "very"
      },
      { discrete: true },
    );
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");

    const editable = screen.getByLabelText("Script content");
    await waitFor(() => expect(editable.querySelector("strong")).not.toBeNull());
    expect(editable.querySelector("strong")?.textContent).toBe("very");
    // The surrounding text must stay plain - only "very" is wrapped.
    expect(editable.textContent).toBe("This is very important.");

    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        blocks: [
          {
            type: "paragraph",
            runs: [{ text: "This is " }, { text: "very", bold: true }, { text: " important." }],
          },
        ],
      }),
    );
  });

  it("toggling Heading via the toolbar transforms exactly the block containing the current selection, and reverting it is a true no-op", async () => {
    const onChange = vi.fn();
    const doc: RichTextDoc = { blocks: [{ type: "paragraph", runs: [{ text: "Welcome to the lesson." }] }] };
    const editor = renderEditor(doc, onChange);

    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        textNode.select(0, 0);
      },
      { discrete: true },
    );

    const headingButton = await screen.findByRole("button", { name: /^heading$/i });
    await waitFor(() => expect(headingButton).toHaveAttribute("aria-pressed", "false"));

    fireEvent.click(headingButton);
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        blocks: [{ type: "heading", runs: [{ text: "Welcome to the lesson." }] }],
      }),
    );
    const editable = screen.getByLabelText("Script content");
    expect(editable.querySelector("h2")?.textContent).toBe("Welcome to the lesson.");
    await waitFor(() => expect(headingButton).toHaveAttribute("aria-pressed", "true"));

    // Revert: toggling Heading back off restores the exact original document.
    fireEvent.click(headingButton);
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(doc));
    expect(editable.querySelector("h2")).toBeNull();
    expect(editable.querySelector("p")?.textContent).toBe("Welcome to the lesson.");
  });

  it("toggling Bulleted list via the toolbar produces a real <ul><li> and the matching RichTextDoc", async () => {
    const onChange = vi.fn();
    const doc: RichTextDoc = { blocks: [{ type: "paragraph", runs: [{ text: "Step one" }] }] };
    const editor = renderEditor(doc, onChange);

    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        textNode.select(0, 0);
      },
      { discrete: true },
    );

    fireEvent.click(await screen.findByRole("button", { name: /^bulleted list$/i }));

    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        blocks: [{ type: "bulletedList", items: [{ runs: [{ text: "Step one" }] }] }],
      }),
    );
    const editable = screen.getByLabelText("Script content");
    const item = editable.querySelector("li");
    expect(item?.textContent).toBe("Step one");
    expect(item?.closest("ul")).not.toBeNull();
  });

  /**
   * TASK "FIX LIST TOGGLE-OFF BUG": the four tests below cover exactly the
   * transitions the bug report named (A-D), each also checking BOTH list
   * buttons' `aria-pressed` at every step (the report's "E" - active state
   * through the same transitions), since the bug affected both at once
   * (`$readToolbarState` resolving the wrong node type broke `state.block`
   * for every reader of it, not just `toggleList`'s own branch).
   */

  // A: paragraph -> Bulleted List -> Bulleted List again -> paragraph.
  it("A: Bulleted List toggles OFF back to a paragraph when clicked again on an active bulleted list", async () => {
    const onChange = vi.fn();
    const doc: RichTextDoc = { blocks: [{ type: "paragraph", runs: [{ text: "Step one" }] }] };
    const editor = renderEditor(doc, onChange);
    selectFirstBlockText(editor);

    const bulletButton = screen.getByRole("button", { name: /^bulleted list$/i });
    const numberButton = screen.getByRole("button", { name: /^numbered list$/i });
    await waitFor(() => expect(bulletButton).toHaveAttribute("aria-pressed", "false"));

    fireEvent.click(bulletButton);
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        blocks: [{ type: "bulletedList", items: [{ runs: [{ text: "Step one" }] }] }],
      }),
    );
    await waitFor(() => expect(bulletButton).toHaveAttribute("aria-pressed", "true"));
    expect(numberButton).toHaveAttribute("aria-pressed", "false");

    // Click the SAME (now-active) button again - must toggle OFF, not
    // re-insert the same list type as a no-op.
    fireEvent.click(bulletButton);
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(doc));
    await waitFor(() => expect(bulletButton).toHaveAttribute("aria-pressed", "false"));
    expect(numberButton).toHaveAttribute("aria-pressed", "false");

    const editable = screen.getByLabelText("Script content");
    expect(editable.querySelector("ul")).toBeNull();
    expect(editable.querySelector("p")?.textContent).toBe("Step one");
  });

  // B: paragraph -> Numbered List -> Numbered List again -> paragraph.
  it("B: Numbered List toggles OFF back to a paragraph when clicked again on an active numbered list", async () => {
    const onChange = vi.fn();
    const doc: RichTextDoc = { blocks: [{ type: "paragraph", runs: [{ text: "Step one" }] }] };
    const editor = renderEditor(doc, onChange);
    selectFirstBlockText(editor);

    const bulletButton = screen.getByRole("button", { name: /^bulleted list$/i });
    const numberButton = screen.getByRole("button", { name: /^numbered list$/i });
    await waitFor(() => expect(numberButton).toHaveAttribute("aria-pressed", "false"));

    fireEvent.click(numberButton);
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        blocks: [{ type: "numberedList", items: [{ runs: [{ text: "Step one" }] }] }],
      }),
    );
    await waitFor(() => expect(numberButton).toHaveAttribute("aria-pressed", "true"));
    expect(bulletButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(numberButton);
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(doc));
    await waitFor(() => expect(numberButton).toHaveAttribute("aria-pressed", "false"));
    expect(bulletButton).toHaveAttribute("aria-pressed", "false");

    const editable = screen.getByLabelText("Script content");
    expect(editable.querySelector("ol")).toBeNull();
    expect(editable.querySelector("p")?.textContent).toBe("Step one");
  });

  // C: bulleted list -> click Numbered List -> converts in place to a
  // numbered list (not a toggle-off), and the active state swaps buttons.
  it("C: clicking Numbered List while a bulleted list is active switches it to a numbered list", async () => {
    const onChange = vi.fn();
    const doc: RichTextDoc = {
      blocks: [{ type: "bulletedList", items: [{ runs: [{ text: "Step one" }] }] }],
    };
    const editor = renderEditor(doc, onChange);
    selectFirstListItemText(editor);

    const bulletButton = screen.getByRole("button", { name: /^bulleted list$/i });
    const numberButton = screen.getByRole("button", { name: /^numbered list$/i });
    await waitFor(() => expect(bulletButton).toHaveAttribute("aria-pressed", "true"));
    expect(numberButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(numberButton);
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        blocks: [{ type: "numberedList", items: [{ runs: [{ text: "Step one" }] }] }],
      }),
    );
    await waitFor(() => expect(numberButton).toHaveAttribute("aria-pressed", "true"));
    expect(bulletButton).toHaveAttribute("aria-pressed", "false");

    const editable = screen.getByLabelText("Script content");
    expect(editable.querySelector("ul")).toBeNull();
    const item = editable.querySelector("ol > li");
    expect(item?.textContent).toBe("Step one");
  });

  // D: numbered list -> click Bulleted List -> converts in place to a
  // bulleted list, active state swaps the other way.
  it("D: clicking Bulleted List while a numbered list is active switches it to a bulleted list", async () => {
    const onChange = vi.fn();
    const doc: RichTextDoc = {
      blocks: [{ type: "numberedList", items: [{ runs: [{ text: "Step one" }] }] }],
    };
    const editor = renderEditor(doc, onChange);
    selectFirstListItemText(editor);

    const bulletButton = screen.getByRole("button", { name: /^bulleted list$/i });
    const numberButton = screen.getByRole("button", { name: /^numbered list$/i });
    await waitFor(() => expect(numberButton).toHaveAttribute("aria-pressed", "true"));
    expect(bulletButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(bulletButton);
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        blocks: [{ type: "bulletedList", items: [{ runs: [{ text: "Step one" }] }] }],
      }),
    );
    await waitFor(() => expect(bulletButton).toHaveAttribute("aria-pressed", "true"));
    expect(numberButton).toHaveAttribute("aria-pressed", "false");

    const editable = screen.getByLabelText("Script content");
    expect(editable.querySelector("ol")).toBeNull();
    const item = editable.querySelector("ul > li");
    expect(item?.textContent).toBe("Step one");
  });
});
