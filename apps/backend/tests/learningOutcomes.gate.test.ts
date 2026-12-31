import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LEARNING_OUTCOMES_REAL_EXECUTION_READY,
  assertLearningOutcomesExecutionAvailable,
  isLearningOutcomesExecutionAvailable,
  resetLearningOutcomesExecutionGateForTests,
  setLearningOutcomesRealExecutionReadyForTests,
} from "../src/modules/generation/learningOutcomesGate";
import { buildLearningOutcomesResultPayload } from "../src/modules/canonicalBrief/learningOutcomes.service";
import { outcomesSha256 } from "../src/modules/canonicalBrief/canonicalBrief.seed";

/** UX-3C.5C/5D (H21 / H28). The AI Learning Outcomes execution gate and the pure proposal builder. No database, no provider. */
afterEach(() => resetLearningOutcomesExecutionGateForTests());

describe("fail-closed execution gate", () => {
  it("ships closed", () => {
    expect(LEARNING_OUTCOMES_REAL_EXECUTION_READY).toBe(false);
  });
  it("mock is always available; every real provider is refused while closed", () => {
    expect(isLearningOutcomesExecutionAvailable("mock")).toBe(true);
    for (const p of ["anthropic", "openai", "unknown"]) {
      expect(isLearningOutcomesExecutionAvailable(p)).toBe(false);
      expect(() => assertLearningOutcomesExecutionAvailable(p)).toThrowError(expect.objectContaining({ errorCode: "LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE", status: 409 }));
    }
  });
  it("only a test can open it, and it resets", () => {
    setLearningOutcomesRealExecutionReadyForTests(true);
    expect(isLearningOutcomesExecutionAvailable("anthropic")).toBe(true);
    resetLearningOutcomesExecutionGateForTests();
    expect(isLearningOutcomesExecutionAvailable("anthropic")).toBe(false);
  });
  it("has no environment override and does not touch the other gates", () => {
    const src = readFileSync(join(__dirname, "..", "src/modules/generation/learningOutcomesGate.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(src).not.toMatch(/process\.env\.(?!NODE_ENV)/);
    expect(src).not.toMatch(/BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY|PRODUCTION_EXECUTION_READY/);
    const brief = readFileSync(join(__dirname, "..", "src/modules/generation/briefAnalysisGate.ts"), "utf8");
    expect(brief).toMatch(/BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY\s*(:\s*boolean\s*)?=\s*false/);
  });
});

const ORIGINAL = ["Explain A", "Apply B", "Evaluate C"];
function job(stageInput: Record<string, unknown>) {
  return {
    id: "J1",
    stage: "learning_outcomes_edit",
    inputSnapshot: {
      stageInput: {
        baseVersionId: "V1",
        baseRevision: 2,
        analysedBasisId: "S1",
        inputSha256: outcomesSha256(ORIGINAL),
        operation: "make_measurable",
        scope: { kind: "all" },
        outcomes: ORIGINAL,
        ...stageInput,
      },
    },
  } as never;
}
const result = (output: unknown) => ({ output, actualCreditsUsed: 1 }) as never;

describe("buildLearningOutcomesResultPayload", () => {
  it("builds a bound proposal with the complete resulting list", () => {
    const p = buildLearningOutcomesResultPayload(job({}), result({ outcomes: ["Explain A well", "Apply B", "Evaluate C"], rationale: "r" })) as { proposedOutcomes: string[]; baseRevision: number };
    expect(p.proposedOutcomes).toHaveLength(3);
    expect(p.baseRevision).toBe(2);
  });
  it("rejects extra keys, empty outcomes and no-change answers", () => {
    expect(() => buildLearningOutcomesResultPayload(job({}), result({ outcomes: ORIGINAL, extra: 1 }))).toThrow();
    expect(() => buildLearningOutcomesResultPayload(job({}), result({ outcomes: [] }))).toThrow();
    expect(() => buildLearningOutcomesResultPayload(job({}), result({ outcomes: [...ORIGINAL] }))).toThrow();
  });
  it("a single-outcome scope may change only that outcome", () => {
    const one = job({ scope: { kind: "one", index: 1 } });
    expect(() => buildLearningOutcomesResultPayload(one, result({ outcomes: ["X", "Apply B better", "Evaluate C"] }))).toThrow();
    expect(() => buildLearningOutcomesResultPayload(one, result({ outcomes: ["Explain A", "Apply B better"] }))).toThrow();
    const ok = buildLearningOutcomesResultPayload(one, result({ outcomes: ["Explain A", "Apply B better", "Evaluate C"] })) as { proposedOutcomes: string[] };
    expect(ok.proposedOutcomes[1]).toBe("Apply B better");
  });
  it("refuses a frozen input whose fingerprint does not match its outcomes", () => {
    expect(() => buildLearningOutcomesResultPayload(job({ inputSha256: "0".repeat(64) }), result({ outcomes: ["x"] }))).toThrow();
  });
});
