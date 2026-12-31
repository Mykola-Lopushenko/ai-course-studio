import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { VERIFIED_MODELS } from "../../lib/providerModels/verifiedModels";
import { parseSlidePlanSnapshotV2 } from "../generation/slidePlanSnapshot";
import { buildFrozenTokenPricing, type FrozenTokenRates } from "./providerSpend.pricing";
import { createProviderSpendService } from "./providerSpend.service";
import type { ProviderSendBindings, ProviderSpendAnomaly, StageBinding, StageBindingDeriver } from "./providerSpend.service";
import type { ProviderSpendConfig } from "./providerSpend.config";
import type { PrismaClient } from "@prisma/client";

/**
 * A4-R3-4C.2.2. Production-equivalent slide-plan authorization binding. NOT wired into any worker or route.
 *
 * Every execution FACT is derived on the server, never taken from a caller:
 *  - provider: the one approved provider for slide-plan execution ("anthropic", as in `resolveSlidePlanProvider`);
 *  - model: the frozen snapshot's model, which must be listed in the verified-model policy (VERIFIED_MODELS);
 *  - execution mode: "production", the existing vocabulary of `STAGE_EXECUTION_MODES` (the only mode that means a real
 *    provider execution; the offline worker path uses "offline_test" and never reaches this service). R3-4D.4 (Tier 2): this is also ENFORCED here,
 *    independently of the worker admission: only a V2 job snapshot AND a V2 quote snapshot, both frozen as "production" with the same version and
 *    mode, derive a binding; a historical V1 snapshot, an "offline_test" one, a malformed or unsupported one, a missing quote snapshot or any
 *    job/quote inconsistency derives nothing (the spend service then denies AUTHORIZATION_MISMATCH before any gate, counter or attempt write);
 *  - pricing: the frozen token-rate snapshot built from the trusted price table at derivation time, plus the quote facts.
 * `GenerationJob.provider` / `.model` remain creation-time INTENT (F5) and are not consulted.
 */
export const SLIDE_PLAN_SPEND_PROVIDER = "anthropic" as const;
export const SLIDE_PLAN_SPEND_EXECUTION_MODE = "production" as const;
/** The ONE send gate for the covered slide-plan execution scope (D-C2.4). Stable across UTC days and months. */
export const SLIDE_PLAN_SEND_GATE_KEY = "slide-plan-provider-send" as const;

/** Derives the rates from the trusted server-side table. Returns null for an unlisted model (fail closed). */
export function frozenRatesFromVerifiedModel(modelId: string): { rates: FrozenTokenRates; sources: string[]; lastVerified: string } | null {
  if (!Object.prototype.hasOwnProperty.call(VERIFIED_MODELS, modelId)) return null;
  const m = VERIFIED_MODELS[modelId]!;
  const rate = (n: number): string | null => (Number.isSafeInteger(n) && n >= 0 ? String(n) : null);
  const r = {
    inputMicroUsdPerMTok: rate(m.inputMicroUsdPerMTok),
    outputMicroUsdPerMTok: rate(m.outputMicroUsdPerMTok),
    cacheWriteMicroUsdPerMTok: rate(m.cacheWriteMicroUsdPerMTok),
    cacheReadMicroUsdPerMTok: rate(m.cacheReadMicroUsdPerMTok),
  };
  if (Object.values(r).some((v) => v === null)) return null;
  return { rates: r as FrozenTokenRates, sources: [...m.sources], lastVerified: m.lastVerified };
}

export const deriveSlidePlanSendBindings: StageBindingDeriver = ({ job, quote }) => {
  if (job.stage !== SLIDE_PLAN_GENERATION_STAGE || quote.stage !== SLIDE_PLAN_GENERATION_STAGE) return null;
  if (job.targetType !== "Lesson" || !job.targetId) return null;
  const snap = parseSlidePlanSnapshotV2(job.inputSnapshot);
  if (!snap || snap.executionMode !== SLIDE_PLAN_SPEND_EXECUTION_MODE) return null;
  // The authoritative quote snapshot must be the same V2 contract with the same frozen mode (detects an uncoordinated inconsistency of ONE record;
  // it is not a defense against a coordinated change of both persisted records).
  const quoteSnap = parseSlidePlanSnapshotV2(quote.costDriversJson);
  if (!quoteSnap || quoteSnap.snapshotVersion !== snap.snapshotVersion || quoteSnap.executionMode !== snap.executionMode) return null;
  if (snap.lessonId !== job.targetId) return null;
  if (quote.courseId !== job.courseId) return null;
  if (snap.reservedCredits !== quote.estimatedCredits) return null;
  const modelId = snap.generationConfig.modelId;
  if (!Object.prototype.hasOwnProperty.call(VERIFIED_MODELS, modelId)) return null; // unverified model: fail closed
  const frozen = frozenRatesFromVerifiedModel(modelId);
  if (!frozen) return null;
  const pricing = buildFrozenTokenPricing({
    provider: SLIDE_PLAN_SPEND_PROVIDER,
    modelId,
    rates: frozen.rates,
    quote: {
      maxProviderCostMicroUsd: String(snap.ceiling.maxProviderCostMicroUsd),
      targetGrossMarginPpm: String(snap.ceiling.targetGrossMarginPpm),
      microUsdPerCredit: String(snap.ceiling.microUsdPerCredit),
      reservedCredits: String(snap.ceiling.reservedCredits),
    },
    sources: frozen.sources,
    lastVerified: frozen.lastVerified,
  });
  if (!pricing) return null;
  const b: ProviderSendBindings = {
    jobId: job.id,
    workspaceId: quote.workspaceId,
    userId: job.userId,
    courseId: job.courseId,
    lessonId: job.targetId,
    quoteId: quote.id,
    reservedCredits: snap.reservedCredits,
    approvedScriptVersionId: snap.stageInput.scriptVersionId,
    scriptFingerprint: snap.stageInput.scriptFingerprint,
    provider: SLIDE_PLAN_SPEND_PROVIDER,
    model: modelId,
    executionMode: SLIDE_PLAN_SPEND_EXECUTION_MODE,
    promptVersion: snap.versions.promptVersion,
    promptFingerprint: snap.versions.promptFingerprint,
    wireSchemaVersion: snap.versions.draftSchemaVersion,
    wireSchemaFingerprint: snap.versions.wireSchemaFingerprint,
    estimatedCeilingMicroUsd: BigInt(snap.ceiling.maxProviderCostMicroUsd),
    pricing: pricing as unknown as Record<string, unknown>,
  };
  return b;
};

export const SLIDE_PLAN_STAGE_BINDING: StageBinding = Object.freeze({
  gateKey: SLIDE_PLAN_SEND_GATE_KEY,
  derive: deriveSlidePlanSendBindings,
});

export const SLIDE_PLAN_SPEND_BINDINGS: Readonly<Record<string, StageBinding>> = Object.freeze({
  [SLIDE_PLAN_GENERATION_STAGE]: SLIDE_PLAN_STAGE_BINDING,
});

/**
 * The production-equivalent composition: the fixed slide-plan binding, the database clock and nothing a caller can swap
 * (no bindings, no gate key, no clock). Process-wide configuration consistency across workers is an R3-4C.3 / R3-4C.5 concern.
 */
export function createSlidePlanProviderSpendService(deps: {
  db: PrismaClient;
  config: ProviderSpendConfig;
  onAnomaly?: (event: ProviderSpendAnomaly) => void | Promise<void>;
}) {
  return createProviderSpendService({ db: deps.db, config: deps.config, bindings: SLIDE_PLAN_SPEND_BINDINGS, onAnomaly: deps.onAnomaly });
}
