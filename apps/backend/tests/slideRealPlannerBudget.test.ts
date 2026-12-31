import { describe, expect, it } from "vitest";
import {
  calculateActualCost,
  createBudgetLedger,
  estimateInputTokens,
  estimateMaxCost,
  tokensToMicroUsd,
} from "../src/lib/slides/planner/budgetGuard";
import {
  validateRealPlannerConfig,
  VERIFIED_MODELS,
  type RealPlannerConfig,
} from "../src/lib/slides/planner/realPlannerConfig";
import { CONFIG, REPAIR_CONFIG } from "./slideRealPlannerHelpers";

const codes = (r: { ok: boolean; diagnostics?: { code: string }[] }) =>
  (r.diagnostics ?? []).map((d) => d.code);
const bad = (over: Record<string, unknown>) =>
  estimateMaxCost({ ...CONFIG, ...over } as unknown as RealPlannerConfig, ["x"]);

describe("P3B-1 budget guard", () => {
  it("fails closed for an unknown or unsupported model", () => {
    expect(codes(bad({ modelId: "claude-opus-5-5" }))).toContain("config-unsupported-model");
    expect(codes(bad({ modelId: "" }))).toContain("config-unsupported-model");
    expect(codes(bad({ modelId: "__proto__" }))).toContain("config-unsupported-model");
    expect(codes(calculateActualCost("nope", { input_tokens: 1, output_tokens: 1 }))).toContain(
      "config-unsupported-model",
    );
  });

  it("the only verified model carries valid integer price fields and a source", () => {
    const m = VERIFIED_MODELS["claude-sonnet-5-5"]!;
    for (const f of [
      m.inputMicroUsdPerMTok,
      m.outputMicroUsdPerMTok,
      m.cacheWriteMicroUsdPerMTok,
      m.cacheReadMicroUsdPerMTok,
    ])
      expect(Number.isSafeInteger(f) && f > 0).toBe(true);
    expect(m.sources.length).toBeGreaterThan(0);
    expect(m.lastVerified).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Object.keys(VERIFIED_MODELS)).toEqual(["claude-sonnet-5-5"]);
  });

  it("fails closed for invalid or missing token limits", () => {
    for (const v of [0, -5, 1.5, NaN, Infinity, "100", null, undefined])
      expect(codes(bad({ maxOutputTokens: v }))).toContain("config-invalid-token-limit");
    expect(codes(bad({ maxOutputTokens: 128_001 }))).toContain("config-invalid-token-limit");
    expect(codes(bad({ maxInputTokens: 0 }))).toContain("config-invalid-token-limit");
    expect(codes(bad({ maxInputTokens: 1_000_001 }))).toContain("config-invalid-token-limit");
  });

  it("fails closed for a missing or invalid cap, margin and call policy", () => {
    for (const v of [undefined, null, 0, -1, 0.5, "5"])
      expect(codes(bad({ maxEstimatedCostMicroUsd: v }))).toContain("config-missing-cap");
    expect(codes(bad({ safetyMarginPercent: 0 }))).toContain("config-invalid-margin");
    expect(codes(bad({ maxCalls: 3 }))).toContain("config-invalid-call-limit");
    expect(codes(bad({ maxCalls: 2 }))).toContain("config-invalid-call-limit");
    expect(codes(bad({ allowRepair: true }))).toContain("config-invalid-call-limit");
    expect(validateRealPlannerConfig(CONFIG).ok).toBe(true);
    expect(validateRealPlannerConfig(REPAIR_CONFIG).ok).toBe(true);
  });

  it("fails when the estimated maximum exceeds the cap, and when input exceeds its limit", () => {
    expect(codes(estimateMaxCost({ ...CONFIG, maxEstimatedCostMicroUsd: 1000 }, ["x"]))).toContain(
      "budget-over-cap",
    );
    expect(
      codes(estimateMaxCost({ ...CONFIG, maxInputTokens: 500 }, ["x".repeat(5000)])),
    ).toContain("budget-input-too-large");
  });

  it("calculates the conservative estimate exactly (integer micro-USD)", () => {
    expect(estimateInputTokens(["a".repeat(10_000)])).toBe(4000);
    expect(tokensToMicroUsd(1000, 2_000_000)).toBe(2000);
    expect(tokensToMicroUsd(1, 100_000)).toBe(1); // rounds UP, never down
    const r = estimateMaxCost(CONFIG, ["a".repeat(10_000)]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // raw 4000 -> x1.5 = 6000 + 406 tool overhead = 6406 input tokens
    expect(r.estimate.calls[0]?.inputTokensWithMargin).toBe(6406);
    // 6406 x $2/M = 12,812 ; 16,000 x $10/M = 160,000
    expect(r.estimate.estimatedMaxCostMicroUsd).toBe(172_812);
    expect(r.estimate.basis).toBe("ESTIMATED_MAXIMUM_NOT_AN_ACTUAL_CHARGE");
    expect(r.estimate.remainingBeforeAnyCallMicroUsd).toBe(
      CONFIG.maxEstimatedCostMicroUsd - 172_812,
    );
    // a repair-capable config adds a larger second call (previous draft + diagnostics in the input)
    const r2 = estimateMaxCost(REPAIR_CONFIG, ["a".repeat(10_000)]);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.estimate.calls).toHaveLength(2);
      expect(r2.estimate.estimatedMaxCostMicroUsd).toBe(172_812 + 52_812 + 160_000);
    }
  });

  it("distinguishes actual reported usage and actual cost from the estimate", () => {
    const est = estimateMaxCost(CONFIG, ["a".repeat(10_000)]);
    const act = calculateActualCost("claude-sonnet-5-5", {
      input_tokens: 9000,
      output_tokens: 3000,
      cache_creation_input_tokens: 1000,
      cache_read_input_tokens: 10_000,
    });
    expect(act.ok && est.ok).toBe(true);
    if (!act.ok || !est.ok) return;
    // 18,000 + 30,000 + 4,000 + 1,000
    expect(act.actual.actualCostMicroUsd).toBe(53_000);
    expect(act.actual.basis).toBe("LOCALLY_CALCULATED_FROM_REPORTED_USAGE_NOT_AN_INVOICE");
    expect(est.estimate.basis).not.toBe(act.actual.basis);
    expect(act.actual.actualCostMicroUsd).toBeLessThan(est.estimate.estimatedMaxCostMicroUsd);
    const ledger = createBudgetLedger(CONFIG.maxEstimatedCostMicroUsd);
    expect(ledger.commit(est.estimate.estimatedMaxCostMicroUsd)).toBe(true);
    ledger.recordActual(act.actual.actualCostMicroUsd);
    expect(ledger.actualMicroUsd()).toBe(53_000);
    expect(ledger.remainingActualMicroUsd()).toBe(CONFIG.maxEstimatedCostMicroUsd - 53_000);
    expect(ledger.remainingCommittedMicroUsd()).toBe(
      CONFIG.maxEstimatedCostMicroUsd - est.estimate.estimatedMaxCostMicroUsd,
    );
  });

  it("missing, negative or non-integer reported usage is never treated as zero", () => {
    for (const u of [
      undefined,
      null,
      {},
      { input_tokens: 1 },
      { input_tokens: -1, output_tokens: 1 },
      { input_tokens: 1.5, output_tokens: 1 },
    ])
      expect(codes(calculateActualCost("claude-sonnet-5-5", u))).toContain("usage-invalid");
  });

  it("the ledger refuses a commit that would pass the cap", () => {
    const l = createBudgetLedger(1000);
    expect(l.commit(600)).toBe(true);
    expect(l.commit(600)).toBe(false);
    expect(l.committedMaxMicroUsd()).toBe(600);
    expect(l.commit(0)).toBe(false);
  });
});
