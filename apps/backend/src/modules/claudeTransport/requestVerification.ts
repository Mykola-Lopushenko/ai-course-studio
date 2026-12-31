import { createHash } from "node:crypto";
import { VERIFIED_MODELS, isVerifiedModelId } from "../../lib/providerModels/verifiedModels";
import { SLIDE_PLAN_GENERATION_SETTINGS } from "../generation/slidePlanGenerationSettings";
import { snapshotJsonValue } from "./immutableSnapshot";
import { authorizationFingerprintOf } from "../providerSpend/providerSpend.serialize";

/**
 * A4-R3-4C.4B. SDK-FREE trusted request verification for the Slide Plan provider call. PURE.
 *
 * TECH DEBT (documented, deliberate): the formulas and constants below are EXACT COPIES of the experimental planner's pure code
 * (`slidePlanPrompt` fingerprint, `wireSchemaFingerprint` + `canonicalJson`, `budgetGuard.estimateInputTokens` / `tokensToMicroUsd`,
 * `realPlannerConfig.TOOL_USE_OVERHEAD_TOKENS`, `realClaudeAdapter` input policy), because production code under `modules/` may not
 * import slide or planner code (isolation guards). `tests/claudeTransport.unit.test.ts` pins the copies against the planner
 * implementation with real prompt/schema fixtures. No tokenizer is invented; no verification function or token limit is caller-supplied.
 *
 * The EXPECTED values are NOT caller-supplied objects (R3-4C.4C): `deriveTrustedExpectation` recomputes the canonical authorization
 * fingerprint from the COMPLETE authorized bindings and compares it with the fingerprint of the genuine ticket the service issued for the
 * committed attempt; only then does it produce a privately REGISTERED expectation. The expected system-prompt hash comes from the frozen,
 * version-keyed registry below, never from the caller or the request.
 */
export const PROMPT_FINGERPRINT_FORMULA_VERSION = "r3-1-slide-plan-prompt-1"; // == PROMPT_VERSION of the planner (parity-pinned)
export const WIRE_SCHEMA_FINGERPRINT_VERSION = "p3b2b2-wire-schema-fingerprint-1";
export const TOOL_USE_OVERHEAD_TOKENS = 406;
const PROVIDER = "anthropic";
const EXECUTION_MODE = "production";

const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
export function canonicalJsonCopy(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJsonCopy).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJsonCopy(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
export const promptFingerprintCopy = (promptVersion: string, system: string, user: string): string => sha256Hex(`${promptVersion}\n${system}\n${user}`);
export const wireSchemaFingerprintCopy = (schema: unknown): string => sha256Hex(`${WIRE_SCHEMA_FINGERPRINT_VERSION}\n${canonicalJsonCopy(schema)}`);
export function estimateInputTokensCopy(texts: readonly string[]): number {
  let bytes = 0;
  for (const t of texts) bytes += Buffer.byteLength(t, "utf8");
  return Math.ceil((bytes * 2) / 5);
}
export const tokensToMicroUsdCopy = (tokens: number, microUsdPerMTok: number): number => Math.floor((tokens * microUsdPerMTok + 999_999) / 1_000_000);

/**
 * Frozen, version-keyed SHA-256 of the exact system prompt text of each approved prompt version. A change to the system prompt is a new
 * PROMPT_VERSION and a conscious new entry here; an unknown version, or a modified system prompt, fails verification at runtime.
 */
export const SYSTEM_PROMPT_SHA256_BY_VERSION: Readonly<Record<string, string>> = Object.freeze({
  "r3-1-slide-plan-prompt-1": "6a46768f4fa732bae2f771aa800bb20a4aa634c069ee23af04d0e47ffc3ca1af",
});

export interface TrustedRequestExpectation {
  readonly provider: string;
  readonly executionMode: string;
  readonly modelId: string;
  readonly promptVersion: string;
  readonly promptFingerprint: string;
  readonly wireSchemaFingerprint: string;
  /** The complete authorization fingerprint this expectation was recomputed from (equals the genuine ticket's). */
  readonly authorizationFingerprint: string;
  /** The frozen pricing facts of the authorized bindings (plain data; priced only by the spend service's existing utility). */
  readonly pricing: Readonly<Record<string, unknown>>;
}
const expectations = new WeakSet<object>();
export const isTrustedExpectation = (x: unknown): x is TrustedRequestExpectation => typeof x === "object" && x !== null && expectations.has(x);

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/**
 * Recomputes sha256(canonicalStringify(<complete authorized bindings>)) (the SAME format the spend service stores) and requires it to equal
 * `authorizationFingerprint` (taken by the caller from a GENUINE ticket). The bindings are snapshotted first (accessors/proxies rejected
 * before any callback runs; each field read once), and every expected value is taken from that one immutable snapshot.
 */
export function deriveTrustedExpectation(authorization: unknown, authorizationFingerprint: string): TrustedRequestExpectation | null {
  let snap: unknown;
  try {
    snap = snapshotJsonValue(authorization, { allowBigInt: true });
  } catch {
    return null;
  }
  if (!snap || typeof snap !== "object" || Array.isArray(snap) || typeof authorizationFingerprint !== "string") return null;
  if (authorizationFingerprintOf(snap) !== authorizationFingerprint) return null;
  const b = snap as Record<string, unknown>;
  const provider = str(b.provider), executionMode = str(b.executionMode), modelId = str(b.model), promptVersion = str(b.promptVersion);
  const promptFingerprint = str(b.promptFingerprint), wireSchemaFingerprint = str(b.wireSchemaFingerprint);
  if (!provider || !executionMode || !modelId || !promptVersion || !promptFingerprint || !wireSchemaFingerprint) return null;
  if (!b.pricing || typeof b.pricing !== "object" || Array.isArray(b.pricing)) return null;
  const e: TrustedRequestExpectation = Object.freeze({
    provider, executionMode, modelId, promptVersion, promptFingerprint, wireSchemaFingerprint,
    authorizationFingerprint,
    pricing: b.pricing as Readonly<Record<string, unknown>>,
  });
  expectations.add(e);
  return e;
}

export type RequestVerificationFailure =
  | "untrusted-expectation"
  | "snapshot-rejected"
  | "shape-invalid"
  | "provider-mismatch"
  | "execution-mode-mismatch"
  | "model-not-verified"
  | "model-mismatch"
  | "max-tokens-invalid"
  | "prompt-version-mismatch"
  | "system-prompt-pin-mismatch"
  | "prompt-fingerprint-mismatch"
  | "wire-schema-fingerprint-mismatch"
  | "input-too-large"
  | "cost-ceiling-exceeded";

export interface VerifiedRequest {
  readonly model: string;
  readonly maxTokens: number;
  readonly system: string;
  readonly user: string;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly estimatedInputTokensWithMargin: number;
  readonly worstCaseCostMicroUsd: number;
  /** The authorization fingerprint of the trusted expectation this request was verified against. */
  readonly authorizationFingerprint: string;
}
const verifiedRequests = new WeakSet<object>();
/** True only for an object produced by `verifySlidePlanRequest` (private registry). */
export const isVerifiedRequest = (x: unknown): x is VerifiedRequest => typeof x === "object" && x !== null && verifiedRequests.has(x);
export type RequestVerification = { ok: true; request: VerifiedRequest } | { ok: false; reason: RequestVerificationFailure };

const REQUEST_KEYS = ["model", "maxTokens", "system", "user", "outputSchema"] as const;
const bad = (reason: RequestVerificationFailure): RequestVerification => ({ ok: false, reason });

/**
 * Verifies UNTRUSTED request content against a REGISTERED trusted expectation. The content is first snapshotted (fail closed), then all
 * checks run on the immutable snapshot, so a mutable or reentrant input cannot change between check and use.
 */
export function verifySlidePlanRequest(untrusted: unknown, expected: TrustedRequestExpectation): RequestVerification {
  if (!isTrustedExpectation(expected)) return bad("untrusted-expectation");
  let snap: unknown;
  try {
    snap = snapshotJsonValue(untrusted);
  } catch {
    return bad("snapshot-rejected");
  }
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return bad("shape-invalid");
  const r = snap as Record<string, unknown>;
  const keys = Object.keys(r).sort();
  if (keys.length !== REQUEST_KEYS.length || [...REQUEST_KEYS].sort().some((k, i) => k !== keys[i])) return bad("shape-invalid");
  const { model, maxTokens, system, user, outputSchema } = r;
  if (typeof model !== "string" || typeof system !== "string" || typeof user !== "string" || system.length === 0 || user.length === 0) return bad("shape-invalid");
  if (!outputSchema || typeof outputSchema !== "object" || Array.isArray(outputSchema)) return bad("shape-invalid");
  if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens)) return bad("max-tokens-invalid");

  if (expected.provider !== PROVIDER) return bad("provider-mismatch");
  if (expected.executionMode !== EXECUTION_MODE) return bad("execution-mode-mismatch");
  if (!isVerifiedModelId(expected.modelId)) return bad("model-not-verified");
  if (model !== expected.modelId) return bad("model-mismatch");
  const vm = VERIFIED_MODELS[model]!;
  const S = SLIDE_PLAN_GENERATION_SETTINGS;
  if (maxTokens !== S.maxOutputTokens || maxTokens > vm.maxOutputTokensCeiling) return bad("max-tokens-invalid");

  // Resource bound BEFORE any hashing or byte scan: the policy estimate is ceil(bytes*2/5) and UTF-8 bytes >= UTF-16 length, so a lower
  // bound from the length alone can already prove the EXISTING policy is exceeded (no new limit is introduced).
  const lowerRaw = Math.ceil(((system.length + user.length) * 2) / 5);
  if (Math.ceil((lowerRaw * (100 + S.safetyMarginPercent)) / 100) + TOOL_USE_OVERHEAD_TOKENS > S.maxInputTokens) return bad("input-too-large");

  if (expected.promptVersion !== PROMPT_FINGERPRINT_FORMULA_VERSION) return bad("prompt-version-mismatch");
  const pin = Object.prototype.hasOwnProperty.call(SYSTEM_PROMPT_SHA256_BY_VERSION, expected.promptVersion) ? SYSTEM_PROMPT_SHA256_BY_VERSION[expected.promptVersion] : undefined;
  if (pin === undefined || sha256Hex(system) !== pin) return bad("system-prompt-pin-mismatch");
  if (promptFingerprintCopy(expected.promptVersion, system, user) !== expected.promptFingerprint) return bad("prompt-fingerprint-mismatch");
  if (wireSchemaFingerprintCopy(outputSchema) !== expected.wireSchemaFingerprint) return bad("wire-schema-fingerprint-mismatch");

  const raw = estimateInputTokensCopy([system, user]);
  const withMargin = Math.ceil((raw * (100 + S.safetyMarginPercent)) / 100) + TOOL_USE_OVERHEAD_TOKENS;
  if (withMargin > S.maxInputTokens) return bad("input-too-large");
  const worst = tokensToMicroUsdCopy(withMargin, vm.inputMicroUsdPerMTok) + tokensToMicroUsdCopy(maxTokens, vm.outputMicroUsdPerMTok);
  if (worst > S.maxEstimatedCostMicroUsd) return bad("cost-ceiling-exceeded");
  const request: VerifiedRequest = Object.freeze({
    model,
    maxTokens,
    system,
    user,
    outputSchema: outputSchema as Readonly<Record<string, unknown>>,
    estimatedInputTokensWithMargin: withMargin,
    worstCaseCostMicroUsd: worst,
    authorizationFingerprint: expected.authorizationFingerprint,
  });
  verifiedRequests.add(request);
  return { ok: true, request };
}
