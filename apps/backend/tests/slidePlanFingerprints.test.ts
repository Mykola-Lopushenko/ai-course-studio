import { describe, expect, it } from "vitest";
import { fingerprintPlan, fingerprintScript } from "../src/lib/slides/slidePlanFacade";
import { scriptFingerprint } from "../src/lib/slides/planner/sentenceIndexer";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";
import { canonicalJson, sha256Hex } from "../src/lib/slides/reviewItems";

/**
 * P3B-2B.10C-A2a. Synthetic fixtures only. The planner module is imported by this TEST only (never by production code)
 * as the reference for the byte-for-byte golden-vector comparison.
 */
const HEX = /^[0-9a-f]{64}$/;
const deepClone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const reverseKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(reverseKeys);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .reverse()
        .map((k) => [k, reverseKeys(o[k])]),
    );
  }
  return v;
};

describe("fingerprintScript", () => {
  it("equals the sentence indexer's scriptFingerprint for the mock script", () => {
    const s = mockApprovedScript();
    expect(fingerprintScript(s)).toBe(scriptFingerprint(s));
  });
  it("equals the sentence indexer's algorithm for sections with and without ids, unicode and empty content", () => {
    const s = {
      scriptVersionId: "sv-1",
      sections: [
        { id: "section-1", heading: "Héllo 🌍", content: "Line one.\nLine two. 日本語。" },
        { heading: "No id", content: "" },
        { id: "x", heading: "", content: "  spaced  " },
      ],
    };
    expect(fingerprintScript(s)).toBe(scriptFingerprint(s));
  });
  it("matches a pinned literal golden vector", () => {
    const s = {
      scriptVersionId: "sv-golden",
      sections: [{ id: "a", heading: "H", content: "C." }],
    };
    const literal =
      '{"scriptVersionId":"sv-golden","sections":[{"content":"C.","heading":"H","id":"a"}]}';
    expect(canonicalJson({ scriptVersionId: "sv-golden", sections: s.sections })).toBe(literal);
    expect(fingerprintScript(s)).toBe(sha256Hex(literal));
    expect(fingerprintScript(s)).toBe(scriptFingerprint(s));
    expect(fingerprintScript(s)).toMatch(HEX);
  });
  it("is deterministic across repeated calls and unaffected by extra section properties", () => {
    const s = mockApprovedScript();
    const a = fingerprintScript(s);
    expect(fingerprintScript(s)).toBe(a);
    expect(fingerprintScript(deepClone(s))).toBe(a);
    const extra = deepClone(s);
    (extra.sections[0] as unknown as Record<string, unknown>).note = "ignored";
    expect(fingerprintScript(extra)).toBe(a);
  });
  it("detects script version, content, heading, id and section order changes", () => {
    const base = mockApprovedScript();
    const f = fingerprintScript(base);
    const v = deepClone(base);
    v.scriptVersionId = "other";
    expect(fingerprintScript(v)).not.toBe(f);
    const c = deepClone(base);
    c.sections[1]!.content += " ";
    expect(fingerprintScript(c)).not.toBe(f);
    const h = deepClone(base);
    h.sections[1]!.heading += "!";
    expect(fingerprintScript(h)).not.toBe(f);
    const i = deepClone(base);
    i.sections[1]!.id = "renamed";
    expect(fingerprintScript(i)).not.toBe(f);
    const o = deepClone(base);
    o.sections.reverse();
    expect(fingerprintScript(o)).not.toBe(f);
  });
});

describe("fingerprintPlan", () => {
  const plan = () => mockPlanCaseA();
  it("is sha-256 of canonicalJson(slides)", () => {
    expect(fingerprintPlan(plan())).toBe(sha256Hex(canonicalJson(plan())));
    expect(fingerprintPlan(plan())).toMatch(HEX);
  });
  it("is deterministic across repeated calls and deep clones", () => {
    const a = fingerprintPlan(plan());
    expect(fingerprintPlan(plan())).toBe(a);
    expect(fingerprintPlan(deepClone(plan()))).toBe(a);
  });
  it("is insensitive to object key order at every depth", () => {
    expect(fingerprintPlan(reverseKeys(plan()))).toBe(fingerprintPlan(plan()));
    expect(fingerprintPlan({ a: 1, b: { c: 2, d: 3 } })).toBe(
      fingerprintPlan({ b: { d: 3, c: 2 }, a: 1 }),
    );
  });
  it("ignores undefined properties", () => {
    expect(fingerprintPlan({ a: 1, b: undefined })).toBe(fingerprintPlan({ a: 1 }));
  });
  it("preserves array order", () => {
    expect(fingerprintPlan([1, 2, 3])).not.toBe(fingerprintPlan([3, 2, 1]));
    const p = plan() as unknown[];
    if (p.length > 1) expect(fingerprintPlan([...p].reverse())).not.toBe(fingerprintPlan(p));
  });
  it("detects changed content", () => {
    const base = plan();
    const f = fingerprintPlan(base);
    const changed = deepClone(base) as unknown as Array<Record<string, unknown>>;
    changed[0]!.__probe = "x";
    expect(fingerprintPlan(changed)).not.toBe(f);
    expect(fingerprintPlan([])).not.toBe(f);
    expect(fingerprintPlan({ a: "1" })).not.toBe(fingerprintPlan({ a: 1 }));
  });
});
