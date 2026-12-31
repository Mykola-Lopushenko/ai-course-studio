import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluatePlanApproval } from "../src/lib/slides/reviewItems";
import { validateSlidePlans } from "../src/lib/slides/slidePlanValidator";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../src/lib/slides/planner/slidePlanPrompt";
import { createOfflineClaudeAdapter } from "../src/lib/slides/planner/offlineClaudeAdapter";
import { planOffline } from "../src/lib/slides/planner/offlinePlanningPipeline";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";
import { buildScenario } from "../src/lib/slides/experiments/mockClaudeResponses";
import { experimentReadiness } from "../src/lib/slides/experiments/experimentManifest";
import { DECISIONS_FORMAT } from "../src/lib/slides/experiments/reviewDecisionLoader";
import {
  formatCliSummary,
  runOfflinePlanningExperiment,
} from "../src/lib/slides/experiments/runOfflinePlanningExperiment";

const FIX = "synthetic-customer-support";
const f = getFixture(FIX);
const index = buildSentenceIndex(f.script);
const V = f.script.scriptVersionId;
const tmp = () => mkdtempSync(join(tmpdir(), "p3a-ready-"));

interface PacketItem {
  reviewItemId: string;
  fingerprint: string;
}
const decisionsFile = (
  items: PacketItem[],
  scriptVersionId: string,
  tweak: (d: Record<string, unknown>, i: number) => void = () => {},
) => ({
  format: DECISIONS_FORMAT,
  offlineSimulationOnly: true,
  decisions: items.map((r, i) => {
    const d: Record<string, unknown> = {
      reviewItemId: r.reviewItemId,
      fingerprint: r.fingerprint,
      decision: "approved",
      reviewerId: "offline-tester",
      decidedAt: "2026-01-01T00:00:00.000Z",
      scriptVersionId,
    };
    tweak(d, i);
    return d;
  }),
});

describe("P3A experiment-facing readiness (audit F-3)", () => {
  it("PASS with no review items is READY_NO_REVIEW_ITEMS, not human approval", async () => {
    const root = tmp();
    try {
      const dir = join(root, "a");
      const res = await runOfflinePlanningExperiment({
        fixture: FIX,
        scenario: "A",
        outputDir: dir,
      });
      const a = res.summary.approval!;
      expect(res.summary.validation!.state).toBe("PASS");
      expect(a.experimentReadiness).toBe("READY_NO_REVIEW_ITEMS");
      expect(a.p1EvaluatorStatus).toBe("APPROVED"); // the unchanged P1 contract, kept for compatibility
      expect(a.reviewDecisionsSatisfied).toBe(false);
      expect(a.readinessMeaning.includes("not human approval of the source content")).toBe(true);
      expect(res.summary.safety.humanApprovalOfSource).toBe(false);
      expect(res.summary.safety.externalApiUseAuthorized).toBe(false);
      expect(res.summary.safety.productionApproval).toBe(false);
      const file = JSON.parse(readFileSync(join(dir, "approval-readiness.json"), "utf8"));
      expect(file.experimentReadiness).toBe("READY_NO_REVIEW_ITEMS");
      expect(file.humanApprovalOfSource).toBe(false);
      expect(file.externalApiUseAuthorized).toBe(false);
      expect("status" in file).toBe(false);
      expect("approvable" in file).toBe(false);
      const report = readFileSync(join(dir, "experiment-report.md"), "utf8");
      expect(report.includes("READY_NO_REVIEW_ITEMS")).toBe(true);
      expect(report.includes("not human approval")).toBe(true);
      expect(/approval=APPROVED|\*\*APPROVED\*\*/.test(report)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("NEEDS_HUMAN_REVIEW without decisions stays pending", async () => {
    const root = tmp();
    try {
      const res = await runOfflinePlanningExperiment({
        fixture: FIX,
        scenario: "B",
        outputDir: join(root, "b"),
      });
      expect(res.summary.approval!.experimentReadiness).toBe("PENDING_REVIEW_DECISIONS");
      expect(res.summary.approval!.reviewDecisionsSatisfied).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("valid offline decisions are labelled simulation-only everywhere", async () => {
    const root = tmp();
    try {
      const first = join(root, "first");
      await runOfflinePlanningExperiment({ fixture: FIX, scenario: "B", outputDir: first });
      const packet = JSON.parse(readFileSync(join(first, "review-packet.json"), "utf8"));
      const file = join(root, "d.json");
      writeFileSync(
        file,
        JSON.stringify(decisionsFile(packet.reviewItems, packet.scriptVersionId)),
      );
      const out = join(root, "strict");
      const res = await runOfflinePlanningExperiment({
        fixture: FIX,
        scenario: "B",
        outputDir: out,
        mode: "strict",
        decisionsPath: file,
      });
      const a = res.summary.approval!;
      expect(a.experimentReadiness).toBe("REVIEW_DECISIONS_SATISFIED_SIMULATION_ONLY");
      expect(a.reviewDecisionsSatisfied).toBe(true);
      expect(res.summary.safety.offlineSimulationOnly).toBe(true);
      expect(res.summary.safety.reviewerIdentityAuthenticated).toBe(false);
      expect(res.summary.safety.humanApprovalOfSource).toBe(false);
      expect(res.summary.safety.externalApiUseAuthorized).toBe(false);
      const readiness = JSON.parse(readFileSync(join(out, "approval-readiness.json"), "utf8"));
      expect(readiness.offlineSimulationOnly).toBe(true);
      expect(readiness.reviewerIdentityAuthenticated).toBe(false);
      const diag = JSON.parse(readFileSync(join(out, "presentation.diagnostics.json"), "utf8"));
      expect(diag.strictGatePassed).toBe(true);
      expect("approvalEstablished" in diag).toBe(false);
      expect(String(diag.note).includes("not human approval")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("FAIL and INCONCLUSIVE map to blocked readiness; the P1 evaluator itself is unchanged", async () => {
    const failEv = evaluatePlanApproval({ state: "FAIL", reviewItems: [] }, [], {
      scriptVersionId: V,
    });
    expect(failEv.status).toBe("BLOCKED_FAIL");
    expect(experimentReadiness(failEv, 0)).toBe("BLOCKED_FAIL");
    const incEv = evaluatePlanApproval({ state: "INCONCLUSIVE", reviewItems: [] }, [], {
      scriptVersionId: V,
    });
    expect(incEv.status).toBe("BLOCKED_INCONCLUSIVE");
    expect(experimentReadiness(incEv, 0)).toBe("BLOCKED_INCONCLUSIVE");
    const bad = evaluatePlanApproval({ state: "PASS", reviewItems: [{} as never] }, [], {
      scriptVersionId: V,
    });
    expect(bad.status).toBe("BLOCKED_INCONSISTENT");
    expect(experimentReadiness(bad, 1)).toBe("BLOCKED_INCONSISTENT");
    // unchanged P1 contract for the two ordinary cases
    const sc = buildScenario("A", index);
    const out = await planOffline({
      script: f.script,
      index,
      prompt: buildSlidePlanPrompt({ index, script: f.script }),
      adapter: createOfflineClaudeAdapter({ plan: sc.plan }),
    });
    expect(evaluatePlanApproval(out.accepted!.validation, [], { scriptVersionId: V }).status).toBe(
      "APPROVED",
    );
    const sb = buildScenario("B", index);
    const outB = await planOffline({
      script: f.script,
      index,
      prompt: buildSlidePlanPrompt({ index, script: f.script }),
      adapter: createOfflineClaudeAdapter({ plan: sb.plan }),
    });
    expect(evaluatePlanApproval(outB.accepted!.validation, [], { scriptVersionId: V }).status).toBe(
      "PENDING_REVIEW",
    );
  });

  it("a rejected item is REVIEW_REJECTED", () => {
    expect(
      experimentReadiness(
        { status: "PENDING_REVIEW", approvable: false, rejectedReviewItemIds: ["x"] },
        3,
      ),
    ).toBe("REVIEW_REJECTED");
    expect(
      experimentReadiness(
        { status: "PENDING_REVIEW", approvable: false, rejectedReviewItemIds: [] },
        3,
      ),
    ).toBe("PENDING_REVIEW_DECISIONS");
  });

  it("the CLI line shows readiness and says it is not human approval", async () => {
    const root = tmp();
    try {
      const res = await runOfflinePlanningExperiment({
        fixture: FIX,
        scenario: "A",
        outputDir: join(root, "a"),
      });
      const line = formatCliSummary(res);
      expect(line.includes("readiness=READY_NO_REVIEW_ITEMS")).toBe(true);
      expect(line.includes("not human approval")).toBe(true);
      expect(line.includes("approval=APPROVED")).toBe(false);
      expect(line.includes("paidCalls=0")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("P3A stale decisions through the runner (audit test fix A)", () => {
  async function strictWith(tweak: (d: Record<string, unknown>, i: number) => void) {
    const root = tmp();
    try {
      const first = join(root, "first");
      await runOfflinePlanningExperiment({ fixture: FIX, scenario: "B", outputDir: first });
      const packet = JSON.parse(readFileSync(join(first, "review-packet.json"), "utf8"));
      const file = join(root, "d.json");
      writeFileSync(
        file,
        JSON.stringify(decisionsFile(packet.reviewItems, packet.scriptVersionId, tweak)),
      );
      const out = join(root, "strict");
      const res = await runOfflinePlanningExperiment({
        fixture: FIX,
        scenario: "B",
        outputDir: out,
        mode: "strict",
        decisionsPath: file,
      });
      return {
        res,
        pptx: existsSync(join(out, "presentation.pptx")),
        items: packet.reviewItems.length,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("control: untouched, genuine decisions DO unlock strict rendering", async () => {
    const r = await strictWith(() => {});
    expect(r.res.summary.approval!.p1Approvable).toBe(true);
    expect(r.pptx).toBe(true);
  });

  it("a decision whose fingerprint no longer matches the item (content changed since review) is stale and keeps strict blocked", async () => {
    const r = await strictWith((d, i) => {
      if (i === 0)
        d.fingerprint =
          (String(d.fingerprint)[0] === "0" ? "1" : "0") + String(d.fingerprint).slice(1);
    });
    const a = r.res.summary.approval!;
    expect(a.p1Approvable).toBe(false);
    expect(a.staleDecisions).toBeGreaterThanOrEqual(1);
    expect(a.experimentReadiness).toBe("PENDING_REVIEW_DECISIONS");
    expect(r.res.summary.render.attempted).toBe(false);
    expect(r.pptx).toBe(false);
  });

  it("decisions recorded against another script version are stale and keep strict blocked", async () => {
    const r = await strictWith((d) => {
      d.scriptVersionId = "synthetic-other-version";
    });
    expect(r.res.summary.approval!.p1Approvable).toBe(false);
    expect(r.res.summary.render.attempted).toBe(false);
    expect(r.pptx).toBe(false);
  });

  it("changing the plan content after review makes the earlier approval stale (real P1 re-validation)", async () => {
    const sc = buildScenario("B", index);
    const out = await planOffline({
      script: f.script,
      index,
      prompt: buildSlidePlanPrompt({ index, script: f.script }),
      adapter: createOfflineClaudeAdapter({ plan: sc.plan }),
    });
    const accepted = out.accepted!;
    const items = accepted.validation.reviewItems.map((r) => ({
      reviewItemId: r.id,
      fingerprint: r.fingerprint,
    }));
    const decisions = decisionsFile(items, V).decisions;
    expect(
      evaluatePlanApproval(accepted.validation, decisions, { scriptVersionId: V }).approvable,
    ).toBe(true);
    const changed = JSON.parse(JSON.stringify(accepted.slides));
    const el = changed[1].plan.elements.find((e: { id: string }) => e.id === "c1");
    el.text = "Put the answer first.";
    const revalidated = validateSlidePlans(changed, f.script);
    expect(revalidated.state).toBe("NEEDS_HUMAN_REVIEW");
    const ev = evaluatePlanApproval(revalidated, decisions, { scriptVersionId: V });
    expect(ev.approvable).toBe(false);
    expect(ev.staleDecisionItemIds.length + ev.openReviewItemIds.length).toBeGreaterThanOrEqual(1);
  });
});

describe("P3A real FAIL cannot be overridden through the pipeline (audit test fix B)", () => {
  it("Case D is a FAIL from the real P1 validator, and genuine decisions supplied to the runner cannot rescue it", async () => {
    const root = tmp();
    try {
      const bDir = join(root, "b");
      await runOfflinePlanningExperiment({ fixture: FIX, scenario: "B", outputDir: bDir });
      const packet = JSON.parse(readFileSync(join(bDir, "review-packet.json"), "utf8"));
      const file = join(root, "d.json");
      writeFileSync(
        file,
        JSON.stringify(decisionsFile(packet.reviewItems, packet.scriptVersionId)),
      );
      for (const mode of ["evaluation", "strict"] as const) {
        const dir = join(root, `d-${mode}`);
        const res = await runOfflinePlanningExperiment({
          fixture: FIX,
          scenario: "D",
          outputDir: dir,
          mode,
          decisionsPath: file,
        });
        const first = res.summary.planner!.attempts[0]!;
        expect(first.endedAt).toBe("validate");
        expect(first.validationState).toBe("FAIL"); // produced by validateSlidePlans, not constructed here
        expect(first.diagnosticCodes).toContain("p1-fail");
        expect(res.summary.planner!.status).toBe("STOPPED_P1_FAIL");
        expect(res.summary.blocked!.stage).toBe("planner");
        expect(res.summary.approval).toBe(null);
        expect(res.summary.render.attempted).toBe(false);
        expect(existsSync(join(dir, "presentation.pptx"))).toBe(false);
        expect(existsSync(join(dir, "approval-readiness.json"))).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
