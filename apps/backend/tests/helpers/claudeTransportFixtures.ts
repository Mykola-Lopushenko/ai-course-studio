import { context } from "../slideRealPlannerHelpers";
import { draftWireJsonSchema } from "../../src/lib/slides/planner/slidePlanDraftSchema";
import { authorizationFingerprintOf } from "../../src/modules/providerSpend/providerSpend.serialize";
import { buildFrozenTokenPricing } from "../../src/modules/providerSpend/providerSpend.pricing";
import { frozenRatesFromVerifiedModel } from "../../src/modules/providerSpend/slidePlanSpendBindings";
import type { TicketBinding } from "../../src/modules/providerSpend/providerSpend.evidence";

/** Shared OFFLINE fixtures for the R3-4C.4B/4C transport tests: the real planner prompt and wire schema, and a complete authorization. */
export const C = context();
export const MODEL = "claude-sonnet-5-5";
export const FP_A = "a".repeat(64);

export const PRICING = (() => {
  const f = frozenRatesFromVerifiedModel(MODEL)!;
  return buildFrozenTokenPricing({
    provider: "anthropic",
    modelId: MODEL,
    rates: f.rates,
    quote: { maxProviderCostMicroUsd: "500000", targetGrossMarginPpm: "500000", microUsdPerCredit: "10000", reservedCredits: "50" },
    sources: f.sources,
    lastVerified: f.lastVerified,
  })!;
})();

/** The COMPLETE authorized bindings (the object the worker passes to acquireSend). */
export function makeAuthorization(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId: "j1",
    workspaceId: "w1",
    userId: "u1",
    courseId: "c1",
    lessonId: "l1",
    quoteId: "q1",
    reservedCredits: 50,
    approvedScriptVersionId: "sv1",
    scriptFingerprint: "s".repeat(64),
    provider: "anthropic",
    model: MODEL,
    executionMode: "production",
    promptVersion: C.prompt.promptVersion,
    promptFingerprint: C.prompt.fingerprint,
    wireSchemaVersion: "wire-1",
    wireSchemaFingerprint: C.wireFp,
    estimatedCeilingMicroUsd: 500_000n,
    pricing: JSON.parse(JSON.stringify(PRICING)),
    ...over,
  };
}
export const AUTH = makeAuthorization();
export const AUTH_FP = authorizationFingerprintOf(AUTH);
export const bindingFor = (id = "a1", fp = AUTH_FP): TicketBinding => ({ attemptId: id, jobId: "j1", authorizationFingerprint: fp });
export const goodRequest = () => ({ model: MODEL, maxTokens: 16_000, system: C.prompt.system, user: C.prompt.user, outputSchema: JSON.parse(JSON.stringify(draftWireJsonSchema())) });
export const SCHEMA = draftWireJsonSchema();
export const USAGE = { input_tokens: 1000, output_tokens: 500 };

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
export const utcText = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
};
