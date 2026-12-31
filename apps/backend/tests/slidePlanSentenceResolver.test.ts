import { describe, expect, it } from "vitest";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { createSentenceResolver } from "../src/lib/slides/planner/sentenceResolver";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";
import type { ApprovedScriptInput } from "../src/lib/slides/sourceSpanResolver";

const f = getFixture("synthetic-customer-support");
const index = buildSentenceIndex(f.script);
const resolver = createSentenceResolver(f.script, index);
const inSection = (sectionId: string) =>
  index.sentences
    .filter((s) => s.sectionId === sectionId && s.kind === "sentence")
    .map((s) => s.id);
const codes = (r: { diagnostics: { code: string }[] }) => r.diagnostics.map((d) => d.code);
const single = { mode: "single-run" as const, path: "t" };
const multi = { mode: "multi-run" as const, path: "t" };

describe("P3A sentence resolver", () => {
  it("resolves one sentence to the exact script text", () => {
    const id = inSection("clear")[0]!;
    const r = resolver.resolve([id], single);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.runs).toHaveLength(1);
      expect(r.runs[0]!.text).toBe("Clarity starts with the answer.");
      expect(r.runs[0]!.sectionId).toBe("clear");
    }
  });

  it("joins a contiguous run into one exact quote taken from the script", () => {
    const ids = inSection("clear").slice(0, 2);
    const r = resolver.resolve(ids, single);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const sec = f.script.sections.find((s) => s.id === "clear")!;
      expect(sec.content.includes(r.runs[0]!.text)).toBe(true);
      expect(r.runs[0]!.text.startsWith("Clarity starts")).toBe(true);
    }
  });

  it("rejects unknown ids", () => {
    const r = resolver.resolve([`${index.idPrefix}-S999`], single);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("unknown-sentence-id");
  });

  it("rejects ids from another script or script version as foreign", () => {
    const other = buildSentenceIndex(getFixture("prompt-injection-fixture").script);
    const r = resolver.resolve([other.sentences[2]!.id], single);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("foreign-sentence-id");
  });

  it("rejects empty selections, duplicates and non-string ids", () => {
    expect(codes(resolver.resolve([], single))).toContain("empty-selection");
    const id = inSection("clear")[0]!;
    expect(codes(resolver.resolve([id, id], single))).toContain("duplicate-sentence-id");
    expect(resolver.resolve([42, null] as unknown[], single).ok).toBe(false);
  });

  it("never joins a non-contiguous selection into one quote", () => {
    const ids = inSection("clear");
    const r = resolver.resolve([ids[0]!, ids[2]!], single);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("noncontiguous-selection");
  });

  it("never joins across sections", () => {
    const r = resolver.resolve([inSection("clear").slice(-1)[0]!, inSection("kind")[0]!], single);
    expect(r.ok).toBe(false);
  });

  it("multi-run keeps separate runs and does not invent text between them", () => {
    const ids = inSection("clear");
    const r = resolver.resolve([ids[0]!, ids[2]!], multi);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.runs).toHaveLength(2);
      expect(r.runs.map((x) => x.text)).toEqual([
        "Clarity starts with the answer.",
        "Use plain words instead of internal jargon.",
      ]);
    }
  });

  it("rejects out-of-order selection unless reordering is allowed", () => {
    const ids = inSection("clear");
    expect(codes(resolver.resolve([ids[2]!, ids[0]!], multi))).toContain("out-of-order-selection");
    expect(resolver.resolve([ids[2]!, ids[0]!], { ...multi, allowReorder: true }).ok).toBe(true);
  });

  it("detects a tampered index and an index for another script version", () => {
    const tampered = JSON.parse(JSON.stringify(index)) as typeof index;
    tampered.sentences[4]!.text = "Forged text.";
    const rt = createSentenceResolver(f.script, tampered);
    const out = rt.resolve([tampered.sentences[2]!.id], single);
    expect(out.ok).toBe(false);
    expect(codes(out)).toContain("index-tampered");
    const wrongScript = createSentenceResolver(
      getFixture("prompt-injection-fixture").script,
      index,
    );
    const out2 = wrongScript.resolve([index.sentences[2]!.id], single);
    expect(out2.ok).toBe(false);
    expect(codes(out2)).toContain("script-index-mismatch");
  });

  it("blocks a quote that P1 cannot uniquely locate instead of guessing", () => {
    const script: ApprovedScriptInput = {
      scriptVersionId: "v1",
      sections: [{ id: "s", heading: "Echo", content: "Wait. Wait. Then go." }],
    };
    const idx = buildSentenceIndex(script);
    const r = createSentenceResolver(script, idx).resolve([idx.sentences[1]!.id], single);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("ambiguous-source-quote");
  });

  it("the foreign-id check needs the id shape, so a plain unknown string is unknown", () => {
    expect(codes(resolver.resolve(["nonsense"], single))).toContain("unknown-sentence-id");
  });
});
