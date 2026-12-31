import { describe, expect, it } from "vitest";
import { createHeadlessEditor } from "@lexical/headless";
import { $createParagraphNode, $createTextNode, $getRoot, $isTextNode } from "lexical";
import type { ElementNode, LexicalEditor } from "lexical";
import { $createListItemNode, $createListNode } from "@lexical/list";
import { $createHeadingNode, registerRichText } from "@lexical/rich-text";
import type { RichTextDoc } from "@ai-course-builder/shared";
import { SCRIPT_EDITOR_NODES } from "./nodes";
import { $importRichTextDoc, $getCanonicalSelectionRange } from "./adapter";

/**
 * TASK "AI-ASSISTED SCRIPT EDITING" / "EXTEND AI EDIT TO CONTINUOUS
 * MULTI-BLOCK SELECTIONS": dedicated coverage for
 * `$getCanonicalSelectionRange` - the ONE place a real Lexical
 * `RangeSelection` is translated into the canonical `{start, end}`
 * block+offset coordinates the shared `extractRichTextSelection`/
 * `replaceRichTextSelection` (packages/shared's richText.ts) and the
 * backend's `scriptEditSelectionSchema` are defined over. Uses the same
 * `createHeadlessEditor` + `registerRichText` pattern as adapter.test.ts -
 * no DOM, no jsdom selection emulation, a real Lexical `RangeSelection` set
 * directly via `TextNode.select`.
 */

function newEditor(): LexicalEditor {
  const editor = createHeadlessEditor({
    namespace: "ai-edit-selection-test",
    nodes: SCRIPT_EDITOR_NODES,
    onError: (error) => {
      throw error;
    },
  });
  registerRichText(editor);
  return editor;
}

function loadDoc(editor: LexicalEditor, doc: RichTextDoc): void {
  editor.update(() => $importRichTextDoc(doc), { discrete: true });
}

describe("$getCanonicalSelectionRange (TASK: AI-ASSISTED SCRIPT EDITING)", () => {
  it("no selection: returns { kind: 'none' } when the editor has no RangeSelection at all", () => {
    // A freshly-imported headless editor has no selection until something
    // explicitly selects - nothing in this test ever calls `.select()`.
    const editor = newEditor();
    loadDoc(editor, { blocks: [{ type: "paragraph", runs: [{ text: "Hello world." }] }] });
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result.kind).toBe("none");
  });

  it("collapsed selection: a zero-width cursor is rejected as 'collapsed', not a valid zero-length range", () => {
    const editor = newEditor();
    loadDoc(editor, { blocks: [{ type: "paragraph", runs: [{ text: "Hello world." }] }] });
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        textNode.select(4, 4);
      },
      { discrete: true },
    );
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result.kind).toBe("collapsed");
  });

  it("valid selection: a full single-run selection resolves to the exact canonical {start, end}", () => {
    const editor = newEditor();
    loadDoc(editor, { blocks: [{ type: "paragraph", runs: [{ text: "Hello world." }] }] });
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        textNode.select(0, 12);
      },
      { discrete: true },
    );
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result).toEqual({
      kind: "valid",
      selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 12 } },
    });
  });

  it("partial selection: selecting only a middle word resolves to the exact character offsets within the block", () => {
    const editor = newEditor();
    loadDoc(editor, { blocks: [{ type: "paragraph", runs: [{ text: "This is very important." }] }] });
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        // "This is very important." - "very" is offsets 8-12.
        textNode.select(8, 12);
      },
      { discrete: true },
    );
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result).toEqual({
      kind: "valid",
      selection: { start: { blockIndex: 0, offset: 8 }, end: { blockIndex: 0, offset: 12 } },
    });
  });

  it("selection across formatting runs: a selection spanning a bold run and plain text still resolves to one contiguous canonical range", () => {
    const editor = newEditor();
    editor.update(
      () => {
        const paragraph = $createParagraphNode();
        const a = $createTextNode("Hello ");
        const b = $createTextNode("very bold");
        b.toggleFormat("bold");
        const c = $createTextNode(" world.");
        paragraph.append(a, b, c);
        $getRoot().clear().append(paragraph);
        // Select from inside the plain run across the whole bold run and
        // into the trailing plain run: "o very bold w" (offsets 4-17 of the
        // combined plain text "Hello very bold world.").
        const anchor = a.select(4, 4);
        anchor.focus.set(c.getKey(), 2, "text");
      },
      { discrete: true },
    );
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result).toEqual({
      kind: "valid",
      selection: { start: { blockIndex: 0, offset: 4 }, end: { blockIndex: 0, offset: 17 } },
    });
  });

  // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS" - items 1, 4,
  // 5, 6, 15 of the requested test matrix.
  describe("cross-block selections", () => {
    it("[1] a selection spanning two separate top-level paragraph blocks resolves to a valid cross-block range", () => {
      const editor = newEditor();
      loadDoc(editor, {
        blocks: [
          { type: "paragraph", runs: [{ text: "First paragraph." }] },
          { type: "paragraph", runs: [{ text: "Second paragraph." }] },
        ],
      });
      editor.update(
        () => {
          const [first, second] = $getRoot().getChildren<ElementNode>();
          const firstText = first.getFirstChildOrThrow();
          const secondText = second.getFirstChildOrThrow();
          if (!$isTextNode(firstText) || !$isTextNode(secondText)) throw new Error("expected text nodes");
          const anchor = firstText.select(6, 6);
          anchor.focus.set(secondText.getKey(), 3, "text");
        },
        { discrete: true },
      );
      const result = editor.read(() => $getCanonicalSelectionRange());
      expect(result).toEqual({
        kind: "valid",
        selection: { start: { blockIndex: 0, offset: 6 }, end: { blockIndex: 1, offset: 3 } },
      });
    });

    it("[6] a reverse-dragged cross-block selection (focus in the earlier block) still normalizes start before end", () => {
      const editor = newEditor();
      loadDoc(editor, {
        blocks: [
          { type: "paragraph", runs: [{ text: "First paragraph." }] },
          { type: "paragraph", runs: [{ text: "Second paragraph." }] },
        ],
      });
      editor.update(
        () => {
          const [first, second] = $getRoot().getChildren<ElementNode>();
          const firstText = first.getFirstChildOrThrow();
          const secondText = second.getFirstChildOrThrow();
          if (!$isTextNode(firstText) || !$isTextNode(secondText)) throw new Error("expected text nodes");
          // Dragged BACKWARDS: anchor in the later block, focus in the
          // earlier one.
          const anchor = secondText.select(3, 3);
          anchor.focus.set(firstText.getKey(), 6, "text");
        },
        { discrete: true },
      );
      const result = editor.read(() => $getCanonicalSelectionRange());
      expect(result).toEqual({
        kind: "valid",
        selection: { start: { blockIndex: 0, offset: 6 }, end: { blockIndex: 1, offset: 3 } },
      });
    });

    it("[3] a selection spanning three blocks with a fully-selected middle block resolves to the full span", () => {
      const editor = newEditor();
      loadDoc(editor, {
        blocks: [
          { type: "paragraph", runs: [{ text: "First." }] },
          { type: "paragraph", runs: [{ text: "Middle." }] },
          { type: "paragraph", runs: [{ text: "Third." }] },
        ],
      });
      editor.update(
        () => {
          const [first, , third] = $getRoot().getChildren<ElementNode>();
          const firstText = first.getFirstChildOrThrow();
          const thirdText = third.getFirstChildOrThrow();
          if (!$isTextNode(firstText) || !$isTextNode(thirdText)) throw new Error("expected text nodes");
          const anchor = firstText.select(0, 0);
          anchor.focus.set(thirdText.getKey(), 5, "text");
        },
        { discrete: true },
      );
      const result = editor.read(() => $getCanonicalSelectionRange());
      expect(result).toEqual({
        kind: "valid",
        selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 2, offset: 5 } },
      });
    });

    it("[4] a selection from a paragraph into a following heading resolves to a valid cross-block range", () => {
      const editor = newEditor();
      editor.update(
        () => {
          const paragraph = $createParagraphNode();
          paragraph.append($createTextNode("Intro text."));
          const heading = $createHeadingNode("h2");
          heading.append($createTextNode("Section title"));
          $getRoot().clear().append(paragraph, heading);
          const paragraphText = paragraph.getFirstChildOrThrow();
          const headingText = heading.getFirstChildOrThrow();
          if (!$isTextNode(paragraphText) || !$isTextNode(headingText)) throw new Error("expected text nodes");
          const anchor = paragraphText.select(6, 6);
          anchor.focus.set(headingText.getKey(), 7, "text");
        },
        { discrete: true },
      );
      const result = editor.read(() => $getCanonicalSelectionRange());
      expect(result).toEqual({
        kind: "valid",
        selection: { start: { blockIndex: 0, offset: 6 }, end: { blockIndex: 1, offset: 7 } },
      });
    });

    it("[5] a selection from a heading into a following paragraph resolves to a valid cross-block range", () => {
      const editor = newEditor();
      editor.update(
        () => {
          const heading = $createHeadingNode("h2");
          heading.append($createTextNode("Section title"));
          const paragraph = $createParagraphNode();
          paragraph.append($createTextNode("Body text."));
          $getRoot().clear().append(heading, paragraph);
          const headingText = heading.getFirstChildOrThrow();
          const paragraphText = paragraph.getFirstChildOrThrow();
          if (!$isTextNode(headingText) || !$isTextNode(paragraphText)) throw new Error("expected text nodes");
          const anchor = headingText.select(8, 8);
          anchor.focus.set(paragraphText.getKey(), 4, "text");
        },
        { discrete: true },
      );
      const result = editor.read(() => $getCanonicalSelectionRange());
      expect(result).toEqual({
        kind: "valid",
        selection: { start: { blockIndex: 0, offset: 8 }, end: { blockIndex: 1, offset: 4 } },
      });
    });

    it("[15] a selection crossing into a list block is rejected as 'unsupportedBlock', even though its start/end blocks are themselves paragraphs", () => {
      const editor = newEditor();
      editor.update(
        () => {
          const before = $createParagraphNode();
          before.append($createTextNode("Before the list."));
          const list = $createListNode("bullet");
          const item = $createListItemNode();
          item.append($createTextNode("List item text"));
          list.append(item);
          const after = $createParagraphNode();
          after.append($createTextNode("After the list."));
          $getRoot().clear().append(before, list, after);
          const beforeText = before.getFirstChildOrThrow();
          const afterText = after.getFirstChildOrThrow();
          if (!$isTextNode(beforeText) || !$isTextNode(afterText)) throw new Error("expected text nodes");
          const anchor = beforeText.select(0, 0);
          anchor.focus.set(afterText.getKey(), 5, "text");
        },
        { discrete: true },
      );
      const result = editor.read(() => $getCanonicalSelectionRange());
      expect(result.kind).toBe("unsupportedBlock");
    });
  });

  it("unsupported block: a selection inside a list item is rejected as 'unsupportedBlock' (only paragraph/heading are supported)", () => {
    const editor = newEditor();
    editor.update(
      () => {
        const list = $createListNode("bullet");
        const item = $createListItemNode();
        const text = $createTextNode("List item text");
        item.append(text);
        list.append(item);
        $getRoot().clear().append(list);
        text.select(0, 4);
      },
      { discrete: true },
    );
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result.kind).toBe("unsupportedBlock");
  });

  it("heading block: a valid selection inside a heading block IS supported (not just paragraph)", () => {
    const editor = newEditor();
    editor.update(
      () => {
        const heading = $createHeadingNode("h2");
        const text = $createTextNode("Section title");
        heading.append(text);
        $getRoot().clear().append(heading);
        text.select(0, 7);
      },
      { discrete: true },
    );
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result).toEqual({
      kind: "valid",
      selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 7 } },
    });
  });

  it("reversed selection: selecting backwards (focus before anchor) still resolves start < end correctly", () => {
    const editor = newEditor();
    loadDoc(editor, { blocks: [{ type: "paragraph", runs: [{ text: "This is very important." }] }] });
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        // Anchor at 12 (end of "very"), focus at 8 (start of "very") - a
        // backwards-dragged selection.
        const anchor = textNode.select(12, 12);
        anchor.focus.set(textNode.getKey(), 8, "text");
      },
      { discrete: true },
    );
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result).toEqual({
      kind: "valid",
      selection: { start: { blockIndex: 0, offset: 8 }, end: { blockIndex: 0, offset: 12 } },
    });
  });

  it("blockIndex reflects the selected block's actual position when it is not the first block", () => {
    const editor = newEditor();
    loadDoc(editor, {
      blocks: [
        { type: "paragraph", runs: [{ text: "First." }] },
        { type: "heading", runs: [{ text: "Second heading." }] },
        { type: "paragraph", runs: [{ text: "Third." }] },
      ],
    });
    editor.update(
      () => {
        const heading = $getRoot().getChildren<ElementNode>()[1];
        const text = heading.getFirstChildOrThrow();
        if (!$isTextNode(text)) throw new Error("expected a text node");
        text.select(0, 6);
      },
      { discrete: true },
    );
    const result = editor.read(() => $getCanonicalSelectionRange());
    expect(result).toEqual({
      kind: "valid",
      selection: { start: { blockIndex: 1, offset: 0 }, end: { blockIndex: 1, offset: 6 } },
    });
  });
});
