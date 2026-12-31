/**
 * P3B-2B.10C-A3a. Production restriction on Slide Plan sources.
 *
 * `MOCK` plans are deterministic development/test fixtures (the offline mock planner fixtures and any future dev assembler); they carry
 * no model output and no real review value, so they must never become an APPROVED plan - and therefore never a STRICT
 * render input - in a production deployment. `AI_GENERATED` and `OFFLINE_IMPORT` are NOT restricted: the specification does not
 * forbid human-supplied or offline-planned decks, and the same evaluator, review and approval rules apply to them.
 *
 * This is a narrow, explicit rule layered on top of the data (sourceType keeps its meaning). It is a pure function of
 * the plan's source type and the environment so approval and any future render entry point share one definition.
 * "Production" is exactly NODE_ENV === "production" (the same value config/env.ts validates; unset means development).
 */
export type SlidePlanSourceType = "AI_GENERATED" | "OFFLINE_IMPORT" | "MOCK";

/** Read lazily (per call) so tests can switch environments; never cached. */
export function isProductionEnvironment(): boolean {
  return process.env.NODE_ENV === "production";
}

/** True when a plan from this source may be approved / strictly rendered in the given environment. */
export function isSourceApprovable(
  sourceType: SlidePlanSourceType | string,
  production: boolean = isProductionEnvironment(),
): boolean {
  return !(production && sourceType === "MOCK");
}

export const MOCK_PLAN_PRODUCTION_MESSAGE =
  "a MOCK slide plan is a development fixture and cannot be approved or rendered in production";

/**
 * A3c: the development-only creation route needs BOTH a non-production runtime AND the explicit opt-in flag
 * `SLIDE_PLAN_DEV_FIXTURES=true`. Production never qualifies, even with the flag set. Read per call, never cached.
 */
export function isDevFixturesEnabled(): boolean {
  return !isProductionEnvironment() && process.env.SLIDE_PLAN_DEV_FIXTURES === "true";
}
