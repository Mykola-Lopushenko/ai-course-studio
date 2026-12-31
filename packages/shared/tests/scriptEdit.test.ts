import { describe, expect, it } from "vitest";
import {
  scriptEditCommandSchema,
  scriptEditSelectionSchema,
  scriptEditRequestInputSchema,
  scriptEditAiOutputSchema,
  scriptEditProposalSchema,
} from "../src/schemas/scriptEdit";
import {
  extractRichTextSelection,
  replaceRichTextSelection,
  mergeEquivalentRichTextRuns,
  richTextDocsEquivalent,
} from "../src/schemas/richText";
import type { RichTextDoc } from "../src/schemas/richText";

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": unit coverage for the new, shared,
 * framework-agnostic contract this feature is built on - the selection/
 * input schemas (scriptEdit.ts) and the pure extraction/replacement
 * functions (richText.ts's extractRichTextSelection/replaceRichTextSelection)
 * both the backend (extraction only) and the future frontend adapter
 * (extraction + replacement) share. This file does not touch the database,
 * any provider, or any HTTP layer - see apps/backend/tests/scriptEdit.test.ts
 * and apps/backend/tests/generation.worker.scriptEdit.test.ts for the
 * server-side data-flow and worker-persistence coverage.
 */

function doc(blocks: RichTextDoc["blocks"]): RichTextDoc {
  return { blocks };
}

const PARAGRAPH = (text: string, format: Record<string, unknown> = {}) =>
  ({
    type: "paragraph" as const,
    runs: [{ text, ...format }],
  });

describe("scriptEditCommandSchema", () => {
  it("accepts every documented command", () => {
    for (const command of ["make_simpler", "make_more_detailed", "add_example", "shorten", "custom"]) {
      expect(scriptEditCommandSchema.safeParse(command).success).toBe(true);
    }
  });

  it("rejects an unknown command", () => {
    expect(scriptEditCommandSchema.safeParse("rewrite_everything").success).toBe(false);
  });
});

describe("scriptEditSelectionSchema", () => {
  it("accepts a well-formed non-empty single-block selection", () => {
    const result = scriptEditSelectionSchema.safeParse({
      start: { blockIndex: 0, offset: 2 },
      end: { blockIndex: 0, offset: 8 },
    });
    expect(result.success).toBe(true);
  });

  it("accepts a well-formed continuous multi-block selection (start.blockIndex < end.blockIndex)", () => {
    const result = scriptEditSelectionSchema.safeParse({
      start: { blockIndex: 0, offset: 2 },
      end: { blockIndex: 2, offset: 4 },
    });
    expect(result.success).toBe(true);
  });

  it("rejects an empty selection (same block, end.offset === start.offset)", () => {
    const result = scriptEditSelectionSchema.safeParse({
      start: { blockIndex: 0, offset: 4 },
      end: { blockIndex: 0, offset: 4 },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an inverted same-block selection (end.offset < start.offset)", () => {
    const result = scriptEditSelectionSchema.safeParse({
      start: { blockIndex: 0, offset: 8 },
      end: { blockIndex: 0, offset: 2 },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an inverted cross-block selection (end.blockIndex < start.blockIndex), even if offsets alone would look ordered", () => {
    const result = scriptEditSelectionSchema.safeParse({
      start: { blockIndex: 2, offset: 0 },
      end: { blockIndex: 0, offset: 5 },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a negative blockIndex/offset on either point", () => {
    expect(
      scriptEditSelectionSchema.safeParse({ start: { blockIndex: -1, offset: 0 }, end: { blockIndex: 0, offset: 1 } })
        .success,
    ).toBe(false);
    expect(
      scriptEditSelectionSchema.safeParse({ start: { blockIndex: 0, offset: -1 }, end: { blockIndex: 0, offset: 1 } })
        .success,
    ).toBe(false);
  });

  it("rejects extra/unknown fields (e.g. a Lexical node key) - no node-key based selection", () => {
    const result = scriptEditSelectionSchema.safeParse({
      start: { blockIndex: 0, offset: 0 },
      end: { blockIndex: 0, offset: 1 },
      nodeKey: "abc123",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a point missing its own offset/blockIndex", () => {
    const result = scriptEditSelectionSchema.safeParse({
      start: { blockIndex: 0 },
      end: { blockIndex: 0, offset: 1 },
    });
    expect(result.success).toBe(false);
  });
});

describe("scriptEditRequestInputSchema", () => {
  const workingDoc = doc([PARAGRAPH("Hello there, world."), PARAGRAPH("A second block.")]);

  const base = {
    lessonId: "lesson-1",
    baseScriptVersionId: "version-1",
    workingDoc,
    selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } },
    command: "make_simpler" as const,
  };

  it("accepts a valid request with a non-custom command and no instructions", () => {
    const result = scriptEditRequestInputSchema.safeParse(base);
    expect(result.success).toBe(true);
  });

  it("accepts a valid request whose selection spans both blocks of the submitted workingDoc", () => {
    const result = scriptEditRequestInputSchema.safeParse({
      ...base,
      selection: { start: { blockIndex: 0, offset: 6 }, end: { blockIndex: 1, offset: 8 } },
    });
    expect(result.success).toBe(true);
  });

  it("requires a non-empty custom instruction when command is 'custom'", () => {
    const missing = scriptEditRequestInputSchema.safeParse({ ...base, command: "custom" });
    expect(missing.success).toBe(false);

    const blank = scriptEditRequestInputSchema.safeParse({ ...base, command: "custom", instructions: "   " });
    expect(blank.success).toBe(false);

    const present = scriptEditRequestInputSchema.safeParse({
      ...base,
      command: "custom",
      instructions: "Make it funnier",
    });
    expect(present.success).toBe(true);
  });

  it("rejects a selection with out-of-range offsets against the submitted workingDoc", () => {
    const result = scriptEditRequestInputSchema.safeParse({
      ...base,
      selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 999 } },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a selection whose end.blockIndex does not exist in the submitted workingDoc", () => {
    const result = scriptEditRequestInputSchema.safeParse({
      ...base,
      selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 5, offset: 1 } },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an empty selection even if blockIndex/offsets would otherwise be in range", () => {
    const result = scriptEditRequestInputSchema.safeParse({
      ...base,
      selection: { start: { blockIndex: 0, offset: 3 }, end: { blockIndex: 0, offset: 3 } },
    });
    expect(result.success).toBe(false);
  });
});

describe("scriptEditAiOutputSchema (narrow structured AI output contract)", () => {
  it("accepts a bare { replacementText } payload", () => {
    expect(scriptEditAiOutputSchema.safeParse({ replacementText: "new text" }).success).toBe(true);
  });

  it("rejects output shaped like the whole-script AI contract (sections/lessonTitle/objectives)", () => {
    const fullScriptShaped = {
      lessonTitle: "Intro",
      objectives: ["Learn X"],
      sections: [{ heading: "Intro", content: "..." }],
    };
    expect(scriptEditAiOutputSchema.safeParse(fullScriptShaped).success).toBe(false);
  });

  it("rejects output carrying Lexical nodes/RichTextDoc blocks instead of plain text", () => {
    const result = scriptEditAiOutputSchema.safeParse({
      replacementText: { blocks: [] },
    });
    expect(result.success).toBe(false);
  });

  it("rejects extra, unexpected fields on an otherwise-valid payload", () => {
    const result = scriptEditAiOutputSchema.safeParse({
      replacementText: "new text",
      formatting: { bold: true },
    });
    expect(result.success).toBe(false);
  });
});

describe("scriptEditProposalSchema", () => {
  it("accepts a well-formed proposal", () => {
    const result = scriptEditProposalSchema.safeParse({
      baseScriptVersionId: "version-1",
      selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } },
      replacementText: "Hi",
    });
    expect(result.success).toBe(true);
  });

  it("accepts a well-formed proposal whose selection spans multiple blocks", () => {
    const result = scriptEditProposalSchema.safeParse({
      baseScriptVersionId: "version-1",
      selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 2, offset: 5 } },
      replacementText: "Hi",
    });
    expect(result.success).toBe(true);
  });

  it("rejects a proposal missing baseScriptVersionId", () => {
    const result = scriptEditProposalSchema.safeParse({
      selection: { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } },
      replacementText: "Hi",
    });
    expect(result.success).toBe(false);
  });
});

/** Shorthand for the new canonical selection shape, used throughout this
 * file's extraction/replacement tests. */
function range(startBlockIndex: number, startOffset: number, endBlockIndex: number, endOffset: number) {
  return { start: { blockIndex: startBlockIndex, offset: startOffset }, end: { blockIndex: endBlockIndex, offset: endOffset } };
}

describe("extractRichTextSelection", () => {
  it("extracts the exact substring for a single-run selection", () => {
    const d = doc([PARAGRAPH("Hello there, world.")]);
    const result = extractRichTextSelection(d, range(0, 0, 0, 5));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toBe("Hello");
  });

  it("extracts across multiple runs within one block", () => {
    const d = doc([
      { type: "paragraph", runs: [{ text: "Hello " }, { text: "there", bold: true }, { text: ", world." }] },
    ]);
    const result = extractRichTextSelection(d, range(0, 6, 0, 11));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toBe("there");
  });

  it("rejects an out-of-range offset within a single block", () => {
    const d = doc([PARAGRAPH("Only block.")]);
    const result = extractRichTextSelection(d, range(0, 0, 0, 5000));
    expect(result.ok).toBe(false);
  });

  it("rejects a block index that does not exist", () => {
    const d = doc([PARAGRAPH("Only block.")]);
    const result = extractRichTextSelection(d, range(3, 0, 3, 1));
    expect(result.ok).toBe(false);
  });

  it("rejects a list block (out of scope for the selection/replacement feature)", () => {
    const d = doc([
      { type: "bulletedList", items: [{ runs: [{ text: "Item one" }] }] } as unknown as RichTextDoc["blocks"][number],
    ]);
    const result = extractRichTextSelection(d, range(0, 0, 0, 4));
    expect(result.ok).toBe(false);
  });

  // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS" - items 1, 3,
  // 4, 5, 7 of the requested test matrix.
  describe("cross-block selections", () => {
    it("[1] extracts across two adjacent paragraphs, joined with a newline, preserving paragraph boundaries", () => {
      const d = doc([PARAGRAPH("First paragraph text"), PARAGRAPH("Second paragraph text")]);
      // "raph text" (end of block 0) + "Second" (start of block 1).
      const result = extractRichTextSelection(d, range(0, 11, 1, 6));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.text).toBe("raph text\nSecond");
    });

    it("[3][7] extracts across three blocks with a fully-selected, complete middle block", () => {
      const d = doc([PARAGRAPH("First paragraph text"), PARAGRAPH("Second paragraph text"), PARAGRAPH("Third paragraph text")]);
      const result = extractRichTextSelection(d, range(0, 6, 2, 5));
      expect(result.ok).toBe(true);
      // The middle block is taken in FULL, and every original block
      // boundary becomes exactly one "\n" - never concatenated with no
      // separator (the explicit "must not become one run-on string"
      // requirement).
      if (result.ok) expect(result.text).toBe("paragraph text\nSecond paragraph text\nThird");
    });

    it("[4] extracts across a paragraph followed by a heading", () => {
      const d = doc([PARAGRAPH("Intro text here"), { type: "heading", runs: [{ text: "Section title" }] }]);
      const result = extractRichTextSelection(d, range(0, 6, 1, 7));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.text).toBe("text here\nSection");
    });

    it("[5] extracts across a heading followed by a paragraph", () => {
      const d = doc([{ type: "heading", runs: [{ text: "Section title" }] }, PARAGRAPH("Body text follows")]);
      const result = extractRichTextSelection(d, range(0, 8, 1, 4));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.text).toBe("title\nBody");
    });

    it("[15] rejects a selection that crosses into a list block, even when the start/end blocks are themselves supported", () => {
      const d = doc([
        PARAGRAPH("Before the list"),
        { type: "bulletedList", items: [{ runs: [{ text: "Item one" }] }] } as unknown as RichTextDoc["blocks"][number],
        PARAGRAPH("After the list"),
      ]);
      const result = extractRichTextSelection(d, range(0, 5, 2, 5));
      expect(result.ok).toBe(false);
    });

    it("rejects an inverted cross-block range (start.blockIndex > end.blockIndex)", () => {
      const d = doc([PARAGRAPH("First"), PARAGRAPH("Second")]);
      const result = extractRichTextSelection(d, range(1, 0, 0, 3));
      expect(result.ok).toBe(false);
    });

    it("rejects a start offset beyond the start block's own text length", () => {
      const d = doc([PARAGRAPH("Short"), PARAGRAPH("Second paragraph")]);
      const result = extractRichTextSelection(d, range(0, 999, 1, 3));
      expect(result.ok).toBe(false);
    });

    it("rejects an end offset beyond the end block's own text length", () => {
      const d = doc([PARAGRAPH("First paragraph"), PARAGRAPH("Short")]);
      const result = extractRichTextSelection(d, range(0, 0, 1, 999));
      expect(result.ok).toBe(false);
    });
  });
});

describe("replaceRichTextSelection - replacement scoping and unrelated content", () => {
  it("replaces only the selected range, leaving the rest of the block's text intact", () => {
    const d = doc([PARAGRAPH("Hello there, world.")]);
    const result = replaceRichTextSelection(d, range(0, 0, 0, 5), "Howdy");
    expect(result.ok).toBe(true);
    if (result.ok) {
      const text = result.doc.blocks[0].runs.map((r: { text: string }) => r.text).join("");
      expect(text).toBe("Howdy there, world.");
    }
  });

  it("leaves other blocks completely unchanged", () => {
    const d = doc([PARAGRAPH("First block."), PARAGRAPH("Second block.")]);
    const result = replaceRichTextSelection(d, range(0, 0, 0, 5), "Howdy");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc.blocks[1]).toEqual(d.blocks[1]);
    }
  });

  it("a single-run selection inherits that run's own formatting", () => {
    const d = doc([{ type: "paragraph", runs: [{ text: "Hello there", bold: true }] }]);
    const result = replaceRichTextSelection(d, range(0, 0, 0, 5), "Howdy");
    expect(result.ok).toBe(true);
    if (result.ok) {
      const firstRun = result.doc.blocks[0].runs[0] as { text: string; bold?: boolean };
      expect(firstRun.text.startsWith("Howdy")).toBe(true);
      expect(firstRun.bold).toBe(true);
    }
  });

  it("a multi-run selection inherits formatting from the START of the selection", () => {
    const d = doc([
      {
        type: "paragraph",
        runs: [
          { text: "Hello ", bold: true },
          { text: "there", italic: true },
        ],
      },
    ]);
    // Selection spans from inside the bold run across into the italic run.
    const result = replaceRichTextSelection(d, range(0, 2, 0, 9), "XX");
    expect(result.ok).toBe(true);
    if (result.ok) {
      const runs = result.doc.blocks[0].runs as { text: string; bold?: boolean; italic?: boolean }[];
      const replaced = runs.find((r) => r.text.includes("XX"));
      expect(replaced?.bold).toBe(true);
      expect(replaced?.italic).toBeUndefined();
    }
  });

  it("a selection starting exactly on a run boundary inherits the FOLLOWING run's formatting", () => {
    const d = doc([
      {
        type: "paragraph",
        runs: [
          { text: "Hello ", bold: true },
          { text: "there", italic: true },
        ],
      },
    ]);
    // "Hello " is exactly 6 characters - selection starts exactly at that
    // boundary, so by the explicit rule, the FOLLOWING run ("there",
    // italic) governs the replacement's formatting, not the preceding bold
    // run.
    const result = replaceRichTextSelection(d, range(0, 6, 0, 11), "XX");
    expect(result.ok).toBe(true);
    if (result.ok) {
      const runs = result.doc.blocks[0].runs as { text: string; bold?: boolean; italic?: boolean }[];
      const replaced = runs.find((r) => r.text === "XX");
      expect(replaced?.italic).toBe(true);
      expect(replaced?.bold).toBeUndefined();
    }
  });

  it("rejects an invalid selection the same way extraction does", () => {
    const d = doc([PARAGRAPH("Only block.")]);
    const result = replaceRichTextSelection(d, range(0, 0, 0, 5000), "X");
    expect(result.ok).toBe(false);
  });

  it("a no-op replacement (identical text) still produces a well-formed document", () => {
    const d = doc([PARAGRAPH("Hello there, world.")]);
    const result = replaceRichTextSelection(d, range(0, 0, 0, 5), "Hello");
    expect(result.ok).toBe(true);
    if (result.ok) {
      const text = result.doc.blocks[0].runs.map((r: { text: string }) => r.text).join("");
      expect(text).toBe("Hello there, world.");
    }
  });

  // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS" - items 1, 2,
  // 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15 of the requested test matrix.
  describe("cross-block replacement", () => {
    it("[1][8][9][10] replaces a selection spanning two paragraphs, preserving the prefix, the suffix, and other blocks", () => {
      const d = doc([PARAGRAPH("Unrelated before."), PARAGRAPH("AAA selected start"), PARAGRAPH("selected end BBB"), PARAGRAPH("Unrelated after.")]);
      // Selects from inside block 1 ("selected start") through inside
      // block 2 ("selected end"), leaving "AAA " and " BBB" untouched.
      const result = replaceRichTextSelection(d, range(1, 4, 2, 12), "REPLACED");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.doc.blocks).toHaveLength(3);
      expect(result.doc.blocks[0]).toEqual(d.blocks[0]); // unrelated before: untouched
      const mergedText = (result.doc.blocks[1] as { runs: { text: string }[] }).runs.map((r) => r.text).join("");
      expect(mergedText).toBe("AAA REPLACED BBB");
      expect(result.doc.blocks[2]).toEqual(d.blocks[3]); // unrelated after: untouched, now at index 2
    });

    it("[2] replaces a selection with a partial first paragraph and a partial last paragraph", () => {
      const d = doc([PARAGRAPH("Keep this, drop this"), PARAGRAPH("drop this too, keep this")]);
      // "Keep this, " kept; "drop this" + "drop this too," dropped; " keep this" kept.
      const result = replaceRichTextSelection(d, range(0, 11, 1, 14), "X");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.doc.blocks).toHaveLength(1);
      const text = (result.doc.blocks[0] as { runs: { text: string }[] }).runs.map((r) => r.text).join("");
      expect(text).toBe("Keep this, X keep this");
    });

    it("[3] replaces a selection spanning three blocks, with a fully-selected complete middle block", () => {
      const d = doc([PARAGRAPH("AAA start"), PARAGRAPH("fully selected middle"), PARAGRAPH("end BBB")]);
      const result = replaceRichTextSelection(d, range(0, 4, 2, 3), "X");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.doc.blocks).toHaveLength(1);
      const text = (result.doc.blocks[0] as { runs: { text: string }[] }).runs.map((r) => r.text).join("");
      expect(text).toBe("AAA X BBB");
    });

    it("[4] a paragraph->heading selection collapses to one block of the START (paragraph) type", () => {
      const d = doc([PARAGRAPH("AAA start text"), { type: "heading", runs: [{ text: "end BBB heading" }] }]);
      const result = replaceRichTextSelection(d, range(0, 4, 1, 3), "X");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.doc.blocks).toHaveLength(1);
      expect(result.doc.blocks[0].type).toBe("paragraph");
      const text = (result.doc.blocks[0] as { runs: { text: string }[] }).runs.map((r) => r.text).join("");
      expect(text).toBe("AAA X BBB heading");
    });

    it("[5] a heading->paragraph selection collapses to one block of the START (heading) type", () => {
      const d = doc([{ type: "heading", runs: [{ text: "AAA start heading" }] }, PARAGRAPH("end BBB")]);
      const result = replaceRichTextSelection(d, range(0, 4, 1, 3), "X");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.doc.blocks).toHaveLength(1);
      expect(result.doc.blocks[0].type).toBe("heading");
      const text = (result.doc.blocks[0] as { runs: { text: string }[] }).runs.map((r) => r.text).join("");
      expect(text).toBe("AAA X BBB");
    });

    it("[11] a replacement containing an embedded newline produces an additional, brand-new plain paragraph block", () => {
      const d = doc([PARAGRAPH("AAA start"), PARAGRAPH("end BBB")]);
      const result = replaceRichTextSelection(d, range(0, 4, 1, 3), "First line\nSecond line");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.doc.blocks).toHaveLength(2);
      expect(result.doc.blocks[0].type).toBe("paragraph");
      const firstText = (result.doc.blocks[0] as { runs: { text: string }[] }).runs.map((r) => r.text).join("");
      expect(firstText).toBe("AAA First line");
      // The second resulting block carries the second replacement line
      // plus the original end block's unchanged suffix, and keeps the end
      // block's own original type.
      expect(result.doc.blocks[1].type).toBe("paragraph");
      const secondText = (result.doc.blocks[1] as { runs: { text: string }[] }).runs.map((r) => r.text).join("");
      expect(secondText).toBe("Second line BBB");
    });

    it("[11] a replacement with three embedded newlines inserts unformatted plain-paragraph blocks for the middle lines", () => {
      const d = doc([{ type: "heading", runs: [{ text: "AAA start heading", bold: true }] }, PARAGRAPH("end BBB")]);
      const result = replaceRichTextSelection(d, range(0, 4, 1, 3), "L1\nL2\nL3\nL4");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.doc.blocks).toHaveLength(4);
      expect(result.doc.blocks[0].type).toBe("heading"); // start block's type preserved
      expect(result.doc.blocks[1].type).toBe("paragraph"); // brand-new middle block
      expect(result.doc.blocks[2].type).toBe("paragraph"); // brand-new middle block
      expect(result.doc.blocks[3].type).toBe("paragraph"); // end block's own type (paragraph here)
      const texts = result.doc.blocks.map((b) => (b as { runs: { text: string }[] }).runs.map((r) => r.text).join(""));
      expect(texts).toEqual(["AAA L1", "L2", "L3", "L4 BBB"]);
    });

    it("[12][13][14] a multi-block selection inherits formatting from the START, leaves unrelated formatting outside the selection untouched, and still normalizes adjacent equivalent runs", () => {
      const d = doc([
        { type: "paragraph", runs: [{ text: "AAA ", italic: true }, { text: "start", bold: true }] },
        { type: "paragraph", runs: [{ text: "end", bold: true }, { text: " BBB", italic: true }] },
      ]);
      // Selection starts exactly on the run boundary inside block 0 (after
      // "AAA ") - the FOLLOWING run ("start", bold) governs, per the
      // existing single-block tie-break rule, generalized unchanged here.
      const result = replaceRichTextSelection(d, range(0, 4, 1, 3), "X");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.doc.blocks).toHaveLength(1);
      const runs = result.doc.blocks[0].runs as { text: string; bold?: boolean; italic?: boolean }[];
      // "AAA " (italic, untouched prefix) + "X" (bold, inherited from the
      // boundary's following run) merge into one run only if adjacent AND
      // equivalent - they are NOT equivalent here (italic vs bold), so they
      // stay separate, proving normalization is formatting-aware, not a
      // blanket merge-everything.
      expect(runs).toEqual([
        { text: "AAA ", italic: true },
        { text: "X", bold: true },
        { text: " BBB", italic: true },
      ]);
    });

    it("[15] rejects a replacement whose selection crosses into a list block", () => {
      const d = doc([
        PARAGRAPH("Before the list"),
        { type: "bulletedList", items: [{ runs: [{ text: "Item one" }] }] } as unknown as RichTextDoc["blocks"][number],
        PARAGRAPH("After the list"),
      ]);
      const result = replaceRichTextSelection(d, range(0, 5, 2, 5), "X");
      expect(result.ok).toBe(false);
    });
  });
});

describe("mergeEquivalentRichTextRuns", () => {
  it("merges adjacent runs with identical formatting after a replacement", () => {
    const runs = [
      { text: "Hello ", bold: true },
      { text: "there", bold: true },
      { text: " world", bold: false },
    ];
    const merged = mergeEquivalentRichTextRuns(runs as { text: string; bold?: boolean }[]);
    expect(merged.length).toBe(2);
    expect(merged[0].text).toBe("Hello there");
  });

  it("does not merge adjacent runs with different formatting", () => {
    const runs = [
      { text: "Hello ", bold: true },
      { text: "there", italic: true },
    ];
    const merged = mergeEquivalentRichTextRuns(runs as { text: string; bold?: boolean; italic?: boolean }[]);
    expect(merged.length).toBe(2);
  });
});

/**
 * BUG "VALID AI EDIT PROPOSAL IS IMMEDIATELY STALE": LessonScriptPanel.tsx's
 * Apply-path draft-divergence check (and its companion watcher effect) used
 * to compare the live working draft against the frozen AI-edit snapshot via
 * raw `JSON.stringify` equality, which incorrectly treats two documents that
 * `richTextDocsEquivalent` already defines as "the same" (its own doc
 * comment: "serialization noise must never look like a meaningful
 * difference" - identical reasoning to this file's own
 * `isScriptContentMeaningfullyEquivalent` tests) as a real edit, rejecting a
 * happy-path Apply (no actual user edit) with "Your edits changed the
 * document since this AI edit was requested." This locks in the exact
 * equivalence class the fix (swapping both comparisons to
 * `richTextDocsEquivalent`) now relies on, independent of any particular
 * Lexical runtime behavior that might produce it in the field.
 */
describe("richTextDocsEquivalent (TASK: FIX AI EDIT APPLY FALSE-POSITIVE STALE REJECTION)", () => {
  it("treats an omitted bold/italic key as equal to an explicit false - exactly the AI-Edit false positive this fix targets", () => {
    const withOmittedKeys: RichTextDoc = { blocks: [PARAGRAPH("Welcome to the lesson.")] };
    const withExplicitFalseKeys: RichTextDoc = {
      blocks: [{ type: "paragraph", runs: [{ text: "Welcome to the lesson.", bold: false, italic: false }] }],
    };
    // The bug this fix addresses: raw JSON.stringify would see these as
    // different (and LessonScriptPanel's old check would incorrectly
    // reject Apply), even though they represent the identical document.
    expect(JSON.stringify(withOmittedKeys)).not.toBe(JSON.stringify(withExplicitFalseKeys));
    expect(richTextDocsEquivalent(withOmittedKeys, withExplicitFalseKeys)).toBe(true);
  });

  it("still treats a genuine formatting difference as non-equivalent, so a real edit is still caught", () => {
    const unformatted: RichTextDoc = { blocks: [PARAGRAPH("Welcome to the lesson.")] };
    const bolded: RichTextDoc = {
      blocks: [{ type: "paragraph", runs: [{ text: "Welcome to the lesson.", bold: true }] }],
    };
    expect(richTextDocsEquivalent(unformatted, bolded)).toBe(false);
  });

  it("still treats a genuine text change as non-equivalent, so a real edit is still caught", () => {
    const original: RichTextDoc = { blocks: [PARAGRAPH("Welcome to the lesson.")] };
    const edited: RichTextDoc = { blocks: [PARAGRAPH("Something completely different.")] };
    expect(richTextDocsEquivalent(original, edited)).toBe(false);
  });
});
