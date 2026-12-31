import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assembleSlidePlans } from "../src/lib/slides/planner/slidePlanAssembler";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../src/lib/slides/planner/slidePlanPrompt";
import { createOfflineClaudeAdapter } from "../src/lib/slides/planner/offlineClaudeAdapter";
import { planOffline } from "../src/lib/slides/planner/offlinePlanningPipeline";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";
import {
  buildScenario,
  reorderedNarrationDraft,
  validExactQuoteDraft,
  type ScenarioName,
} from "../src/lib/slides/experiments/mockClaudeResponses";
import { runOfflinePlanningExperiment } from "../src/lib/slides/experiments/runOfflinePlanningExperiment";
import { DECISIONS_FORMAT } from "../src/lib/slides/experiments/reviewDecisionLoader";
import { validateSlidePlans } from "../src/lib/slides/slidePlanValidator";
import type { SlidePlanDraft } from "../src/lib/slides/planner/slidePlanDraftSchema";

const f = getFixture("synthetic-customer-support");
const index = buildSentenceIndex(f.script);
const body = (section: string) =>
  index.sentences.filter((s) => s.sectionId === section && s.kind === "sentence").map((s) => s.id);
const base = (): SlidePlanDraft => validExactQuoteDraft(index);
const assemble = (draft: SlidePlanDraft) => assembleSlidePlans({ script: f.script, index, draft });
const codes = (r: ReturnType<typeof assemble>) => (r.ok ? [] : r.diagnostics.map((d) => d.code));
const setNarration = (
  d: SlidePlanDraft,
  slide: number,
  n: { sentenceIds: string[]; reuse?: boolean }[],
) => {
  d.slides[slide]!.narration = n;
  return d;
};

describe("P3A narration order (audit F-1)", () => {
  it("1. valid ascending narration assembles and the real P1 validator passes it", () => {
    const r = assemble(base());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(validateSlidePlans(r.slides, f.script).state).toBe("PASS");
  });

  it("2. fully reversed narration is rejected", () => {
    const ids = body("clear");
    const r = assemble(setNarration(base(), 1, [{ sentenceIds: [...ids].reverse() }]));
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("out-of-order-selection");
  });

  it("3. swapping two adjacent steps is rejected, inside one entry and across entries", () => {
    const ids = body("process");
    const swapped = [...ids];
    [swapped[3], swapped[4]] = [swapped[4]!, swapped[3]!];
    expect(codes(assemble(setNarration(base(), 3, [{ sentenceIds: swapped }])))).toContain(
      "out-of-order-selection",
    );
    const entries = [
      { sentenceIds: ids.slice(0, 3) },
      { sentenceIds: [ids[4]!] },
      { sentenceIds: [ids[3]!] },
      { sentenceIds: ids.slice(5) },
    ];
    expect(codes(assemble(setNarration(base(), 3, entries)))).toContain("out-of-order-selection");
  });

  it("4. a five-step process narrated with the last step first (the audit reproduction) is rejected", () => {
    const r = assemble(reorderedNarrationDraft(index));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const d = r.diagnostics.find((x) => x.code === "out-of-order-selection")!;
    expect(d.path).toContain("slides[3]");
    expect(d.path).toContain("narration[1]");
  });

  it("5. cross-section order is checked: ascending across sections is allowed, descending is not", () => {
    const intro = body("intro");
    const clear = body("clear");
    expect(assemble(setNarration(base(), 0, [{ sentenceIds: [...intro, clear[0]!] }])).ok).toBe(
      true,
    );
    expect(
      codes(assemble(setNarration(base(), 0, [{ sentenceIds: [clear[0]!, ...intro] }]))),
    ).toContain("out-of-order-selection");
    expect(
      codes(
        assemble(setNarration(base(), 0, [{ sentenceIds: [clear[0]!] }, { sentenceIds: intro }])),
      ),
    ).toContain("out-of-order-selection");
  });

  it("6. duplicate and declared-reuse behaviour is still decided by P1, not by the assembler", () => {
    // same narration on two slides, no reuse -> assembles, P1 FAIL
    const dup = base();
    setNarration(dup, 2, [{ sentenceIds: body("clear") }]);
    const a = assemble(dup);
    expect(a.ok).toBe(true);
    if (a.ok) {
      const v = validateSlidePlans(a.slides, f.script);
      expect(v.state).toBe("FAIL");
      expect(v.items.some((i) => i.check === "narration-duplicate")).toBe(true);
    }
    // declared reuse on both -> assembles, P1 raises a review item (not a silent pass)
    const reuse = base();
    setNarration(reuse, 1, [{ sentenceIds: body("clear"), reuse: true }]);
    setNarration(reuse, 2, [{ sentenceIds: body("clear"), reuse: true }]);
    const b = assemble(reuse);
    expect(b.ok).toBe(true);
    if (b.ok) {
      const v = validateSlidePlans(b.slides, f.script);
      expect(v.reviewItems.some((r) => r.category === "narration-reuse")).toBe(true);
    }
    // overlapping entries on one slide stay a P1 matter when nothing new is out of order
    const ids = body("clear");
    const overlap = setNarration(base(), 1, [
      { sentenceIds: ids.slice(0, 4) },
      { sentenceIds: ids.slice(2) },
    ]);
    const c = assemble(overlap);
    expect(c.ok).toBe(true);
    if (c.ok) expect(validateSlidePlans(c.slides, f.script).state).toBe("FAIL");
    // ...but overlap does not smuggle a reorder past the check
    const smuggle = setNarration(base(), 1, [
      { sentenceIds: ids.slice(5, 8) },
      { sentenceIds: ids.slice(4, 7) },
    ]);
    expect(codes(assemble(smuggle))).toContain("out-of-order-selection");
  });

  it("an invalid proposal is rejected, never repaired: no slides are produced", () => {
    const r = assemble(reorderedNarrationDraft(index));
    expect(r.ok).toBe(false);
    expect("slides" in r).toBe(false);
  });

  it("the pipeline stops on the reordered plan: nothing is accepted and no repair is attempted", async () => {
    const sc = buildScenario("G", index);
    const out = await planOffline({
      script: f.script,
      index,
      prompt: buildSlidePlanPrompt({ index, script: f.script }),
      adapter: createOfflineClaudeAdapter({ plan: sc.plan }),
      allowRepair: false,
    });
    expect(out.status).toBe("STOPPED_INVALID_DRAFT");
    expect(out.accepted).toBe(null);
    expect(out.adapterCalls).toBe(1);
    expect(out.attempts[0]!.endedAt).toBe("assemble");
    expect(out.attempts[0]!.diagnostics.map((d) => d.code)).toContain("out-of-order-selection");
  });

  it("8. valid existing scenarios are unchanged", async () => {
    for (const [name, state, calls] of [
      ["A", "PASS", 1],
      ["B", "NEEDS_HUMAN_REVIEW", 1],
      ["F", "PASS", 2],
    ] as [ScenarioName, string, number][]) {
      const sc = buildScenario(name, index);
      const out = await planOffline({
        script: f.script,
        index,
        prompt: buildSlidePlanPrompt({ index, script: f.script }),
        adapter: createOfflineClaudeAdapter({ plan: sc.plan, repair: sc.repair }),
      });
      expect(out.status).toBe("PLAN_READY");
      expect(out.accepted!.validation.state).toBe(state);
      expect(out.adapterCalls).toBe(calls);
    }
  });

  it("7. a reordered plan cannot produce a PPTX in evaluation or strict mode, even with decisions supplied", async () => {
    const root = mkdtempSync(join(tmpdir(), "p3a-order-"));
    try {
      // genuine decisions for another plan (B), supplied to the reordered run
      const bDir = join(root, "b");
      await runOfflinePlanningExperiment({
        fixture: "synthetic-customer-support",
        scenario: "B",
        outputDir: bDir,
      });
      const packet = JSON.parse(readFileSync(join(bDir, "review-packet.json"), "utf8"));
      const file = join(root, "d.json");
      writeFileSync(
        file,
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
      let n = 0;
      for (const mode of ["evaluation", "strict"] as const) {
        for (const decisionsPath of [undefined, file]) {
          const dir = join(root, `g${n++}`);
          const res = await runOfflinePlanningExperiment({
            fixture: "synthetic-customer-support",
            scenario: "G",
            outputDir: dir,
            mode,
            decisionsPath,
          });
          expect(res.summary.planner!.status).toBe("STOPPED_INVALID_DRAFT");
          expect(res.summary.blocked!.stage).toBe("planner");
          expect(res.summary.render.attempted).toBe(false);
          expect(existsSync(join(dir, "presentation.pptx"))).toBe(false);
          expect(readdirSync(dir).includes("assembled-slide-plan.json")).toBe(false);
          expect(res.summary.approval).toBe(null);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
