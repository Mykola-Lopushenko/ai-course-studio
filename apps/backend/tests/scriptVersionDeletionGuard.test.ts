import { describe, expect, it } from "vitest";
import {
  classifyJobReference,
  findScriptDeletionBlocker,
  isDependentScriptFkViolation,
} from "../src/modules/lifecycle/scriptVersionDeletionGuard";

/**
 * UX-3C.5A.4B.5.6 (F49 / D70). Pure classifier + FK mapping + the read-only blocker adapter (recording stub, no database).
 */
const snap = (stageInput: unknown) => ({ stageInput });
const job = (id: string, stage: string, inputSnapshot: unknown) => ({ id, stage, inputSnapshot });

function stubTx(counts: { deck?: number; audio?: number; plan?: number; decision?: number }, jobs: { id: string; stage: string; inputSnapshot: unknown }[]) {
  const calls: string[] = [];
  const tx = {
    slideDeckVersion: { count: async () => (calls.push("deck"), counts.deck ?? 0) },
    audioVersion: { count: async () => (calls.push("audio"), counts.audio ?? 0) },
    slidePlanVersion: { count: async () => (calls.push("plan"), counts.plan ?? 0) },
    slidePlanReviewDecision: { count: async () => (calls.push("decision"), counts.decision ?? 0) },
    generationJob: {
      findMany: async (args: { where: { status: { in: string[] } } }) => {
        calls.push("jobs");
        expect(args.where.status.in).toContain("OPERATOR_HOLD");
        return jobs;
      },
    },
  };
  return { tx: tx as never, calls };
}

describe("B5.6 F49: classifyJobReference", () => {
  it("references the target for slides, voice, slide_plan and script_edit", () => {
    expect(classifyJobReference(job("j", "slides", snap({ scriptVersionId: "s1" })), "s1")).toBe("REFERENCES");
    expect(classifyJobReference(job("j", "voice", snap({ scriptVersionId: "s1" })), "s1")).toBe("REFERENCES");
    expect(classifyJobReference(job("j", "slide_plan", snap({ scriptVersionId: "s1" })), "s1")).toBe("REFERENCES");
    expect(classifyJobReference(job("j", "script_edit", snap({ baseScriptVersionId: "s1" })), "s1")).toBe("REFERENCES");
  });
  it("is unrelated for another id and for stages that cannot reference a script", () => {
    expect(classifyJobReference(job("j", "slides", snap({ scriptVersionId: "s2" })), "s1")).toBe("UNRELATED");
    expect(classifyJobReference(job("j", "video", snap({ scriptVersionId: "s1" })), "s1")).toBe("UNRELATED");
    expect(classifyJobReference(job("j", "script", snap({ scriptVersionId: "s1" })), "s1")).toBe("UNRELATED");
  });
  it("treats missing or malformed evidence as MALFORMED (fail closed)", () => {
    expect(classifyJobReference(job("j", "slides", null), "s1")).toBe("MALFORMED");
    expect(classifyJobReference(job("j", "slides", {}), "s1")).toBe("MALFORMED");
    expect(classifyJobReference(job("j", "slides", snap({})), "s1")).toBe("MALFORMED");
    expect(classifyJobReference(job("j", "slides", snap({ scriptVersionId: "" })), "s1")).toBe("MALFORMED");
    expect(classifyJobReference(job("j", "slides", snap({ scriptVersionId: 5 })), "s1")).toBe("MALFORMED");
    expect(classifyJobReference(job("j", "script_edit", snap({ scriptVersionId: "s1" })), "s1")).toBe("MALFORMED");
  });
});

describe("B5.6 F49: isDependentScriptFkViolation", () => {
  it("maps only P2003 on the four dependent constraints", () => {
    for (const c of ["SlideDeckVersion_scriptVersionId_fkey", "AudioVersion_scriptVersionId_fkey", "SlidePlanVersion_scriptVersionId_fkey", "SlidePlanReviewDecision_scriptVersionId_fkey"]) {
      expect(isDependentScriptFkViolation({ code: "P2003", meta: { field_name: c } })).toBe(true);
      expect(isDependentScriptFkViolation({ code: "P2003", meta: { constraint: c } })).toBe(true);
    }
  });
  it("does not map other errors", () => {
    expect(isDependentScriptFkViolation({ code: "P2003", meta: { field_name: "Other_fkey" } })).toBe(false);
    expect(isDependentScriptFkViolation({ code: "P2003" })).toBe(false);
    expect(isDependentScriptFkViolation({ code: "P2002", meta: { constraint: "SlideDeckVersion_scriptVersionId_fkey" } })).toBe(false);
    expect(isDependentScriptFkViolation(new Error("lock timeout"))).toBe(false);
    expect(isDependentScriptFkViolation(null)).toBe(false);
    expect(isDependentScriptFkViolation("P2003")).toBe(false);
  });
});

describe("B5.6 F49: findScriptDeletionBlocker", () => {
  it("returns null with no dependents and unrelated jobs (unconsumed quotes are never read)", async () => {
    const { tx, calls } = stubTx({}, [job("j1", "slides", snap({ scriptVersionId: "other" })), job("j2", "video", snap({}))]);
    expect(await findScriptDeletionBlocker(tx, "c1", "s1")).toBeNull();
    expect(calls).toEqual(["deck", "audio", "plan", "decision", "jobs"]);
  });
  it("blocks on deck, audio, slide plan and slide-plan review decision", async () => {
    expect(await findScriptDeletionBlocker(stubTx({ deck: 1 }, []).tx, "c", "s")).toBe("DOWNSTREAM_DECK_OR_AUDIO");
    expect(await findScriptDeletionBlocker(stubTx({ audio: 1 }, []).tx, "c", "s")).toBe("DOWNSTREAM_DECK_OR_AUDIO");
    expect(await findScriptDeletionBlocker(stubTx({ plan: 1 }, []).tx, "c", "s")).toBe("DOWNSTREAM_SLIDE_PLAN");
    expect(await findScriptDeletionBlocker(stubTx({ decision: 1 }, []).tx, "c", "s")).toBe("DOWNSTREAM_SLIDE_PLAN");
  });
  it("blocks on an active job that references the target, and on malformed evidence", async () => {
    expect(await findScriptDeletionBlocker(stubTx({}, [job("j", "voice", snap({ scriptVersionId: "s1" }))]).tx, "c", "s1")).toBe("ACTIVE_JOB");
    expect(await findScriptDeletionBlocker(stubTx({}, [job("j", "script_edit", snap({ baseScriptVersionId: "s1" }))]).tx, "c", "s1")).toBe("ACTIVE_JOB");
    expect(await findScriptDeletionBlocker(stubTx({}, [job("j", "slides", null)]).tx, "c", "s1")).toBe("ACTIVE_JOB");
  });
  it("short-circuits on the first blocker", async () => {
    const { tx, calls } = stubTx({ deck: 2 }, []);
    await findScriptDeletionBlocker(tx, "c", "s");
    expect(calls).toEqual(["deck", "audio"]);
  });
});
