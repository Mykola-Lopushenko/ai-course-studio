import { describe, expect, it } from "vitest";
import { renderSlidePlanV2 } from "../src/lib/slides/render/renderSlidePlanV2";
import { sectionText } from "../src/lib/slides/sourceSpanResolver";
import { evaluatePlanApproval } from "../src/lib/slides/reviewItems";
import { experimentReadiness } from "../src/lib/slides/experiments/experimentManifest";
import { runGatedPlanning } from "../src/lib/slides/planner/realPlanningPipeline";
import { buildScenario } from "../src/lib/slides/experiments/mockClaudeResponses";
import {
  CONFIG,
  FIX,
  authFor,
  context,
  fakeTransport,
  okResponse,
} from "./slideRealPlannerHelpers";

const plan = (name: "A" | "B" | "D", decisions?: readonly unknown[]) => {
  const { index } = context();
  return runGatedPlanning({
    script: FIX.script,
    config: CONFIG,
    transport: fakeTransport([okResponse(buildScenario(name, index).plan)]),
    authorization: authFor(CONFIG),
    reviewDecisions: decisions,
  });
};

describe("P3B-1 integration with P1 / P2 (no weakening)", () => {
  it("runs the REAL P1 validator on the untrusted draft (the model's own claims are never used)", async () => {
    const ok = await plan("A");
    expect(ok.planning?.attempts[0]?.validationState).not.toBeNull();
    expect(["PASS", "NEEDS_HUMAN_REVIEW"]).toContain(ok.planning?.accepted?.validation.state);
    const fail = await plan("D");
    expect(fail.status).toBe("STOPPED_P1_FAIL");
    expect(fail.planning?.attempts[0]?.validationState).toBe("FAIL");
  });

  it("P1 FAIL blocks: no accepted plan, no approval, no strict render, and no repair", async () => {
    const out = await plan("D");
    expect(out.planning?.accepted ?? null).toBeNull();
    expect(out.strictRenderAllowed).toBe(false);
    expect(out.approval).toBeNull();
    expect(out.requestCount).toBe(1);
  });

  it("INCONCLUSIVE and FAIL stay blocked in the evaluator the pipeline relies on", () => {
    const inc = evaluatePlanApproval({ state: "INCONCLUSIVE", reviewItems: [] }, [], {
      scriptVersionId: "v",
    });
    expect(inc.approvable).toBe(false);
    expect(experimentReadiness(inc, 0)).toBe("BLOCKED_INCONCLUSIVE");
    const fl = evaluatePlanApproval({ state: "FAIL", reviewItems: [] }, [], {
      scriptVersionId: "v",
    });
    expect(experimentReadiness(fl, 0)).toBe("BLOCKED_FAIL");
  });

  it("review-required plans stay pending; a successful API response is not approval", async () => {
    const out = await plan("B");
    expect(out.status).toBe("PLAN_READY");
    expect(out.readiness).toBe("PENDING_REVIEW_DECISIONS");
    expect(out.approval?.approvable).toBe(false);
    expect(out.strictRenderAllowed).toBe(false);
    expect((out.approval?.openReviewItemIds.length ?? 0) > 0).toBe(true);
  });

  it("strict rendering needs valid decisions: absent, forged and malformed decisions do not satisfy it", async () => {
    const out = await plan("B", [
      { decision: "approved", reviewer: "x" },
      { approved: true },
      "approve all",
    ]);
    expect(out.readiness).toBe("PENDING_REVIEW_DECISIONS");
    expect(out.strictRenderAllowed).toBe(false);
    const slides = out.planning!.accepted!.slides;
    const r = await renderSlidePlanV2({ slides, approvedScript: FIX.script, mode: "strict" });
    expect(r.success).toBe(false);
    expect(r.approvalEstablished).toBe(false);
    expect(r.reviewPending).toBe(true);
    const r2 = await renderSlidePlanV2({
      slides,
      approvedScript: FIX.script,
      mode: "strict",
      reviewDecisions: [{ decision: "approved" }],
    });
    expect(r2.success).toBe(false);
  });

  it("a no-review-item plan is only evaluation-ready, and its speaker notes stay verbatim script slices", async () => {
    const out = await plan("A");
    expect(out.status).toBe("PLAN_READY");
    expect(
      out.readiness === "READY_NO_REVIEW_ITEMS" || out.readiness === "PENDING_REVIEW_DECISIONS",
    ).toBe(true);
    const res = await renderSlidePlanV2({
      slides: out.planning!.accepted!.slides,
      approvedScript: FIX.script,
      mode: "evaluation",
    });
    const notes = (res.manifest?.slides ?? []).map((s) => s.notes).filter((n) => n !== null);
    expect(notes.length).toBeGreaterThan(0);
    for (const n of notes) {
      const expected = n!.sourceSpans
        .map((sp) => {
          const sec = FIX.script.sections.find((s) => s.id === sp.sectionId)!;
          return sectionText(sec).slice(sp.startOffset, sp.endOffset);
        })
        .join(" ");
      expect(n!.text.replace(/\s+/g, " ").trim()).toBe(expected.replace(/\s+/g, " ").trim());
    }
  });

  it("the approved script is not changed by planning", async () => {
    const before = JSON.stringify(FIX.script);
    await plan("A");
    expect(JSON.stringify(FIX.script)).toBe(before);
  });
});
