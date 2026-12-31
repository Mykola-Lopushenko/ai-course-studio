import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SLIDE_PLAN_PUBLIC_ERRORS,
  SLIDE_PLAN_UNAVAILABLE_MESSAGE,
  evaluateSlidePlanAvailability,
  publicErrorForUnavailable,
  type SlidePlanAvailabilityInput,
  type SlidePlanUnavailableReason,
} from "../src/modules/slidePlanAvailability/slidePlanAvailability.gate";
import { SLIDE_PLAN_RUNTIME_ENV, SLIDE_PLAN_SPEND_ENV } from "../src/modules/slidePlanAvailability/slidePlanProduction.config";
import { availableInput } from "./helpers/slidePlanAvailabilityFixture";

/**
 * A4-R3-4C.3 (D-C3.4, D-C3.5, D-C3.6). The pure shared availability policy: every denial condition, deterministic reason
 * selection, the safe public mapping, and the fact that nothing a caller supplies can make production execution "ready".
 */
const gate = (over: Partial<SlidePlanAvailabilityInput> = {}) => evaluateSlidePlanAvailability(availableInput(over));
const withEnv = (over: Record<string, string | undefined>) => availableInput({ slidePlanEnv: { ...availableInput().slidePlanEnv, ...over } });
const reasonOf = (i: SlidePlanAvailabilityInput) => {
  const r = evaluateSlidePlanAvailability(i);
  return r.available ? "AVAILABLE" : r.reason;
};

describe("controlled positive evaluation", () => {
  it("every condition satisfied, including trusted readiness, is available and returns the canonical configuration", () => {
    const r = gate();
    expect(r.available).toBe(true);
    if (!r.available) return;
    expect(r.modelId).toBe("claude-sonnet-5-5");
    expect(r.config.limits.perJobCeilingMicroUsd).toBe(500_000n);
    expect(r.config.limits.maxConcurrentSends).toBe(2);
  });
});

describe("every denial condition", () => {
  it("1. activation switch: missing", () => {
    const i = availableInput();
    const { SLIDE_PLAN_PRODUCTION_ENABLED: _drop, ...rest } = i.slidePlanEnv;
    void _drop;
    expect(reasonOf({ ...i, slidePlanEnv: rest })).toBe("ACTIVATION_DISABLED");
  });
  it("1. activation switch: explicit false", () => {
    expect(reasonOf(withEnv({ SLIDE_PLAN_PRODUCTION_ENABLED: "false" }))).toBe("ACTIVATION_DISABLED");
  });
  it.each(["TRUE", "1", "yes", "on", " true", "true ", "", "enabled", "True"])("1. activation switch: malformed/unsafe %j is denied, never enabled", (v) => {
    expect(reasonOf(withEnv({ SLIDE_PLAN_PRODUCTION_ENABLED: v }))).toBe("ACTIVATION_MALFORMED");
  });
  it.each([undefined, "mock", "claude", "openai", "Anthropic", "ANTHROPIC", " anthropic", ""])("2. unsupported provider %j", (provider) => {
    expect(gate({ provider })).toMatchObject({ available: false, reason: "PROVIDER_UNSUPPORTED" });
  });
  it.each([undefined, "", "   ", "\n\t"])("3. missing or blank credentials %j", (credential) => {
    expect(gate({ credential })).toMatchObject({ available: false, reason: "CREDENTIALS_MISSING" });
  });
  it.each([undefined, "", "claude-opus-5-5", "gpt-6", "toString", "__proto__", "constructor", "claude-sonnet-5-5 ", "CLAUDE-SONNET-5-5"])("4. unsupported model %j", (modelId) => {
    expect(gate({ modelId })).toMatchObject({ available: false, reason: "MODEL_UNSUPPORTED" });
  });
  it("5. invalid financial configuration (missing, malformed, inconsistent)", () => {
    expect(gate({ slidePlanEnv: { ...availableInput().slidePlanEnv, [SLIDE_PLAN_SPEND_ENV.userDailyMicroUsd]: undefined } })).toMatchObject({ available: false, reason: "FINANCIAL_CONFIG_INVALID" });
    expect(reasonOf(withEnv({ [SLIDE_PLAN_SPEND_ENV.globalDailyMicroUsd]: "10.5" }))).toBe("FINANCIAL_CONFIG_INVALID");
    expect(reasonOf(withEnv({ [SLIDE_PLAN_SPEND_ENV.userDailyMicroUsd]: "40000000" }))).toBe("FINANCIAL_CONFIG_INVALID");
  });
  it("5b. a lower positive per-job ceiling is not rejected by the gate (per-request admission is enforced by acquireSend)", () => {
    for (const v of ["1", "250000", "499999", "500000"])
      expect(gate({ slidePlanEnv: { ...availableInput().slidePlanEnv, [SLIDE_PLAN_SPEND_ENV.perJobCeilingMicroUsd]: v } }).available).toBe(true);
    // existing cross-field constraints stay enforced
    expect(reasonOf(withEnv({ [SLIDE_PLAN_SPEND_ENV.perJobCeilingMicroUsd]: "2000001" }))).toBe("FINANCIAL_CONFIG_INVALID");
    expect(reasonOf(withEnv({ [SLIDE_PLAN_SPEND_ENV.perJobCeilingMicroUsd]: "0" }))).toBe("FINANCIAL_CONFIG_INVALID");
    expect(JSON.stringify(gate({ slidePlanEnv: { ...availableInput().slidePlanEnv, [SLIDE_PLAN_SPEND_ENV.perJobCeilingMicroUsd]: "2000001" } }))).not.toContain("slidePlanQuoteCeiling");
  });
  it("6. invalid runtime configuration", () => {
    expect(reasonOf(withEnv({ [SLIDE_PLAN_RUNTIME_ENV.lockTimeoutMs]: "x" }))).toBe("RUNTIME_CONFIG_INVALID");
    expect(gate({ staleJobTimeoutMs: 100_000 })).toMatchObject({ available: false, reason: "RUNTIME_CONFIG_INVALID" });
    expect(gate({ staleJobTimeoutMs: undefined })).toMatchObject({ available: false, reason: "RUNTIME_CONFIG_INVALID" });
  });
  it("7. valid configuration but production execution not ready", () => {
    expect(gate({ productionExecutionReady: false })).toMatchObject({ available: false, reason: "PRODUCTION_EXECUTION_UNAVAILABLE" });
  });
});

describe("readiness is strictly boolean true: no coercion, no bypass", () => {
  it.each([1, "true", "yes", {}, [], "ready", 0, null, undefined])("a non-boolean readiness value %j is not ready", (v) => {
    expect(gate({ productionExecutionReady: v as never })).toMatchObject({ available: false, reason: "PRODUCTION_EXECUTION_UNAVAILABLE" });
  });
  it("readiness cannot be declared through Slide Plan environment variables", () => {
    for (const name of ["SLIDE_PLAN_PRODUCTION_READY", "SLIDE_PLAN_EXECUTION_READY", "PRODUCTION_EXECUTION_READY", "SLIDE_PLAN_FORCE_ENABLE", "SLIDE_PLAN_BYPASS_READINESS"])
      expect(gate({ productionExecutionReady: false, slidePlanEnv: { ...availableInput().slidePlanEnv, [name]: "true" } }).available, name).toBe(false);
  });
  it("a caller-supplied provider, model, execution mode or financial field inside the environment record changes nothing", () => {
    const base = { ...availableInput().slidePlanEnv };
    const spoof = { ...base, SLIDE_PLAN_PROVIDER: "anthropic", SLIDE_PLAN_MODEL: "claude-sonnet-5-5", SLIDE_PLAN_EXECUTION_MODE: "production", AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-x", NODE_ENV: "production" };
    expect(gate({ provider: "mock", slidePlanEnv: spoof }).available).toBe(false);
    expect(gate({ credential: undefined, slidePlanEnv: spoof }).available).toBe(false);
    expect(gate({ modelId: "claude-opus-5-5", slidePlanEnv: spoof }).available).toBe(false);
  });
});

describe("no accidental activation", () => {
  const off = (over: Partial<SlidePlanAvailabilityInput>) => {
    const i = availableInput(over);
    const { SLIDE_PLAN_PRODUCTION_ENABLED: _d, ...rest } = i.slidePlanEnv;
    void _d;
    return { ...i, slidePlanEnv: rest };
  };
  it("AI_PROVIDER=anthropic with a credential, a verified model and a ready runtime does NOT enable without the switch", () => {
    expect(reasonOf(off({}))).toBe("ACTIVATION_DISABLED");
  });
  it("provider credentials alone never activate", () => {
    expect(reasonOf(off({ credential: "sk-ant-valid-looking-credential-0000000000" }))).toBe("ACTIVATION_DISABLED");
  });
  it("an environment name (NODE_ENV) in the record never activates", () => {
    for (const nodeEnv of ["production", "development", "test"])
      expect(reasonOf({ ...off({}), slidePlanEnv: { ...off({}).slidePlanEnv, NODE_ENV: nodeEnv } })).toBe("ACTIVATION_DISABLED");
  });
  it("the switch alone, with nothing else configured, is not available", () => {
    expect(evaluateSlidePlanAvailability({ slidePlanEnv: { SLIDE_PLAN_PRODUCTION_ENABLED: "true" }, provider: undefined, credential: undefined, modelId: undefined, staleJobTimeoutMs: undefined, productionExecutionReady: false }).available).toBe(false);
  });
});

describe("deterministic reason selection (first failing condition wins)", () => {
  const worst = (): SlidePlanAvailabilityInput => ({ slidePlanEnv: { SLIDE_PLAN_PRODUCTION_ENABLED: "yes" }, provider: "mock", credential: "", modelId: "nope", staleJobTimeoutMs: 1, productionExecutionReady: false });
  it("walks the documented order as each earlier condition is repaired", () => {
    const steps: [Partial<SlidePlanAvailabilityInput>, SlidePlanUnavailableReason][] = [];
    let i = worst();
    expect(reasonOf(i)).toBe("ACTIVATION_MALFORMED");
    i = { ...i, slidePlanEnv: { ...availableInput().slidePlanEnv, [SLIDE_PLAN_SPEND_ENV.userDailyMicroUsd]: "x" } };
    expect(reasonOf(i)).toBe("PROVIDER_UNSUPPORTED");
    i = { ...i, provider: "anthropic" };
    expect(reasonOf(i)).toBe("CREDENTIALS_MISSING");
    i = { ...i, credential: "placeholder" };
    expect(reasonOf(i)).toBe("MODEL_UNSUPPORTED");
    i = { ...i, modelId: "claude-sonnet-5-5" };
    expect(reasonOf(i)).toBe("FINANCIAL_CONFIG_INVALID");
    i = { ...i, slidePlanEnv: { ...availableInput().slidePlanEnv, [SLIDE_PLAN_RUNTIME_ENV.lockTimeoutMs]: "x" } };
    expect(reasonOf(i)).toBe("RUNTIME_CONFIG_INVALID");
    i = { ...i, slidePlanEnv: availableInput().slidePlanEnv, staleJobTimeoutMs: 600_000 };
    expect(reasonOf(i)).toBe("PRODUCTION_EXECUTION_UNAVAILABLE");
    i = { ...i, productionExecutionReady: true };
    expect(reasonOf(i)).toBe("AVAILABLE");
    void steps;
  });
  it("the same input always yields the same result", () => {
    const a = JSON.stringify(gate({ productionExecutionReady: false }));
    for (let n = 0; n < 5; n++) expect(JSON.stringify(gate({ productionExecutionReady: false }))).toBe(a);
  });
  it("does not mutate its input", () => {
    const i = Object.freeze({ ...availableInput(), slidePlanEnv: Object.freeze({ ...availableInput().slidePlanEnv }) });
    expect(() => evaluateSlidePlanAvailability(i)).not.toThrow();
  });
});

describe("safe public error mapping (D-C3.6)", () => {
  const REASONS: SlidePlanUnavailableReason[] = ["ACTIVATION_DISABLED", "ACTIVATION_MALFORMED", "PROVIDER_UNSUPPORTED", "CREDENTIALS_MISSING", "MODEL_UNSUPPORTED", "FINANCIAL_CONFIG_INVALID", "RUNTIME_CONFIG_INVALID", "PRODUCTION_EXECUTION_UNAVAILABLE"];
  it("the approved contract is exactly 503 / 429 / 429 with the approved codes", () => {
    expect(SLIDE_PLAN_PUBLIC_ERRORS.UNAVAILABLE).toEqual({ status: 503, code: "SLIDE_PLAN_UNAVAILABLE" });
    expect(SLIDE_PLAN_PUBLIC_ERRORS.SPEND_LIMIT_REACHED).toEqual({ status: 429, code: "SLIDE_PLAN_SPEND_LIMIT_REACHED" });
    expect(SLIDE_PLAN_PUBLIC_ERRORS.CONCURRENCY_LIMIT_REACHED).toEqual({ status: 429, code: "SLIDE_PLAN_CONCURRENCY_LIMIT_REACHED" });
  });
  it("every internal reason maps to the SAME sanitized 503: the reason is never disclosed", () => {
    const first = publicErrorForUnavailable(REASONS[0]!);
    for (const r of REASONS) {
      const e = publicErrorForUnavailable(r);
      expect(e).toEqual(first);
      expect(e).toEqual({ status: 503, code: "SLIDE_PLAN_UNAVAILABLE", message: "Slide plan generation is currently unavailable. Please try again later." });
      expect(JSON.stringify(e)).not.toMatch(/config|credential|provider|model|limit|spend|micro|switch|env|ready|anthropic|key/i);
    }
    expect(SLIDE_PLAN_UNAVAILABLE_MESSAGE).toBe("Slide plan generation is currently unavailable. Please try again later.");
  });
  it("an unavailable configuration is never reported as a spend or concurrency limit, and no Retry-After is invented", () => {
    for (const r of REASONS) {
      const e = publicErrorForUnavailable(r) as unknown as Record<string, unknown>;
      expect(e.code).not.toBe(SLIDE_PLAN_PUBLIC_ERRORS.SPEND_LIMIT_REACHED.code);
      expect(e.code).not.toBe(SLIDE_PLAN_PUBLIC_ERRORS.CONCURRENCY_LIMIT_REACHED.code);
      expect(e.status).not.toBe(429);
      expect(Object.keys(e).sort()).toEqual(["code", "message", "status"]);
    }
  });
  it("a denial never contains a configuration value, credential or fingerprint", () => {
    const secret = "sk-ant-SECRET-0123456789";
    const r = gate({ credential: secret, productionExecutionReady: false, slidePlanEnv: { ...availableInput().slidePlanEnv, [SLIDE_PLAN_SPEND_ENV.globalDailyMicroUsd]: "7777777" } });
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(JSON.stringify(r)).not.toContain("7777777");
  });
  it("the diagnostic payload for malformed values carries field NAMES only, never the offending value (server-side warning redaction)", () => {
    const leaks = ["sk-ant-LEAK-1234567890", "postgresql://user:pw@host/db", "99999999999999999999999", "1e9", "-5"];
    for (const leak of leaks)
      for (const name of [...Object.values(SLIDE_PLAN_SPEND_ENV), ...Object.values(SLIDE_PLAN_RUNTIME_ENV), "SLIDE_PLAN_PRODUCTION_ENABLED"]) {
        const r = gate({ credential: leak, slidePlanEnv: { ...availableInput().slidePlanEnv, [name]: leak } });
        expect(r.available).toBe(false);
        if (!r.available) {
          const logged = JSON.stringify({ reason: r.reason, fields: r.fields });
          expect(logged).not.toContain(leak);
          expect(logged).not.toMatch(/[0-9]{4,}|sk-|postgres|key|secret|password/i);
        }
      }
  });
});

describe("the gate is pure: no I/O, no provider, no database, no environment access", () => {
  const dir = join(__dirname, "..", "src", "modules", "slidePlanAvailability");
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const files = ["slidePlanAvailability.gate.ts", "slidePlanProduction.config.ts"];
  it.each(files)("%s has no process.env, I/O, network, database, SDK, transport or financial-service reference", (f) => {
    const code = strip(readFileSync(join(dir, f), "utf8"));
    expect(code).not.toMatch(/process\.env|config\/env|@prisma\/client|lib\/prisma|\$queryRaw|\$transaction|fetch\(|node:fs|node:net|node:http|@anthropic-ai|createProviderSpendService|authorizeProviderSend|reserveCredits|recordReserveEntry|Date\.now|new Date|console\./);
  });
  it("the gate and config import only each other, the neutral registry, the pure settings and the spend config validator", () => {
    for (const f of files) {
      const specs = [...strip(readFileSync(join(dir, f), "utf8")).matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
      for (const s of specs)
        expect(["../generation/slidePlanGenerationSettings", "../../lib/providerModels/verifiedModels", "../providerSpend/providerSpend.config", "./slidePlanProduction.config"], `${f} -> ${s}`).toContain(s);
    }
  });
  it("lists the availability directory as expected (guards against a vacuous scan)", () => {
    expect(readdirSync(dir).sort()).toEqual(["slidePlanAvailability.gate.ts", "slidePlanAvailability.ts", "slidePlanProduction.config.ts"]);
  });
});
