import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";
import { VERIFIED_MODELS } from "../../providerModels/verifiedModels";
import type { PricingVerification, VerifiedModel } from "../../providerModels/verifiedModels";

/**
 * Pre-15C Milestone P3B-1 (PREPARATION ONLY). Experimental configuration, the verified-model table, and the explicit
 * authorization object for a FUTURE controlled Claude planning run.
 *
 * Nothing here reads an environment variable, an API key, or opens a connection. A credential being present
 * anywhere is irrelevant: the only way to allow a call is an `ExperimentalAuthorization` that is bound to the exact
 * model, prompt fingerprint, script fingerprint and spend cap. No default authorization exists.
 */
export const REAL_PLANNER_VERSION = "p3b1-real-planner-1";

/** Exact text a human must supply (in P3B-2) to create an authorization. Never defaulted, never read from a file or env. */
export const AUTHORIZATION_PHRASE =
  "I AUTHORIZE ONE PAID CLAUDE PLANNING CALL FOR THIS EXACT PACKET";

/**
 * A4-R3-4C.3 (D-C3.1). The verified-model registry now lives in the NEUTRAL module `lib/providerModels/verifiedModels.ts`
 * (one authoritative source). It is re-exported here for compatibility with existing experimental consumers only;
 * production spend code must import the neutral module directly so it never loads this file.
 */
export { VERIFIED_MODELS };
export type { PricingVerification, VerifiedModel };

/** Extra input tokens the pricing page documents for tool-use prompts (largest value, applied conservatively). */
export const TOOL_USE_OVERHEAD_TOKENS = 406;

export interface RealPlannerConfig {
  modelId: string;
  /** Upper bound on the estimated input tokens (with margin) the guard will accept for one call. */
  maxInputTokens: number;
  /** `max_tokens` for every call. */
  maxOutputTokens: number;
  /** 1 = plan only. 2 = plan + one targeted repair (repair also needs separate authorization). */
  maxCalls: number;
  /** Hard cap on the ESTIMATED MAXIMUM spend across all permitted calls, in integer micro-USD. */
  maxEstimatedCostMicroUsd: number;
  /** Conservative margin added to the input-token estimate, in whole percent (>= 10). */
  safetyMarginPercent: number;
  /** Whether the design permits a repair call at all. Does not authorize one. */
  allowRepair: boolean;
}

/** First P3B-2 default: ONE call, NO repair. */
export const FIRST_RUN_POLICY = Object.freeze({ maxCalls: 1, allowRepair: false });

export const MIN_SAFETY_MARGIN_PERCENT = 10;

const isPosInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

export type ConfigValidation =
  | { ok: true; model: VerifiedModel; diagnostics: [] }
  | { ok: false; diagnostics: PlannerDiagnostic[] };

/** Fails closed on every unknown, missing or inconsistent field. */
export function validateRealPlannerConfig(config: unknown): ConfigValidation {
  const d: PlannerDiagnostic[] = [];
  const c = (config && typeof config === "object" ? config : {}) as Partial<RealPlannerConfig>;
  const model =
    typeof c.modelId === "string" &&
    Object.prototype.hasOwnProperty.call(VERIFIED_MODELS, c.modelId)
      ? VERIFIED_MODELS[c.modelId]
      : undefined;
  if (!model)
    d.push(
      blocking(
        "config-unsupported-model",
        "modelId",
        "the model is not in the verified-model table",
      ),
    );
  if (!isPosInt(c.maxOutputTokens))
    d.push(
      blocking("config-invalid-token-limit", "maxOutputTokens", "must be a positive safe integer"),
    );
  else if (model && c.maxOutputTokens > model.maxOutputTokensCeiling)
    d.push(
      blocking(
        "config-invalid-token-limit",
        "maxOutputTokens",
        "exceeds the model's maximum output",
      ),
    );
  if (!isPosInt(c.maxInputTokens))
    d.push(
      blocking("config-invalid-token-limit", "maxInputTokens", "must be a positive safe integer"),
    );
  else if (model && c.maxInputTokens > model.contextWindowTokens)
    d.push(
      blocking(
        "config-invalid-token-limit",
        "maxInputTokens",
        "exceeds the model's context window",
      ),
    );
  if (!isPosInt(c.maxCalls) || c.maxCalls > 2)
    d.push(blocking("config-invalid-call-limit", "maxCalls", "must be 1 or 2"));
  if (typeof c.allowRepair !== "boolean")
    d.push(blocking("config-invalid-call-limit", "allowRepair", "must be an explicit boolean"));
  else if (c.allowRepair && c.maxCalls !== 2)
    d.push(blocking("config-invalid-call-limit", "allowRepair", "a repair needs maxCalls = 2"));
  else if (!c.allowRepair && c.maxCalls === 2)
    d.push(
      blocking(
        "config-invalid-call-limit",
        "maxCalls",
        "maxCalls = 2 is only valid with allowRepair",
      ),
    );
  if (!isPosInt(c.maxEstimatedCostMicroUsd))
    d.push(
      blocking(
        "config-missing-cap",
        "maxEstimatedCostMicroUsd",
        "a positive integer spend cap is required",
      ),
    );
  if (
    typeof c.safetyMarginPercent !== "number" ||
    !Number.isSafeInteger(c.safetyMarginPercent) ||
    c.safetyMarginPercent < MIN_SAFETY_MARGIN_PERCENT ||
    c.safetyMarginPercent > 500
  )
    d.push(
      blocking("config-invalid-margin", "safetyMarginPercent", "must be an integer from 10 to 500"),
    );
  if (model) {
    for (const f of [
      "inputMicroUsdPerMTok",
      "outputMicroUsdPerMTok",
      "cacheWriteMicroUsdPerMTok",
      "cacheReadMicroUsdPerMTok",
    ] as const)
      if (!isPosInt(model[f]))
        d.push(blocking("config-invalid-price", f, "a required price field is invalid"));
  }
  return d.length === 0 && model
    ? { ok: true, model, diagnostics: [] }
    : { ok: false, diagnostics: d };
}

/** What a human authorizes. Bound to exact values so it cannot be replayed for a different model, prompt or lesson. */
export interface AuthorizationScope {
  modelId: string;
  promptFingerprint: string;
  scriptFingerprint: string;
  /** SHA-256 of the exact JSON Schema sent as `output_config.format.schema` (P3B-2B.2B). */
  wireSchemaFingerprint: string;
  maxCalls: number;
  maxEstimatedCostMicroUsd: number;
}

export interface ExperimentalAuthorization {
  readonly kind: "p3b-explicit-paid-call-authorization";
  readonly confirmation: typeof AUTHORIZATION_PHRASE;
  /** Free-text attribution only; it is not an authenticated identity. */
  readonly authorizedBy: string;
  readonly scope: AuthorizationScope;
  /** Separate switch: authorizing the plan call does not authorize a repair call. */
  readonly repairAuthorized: boolean;
}

export function createExperimentalAuthorization(input: {
  confirmation: string;
  authorizedBy: string;
  scope: AuthorizationScope;
  repairAuthorized?: boolean;
}): ExperimentalAuthorization {
  if (input.confirmation !== AUTHORIZATION_PHRASE)
    throw new Error("authorization refused: the confirmation phrase does not match");
  if (typeof input.authorizedBy !== "string" || input.authorizedBy.trim() === "")
    throw new Error("authorization refused: authorizedBy is required");
  return Object.freeze({
    kind: "p3b-explicit-paid-call-authorization" as const,
    confirmation: AUTHORIZATION_PHRASE,
    authorizedBy: input.authorizedBy.trim(),
    scope: Object.freeze({ ...input.scope }),
    repairAuthorized: input.repairAuthorized === true,
  });
}

export interface GateBindings {
  modelId: string;
  promptFingerprint: string;
  scriptFingerprint: string;
  wireSchemaFingerprint: string;
}

export type AuthorizationCheck =
  | { ok: true }
  | {
      ok: false;
      code: "not-authorized" | "authorization-mismatch" | "repair-not-authorized";
      message: string;
    };

/** The ONLY function that can turn "no" into "yes" for a call. Absent or mismatched authorization is always "no". */
export function checkAuthorization(
  auth: ExperimentalAuthorization | null | undefined,
  config: RealPlannerConfig,
  bindings: GateBindings,
  kind: "plan" | "repair",
): AuthorizationCheck {
  if (
    !auth ||
    auth.kind !== "p3b-explicit-paid-call-authorization" ||
    auth.confirmation !== AUTHORIZATION_PHRASE
  )
    return { ok: false, code: "not-authorized", message: "API execution status: NOT AUTHORIZED" };
  const s = auth.scope;
  if (
    s.modelId !== bindings.modelId ||
    s.modelId !== config.modelId ||
    s.promptFingerprint !== bindings.promptFingerprint ||
    s.scriptFingerprint !== bindings.scriptFingerprint ||
    s.wireSchemaFingerprint !== bindings.wireSchemaFingerprint ||
    s.maxCalls < config.maxCalls ||
    s.maxEstimatedCostMicroUsd < config.maxEstimatedCostMicroUsd
  )
    return {
      ok: false,
      code: "authorization-mismatch",
      message:
        "the authorization does not match the exact model, prompt, wire schema, lesson, call count and spend cap",
    };
  if (kind === "repair" && (!auth.repairAuthorized || !config.allowRepair))
    return { ok: false, code: "repair-not-authorized", message: "a repair call is not authorized" };
  return { ok: true };
}
