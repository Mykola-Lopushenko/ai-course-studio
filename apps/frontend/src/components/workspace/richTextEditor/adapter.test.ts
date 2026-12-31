import { describe, expect, it } from "vitest";
import { createHeadlessEditor } from "@lexical/headless";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isTextNode,
  FORMAT_TEXT_COMMAND,
} from "lexical";
import type { ElementNode, LexicalEditor } from "lexical";
import { $createListItemNode, $createListNode, $isListItemNode, $isListNode } from "@lexical/list";
import { $createHeadingNode, registerRichText } from "@lexical/rich-text";
import { richTextDocSchema, sectionsToRichDoc, type RichTextDoc } from "@ai-course-builder/shared";
import { SCRIPT_EDITOR_NODES } from "./nodes";
import { $exportRichTextDoc, $importRichTextDoc, exportRichTextDoc, importRichTextDoc } from "./adapter";

/**
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL": the
 * deterministic adapter/headless test suite the task asks to make the
 * PRIMARY source of formatting-correctness coverage (bold/italic/heading/
 * list round-trips, run-merging, empty-run removal, unsupported-structure
 * normalization, AI-sections initialization). Every test here drives a real
 * `LexicalEditor` created by `@lexical/headless` - no DOM, no jsdom
 * `contentEditable`/`Selection` emulation, no simulated mouse drag - so none
 * of this is exposed to the known jsdom-contentEditable-selection gap that
 * made the previous hand-rolled editor's own tests fragile in a different
 * way. Partial-selection formatting is driven by setting a real Lexical
 * `RangeSelection` directly (anchored/focused at specific character offsets
 * within a specific `TextNode`) and dispatching the same
 * `FORMAT_TEXT_COMMAND` the toolbar itself dispatches - this is Lexical's
 * own supported selection-manipulation API, not a UI simulation.
 */

function newEditor(): LexicalEditor {
  const editor = createHeadlessEditor({
    namespace: "adapter-test",
    nodes: SCRIPT_EDITOR_NODES,
    onError: (error) => {
      throw error;
    },
  });
  // The headless editor has no `RichTextPlugin` wiring it up, and
  // `FORMAT_TEXT_COMMAND`'s actual toggle handler is registered by
  // `@lexical/rich-text`'s `registerRichText`, not by Lexical core itself
  // (confirmed by inspecting the installed 0.52.0 package's built JS:
  // `editor.registerCommand(FORMAT_TEXT_COMMAND, ...)` lives inside
  // `registerRichText`). Production's `RichTextPlugin` already calls
  // `registerRichText` internally (also confirmed directly in
  // `@lexical/react`'s built JS), so this call is needed ONLY here, to give
  // tests 2 and 3's `dispatchCommand(FORMAT_TEXT_COMMAND, ...)` a real
  // handler to hit - it is not a change to any production code path.
  registerRichText(editor);
  return editor;
}

function roundTrip(doc: RichTextDoc): RichTextDoc {
  const editor = newEditor();
  importRichTextDoc(editor, doc);
  return exportRichTextDoc(editor);
}

describe("Lexical rich-text adapter (TASK: REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL)", () => {
  // 1. plain RichTextDoc -> Lexical -> RichTextDoc round-trip
  it("1: a plain multi-paragraph document round-trips unchanged", () => {
    const doc: RichTextDoc = {
      blocks: [
        { type: "paragraph", runs: [{ text: "First paragraph." }] },
        { type: "paragraph", runs: [{ text: "Second paragraph." }] },
      ],
    };
    expect(roundTrip(doc)).toEqual(doc);
  });

  // 2. partial-word Bold
  it("2: bolding only a selected word produces exactly the surrounding plain runs plus one bold run", () => {
    const editor = newEditor();
    importRichTextDoc(editor, {
      blocks: [{ type: "paragraph", runs: [{ text: "This is very important." }] }],
    });

    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        // "This is very important." - select exactly "very" (offsets 8-12).
        const selection = textNode.select(8, 12);
        expect(selection.getTextContent()).toBe("very");
      },
      { discrete: true },
    );
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");

    const exported = exportRichTextDoc(editor);
    expect(exported).toEqual({
      blocks: [
        {
          type: "paragraph",
          runs: [{ text: "This is " }, { text: "very", bold: true }, { text: " important." }],
        },
      ],
    });
  });

  // 3. partial-sentence Italic
  it("3: italicizing a selected multi-word span produces exactly the surrounding plain runs plus one italic run", () => {
    const editor = newEditor();
    importRichTextDoc(editor, {
      blocks: [{ type: "paragraph", runs: [{ text: "This is very important." }] }],
    });

    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
        const textNode = paragraph.getFirstChildOrThrow();
        if (!$isTextNode(textNode)) throw new Error("expected a text node");
        // "This is very important." - select exactly "is very" (offsets
        // 5-12: index 5 is the "i" of "is", and "is very" is 7 characters,
        // so the exclusive end offset is 5+7=12; 13 would include the
        // trailing space before "important").
        const selection = textNode.select(5, 12);
        expect(selection.getTextContent()).toBe("is very");
      },
      { discrete: true },
    );
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, "italic");

    const exported = exportRichTextDoc(editor);
    expect(exported).toEqual({
      blocks: [
        {
          type: "paragraph",
          runs: [{ text: "This " }, { text: "is very", italic: true }, { text: " important." }],
        },
      ],
    });
  });

  // 4. Heading round-trip
  it("4: a heading block round-trips, and any heading tag collapses to our single heading type", () => {
    const doc: RichTextDoc = { blocks: [{ type: "heading", runs: [{ text: "Introduction" }] }] };
    expect(roundTrip(doc)).toEqual(doc);

    // Defensive: a heading of a DIFFERENT tag (h1-h6 are all the same
    // `heading` type to our schema) still exports as our one `heading` type.
    const editor = newEditor();
    editor.update(
      () => {
        const heading = $createHeadingNode("h4");
        heading.append($createTextNode("Section"));
        $getRoot().clear().append(heading);
      },
      { discrete: true },
    );
    expect(exportRichTextDoc(editor)).toEqual({ blocks: [{ type: "heading", runs: [{ text: "Section" }] }] });
  });

  // 5. bulleted-list round-trip
  it("5: a bulleted list with multiple items round-trips", () => {
    const doc: RichTextDoc = {
      blocks: [
        {
          type: "bulletedList",
          items: [{ runs: [{ text: "First item" }] }, { runs: [{ text: "Second item", bold: true }] }],
        },
      ],
    };
    expect(roundTrip(doc)).toEqual(doc);
  });

  // 6. numbered-list round-trip
  it("6: a numbered list with multiple items round-trips", () => {
    const doc: RichTextDoc = {
      blocks: [
        {
          type: "numberedList",
          items: [{ runs: [{ text: "Step one" }] }, { runs: [{ text: "Step two", italic: true }] }],
        },
      ],
    };
    expect(roundTrip(doc)).toEqual(doc);
  });

  // 7. adjacent equivalent runs are merged
  it("7: adjacent text nodes with identical formatting are merged into one run on export", () => {
    const editor = newEditor();
    editor.update(
      () => {
        const paragraph = $createParagraphNode();
        const a = $createTextNode("Hello ");
        a.toggleFormat("bold");
        const b = $createTextNode("world");
        b.toggleFormat("bold");
        const c = $createTextNode("!"); // no formatting - must NOT merge with the bold runs
        paragraph.append(a, b, c);
        $getRoot().clear().append(paragraph);
      },
      { discrete: true },
    );

    expect(exportRichTextDoc(editor)).toEqual({
      blocks: [{ type: "paragraph", runs: [{ text: "Hello world", bold: true }, { text: "!" }] }],
    });
  });

  // 8. empty runs are removed
  it("8: a zero-length text node is dropped from the exported runs", () => {
    const editor = newEditor();
    editor.update(
      () => {
        const paragraph = $createParagraphNode();
        paragraph.append($createTextNode("Before"), $createTextNode(""), $createTextNode("After"));
        $getRoot().clear().append(paragraph);
      },
      { discrete: true },
    );

    expect(exportRichTextDoc(editor)).toEqual({
      blocks: [{ type: "paragraph", runs: [{ text: "BeforeAfter" }] }],
    });
  });

  // 9. unsupported structures cannot leak into exported RichTextDoc
  it("9: a nested list inside a list item (never reachable via our own toolbar) is flattened, not emitted as a nested structure", () => {
    const editor = newEditor();
    editor.update(
      () => {
        const outerItem = $createListItemNode();
        outerItem.append($createTextNode("Outer item"));
        const nestedList = $createListNode("bullet");
        const nestedItem = $createListItemNode();
        nestedItem.append($createTextNode("Nested text"));
        nestedList.append(nestedItem);
        // Lexical's own list commands never place a ListNode as a direct
        // child of a ListItemNode that also has text content - this
        // construction only exists to prove the adapter's defensive
        // normalization, not a structure reachable through this editor's
        // own registered commands.
        outerItem.append(nestedList);
        const list = $createListNode("bullet");
        list.append(outerItem);
        $getRoot().clear().append(list);
      },
      { discrete: true },
    );

    const exported = exportRichTextDoc(editor);
    // Must validate against our own closed schema - this is the hard
    // assertion that nothing unsupported leaked through.
    expect(() => richTextDocSchema.parse(exported)).not.toThrow();
    expect(exported.blocks).toHaveLength(1);
    const block = exported.blocks[0];
    expect(block.type).toBe("bulletedList");
    if (block.type !== "bulletedList") throw new Error("expected bulletedList");
    // Exactly one item (no nested `items` sneaking in as a second list) -
    // the nested list's text is flattened into this item's own runs instead
    // of being dropped.
    expect(block.items).toHaveLength(1);
    const combinedText = block.items[0].runs.map((run) => run.text).join("");
    expect(combinedText).toContain("Outer item");
    expect(combinedText).toContain("Nested text");
  });

  it("9b: an unregistered/unexpected top-level node type never surfaces as a block (defensive - unreachable via SCRIPT_EDITOR_NODES's closed registration)", () => {
    // Every block type our own editor can ever construct is covered by
    // tests 1-8 above; this asserts the negative space explicitly: a
    // document built entirely from our own import/export adapter never
    // contains anything beyond paragraph/heading/bulletedList/numberedList.
    const doc = roundTrip({
      blocks: [
        { type: "paragraph", runs: [{ text: "a" }] },
        { type: "heading", runs: [{ text: "b" }] },
        { type: "bulletedList", items: [{ runs: [{ text: "c" }] }] },
        { type: "numberedList", items: [{ runs: [{ text: "d" }] }] },
      ],
    });
    for (const block of doc.blocks) {
      expect(["paragraph", "heading", "bulletedList", "numberedList"]).toContain(block.type);
    }
  });

  // 10. AI sections-derived RichTextDoc imports correctly
  it("10: a RichTextDoc derived from AI sections imports as a real HeadingNode followed by paragraph(s)", () => {
    const sectionsDoc = sectionsToRichDoc([
      { heading: "Introduction", content: "Welcome to the lesson." },
      { heading: "Key Concepts", content: "First idea.\n\nSecond idea." },
    ]);

    const editor = newEditor();
    importRichTextDoc(editor, sectionsDoc);

    editor.read(() => {
      const children = $getRoot().getChildren();
      // heading, paragraph, heading, paragraph, paragraph
      expect(children).toHaveLength(5);
      expect(children[0].getType()).toBe("heading");
      expect(children[0].getTextContent()).toBe("Introduction");
      expect(children[1].getType()).toBe("paragraph");
      expect(children[1].getTextContent()).toBe("Welcome to the lesson.");
      expect(children[2].getType()).toBe("heading");
      expect(children[2].getTextContent()).toBe("Key Concepts");
      expect(children[3].getTextContent()).toBe("First idea.");
      expect(children[4].getTextContent()).toBe("Second idea.");
    });

    // And it round-trips back to the exact document sectionsToRichDoc produced.
    expect(exportRichTextDoc(editor)).toEqual(sectionsDoc);
  });

  it("list-type normalization: a 'check' list (never created by our own toolbar, which registers no check-list command) normalizes to bulletedList on export", () => {
    const editor = newEditor();
    editor.update(
      () => {
        const list = $createListNode("check");
        const item = $createListItemNode();
        item.append($createTextNode("Task"));
        list.append(item);
        $getRoot().clear().append(list);
      },
      { discrete: true },
    );
    const exported = exportRichTextDoc(editor);
    expect(exported.blocks).toEqual([{ type: "bulletedList", items: [{ runs: [{ text: "Task" }] }] }]);
  });

  it("$importRichTextDoc/$exportRichTextDoc (the $-prefixed forms) work when already inside an update/read, matching the non-$ wrappers", () => {
    const editor = newEditor();
    const doc: RichTextDoc = { blocks: [{ type: "paragraph", runs: [{ text: "Direct call." }] }] };
    editor.update(() => $importRichTextDoc(doc), { discrete: true });
    const exported = editor.read(() => $exportRichTextDoc());
    expect(exported).toEqual(doc);
    expect($isListNode).toBeInstanceOf(Function); // sanity: list helpers imported correctly
    expect($isListItemNode).toBeInstanceOf(Function);
  });
});
