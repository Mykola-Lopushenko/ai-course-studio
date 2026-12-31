import { isVerifiedModelId } from "../../lib/providerModels/verifiedModels";
import type { ProviderSpendConfig } from "../providerSpend/providerSpend.config";
import {
  SLIDE_PLAN_PRODUCTION_ENABLED_VAR,
  parseActivationSwitch,
  parseSlidePlanProductionConfig,
  type SlidePlanEnvRecord,
} from "./slidePlanProduction.config";

/**
 * A4-R3-4C.3 (D-C3.5). The ONE shared, server-side Slide Plan PRODUCTION AVAILABILITY policy.
 *
 * It answers a single question: "is production Slide Plan generation available in principle?" It is deliberately NOT
 * financial admission control: it neither reserves credits nor authorizes provider spend, and a positive answer does not
 * promise that a later send will pass the spend limits (that remains the R3-4C.2 service, invoked by the future worker).
 *
 * PURE and DETERMINISTIC for the supplied trusted input: no process.env access, no database, no network, no provider, no
 * clock, no logging, no side effects. The input is assembled ONLY by the trusted runtime module; nothing in a request can
 * reach it (the activation switch, provider, model and execution readiness are never read from a client).
 *
 * DENIAL ORDER (first failing condition wins, so the internal reason is deterministic):
 *   1 activation switch  2 supported provider  3 credentials  4 verified model  5 financial configuration
 *   6 runtime configuration  7 trusted production-execution readiness.
 * Enabling the switch, naming the provider, a present credential or a verified model never proves readiness (condition 7).
 */

export type SlidePlanUnavailableReason =
  | "ACTIVATION_DISABLED"
  | "ACTIVATION_MALFORMED"
  | "PROVIDER_UNSUPPORTED"
  | "CREDENTIALS_MISSING"
  | "MODEL_UNSUPPORTED"
  | "FINANCIAL_CONFIG_INVALID"
  | "RUNTIME_CONFIG_INVALID"
  | "PRODUCTION_EXECUTION_UNAVAILABLE";

export type SlidePlanAvailability =
  | {
      available: true;
      /** The single canonical validated spend/runtime configuration. Internal only: never serialized to a client or log. */
      config: ProviderSpendConfig;
      modelId: string;
    }
  | {
      available: false;
      reason: SlidePlanUnavailableReason;
      /** Names of offending configuration fields (never values), for safe structured diagnostics. */
      fields: readonly string[];
    };

/** Trusted input. Every field is server-side; strings are raw so malformed values are detected, never coerced. */
export interface SlidePlanAvailabilityInput {
  /** Slide Plan variables (activation switch and spend/runtime values), as raw strings. */
  slidePlanEnv: SlidePlanEnvRecord;
  /** The application's validated AI provider selection ("mock" | "anthropic"). */
  provider: string | undefined;
  /** The application's validated provider credential. Only "non-blank" is examined; it is never stored or returned. */
  credential: string | undefined;
  /** The application's validated model id. */
  modelId: string | undefined;
  /** The application's validated stale-worker threshold (ms). */
  staleJobTimeoutMs: number | undefined;
  /**
   * Trusted production-execution readiness. Supplied only by the trusted runtime module (a code-level constant that is
   * FALSE in this milestone); it is not an environment variable and not a request field.
   */
  productionExecutionReady: boolean;
}

/** The one provider that can ever be a production Slide Plan provider (matches `SLIDE_PLAN_SPEND_PROVIDER`). */
export const SLIDE_PLAN_PRODUCTION_PROVIDER = "anthropic" as const;

const deny = (reason: SlidePlanUnavailableReason, fields: readonly string[] = []): SlidePlanAvailability => ({
  available: false,
  reason,
  fields,
});

export function evaluateSlidePlanAvailability(input: SlidePlanAvailabilityInput): SlidePlanAvailability {
  // 1. Explicit activation switch. Missing/"false" => disabled; anything but exact "true"/"false" => malformed (never on).
  const sw = parseActivationSwitch(input.slidePlanEnv[SLIDE_PLAN_PRODUCTION_ENABLED_VAR]);
  if (sw === "malformed") return deny("ACTIVATION_MALFORMED", [SLIDE_PLAN_PRODUCTION_ENABLED_VAR]);
  if (sw !== "enabled") return deny("ACTIVATION_DISABLED");
  // 2. Supported production provider (never inferred from a credential or an environment name).
  if (input.provider !== SLIDE_PLAN_PRODUCTION_PROVIDER) return deny("PROVIDER_UNSUPPORTED");
  // 3. Credentials: present and not blank. The value is never retained.
  if (typeof input.credential !== "string" || input.credential.trim() === "") return deny("CREDENTIALS_MISSING");
  // 4. Verified model (neutral registry; an unlisted model fails closed).
  if (!isVerifiedModelId(input.modelId)) return deny("MODEL_UNSUPPORTED");
  // 5/6. Financial then runtime configuration, through the single R3-4C.2 validator.
  const parsed = parseSlidePlanProductionConfig(input.slidePlanEnv, input.staleJobTimeoutMs);
  if (!parsed.ok) return deny(parsed.kind === "financial" ? "FINANCIAL_CONFIG_INVALID" : "RUNTIME_CONFIG_INVALID", parsed.fields);
  // 7. Trusted production readiness. Strictly `=== true`: no truthy coercion.
  if (input.productionExecutionReady !== true) return deny("PRODUCTION_EXECUTION_UNAVAILABLE");
  return { available: true, config: parsed.config, modelId: input.modelId };
}

// ---- public error contract (D-C3.6) ---------------------------------------------------------------------------------

/** Approved public error mapping. Only SLIDE_PLAN_UNAVAILABLE is emitted in R3-4C.3; the other two are CONTRACTS ONLY. */
export const SLIDE_PLAN_PUBLIC_ERRORS = Object.freeze({
  UNAVAILABLE: Object.freeze({ status: 503, code: "SLIDE_PLAN_UNAVAILABLE" }),
  SPEND_LIMIT_REACHED: Object.freeze({ status: 429, code: "SLIDE_PLAN_SPEND_LIMIT_REACHED" }),
  CONCURRENCY_LIMIT_REACHED: Object.freeze({ status: 429, code: "SLIDE_PLAN_CONCURRENCY_LIMIT_REACHED" }),
});

export const SLIDE_PLAN_UNAVAILABLE_MESSAGE = "Slide plan generation is currently unavailable. Please try again later.";

/**
 * Every internal denial maps to the SAME sanitized public error: the reason code is never disclosed to a client, and no
 * denial is ever reported as a spend or concurrency limit (no financial admission decision has been made).
 */
export function publicErrorForUnavailable(_reason: SlidePlanUnavailableReason): { status: 503; code: string; message: string } {
  return { status: 503, code: SLIDE_PLAN_PUBLIC_ERRORS.UNAVAILABLE.code, message: SLIDE_PLAN_UNAVAILABLE_MESSAGE };
}
