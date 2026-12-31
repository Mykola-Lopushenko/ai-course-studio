import { describe, expect, it } from "vitest";
import {
  SLIDE_PLAN_PRODUCTION_ENABLED_VAR,
  SLIDE_PLAN_RUNTIME_ENV,
  SLIDE_PLAN_SPEND_ENV,
  parseActivationSwitch,
  parseSlidePlanProductionConfig,
} from "../src/modules/slidePlanAvailability/slidePlanProduction.config";
import { PROVIDER_SPEND_APPROVED_DEFAULTS, providerSpendConfigFingerprint, validateProviderSpendConfig } from "../src/modules/providerSpend/providerSpend.config";
import { APPROVED_SLIDE_PLAN_ENV } from "./helpers/slidePlanAvailabilityFixture";

/**
 * A4-R3-4C.3 (D-C3.3, D-C3.4). Pure, offline tests of the Slide Plan production configuration parser: the activation switch
 * and the strict numeric parsing that feeds the single R3-4C.2 validator. No process.env, no database, no network.
 */
const STALE = 600_000;
const env = (over: Record<string, string | undefined> = {}) => ({ ...APPROVED_SLIDE_PLAN_ENV, ...over });
// The stale threshold is forwarded EXACTLY as given. A default parameter would substitute STALE for an explicit `undefined`,
// so the "missing" case would never reach the parser; the rest-parameter form keeps "not supplied" and "supplied undefined" distinct.
const parse = (over: Record<string, string | undefined> = {}, ...rest: [stale?: unknown]) =>
  parseSlidePlanProductionConfig(env(over), rest.length === 0 ? STALE : rest[0]);

describe("activation switch: only the exact lowercase string true enables", () => {
  it("missing means disabled and explicit false means disabled", () => {
    expect(parseActivationSwitch(undefined)).toBe("disabled");
    expect(parseActivationSwitch("false")).toBe("disabled");
  });
  it("exact true enables", () => {
    expect(parseActivationSwitch("true")).toBe("enabled");
  });
  it.each([
    "TRUE", "True", "tRuE", "1", "0", "yes", "no", "on", "off", "y", "t", "enabled", "enable", " true", "true ", "true\n", "\ttrue",
    "", " ", "null", "undefined", "NaN", "[]", "{}", "[true]", "truee", "ttrue", "'true'", '"true"', "true;", "２", "ｔｒｕｅ", "yes please",
  ])("malformed or unsafe-truthy value %j is never enabled", (v) => {
    expect(parseActivationSwitch(v)).toBe("malformed");
  });
  it.each([true, false, 1, 0, null, {}, []])("non-string value %j is never enabled (no JavaScript truthiness)", (v) => {
    expect(parseActivationSwitch(v as never)).toBe("malformed");
  });
  it("the variable name is the approved one", () => {
    expect(SLIDE_PLAN_PRODUCTION_ENABLED_VAR).toBe("SLIDE_PLAN_PRODUCTION_ENABLED");
  });
});

describe("example configuration", () => {
  it("parses to exactly the example values, as BigInt micro-USD and integer milliseconds", () => {
    const r = parse();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.limits).toEqual({
      perJobCeilingMicroUsd: 500_000n,
      globalDailyMicroUsd: 10_000_000n,
      userDailyMicroUsd: 2_000_000n,
      userMonthlyMicroUsd: 20_000_000n,
      globalDailyFailedCostMicroUsd: 2_000_000n,
      maxConcurrentSends: 2,
    });
    expect(r.config.timings).toEqual({
      wholeCallDeadlineMs: 120_000,
      persistenceBudgetMs: 10_000,
      safetyMarginMs: 30_000,
      preflightBudgetMs: 30_000,
      staleJobTimeoutMs: 600_000,
      lockTimeoutMs: 1_000,
    });
    for (const v of Object.values(r.config.limits).slice(0, 5)) expect(typeof v).toBe("bigint");
  });
  it("is identical (values AND fingerprint) to the documented R3-4C.2 approved defaults", () => {
    const r = parse();
    if (!r.ok) throw new Error("approved configuration must parse");
    const expected = validateProviderSpendConfig(PROVIDER_SPEND_APPROVED_DEFAULTS);
    expect(r.config).toEqual(expected);
    expect(providerSpendConfigFingerprint(r.config)).toBe(providerSpendConfigFingerprint(expected));
  });
  it("the parsed configuration is frozen (one canonical, immutable representation)", () => {
    const r = parse();
    if (!r.ok) throw new Error("approved configuration must parse");
    expect(Object.isFrozen(r.config)).toBe(true);
    expect(Object.isFrozen(r.config.limits)).toBe(true);
    expect(Object.isFrozen(r.config.timings)).toBe(true);
  });
  it("does not need, read or depend on the activation switch value", () => {
    expect(parse({ SLIDE_PLAN_PRODUCTION_ENABLED: "garbage" }).ok).toBe(true);
  });
});

const MONEY = Object.entries(SLIDE_PLAN_SPEND_ENV);
const WHOLE = Object.entries(SLIDE_PLAN_RUNTIME_ENV);

describe("missing configuration fails closed and nothing is substituted", () => {
  it.each([...MONEY, ...WHOLE])("%s missing is an error naming the field and no config is produced", (field, name) => {
    const r = parse({ [name]: undefined });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fields.length).toBeGreaterThan(0);
    expect(r.fields.join(",")).toContain(field);
  });
  it("every variable missing at once is an error (no defaults are applied)", () => {
    const r = parseSlidePlanProductionConfig({}, STALE);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fields.length).toBe(MONEY.length + WHOLE.length);
  });
  it("a missing stale threshold is an error", () => {
    for (const bad of [undefined, null, "600000", Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      const r = parse({}, bad);
      expect(r.ok, String(bad)).toBe(false);
    }
  });
});

describe("malformed values are rejected, never repaired", () => {
  const bad = ["", " ", "abc", "1e6", "1.5", "1,000", "1_000", "-1", "+1", "0x10", " 100", "100 ", "100\n", "00100", "０１", "NaN", "Infinity", "null", "1/2", "1.0", ".5"];
  it.each(MONEY.flatMap(([f, n]) => bad.map((v) => [f, n, v] as const)))("%s rejects %j", (_f, name, v) => {
    expect(parse({ [name]: v }).ok).toBe(false);
  });
  it.each(WHOLE.flatMap(([f, n]) => bad.map((v) => [f, n, v] as const)))("%s rejects %j", (_f, name, v) => {
    expect(parse({ [name]: v }).ok).toBe(false);
  });
  it("zero is rejected for every limit and timing (the shared validator requires positive values)", () => {
    for (const [, name] of [...MONEY, ...WHOLE]) expect(parse({ [name]: "0" }).ok, name).toBe(false);
  });
  it("negative values are rejected", () => {
    for (const [, name] of [...MONEY, ...WHOLE]) expect(parse({ [name]: "-5" }).ok, name).toBe(false);
  });
  it("fractional values are rejected", () => {
    for (const [, name] of [...MONEY, ...WHOLE]) expect(parse({ [name]: "5.5" }).ok, name).toBe(false);
  });
});

describe("overflow", () => {
  it("money beyond the shared maximum or beyond 19 digits is rejected without precision loss", () => {
    const name = SLIDE_PLAN_SPEND_ENV.globalDailyMicroUsd;
    expect(parse({ [name]: "9000000000000000001" }).ok).toBe(false); // > MAX_MONEY
    expect(parse({ [name]: "99999999999999999999" }).ok).toBe(false); // 20 digits
    expect(parse({ [name]: "18446744073709551616" }).ok).toBe(false);
  });
  it("a very large but valid money value keeps BigInt precision", () => {
    const g = SLIDE_PLAN_SPEND_ENV.globalDailyMicroUsd;
    const r = parse({ [g]: "8999999999999999999", [SLIDE_PLAN_SPEND_ENV.userMonthlyMicroUsd]: "8999999999999999998" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.config.limits.globalDailyMicroUsd).toBe(8_999_999_999_999_999_999n);
  });
  it("whole numbers beyond 15 digits or the safe-integer range are rejected, and so are values above the shared maxima", () => {
    for (const [, name] of WHOLE) {
      expect(parse({ [name]: "9007199254740993" }).ok, name).toBe(false);
      expect(parse({ [name]: "1234567890123456" }).ok, name).toBe(false);
    }
    expect(parse({ [SLIDE_PLAN_RUNTIME_ENV.maxConcurrentSends]: "1001" }).ok).toBe(false);
    expect(parse({ [SLIDE_PLAN_RUNTIME_ENV.wholeCallDeadlineMs]: String(24 * 60 * 60 * 1000 + 1) }).ok).toBe(false);
    expect(parse({ [SLIDE_PLAN_RUNTIME_ENV.lockTimeoutMs]: "99" }).ok).toBe(false);
    expect(parse({ [SLIDE_PLAN_RUNTIME_ENV.lockTimeoutMs]: "4001" }).ok).toBe(false);
  });
});

describe("cross-field relationships are enforced by the existing validator", () => {
  const S = SLIDE_PLAN_SPEND_ENV;
  const R = SLIDE_PLAN_RUNTIME_ENV;
  it.each([
    ["per-job above user daily", { [S.perJobCeilingMicroUsd]: "2000001" }, "financial"],
    ["per-job above failed-cost limit", { [S.perJobCeilingMicroUsd]: "2000001", [S.userDailyMicroUsd]: "2500000", [S.userMonthlyMicroUsd]: "20000000" }, "financial"],
    ["user daily above user monthly", { [S.userDailyMicroUsd]: "20000001", [S.globalDailyMicroUsd]: "40000000" }, "financial"],
    ["user daily above global daily", { [S.globalDailyMicroUsd]: "1999999", [S.globalDailyFailedCostMicroUsd]: "1000000" }, "financial"],
    ["failed cost above global daily", { [S.globalDailyFailedCostMicroUsd]: "10000001" }, "financial"],
  ])("%s", (_n, over, kind) => {
    const r = parse(over);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe(kind);
  });
  it("a stale threshold that cannot cover the send window plus preflight is a RUNTIME error", () => {
    const r = parse({}, 150_000); // send window 120000 + 10000 + 30000 = 160000, plus preflight 30000 = 190000 > 150000
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("runtime");
      expect(r.fields).toEqual(["timings.staleJobTimeoutMs<=window+preflight"]);
    }
  });
  it("a malformed money variable is a FINANCIAL error and a malformed timing is a RUNTIME error", () => {
    const f = parse({ [S.userDailyMicroUsd]: "x" });
    const t = parse({ [R.preflightBudgetMs]: "x" });
    expect(!f.ok && f.kind).toBe("financial");
    expect(!t.ok && t.kind).toBe("runtime");
  });
  it("financial errors take precedence when both kinds are present", () => {
    const r = parse({ [S.userDailyMicroUsd]: "x", [R.preflightBudgetMs]: "x" });
    expect(!r.ok && r.kind).toBe("financial");
  });
});

describe("safety of the parser itself", () => {
  it("never throws and never echoes a value in its result", () => {
    const secret = "sk-ant-SECRET-VALUE";
    const r = parseSlidePlanProductionConfig({ ...APPROVED_SLIDE_PLAN_ENV, [SLIDE_PLAN_SPEND_ENV.globalDailyMicroUsd]: secret }, STALE);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(secret);
  });
  it("is deterministic and does not mutate its input", () => {
    const src = Object.freeze({ ...APPROVED_SLIDE_PLAN_ENV });
    const a = parseSlidePlanProductionConfig(src, STALE);
    const b = parseSlidePlanProductionConfig(src, STALE);
    expect(JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toBe(JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  });
  it("unknown variables are ignored and cannot alter the result (no caller-controlled gate key or extra limits)", () => {
    const a = parse();
    const b = parse({ SLIDE_PLAN_GATE_KEY: "attacker", SLIDE_PLAN_EXTRA_LIMIT: "999999999", SLIDE_PLAN_SEND_GATE_KEY: "x" });
    expect(JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toBe(JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  });
});
