import type { ApprovedScriptInput } from "../sourceSpanResolver";
import { estimateMaxCost } from "./budgetGuard";
import { blocking } from "./plannerDiagnostics";
import { MAX_STAGE_DIAGNOSTICS, MAX_STAGE_DIAGNOSTIC_MESSAGE, toStageDiagnostics, type StageDiagnostic } from "./slidePlanStageDiagnostics";
import type { AcceptedPlan } from "./offlinePlanningPipeline";
import { computeSlidePlanQuoteCeiling, type QuoteCeiling } from "./quoteCeiling";
import type { PlannerTransport } from "./realClaudeAdapter";
import {
  validateRealPlannerConfig,
  type ExperimentalAuthorization,
  type RealPlannerConfig,
} from "./realPlannerConfig";
import { runGatedPlanning } from "./realPlanningPipeline";
import { detectHighStakesAdvisories } from "./highStakesAdvisory";
import {
  SENTENCE_INDEX_VERSION,
  buildSentenceIndex,
  scriptFingerprint,
  verifyIndexAgainstScript,
  type SentenceIndex,
} from "./sentenceIndexer";
import { DRAFT_SCHEMA_VERSION, draftWireJsonSchema } from "./slidePlanDraftSchema";
import { PROMPT_VERSION, buildSlidePlanPrompt } from "./slidePlanPrompt";
import { wireSchemaFingerprint } from "./wireSchemaFingerprint";

/**
 * A4-R3-2. Stage adapter between the existing GATED Slide Plan v2 planner and the future `slide_plan` generation stage.
 *
 * OFFLINE FOUNDATION ONLY. Nothing imports this module: it is not connected to the generation worker, a route, billing,
 * a database or any provider. It orchestrates the EXISTING pieces (sentence index, prompt, `runGatedPlanning`, the
 * authoritative validator through the pipeline, `computeSlidePlanQuoteCeiling`) and adds NO planner, assembler or
 * validator logic of its own.
 *
 * FAIL CLOSED
 *  - `executionMode: "production"` is NOT executable here: the result is `blocked` before any other work, and the
 *    transport is never touched. Production wiring is a separately approved phase (R3-4).
 *  - `offline_test` needs an explicitly injected `PlannerTransport`. There is no default transport, no environment or
 *    credential read, no SDK import, and no fallback from one mode to another.
 *  - The existing authorization gate is passed through unchanged. Without a matching explicit authorization the
 *    pipeline makes zero requests.
 *  - Automatic repair stays disabled (decision D3): a configuration that allows repair or more than one call is refused.
 *  - No review decision is accepted or persisted here. The plan is never approved: a success always reports
 *    `humanDeckApprovalRequired: true`, `humanDeckApproved: false` and `autoApproved: false`. The evaluator's
 *    "approvable" flag is exposed ONLY as `technicalRenderEligibility` (it means "strict rendering is technically
 *    allowed", not "a human approved"); the evaluator's own "APPROVED" status is never returned.
 *  - Diagnostics are rebuilt at this boundary (see slidePlanStageDiagnostics.ts): code, severity, a sanitized path and a
 *    fixed message per code. Original message text, which can quote lesson text, is discarded.
 *
 * OFFLINE TRANSPORT LIMITATION (known, deliberately not "fixed" here). `offline_test` accepts any object with a `send`
 * method. A runtime marker or TypeScript brand would be forgeable by any caller and would give a false sense of
 * security, so none is added. What actually prevents a paid request here is: this module imports no provider and reads no
 * credentials, production mode is refused, and the explicit authorization gate still applies. R3-4 REQUIREMENT: the
 * worker composition root must construct the real transport itself from server-side configuration, derive the execution
 * mode from server configuration (never from a request), and obtain the authorization/spend approval from a trusted
 * server-side record; a request must never carry a transport.
 *
 * The script snapshot is used exactly as supplied (no re-fetch, no normalization of line endings). The request must
 * carry the expected script version id and fingerprint; any inconsistency is rejected before the transport is used.
 */
export const STAGE_ADAPTER_VERSION = "r3-2-slide-plan-stage-adapter-1";

export const STAGE_EXECUTION_MODES = ["offline_test", "production"] as const;
export type StageExecutionMode = (typeof STAGE_EXECUTION_MODES)[number];

export { MAX_STAGE_DIAGNOSTICS, MAX_STAGE_DIAGNOSTIC_MESSAGE };
export type { StageDiagnostic };
const MAX_LESSON_ID = 200;

export interface ScriptSnapshotBinding {
  scriptVersionId: string;
  /** `scriptFingerprint(script)` the caller recorded for this snapshot. */
  scriptFingerprint: string;
}

export interface QuoteConversionSettings {
  targetGrossMargin: number;
  usdPerCredit: number;
}

interface RequestBase {
  lessonId: string;
  /** The immutable approved-script snapshot to plan. Used exactly as given. */
  script: ApprovedScriptInput;
  /** The identity the caller believes this snapshot has. Must match the snapshot. */
  scriptSnapshot: ScriptSnapshotBinding;
  config: RealPlannerConfig;
}

export interface SlidePlanStageRequest extends RequestBase {
  executionMode: StageExecutionMode;
  /** offline_test only. Injected; there is no default. */
  transport?: PlannerTransport;
  /** The existing explicit authorization, passed to the gated planner unchanged. */
  authorization?: ExperimentalAuthorization | null;
  /** Optional: when given, the quote ceiling is computed and attached, and must succeed before any transport use. */
  quote?: QuoteConversionSettings;
}

export interface SlidePlanPreflightRequest extends RequestBase {
  quote: QuoteConversionSettings;
}

export interface StageVersions {
  adapterVersion: typeof STAGE_ADAPTER_VERSION;
  promptVersion: string;
  promptFingerprint: string;
  draftSchemaVersion: string;
  wireSchemaFingerprint: string;
  sentenceIndexVersion: string;
  modelId: string;
  scriptVersionId: string;
  scriptFingerprint: string;
}

export interface SlidePlanPreflight {
  versions: StageVersions;
  ceiling: QuoteCeiling;
}

export type PreflightResult =
  | { ok: true; preflight: SlidePlanPreflight }
  | { ok: false; kind: "rejected-request" | "preflight-failure"; diagnostics: StageDiagnostic[] };

export interface StageUsage {
  requestCount: number;
  /** Token usage as reported by the injected transport. Never estimated here. */
  actualUsage: { inputTokens: number; outputTokens: number }[];
  /** Integer micro-USD computed by the existing ledger from the reported usage. 0 when no request completed. */
  actualCostMicroUsd: number;
}

export type BlockedReason =
  | "production-mode-not-enabled"
  | "invalid-execution-mode"
  | "transport-missing"
  | "not-authorized"
  | "authorization-mismatch"
  | "gate-blocked";

export type SlidePlanStageResult =
  | {
      kind: "success";
      /** Validation did not block. This is NOT approval. */
      planStatus: "PLAN_READY";
      lessonId: string;
      versions: StageVersions;
      /**
       * CONTENT, NOT DIAGNOSTICS. Contains lesson content, source quotes and raw validation/review text (for example
       * `validation.reviewItems[].visibleContent` / `sourceQuotes` and validator item messages). It is the data a
       * reviewer needs, so it is NOT sanitized. Never log it, never include it in telemetry or analytics, and never
       * expose it outside authorized content-handling flows. Only `diagnostics` and `advisories` are privacy-safe.
       */
      plan: Omit<AcceptedPlan, "rawText">;
      /** 1. Validation status of the authoritative validator. */
      validationState: "PASS" | "NEEDS_HUMAN_REVIEW";
      /**
       * 2. Technical eligibility for STRICT rendering, from the existing evaluator with NO human decisions supplied. It
       * says nothing about human approval, and it is not a persisted approval. `eligible` is true only when validation
       * passed and there are no review items.
       */
      technicalRenderEligibility: {
        eligible: boolean;
        status: "ELIGIBLE_NO_OPEN_REVIEW_ITEMS" | "OPEN_REVIEW_ITEMS";
      };
      /** 3. Outstanding review items. They need explicit human decisions before approval. */
      reviewItemCount: number;
      reviewItemsRequireDecisions: boolean;
      openReviewItemIds: string[];
      /** 4. Every newly generated plan needs explicit human deck approval. Always true, whatever the validation. */
      humanDeckApprovalRequired: true;
      /** No human has approved this plan. Always false in a stage result. */
      humanDeckApproved: false;
      autoApproved: false;
      /** Non-blocking lexical hints for a reviewer. Never a validation result. */
      advisories: StageDiagnostic[];
      diagnostics: StageDiagnostic[];
      ceiling: QuoteCeiling | null;
      usage: StageUsage;
    }
  | { kind: "blocked"; reason: BlockedReason; requestCount: 0; diagnostics: StageDiagnostic[] }
  | { kind: "rejected-request"; requestCount: 0; diagnostics: StageDiagnostic[] }
  | { kind: "preflight-failure"; requestCount: 0; diagnostics: StageDiagnostic[] }
  | {
      kind: "invalid-plan";
      planStatus: string;
      versions: StageVersions;
      diagnostics: StageDiagnostic[];
      usage: StageUsage;
      autoApproved: false;
    }
  | {
      kind: "provider-failure";
      phase: "transport" | "response-rejected" | "unexpected";
      versions: StageVersions | null;
      diagnostics: StageDiagnostic[];
      usage: StageUsage;
    };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks the request is tied to the snapshot actually being planned. Pure; never touches a transport. */
function validateSnapshot(
  req: RequestBase,
): { ok: true; fp: string; index: SentenceIndex } | { ok: false; diagnostics: StageDiagnostic[] } {
  const d: StageDiagnostic[] = [];
  if (typeof req.lessonId !== "string" || req.lessonId.length === 0 || req.lessonId.length > MAX_LESSON_ID)
    d.push(blocking("stage-invalid-request", "lessonId", `must be a non-empty string of at most ${MAX_LESSON_ID} characters`));
  const s = req.script as unknown;
  if (
    !isObj(s) ||
    typeof s.scriptVersionId !== "string" ||
    s.scriptVersionId.length === 0 ||
    !Array.isArray(s.sections) ||
    s.sections.length === 0
  ) {
    d.push(blocking("stage-invalid-request", "script", "must have a non-empty scriptVersionId and at least one section"));
    return { ok: false, diagnostics: d };
  }
  const b = req.scriptSnapshot as unknown;
  if (!isObj(b) || typeof b.scriptVersionId !== "string" || typeof b.scriptFingerprint !== "string") {
    d.push(blocking("stage-invalid-request", "scriptSnapshot", "must carry scriptVersionId and scriptFingerprint"));
    return { ok: false, diagnostics: d };
  }
  if (d.length) return { ok: false, diagnostics: d };
  let index: SentenceIndex;
  let fp: string;
  try {
    index = buildSentenceIndex(req.script);
    fp = scriptFingerprint(req.script);
  } catch (e) {
    const inner = isObj(e) && Array.isArray((e as { diagnostics?: unknown }).diagnostics)
      ? ((e as { diagnostics: StageDiagnostic[] }).diagnostics)
      : [];
    return {
      ok: false,
      diagnostics: [
        blocking("stage-invalid-request", "script", "the script snapshot could not be indexed"),
        ...inner,
      ],
    };
  }
  if (b.scriptVersionId !== req.script.scriptVersionId)
    d.push(blocking("stage-snapshot-mismatch", "scriptSnapshot.scriptVersionId", "does not match the script snapshot's version id"));
  if (b.scriptFingerprint !== fp)
    d.push(blocking("stage-snapshot-mismatch", "scriptSnapshot.scriptFingerprint", "does not match the fingerprint of the supplied script snapshot"));
  if (verifyIndexAgainstScript(req.script, index).length > 0)
    d.push(blocking("stage-snapshot-mismatch", "script", "the sentence index does not match the supplied script text"));
  return d.length ? { ok: false, diagnostics: d } : { ok: true, fp, index };
}

function versionsFor(req: RequestBase, fp: string, promptFingerprint: string, wireFp: string): StageVersions {
  return {
    adapterVersion: STAGE_ADAPTER_VERSION,
    promptVersion: PROMPT_VERSION,
    promptFingerprint,
    draftSchemaVersion: DRAFT_SCHEMA_VERSION,
    wireSchemaFingerprint: wireFp,
    sentenceIndexVersion: SENTENCE_INDEX_VERSION,
    modelId: req.config.modelId,
    scriptVersionId: req.script.scriptVersionId,
    scriptFingerprint: fp,
  };
}

/**
 * Explicit, pure preflight. Validates the snapshot, the verified model and the planner configuration, builds the exact
 * prompt that would be sent, and returns the conservative quote ceiling. No transport, no credit movement.
 */
export function preflightSlidePlanStage(req: SlidePlanPreflightRequest): PreflightResult {
  const snap = validateSnapshot(req);
  if (!snap.ok) return { ok: false, kind: "rejected-request", diagnostics: toStageDiagnostics(snap.diagnostics) };
  const cfg = validateRealPlannerConfig(req.config);
  if (!cfg.ok) return { ok: false, kind: "preflight-failure", diagnostics: toStageDiagnostics(cfg.diagnostics) };
  if (req.config.allowRepair !== false || req.config.maxCalls !== 1)
    return {
      ok: false,
      kind: "preflight-failure",
      diagnostics: [blocking("stage-repair-disabled", "config", "automatic repair is disabled: allowRepair must be false and maxCalls must be 1")],
    };
  const prompt = buildSlidePlanPrompt({ index: snap.index, script: req.script });
  const budget = estimateMaxCost(req.config, [prompt.system, prompt.user]);
  if (!budget.ok) return { ok: false, kind: "preflight-failure", diagnostics: toStageDiagnostics(budget.diagnostics) };
  const q = computeSlidePlanQuoteCeiling({
    config: req.config,
    promptTexts: [prompt.system, prompt.user],
    targetGrossMargin: req.quote?.targetGrossMargin as number,
    usdPerCredit: req.quote?.usdPerCredit as number,
  });
  if (!q.ok) return { ok: false, kind: "preflight-failure", diagnostics: toStageDiagnostics(q.diagnostics) };
  return {
    ok: true,
    preflight: {
      versions: versionsFor(req, snap.fp, prompt.fingerprint, wireSchemaFingerprint(draftWireJsonSchema())),
      ceiling: q.ceiling,
    },
  };
}

const NO_USAGE: StageUsage = { requestCount: 0, actualUsage: [], actualCostMicroUsd: 0 };

/** Runs the existing gated planner through an injected transport. See the module comment for the safety contract. */
export async function runSlidePlanStage(req: SlidePlanStageRequest): Promise<SlidePlanStageResult> {
  // 1. Mode. Production is never executable here, and nothing else is read or touched before this decision.
  const mode = (req as { executionMode?: unknown }).executionMode;
  if (mode === "production")
    return {
      kind: "blocked",
      reason: "production-mode-not-enabled",
      requestCount: 0,
      diagnostics: [blocking("stage-production-blocked", "executionMode", "production execution is not enabled in this adapter (reserved for the approved worker integration)")],
    };
  if (mode !== "offline_test")
    return {
      kind: "blocked",
      reason: "invalid-execution-mode",
      requestCount: 0,
      diagnostics: [blocking("stage-invalid-mode", "executionMode", `must be one of: ${STAGE_EXECUTION_MODES.join(", ")}`)],
    };
  const transport = req.transport;
  if (!transport || typeof (transport as { send?: unknown }).send !== "function")
    return {
      kind: "blocked",
      reason: "transport-missing",
      requestCount: 0,
      diagnostics: [blocking("stage-transport-missing", "transport", "offline_test requires an explicitly injected transport; there is no default")],
    };

  // 2. Snapshot, configuration, optional quote ceiling. All before the transport is used.
  const snap = validateSnapshot(req);
  if (!snap.ok) return { kind: "rejected-request", requestCount: 0, diagnostics: toStageDiagnostics(snap.diagnostics) };
  let ceiling: QuoteCeiling | null = null;
  let versions: StageVersions;
  if (req.quote) {
    const pre = preflightSlidePlanStage({ ...req, quote: req.quote });
    if (!pre.ok) return { kind: pre.kind, requestCount: 0, diagnostics: pre.diagnostics };
    ceiling = pre.preflight.ceiling;
    versions = pre.preflight.versions;
  } else {
    const cfg = validateRealPlannerConfig(req.config);
    if (!cfg.ok) return { kind: "preflight-failure", requestCount: 0, diagnostics: toStageDiagnostics(cfg.diagnostics) };
    if (req.config.allowRepair !== false || req.config.maxCalls !== 1)
      return {
        kind: "preflight-failure",
        requestCount: 0,
        diagnostics: [blocking("stage-repair-disabled", "config", "automatic repair is disabled: allowRepair must be false and maxCalls must be 1")],
      };
    const prompt = buildSlidePlanPrompt({ index: snap.index, script: req.script });
    const budget = estimateMaxCost(req.config, [prompt.system, prompt.user]);
    if (!budget.ok) return { kind: "preflight-failure", requestCount: 0, diagnostics: toStageDiagnostics(budget.diagnostics) };
    versions = versionsFor(req, snap.fp, prompt.fingerprint, wireSchemaFingerprint(draftWireJsonSchema()));
  }

  // 3. The existing gated pipeline. Repair is never requested; no review decisions are accepted.
  let out: Awaited<ReturnType<typeof runGatedPlanning>>;
  try {
    out = await runGatedPlanning({
      script: req.script,
      config: req.config,
      transport,
      authorization: req.authorization ?? null,
      requestRepair: false,
    });
  } catch {
    return {
      kind: "provider-failure",
      phase: "unexpected",
      versions,
      diagnostics: [blocking("stage-unexpected-error", "pipeline", "the planning pipeline failed unexpectedly; no plan was produced")],
      usage: NO_USAGE,
    };
  }
  return mapPlanningOutcome({
    out,
    lessonId: req.lessonId,
    script: req.script,
    snap: { fp: snap.fp, index: snap.index },
    versions,
    ceiling,
  });
}

/**
 * R3-4C.5B: the provider-neutral mapping of a planning outcome onto a stage result (snapshot and prompt-fingerprint re-checks, outcome
 * switch, plan-ready consistency checks, advisories), extracted UNCHANGED from `runSlidePlanStage` so the offline path and the
 * production worker path share it. Pure: no transport, authorization, SDK or network.
 */
export function mapPlanningOutcome(ctx: {
  out: Awaited<ReturnType<typeof runGatedPlanning>>;
  lessonId: string;
  script: ApprovedScriptInput;
  snap: { fp: string; index: ReturnType<typeof buildSentenceIndex> };
  versions: StageVersions;
  ceiling: QuoteCeiling | null;
}): SlidePlanStageResult {
  const { out, snap, versions, ceiling } = ctx;
  const req = { lessonId: ctx.lessonId, script: ctx.script };
  const usage: StageUsage = {
    requestCount: out.requestCount,
    actualUsage: out.actualUsage,
    actualCostMicroUsd: out.actualCostMicroUsd,
  };
  const diagnostics = toStageDiagnostics(out.diagnostics);

  // The snapshot must be exactly what was planned. This is recomputed AFTER the awaited transport call: the pipeline
  // validates a copy taken at replay time, so a caller object mutated during the call would otherwise be accepted.
  // (The pipeline's own `scriptFingerprint` is computed before any await, so comparing it here would add nothing.)
  if (scriptFingerprint(req.script) !== snap.fp)
    return {
      kind: "invalid-plan",
      planStatus: "SNAPSHOT_CHANGED",
      versions,
      diagnostics: toStageDiagnostics([blocking("stage-snapshot-mismatch", "script", "changed during planning"), ...out.diagnostics]),
      usage,
      autoApproved: false,
    };
  // The prompt the planner actually used must be the prompt that was preflighted and quoted.
  if (out.promptFingerprint !== versions.promptFingerprint)
    return {
      kind: "invalid-plan",
      planStatus: "PROMPT_MISMATCH",
      versions,
      diagnostics: toStageDiagnostics([blocking("stage-prompt-mismatch", "promptFingerprint", "mismatch"), ...out.diagnostics]),
      usage,
      autoApproved: false,
    };

  switch (out.status) {
    case "BLOCKED_BEFORE_REQUEST": {
      const code = out.diagnostics.find((x) => x.code === "gate-not-authorized" || x.code === "gate-authorization-mismatch")?.code;
      const reason: BlockedReason =
        code === "gate-not-authorized" ? "not-authorized" : code === "gate-authorization-mismatch" ? "authorization-mismatch" : "gate-blocked";
      return { kind: "blocked", reason, requestCount: 0, diagnostics };
    }
    case "TRANSPORT_ERROR":
      return { kind: "provider-failure", phase: "transport", versions, diagnostics, usage };
    case "RESPONSE_REJECTED":
      return { kind: "provider-failure", phase: "response-rejected", versions, diagnostics, usage };
    case "PLAN_READY": {
      const accepted = out.planning?.accepted;
      const ev = out.approval;
      const inconsistent =
        !accepted ||
        !ev ||
        accepted.validation.state === "FAIL" ||
        accepted.validation.state === "INCONCLUSIVE" ||
        ev.status.startsWith("BLOCKED") ||
        // an evaluator "approvable" with open review items, or with none but items present, would be contradictory
        (ev.approvable && (accepted.validation.reviewItems.length > 0 || ev.openReviewItemIds.length > 0)) ||
        (!ev.approvable && accepted.validation.reviewItems.length === 0);
      const vstate = accepted?.validation.state;
      if (inconsistent || !accepted || !ev || (vstate !== "PASS" && vstate !== "NEEDS_HUMAN_REVIEW"))
        return {
          kind: "invalid-plan",
          planStatus: "INCONSISTENT_RESULT",
          versions,
          diagnostics: toStageDiagnostics([blocking("p1-inconclusive", "deck", "inconsistent"), ...out.diagnostics]),
          usage,
          autoApproved: false,
        };
      let advisories: StageDiagnostic[] = [];
      try {
        advisories = toStageDiagnostics(detectHighStakesAdvisories({ index: snap.index, draft: accepted.draft }));
      } catch {
        advisories = [];
      }
      const { rawText: _raw, ...plan } = accepted;
      void _raw;
      const itemCount = accepted.validation.reviewItems.length;
      return {
        kind: "success",
        planStatus: "PLAN_READY",
        lessonId: req.lessonId,
        versions,
        plan,
        validationState: vstate,
        technicalRenderEligibility: {
          eligible: ev.approvable,
          status: ev.approvable ? "ELIGIBLE_NO_OPEN_REVIEW_ITEMS" : "OPEN_REVIEW_ITEMS",
        },
        reviewItemCount: itemCount,
        reviewItemsRequireDecisions: itemCount > 0,
        openReviewItemIds: [...ev.openReviewItemIds],
        humanDeckApprovalRequired: true,
        humanDeckApproved: false,
        autoApproved: false,
        advisories,
        diagnostics,
        ceiling,
        usage,
      };
    }
    default:
      return { kind: "invalid-plan", planStatus: out.status, versions, diagnostics, usage, autoApproved: false };
  }
}
