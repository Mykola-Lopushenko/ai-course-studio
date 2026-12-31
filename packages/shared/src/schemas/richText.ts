import { z } from "zod";

/**
 * TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT": the
 * small, CLOSED structured representation for the Script editor's
 * formatting - exactly the five capabilities the spec allows (bold, italic,
 * heading, bulleted list, numbered list) and nothing else. No font/color/
 * underline/alignment/link - those simply have no node/mark in this schema,
 * so they can never round-trip through it even if some future UI tried.
 *
 * `.strict()` on every object (and the discriminated union below) means an
 * unrecognized key or an unrecognized `type` value fails validation rather
 * than being silently accepted - the explicit "closed shared schema, reject
 * unsupported node/block/mark types" requirement. This is pure structured
 * JSON - never Markdown, never HTML, never a third-party editor's own
 * internal document format.
 */
export const richTextRunSchema = z
  .object({
    text: z.string(),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
  })
  .strict();
export type RichTextRun = z.infer<typeof richTextRunSchema>;

const richTextParagraphBlockSchema = z
  .object({
    type: z.literal("paragraph"),
    runs: z.array(richTextRunSchema).min(1),
  })
  .strict();

const richTextHeadingBlockSchema = z
  .object({
    type: z.literal("heading"),
    runs: z.array(richTextRunSchema).min(1),
  })
  .strict();

const richTextListItemSchema = z
  .object({
    runs: z.array(richTextRunSchema).min(1),
  })
  .strict();
export type RichTextListItem = z.infer<typeof richTextListItemSchema>;

const richTextBulletedListBlockSchema = z
  .object({
    type: z.literal("bulletedList"),
    items: z.array(richTextListItemSchema).min(1),
  })
  .strict();

const richTextNumberedListBlockSchema = z
  .object({
    type: z.literal("numberedList"),
    items: z.array(richTextListItemSchema).min(1),
  })
  .strict();

export const richTextBlockSchema = z.discriminatedUnion("type", [
  richTextParagraphBlockSchema,
  richTextHeadingBlockSchema,
  richTextBulletedListBlockSchema,
  richTextNumberedListBlockSchema,
]);
export type RichTextBlock = z.infer<typeof richTextBlockSchema>;

export const richTextDocSchema = z
  .object({
    blocks: z.array(richTextBlockSchema),
  })
  .strict();
export type RichTextDoc = z.infer<typeof richTextDocSchema>;

/** Plain-text content of one block's runs/items, with NO formatting markers
 * of any kind (no `**`, no `<b>`, no JSON) - just the visible characters,
 * concatenated in order. */
function runsToPlainText(runs: RichTextRun[]): string {
  return runs.map((run) => run.text).join("");
}

/**
 * The plain-text contribution of one block toward derived narration content,
 * or `null` for a block that contributes NONE (headings - see below).
 *
 * Headings are deliberately EXCLUDED from narration text, mirroring the
 * existing, already-established convention in scripts.service.ts's
 * `deriveContentFromSections`: "Headings are deliberately NOT injected into
 * this derived text... duplicating it into `content` would just reintroduce
 * a smaller version of the exact duplication problem." A rich-text heading
 * block is the structural equivalent of a `ScriptSection.heading` - a label
 * for the editor/read view, never something Narration should speak. This is
 * also what makes `sectionsToRichDoc` -> `richDocToPlainText` reproduce
 * `deriveContentFromSections` byte-for-byte when nothing has been edited
 * (see that function's own doc comment) - the exact invariant a true no-op
 * save (open Edit, change nothing, Save) depends on.
 */
function blockPlainText(block: RichTextBlock): string | null {
  switch (block.type) {
    case "heading":
      return null;
    case "paragraph":
      return runsToPlainText(block.runs);
    case "bulletedList":
    case "numberedList":
      return block.items.map((item) => runsToPlainText(item.runs)).join("\n");
  }
}

/**
 * Deterministically derives CLEAN narration text from a rich-text document -
 * the one function the backend trusts to turn a submitted structured
 * document into the persisted, flattened `ScriptVersion.content` (never a
 * separately-submitted content string - see editScriptVersion in
 * scripts.service.ts). It never emits `**`/`_`/`#` (Markdown), never emits
 * `<b>`/`<p>` (HTML), and never emits this schema's own JSON - only the
 * visible text, exactly what Narration should eventually receive.
 *
 * Non-heading blocks are trimmed and joined with a blank line between them -
 * the same "natural paragraph break" separator `deriveContentFromSections`
 * already uses for AI-generated sections, so a rich-text document built
 * from sections via `sectionsToRichDoc` below round-trips back to the exact
 * same derived content as `deriveContentFromSections` would produce
 * directly, as long as it hasn't actually been edited.
 */
export function richDocToPlainText(doc: RichTextDoc): string {
  return doc.blocks
    .map(blockPlainText)
    .filter((text): text is string => text !== null)
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .join("\n\n");
}

/**
 * TASK requirement ("IMPORTANT REFINEMENT TO THE AUDIT PLAN"): deterministic
 * derivation of an INITIAL rich-text document from a ScriptVersion's
 * existing structured `sections` - each section's `heading` becomes a
 * heading block, and its `content` becomes one or more paragraph blocks
 * (split on blank lines, preserving order) - so AI-generated section
 * headings remain recognizable as headings the moment the user opens Edit,
 * rather than flattening into indistinguishable paragraph text. This is
 * editing/rendering-compatibility scaffolding only - it is never written
 * back into `ScriptVersion.sections` itself (sections semantics are
 * unchanged - see this module's own callers).
 */
export function sectionsToRichDoc(sections: { heading: string; content: string }[]): RichTextDoc {
  const blocks: RichTextBlock[] = [];
  for (const section of sections) {
    blocks.push({ type: "heading", runs: [{ text: section.heading }] });
    const paragraphs = section.content
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (paragraphs.length === 0) {
      blocks.push({ type: "paragraph", runs: [{ text: "" }] });
    } else {
      for (const paragraph of paragraphs) {
        blocks.push({ type: "paragraph", runs: [{ text: paragraph }] });
      }
    }
  }
  return { blocks };
}

/**
 * Fallback tier 3 of the editor-initialization priority: a manually-edited
 * (or otherwise section-less) ScriptVersion has no AI structure to recover
 * headings from, so its flat `content` becomes one paragraph block per
 * blank-line-separated chunk - no formatting is invented (no bold/italic/
 * heading/list), exactly as the task requires.
 */
export function plainContentToRichDoc(content: string): RichTextDoc {
  const paragraphs = content
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (paragraphs.length === 0) {
    return { blocks: [{ type: "paragraph", runs: [{ text: "" }] }] };
  }
  return { blocks: paragraphs.map((text) => ({ type: "paragraph" as const, runs: [{ text }] })) };
}

/**
 * The single, shared "what rich-text document does this ScriptVersion
 * effectively have right now" resolver - the exact 3-tier priority the task
 * spec requires for editor initialization:
 *
 *   1. an explicitly stored `richText` document wins outright;
 *   2. otherwise, non-empty `sections` are deterministically converted
 *      (`sectionsToRichDoc`) so AI-generated headings are recoverable;
 *   3. otherwise, the flat `content` string is wrapped in plain paragraph
 *      blocks only.
 *
 * Used identically on the frontend (to seed the editor when "Edit script"
 * is opened) and on the backend (scripts.service.ts's no-op/meaningful-edit
 * guard, comparing the PREVIOUS version's effective document against the
 * submitted candidate's) - exactly so there is never a second, independently
 * drifting definition of "this version's current formatting."
 */
export function resolveEffectiveRichTextDoc(shape: {
  richText?: RichTextDoc | null;
  sections: { heading: string; content: string }[];
  content: string;
}): RichTextDoc {
  if (shape.richText) return shape.richText;
  if (shape.sections.length > 0) return sectionsToRichDoc(shape.sections);
  return plainContentToRichDoc(shape.content);
}

/**
 * Normalizes a rich-text document for EQUALITY COMPARISON only (never for
 * persistence - the persisted document is whatever was actually submitted,
 * unmodified beyond schema validation): every run's optional `bold`/
 * `italic` defaults to an explicit `false`, so `{text: "x"}` and
 * `{text: "x", bold: false}` - which mean exactly the same thing - compare
 * equal instead of differing merely on whether the key was present. This is
 * the rich-text analogue of script.ts's `normalizeSectionsForComparison` -
 * same reasoning, same reason it exists (serialization noise must never look
 * like a meaningful difference).
 */
export function canonicalizeRichTextDoc(doc: RichTextDoc): RichTextDoc {
  const canonicalRun = (run: RichTextRun): RichTextRun => ({
    text: run.text,
    bold: run.bold ?? false,
    italic: run.italic ?? false,
  });
  return {
    blocks: doc.blocks.map((block): RichTextBlock => {
      if (block.type === "bulletedList" || block.type === "numberedList") {
        return { type: block.type, items: block.items.map((item) => ({ runs: item.runs.map(canonicalRun) })) };
      }
      return { type: block.type, runs: block.runs.map(canonicalRun) };
    }),
  };
}

/**
 * Deterministic, structural equality between two rich-text documents, after
 * canonicalization - the comparison scripts.service.ts's no-op/meaningful-
 * edit guard uses to decide whether a manual edit is formatting-only-but-
 * still-meaningful, genuinely unchanged, or a real content change. Plain
 * JSON-serialization comparison of the canonicalized shapes, same approach
 * (and same reasoning) as `isScriptContentMeaningfullyEquivalent` in
 * script.ts uses for sections/sourceReferences.
 */
export function richTextDocsEquivalent(a: RichTextDoc, b: RichTextDoc): boolean {
  return JSON.stringify(canonicalizeRichTextDoc(a)) === JSON.stringify(canonicalizeRichTextDoc(b));
}

/**
 * Whether a rich-text document has ANY visible text anywhere - including
 * inside heading blocks. This is deliberately different from asking whether
 * `richDocToPlainText(doc)` is non-empty: that derivation EXCLUDES heading
 * text by design (see `blockPlainText` above), so a document consisting
 * solely of a heading (e.g. the user just converted their one body line to
 * a Heading) legitimately derives to an empty narration string even though
 * the user has plainly typed visible content. "Is there anything to save"
 * and "is there anything to narrate" are two different questions - this
 * answers the first one, and is what both the Script-editor's Save-button
 * guard and `editScriptInputSchema`'s emptiness check use, so a line that is
 * entirely heading(s) is never mistaken for a blanked-out script.
 */
export function richDocHasVisibleText(doc: RichTextDoc): boolean {
  return doc.blocks.some((block) => {
    if (block.type === "bulletedList" || block.type === "numberedList") {
      return block.items.some((item) => item.runs.some((run) => run.text.trim().length > 0));
    }
    return block.runs.some((run) => run.text.trim().length > 0);
  });
}

// ---------------------------------------------------------------------------
// TASK "AI-ASSISTED SCRIPT EDITING": selection/extraction/replacement.
// ---------------------------------------------------------------------------

/**
 * TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS": a selection is
 * now a CANONICAL START POINT and END POINT, each a block index plus a
 * character offset into that block's own deterministic "address text" (see
 * `richTextBlockAddressText` below) - a continuous range that may start in
 * one block and end in a different one, covering every block in between in
 * full. A single-block selection is simply the case where
 * `start.blockIndex === end.blockIndex`, so nothing about the single-block
 * behavior this replaces actually changes - only the shape of its JSON
 * ("blockIndex/start/end" -> "start:{blockIndex,offset}/end:{...}") and the
 * added ability for `start.blockIndex` and `end.blockIndex` to differ.
 *
 * This is deliberately NOT a Lexical selection/node-key - it is computed
 * once, from the exact `RichTextDoc` being submitted, and round-trips
 * through the API as plain JSON. Framework-agnostic on purpose: both the
 * backend (extracting what to send the AI provider) and the frontend
 * (capturing the selection, and later merging the AI's reply back in) need
 * the identical definition of "what does this range mean" - defining it once
 * here is what keeps those two sides from ever drifting apart.
 *
 * The CALLER (the frontend's `$getCanonicalSelectionRange` adapter) is
 * responsible for normalizing a reverse-dragged Lexical selection so `start`
 * always precedes `end` (`start.blockIndex < end.blockIndex`, or equal
 * `blockIndex`s with `start.offset < end.offset`) before this range is ever
 * constructed - every function below assumes that ordering and does not
 * re-normalize it.
 *
 * No backward-compatibility shim for the old flat `{blockIndex, start, end}`
 * shape: this selection is never persisted past one quote -> job -> Apply
 * cycle (it lives only in `GenerationQuote.costDriversJson`/
 * `GenerationJob.inputSnapshot`/`resultPayloadJson`, all short-lived,
 * never read back after that cycle completes), so there is no stored data
 * anywhere that depends on the old shape.
 */
export interface RichTextSelectionPoint {
  blockIndex: number;
  offset: number;
}

export interface RichTextSelectionRange {
  start: RichTextSelectionPoint;
  end: RichTextSelectionPoint;
}

/**
 * The literal address text of one block, used ONLY for selection offset
 * addressing - deliberately distinct from `blockPlainText` above, which
 * exists for narration DERIVATION and intentionally excludes heading text.
 * A user can select text inside a heading block, so addressing must include
 * it. For a list block, items are joined by "\n" - the same joiner
 * `blockPlainText` already uses for list narration, so there is only ever
 * one convention for "how do a list block's items concatenate into text",
 * not two.
 */
export function richTextBlockAddressText(block: RichTextBlock): string {
  if (block.type === "bulletedList" || block.type === "numberedList") {
    return block.items.map((item) => runsToPlainText(item.runs)).join("\n");
  }
  return runsToPlainText(block.runs);
}

export type ExtractSelectionResult = { ok: true; text: string } | { ok: false; reason: string };

const CROSS_BLOCK_UNSUPPORTED_REASON =
  "AI editing is only supported for a continuous selection across paragraph/heading blocks";

/**
 * Validates a `RichTextSelectionRange` against the document it claims to
 * address, and - only if valid - deterministically extracts the selected
 * text. A single function for both, rather than a separate "is this valid"
 * check plus a separate "now get the text" call, so there is exactly one
 * place that defines what makes a selection valid (every block in range
 * exists and is a supported type, offsets are in range, the range is
 * non-empty) and the Zod schema below reuses this same function rather than
 * re-implementing the same checks.
 *
 * TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS" scope: a
 * selection may now span `start.blockIndex` through `end.blockIndex`
 * inclusive (equal for the single-block case, which behaves exactly as
 * before) - but EVERY block in that span must be a `paragraph`/`heading`
 * block. List blocks remain out of scope entirely, for the same reason as
 * before: a list block's items are structurally nested (multiple
 * independently-formatted runs collections joined by a non-splittable
 * "\n"), so "replace an ambiguous span that may cross list items" is exactly
 * the kind of ambiguous structural merge this feature avoids. A selection
 * touching even one list block anywhere in its span is rejected with a
 * clear reason rather than attempted - never silently approximated.
 *
 * Multi-block extraction joins each block's own address text with a literal
 * "\n" so the AI provider can tell the blocks were originally separate
 * paragraphs (see `replaceRichTextSelection`'s doc comment for the mirror-
 * image rule on the way back in).
 */
export function extractRichTextSelection(doc: RichTextDoc, selection: RichTextSelectionRange): ExtractSelectionResult {
  const { start, end } = selection;
  if (
    !Number.isInteger(start.blockIndex) ||
    !Number.isInteger(start.offset) ||
    !Number.isInteger(end.blockIndex) ||
    !Number.isInteger(end.offset)
  ) {
    return { ok: false, reason: "Selection coordinates must be integers" };
  }
  if (start.blockIndex < 0 || end.blockIndex < 0 || start.offset < 0 || end.offset < 0) {
    return { ok: false, reason: "Selection coordinates must be non-negative" };
  }
  if (start.blockIndex > end.blockIndex || (start.blockIndex === end.blockIndex && start.offset >= end.offset)) {
    return { ok: false, reason: "Selection must be non-empty, with its start preceding its end" };
  }

  const blocks: RichTextBlock[] = [];
  for (let index = start.blockIndex; index <= end.blockIndex; index++) {
    const block = doc.blocks[index];
    if (!block) {
      return { ok: false, reason: "Selected block does not exist in the submitted document" };
    }
    if (block.type === "bulletedList" || block.type === "numberedList") {
      return { ok: false, reason: CROSS_BLOCK_UNSUPPORTED_REASON };
    }
    blocks.push(block);
  }

  const firstText = richTextBlockAddressText(blocks[0]);
  const lastText = richTextBlockAddressText(blocks[blocks.length - 1]);
  if (start.offset > firstText.length) {
    return { ok: false, reason: "Selection start offset is not valid for its block" };
  }
  if (end.offset > lastText.length) {
    return { ok: false, reason: "Selection end offset is not valid for its block" };
  }

  if (blocks.length === 1) {
    return { ok: true, text: firstText.slice(start.offset, end.offset) };
  }
  const middleText = blocks.slice(1, -1).map(richTextBlockAddressText);
  const parts = [firstText.slice(start.offset), ...middleText, lastText.slice(0, end.offset)];
  return { ok: true, text: parts.join("\n") };
}

/**
 * The run (and its formatting) that a given offset into a block's address
 * text falls within, per the explicit MVP tie-break rule: an offset that
 * lands EXACTLY on a run boundary belongs to the FOLLOWING run. `runs` is
 * assumed non-empty (every block's `runs` is schema-required `.min(1)`).
 */
function formattingAtOffset(runs: RichTextRun[], offset: number): { bold: boolean; italic: boolean } {
  let cumulative = 0;
  for (const run of runs) {
    const runLength = run.text.length;
    if (offset < cumulative + runLength) {
      return { bold: Boolean(run.bold), italic: Boolean(run.italic) };
    }
    cumulative += runLength;
  }
  const last = runs[runs.length - 1];
  return { bold: Boolean(last.bold), italic: Boolean(last.italic) };
}

/**
 * The portion of `runs` strictly before character `offset`, with each run's
 * own original formatting preserved - a run straddling `offset` keeps only
 * its surviving (leading) slice. Used for the UNCHANGED prefix of the
 * selection's start block.
 */
function runsBefore(runs: RichTextRun[], offset: number): RichTextRun[] {
  const out: RichTextRun[] = [];
  let cumulative = 0;
  for (const run of runs) {
    const runStart = cumulative;
    const runEnd = cumulative + run.text.length;
    cumulative = runEnd;
    const sliceEnd = Math.min(runEnd, offset);
    if (sliceEnd > runStart) {
      out.push({ text: run.text.slice(0, sliceEnd - runStart), bold: run.bold, italic: run.italic });
    }
  }
  return out;
}

/**
 * The mirror image of `runsBefore`: the portion of `runs` strictly after
 * character `offset`, with each run's own original formatting preserved.
 * Used for the UNCHANGED suffix of the selection's end block.
 */
function runsAfter(runs: RichTextRun[], offset: number): RichTextRun[] {
  const out: RichTextRun[] = [];
  let cumulative = 0;
  for (const run of runs) {
    const runStart = cumulative;
    const runEnd = cumulative + run.text.length;
    cumulative = runEnd;
    const sliceStart = Math.max(runStart, offset);
    if (sliceStart < runEnd) {
      out.push({ text: run.text.slice(sliceStart - runStart), bold: run.bold, italic: run.italic });
    }
  }
  return out;
}

/**
 * Merges adjacent runs with identical bold/italic formatting and omits
 * zero-length ones - the same normalization convention
 * `richTextEditor/adapter.ts`'s (frontend-only) `mergeAdjacentRuns` already
 * applies to Lexical's own export path, reimplemented here independently so
 * this framework-agnostic module never imports anything Lexical-related.
 * Exported so both this module's own `replaceRichTextSelection` and any
 * caller needing the identical normalization can reuse one definition
 * rather than two independently-drifting ones.
 */
export function mergeEquivalentRichTextRuns(runs: RichTextRun[]): RichTextRun[] {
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

export type ReplaceSelectionResult = { ok: true; doc: RichTextDoc } | { ok: false; reason: string };

/**
 * Deterministically replaces the text addressed by `selection` with
 * `replacementText`, which may itself span multiple blocks
 * (`selection.start.blockIndex !== selection.end.blockIndex`) - the
 * single-block case (equal indices) behaves exactly as before this task.
 *
 * Formatting-inheritance rule (unchanged, now stated for the general case):
 * the FIRST resulting block's own replacement text inherits the formatting
 * at the START of the selection (`formattingAtOffset`, with its existing
 * "exactly on a boundary -> the following run" tie-break) - the same rule
 * as the single-block case, just always anchored to `selection.start`
 * regardless of how many blocks the selection spans. Every block OTHER than
 * the selected span, and every character outside `[start, end)`, is
 * returned byte-for-byte unchanged (including its original block type).
 *
 * Multi-block replacement-text rule (new, deterministic, documented in
 * tests): `replacementText` is split on literal "\n" characters into
 * `parts`.
 *   - `parts.length === 1` (no embedded newline): the ENTIRE selected span
 *     collapses into exactly ONE resulting block, carrying the start
 *     block's own unchanged prefix, the replacement (inheriting the start
 *     selection's formatting), and the end block's own unchanged suffix.
 *     The resulting block's type is the START block's type - "preserve the
 *     original type/formatting context for the first replacement position."
 *     This also covers true multi-block selections whose replacement text
 *     happens to contain no newline: e.g. a paragraph->heading selection
 *     collapses to one block of the paragraph's (start's) type.
 *   - `parts.length > 1` (the AI's replacement itself reads as several
 *     paragraphs): `parts[0]` joins the start block's prefix (as above,
 *     same type/formatting inheritance); `parts[1..length-2]` each become a
 *     brand-new, plain, UNFORMATTED `paragraph` block - the same convention
 *     `plainContentToRichDoc`/`sectionsToRichDoc` already use for
 *     AI/derived multi-paragraph text, reused here rather than inventing a
 *     second one; `parts[length-1]` joins the end block's unchanged suffix,
 *     and that final resulting block keeps the END block's own original
 *     type, so an untouched trailing suffix never silently changes the kind
 *     of block it belongs to.
 *
 * Claude is never involved in turning this into blocks - it only ever
 * supplies `replacementText` as plain text (see scriptEdit.ts's
 * `scriptEditAiOutputSchema`); this function is what turns that plain text
 * back into a valid, formatted `RichTextDoc`.
 */
export function replaceRichTextSelection(
  doc: RichTextDoc,
  selection: RichTextSelectionRange,
  replacementText: string,
): ReplaceSelectionResult {
  const extracted = extractRichTextSelection(doc, selection);
  if (!extracted.ok) return { ok: false, reason: extracted.reason };

  const { start, end } = selection;
  const startBlockRaw = doc.blocks[start.blockIndex];
  const endBlockRaw = doc.blocks[end.blockIndex];
  if (
    startBlockRaw.type === "bulletedList" ||
    startBlockRaw.type === "numberedList" ||
    endBlockRaw.type === "bulletedList" ||
    endBlockRaw.type === "numberedList"
  ) {
    // Unreachable - extractRichTextSelection already rejects any list block
    // anywhere in the selected span - but keeps this function's own return
    // type honest without a cast.
    return { ok: false, reason: CROSS_BLOCK_UNSUPPORTED_REASON };
  }
  // Narrowed by the guard above: both are "paragraph" | "heading", so
  // `.runs`/`.type` are safe to use directly below.
  const startBlock = startBlockRaw;
  const endBlock = endBlockRaw;

  const replacementFormat = formattingAtOffset(startBlock.runs, start.offset);
  const prefixRuns = runsBefore(startBlock.runs, start.offset);
  const suffixRuns = runsAfter(endBlock.runs, end.offset);
  const parts = replacementText.split("\n");

  const resultBlocks: RichTextBlock[] = [];
  if (parts.length === 1) {
    resultBlocks.push({
      type: startBlock.type,
      runs: mergeEquivalentRichTextRuns([
        ...prefixRuns,
        { text: parts[0], bold: replacementFormat.bold, italic: replacementFormat.italic },
        ...suffixRuns,
      ]),
    });
  } else {
    resultBlocks.push({
      type: startBlock.type,
      runs: mergeEquivalentRichTextRuns([
        ...prefixRuns,
        { text: parts[0], bold: replacementFormat.bold, italic: replacementFormat.italic },
      ]),
    });
    for (let index = 1; index < parts.length - 1; index++) {
      resultBlocks.push({ type: "paragraph", runs: mergeEquivalentRichTextRuns([{ text: parts[index] }]) });
    }
    resultBlocks.push({
      type: endBlock.type,
      runs: mergeEquivalentRichTextRuns([{ text: parts[parts.length - 1] }, ...suffixRuns]),
    });
  }

  const newBlocks: RichTextBlock[] = [
    ...doc.blocks.slice(0, start.blockIndex),
    ...resultBlocks,
    ...doc.blocks.slice(end.blockIndex + 1),
  ];
  return { ok: true, doc: { blocks: newBlocks } };
}
