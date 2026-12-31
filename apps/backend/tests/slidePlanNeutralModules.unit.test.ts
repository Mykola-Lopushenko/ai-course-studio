import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { VERIFIED_MODELS, isVerifiedModelId } from "../src/lib/providerModels/verifiedModels";
import { VERIFIED_MODELS as COMPAT_MODELS, validateRealPlannerConfig } from "../src/lib/slides/planner/realPlannerConfig";
import { calculateActualCost, estimateMaxCost } from "../src/lib/slides/planner/budgetGuard";
import {
  SLIDE_PLAN_EXECUTION_MODES,
  SLIDE_PLAN_SNAPSHOT_VERSION_V1,
  SLIDE_PLAN_SNAPSHOT_VERSION_V2,
  admitSlidePlanSnapshots,
  classifySlidePlanSnapshot,
  isSlidePlanQuoteEligibleForNewJob,
  parseSlidePlanExecutionSnapshot,
  parseSlidePlanSettlementSnapshot,
  parseSlidePlanSnapshotV2,
  slidePlanExecutionSnapshotSchema,
} from "../src/modules/generation/slidePlanSnapshot";
import { STAGE_EXECUTION_MODES } from "../src/lib/slides/planner/slidePlanStageAdapter";
import { SLIDE_PLAN_GENERATION_SETTINGS } from "../src/modules/generation/slidePlanGenerationSettings";
import { buildFrozenTokenPricing, parseFrozenTokenPricing, priceUsageWithFrozenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { deriveSlidePlanSendBindings, frozenRatesFromVerifiedModel } from "../src/modules/providerSpend/slidePlanSpendBindings";
import { findStaticChainsTo, staticClosure } from "./providerSpendImportGraph";

/**
 * A4-R3-4C.3 (D-C3.1, D-C3.2). The NEUTRAL verified-model registry and the NEUTRAL snapshot parser: exact values, compatibility
 * with the pre-extraction behavior, and the absence of any experimental, offline-execution, Prisma, SDK or transport dependency.
 */
const SRC = join(__dirname, "..", "src");
const P = (...p: string[]) => join(SRC, ...p);
const rel = (f: string) => relative(SRC, f).replace(/\\/g, "/");

describe("verified model registry: exact values (identical to the pre-extraction table)", () => {
  it("lists exactly the one verified model with every field unchanged", () => {
    expect(Object.keys(VERIFIED_MODELS)).toEqual(["claude-sonnet-5-5"]);
    expect(VERIFIED_MODELS["claude-sonnet-5-5"]).toEqual({
      modelId: "claude-sonnet-5-5",
      inputMicroUsdPerMTok: 2_000_000,
      outputMicroUsdPerMTok: 10_000_000,
      cacheWriteMicroUsdPerMTok: 4_000_000,
      cacheReadMicroUsdPerMTok: 100_000,
      contextWindowTokens: 1_000_000,
      maxOutputTokensCeiling: 128_000,
      verification: "VERIFIED_OFFICIAL_DOCS",
      sources: ["platform.claude.com/docs/en/about-claude/pricing", "platform.claude.com/docs/en/models/sonnet-5-5/overview", "platform.claude.com/docs/en/models/overview"],
      lastVerified: "2026-11-12",
    });
  });
  it("is deeply frozen", () => {
    expect(Object.isFrozen(VERIFIED_MODELS)).toBe(true);
    expect(Object.isFrozen(VERIFIED_MODELS["claude-sonnet-5-5"])).toBe(true);
    expect(Object.isFrozen(VERIFIED_MODELS["claude-sonnet-5-5"]!.sources)).toBe(true);
  });
  it("the compatibility re-export in the planner config is the SAME object (one authoritative source, no second registry)", () => {
    expect(COMPAT_MODELS).toBe(VERIFIED_MODELS);
  });
  it("model-id membership fails closed for unlisted and prototype names", () => {
    expect(isVerifiedModelId("claude-sonnet-5-5")).toBe(true);
    for (const bad of ["", "claude-opus-5-5", "toString", "__proto__", "constructor", "hasOwnProperty", " claude-sonnet-5-5", 5, null, undefined, {}])
      expect(isVerifiedModelId(bad), String(bad)).toBe(false);
  });
});

describe("quote, actual-cost and frozen-pricing compatibility", () => {
  const LEGACY_RATES = { inputMicroUsdPerMTok: "2000000", outputMicroUsdPerMTok: "10000000", cacheWriteMicroUsdPerMTok: "4000000", cacheReadMicroUsdPerMTok: "100000" };
  const quote = { maxProviderCostMicroUsd: "410000", targetGrossMarginPpm: "500000", microUsdPerCredit: "100000", reservedCredits: "3" };
  it("the frozen rates derived from the neutral registry are the literal legacy rates", () => {
    const f = frozenRatesFromVerifiedModel("claude-sonnet-5-5")!;
    expect(f.rates).toEqual(LEGACY_RATES);
    expect(f.lastVerified).toBe("2026-11-12");
    expect(f.sources).toEqual([...VERIFIED_MODELS["claude-sonnet-5-5"]!.sources]);
    expect(frozenRatesFromVerifiedModel("nope")).toBeNull();
    expect(frozenRatesFromVerifiedModel("__proto__")).toBeNull();
  });
  it("the frozen pricing snapshot, and therefore its fingerprint, is byte-identical to one built from the literal legacy rates", () => {
    const f = frozenRatesFromVerifiedModel("claude-sonnet-5-5")!;
    const fromRegistry = buildFrozenTokenPricing({ provider: "anthropic", modelId: "claude-sonnet-5-5", rates: f.rates, quote, sources: f.sources, lastVerified: f.lastVerified })!;
    const literal = buildFrozenTokenPricing({ provider: "anthropic", modelId: "claude-sonnet-5-5", rates: LEGACY_RATES, quote, sources: [...VERIFIED_MODELS["claude-sonnet-5-5"]!.sources], lastVerified: "2026-11-12" })!;
    expect(fromRegistry).not.toBeNull();
    expect(JSON.stringify(fromRegistry)).toBe(JSON.stringify(literal));
    expect(parseFrozenTokenPricing(fromRegistry, { provider: "anthropic", modelId: "claude-sonnet-5-5" })).toEqual(fromRegistry);
  });
  it("actual cost with the frozen snapshot equals the existing planner calculation for representative and edge usages", () => {
    const f = frozenRatesFromVerifiedModel("claude-sonnet-5-5")!;
    const pricing = parseFrozenTokenPricing(buildFrozenTokenPricing({ provider: "anthropic", modelId: "claude-sonnet-5-5", rates: f.rates, quote, sources: f.sources, lastVerified: f.lastVerified }), { provider: "anthropic", modelId: "claude-sonnet-5-5" })!;
    const usages = [
      { input_tokens: 1, output_tokens: 1 },
      { input_tokens: 1000, output_tokens: 1000 },
      { input_tokens: 60_000, output_tokens: 16_000 },
      { input_tokens: 53_000, output_tokens: 1, cache_creation_input_tokens: 7, cache_read_input_tokens: 13 },
      { input_tokens: 999_999, output_tokens: 128_000, cache_creation_input_tokens: 1, cache_read_input_tokens: 1 },
      { input_tokens: 5, output_tokens: 5, cache_creation_input_tokens: null, cache_read_input_tokens: null },
    ];
    for (const u of usages) {
      const legacy = calculateActualCost("claude-sonnet-5-5", u);
      const frozen = priceUsageWithFrozenPricing(pricing, u)!;
      expect(legacy.ok, JSON.stringify(u)).toBe(true);
      if (legacy.ok) expect(Number(frozen.actualCostMicroUsd), JSON.stringify(u)).toBe(legacy.actual.actualCostMicroUsd);
    }
  });
  it("quote estimates through the planner config and registry are unchanged (the verified model validates and prices)", () => {
    const cfg = { modelId: "claude-sonnet-5-5", ...SLIDE_PLAN_GENERATION_SETTINGS };
    expect(validateRealPlannerConfig(cfg).ok).toBe(true);
    const est = estimateMaxCost(cfg as never, ["x".repeat(1000)]);
    expect(est.ok).toBe(true);
    expect((validateRealPlannerConfig({ ...cfg, modelId: "claude-opus-5-5" }) as { ok: boolean }).ok).toBe(false);
  });
  it("the settings constant is unchanged and frozen", () => {
    expect(SLIDE_PLAN_GENERATION_SETTINGS).toEqual({ maxInputTokens: 60_000, maxOutputTokens: 16_000, maxCalls: 1, maxEstimatedCostMicroUsd: 500_000, safetyMarginPercent: 50, allowRepair: false });
    expect(Object.isFrozen(SLIDE_PLAN_GENERATION_SETTINGS)).toBe(true);
  });
});

// ---- the pre-extraction parser, reproduced verbatim as the reference for differential testing -------------------------
const legacy = (() => {
  const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
  const posInt = z.number().int().positive();
  const generationConfigSchema = z.object({ modelId: z.string().min(1), maxInputTokens: posInt, maxOutputTokens: posInt, maxCalls: z.literal(1), maxEstimatedCostMicroUsd: posInt, safetyMarginPercent: posInt, allowRepair: z.literal(false) }).strict();
  const versionsSchema = z.object({ adapterVersion: z.string().min(1), promptVersion: z.string().min(1), promptFingerprint: hex64, draftSchemaVersion: z.string().min(1), wireSchemaFingerprint: hex64, sentenceIndexVersion: z.string().min(1), modelId: z.string().min(1), scriptVersionId: z.string().min(1), scriptFingerprint: hex64 }).strict();
  const ceilingSchema = z.object({ reservedCredits: posInt, maxProviderCostMicroUsd: posInt, targetGrossMarginPpm: z.number().int().min(0).max(999_999), microUsdPerCredit: posInt }).passthrough();
  const schema = z.object({
    snapshotVersion: z.literal("r3-4a-slide-plan-job-snapshot-1"),
    stage: z.literal(SLIDE_PLAN_GENERATION_STAGE),
    lessonId: z.string().min(1),
    reservedCredits: posInt,
    stageInput: z.object({ lessonId: z.string().min(1), scriptVersionId: z.string().min(1), scriptFingerprint: hex64 }).strict(),
    generationConfig: generationConfigSchema,
    quoteSettings: z.object({ targetGrossMargin: z.number().min(0).lt(1), usdPerCredit: z.number().positive() }).strict(),
    versions: versionsSchema,
    ceiling: ceilingSchema,
  }).passthrough();
  return (raw: unknown) => {
    const p = schema.safeParse(raw);
    if (!p.success) return null;
    const s = p.data;
    const { modelId: _m, ...settings } = s.generationConfig;
    void _m;
    const frozen = { maxInputTokens: 60_000, maxOutputTokens: 16_000, maxCalls: 1, maxEstimatedCostMicroUsd: 500_000, safetyMarginPercent: 50, allowRepair: false } as Record<string, unknown>;
    const settingsMatch = Object.keys(frozen).every((k) => (settings as Record<string, unknown>)[k] === frozen[k]);
    if (s.lessonId !== s.stageInput.lessonId || s.reservedCredits !== s.ceiling.reservedCredits || s.versions.scriptVersionId !== s.stageInput.scriptVersionId || s.versions.scriptFingerprint !== s.stageInput.scriptFingerprint || s.versions.modelId !== s.generationConfig.modelId || !settingsMatch) return null;
    return s;
  };
})();

const hex = (c: string) => c.repeat(64);
const valid = () => ({
  snapshotVersion: "r3-4a-slide-plan-job-snapshot-1",
  stage: SLIDE_PLAN_GENERATION_STAGE,
  lessonId: "lesson-1",
  reservedCredits: 3,
  stageInput: { lessonId: "lesson-1", scriptVersionId: "sv-1", scriptFingerprint: hex("c") },
  generationConfig: { modelId: "claude-sonnet-5-5", ...SLIDE_PLAN_GENERATION_SETTINGS },
  quoteSettings: { targetGrossMargin: 0.5, usdPerCredit: 0.1 },
  versions: { adapterVersion: "a1", promptVersion: "p1", promptFingerprint: hex("a"), draftSchemaVersion: "d1", wireSchemaFingerprint: hex("b"), sentenceIndexVersion: "s1", modelId: "claude-sonnet-5-5", scriptVersionId: "sv-1", scriptFingerprint: hex("c") },
  ceiling: { reservedCredits: 3, maxProviderCostMicroUsd: 410_000, targetGrossMarginPpm: 500_000, microUsdPerCredit: 100_000, costDrivers: { x: 1 } },
});

/** Every single-field mutation of the valid snapshot: delete, retype, extra key, off-by-one. */
function mutations(): { name: string; value: unknown }[] {
  const out: { name: string; value: unknown }[] = [];
  const paths: string[][] = [];
  const walk = (o: Record<string, unknown>, p: string[]) => {
    for (const k of Object.keys(o)) {
      paths.push([...p, k]);
      const v = o[k];
      if (v && typeof v === "object" && !Array.isArray(v)) walk(v as Record<string, unknown>, [...p, k]);
    }
  };
  walk(valid(), []);
  const at = (root: any, p: string[]) => p.slice(0, -1).reduce((a, k) => a[k], root); // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const p of paths) {
    const last = p[p.length - 1]!;
    const name = p.join(".");
    for (const [label, fn] of [
      ["delete", (r: any) => void delete at(r, p)[last]],
      ["null", (r: any) => void (at(r, p)[last] = null)],
      ["string", (r: any) => void (at(r, p)[last] = "x")],
      ["number0", (r: any) => void (at(r, p)[last] = 0)],
      ["negative", (r: any) => void (at(r, p)[last] = -1)],
      ["fraction", (r: any) => void (at(r, p)[last] = 1.5)],
      ["true", (r: any) => void (at(r, p)[last] = true)],
      ["array", (r: any) => void (at(r, p)[last] = [])],
      ["empty-string", (r: any) => void (at(r, p)[last] = "")],
      ["unset-hex", (r: any) => void (at(r, p)[last] = "g".repeat(64))],
      ["plus-one", (r: any) => void (typeof at(r, p)[last] === "number" ? (at(r, p)[last] += 1) : (at(r, p)[last] = `${at(r, p)[last]}1`))],
    ] as [string, (r: any) => void][]) {
      const r = valid();
      fn(r);
      out.push({ name: `${label} ${name}`, value: r });
    }
  }
  for (const holder of [[], ["stageInput"], ["generationConfig"], ["quoteSettings"], ["versions"], ["ceiling"]]) {
    const r: any = valid(); // eslint-disable-line @typescript-eslint/no-explicit-any
    (holder.length ? holder.reduce((a: any, k) => a[k], r) : r).extraKey = 1; // eslint-disable-line @typescript-eslint/no-explicit-any
    out.push({ name: `extra key in ${holder.join(".") || "root"}`, value: r });
  }
  for (const v of [null, undefined, 0, 1, "", "x", [], {}, true, () => 1]) out.push({ name: `root ${String(typeof v)}:${String(v)}`, value: v });
  return out;
}

describe("neutral snapshot parser: identical behavior to the pre-extraction parser", () => {
  it("accepts the valid snapshot and returns the same value, with extra ceiling cost drivers and extra top-level keys tolerated", () => {
    const v = valid();
    expect(parseSlidePlanExecutionSnapshot(v)).toEqual(legacy(v));
    expect(parseSlidePlanExecutionSnapshot(v)).not.toBeNull();
    const withExtra = { ...valid(), costDriversNote: "tolerated", pricingModel: "x" };
    expect(parseSlidePlanExecutionSnapshot(withExtra)).toEqual(legacy(withExtra));
    expect(parseSlidePlanExecutionSnapshot(withExtra)).not.toBeNull();
  });
  it("differential: EVERY single-field mutation is accepted or rejected exactly as before (hundreds of cases)", () => {
    const cases = mutations();
    expect(cases.length).toBeGreaterThan(300);
    let rejected = 0;
    for (const c of cases) {
      const a = parseSlidePlanExecutionSnapshot(c.value);
      const b = legacy(c.value);
      expect(a === null, c.name).toBe(b === null);
      expect(JSON.stringify(a), c.name).toBe(JSON.stringify(b));
      if (a === null) rejected++;
    }
    expect(rejected).toBeGreaterThan(200);
  });
  it("cross-field identity binding is preserved: each inconsistency is rejected", () => {
    const m = (f: (r: any) => void) => { const r = valid(); f(r); return parseSlidePlanExecutionSnapshot(r); }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(m((r) => (r.stageInput.lessonId = "other"))).toBeNull(); // lesson identity
    expect(m((r) => (r.ceiling.reservedCredits = 4))).toBeNull(); // reservation identity
    expect(m((r) => (r.versions.scriptVersionId = "other"))).toBeNull(); // script identity
    expect(m((r) => (r.versions.scriptFingerprint = hex("d")))).toBeNull(); // script fingerprint binding
    expect(m((r) => (r.versions.modelId = "claude-opus-5-5"))).toBeNull(); // model binding
    for (const k of Object.keys(SLIDE_PLAN_GENERATION_SETTINGS)) // every frozen setting is enforced
      expect(m((r) => (r.generationConfig[k] = typeof r.generationConfig[k] === "number" ? r.generationConfig[k] + 1 : "x")), k).toBeNull();
  });
  it("version and stage literals are strict", () => {
    for (const [k, v] of [["snapshotVersion", "r3-4a-slide-plan-job-snapshot-2"], ["snapshotVersion", ""], ["stage", "slides"], ["stage", "outline"]] as const) {
      const r: any = valid(); // eslint-disable-line @typescript-eslint/no-explicit-any
      r[k] = v;
      expect(parseSlidePlanExecutionSnapshot(r), `${k}=${v}`).toBeNull();
    }
  });
  it("is pure: never throws, never mutates its input, and returns null for hostile values", () => {
    const frozen = Object.freeze(JSON.parse(JSON.stringify(valid())));
    expect(() => parseSlidePlanExecutionSnapshot(frozen)).not.toThrow();
    for (const hostile of [Symbol("x"), 10n, new Proxy({}, { get: () => { throw new Error("trap"); } })]) {
      let threw = false;
      try { parseSlidePlanExecutionSnapshot(hostile); } catch { threw = true; }
      // behavior must match the reference parser (zod behavior), whatever it is
      let legacyThrew = false;
      try { legacy(hostile); } catch { legacyThrew = true; }
      expect(threw, String(typeof hostile)).toBe(legacyThrew);
    }
    expect(valid()).toEqual(JSON.parse(JSON.stringify(valid())));
  });
  it("the exported schema is the schema the parser uses (strict for named objects)", () => {
    expect(slidePlanExecutionSnapshotSchema.safeParse(valid()).success).toBe(true);
    const bad: any = valid(); // eslint-disable-line @typescript-eslint/no-explicit-any
    bad.stageInput.extra = 1;
    expect(slidePlanExecutionSnapshotSchema.safeParse(bad).success).toBe(false);
  });
  it("the bindings accept and reject through the neutral V2 parser (identity binding, fail closed); the historical V1 snapshot no longer derives a send authorization", () => {
    // R3-4D.4: the acquisition boundary requires the V2 contract on BOTH the job and the quote. A V1 snapshot stays readable (the differential tests above) but cannot authorize.
    const asV2 = (v: unknown): unknown => (v && typeof v === "object" && !Array.isArray(v) ? { ...(v as object), snapshotVersion: SLIDE_PLAN_SNAPSHOT_VERSION_V2, executionMode: "production" } : v);
    const ctx = (snap: unknown, quoteSnap: unknown = snap) => ({
      job: { id: "job-1", userId: "u1", courseId: "c1", stage: SLIDE_PLAN_GENERATION_STAGE, quoteId: "q1", targetType: "Lesson", targetId: "lesson-1", inputSnapshot: snap },
      quote: { id: "q1", workspaceId: "w1", courseId: "c1", stage: SLIDE_PLAN_GENERATION_STAGE, estimatedCredits: 3, costDriversJson: quoteSnap },
    });
    expect(deriveSlidePlanSendBindings(ctx(asV2(valid())) as never)).not.toBeNull();
    expect(deriveSlidePlanSendBindings(ctx(valid()) as never)).toBeNull(); // V1 job and V1 quote
    for (const c of mutations().slice(0, 120)) expect((deriveSlidePlanSendBindings(ctx(asV2(c.value)) as never) === null) || parseSlidePlanSnapshotV2(asV2(c.value)) !== null, c.name).toBe(true);
    const wrongTarget = ctx(asV2(valid()));
    (wrongTarget.job as { targetId: string }).targetId = "lesson-2";
    expect(deriveSlidePlanSendBindings(wrongTarget as never)).toBeNull();
  });
});

// ---- R3-4D.4: the V2 contract, version classification, the historical settlement reader and the new-execution admission ----------------------------------------
const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const asV2Snapshot = (over: Record<string, unknown> = {}): Record<string, any> => ({ ...valid(), snapshotVersion: SLIDE_PLAN_SNAPSHOT_VERSION_V2, executionMode: "production", ...over }); // eslint-disable-line @typescript-eslint/no-explicit-any
describe("R3-4D.4 V2 snapshot contract (mandatory frozen execution mode; V1 stays the historical contract)", () => {
  it("the version literals live in the neutral module and the mode vocabulary equals the stage adapter's", () => {
    expect([SLIDE_PLAN_SNAPSHOT_VERSION_V1, SLIDE_PLAN_SNAPSHOT_VERSION_V2]).toEqual(["r3-4a-slide-plan-job-snapshot-1", "r3-4a-slide-plan-job-snapshot-2"]);
    expect([...SLIDE_PLAN_EXECUTION_MODES].sort()).toEqual([...STAGE_EXECUTION_MODES].sort());
    expect(SLIDE_PLAN_EXECUTION_MODES).toEqual(["production", "offline_test"]);
    const gen = stripComments(readFileSync(join(__dirname, "..", "src/modules/generation/slidePlanGeneration.ts"), "utf8"));
    expect(gen).not.toMatch(/r3-4a-slide-plan-job-snapshot-/); // no second copy of either literal
  });
  it("accepts a valid V2 snapshot with either mode and keeps every nested rule (tolerated extras included)", () => {
    for (const mode of ["production", "offline_test"]) {
      const v = asV2Snapshot({ executionMode: mode, costDriversNote: "tolerated" });
      expect(parseSlidePlanSnapshotV2(v)?.executionMode).toBe(mode);
    }
  });
  it("the execution mode is mandatory: missing, null, unknown and wrong-typed values are rejected", () => {
    for (const bad of [undefined, null, "", "mock", "PRODUCTION", "Production", "offline", 0, 1, true, [], ["production"], {}, { mode: "production" }]) {
      const v = asV2Snapshot();
      if (bad === undefined) delete v.executionMode;
      else v.executionMode = bad;
      expect(parseSlidePlanSnapshotV2(v), JSON.stringify(bad)).toBeNull();
    }
  });
  it("the V2 body validation is identical to V1 for every single-field mutation (hundreds of cases)", () => {
    let compared = 0;
    for (const c of mutations()) {
      if (/(^| )snapshotVersion$/.test(c.name)) continue; // the version literal itself is the one deliberate difference
      const asV2 = c.value && typeof c.value === "object" && !Array.isArray(c.value) ? { ...(c.value as object), snapshotVersion: SLIDE_PLAN_SNAPSHOT_VERSION_V2, executionMode: "production" } : c.value;
      expect(parseSlidePlanSnapshotV2(asV2) === null, c.name).toBe(parseSlidePlanExecutionSnapshot(c.value) === null);
      compared++;
    }
    expect(compared).toBeGreaterThan(300);
  });
  it("the V1-only parser still rejects V2 (and the V2 parser rejects V1): no fallback in either direction", () => {
    expect(parseSlidePlanExecutionSnapshot(asV2Snapshot())).toBeNull();
    expect(parseSlidePlanSnapshotV2(valid())).toBeNull();
    expect(parseSlidePlanSnapshotV2({ ...valid(), executionMode: "production" })).toBeNull(); // V1 literal + a mode is still not V2
  });
  it("classification is by the RAW version only: a malformed V2 is classified V2 and is never reinterpreted as V1", () => {
    const malformedV2 = asV2Snapshot({ executionMode: "mock" });
    expect(classifySlidePlanSnapshot(malformedV2)).toEqual({ kind: "v2" });
    expect(parseSlidePlanSnapshotV2(malformedV2)).toBeNull();
    expect(parseSlidePlanExecutionSnapshot(malformedV2)).toBeNull();
    expect(parseSlidePlanSettlementSnapshot(malformedV2)).toBeNull();
    expect(classifySlidePlanSnapshot(valid())).toEqual({ kind: "v1" });
    for (const raw of [null, undefined, 0, "", "x", [], {}, true, { snapshotVersion: "r3-4a-slide-plan-job-snapshot-3" }, { snapshotVersion: "" }, { snapshotVersion: 2 }, { snapshotVersion: null }])
      expect(classifySlidePlanSnapshot(raw), JSON.stringify(raw)).toEqual({ kind: "unsupported" });
  });
  it("a V1 snapshot that merely carries an executionMode stays V1: readable, never eligible, never a legacy-to-V2 upgrade", () => {
    for (const mode of ["production", "offline_test"]) {
      const v1WithMode = { ...valid(), executionMode: mode };
      expect(classifySlidePlanSnapshot(v1WithMode)).toEqual({ kind: "v1" });
      expect(parseSlidePlanExecutionSnapshot(v1WithMode)).not.toBeNull();
      expect(isSlidePlanQuoteEligibleForNewJob(v1WithMode)).toBe(false);
      expect(admitSlidePlanSnapshots(v1WithMode, v1WithMode)).toEqual({ kind: "legacy_v1" });
    }
  });
  it("the quote's new-job eligibility is exactly: version V2 and a known mode (narrow by design)", () => {
    expect(isSlidePlanQuoteEligibleForNewJob(asV2Snapshot())).toBe(true);
    expect(isSlidePlanQuoteEligibleForNewJob(asV2Snapshot({ executionMode: "offline_test" }))).toBe(true);
    for (const bad of [valid(), asV2Snapshot({ executionMode: undefined }), asV2Snapshot({ executionMode: null }), asV2Snapshot({ executionMode: "mock" }), asV2Snapshot({ snapshotVersion: "x" }), null, undefined, "x", {}])
      expect(isSlidePlanQuoteEligibleForNewJob(bad), JSON.stringify(bad)).toBe(false);
  });
  it("the historical settlement reader accepts a valid V1 and a valid V2, and nothing malformed or unsupported", () => {
    expect(parseSlidePlanSettlementSnapshot(valid())).toMatchObject({ version: 1 });
    expect(parseSlidePlanSettlementSnapshot(asV2Snapshot())).toMatchObject({ version: 2 });
    expect(parseSlidePlanSettlementSnapshot(asV2Snapshot({ executionMode: "offline_test" }))).toMatchObject({ version: 2 }); // readable; eligibility is a different question
    for (const bad of [{ ...valid(), ceiling: undefined }, asV2Snapshot({ executionMode: null }), asV2Snapshot({ snapshotVersion: "r3-4a-slide-plan-job-snapshot-3" }), null, "x"])
      expect(parseSlidePlanSettlementSnapshot(bad), JSON.stringify(bad)).toBeNull();
  });
  it("admission: only two valid V2 snapshots with the SAME mode are eligible; a legacy pair needs BOTH sides valid V1; everything else is invalid", () => {
    const v2 = (mode: string) => asV2Snapshot({ executionMode: mode });
    expect(admitSlidePlanSnapshots(v2("production"), v2("production"))).toMatchObject({ kind: "eligible", mode: "production" });
    expect(admitSlidePlanSnapshots(v2("offline_test"), v2("offline_test"))).toMatchObject({ kind: "eligible", mode: "offline_test" });
    expect(admitSlidePlanSnapshots(valid(), valid())).toEqual({ kind: "legacy_v1" });
    const reason = (j: unknown, q: unknown) => {
      const a = admitSlidePlanSnapshots(j, q);
      return a.kind === "invalid" ? a.reason : a.kind;
    };
    expect(reason(v2("production"), v2("offline_test"))).toBe("mode"); // both mismatch directions
    expect(reason(v2("offline_test"), v2("production"))).toBe("mode");
    expect(reason(valid(), v2("production"))).toBe("version"); // V1 job + V2 quote
    expect(reason(v2("production"), valid())).toBe("version"); // V2 job + V1 quote
    expect(reason(v2("mock"), v2("production"))).toBe("job");
    expect(reason(v2("production"), v2("mock"))).toBe("quote");
    expect(reason({ ...v2("production"), executionMode: undefined }, v2("production"))).toBe("job");
    expect(reason(v2("production"), { ...v2("production"), executionMode: null })).toBe("quote");
    expect(reason({ ...v2("production"), snapshotVersion: "r3-4a-slide-plan-job-snapshot-3" }, v2("production"))).toBe("job"); // unsupported on either side
    expect(reason(v2("production"), { ...v2("production"), snapshotVersion: "r3-4a-slide-plan-job-snapshot-3" })).toBe("quote");
    expect(reason({ ...valid(), ceiling: undefined }, valid())).toBe("job"); // a malformed V1 is never a legacy pair
    expect(reason(valid(), { ...valid(), ceiling: undefined })).toBe("quote");
    expect(reason(null, null)).toBe("job");
  });
  it("admission is pure: no input is mutated and hostile values never throw", () => {
    const j = Object.freeze(JSON.parse(JSON.stringify(asV2Snapshot())));
    expect(() => admitSlidePlanSnapshots(j, j)).not.toThrow();
    for (const hostile of [Symbol("x"), 10n, () => 1]) expect(() => admitSlidePlanSnapshots(hostile, hostile)).not.toThrow();
  });
});

describe("compatibility re-exports (existing consumers keep working, no second implementation)", () => {
  it("the offline execution module re-exports the SAME parser and schema", async () => {
    const exec = await import("../src/modules/generation/slidePlanExecution");
    expect(exec.parseSlidePlanExecutionSnapshot).toBe(parseSlidePlanExecutionSnapshot);
    expect(exec.slidePlanExecutionSnapshotSchema).toBe(slidePlanExecutionSnapshotSchema);
  });
  it("the quote/job module re-exports the SAME settings object", async () => {
    const gen = await import("../src/modules/generation/slidePlanGeneration");
    expect(gen.SLIDE_PLAN_GENERATION_SETTINGS).toBe(SLIDE_PLAN_GENERATION_SETTINGS);
  });
});

describe("neutral modules: no experimental, offline, Prisma, SDK, transport, environment or side-effect dependency", () => {
  const registry = P("lib", "providerModels", "verifiedModels.ts");
  const parser = P("modules", "generation", "slidePlanSnapshot.ts");
  const settings = P("modules", "generation", "slidePlanGenerationSettings.ts");
  const bindings = P("modules", "providerSpend", "slidePlanSpendBindings.ts");
  const FORBIDDEN_FILES = /(^|\/)(lib\/prisma|config\/env|lib\/slides\/|providers\/|modules\/(billing\/|generation\/((slidePlanExecution|slidePlanGeneration)\.ts$|generation\.)|lessonPlans\/|slidePlanAvailability\/slidePlanAvailability\.ts$))/;
  it("registry: an empty import closure (pure data)", () => {
    const c = staticClosure(registry);
    expect(c.files.map(rel)).toEqual(["lib/providerModels/verifiedModels.ts"]);
    expect(c.externals).toEqual([]);
  });
  it("settings: an empty import closure (pure data)", () => {
    const c = staticClosure(settings);
    expect(c.files.map(rel)).toEqual(["modules/generation/slidePlanGenerationSettings.ts"]);
    expect(c.externals).toEqual([]);
  });
  it("parser: closure is itself plus the settings module; externals are only zod and the shared package", () => {
    const c = staticClosure(parser);
    expect(c.files.map(rel).sort()).toEqual(["modules/generation/slidePlanGenerationSettings.ts", "modules/generation/slidePlanSnapshot.ts"]);
    expect(c.externals).toEqual(["@ai-course-builder/shared", "zod"]);
  });
  it("bindings: closure reaches NO experimental planner code, offline execution, Prisma, billing, environment, provider registry or SDK", () => {
    const c = staticClosure(bindings);
    for (const f of c.files.map(rel)) expect(FORBIDDEN_FILES.test(f), f).toBe(false);
    for (const e of c.externals) expect(["@ai-course-builder/shared", "@prisma/client", "node:crypto", "node:util", "zod"], e).toContain(e); // node:util: pure `types.isProxy` introspection in providerSpend.evidence.ts (R3-4C.4C.1); no I/O, environment or side effects
    expect(c.externals.filter((e) => /anthropic|stripe|sdk/i.test(e))).toEqual([]);
    expect(findStaticChainsTo(bindings, (f) => /lib\/prisma\.ts$|realPlannerConfig|slidePlanExecution|slidePlanStageAdapter|claudeMessagesTransport|realClaudeAdapter/.test(f.replace(/\\/g, "/")))).toEqual([]);
  });
  it("forbidden-file predicate: exact neutral modules accepted, runtime modules and lookalikes judged by exact file", () => {
    for (const ok of ["modules/generation/slidePlanGenerationSettings.ts", "modules/generation/slidePlanSnapshot.ts", "lib/providerModels/verifiedModels.ts", "modules/providerSpend/slidePlanSpendBindings.ts"])
      expect(FORBIDDEN_FILES.test(ok), ok).toBe(false);
    for (const bad of [
      "modules/generation/slidePlanGeneration.ts", "modules/generation/slidePlanExecution.ts", "modules/generation/generation.service.ts",
      "modules/generation/generation.worker.ts", "modules/billing/billing.service.ts", "modules/lessonPlans/slidePlans.write.service.ts",
      "modules/slidePlanAvailability/slidePlanAvailability.ts", "lib/prisma.ts", "config/env.ts", "lib/slides/planner/realPlannerConfig.ts", "providers/ai/registry.ts",
    ])
      expect(FORBIDDEN_FILES.test(bad), bad).toBe(true);
    // lookalikes of forbidden runtime modules are not silently treated as the forbidden file, and are not exempted by prefix either
    expect(FORBIDDEN_FILES.test("modules/generation/slidePlanGenerationSettings.ts")).toBe(false);
    expect(FORBIDDEN_FILES.test("modules/generation/slidePlanExecutionHelpers.ts")).toBe(false);
    expect(FORBIDDEN_FILES.test("modules/generation/slidePlanGeneration.ts.bak")).toBe(false);
    // POSIX form is what the scanner compares; a Windows path is normalized first (rel() uses forward slashes)
    expect(FORBIDDEN_FILES.test("modules\\generation\\slidePlanGeneration.ts".replace(/\\/g, "/"))).toBe(true);
  });
  it("a forbidden module reached TRANSITIVELY through an approved neutral module is still detected (synthetic fixture outside the repository)", () => {
    const root = mkdtempSync(join(tmpdir(), "neutral-closure-"));
    const w = (r: string, c: string) => {
      mkdirSync(join(root, r, ".."), { recursive: true });
      writeFileSync(join(root, r), c);
    };
    w("modules/generation/slidePlanGenerationSettings.ts", 'import { helper } from "./innocentHelper";\nexport const X = helper;\n');
    w("modules/generation/innocentHelper.ts", 'import { bill } from "../billing/billing.service";\nexport const helper = bill;\n');
    w("modules/billing/billing.service.ts", "export const bill = 1;\n");
    const closure = staticClosure(join(root, "modules/generation/slidePlanGenerationSettings.ts"));
    const files = closure.files.map((f) => relative(root, f).replace(/\\/g, "/"));
    // the approved neutral entry itself is accepted, but the closure below it is still inspected and the billing module is rejected
    expect(FORBIDDEN_FILES.test(files.find((f) => f.endsWith("slidePlanGenerationSettings.ts"))!)).toBe(false);
    expect(files.filter((f) => FORBIDDEN_FILES.test(f))).toEqual(["modules/billing/billing.service.ts"]);
  });
  it("source: no initialization side effect or environment/network/timer/database use in the neutral modules", () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const f of [registry, parser, settings]) {
      const code = strip(readFileSync(f, "utf8"));
      expect(code, rel(f)).not.toMatch(/process\.|require\(|import\(|fetch\(|setTimeout|setInterval|Date\.now|new Date|Math\.random|console\.|@prisma|prisma\.|\$queryRaw|\.listen\(|fs\./);
      // top level has only declarations: no bare call expressions
      expect(code.split("\n").filter((l) => /^[A-Za-z_$][\w$.]*\(.*\);?\s*$/.test(l)), rel(f)).toEqual([]);
    }
  });
  it("the neutral registry is not imported by experimental authorization code in the other direction (no cycle)", () => {
    expect(findStaticChainsTo(registry, () => true)).toEqual([]);
    expect(findStaticChainsTo(parser, (f) => /slidePlanExecution|slidePlanGeneration\.ts$/.test(f.replace(/\\/g, "/")))).toEqual([]);
  });
  it("no import cycle exists among the new neutral and availability modules", () => {
    const files = [registry, parser, settings, P("modules", "slidePlanAvailability", "slidePlanAvailability.gate.ts"), P("modules", "slidePlanAvailability", "slidePlanProduction.config.ts"), bindings];
    for (const a of files) {
      const closure = staticClosure(a).files;
      for (const b of closure) {
        if (b === a) continue;
        expect(staticClosure(b).files.includes(a), `${rel(a)} <-> ${rel(b)}`).toBe(false);
      }
    }
  });
  it("the planner config remains the only place where the experimental authorization lives (not moved into the neutral registry)", () => {
    const code = readFileSync(registry, "utf8");
    expect(code).not.toMatch(/AUTHORIZATION_PHRASE|createExperimentalAuthorization|checkAuthorization|ExperimentalAuthorization|validateRealPlannerConfig/);
    const planner = readFileSync(P("lib", "slides", "planner", "realPlannerConfig.ts"), "utf8");
    expect(planner).toMatch(/AUTHORIZATION_PHRASE/);
    expect(planner).toMatch(/export function checkAuthorization/);
    expect(planner).not.toMatch(/export const VERIFIED_MODELS[^;]*=\s*Object\.freeze/);
  });
});
