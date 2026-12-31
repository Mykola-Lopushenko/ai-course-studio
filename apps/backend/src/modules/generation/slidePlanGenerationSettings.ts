/**
 * A4-R3-4C.3 (D-C3.2). The immutable, server-owned Slide Plan generation settings, extracted verbatim from
 * `slidePlanGeneration.ts` (which re-exports them) so the neutral snapshot parser can verify a frozen snapshot against them
 * without importing the environment, Prisma, billing or any provider code.
 *
 * Mirrors the reviewed first-run planner policy: ONE call, NO repair (D3), bounded input/output, and a hard worst-case spend
 * cap. Nothing here is reachable from a request. PURE DATA: no imports and no side effects.
 */
export const SLIDE_PLAN_GENERATION_SETTINGS = Object.freeze({
  maxInputTokens: 60_000,
  maxOutputTokens: 16_000,
  maxCalls: 1,
  maxEstimatedCostMicroUsd: 500_000,
  safetyMarginPercent: 50,
  allowRepair: false,
});
