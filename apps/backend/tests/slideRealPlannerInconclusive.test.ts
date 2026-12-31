import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderSlidePlanV2 } from "../src/lib/slides/render/renderSlidePlanV2";
import { evaluatePlanApproval } from "../src/lib/slides/reviewItems";
import { validateSlidePlans } from "../src/lib/slides/slidePlanValidator";
import { experimentReadiness } from "../src/lib/slides/experiments/experimentManifest";
import { buildScenario } from "../src/lib/slides/experiments/mockClaudeResponses";
import { runGatedPlanning } from "../src/lib/slides/planner/realPlanningPipeline";
import {
  CONFIG,
  FIX,
  authFor,
  context,
  fakeTransport,
  okResponse,
} from "./slideRealPlannerHelpers";

/**
 * P3B-1 audit: a genuine P1 INCONCLUSIVE must stop the experiment before rendering.
 *
 * WHY TWO BOUNDARIES: from a VALID draft the real pipeline cannot reach INCONCLUSIVE. The sentence index is built
 * first and throws on an unusable script, and the assembler emits only v2 plan slides, so P1's INCONCLUSIVE causes
 * (unusable script, no slides, no plan, legacy slides mixed in, validator error) are not producible by a model.
 * The tests therefore use (1) the real orchestration with a script that changes while the request is in flight, and
 * (2) the real P1 validator + real evaluator + real strict renderer on a deck that legitimately mixes a legacy
 * slide in (P1's documented "coverage-incomplete-legacy-slides" INCONCLUSIVE).
 */
describe("P3B-1 INCONCLUSIVE gating (real P1, real orchestration)", () => {
  it("orchestration: a script that changes during the call stops the run (never PLAN_READY, no render)", async () => {
    const { index } = context();
    const script = structuredClone(FIX.script);
    const inner = fakeTransport([okResponse(buildScenario("A", index).plan)]);
    const transport = {
      requests: inner.requests,
      async send(req: Parameters<typeof inner.send>[0]) {
        script.scriptVersionId = ""; // the approved script becomes unusable mid-run
        return inner.send(req);
      },
    };
    const out = await runGatedPlanning({
      script,
      config: CONFIG,
      transport,
      authorization: authFor(CONFIG),
    });
    expect(out.status).not.toBe("PLAN_READY");
    expect(out.planning?.accepted ?? null).toBeNull();
    expect(out.strictRenderAllowed).toBe(false);
    expect(out.requestCount).toBe(1); // no automatic repair or retry
    expect(out.diagnostics.some((d) => d.severity === "blocking")).toBe(true);
  });

  it("boundary: real P1 returns INCONCLUSIVE for a legacy slide mixed into a valid plan", async () => {
    const { index } = context();
    const out = await runGatedPlanning({
      script: FIX.script,
      config: CONFIG,
      transport: fakeTransport([okResponse(buildScenario("A", index).plan)]),
      authorization: authFor(CONFIG),
    });
    expect(out.status).toBe("PLAN_READY");
    const slides = out.planning!.accepted!.slides;
    const legacy = {
      ...structuredClone(slides[0]!),
      order: slides.length + 1,
      id: "legacy-slide",
    } as Record<string, unknown>;
    delete legacy.plan;
    const mixed = [...slides, legacy];
    const v = validateSlidePlans(mixed, FIX.script);
    expect(v.state).toBe("INCONCLUSIVE");
    expect(v.items.some((i) => i.check === "coverage-incomplete-legacy-slides")).toBe(true);

    // no decision (even a well-formed-looking approval for every review item) can override it
    const forged = v.reviewItems.map((r) => ({
      reviewItemId: r.id,
      fingerprint: r.fingerprint,
      decision: "approved",
      reviewer: "someone",
    }));
    const ev = evaluatePlanApproval(v, forged, { scriptVersionId: FIX.script.scriptVersionId });
    expect(ev.status).toBe("BLOCKED_INCONCLUSIVE");
    expect(ev.approvable).toBe(false);
    expect(experimentReadiness(ev, v.reviewItems.length)).toBe("BLOCKED_INCONCLUSIVE");

    // strict rendering is refused and no PPTX is produced
    const dir = mkdtempSync(join(tmpdir(), "p3b1-inc-"));
    try {
      const outputPath = join(dir, "deck.pptx");
      const r = await renderSlidePlanV2({
        slides: mixed,
        approvedScript: FIX.script,
        mode: "strict",
        outputPath,
        reviewDecisions: forged,
      });
      expect(r.success).toBe(false);
      expect(r.validationState).toBe("INCONCLUSIVE");
      expect(r.approvalEstablished).toBe(false);
      expect(r.buffer).toBeNull();
      expect(r.outputPath).toBeNull();
      expect(existsSync(outputPath)).toBe(false);
      expect(r.diagnostics.some((d) => d.code === "validation-inconclusive")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("FAIL is likewise blocked and consumes no repair (existing gating preserved)", async () => {
    const { index } = context();
    const out = await runGatedPlanning({
      script: FIX.script,
      config: CONFIG,
      transport: fakeTransport([okResponse(buildScenario("D", index).plan), okResponse("{}")]),
      authorization: authFor(CONFIG),
    });
    expect(out.status).toBe("STOPPED_P1_FAIL");
    expect(out.requestCount).toBe(1);
    expect(out.strictRenderAllowed).toBe(false);
    expect(out.diagnostics.some((d) => d.code === "p1-fail")).toBe(true);
  });
});
