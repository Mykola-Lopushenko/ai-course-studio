import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVED_SLIDE_PLAN_ENV } from "./helpers/slidePlanAvailabilityFixture";

/**
 * A4-R3-4C.3 (D-C3.3, D-C3.4, D-C3.5). The REAL runtime assembly of the availability policy, WITHOUT the test seam: configuration comes
 * from process.env through the application's own validated `env` module (re-evaluated per case). This proves that, in this
 * milestone, the real application stays unavailable even when every other condition is satisfied, that nothing but the
 * explicit switch can activate anything, and that an invalid Slide Plan variable never affects application start-up.
 * No database, no network, no provider, no real credential: the credential below is a placeholder.
 */
const SAVED = { ...process.env };
const PLACEHOLDER_KEY = "placeholder-not-a-real-key-0000";
const slidePlanKeys = Object.keys(APPROVED_SLIDE_PLAN_ENV);

function setEnv(over: Record<string, string | undefined>) {
  for (const k of [...slidePlanKeys, "AI_PROVIDER", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "NODE_ENV", "GENERATION_JOB_STALE_TIMEOUT_MS"]) delete process.env[k];
  for (const [k, v] of Object.entries(over)) if (v !== undefined) process.env[k] = v;
}
const fresh = async () => {
  vi.resetModules();
  return import("../src/modules/slidePlanAvailability/slidePlanAvailability");
};
const FULL = { ...APPROVED_SLIDE_PLAN_ENV, AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: PLACEHOLDER_KEY, ANTHROPIC_MODEL: "claude-sonnet-5-5", NODE_ENV: "test", SESSION_SECRET: randomBytes(32).toString("hex") };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const k of Object.keys(process.env)) if (!(k in SAVED)) delete process.env[k];
  Object.assign(process.env, SAVED);
  vi.resetModules();
});

describe("the real application remains UNAVAILABLE in this milestone", () => {
  it("everything configured and valid (switch on, anthropic, credential, verified model, approved limits): still unavailable because production execution is not ready", async () => {
    setEnv(FULL);
    const m = await fresh();
    expect(m.PRODUCTION_EXECUTION_READY).toBe(false);
    expect(m.getSlidePlanAvailability()).toEqual({ available: false, reason: "PRODUCTION_EXECUTION_UNAVAILABLE", fields: [] });
  });
  it("the same holds with NODE_ENV=production and development", async () => {
    for (const nodeEnv of ["production", "development"]) {
      setEnv({ ...FULL, NODE_ENV: nodeEnv });
      const m = await fresh();
      expect(m.getSlidePlanAvailability(), nodeEnv).toMatchObject({ available: false, reason: "PRODUCTION_EXECUTION_UNAVAILABLE" });
    }
  });
  it("the guard throws the sanitized 503 and logs only the reason code and field names", async () => {
    setEnv(FULL);
    const m = await fresh();
    let err: any;
    try {
      m.assertSlidePlanProductionAvailable();
    } catch (e) {
      err = e;
    }
    expect([err?.status, err?.errorCode, err?.message]).toEqual([503, "SLIDE_PLAN_UNAVAILABLE", "Slide plan generation is currently unavailable. Please try again later."]);
    const calls = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(calls).toEqual([["slide_plan_unavailable", { reason: "PRODUCTION_EXECUTION_UNAVAILABLE", fields: [] }]]);
    const logged = JSON.stringify(calls);
    for (const secret of [PLACEHOLDER_KEY, "10000000", "2000000", "20000000", "500000"]) expect(logged).not.toContain(secret);
    expect(JSON.stringify(err)).not.toContain(PLACEHOLDER_KEY);
  });
});

describe("nothing but the explicit switch activates anything", () => {
  it.each([
    ["no switch, anthropic + credential", { ...FULL, SLIDE_PLAN_PRODUCTION_ENABLED: undefined }, "ACTIVATION_DISABLED"],
    ["switch false", { ...FULL, SLIDE_PLAN_PRODUCTION_ENABLED: "false" }, "ACTIVATION_DISABLED"],
    ["switch malformed (TRUE)", { ...FULL, SLIDE_PLAN_PRODUCTION_ENABLED: "TRUE" }, "ACTIVATION_MALFORMED"],
    ["switch malformed (1)", { ...FULL, SLIDE_PLAN_PRODUCTION_ENABLED: "1" }, "ACTIVATION_MALFORMED"],
    ["AI_PROVIDER=mock (the default provider) even with the switch on", { ...FULL, AI_PROVIDER: "mock" }, "PROVIDER_UNSUPPORTED"],
    ["provider unset (defaults to mock)", { ...FULL, AI_PROVIDER: undefined }, "PROVIDER_UNSUPPORTED"],
    ["credential blank is rejected at start-up by the application, so the key is absent: mock provider", { ...FULL, AI_PROVIDER: "mock", ANTHROPIC_API_KEY: "" }, "PROVIDER_UNSUPPORTED"],
    ["unverified model", { ...FULL, ANTHROPIC_MODEL: "claude-opus-5-5" }, "MODEL_UNSUPPORTED"],
    ["missing financial variable", { ...FULL, SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD: undefined }, "FINANCIAL_CONFIG_INVALID"],
    ["malformed runtime variable", { ...FULL, SLIDE_PLAN_LOCK_TIMEOUT_MS: "1s" }, "RUNTIME_CONFIG_INVALID"],
    ["stale threshold too small for the send window", { ...FULL, GENERATION_JOB_STALE_TIMEOUT_MS: "100000" }, "RUNTIME_CONFIG_INVALID"],
  ] as [string, Record<string, string | undefined>, string][])("%s", async (_n, env, reason) => {
    setEnv(env);
    const m = await fresh();
    expect(m.getSlidePlanAvailability()).toMatchObject({ available: false, reason });
  });
  it("a credential alone, with provider anthropic and no switch, activates nothing", async () => {
    setEnv({ NODE_ENV: "test", AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: PLACEHOLDER_KEY });
    const m = await fresh();
    expect(m.getSlidePlanAvailability()).toMatchObject({ available: false, reason: "ACTIVATION_DISABLED" });
  });
  it("readiness cannot be declared through any environment variable", async () => {
    setEnv({ ...FULL, SLIDE_PLAN_PRODUCTION_READY: "true", SLIDE_PLAN_EXECUTION_READY: "true", PRODUCTION_EXECUTION_READY: "true", SLIDE_PLAN_FORCE_ENABLE: "true" });
    const m = await fresh();
    expect(m.getSlidePlanAvailability()).toMatchObject({ available: false, reason: "PRODUCTION_EXECUTION_UNAVAILABLE" });
  });
});

describe("the test seam is restricted", () => {
  it.each(["production", "development"])("installing a trusted input throws when NODE_ENV=%s, and the real decision is unchanged", async (nodeEnv) => {
    setEnv({ ...FULL, NODE_ENV: nodeEnv });
    const m = await fresh();
    const { availableInput } = await import("./helpers/slidePlanAvailabilityFixture");
    expect(() => m.installSlidePlanAvailabilityInputForTests(availableInput())).toThrow(/NODE_ENV is test/);
    expect(m.getSlidePlanAvailability()).toMatchObject({ available: false, reason: "PRODUCTION_EXECUTION_UNAVAILABLE" });
  });
  it("NODE_ENV unset: the application does not start at all, so the seam cannot be reached", async () => {
    setEnv({ ...FULL, NODE_ENV: undefined });
    await expect(fresh()).rejects.toThrow(/Environment validation failed/);
  });
  it("under NODE_ENV=test the seam feeds the REAL policy (positive evaluation) and clearing it restores the real, unavailable decision", async () => {
    setEnv(FULL);
    const m = await fresh();
    const { availableInput } = await import("./helpers/slidePlanAvailabilityFixture");
    m.installSlidePlanAvailabilityInputForTests(availableInput());
    expect(m.getSlidePlanAvailability().available).toBe(true);
    m.installSlidePlanAvailabilityInputForTests(availableInput({ productionExecutionReady: false }));
    expect(m.getSlidePlanAvailability()).toMatchObject({ available: false, reason: "PRODUCTION_EXECUTION_UNAVAILABLE" });
    m.clearSlidePlanAvailabilityInputForTests();
    expect(m.getSlidePlanAvailability()).toMatchObject({ available: false, reason: "PRODUCTION_EXECUTION_UNAVAILABLE" });
  });
  it("a positive readiness evaluation executes nothing: it only returns a decision (no provider, no database, no worker runtime)", async () => {
    setEnv(FULL);
    const m = await fresh();
    const { availableInput } = await import("./helpers/slidePlanAvailabilityFixture");
    m.installSlidePlanAvailabilityInputForTests(availableInput());
    const a = m.assertSlidePlanProductionAvailable();
    expect(a.available).toBe(true);
    // the offline worker runtime is a separate, still-uninstalled seam: availability does not install or imply it
    const exec = await import("../src/modules/generation/slidePlanExecution");
    expect(typeof exec.installSlidePlanOfflineRuntimeForTests).toBe("function");
    expect(m.PRODUCTION_EXECUTION_READY).toBe(false);
  });
  it("the installed input is a frozen copy: mutating the original afterwards cannot change the decision", async () => {
    setEnv(FULL);
    const m = await fresh();
    const { availableInput } = await import("./helpers/slidePlanAvailabilityFixture");
    const input = availableInput();
    m.installSlidePlanAvailabilityInputForTests(input);
    (input.slidePlanEnv as Record<string, string>).SLIDE_PLAN_PRODUCTION_ENABLED = "false";
    expect(m.getSlidePlanAvailability().available).toBe(true);
  });
});

describe("invalid Slide Plan configuration never affects unrelated application configuration", () => {
  it("the application environment loads normally with every Slide Plan variable garbage, and exposes none of them", async () => {
    setEnv({ NODE_ENV: "test", ...Object.fromEntries(slidePlanKeys.map((k) => [k, "%%garbage%%"])) });
    vi.resetModules();
    const { env } = await import("../src/config/env");
    expect(env.AI_PROVIDER).toBe("mock");
    expect(env.TTS_PROVIDER).toBe("mock");
    expect(env.VIDEO_RENDERER).toBe("mock");
    expect(Object.keys(env).filter((k) => /^SLIDE_PLAN_(PRODUCTION|SPEND|MAX_CONCURRENT|WHOLE|PERSISTENCE|SAFETY|PREFLIGHT|LOCK)/.test(k))).toEqual([]);
    const m = await import("../src/modules/slidePlanAvailability/slidePlanAvailability");
    expect(m.getSlidePlanAvailability().available).toBe(false); // only Slide Plan production is unavailable
  });
  it("the existing application-wide validation is preserved (a bad AI_PROVIDER or a missing key still fails start-up)", async () => {
    setEnv({ NODE_ENV: "test", AI_PROVIDER: "claude" });
    vi.resetModules();
    await expect(import("../src/config/env")).rejects.toThrow(/Environment validation failed/);
    setEnv({ NODE_ENV: "test", AI_PROVIDER: "anthropic" });
    vi.resetModules();
    await expect(import("../src/config/env")).rejects.toThrow(/ANTHROPIC_API_KEY is required/);
  });
});
