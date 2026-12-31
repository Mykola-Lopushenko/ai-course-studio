import { describe, expect, it } from "vitest";
import { classifyAcceptedBasis, classifyScriptEditBasis, scriptEditSnapshotIsWellFormed } from "../src/modules/lifecycle/scriptEditClassification";

/** B5.6-Fix2 D74: the script_edit classifier against a small in-memory transaction stub (real evidence verifier, real base validator). */
const sel = { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } };
const input = { lessonId: "L", baseScriptVersionId: "B", selection: sel };

describe("D74 script_edit classifier: snapshot shape", () => {
  it("accepts a well-formed identity and rejects missing / empty / array selections", () => {
    expect(scriptEditSnapshotIsWellFormed(input)).toBe(true);
    expect(scriptEditSnapshotIsWellFormed({ ...input, lessonId: "" })).toBe(false);
    expect(scriptEditSnapshotIsWellFormed({ ...input, baseScriptVersionId: undefined })).toBe(false);
    expect(scriptEditSnapshotIsWellFormed({ ...input, selection: [] })).toBe(false);
    expect(scriptEditSnapshotIsWellFormed({ ...input, selection: null })).toBe(false);
  });
  it("a malformed accepted snapshot is CORRUPT before any database read, whatever the ledger says", async () => {
    const tx = new Proxy({}, { get: () => { throw new Error("no database read may happen"); } });
    const v = await classifyScriptEditBasis(tx as never, { id: "j", courseId: "c", stage: "script_edit", quoteId: "q", inputSnapshot: { stageInput: { lessonId: "L" } }, createdAt: new Date() } as never, { id: "c", workspaceId: "w" } as never);
    expect(v.kind).toBe("CORRUPT");
  });
  it("the dispatcher sends script_edit to the script_edit classifier (no database read for a malformed snapshot)", async () => {
    const tx = new Proxy({}, { get: () => { throw new Error("no database read may happen"); } });
    const v = await classifyAcceptedBasis(tx as never, { id: "j", courseId: "c", stage: "script_edit", quoteId: "q", inputSnapshot: null, createdAt: new Date() } as never, { id: "c", workspaceId: "w" } as never);
    expect(v.kind).toBe("CORRUPT");
  });
});
