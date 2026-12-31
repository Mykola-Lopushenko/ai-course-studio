import { env } from "../../config/env";
import { CodedHttpError } from "../../middleware/errorHandler";
import {
  evaluateSlidePlanAvailability,
  publicErrorForUnavailable,
  type SlidePlanAvailability,
  type SlidePlanAvailabilityInput,
  type SlidePlanUnavailableReason,
} from "./slidePlanAvailability.gate";
import { SLIDE_PLAN_PRODUCTION_ENABLED_VAR, SLIDE_PLAN_RUNTIME_ENV, SLIDE_PLAN_SPEND_ENV } from "./slidePlanProduction.config";

/**
 * A4-R3-4C.3. TRUSTED RUNTIME ASSEMBLY of the availability input, and the guard the quote and job paths call.
 *
 * This is the ONLY place that reads configuration for the availability policy. Provider, credential, model and stale
 * threshold come from the application's already-validated `env`; the Slide Plan variables are re-read from `process.env`
 * on every evaluation (so they are never validated at start-up and an invalid value cannot stop the application). Nothing
 * comes from a request, a header, a parameter or a body.
 *
 * PRODUCTION EXECUTION READINESS. R3-4C.4 (production transport) and R3-4C.5 (worker integration) do not exist yet, so
 * `productionExecutionReady` is the code-level constant `false`. There is no environment variable, request field, SDK or
 * credential check that can change it. A later milestone replaces this constant with a real trusted source once the
 * transport and worker exist. Until then, production Slide Plan quotes and jobs are refused even with the switch on.
 *
 * TEST SEAM. `installSlidePlanAvailabilityInputForTests` replaces the assembled INPUT (never the policy): the real
 * `evaluateSlidePlanAvailability` still decides. It throws unless `NODE_ENV` is exactly "test", and no production source
 * file references it (pinned by a source scan).
 */

/** The code-level readiness of the production execution path. FALSE until R3-4C.4/R3-4C.5 exist. */
export const PRODUCTION_EXECUTION_READY = false as boolean;

let testInput: SlidePlanAvailabilityInput | null = null;

export function installSlidePlanAvailabilityInputForTests(input: SlidePlanAvailabilityInput): void {
  if (env.NODE_ENV !== "test")
    throw new Error("the slide plan availability test input can only be installed when NODE_ENV is test");
  testInput = Object.freeze({ ...input, slidePlanEnv: Object.freeze({ ...input.slidePlanEnv }) });
}

export function clearSlidePlanAvailabilityInputForTests(): void {
  testInput = null;
}

const SLIDE_PLAN_VARS: readonly string[] = [
  SLIDE_PLAN_PRODUCTION_ENABLED_VAR,
  ...Object.values(SLIDE_PLAN_SPEND_ENV),
  ...Object.values(SLIDE_PLAN_RUNTIME_ENV),
];

function assembleInput(): SlidePlanAvailabilityInput {
  if (testInput) return testInput;
  const slidePlanEnv: Record<string, string | undefined> = {};
  for (const name of SLIDE_PLAN_VARS) slidePlanEnv[name] = process.env[name];
  return {
    slidePlanEnv,
    provider: env.AI_PROVIDER,
    credential: env.ANTHROPIC_API_KEY,
    modelId: env.ANTHROPIC_MODEL,
    staleJobTimeoutMs: env.GENERATION_JOB_STALE_TIMEOUT_MS,
    productionExecutionReady: PRODUCTION_EXECUTION_READY === true,
  };
}

/** Evaluates the shared policy for the current trusted configuration. No I/O, no side effects. */
export function getSlidePlanAvailability(): SlidePlanAvailability {
  return evaluateSlidePlanAvailability(assembleInput());
}

/** The sanitized public error for a denial. Uses the repository's existing coded error envelope. */
export function slidePlanUnavailableError(reason: SlidePlanUnavailableReason = "PRODUCTION_EXECUTION_UNAVAILABLE"): CodedHttpError {
  const e = publicErrorForUnavailable(reason);
  return new CodedHttpError(e.status, e.code, e.message);
}

/**
 * The guard called by quote creation and job creation BEFORE any write. Throws the sanitized 503 when production Slide Plan
 * generation is unavailable; returns the availability (with the canonical spend configuration) otherwise. Logs only the
 * internal reason code and offending field NAMES, never a configuration value, credential or fingerprint.
 */
export function assertSlidePlanProductionAvailable(): Extract<SlidePlanAvailability, { available: true }> {
  const a = getSlidePlanAvailability();
  if (!a.available) {
    console.warn("slide_plan_unavailable", { reason: a.reason, fields: a.fields });
    throw slidePlanUnavailableError(a.reason);
  }
  return a;
}
