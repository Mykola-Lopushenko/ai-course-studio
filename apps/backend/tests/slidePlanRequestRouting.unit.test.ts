import { describe, expect, it } from "vitest";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../src/lib/slides/planner/slidePlanPrompt";
import { validExactQuoteDraft } from "../src/lib/slides/experiments/mockClaudeResponses";
import { FIX } from "./slideRealPlannerHelpers";
import { RequestRouter, identityOf } from "./helpers/slidePlanRequestRouting";

/** Offline: builds scripts of IDENTICAL content under DIFFERENT script version ids (what newJob() does in the PG suite). */
function make(scriptVersionId: string) {
  const script = { scriptVersionId, sections: FIX.script.sections } as never;
  const index = buildSentenceIndex(script);
  const prompt = buildSlidePlanPrompt({ index, script });
  const body = JSON.stringify(validExactQuoteDraft(index));
  // The request the fake SDK receives carries the prompt; any stable wrapper is fine for identity purposes.
  const request = { model: "m", messages: [{ role: "user", content: JSON.stringify(prompt) }] };
  return { index, body, request, id: identityOf(index) };
}

describe("slide-plan request routing (test-only, offline)", () => {
  const A = make("sv_aaaaaaaaaaaaaaaaaaaaaaaa");
  const B = make("sv_bbbbbbbbbbbbbbbbbbbbbbbb");
  const C = make("sv_cccccccccccccccccccccccc");

  it("R-a. same content under different script versions yields distinct identities and distinct bodies (the G14 root cause)", () => {
    expect(new Set([A.id, B.id, C.id]).size).toBe(3);
    expect(new Set([A.body, B.body, C.body]).size).toBe(3);
  });

  it("R-b. the request actually carries its own sentence ids (the identity is observable at the SDK boundary)", () => {
    for (const x of [A, B, C]) expect(JSON.stringify(x.request)).toContain(x.index.sentences[0]!.id);
    expect(JSON.stringify(A.request)).not.toContain(`${B.id}-S`);
  });

  it("R-c. each request maps to its own body, in registration order", () => {
    const r = new RequestRouter();
    for (const x of [A, B, C]) r.register(x.id, x.body);
    expect(r.route(A.request)).toBe(A.body);
    expect(r.route(B.request)).toBe(B.body);
    expect(r.route(C.request)).toBe(C.body);
  });

  it("R-d. requests arriving in reverse / shuffled order, repeated, still map correctly (no dependence on invocation order)", () => {
    const r = new RequestRouter();
    for (const x of [A, B, C]) r.register(x.id, x.body);
    for (const order of [[C, B, A], [B, C, A], [A, C, B], [C, C, A, B, B]]) {
      for (const x of order) expect(r.route(x.request)).toBe(x.body);
    }
  });

  it("R-e. registration order does not matter", () => {
    const r = new RequestRouter();
    for (const x of [C, A, B]) r.register(x.id, x.body);
    for (const x of [A, B, C]) expect(r.route(x.request)).toBe(x.body);
  });

  it("R-f. an unknown request identity fails explicitly", () => {
    const r = new RequestRouter();
    r.register(A.id, A.body);
    r.register(B.id, B.body);
    expect(() => r.route(C.request)).toThrow(/unknown request identity/);
    expect(() => r.route({ nothing: "here" })).toThrow(/unknown request identity/);
  });

  it("R-g. an ambiguous request (two registered identities) fails explicitly", () => {
    const r = new RequestRouter();
    for (const x of [A, B]) r.register(x.id, x.body);
    expect(() => r.route({ a: A.request, b: B.request })).toThrow(/ambiguous request identity/);
  });

  it("R-h. duplicate or malformed registration fails explicitly", () => {
    const r = new RequestRouter();
    r.register(A.id, A.body);
    expect(() => r.register(A.id, B.body)).toThrow(/duplicate registration/);
    expect(() => r.register("zz", "x")).toThrow(/malformed/);
    expect(r.size).toBe(1);
    expect(r.route(A.request)).toBe(A.body);
  });

  it("R-i. routing is synchronous (cannot serialize concurrent invocations) and pure (no state change per call)", () => {
    const r = new RequestRouter();
    for (const x of [A, B]) r.register(x.id, x.body);
    const out = r.route(A.request);
    expect(typeof out).toBe("string");
    expect(r.route(A.request)).toBe(out);
    expect(r.size).toBe(2);
  });

  it("R-j. identityOf rejects an index whose sentence ids do not carry its prefix", () => {
    expect(() => identityOf({ idPrefix: "deadbeef", sentences: [{ id: "cafebabe-S001" }] })).toThrow(/does not carry prefix/);
  });
});
