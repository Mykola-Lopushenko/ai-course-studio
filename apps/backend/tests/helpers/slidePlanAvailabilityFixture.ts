import type { SlidePlanAvailabilityInput } from "../../src/modules/slidePlanAvailability/slidePlanAvailability.gate";

/**
 * A4-R3-4C.3. Controlled availability fixture for tests that exercise the REAL quote/job service paths of an AVAILABLE
 * production Slide Plan configuration. It supplies a trusted INPUT to the real policy through the NODE_ENV=test-only seam;
 * the policy itself (`evaluateSlidePlanAvailability`) is never replaced or mocked. Placeholder credential only.
 *
 * Installing it does not enable any execution: the worker still fails closed unless an offline runtime is also installed.
 */
export const APPROVED_SLIDE_PLAN_ENV: Readonly<Record<string, string>> = Object.freeze({
  SLIDE_PLAN_PRODUCTION_ENABLED: "true",
  SLIDE_PLAN_SPEND_PER_JOB_CEILING_MICRO_USD: "500000",
  SLIDE_PLAN_SPEND_GLOBAL_DAILY_MICRO_USD: "10000000",
  SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD: "2000000",
  SLIDE_PLAN_SPEND_USER_MONTHLY_MICRO_USD: "20000000",
  SLIDE_PLAN_SPEND_GLOBAL_DAILY_FAILED_COST_MICRO_USD: "2000000",
  SLIDE_PLAN_MAX_CONCURRENT_SENDS: "2",
  SLIDE_PLAN_WHOLE_CALL_DEADLINE_MS: "120000",
  SLIDE_PLAN_PERSISTENCE_BUDGET_MS: "10000",
  SLIDE_PLAN_SAFETY_MARGIN_MS: "30000",
  SLIDE_PLAN_PREFLIGHT_BUDGET_MS: "30000",
  SLIDE_PLAN_LOCK_TIMEOUT_MS: "1000",
});

export function availableInput(over: Partial<SlidePlanAvailabilityInput> = {}): SlidePlanAvailabilityInput {
  return {
    slidePlanEnv: { ...APPROVED_SLIDE_PLAN_ENV },
    provider: "anthropic",
    credential: "placeholder-test-credential",
    modelId: "claude-sonnet-5-5",
    staleJobTimeoutMs: 600_000,
    productionExecutionReady: true,
    ...over,
  };
}

/** Installs an AVAILABLE trusted input. Call in a beforeAll/beforeEach of tests that need real quote/job creation. */
export async function installAvailableSlidePlanForTests(over: Partial<SlidePlanAvailabilityInput> = {}): Promise<void> {
  const m = await import("../../src/modules/slidePlanAvailability/slidePlanAvailability");
  m.installSlidePlanAvailabilityInputForTests(availableInput(over));
}

export async function clearSlidePlanAvailabilityForTests(): Promise<void> {
  const m = await import("../../src/modules/slidePlanAvailability/slidePlanAvailability");
  m.clearSlidePlanAvailabilityInputForTests();
}
