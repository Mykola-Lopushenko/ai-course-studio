import { describe, expect, it } from "vitest";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import {
  deriveSlidePlanSendBindings,
  SLIDE_PLAN_SEND_GATE_KEY,
  SLIDE_PLAN_SPEND_BINDINGS,
  SLIDE_PLAN_SPEND_EXECUTION_MODE,
  SLIDE_PLAN_SPEND_PROVIDER,
} from "../src/modules/providerSpend/slidePlanSpendBindings";
import { parseFrozenTokenPricing, priceUsageWithFrozenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { STAGE_EXECUTION_MODES } from "../src/lib/slides/planner/slidePlanStageAdapter";
import { SLIDE_PLAN_GENERATION_SETTINGS } from "../src/modules/generation/slidePlanGeneration";

const hex = (c: string) => c.repeat(64);
const snapshot = () => ({
  snapshotVersion: "r3-4a-slide-plan-job-snapshot-2",
  executionMode: "production",
  stage: SLIDE_PLAN_GENERATION_STAGE,
  lessonId: "lesson-1",
  reservedCredits: 3,
  stageInput: { lessonId: "lesson-1", scriptVersionId: "sv-1", scriptFingerprint: hex("c") },
  generationConfig: { modelId: "claude-sonnet-5-5", ...SLIDE_PLAN_GENERATION_SETTINGS },
  quoteSettings: { targetGrossMargin: 0.5, usdPerCredit: 0.1 },
  versions: { adapterVersion: "a1", promptVersion: "p1", promptFingerprint: hex("a"), draftSchemaVersion: "d1", wireSchemaFingerprint: hex("b"), sentenceIndexVersion: "s1", modelId: "claude-sonnet-5-5", scriptVersionId: "sv-1", scriptFingerprint: hex("c") },
  ceiling: { reservedCredits: 3, maxProviderCostMicroUsd: 410_000, targetGrossMarginPpm: 500_000, microUsdPerCredit: 100_000 },
});
const ctx = (snap: unknown = snapshot(), quoteSnap: unknown = snap) => ({
  job: { id: "job-1", userId: "u1", courseId: "c1", stage: SLIDE_PLAN_GENERATION_STAGE, quoteId: "q1", targetType: "Lesson", targetId: "lesson-1", inputSnapshot: snap },
  quote: { id: "q1", workspaceId: "w1", courseId: "c1", stage: SLIDE_PLAN_GENERATION_STAGE, estimatedCredits: 3, costDriversJson: quoteSnap },
});

describe("slide-plan authorization bindings (server-derived)", () => {
  it("derives every binding, including provider, model, execution mode and frozen pricing, from server-side facts only", () => {
    const b = deriveSlidePlanSendBindings(ctx())!;
    expect(b).toMatchObject({ jobId: "job-1", workspaceId: "w1", userId: "u1", courseId: "c1", lessonId: "lesson-1", quoteId: "q1", reservedCredits: 3, approvedScriptVersionId: "sv-1", scriptFingerprint: hex("c"), provider: "anthropic", model: "claude-sonnet-5-5", executionMode: "production", promptVersion: "p1", promptFingerprint: hex("a"), wireSchemaVersion: "d1", wireSchemaFingerprint: hex("b") });
    expect(b.estimatedCeilingMicroUsd).toBe(410_000n);
    expect(SLIDE_PLAN_SPEND_PROVIDER).toBe("anthropic");
    expect(SLIDE_PLAN_SPEND_EXECUTION_MODE).toBe("production");
    expect((STAGE_EXECUTION_MODES as readonly string[]).includes(SLIDE_PLAN_SPEND_EXECUTION_MODE)).toBe(true); // existing vocabulary
  });
  it("the stored pricing is a complete frozen snapshot attributed to the same provider and model, with the quote facts", () => {
    const b = deriveSlidePlanSendBindings(ctx())!;
    const p = parseFrozenTokenPricing(b.pricing, { provider: b.provider, modelId: b.model })!;
    expect(p).not.toBeNull();
    expect(p.rates).toEqual({ inputMicroUsdPerMTok: "2000000", outputMicroUsdPerMTok: "10000000", cacheWriteMicroUsdPerMTok: "4000000", cacheReadMicroUsdPerMTok: "100000" });
    expect(p.quote).toEqual({ maxProviderCostMicroUsd: "410000", targetGrossMarginPpm: "500000", microUsdPerCredit: "100000", reservedCredits: "3" });
    expect(p.quote.maxProviderCostMicroUsd).toBe(b.estimatedCeilingMicroUsd.toString(10)); // ceiling attribution agrees with the snapshot
    expect(priceUsageWithFrozenPricing(p, { input_tokens: 1000, output_tokens: 1000 })!.actualCostMicroUsd).toBe(2_000n + 10_000n);
  });
  it("derivation is deterministic (same job and quote give the same authorization)", () => {
    const a = JSON.stringify(deriveSlidePlanSendBindings(ctx()), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const b = JSON.stringify(deriveSlidePlanSendBindings(ctx()), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(a).toBe(b);
  });
  it("callers have no way to state provider, mode, model or pricing: extra context keys are ignored", () => {
    const spoof = { ...ctx(), intent: { provider: "openai", executionMode: "offline_test", model: "x", pricing: {} } };
    const b = deriveSlidePlanSendBindings(spoof as never)!;
    expect(b).toMatchObject({ provider: "anthropic", executionMode: "production", model: "claude-sonnet-5-5" });
  });
  it("a model outside the verified table fails closed (no fallback pricing)", () => {
    const snap = snapshot();
    const bad = { ...snap, generationConfig: { ...snap.generationConfig, modelId: "claude-unverified-9" }, versions: { ...snap.versions, modelId: "claude-unverified-9" } };
    expect(deriveSlidePlanSendBindings(ctx(bad) as never)).toBeNull();
  });
  it("the registry has ONE fixed gate and callers cannot choose or alter it", () => {
    const binding = SLIDE_PLAN_SPEND_BINDINGS[SLIDE_PLAN_GENERATION_STAGE]!;
    expect(binding.gateKey).toBe(SLIDE_PLAN_SEND_GATE_KEY);
    expect(Object.isFrozen(SLIDE_PLAN_SPEND_BINDINGS)).toBe(true);
    expect(Object.isFrozen(binding)).toBe(true);
    expect(() => { (binding as { gateKey: string }).gateKey = "other"; }).toThrow();
    expect(() => { (SLIDE_PLAN_SPEND_BINDINGS as Record<string, unknown>)["extra"] = binding; }).toThrow();
    expect(SLIDE_PLAN_SEND_GATE_KEY).toMatch(/^[a-z][a-z0-9-]{0,63}$/);
  });
  it("is registered for the slide_plan stage only", () => {
    expect(Object.keys(SLIDE_PLAN_SPEND_BINDINGS)).toEqual([SLIDE_PLAN_GENERATION_STAGE]);
  });
  it.each([
    ["a malformed snapshot", () => ctx({ nope: true })],
    ["a null snapshot", () => ctx(null)],
    ["another stage", () => ({ ...ctx(), job: { ...ctx().job, stage: "script" } })],
    ["a job that is not for a Lesson", () => ({ ...ctx(), job: { ...ctx().job, targetType: "Course" } })],
    ["a lesson that differs from the job target", () => ({ ...ctx(), job: { ...ctx().job, targetId: "lesson-2" } })],
    ["a quote for another course", () => ({ ...ctx(), quote: { ...ctx().quote, courseId: "c2" } })],
    ["a reservation that differs from the quote", () => ({ ...ctx(), quote: { ...ctx().quote, estimatedCredits: 4 } })],
    ["a model that differs between versions and config", () => ctx({ ...snapshot(), versions: { ...snapshot().versions, modelId: "other" } })],
    ["settings that differ from the frozen settings", () => ctx({ ...snapshot(), generationConfig: { ...snapshot().generationConfig, maxCalls: 2 } })],
  ])("returns null for %s", (_n, make) => {
    expect(deriveSlidePlanSendBindings(make() as never)).toBeNull();
  });
  // R3-4D.4: the acquisition boundary requires the V2 contract in production mode on BOTH the job and the quote.
  const V1_LITERAL = "r3-4a-slide-plan-job-snapshot-1";
  const without = (o: Record<string, unknown>, k: string) => { const c = { ...o }; delete c[k]; return c; };
  it.each([
    ["a V1 job with a V1 quote (historical contract)", () => ctx({ ...without(snapshot(), "executionMode"), snapshotVersion: V1_LITERAL })],
    ["a V1 job with a V2 quote", () => ctx({ ...without(snapshot(), "executionMode"), snapshotVersion: V1_LITERAL }, snapshot())],
    ["a V2 job with a V1 quote", () => ctx(snapshot(), { ...without(snapshot(), "executionMode"), snapshotVersion: V1_LITERAL })],
    ["an offline_test job and quote", () => ctx({ ...snapshot(), executionMode: "offline_test" })],
    ["an offline_test job with a production quote", () => ctx({ ...snapshot(), executionMode: "offline_test" }, snapshot())],
    ["a production job with an offline_test quote", () => ctx(snapshot(), { ...snapshot(), executionMode: "offline_test" })],
    ["a missing job mode", () => ctx(without(snapshot(), "executionMode"), snapshot())],
    ["a missing quote mode", () => ctx(snapshot(), without(snapshot(), "executionMode"))],
    ["a malformed job mode", () => ctx({ ...snapshot(), executionMode: "mock" }, snapshot())],
    ["a malformed quote mode", () => ctx(snapshot(), { ...snapshot(), executionMode: null })],
    ["an unsupported job version", () => ctx({ ...snapshot(), snapshotVersion: "r3-4a-slide-plan-job-snapshot-3" }, snapshot())],
    ["an unsupported quote version", () => ctx(snapshot(), { ...snapshot(), snapshotVersion: "r3-4a-slide-plan-job-snapshot-3" })],
    ["a quote without costDriversJson", () => { const c = ctx(); delete (c.quote as { costDriversJson?: unknown }).costDriversJson; return c; }],
    ["a null quote costDriversJson", () => ctx(snapshot(), null)],
  ])("fails closed (null authorization) for %s", (_n, make) => {
    expect(deriveSlidePlanSendBindings(make() as never)).toBeNull();
  });
  it("the server-side production mode is not taken from the frozen mode: only a production snapshot is accepted and the derived mode is the constant", () => {
    expect(deriveSlidePlanSendBindings(ctx() as never)!.executionMode).toBe(SLIDE_PLAN_SPEND_EXECUTION_MODE);
  });
});
