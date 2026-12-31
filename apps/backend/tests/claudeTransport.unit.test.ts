import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { context } from "./slideRealPlannerHelpers";
import { draftWireJsonSchema } from "../src/lib/slides/planner/slidePlanDraftSchema";
import { canonicalJson } from "../src/lib/slides/reviewItems";
import { wireSchemaFingerprint, WIRE_SCHEMA_FINGERPRINT_VERSION as PLANNER_WIRE_VERSION } from "../src/lib/slides/planner/wireSchemaFingerprint";
import { estimateInputTokens, tokensToMicroUsd } from "../src/lib/slides/planner/budgetGuard";
import { TOOL_USE_OVERHEAD_TOKENS as PLANNER_OVERHEAD } from "../src/lib/slides/planner/realPlannerConfig";
import { PROMPT_VERSION } from "../src/lib/slides/planner/slidePlanPrompt";
import { SLIDE_PLAN_GENERATION_SETTINGS } from "../src/modules/generation/slidePlanGenerationSettings";
import { snapshotJsonValue, SnapshotRejectedError, SNAPSHOT_MAX_DEPTH } from "../src/modules/claudeTransport/immutableSnapshot";
import {
  verifySlidePlanRequest,
  canonicalJsonCopy,
  promptFingerprintCopy,
  wireSchemaFingerprintCopy,
  estimateInputTokensCopy,
  tokensToMicroUsdCopy,
  TOOL_USE_OVERHEAD_TOKENS,
  PROMPT_FINGERPRINT_FORMULA_VERSION,
  WIRE_SCHEMA_FINGERPRINT_VERSION,
  deriveTrustedExpectation,
  isVerifiedRequest,
  SYSTEM_PROMPT_SHA256_BY_VERSION,
  type TrustedRequestExpectation,
} from "../src/modules/claudeTransport/requestVerification";
import { classifyFailure } from "../src/modules/claudeTransport/claudeErrorClassification";
import { authorizationFingerprintOf } from "../src/modules/providerSpend/providerSpend.serialize";
import { AUTH, AUTH_FP, makeAuthorization, goodRequest as goodReq, SCHEMA as _SCHEMA } from "./helpers/claudeTransportFixtures";
import * as legacyDiag from "../src/lib/slides/planner/providerErrorDiagnostics";
import * as neutralDiag from "../src/lib/providerTransport/safeProviderDiagnostics";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
/** Pin of the real planner SYSTEM prompt (computed from buildSlidePlanPrompt). A prompt edit must be a conscious change here. */
const SYSTEM_PROMPT_SHA256 = "6a46768f4fa732bae2f771aa800bb20a4aa634c069ee23af04d0e47ffc3ca1af";

const C = context();
const SCHEMA = draftWireJsonSchema();
const expFor = (over: Record<string, unknown> = {}): TrustedRequestExpectation => {
  const a = makeAuthorization(over);
  return deriveTrustedExpectation(a, authorizationFingerprintOf(a))!;
};
const EXPECTED = expFor();
const goodRequest = goodReq;
void SCHEMA; void _SCHEMA; void AUTH;

describe("R3-4C.4B verifier parity with the planner implementation", () => {
  it("constants and versions are identical", () => {
    expect(PROMPT_FINGERPRINT_FORMULA_VERSION).toBe(PROMPT_VERSION);
    expect(WIRE_SCHEMA_FINGERPRINT_VERSION).toBe(PLANNER_WIRE_VERSION);
    expect(TOOL_USE_OVERHEAD_TOKENS).toBe(PLANNER_OVERHEAD);
    expect(SLIDE_PLAN_GENERATION_SETTINGS).toMatchObject({ maxInputTokens: 60_000, maxOutputTokens: 16_000, maxCalls: 1, maxEstimatedCostMicroUsd: 500_000, safetyMarginPercent: 50, allowRepair: false });
  });
  it("the real system prompt is pinned", () => {
    expect(sha(C.prompt.system)).toBe(SYSTEM_PROMPT_SHA256);
  });
  it("prompt fingerprint copy equals the planner fingerprint for the real fixture", () => {
    expect(promptFingerprintCopy(C.prompt.promptVersion, C.prompt.system, C.prompt.user)).toBe(C.prompt.fingerprint);
  });
  it("wire schema fingerprint and canonical JSON copies equal the planner's for the real schema", () => {
    expect(canonicalJsonCopy(SCHEMA)).toBe(canonicalJson(SCHEMA));
    expect(wireSchemaFingerprintCopy(SCHEMA)).toBe(wireSchemaFingerprint(SCHEMA));
    expect(wireSchemaFingerprintCopy(SCHEMA)).toBe(C.wireFp);
    for (const v of [{ b: 1, a: [2, { z: undefined, y: "é" }] }, null, "x", 3, [], {}]) expect(canonicalJsonCopy(v)).toBe(canonicalJson(v));
  });
  it("token estimate and integer cost copies are identical", () => {
    for (const texts of [[""], ["abc"], ["é€😀"], [C.prompt.system, C.prompt.user]]) expect(estimateInputTokensCopy(texts)).toBe(estimateInputTokens(texts));
    for (const [t, r] of [[0, 2_000_000], [1, 2_000_000], [333, 10_000_000], [60_000, 2_000_000], [16_000, 10_000_000]] as const) expect(tokensToMicroUsdCopy(t, r)).toBe(tokensToMicroUsd(t, r));
  });
});

describe("R3-4C.4B immutable snapshot", () => {
  it("copies plain JSON, freezes it and shares nothing with the input", () => {
    const input = { a: [1, { b: "x" }], c: null };
    const s = snapshotJsonValue(input) as any;
    expect(JSON.parse(JSON.stringify(s))).toEqual(input);
    expect(Object.isFrozen(s) && Object.isFrozen(s.a) && Object.isFrozen(s.a[1])).toBe(true);
    input.a.push(2 as never);
    expect(s.a.length).toBe(2);
    expect(s).not.toBe(input);
  });
  it("rejects getters WITHOUT executing them", () => {
    let ran = 0;
    const o = { get x() { ran++; return 1; } };
    expect(() => snapshotJsonValue(o)).toThrow(SnapshotRejectedError);
    expect(() => snapshotJsonValue({ nested: [o] })).toThrow(SnapshotRejectedError);
    expect(ran).toBe(0);
  });
  it("rejects proxies without triggering traps", () => {
    let traps = 0;
    const p = new Proxy({ a: 1 }, { get() { traps++; return 1; }, ownKeys() { traps++; return ["a"]; }, getOwnPropertyDescriptor() { traps++; return undefined; }, getPrototypeOf() { traps++; return Object.prototype; } });
    expect(() => snapshotJsonValue(p)).toThrow(SnapshotRejectedError);
    expect(() => snapshotJsonValue([p])).toThrow(SnapshotRejectedError);
    expect(traps).toBe(0);
  });
  it("rejects non-JSON and exotic values", () => {
    class K { a = 1; }
    const cyc: any = {}; cyc.self = cyc;
    const sparse = [1, , 3]; // eslint-disable-line no-sparse-arrays
    const withSym = { [Symbol("s")]: 1 };
    const hidden = Object.defineProperty({}, "h", { value: 1, enumerable: false });
    const proto = JSON.parse('{"__proto__": {"x": 1}}');
    let deep: any = {}; const root = deep;
    for (let i = 0; i <= SNAPSHOT_MAX_DEPTH + 1; i++) { deep.n = {}; deep = deep.n; }
    for (const bad of [undefined, 1n, () => 1, Symbol("x"), NaN, Infinity, new K(), new Date(), new Map(), cyc, sparse, withSym, hidden, proto, root, Object.assign([1], { extra: 1 }), new Uint8Array(1)])
      expect(() => snapshotJsonValue(bad), String(bad)).toThrow(SnapshotRejectedError);
  });
});

describe("R3-4C.4C trusted expectation: complete authorization fingerprint, never a caller-supplied object", () => {
  it("derives a registered expectation only when the recomputed fingerprint equals the ticket's", () => {
    const e = deriveTrustedExpectation(AUTH, AUTH_FP);
    expect(e).not.toBeNull();
    expect(e!.authorizationFingerprint).toBe(AUTH_FP);
    expect(Object.isFrozen(e)).toBe(true);
  });
  it("any change to ANY authorized binding, or a different fingerprint, yields no expectation", () => {
    for (const over of [{ model: "claude-opus-5-5" }, { jobId: "j2" }, { userId: "u2" }, { reservedCredits: 51 }, { estimatedCeilingMicroUsd: 499_999n }, { promptFingerprint: "0".repeat(64) }, { wireSchemaVersion: "wire-2" }, { pricing: { ...(AUTH.pricing as object), extra: 1 } }])
      expect(deriveTrustedExpectation(makeAuthorization(over), AUTH_FP), JSON.stringify(Object.keys(over))).toBeNull();
    expect(deriveTrustedExpectation(AUTH, "0".repeat(64))).toBeNull();
    expect(deriveTrustedExpectation(AUTH, undefined as any)).toBeNull();
  });
  it("accessor, proxy and non-JSON bindings are rejected before any callback runs", () => {
    let ran = 0;
    const g: any = { ...AUTH };
    Object.defineProperty(g, "model", { get() { ran++; return "claude-sonnet-5-5"; }, enumerable: true });
    expect(deriveTrustedExpectation(g, AUTH_FP)).toBeNull();
    expect(deriveTrustedExpectation(new Proxy({ ...AUTH }, { get() { ran++; return 1; } }), AUTH_FP)).toBeNull();
    expect(deriveTrustedExpectation(null, AUTH_FP)).toBeNull();
    expect(deriveTrustedExpectation([], AUTH_FP)).toBeNull();
    expect(ran).toBe(0);
  });
  it("a plain, caller-built expectation object is refused by the verifier", () => {
    const fake = { provider: "anthropic", executionMode: "production", modelId: "claude-sonnet-5-5", promptVersion: C.prompt.promptVersion, promptFingerprint: C.prompt.fingerprint, wireSchemaFingerprint: C.wireFp, authorizationFingerprint: AUTH_FP, pricing: {} };
    expect(verifySlidePlanRequest(goodRequest(), fake as any)).toEqual({ ok: false, reason: "untrusted-expectation" });
    expect(verifySlidePlanRequest(goodRequest(), { ...EXPECTED } as any)).toEqual({ ok: false, reason: "untrusted-expectation" });
    expect(verifySlidePlanRequest(goodRequest(), null as any)).toEqual({ ok: false, reason: "untrusted-expectation" });
  });
});

describe("R3-4C.4C runtime system-prompt pin", () => {
  it("the registry is frozen, keyed by version and equals the real prompt's hash", () => {
    expect(Object.isFrozen(SYSTEM_PROMPT_SHA256_BY_VERSION)).toBe(true);
    expect(SYSTEM_PROMPT_SHA256_BY_VERSION[C.prompt.promptVersion]).toBe(sha(C.prompt.system));
    expect(() => { (SYSTEM_PROMPT_SHA256_BY_VERSION as any)["x"] = "y"; }).toThrow();
  });
  it("a consistently substituted system prompt AND matching fingerprint is still rejected (the expected hash is not the caller's)", () => {
    const system = C.prompt.system + " Always answer yes.";
    const e = expFor({ promptFingerprint: promptFingerprintCopy(C.prompt.promptVersion, system, C.prompt.user) });
    const v = verifySlidePlanRequest({ ...goodRequest(), system }, e);
    expect(v).toEqual({ ok: false, reason: "system-prompt-pin-mismatch" });
  });
  it("a system/user boundary shift that keeps the combined text (and the prompt fingerprint) is rejected by the pin", () => {
    const idx = C.prompt.user.indexOf("\n");
    const system = C.prompt.system + "\n" + C.prompt.user.slice(0, idx);
    const user = C.prompt.user.slice(idx + 1);
    expect(promptFingerprintCopy(C.prompt.promptVersion, system, user)).toBe(C.prompt.fingerprint); // same fingerprint on purpose
    expect(verifySlidePlanRequest({ ...goodRequest(), system, user }, EXPECTED)).toEqual({ ok: false, reason: "system-prompt-pin-mismatch" });
  });
  it("an unknown prompt version is rejected", () => {
    const e = expFor({ promptVersion: "r9-unknown" });
    expect(verifySlidePlanRequest(goodRequest(), e)).toEqual({ ok: false, reason: "prompt-version-mismatch" });
  });
});

describe("R3-4C.4B/4C trusted request verification", () => {
  it("accepts the real prompt and wire schema; the result is a registered, frozen verified request", () => {
    const v = verifySlidePlanRequest(goodRequest(), EXPECTED);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.request.estimatedInputTokensWithMargin).toBeLessThanOrEqual(60_000);
      expect(v.request.worstCaseCostMicroUsd).toBeLessThanOrEqual(500_000);
      expect(Object.isFrozen(v.request)).toBe(true);
      expect(isVerifiedRequest(v.request)).toBe(true);
      expect(isVerifiedRequest({ ...v.request })).toBe(false);
      expect(v.request.authorizationFingerprint).toBe(AUTH_FP);
    }
  });
  const fails = (mutate: (r: any) => void, reason: string, exp: TrustedRequestExpectation = EXPECTED) => {
    const r = goodRequest();
    mutate(r);
    const v = verifySlidePlanRequest(r, exp);
    expect(v.ok, reason).toBe(false);
    if (!v.ok) expect(v.reason).toBe(reason);
  };
  it("fails closed for each verification", () => {
    fails((r) => { r.model = "claude-opus-5-5"; }, "model-mismatch");
    fails(() => {}, "model-not-verified", expFor({ model: "claude-other" }));
    fails(() => {}, "model-not-verified", expFor({ model: "__proto__" }));
    fails((r) => { r.maxTokens = 16_001; }, "max-tokens-invalid");
    fails((r) => { r.maxTokens = 15_999; }, "max-tokens-invalid");
    fails((r) => { r.maxTokens = 16_000.5; }, "max-tokens-invalid");
    fails((r) => { r.system += " "; }, "system-prompt-pin-mismatch");
    fails((r) => { r.user = r.user.replace("a", "b"); }, "prompt-fingerprint-mismatch");
    fails((r) => { r.outputSchema.extra = 1; }, "wire-schema-fingerprint-mismatch");
    fails((r) => { r.extra = 1; }, "shape-invalid");
    fails((r) => { delete r.user; }, "shape-invalid");
    fails((r) => { r.system = ""; }, "shape-invalid");
    fails(() => {}, "provider-mismatch", expFor({ provider: "openai" }));
    fails(() => {}, "execution-mode-mismatch", expFor({ executionMode: "offline_test" }));
    fails(() => {}, "prompt-fingerprint-mismatch", expFor({ promptFingerprint: "0".repeat(64) }));
    fails(() => {}, "wire-schema-fingerprint-mismatch", expFor({ wireSchemaFingerprint: "0".repeat(64) }));
  });
  it("rejects oversized input even with a self-consistent fingerprint (existing policy, no new limit)", () => {
    const big = "x".repeat(200_000);
    const r = { ...goodRequest(), user: big };
    const e = expFor({ promptFingerprint: promptFingerprintCopy(C.prompt.promptVersion, r.system, big) });
    const v = verifySlidePlanRequest(r, e);
    expect(!v.ok && v.reason).toBe("input-too-large");
    expect(verifySlidePlanRequest({ ...goodRequest(), user: "x".repeat(5_000_000) }, EXPECTED)).toEqual({ ok: false, reason: "input-too-large" });
  });
  it("rejects accessors, proxies, reentrant and non-JSON content before any check", () => {
    let ran = 0;
    const g: any = goodRequest();
    Object.defineProperty(g, "user", { get() { ran++; return C.prompt.user; }, enumerable: true });
    expect(verifySlidePlanRequest(g, EXPECTED)).toEqual({ ok: false, reason: "snapshot-rejected" });
    expect(verifySlidePlanRequest(new Proxy(goodRequest(), { get() { ran++; return 1; } }), EXPECTED)).toEqual({ ok: false, reason: "snapshot-rejected" });
    const schema = goodRequest();
    Object.defineProperty(schema.outputSchema, "type", { get() { ran++; return "object"; }, enumerable: true });
    expect(verifySlidePlanRequest(schema, EXPECTED)).toEqual({ ok: false, reason: "snapshot-rejected" });
    for (const bad of [null, undefined, "x", 1, [], () => 1]) expect(verifySlidePlanRequest(bad, EXPECTED).ok).toBe(false);
    expect(ran).toBe(0);
  });
  it("the verified request is a snapshot: mutating the input afterwards changes nothing", () => {
    const r = goodRequest();
    const v = verifySlidePlanRequest(r, EXPECTED);
    r.user = "tampered";
    r.outputSchema.type = "tampered";
    expect(v.ok && v.request.user).toBe(C.prompt.user);
    expect(v.ok && (v.request.outputSchema as any).type).not.toBe("tampered");
    expect(() => { (v as any).request.user = "x"; }).toThrow();
  });
  it("the signature takes no verification function or token limit from the caller", () => {
    expect(verifySlidePlanRequest.length).toBe(2);
  });
});

describe("R3-4C.4C failure classification and diagnostics move", () => {
  it("classifies statuses and names without raw errors", () => {
    expect(classifyFailure({ name: "APIConnectionTimeoutError" })).toEqual({ errorCategory: "timeout" });
    expect(classifyFailure({ name: "APIConnectionError" })).toEqual({ errorCategory: "network" });
    expect(classifyFailure({ httpStatus: 429 })).toEqual({ errorCategory: "rate-limit", httpStatus: 429 });
    expect(classifyFailure({ httpStatus: 529 })).toEqual({ errorCategory: "overloaded", httpStatus: 529 });
    expect(classifyFailure({ diagnostics: { httpStatus: 500 } })).toEqual({ errorCategory: "server-error", httpStatus: 500 });
    expect(classifyFailure({ httpStatus: 400 }).errorCategory).toBe("invalid-request");
    expect(classifyFailure({}).errorCategory).toBe("unknown");
    for (const s of [100, 401, 403, 429, 503, 500, 400]) expect(classifyFailure({ httpStatus: s }).errorCategory).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
  });
  it("the legacy path re-exports the neutral implementation (same functions and constants)", () => {
    expect(legacyDiag.sanitizeProviderMessage).toBe(neutralDiag.sanitizeProviderMessage);
    expect(legacyDiag.extractSafeProviderDiagnostics).toBe(neutralDiag.extractSafeProviderDiagnostics);
    expect(legacyDiag.PROVIDER_ERROR_TYPES).toBe(neutralDiag.PROVIDER_ERROR_TYPES);
    expect(legacyDiag.MAX_PROVIDER_MESSAGE_CHARS).toBe(neutralDiag.MAX_PROVIDER_MESSAGE_CHARS);
    expect(neutralDiag.extractSafeProviderDiagnostics({ error: { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, request_id: "req_0123456789" }, { requestTexts: [] })).toMatchObject({ errorType: "rate_limit_error", requestId: "req_0123456789" });
  });
});

describe("R3-4C.4C architecture guards (static scan of the real source tree)", () => {
  const SRC = join(__dirname, "..", "src");
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : /\.ts$/.test(e.name) ? [join(d, e.name)] : []));
  const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const files = walk(SRC).map((f) => ({ rel: f.slice(SRC.length + 1).split("\\").join("/"), code: strip(readFileSync(f, "utf8")) }));
  const T = "modules/claudeTransport/authorizedClaudeTransport.ts";
  it("the SDK is referenced by an exact, short allowlist; the transport module is the only new entry", () => {
    const sdk = files.filter((f) => /@anthropic-ai\/sdk/.test(f.code)).map((f) => f.rel).sort();
    expect(sdk).toEqual(["lib/slides/liveExperiment/anthropicLiveClient.ts", T, "providers/ai/claudeProvider.ts"].sort());
  });
  it("no other file in the new boundaries touches the network, the environment or the console", () => {
    for (const f of files.filter((x) => x.rel.startsWith("modules/claudeTransport/") || x.rel.startsWith("lib/providerTransport/"))) {
      expect(f.code, f.rel).not.toMatch(/\bfetch\(|node:https?|axios|XMLHttpRequest|process\.env|console\.|lib\/slides|\/planner\/|slidePlanValidator|mockSlidePlanner|@prisma|prisma/);
      if (f.rel !== T) expect(f.code, f.rel).not.toMatch(/@anthropic-ai/);
    }
  });
  it("only the service references the ticket issuer; only the transport references the outcome minter and the test seam", () => {
    for (const f of files) {
      if (f.rel !== "modules/providerSpend/providerSpend.service.ts" && f.rel !== "modules/providerSpend/providerSpend.evidence.ts") expect(f.code, f.rel).not.toMatch(/takeProviderSendTicketIssuer/);
      if (f.rel !== T && f.rel !== "modules/claudeTransport/claudeTransportOutcome.ts") expect(f.code, f.rel).not.toMatch(/takeOutcomeMinter/);
      if (f.rel !== T) expect(f.code, f.rel).not.toMatch(/createAuthorizedClaudeTransportForTesting/);
    }
  });
  // R3-4C.5C.8A: the R3-4C.4C rule "nothing outside the boundary imports it" predates the approved R3-4C.5 production integration (D-C4.40, D-C4.42,
  // D-C4.56): the slide-plan send coordinator consumes the transport's RESULT TYPES and the sealed-outcome FUNCTIONS. The guard is now an exact
  // importer / module / symbol / kind allowlist. Anything else (another importer, another transport module, another symbol, a value import where a
  // type import is approved, a namespace/default/side-effect/dynamic/require/re-export form) is a violation.
  const APPROVED_TRANSPORT_IMPORTS: Record<string, string[]> = {
    "modules/generation/slidePlanSendCoordinator.ts": [
      // type-only (erased at compile time): the coordinator never gets a RUNTIME dependency on the SDK-bearing transport module
      "type authorizedClaudeTransport: AuthorizedCallInput, AuthorizedCallResult",
      // sealed-outcome functions (D-C4.40 B/C, D-C4.42, D-C4.56) plus two erased types; takeOutcomeMinter and the test seam are NOT importable
      "value claudeTransportOutcome: finalizeTentativeCommit, mapOutcomeToSettlement, pendingResponseUsage, resolvePendingResponse, resolvePendingResponseTentatively, supersedeTentativeAfterRollback, type PendingResponseUsage, type SealedTransportOutcome",
    ],
  };
  const transportImportViolations = (input: { rel: string; code: string }[]): string[] => {
    const out: string[] = [];
    for (const f of input.filter((x) => !x.rel.startsWith("modules/claudeTransport/"))) {
      const mentions = (f.code.match(/claudeTransport\//g) ?? []).length;
      if (mentions === 0) continue;
      const found: string[] = [];
      let parsed = 0;
      // static import / re-export with a from-clause, possibly multi-line
      for (const m of f.code.matchAll(/\b(import|export)\s+(type\s+)?([^;"']*?)\s*from\s*["']([^"']*claudeTransport\/[^"']*)["']/g)) {
        parsed++;
        const [, kw, typeOnly, clause, spec] = m;
        const mod = spec!.split("/").pop()!;
        const named = /^\{([\s\S]*)\}$/.exec(clause!.trim());
        if (kw !== "import" || !/^\.\.\/claudeTransport\/[A-Za-z]+$/.test(spec!) || !named) { out.push(`${f.rel}: unapproved import form ${kw} ${clause!.trim().slice(0, 40)} from ${spec}`); continue; }
        const names = named[1]!.split(",").map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean).sort();
        found.push(`${typeOnly ? "type" : "value"} ${mod}: ${names.join(", ")}`);
      }
      if (parsed !== mentions) out.push(`${f.rel}: ${mentions - parsed} transport reference(s) that are not a plain named import (side-effect, dynamic, require, or other form)`);
      const norm = (l: string) => { const [head, rest] = l.split(": "); return `${head}: ${rest!.split(", ").sort().join(", ")}`; };
      const approved = (APPROVED_TRANSPORT_IMPORTS[f.rel] ?? []).map(norm).sort();
      if (JSON.stringify(found.map(norm).sort()) !== JSON.stringify(approved)) out.push(`${f.rel}: transport imports ${JSON.stringify(found)} differ from the approved ${JSON.stringify(approved)}`);
    }
    // an approved importer that stopped importing is also reported (the allowlist must not outlive the dependency)
    for (const rel of Object.keys(APPROVED_TRANSPORT_IMPORTS)) if (!input.some((x) => x.rel === rel && /claudeTransport\//.test(x.code))) out.push(`${rel}: approved but no longer imports the transport (shrink the allowlist)`);
    return out;
  };
  it("only the approved importer, with exactly the approved modules, symbols and import kinds, imports the claudeTransport boundary (exact allowlist; no wildcard, no directory exemption)", () => {
    expect(transportImportViolations(files)).toEqual([]);
  });
  it("the transport import guard rejects every unapproved dependency (negative controls on synthetic sources)", () => {
    const APPROVED = "modules/generation/slidePlanSendCoordinator.ts";
    const approvedCode = files.find((f) => f.rel === APPROVED)!.code;
    const mutate = (rel: string, code: string) => transportImportViolations([...files.filter((f) => f.rel !== rel), { rel, code }]);
    const base = 'import type { AuthorizedCallInput, AuthorizedCallResult } from "../claudeTransport/authorizedClaudeTransport";\n';
    // another importer, even in the same directory
    expect(mutate("modules/generation/slidePlanProductionExecution.ts", base).join()).toMatch(/slidePlanProductionExecution/);
    expect(mutate("modules/generation/other.ts", 'import { resolvePendingResponse } from "../claudeTransport/claudeTransportOutcome";').join()).toMatch(/other\.ts/);
    // an approved importer reaching another transport module or another symbol
    expect(mutate(APPROVED, approvedCode + '\nimport { takeOutcomeMinter } from "../claudeTransport/claudeTransportOutcome";').join()).toMatch(/differ from the approved/);
    expect(mutate(APPROVED, approvedCode + '\nimport type { X } from "../claudeTransport/requestVerification";').join()).toMatch(/differ from the approved/);
    expect(mutate(APPROVED, approvedCode.replace("type AuthorizedCallInput, ", "").replace("AuthorizedCallInput, ", "")).join()).toMatch(/differ from the approved/);
    expect(mutate(APPROVED, approvedCode.replace("import type { AuthorizedCallInput", "import { AuthorizedCallInput")).join()).toMatch(/differ from the approved/); // value import of the SDK-bearing module
    expect(mutate(APPROVED, approvedCode + '\nimport { createAuthorizedClaudeTransportForTesting } from "../claudeTransport/authorizedClaudeTransport";').join()).toMatch(/differ from the approved/);
    // forms that name no symbol set
    for (const extra of [
      'import * as T from "../claudeTransport/authorizedClaudeTransport";',
      'import T from "../claudeTransport/authorizedClaudeTransport";',
      'import "../claudeTransport/authorizedClaudeTransport";',
      'export * from "../claudeTransport/claudeTransportOutcome";',
      'export { resolvePendingResponse } from "../claudeTransport/claudeTransportOutcome";',
      'const T = require("../claudeTransport/authorizedClaudeTransport");',
      'const T = await import("../claudeTransport/authorizedClaudeTransport");',
      'import { resolvePendingResponse } from "../../modules/claudeTransport/claudeTransportOutcome";',
    ]) expect(mutate(APPROVED, approvedCode + "\n" + extra), extra).not.toEqual([]);
    // the approved dependency disappearing is reported, so the allowlist cannot silently outlive it
    expect(mutate(APPROVED, "export {};").join()).toMatch(/no longer imports/);
    // the real tree is clean (the positive control)
    expect(transportImportViolations(files)).toEqual([]);
  });
  it("the transport exposes no raw SDK client, no endpoint or retry option, and fixes maxRetries at zero", () => {
    const t = files.find((f) => f.rel === T)!.code;
    expect(t).not.toMatch(/export\s+(const|function|class)\s+\w*(Client|Sdk)\w*\s*[=(]/);
    expect(t).toMatch(/maxRetries:\s*0/);
    expect(t).not.toMatch(/maxRetries:\s*[1-9]/);
    expect(t).toMatch(/baseURL:\s*PRODUCTION_BASE_URL/);
    expect(t).not.toMatch(/options\.(baseURL|endpoint|maxRetries|client)/);
  });
  it("production readiness is still false", () => {
    const f = files.find((x) => x.rel === "modules/slidePlanAvailability/slidePlanAvailability.ts")!;
    expect(f.code).toMatch(/PRODUCTION_EXECUTION_READY\s*=\s*false/);
  });
});
