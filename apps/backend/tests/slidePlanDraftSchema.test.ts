import { describe, expect, it } from "vitest";
import {
  DRAFT_SCHEMA_VERSION,
  draftWireJsonSchema,
  FORBIDDEN_DRAFT_KEYS,
  parseClaudeDraft,
} from "../src/lib/slides/planner/slidePlanDraftSchema";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";
import { validExactQuoteDraft } from "../src/lib/slides/experiments/mockClaudeResponses";
import { SUPPORTED_LAYOUTS } from "../src/lib/slides/render/layoutEngine";

const index = buildSentenceIndex(getFixture("synthetic-customer-support").script);
// Tests mutate arbitrary nested keys to prove rejection, so a loose type is intentional here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
const base = () => JSON.parse(JSON.stringify(validExactQuoteDraft(index))) as Loose;
const codes = (raw: unknown) => {
  const r = parseClaudeDraft(typeof raw === "string" ? raw : JSON.stringify(raw));
  return r.ok ? [] : r.diagnostics.map((d) => d.code);
};

describe("P3A draft schema", () => {
  it("accepts the valid exact-quote draft", () => {
    expect(parseClaudeDraft(JSON.stringify(base())).ok).toBe(true);
  });

  it("never throws on hostile input", () => {
    for (const raw of ["", "not json", "null", "[]", "42", '"x"', "{", "{}"])
      expect(parseClaudeDraft(raw).ok).toBe(false);
    expect(codes("not json")).toContain("draft-json-invalid");
  });

  it("is strict: unknown keys at any level are rejected", () => {
    const a = base();
    a.extra = 1;
    expect(parseClaudeDraft(JSON.stringify(a)).ok).toBe(false);
    const b = base();
    b.slides[0].elements[0].colour = "red";
    expect(parseClaudeDraft(JSON.stringify(b)).ok).toBe(false);
  });

  it("accepts only the 7 layouts P2 supports", () => {
    expect(SUPPORTED_LAYOUTS).toHaveLength(7);
    const d = base();
    d.slides[0].layoutIntent = "hero-banner";
    expect(codes(d)).toContain("draft-schema-invalid");
    d.slides[0].layoutIntent = "title-agenda";
    expect(parseClaudeDraft(JSON.stringify(d)).ok).toBe(false);
  });

  it("rejects (does not strip) every forbidden authority-bearing key, at any depth", () => {
    const keys = [
      "startOffset",
      "endOffset",
      "spans",
      "scriptVersionId",
      "scriptFingerprint",
      "validationState",
      "approved",
      "approvals",
      "reviewerId",
      "reviewFingerprint",
      "userAdditionApproval",
      "speakerNotes",
      "quote",
      "sources",
      "sectionId",
      "planVersion",
    ];
    for (const k of keys) {
      const top = base();
      top[k] = "x";
      expect(codes(top)).toContain("forbidden-key");
      const deep = base();
      deep.slides[2].elements[1][k] = "x";
      expect(codes(deep)).toContain("forbidden-key");
    }
    expect(FORBIDDEN_DRAFT_KEYS.length).toBeGreaterThan(20);
  });

  it("rejects provider-generated and user-approved provenance", () => {
    for (const p of ["provider-generated-addition", "user-approved-addition"]) {
      const d = base();
      d.slides[0].elements[0].provenance = p;
      expect(codes(d)).toContain("draft-schema-invalid");
    }
  });

  it("provenance rules: exact-quote has no text, summary needs text and ids, decorative has neither", () => {
    const a = base();
    a.slides[1].elements[0].text = "Invented quote text";
    expect(codes(a)).toContain("draft-schema-invalid");
    const b = base();
    b.slides[1].elements[0].provenance = "faithful-summary";
    expect(codes(b)).toContain("draft-schema-invalid");
    const c = base();
    c.slides[1].elements[0].sentenceIds = [];
    expect(codes(c)).toContain("draft-schema-invalid");
    const d = base();
    d.slides[1].elements.push({
      id: "x1",
      type: "decorative-shape",
      provenance: "decorative-non-text",
      text: "hello",
    });
    expect(codes(d)).toContain("draft-schema-invalid");
    const e = base();
    e.slides[1].elements.push({
      id: "x2",
      type: "decorative-shape",
      provenance: "decorative-non-text",
      shape: "line",
    });
    expect(parseClaudeDraft(JSON.stringify(e)).ok).toBe(true);
  });

  it("title: exact-quote must not supply text, summary must", () => {
    const a = base();
    a.slides[0].title.text = "Fake title";
    expect(codes(a)).toContain("draft-schema-invalid");
    const b = base();
    b.slides[0].title = {
      provenance: "faithful-summary",
      sentenceIds: b.slides[0].title.sentenceIds,
    };
    expect(codes(b)).toContain("draft-schema-invalid");
  });

  it("enforces layout cardinality and element-type compatibility", () => {
    const a = base();
    a.slides[4].elements.push({
      id: "l9",
      type: "card",
      provenance: "exact-quote",
      sentenceIds: a.slides[4].elements[0].sentenceIds,
    });
    expect(codes(a)).toContain("draft-schema-invalid");
    const b = base();
    b.slides[3].elements[0].type = "agenda-chip";
    expect(codes(b)).toContain("draft-schema-invalid");
  });

  it("rejects duplicate ids, duplicate reading order and bad relation endpoints", () => {
    const a = base();
    a.slides[1].elements[1].id = a.slides[1].elements[0].id;
    expect(codes(a)).toContain("draft-schema-invalid");
    const b = base();
    b.slides[1].elements[0].readingOrder = 1;
    b.slides[1].elements[1].readingOrder = 1;
    expect(codes(b)).toContain("draft-schema-invalid");
    const c = base();
    c.slides[3].relations = [{ id: "r1", type: "sequence", from: "s1", to: "nope" }];
    expect(codes(c)).toContain("draft-schema-invalid");
    const d = base();
    d.slides[3].relations = [{ id: "r1", type: "sequence", from: "s1", to: "s1" }];
    expect(codes(d)).toContain("draft-schema-invalid");
  });

  it("limits slide count and requires the draft version", () => {
    const a = base();
    a.slides = [];
    expect(parseClaudeDraft(JSON.stringify(a)).ok).toBe(false);
    const b = base();
    b.draftVersion = "other";
    expect(parseClaudeDraft(JSON.stringify(b)).ok).toBe(false);
    expect(DRAFT_SCHEMA_VERSION).toBe("p3a-draft-2");
  });

  it("the wire JSON schema is an object that names none of the forbidden authority keys", () => {
    const wire = JSON.stringify(draftWireJsonSchema());
    expect(wire.length).toBeGreaterThan(200);
    for (const k of ["startOffset", "scriptFingerprint", "reviewerId", "speakerNotes", "approved"])
      expect(wire.includes(`"${k}"`)).toBe(false);
  });
});
