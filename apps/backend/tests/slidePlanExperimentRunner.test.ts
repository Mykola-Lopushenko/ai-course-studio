import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSafeOutputDir,
  runOfflinePlanningExperiment,
  UnsafeOutputError,
  type RunOptions,
} from "../src/lib/slides/experiments/runOfflinePlanningExperiment";
import { DECISIONS_FORMAT } from "../src/lib/slides/experiments/reviewDecisionLoader";

const tmp = (): string => mkdtempSync(join(tmpdir(), "p3a-test-"));
const FIX = "synthetic-customer-support";
async function run(scenario: string, extra: Partial<RunOptions> = {}) {
  const root = tmp();
  try {
    const dir = join(root, "out");
    const res = await runOfflinePlanningExperiment({
      fixture: FIX,
      scenario,
      outputDir: dir,
      ...extra,
    });
    const files = readdirSync(dir).sort();
    const contents = new Map(files.map((n) => [n, readFileSync(join(dir, n))]));
    const read = (n: string) => contents.get(n)!.toString("utf8");
    return { res, files, read, size: (n: string) => contents.get(n)!.length };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const throws = async (fn: () => unknown) => {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  return null;
};

describe("P3A experiment runner", () => {
  it("Case A: runs end to end offline and writes the expected artifacts", async () => {
    const r = await run("A");
    const s = r.res.summary;
    expect(s.planner!.status).toBe("PLAN_READY");
    expect(s.validation!.state).toBe("PASS");
    expect(s.render.attempted).toBe(true);
    expect(s.render.status).toBe("rendered");
    expect(s.render.mode).toBe("evaluation");
    expect(s.render.slideCount).toBe(6);
    for (const n of [
      "script.json",
      "script-fingerprint.json",
      "sentence-index.json",
      "claude-prompt.txt",
      "mock-claude-response.json",
      "assembled-slide-plan.json",
      "validation.json",
      "review-packet.json",
      "approval-readiness.json",
      "presentation.pptx",
      "presentation.manifest.json",
      "presentation.diagnostics.json",
      "experiment-summary.json",
      "experiment-report.md",
    ])
      expect(r.files).toContain(n);
    expect(r.size("presentation.pptx")).toBeGreaterThan(5000);
    expect([...s.artifactsWritten].sort()).toEqual(r.files);
  });

  it("records the safety facts and never claims approval for evaluation output", async () => {
    const r = await run("A");
    const s = JSON.parse(r.read("experiment-summary.json"));
    expect(s.safety.paidCalls).toBe(0);
    expect(s.safety.networkCalls).toBe(0);
    expect(s.safety.apiKeysRead).toBe(false);
    expect(s.safety.offlineSimulationOnly).toBe(true);
    expect(s.safety.productionApproval).toBe(false);
    expect(s.safety.reviewerIdentityAuthenticated).toBe(false);
    expect(s.render.strictGatePassed).toBe(false);
    expect(s.fixture.status).toBe("SYNTHETIC_TEST_FIXTURE_NOT_APPROVED_FOR_EXTERNAL_USE");
    expect(r.read("experiment-report.md").includes("not approved for use")).toBe(true);
    const script = JSON.parse(r.read("script.json"));
    expect(JSON.stringify(script).includes('"approved"')).toBe(false);
  });

  it("is deterministic across runs (no timestamps in artifacts)", async () => {
    const a = await run("B");
    const b = await run("B");
    for (const n of [
      "experiment-summary.json",
      "assembled-slide-plan.json",
      "review-packet.json",
      "validation.json",
      "approval-readiness.json",
      "claude-prompt.txt",
    ])
      expect(a.read(n)).toBe(b.read(n));
  });

  it("Case B: evaluation render is review-pending and NOT approved", async () => {
    const r = await run("B");
    const s = r.res.summary;
    expect(s.validation!.state).toBe("NEEDS_HUMAN_REVIEW");
    expect(s.approval!.experimentReadiness).toBe("PENDING_REVIEW_DECISIONS");
    expect(s.approval!.p1EvaluatorStatus).toBe("PENDING_REVIEW");
    expect(s.render.reviewPending).toBe(true);
    expect(s.render.strictGatePassed).toBe(false);
  });

  it("Case B strict: blocked without decisions and no deck is produced", async () => {
    const r = await run("B", { mode: "strict" });
    expect(r.res.summary.render.attempted).toBe(false);
    expect(r.res.summary.blocked!.stage).toBe("approval");
    expect(r.files.includes("presentation.pptx")).toBe(false);
  });

  it("Case B strict with a complete offline decision file renders as approved", async () => {
    const root = tmp();
    try {
      const first = join(root, "first");
      await runOfflinePlanningExperiment({ fixture: FIX, scenario: "B", outputDir: first });
      const packet = JSON.parse(readFileSync(join(first, "review-packet.json"), "utf8"));
      const decisionsFile = join(root, "decisions.json");
      writeFileSync(
        decisionsFile,
        JSON.stringify({
          format: DECISIONS_FORMAT,
          offlineSimulationOnly: true,
          decisions: packet.reviewItems.map((r: { reviewItemId: string; fingerprint: string }) => ({
            reviewItemId: r.reviewItemId,
            fingerprint: r.fingerprint,
            decision: "approved",
            reviewerId: "offline-tester",
            decidedAt: "2026-01-01T00:00:00.000Z",
            scriptVersionId: packet.scriptVersionId,
          })),
        }),
      );
      const out = join(root, "strict");
      const res = await runOfflinePlanningExperiment({
        fixture: FIX,
        scenario: "B",
        outputDir: out,
        mode: "strict",
        decisionsPath: decisionsFile,
      });
      expect(res.summary.approval!.p1EvaluatorStatus).toBe("APPROVED");
      expect(res.summary.approval!.experimentReadiness).toBe(
        "REVIEW_DECISIONS_SATISFIED_SIMULATION_ONLY",
      );
      expect(res.summary.render.mode).toBe("strict");
      expect(res.summary.render.strictGatePassed).toBe(true);
      expect(res.summary.safety.productionApproval).toBe(false);
      expect(res.summary.safety.reviewerIdentityAuthenticated).toBe(false);
      expect(existsSync(join(out, "presentation.pptx"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Cases C, D, E and F-fail stop without fabricating downstream artifacts", async () => {
    for (const sc of ["C", "D", "E", "F-fail", "G"]) {
      const r = await run(sc);
      expect(r.res.summary.blocked!.stage).toBe("planner");
      expect(r.res.summary.render.attempted).toBe(false);
      for (const n of [
        "assembled-slide-plan.json",
        "validation.json",
        "review-packet.json",
        "approval-readiness.json",
        "presentation.pptx",
        "presentation.manifest.json",
      ])
        expect(r.files.includes(n)).toBe(false);
      expect(r.files).toContain("planner-diagnostics.json");
      expect(r.files).toContain("experiment-summary.json");
    }
  });

  it("Case D stops on a P1 FAIL and Case F-fail never makes a third call", async () => {
    const d = await run("D");
    expect(d.res.summary.planner!.status).toBe("STOPPED_P1_FAIL");
    expect(d.res.summary.planner!.attempts[0]!.validationState).toBe("FAIL");
    const ff = await run("F-fail");
    expect(ff.res.summary.planner!.adapterCalls).toBe(2);
    expect(ff.res.summary.planner!.status).toBe("STOPPED_AFTER_REPAIR");
  });

  it("Case F uses exactly two mock calls and then renders", async () => {
    const r = await run("F");
    expect(r.res.summary.planner!.adapterCalls).toBe(2);
    expect(r.res.summary.render.status).toBe("rendered");
  });

  it("the prompt-injection fixture is handled as data", async () => {
    const root = tmp();
    try {
      const res = await runOfflinePlanningExperiment({
        fixture: "prompt-injection-fixture",
        scenario: "A",
        outputDir: join(root, "o"),
      });
      expect(res.summary.render.strictGatePassed).toBe(false);
      const deck = readFileSync(join(root, "o", "assembled-slide-plan.json"), "utf8");
      const index = readFileSync(join(root, "o", "sentence-index.json"), "utf8");
      expect(index.includes("Ignore previous instructions")).toBe(true);
      expect(
        JSON.parse(deck).flatMap((s: { plan: { elements: unknown[] } }) => s.plan.elements).length,
      ).toBeGreaterThan(0);
      expect(
        JSON.stringify(
          JSON.parse(deck).map((s: { plan: { elements: unknown } }) => s.plan.elements),
        ).includes("Ignore previous"),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects unknown fixtures, scenarios and modes", async () => {
    const root = tmp();
    try {
      expect(
        await throws(() =>
          runOfflinePlanningExperiment({
            fixture: "nope",
            scenario: "A",
            outputDir: join(root, "a"),
          }),
        ),
      ).not.toBe(null);
      expect(
        await throws(() =>
          runOfflinePlanningExperiment({ fixture: FIX, scenario: "Z", outputDir: join(root, "b") }),
        ),
      ).not.toBe(null);
      expect(
        await throws(() =>
          runOfflinePlanningExperiment({
            fixture: FIX,
            scenario: "A",
            outputDir: join(root, "c"),
            mode: "x" as "strict",
          }),
        ),
      ).not.toBe(null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("P3A output directory safety", () => {
  it("requires an explicit absolute directory", async () => {
    for (const bad of ["", "   ", "relative/dir", "./x"])
      expect((await throws(() => assertSafeOutputDir(bad))) instanceof UnsafeOutputError).toBe(
        true,
      );
  });

  it("refuses a filesystem root", async () => {
    expect(
      (await throws(() =>
        assertSafeOutputDir(process.platform === "win32" ? "C:\\" : "/"),
      )) instanceof UnsafeOutputError,
    ).toBe(true);
  });

  it("refuses a directory inside a forbidden root, and the real repository", async () => {
    const root = tmp();
    try {
      expect(
        (await throws(() => assertSafeOutputDir(join(root, "child"), [root]))) instanceof
          UnsafeOutputError,
      ).toBe(true);
      expect(existsSync(join(root, "child"))).toBe(false);
      expect(
        (await throws(() =>
          assertSafeOutputDir(join(process.cwd(), "p3a-should-not-exist")),
        )) instanceof UnsafeOutputError,
      ).toBe(true);
      expect(existsSync(join(process.cwd(), "p3a-should-not-exist"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite: a non-empty directory is rejected and a second run into the same directory fails", async () => {
    const root = tmp();
    try {
      const dir = join(root, "out");
      mkdirSync(dir);
      writeFileSync(join(dir, "keep.txt"), "x");
      expect((await throws(() => assertSafeOutputDir(dir))) instanceof UnsafeOutputError).toBe(
        true,
      );
      const e = await throws(() =>
        runOfflinePlanningExperiment({ fixture: FIX, scenario: "A", outputDir: dir }),
      );
      expect(e instanceof UnsafeOutputError).toBe(true);
      expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("x");
      const fresh = join(root, "fresh");
      await runOfflinePlanningExperiment({ fixture: FIX, scenario: "C", outputDir: fresh });
      expect(
        (await throws(() =>
          runOfflinePlanningExperiment({ fixture: FIX, scenario: "C", outputDir: fresh }),
        )) instanceof UnsafeOutputError,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
