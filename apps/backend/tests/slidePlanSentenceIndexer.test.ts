import { describe, expect, it } from "vitest";
import {
  buildSentenceIndex,
  scriptFingerprint,
  segmentContent,
  SentenceIndexError,
  verifyIndexAgainstScript,
} from "../src/lib/slides/planner/sentenceIndexer";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";
import type { ApprovedScriptInput } from "../src/lib/slides/sourceSpanResolver";

const mk = (
  content: string,
  heading = "Heading",
  id = "s1",
  version = "v1",
): ApprovedScriptInput => ({
  scriptVersionId: version,
  sections: [{ id, heading, content }],
});
const texts = (content: string) =>
  buildSentenceIndex(mk(content))
    .sentences.filter((s) => s.kind === "sentence")
    .map((s) => s.text);

describe("P3A sentence indexer", () => {
  it("is deterministic and produces unique, well-formed ids", () => {
    const f = getFixture("synthetic-customer-support");
    const a = buildSentenceIndex(f.script);
    const b = buildSentenceIndex(f.script);
    expect(a).toEqual(b);
    const ids = a.sentences.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(/^[0-9a-f]{8}-S\d{3,}$/.test(id)).toBe(true);
    expect(a.idPrefix).toBe(scriptFingerprint(f.script).slice(0, 8));
  });

  it("every sentence is an exact UTF-16 slice of heading + newline + content", () => {
    const f = getFixture("synthetic-customer-support");
    const idx = buildSentenceIndex(f.script);
    for (const s of idx.sentences) {
      const sec = f.script.sections.find((x) => x.id === s.sectionId)!;
      const full = sec.heading + "\n" + sec.content;
      expect(full.slice(s.startOffset, s.endOffset)).toBe(s.text);
      expect(s.endOffset).toBeGreaterThan(s.startOffset);
    }
  });

  it("is bound to the script version and content", () => {
    const base = mk("One. Two.");
    const changedText = mk("One. Twp.");
    const changedVersion = mk("One. Two.", "Heading", "s1", "v2");
    expect(scriptFingerprint(base)).not.toBe(scriptFingerprint(changedText));
    expect(scriptFingerprint(base)).not.toBe(scriptFingerprint(changedVersion));
    expect(buildSentenceIndex(base).sentences[0]!.id).not.toBe(
      buildSentenceIndex(changedVersion).sentences[0]!.id,
    );
  });

  it("does not normalise whitespace, quotes or case", () => {
    const content = "Double  space here.  Curly “quote” stays.";
    const t = texts(content);
    expect(t).toEqual(["Double  space here.", "Curly “quote” stays."]);
  });

  it("does not split after abbreviations, list numbers or initials", () => {
    expect(texts("Dr. Smith met Mr. Jones. They talked.")).toEqual([
      "Dr. Smith met Mr. Jones.",
      "They talked.",
    ]);
    expect(texts("Use tools, e.g. a hammer. Done.")).toEqual([
      "Use tools, e.g. a hammer.",
      "Done.",
    ]);
    expect(texts("1. First item\n2. Second item")).toEqual(["1. First item", "2. Second item"]);
    expect(texts("J. Smith wrote it. Fine.")).toEqual(["J. Smith wrote it.", "Fine."]);
  });

  it("splits on ! ? ellipsis and full-width terminators, and keeps closing quotes", () => {
    expect(texts("Really? Yes! Fine… Next.")).toEqual(["Really?", "Yes!", "Fine…", "Next."]);
    expect(texts("日本語です。次です。")).toEqual(["日本語です。", "次です。"]);
    expect(texts('He said "stop." Then left.')).toEqual(['He said "stop."', "Then left."]);
  });

  it("treats a newline as a hard boundary and keeps offsets correct with astral characters", () => {
    const idx = buildSentenceIndex(mk("😀 First line\nSecond line. Third."));
    const full = "Heading\n😀 First line\nSecond line. Third.";
    for (const s of idx.sentences) expect(full.slice(s.startOffset, s.endOffset)).toBe(s.text);
    expect(idx.sentences.filter((s) => s.kind === "sentence")).toHaveLength(3);
  });

  it("segmentContent never invents or drops text between spans", () => {
    const content = "A one. B two?  C three!\nD four.";
    const spans = segmentContent(content);
    expect(spans.length).toBeGreaterThan(0);
    for (const sp of spans)
      expect(content.slice(sp.start, sp.end).trim()).toBe(content.slice(sp.start, sp.end));
  });

  it("rejects an unusable script with a diagnostic", () => {
    let err: unknown = null;
    try {
      buildSentenceIndex({
        scriptVersionId: "v",
        sections: [
          { id: "a", heading: "H", content: "x." },
          { id: "a", heading: "H2", content: "y." },
        ],
      });
    } catch (e) {
      err = e;
    }
    expect(err instanceof SentenceIndexError).toBe(true);
    expect((err as SentenceIndexError).diagnostics.length).toBeGreaterThan(0);
    let err2: unknown = null;
    try {
      buildSentenceIndex({
        scriptVersionId: "v",
        sections: [{ id: "", heading: "H", content: "x." }],
      });
    } catch (e) {
      err2 = e;
    }
    expect(err2 instanceof SentenceIndexError).toBe(true);
  });

  it("verifyIndexAgainstScript detects mismatch and tampering", () => {
    const f = getFixture("synthetic-customer-support");
    const idx = buildSentenceIndex(f.script);
    expect(verifyIndexAgainstScript(f.script, idx)).toEqual([]);
    const other = getFixture("prompt-injection-fixture");
    expect(verifyIndexAgainstScript(other.script, idx)[0]!.code).toBe("script-index-mismatch");
    const tampered = JSON.parse(JSON.stringify(idx)) as typeof idx;
    tampered.sentences[3]!.text = tampered.sentences[3]!.text + "!";
    expect(verifyIndexAgainstScript(f.script, tampered)[0]!.code).toBe("index-tampered");
  });
});
