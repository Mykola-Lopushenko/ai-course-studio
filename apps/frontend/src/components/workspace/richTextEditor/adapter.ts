import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  type ElementNode,
  type LexicalEditor,
  type LexicalNode,
  type PointType,
} from "lexical";
import { $createHeadingNode, $isHeadingNode } from "@lexical/rich-text";
import { $createListItemNode, $createListNode, $isListItemNode, $isListNode, type ListNode, type ListType } from "@lexical/list";
import {
  richTextDocSchema,
  type RichTextBlock,
  type RichTextDoc,
  type RichTextListItem,
  type RichTextRun,
  type RichTextSelectionRange,
} from "@ai-course-builder/shared";

/**
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL": the explicit
 * import/export adapter between our own closed `RichTextDoc` schema
 * (packages/shared's richText.ts - the application/storage contract) and
 * Lexical's own node tree. This is the ONLY place in the codebase that knows
 * Lexical exists on the data side - every other consumer of a Script's
 * formatting (ScriptBody, computeManualEditSubmission,
 * isManualEditFormMeaningfullyChanged, the backend) only ever sees
 * `RichTextDoc`, never a Lexical node/EditorState. Lexical JSON, HTML, and
 * Markdown are never produced or persisted by this module.
 *
 *   RichTextDoc --$importRichTextDoc--> Lexical nodes --user edits-->
 *   Lexical nodes --$exportRichTextDoc--> RichTextDoc
 *
 * Functions prefixed `$` must be called inside an `editor.update()` (import)
 * or `editor.read()`/`editorState.read()` (export) callback, per Lexical's
 * own naming convention for functions that require that execution context.
 * The non-`$` wrappers below do that wrapping for callers (the React
 * component, and the headless adapter tests) that don't already have one.
 */

// ---------------------------------------------------------------------------
// Import: RichTextDoc -> Lexical nodes
// ---------------------------------------------------------------------------

/**
 * Replaces the editor's entire document with the structure described by
 * `doc`. Must run inside `editor.update()`. Used both to seed a fresh editor
 * (see LexicalScriptEditor's `InitialDocPlugin`) and directly by the
 * headless adapter tests.
 */
export function $importRichTextDoc(doc: RichTextDoc): void {
  const root = $getRoot();
  root.clear();
  for (const block of doc.blocks) {
    root.append($createBlockNode(block));
  }
}

export function importRichTextDoc(editor: LexicalEditor, doc: RichTextDoc): void {
  editor.update(() => $importRichTextDoc(doc), { discrete: true });
}

function $createBlockNode(block: RichTextBlock): ElementNode {
  if (block.type === "heading") {
    // Our schema has no heading levels (one undifferentiated heading type) -
    // every imported heading becomes the SAME fixed tag. Any tag (h1-h6)
    // collapses back to our single `heading` type on export (see
    // `$exportBlock` below), so the specific tag chosen here is never
    // semantically significant, only a rendering detail.
    const node = $createHeadingNode("h2");
    node.append(...$createRunNodes(block.runs));
    return node;
  }
  if (block.type === "paragraph") {
    const node = $createParagraphNode();
    node.append(...$createRunNodes(block.runs));
    return node;
  }
  const listType: ListType = block.type === "bulletedList" ? "bullet" : "number";
  const listNode = $createListNode(listType);
  for (const item of block.items) {
    const itemNode = $createListItemNode();
    itemNode.append(...$createRunNodes(item.runs));
    listNode.append(itemNode);
  }
  return listNode;
}

function $createRunNodes(runs: RichTextRun[]): LexicalNode[] {
  const nonEmpty = runs.filter((run) => run.text.length > 0);
  if (nonEmpty.length === 0) {
    // Every ElementNode needs at least one child to be a valid cursor
    // target; an all-empty run list (e.g. a deliberately blank paragraph)
    // becomes one empty, unformatted TextNode rather than zero children.
    return [$createTextNode("")];
  }
  return nonEmpty.map((run) => {
    const node = $createTextNode(run.text);
    if (run.bold) node.toggleFormat("bold");
    if (run.italic) node.toggleFormat("italic");
    return node;
  });
}

// ---------------------------------------------------------------------------
// Export: Lexical nodes -> RichTextDoc
// ---------------------------------------------------------------------------

/**
 * Reads the editor's current document and returns it as our own
 * `RichTextDoc` - merging adjacent runs with identical formatting, dropping
 * zero-length runs, normalizing every heading tag back to our single
 * `heading` type, and flattening any structure our schema cannot represent
 * (a nested list inside a list item - never created by this editor's own
 * toolbar, since no indent command is ever registered, but handled
 * defensively rather than silently emitting or dropping data) into plain
 * continuation text. The final `richTextDocSchema.parse` is a hard
 * assertion: if this function's own normalization ever had a gap, this
 * throws rather than letting an unsupported structure slip into persisted
 * data - "prevent/disallow rather than silently persist lossy data."
 *
 * Must run inside `editor.read()`/`editorState.read()`.
 */
export function $exportRichTextDoc(): RichTextDoc {
  const blocks: RichTextBlock[] = [];
  for (const child of $getRoot().getChildren()) {
    const block = $exportBlock(child);
    if (block) blocks.push(block);
  }
  if (blocks.length === 0) {
    blocks.push({ type: "paragraph", runs: [{ text: "" }] });
  }
  return richTextDocSchema.parse({ blocks });
}

export function exportRichTextDoc(editor: LexicalEditor): RichTextDoc {
  return editor.read(() => $exportRichTextDoc());
}

function $exportBlock(node: LexicalNode): RichTextBlock | null {
  if ($isHeadingNode(node)) {
    return { type: "heading", runs: $exportRuns(node) };
  }
  if ($isParagraphNode(node)) {
    return { type: "paragraph", runs: $exportRuns(node) };
  }
  if ($isListNode(node)) {
    // ListNode.getListType() can report 'check' if a check-list was ever
    // created by some other code path - we never register the check-list
    // plugin/commands, so our own UI cannot produce one, but defensively
    // normalize it to the closest representation our schema supports
    // (bulletedList) rather than emitting an unsupported third list kind.
    const listType = node.getListType() === "number" ? "numberedList" : "bulletedList";
    const items: RichTextListItem[] = [];
    for (const child of node.getChildren()) {
      if ($isListItemNode(child)) {
        items.push({ runs: $exportRuns(child) });
      }
      // A ListNode whose direct child is itself a ListNode (rather than a
      // ListItemNode) is not a structure Lexical's own list commands ever
      // produce - skip defensively rather than throw.
    }
    if (items.length === 0) return null; // nothing representable; our schema requires items.min(1).
    return { type: listType, items };
  }
  // Any other top-level node type is unreachable given SCRIPT_EDITOR_NODES's
  // closed registration (see nodes.ts) - drop it rather than emit an
  // unsupported block type.
  return null;
}

/**
 * Collects the inline run content of one block-level element (a paragraph,
 * heading, or list item - all `ElementNode`s whose children are inline
 * content), merging adjacent runs with identical bold/italic formatting and
 * dropping zero-length ones. Shared by every block type above so there is
 * one definition of "how inline content becomes runs," never three
 * independently-drifting copies.
 */
function $exportRuns(element: ElementNode): RichTextRun[] {
  const raw: RichTextRun[] = [];
  for (const child of element.getChildren()) {
    if ($isTextNode(child)) {
      const text = child.getTextContent();
      if (text.length === 0) continue; // drop zero-length runs
      raw.push({ text, bold: child.hasFormat("bold"), italic: child.hasFormat("italic") });
      continue;
    }
    if ($isLineBreakNode(child)) {
      // Our schema has no inline line-break node - a soft line break inside
      // a block becomes a literal "\n" character within the surrounding
      // plain text, which `text: z.string()` already accommodates with no
      // schema change.
      raw.push({ text: "\n" });
      continue;
    }
    if ($isListNode(child)) {
      // A nested list inside a list item: our `RichTextListItem` has `runs`
      // only, no nested-block slot, and our toolbar never exposes an indent
      // command (no TabIndentationPlugin/keymap is registered), so our own
      // UI cannot create this. Handled defensively anyway, per "prevent/
      // disallow rather than silently persist lossy data": flatten the
      // nested list's own text into this run list as plain, unformatted
      // continuation text, so no information silently vanishes and nothing
      // invalid (a block nested inside a run) is ever emitted.
      const flattened = $flattenListToPlainText(child);
      if (flattened.length > 0) raw.push({ text: flattened });
      continue;
    }
    if ($isElementNode(child)) {
      // Any other unexpected element child (unreachable given the closed
      // node registration): flatten its text rather than drop it silently.
      const text = child.getTextContent();
      if (text.length > 0) raw.push({ text });
    }
  }
  return mergeAdjacentRuns(raw);
}

function $flattenListToPlainText(list: ListNode): string {
  const parts: string[] = [];
  for (const child of list.getChildren()) {
    if ($isListItemNode(child)) {
      parts.push(child.getTextContent());
    } else if ($isListNode(child)) {
      parts.push($flattenListToPlainText(child));
    }
  }
  return parts.filter((part) => part.length > 0).join(" ");
}

/**
 * Merges consecutive runs that carry identical bold/italic formatting into
 * one run, and omits the zero-length ones (both required by the task:
 * "merge adjacent text runs with identical formatting," "remove zero-length
 * runs"). Also normalizes `bold`/`italic` to be OMITTED when false (rather
 * than `bold: false`) - matching the leaner shape `sectionsToRichDoc`/
 * `plainContentToRichDoc` already emit, and keeping the exported document
 * deterministic/canonical so equivalent editor states never produce
 * different-looking documents merely from serialization noise (the task's
 * explicit "keep the exported document canonical/deterministic" and
 * `richTextDocsEquivalent`'s own no-op comparison depend on this).
 */
function mergeAdjacentRuns(runs: RichTextRun[]): RichTextRun[] {
  const merged: { text: string; bold: boolean; italic: boolean }[] = [];
  for (const run of runs) {
    if (run.text.length === 0) continue;
    const bold = Boolean(run.bold);
    const italic = Boolean(run.italic);
    const prev = merged[merged.length - 1];
    if (prev && prev.bold === bold && prev.italic === italic) {
      prev.text += run.text;
    } else {
      merged.push({ text: run.text, bold, italic });
    }
  }
  if (merged.length === 0) return [{ text: "" }];
  return merged.map((run) => ({
    text: run.text,
    ...(run.bold ? { bold: true } : {}),
    ...(run.italic ? { italic: true } : {}),
  }));
}

// ---------------------------------------------------------------------------
// AI-assisted script editing: Lexical RangeSelection -> canonical RichTextDoc
// selection coordinates
// ---------------------------------------------------------------------------

/**
 * TASK "AI-ASSISTED SCRIPT EDITING" / "EXTEND AI EDIT TO CONTINUOUS
 * MULTI-BLOCK SELECTIONS": the ONLY place in the codebase that translates a
 * real Lexical `RangeSelection` into the canonical `{start, end}`
 * block+offset coordinates the shared selection/replacement contract
 * (packages/shared's richText.ts - `extractRichTextSelection`/
 * `replaceRichTextSelection`, and the backend's `scriptEditSelectionSchema`)
 * is defined over. Lexical node keys are NEVER used as persisted/API
 * coordinates - this function exists specifically so nothing downstream of
 * it (Toolbar, the AI-edit flow, the backend) ever needs to know a Lexical
 * node key exists. Once this function returns a `valid` result, every
 * subsequent step - extracting the selected text for preview, splicing in
 * the AI's replacement - reuses the SAME shared `extractRichTextSelection`/
 * `replaceRichTextSelection` functions the backend uses, rather than a
 * second, independent selection algorithm living in frontend code.
 *
 * A selection may now start in one top-level block and end in a different
 * one, covering zero or more complete blocks in between - the anchor/focus
 * points are normalized here so the returned `selection.start` always
 * precedes `selection.end` in block-major order, regardless of which
 * direction the user actually dragged. EVERY block the selection touches
 * (its own start/end blocks and anything fully between them) must be a
 * `paragraph`/`heading` block - if even one is an unsupported type (e.g. a
 * list), this returns `unsupportedBlock` rather than silently approximating
 * or truncating the selection to the supported portion.
 *
 * Must run inside `editor.read()`/`editor.update()` (a `$`-prefixed
 * function, per Lexical's own convention).
 */
export type CanonicalSelectionResult =
  | { kind: "none" }
  | { kind: "collapsed" }
  | { kind: "unsupportedBlock" }
  | { kind: "valid"; selection: RichTextSelectionRange };

export function $getCanonicalSelectionRange(): CanonicalSelectionResult {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return { kind: "none" };
  if (selection.isCollapsed()) return { kind: "collapsed" };

  const anchorTop = $topLevelBlockOrNull(selection.anchor.getNode());
  const focusTop = $topLevelBlockOrNull(selection.focus.getNode());
  if (!anchorTop || !focusTop) return { kind: "none" };

  const topLevelChildren = $getRoot().getChildren();
  const anchorIndex = topLevelChildren.findIndex((child) => child.getKey() === anchorTop.getKey());
  const focusIndex = topLevelChildren.findIndex((child) => child.getKey() === focusTop.getKey());
  if (anchorIndex === -1 || focusIndex === -1) return { kind: "none" };

  const anchorOffset = $pointOffsetWithinBlock(anchorTop, selection.anchor);
  const focusOffset = $pointOffsetWithinBlock(focusTop, selection.focus);

  // Normalize anchor/focus into canonical start/end, regardless of drag
  // direction: the point with the smaller block index wins outright; for a
  // selection that stays within one block (the common case, unchanged from
  // before this task), the smaller OFFSET wins instead.
  let startIndex: number;
  let startOffset: number;
  let endIndex: number;
  let endOffset: number;
  if (anchorIndex < focusIndex || (anchorIndex === focusIndex && anchorOffset <= focusOffset)) {
    startIndex = anchorIndex;
    startOffset = anchorOffset;
    endIndex = focusIndex;
    endOffset = focusOffset;
  } else {
    startIndex = focusIndex;
    startOffset = focusOffset;
    endIndex = anchorIndex;
    endOffset = anchorOffset;
  }

  // Every block from startIndex to endIndex (inclusive) must be a
  // paragraph/heading block - the same MVP scope `extractRichTextSelection`
  // itself enforces server-side (list blocks remain unsupported, never
  // silently approximated). Only paragraph/heading blocks are the two
  // block types `$exportRuns` reads inline runs from identically.
  for (let index = startIndex; index <= endIndex; index++) {
    const block = topLevelChildren[index];
    if (!$isParagraphNode(block) && !$isHeadingNode(block)) return { kind: "unsupportedBlock" };
  }

  // A non-collapsed Lexical selection can still translate to an empty
  // canonical range in a rare degenerate case (e.g. both points resolving
  // to the same plain-text offset within the same block) - treat it the
  // same as a collapsed selection rather than emitting an invalid empty
  // range. This can only happen when start/end share one block index - two
  // different block indices are never an empty range.
  if (startIndex === endIndex && endOffset <= startOffset) return { kind: "collapsed" };

  return {
    kind: "valid",
    selection: { start: { blockIndex: startIndex, offset: startOffset }, end: { blockIndex: endIndex, offset: endOffset } },
  };
}

function $topLevelBlockOrNull(node: LexicalNode): ElementNode | null {
  if (node.getKey() === "root") return null;
  const topLevel = node.getTopLevelElementOrThrow();
  // SCRIPT_EDITOR_NODES (nodes.ts) never registers any DecoratorNode, so a
  // real top-level node is always an ElementNode in practice - this guard
  // only narrows the type `getTopLevelElementOrThrow()`'s own broader
  // signature otherwise returns.
  return $isElementNode(topLevel) ? topLevel : null;
}

/**
 * The character offset `point` resolves to within `block`'s own plain-text
 * representation - i.e. the SAME text a RichTextDoc exported from this
 * block would contain (see `$exportRuns` above: TextNode content, a
 * LineBreakNode as one "\n" character, any other inline element's own text
 * as a defensive fallback). Walks `block`'s inline children summing their
 * text lengths up to `point`'s own node/offset, so this is always computed
 * against the exact same traversal `$exportRuns`/`$exportRichTextDoc` uses -
 * never a separately-maintained second definition of "this block's text."
 *
 * Handles both Lexical point types: a `"text"` point resolves directly
 * against the identified TextNode; an `"element"` point's `offset` is a
 * CHILD INDEX within the block (per Lexical's own point semantics), used
 * when a selection boundary sits at a block/element edge rather than inside
 * a specific text node (e.g. a user selecting with triple-click, or a
 * screen-reader-driven selection).
 */
function $pointOffsetWithinBlock(block: ElementNode, point: PointType): number {
  if (point.type === "text") {
    const targetKey = point.getNode().getKey();
    let total = 0;
    for (const child of block.getChildren()) {
      if (child.getKey() === targetKey) {
        return total + point.offset;
      }
      total += $inlineTextLength(child);
    }
    // The point's node was not found among this block's own children
    // (should not happen for a point already confirmed to resolve its
    // top-level element to this exact block) - fall back to the end of the
    // block's text rather than guessing a mid-text offset.
    return total;
  }
  // "element" point: offset is a child index, not a character offset.
  const children = block.getChildren();
  let total = 0;
  for (let i = 0; i < Math.min(point.offset, children.length); i++) {
    total += $inlineTextLength(children[i]);
  }
  return total;
}

function $inlineTextLength(node: LexicalNode): number {
  if ($isLineBreakNode(node)) return 1; // exported as one literal "\n" character - see $exportRuns.
  return node.getTextContent().length;
}
