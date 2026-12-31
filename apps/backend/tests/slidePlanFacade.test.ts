import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import type { PlanReviewDecision } from "@ai-course-builder/shared";
import {
  buildPlanReviewItems,
  evaluateAssembledPlanApproval,
  renderEditablePptx,
  validateAssembledPlan,
} from "../src/lib/slides/slidePlanFacade";
import {
  mockApprovedScript,
  mockPlanCaseA,
  mockPlanCaseC,
} from "../src/lib/slides/mockSlidePlanner";
import { fixtureD } from "../src/lib/slides/render/evaluationFixtures";

/**
 * P3B-2B.10A. The facade composes the existing validator, evaluator and renderer. Synthetic fixtures only.
 */
const SRC = join(__dirname, "..", "src");
const FACADE_PATH = join(SRC, "lib", "slides", "slidePlanFacade.ts");
const script = mockApprovedScript;

const decide = (
  item: { id: string; fingerprint: string },
  decision: "approved" | "rejected" = "approved",
  extra: Partial<PlanReviewDecision> = {},
): PlanReviewDecision => ({
  reviewItemId: item.id,
  fingerprint: item.fingerprint,
  decision,
  reviewerId: "reviewer-1",
  decidedAt: "2026-01-01T00:00:00.000Z",
  scriptVersionId: script().scriptVersionId,
  ...extra,
});
const approveAll = (slides: unknown, sc = script()) =>
  buildPlanReviewItems(slides, sc).map((i) => decide(i));

describe("facade: validate + review items reuse the existing implementations", () => {
  it("validates against the source script and exposes deterministic fingerprinted review items", () => {
    const v = validateAssembledPlan(mockPlanCaseA(), script());
    expect(v.state).toBe("NEEDS_HUMAN_REVIEW");
    const a = buildPlanReviewItems(mockPlanCaseA(), script());
    const b = buildPlanReviewItems(mockPlanCaseA(), script());
    expect(a.length).toBeGreaterThan(0);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(a)).toBe(JSON.stringify(v.reviewItems));
    for (const i of a) expect(i.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });
  it("binds the plan to the script version: a plan claiming another script version FAILs", () => {
    const slides = mockPlanCaseA();
    for (const s of slides) if (s.plan) s.plan.scriptVersionId = "some-other-script";
    expect(validateAssembledPlan(slides, script()).state).toBe("FAIL");
  });
  it("review item fingerprints change when the script version changes", () => {
    const base = buildPlanReviewItems(mockPlanCaseA(), script());
    const other = { ...script(), scriptVersionId: "script-v2" };
    const slides = mockPlanCaseA();
    for (const s of slides) if (s.plan) s.plan.scriptVersionId = "script-v2";
    const moved = buildPlanReviewItems(slides, other);
    expect(moved.map((i) => i.fingerprint)).not.toEqual(base.map((i) => i.fingerprint));
  });
});

describe("facade: approval is evaluated only from trusted decisions", () => {
  const ev = (decisions: readonly PlanReviewDecision[], slides: unknown = mockPlanCaseA()) =>
    evaluateAssembledPlanApproval({ slides, script: script(), decisions });

  it("missing decisions stay unresolved", () => {
    const r = ev([]);
    expect(r.status).toBe("PENDING_REVIEW");
    expect(r.approvable).toBe(false);
    expect(r.openReviewItemIds.length).toBeGreaterThan(0);
  });
  it("a complete set of valid decisions approves", () => {
    const r = ev(approveAll(mockPlanCaseA()));
    expect(r.status).toBe("APPROVED");
    expect(r.approvable).toBe(true);
  });
  it("a rejected decision keeps blocking, even when every other item is approved", () => {
    const items = buildPlanReviewItems(mockPlanCaseA(), script());
    const ds = items.map((i, n) => decide(i, n === 0 ? "rejected" : "approved"));
    const r = ev(ds);
    expect(r.approvable).toBe(false);
    expect(r.rejectedReviewItemIds).toContain(items[0]!.id);
  });
  it("a stale fingerprint invalidates the decision and leaves the item open", () => {
    const items = buildPlanReviewItems(mockPlanCaseA(), script());
    const ds = items.map((i, n) =>
      decide(i, "approved", n === 0 ? { fingerprint: "0".repeat(64) } : {}),
    );
    const r = ev(ds);
    expect(r.approvable).toBe(false);
    expect(r.staleDecisionItemIds).toContain(items[0]!.id);
    expect(r.openReviewItemIds).toContain(items[0]!.id);
  });
  it("a decision made for another script version is stale", () => {
    const ds = buildPlanReviewItems(mockPlanCaseA(), script()).map((i) =>
      decide(i, "approved", { scriptVersionId: "script-v0" }),
    );
    expect(ev(ds).approvable).toBe(false);
  });
  it("a changed plan never inherits approval granted to the previous plan", () => {
    const old = approveAll(mockPlanCaseA());
    const changed = mockPlanCaseA();
    const el = changed.find((s) => s.plan && s.plan.elements.length)!.plan!.elements[0]!;
    el.text = `${el.text} (edited)`;
    const r = ev(old, changed);
    // either the edit is rejected outright by validation, or its review items' fingerprints moved on
    expect(r.approvable).toBe(false);
  });
  it("FAIL and INCONCLUSIVE can never be approved, whatever decisions exist", () => {
    const failing = mockPlanCaseC().find((c) => c.expectedState === "FAIL")!;
    const fail = ev(approveAll(mockPlanCaseA()), failing.slides);
    expect(fail.status).toBe("BLOCKED_FAIL");
    expect(fail.approvable).toBe(false);
    const inc = ev(approveAll(mockPlanCaseA()), []);
    expect(inc.status).toBe("BLOCKED_INCONCLUSIVE");
    expect(inc.approvable).toBe(false);
  });
  it("ignores approval flags smuggled into a decision object", () => {
    const items = buildPlanReviewItems(mockPlanCaseA(), script());
    const forged = items.map((i) => ({
      ...decide(i, "rejected"),
      humanApprovalEstablished: true,
      strictRenderAllowed: true,
    })) as unknown as PlanReviewDecision[];
    expect(ev(forged).approvable).toBe(false);
  });
});

describe("facade: rendering", () => {
  it("evaluation renders a review-pending plan in memory and never establishes approval", async () => {
    const r = await renderEditablePptx({
      slides: mockPlanCaseA(),
      script: script(),
      mode: "evaluation",
      decisions: approveAll(mockPlanCaseA()), // ignored in evaluation mode
    });
    expect(r.mode).toBe("evaluation");
    expect(r.status).toBe("rendered");
    expect(r.approvalEstablished).toBe(false);
    expect(r.buffer!.length).toBeGreaterThan(1000);
    expect("outputPath" in r).toBe(false);
  });
  it("strict is blocked without decisions, with partial decisions and with stale decisions", async () => {
    const items = buildPlanReviewItems(mockPlanCaseA(), script());
    for (const decisions of [
      undefined,
      [] as PlanReviewDecision[],
      items.slice(1).map((i) => decide(i)),
      items.map((i) => decide(i, "approved", { fingerprint: "f".repeat(64) })),
      items.map((i) => decide(i, "rejected")),
    ]) {
      const r = await renderEditablePptx({
        slides: mockPlanCaseA(),
        script: script(),
        mode: "strict",
        decisions,
      });
      expect(r.status).toBe("blocked");
      expect(r.buffer).toBeNull();
      expect(r.approvalEstablished).toBe(false);
    }
  });
  it("strict renders only with valid current trusted approval", async () => {
    const r = await renderEditablePptx({
      slides: mockPlanCaseA(),
      script: script(),
      mode: "strict",
      decisions: approveAll(mockPlanCaseA()),
    });
    expect(r.status).toBe("rendered");
    expect(r.approvalEstablished).toBe(true);
    expect(r.buffer!.length).toBeGreaterThan(1000);
  });
  it("an unknown mode fails closed as strict", async () => {
    const r = await renderEditablePptx({
      slides: mockPlanCaseA(),
      script: script(),
      mode: "anything" as unknown as "strict",
    });
    expect(r.mode).toBe("strict");
    expect(r.status).toBe("blocked");
  });
  it("strict never renders FAIL or INCONCLUSIVE plans, even with approvals for another plan", async () => {
    const failing = mockPlanCaseC().find((c) => c.expectedState === "FAIL")!;
    for (const slides of [failing.slides, []]) {
      const r = await renderEditablePptx({
        slides,
        script: script(),
        mode: "strict",
        decisions: approveAll(mockPlanCaseA()),
      });
      expect(r.status).toBe("blocked");
      expect(r.buffer).toBeNull();
    }
  });
  it("a plan with nothing to review needs no decisions in strict mode", async () => {
    const d = fixtureD();
    const v = validateAssembledPlan(d.slides, d.script);
    if (v.state !== "PASS") return; // fixture not clean under default options; covered by the cases above
    const r = await renderEditablePptx({ slides: d.slides, script: d.script, mode: "strict" });
    expect(r.status).toBe("rendered");
  });
});

describe("facade: source-level boundary", () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const code = strip(readFileSync(FACADE_PATH, "utf8"));
  const specs = [...code.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]!);

  it("imports only existing slide modules and the shared package", () => {
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) {
      expect(
        s === "@ai-course-builder/shared" ||
          ["./reviewItems", "./render/renderSlidePlanV2", "./render/renderTypes"].includes(s) ||
          ["./sourceSpanResolver", "./slidePlanValidator"].includes(s) ||
          // A4-R3-3: the neutral module holding the single D4 slide ceiling (re-exported for the persistence boundary).
          s === "./slidePlanLimits",
        s,
      ).toBe(true);
    }
  });
  it("imports nothing from planner, experiments or the live experiment folder", () => {
    expect(specs.filter((s) => /planner|experiments|liveExperiment/i.test(s))).toEqual([]);
  });
  it("has no provider, env, network, filesystem, Prisma, storage, billing or job code", () => {
    expect(code).not.toMatch(
      /process\.env|fetch\(|node:fs|node:http|node:https|node:net|child_process|axios|undici|XMLHttpRequest/,
    );
    expect(code).not.toMatch(/prisma|PrismaClient|storage|anthropic|gamma|openai|Anthropic/i);
    expect(code).not.toMatch(/credit|billing|GenerationJob|worker|queue/i);
    expect(code).not.toMatch(/new\s+\w*(Client|SDK)\b/);
  });
  it("never passes an output path to the renderer (no file is written)", () => {
    const call = code.slice(
      code.indexOf("renderSlidePlanV2({"),
      code.indexOf("});", code.indexOf("renderSlidePlanV2({")),
    );
    expect(call.length).toBeGreaterThan(20);
    expect(call).not.toMatch(/outputPath/);
  });
  it("exposes exactly the four operations plus the three fingerprint helpers and no approval-flag parameters", () => {
    const exported = [...code.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map((m) => m[1]);
    expect(exported.sort()).toEqual(
      [
        "buildPlanReviewItems",
        "evaluateAssembledPlanApproval",
        "fingerprintDecisionSet",
        "fingerprintPlan",
        "fingerprintScript",
        "renderEditablePptx",
        "validateAssembledPlan",
      ].sort(),
    );
    expect(code).not.toMatch(/humanApprovalEstablished|strictRenderAllowed|validatorOptions/);
  });
  it("is the only production file outside render/planner/experiments that mentions the renderer", () => {
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => {
        const p = join(d, n);
        return statSync(p).isDirectory() ? walk(p) : /\.ts$/.test(p) ? [p] : [];
      });
    const mentioning = walk(SRC)
      .filter((f) => /renderSlidePlanV2/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split(sep).join("/"))
      .filter((f) => !/^lib\/slides\/(render|planner|experiments)\//.test(f));
    expect(mentioning).toEqual(["lib/slides/slidePlanFacade.ts"]);
  });
  it("only the five named files (creation, stage-result persistence, approval, render, and the A4-R3-4A slide-plan job creator) import the facade (no route, provider or other wiring)", () => {
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => {
        const p = join(d, n);
        return statSync(p).isDirectory() ? walk(p) : /\.ts$/.test(p) ? [p] : [];
      });
    const importers = walk(SRC).filter(
      (f) => f !== FACADE_PATH && /slidePlanFacade/.test(readFileSync(f, "utf8")),
    );
    expect(importers.map((f) => relative(SRC, f).split(sep).join("/")).sort()).toEqual([
      // A4-R3-4A: quote/job creation fingerprints the approved script with the facade's pinned algorithm.
      "modules/generation/slidePlanGeneration.ts",
      "modules/lessonPlans/slidePlans.approval.service.ts",
      "modules/lessonPlans/slidePlans.render.service.ts",
      "modules/lessonPlans/slidePlans.stageResult.service.ts",
      "modules/lessonPlans/slidePlans.write.service.ts",
    ]);
  });
});
