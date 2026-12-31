import { describe, expect, it } from "vitest";
import {
  contentRange,
  findSection,
  resolveSourceRef,
  sectionText,
  type ApprovedScriptInput,
} from "../src/lib/slides/sourceSpanResolver";

const script: ApprovedScriptInput = {
  scriptVersionId: "v1",
  sections: [
    { id: "a", heading: "Alpha", content: "The cat sat. The dog ran. The cat slept." },
    {
      id: "b",
      heading: "Beta",
      content: "Line one\nLine two\n  padded  text. Smile \u{1F600} done.",
    },
    { id: "c", heading: "Gamma", content: "" },
  ],
};
const text = (id: string) => sectionText(script.sections.find((s) => s.id === id)!);

describe("source span resolver", () => {
  it("resolves a unique quote and computes offsets itself (UTF-16, end exclusive, heading + \\n + content)", () => {
    const r = resolveSourceRef(script, { sectionId: "a", quote: "The dog ran." });
    expect(r.status).toBe("unique");
    expect(text("a").slice(r.startOffset!, r.endOffset!)).toBe("The dog ran.");
    expect(r.startOffset).toBe("Alpha\n".length + "The cat sat. ".length);
  });
  it("reports a repeated quote as ambiguous and chooses none", () => {
    const r = resolveSourceRef(script, { sectionId: "a", quote: "The cat" });
    expect(r.status).toBe("ambiguous");
    expect(r.matchCount).toBe(2);
    expect(r.startOffset).toBeNull();
    expect(r.matchOffsets).toHaveLength(2);
  });
  it("counts overlapping matches", () => {
    const o: ApprovedScriptInput = {
      scriptVersionId: "v",
      sections: [{ id: "x", heading: "H", content: "aaa" }],
    };
    expect(resolveSourceRef(o, { sectionId: "x", quote: "aa" }).matchCount).toBe(2);
  });
  it("reports a missing quote", () => {
    expect(resolveSourceRef(script, { sectionId: "a", quote: "The bird flew." }).status).toBe(
      "missing",
    );
  });
  it("reports an unknown section and a duplicated section id as bad-section", () => {
    expect(resolveSourceRef(script, { sectionId: "zzz", quote: "x" }).status).toBe("bad-section");
    const dup: ApprovedScriptInput = {
      scriptVersionId: "v",
      sections: [
        { id: "d", heading: "A", content: "x" },
        { id: "d", heading: "B", content: "x" },
      ],
    };
    expect(resolveSourceRef(dup, { sectionId: "d", quote: "x" }).status).toBe("bad-section");
    expect(findSection(dup, "d")).toBe("duplicate");
  });
  it("does not search other sections", () => {
    expect(resolveSourceRef(script, { sectionId: "a", quote: "Line one" }).status).toBe("missing");
  });
  it("rejects an empty quote", () => {
    expect(resolveSourceRef(script, { sectionId: "a", quote: "" }).status).toBe("empty-quote");
  });
  it("matches across newlines (multi-line quote)", () => {
    expect(resolveSourceRef(script, { sectionId: "b", quote: "Line one\nLine two" }).status).toBe(
      "unique",
    );
  });
  it("is whitespace-sensitive, including leading/trailing whitespace", () => {
    expect(resolveSourceRef(script, { sectionId: "b", quote: "padded text" }).status).toBe(
      "missing",
    );
    expect(resolveSourceRef(script, { sectionId: "b", quote: "  padded  text" }).status).toBe(
      "unique",
    );
    expect(resolveSourceRef(script, { sectionId: "a", quote: " The dog ran." }).status).toBe(
      "unique",
    );
  });
  it("is case-sensitive and punctuation-exact", () => {
    expect(resolveSourceRef(script, { sectionId: "a", quote: "the dog ran." }).status).toBe(
      "missing",
    );
    expect(resolveSourceRef(script, { sectionId: "a", quote: "The dog ran" }).status).toBe(
      "unique",
    );
    expect(resolveSourceRef(script, { sectionId: "a", quote: "The dog ran!" }).status).toBe(
      "missing",
    );
  });
  it("counts astral characters as two UTF-16 units", () => {
    const r = resolveSourceRef(script, { sectionId: "b", quote: "done." });
    expect(r.status).toBe("unique");
    const smile = resolveSourceRef(script, { sectionId: "b", quote: "\u{1F600}" });
    expect(smile.endOffset! - smile.startOffset!).toBe(2);
    expect(text("b").slice(smile.startOffset!, smile.endOffset!)).toBe("\u{1F600}");
  });
  it("resolves a multi-sentence quote", () => {
    const r = resolveSourceRef(script, { sectionId: "a", quote: "The cat sat. The dog ran." });
    expect(r.status).toBe("unique");
    expect(r.endOffset! - r.startOffset!).toBe("The cat sat. The dog ran.".length);
  });
  it("ignores spoofed offsets supplied on the ref", () => {
    const spoof = {
      sectionId: "a",
      quote: "The dog ran.",
      startOffset: 0,
      endOffset: 5,
    } as unknown as { sectionId: string; quote: string };
    const r = resolveSourceRef(script, spoof);
    expect(r.startOffset).toBe("Alpha\nThe cat sat. ".length);
  });
  it("body range excludes the heading; empty content gives an empty range", () => {
    const a = contentRange(script.sections[0]!);
    expect(a.start).toBe("Alpha\n".length);
    const c = contentRange(script.sections[2]!);
    expect(c.end - c.start).toBe(0);
  });
});
