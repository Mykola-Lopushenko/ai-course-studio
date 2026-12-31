import type { ApprovedScriptInput } from "../sourceSpanResolver";
import { evaluatePlanApproval, type PlanApprovalEvaluation } from "../reviewItems";
import { validateSlidePlans } from "../slidePlanValidator";
import { experimentReadiness, type ExperimentReadiness } from "../experiments/experimentManifest";
import { estimateMaxCost, type BudgetEstimate } from "./budgetGuard";
import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";
import { createOfflineClaudeAdapter } from "./offlineClaudeAdapter";
import { planOffline, type PlanningOutcome, type PlanningStatus } from "./offlinePlanningPipeline";
import { createRealClaudeAdapter, type PlannerTransport } from "./realClaudeAdapter";
import type { ExperimentalAuthorization, RealPlannerConfig } from "./realPlannerConfig";
import { buildSentenceIndex, scriptFingerprint } from "./sentenceIndexer";
import { buildRepairPrompt, buildSlidePlanPrompt } from "./slidePlanPrompt";
import { draftWireJsonSchema } from "./slidePlanDraftSchema";
import { wireSchemaFingerprint } from "./wireSchemaFingerprint";

/**
 * Pre-15C Milestone P3B-1 (PREPARATION ONLY). The gated planning flow:
 *   budget estimate -> gates -> ONE call (transport) -> bounded/complete response -> the EXISTING P3A pipeline
 *   (strict draft schema, forbidden-key scan, sentence-id resolution, assembly, REAL P1 validation, recomputed) ->
 *   review items -> approval readiness.
 *
 * A successful response is NEVER approval. FAIL and INCONCLUSIVE block. Review items need their own decisions, which
 * come only from the caller's trusted storage (`reviewDecisions`), default none. This module renders nothing.
 *
 * The untrusted text is replayed through `planOffline` (a pure parser/validator over a replay adapter) with repair
 * DISABLED; the `paidCalls`/`networkCalls` fields inside that nested outcome describe the replay only and are not
 * the real request count. The real count is `requestCount` below, taken from the gated adapter.
 */
export type RealPlanningStatus =
  "BLOCKED_BEFORE_REQUEST" | "TRANSPORT_ERROR" | "RESPONSE_REJECTED" | PlanningStatus;

export interface RealPlanningOutcome {
  status: RealPlanningStatus;
  requestCount: number;
  repairRequested: boolean;
  repairBlocked: boolean;
  diagnostics: PlannerDiagnostic[];
  estimate: BudgetEstimate | null;
  actualCostMicroUsd: number;
  actualUsage: { inputTokens: number; outputTokens: number }[];
  remainingActualMicroUsd: number | null;
  planning: PlanningOutcome | null;
  approval: PlanApprovalEvaluation | null;
  readiness: ExperimentReadiness | null;
  /** True only when the P1 evaluator reports approvable. Not human approval of the lesson. */
  strictRenderAllowed: boolean;
  scriptFingerprint: string;
  promptFingerprint: string;
}

export async function runGatedPlanning(input: {
  script: ApprovedScriptInput;
  config: RealPlannerConfig;
  transport: PlannerTransport;
  authorization: ExperimentalAuthorization | null;
  /** Default false. Even when true, the adapter requires `authorization.repairAuthorized` and `config.allowRepair`. */
  requestRepair?: boolean;
  /** Review decisions from TRUSTED storage. Default: none. */
  reviewDecisions?: readonly unknown[];
}): Promise<RealPlanningOutcome> {
  const index = buildSentenceIndex(input.script);
  const prompt = buildSlidePlanPrompt({ index, script: input.script });
  const fp = scriptFingerprint(input.script);
  const wireSchema = draftWireJsonSchema();
  const budget = estimateMaxCost(input.config, [prompt.system, prompt.user]);
  const adapter = createRealClaudeAdapter({
    config: input.config,
    transport: input.transport,
    authorization: input.authorization,
    bindings: {
      modelId: input.config.modelId,
      promptFingerprint: prompt.fingerprint,
      scriptFingerprint: fp,
      wireSchemaFingerprint: wireSchemaFingerprint(wireSchema),
    },
    outputSchema: wireSchema,
  });
  const out: RealPlanningOutcome = {
    status: "BLOCKED_BEFORE_REQUEST",
    requestCount: 0,
    repairRequested: input.requestRepair === true,
    repairBlocked: false,
    diagnostics: [],
    estimate: budget.ok ? budget.estimate : null,
    actualCostMicroUsd: 0,
    actualUsage: [],
    remainingActualMicroUsd: null,
    planning: null,
    approval: null,
    readiness: null,
    strictRenderAllowed: false,
    scriptFingerprint: fp,
    promptFingerprint: prompt.fingerprint,
  };
  const finish = (status: RealPlanningStatus): RealPlanningOutcome => {
    out.status = status;
    out.requestCount = adapter.requestCount();
    out.actualCostMicroUsd = adapter.ledger().actualMicroUsd();
    out.remainingActualMicroUsd = adapter.ledger().remainingActualMicroUsd();
    return out;
  };
  if (!budget.ok) {
    out.diagnostics.push(...budget.diagnostics);
    return finish("BLOCKED_BEFORE_REQUEST");
  }

  const first = await adapter.call({ kind: "plan", system: prompt.system, user: prompt.user });
  if (first.status === "blocked-before-request") {
    out.diagnostics.push(...first.diagnostics);
    return finish("BLOCKED_BEFORE_REQUEST");
  }
  if (first.status === "transport-error") {
    out.diagnostics.push(...first.diagnostics);
    return finish("TRANSPORT_ERROR");
  }
  if (first.status === "rejected-after-request") {
    out.diagnostics.push(...first.diagnostics);
    if (first.actual)
      out.actualUsage.push({
        inputTokens: first.actual.usage.inputTokens,
        outputTokens: first.actual.usage.outputTokens,
      });
    return finish("RESPONSE_REJECTED");
  }
  out.actualUsage.push({
    inputTokens: first.actual.usage.inputTokens,
    outputTokens: first.actual.usage.outputTokens,
  });

  const replay = (raw: string) =>
    planOffline({
      script: input.script,
      index,
      prompt,
      adapter: createOfflineClaudeAdapter({ plan: raw }),
      allowRepair: false,
    });
  let planning = await replay(first.rawText);
  let finalStatus: RealPlanningStatus = planning.status;

  // At most one explicitly requested AND authorized repair. Never for INCONCLUSIVE, truncation or a gate failure.
  const repairable =
    planning.status === "STOPPED_INVALID_DRAFT" || planning.status === "STOPPED_P1_FAIL";
  if (repairable && input.requestRepair === true) {
    const attempt = planning.attempts[0];
    const repairPrompt = buildRepairPrompt({
      base: prompt,
      previousDraftText: first.rawText,
      failures: (attempt?.diagnostics ?? []).map((d) => ({
        code: d.code,
        path: d.path,
        message: d.message,
      })),
    });
    const second = await adapter.call({
      kind: "repair",
      system: repairPrompt.system,
      user: repairPrompt.user,
    });
    if (second.status === "completed") {
      out.actualUsage.push({
        inputTokens: second.actual.usage.inputTokens,
        outputTokens: second.actual.usage.outputTokens,
      });
      planning = await replay(second.rawText);
      finalStatus = planning.status === "PLAN_READY" ? "PLAN_READY" : "STOPPED_AFTER_REPAIR";
    } else {
      out.repairBlocked = true;
      out.diagnostics.push(...second.diagnostics);
    }
  }
  return finish(applyPlanningOutcome(out, planning, finalStatus, input.script, input.reviewDecisions));
}

/**
 * R3-4C.5B: the provider-neutral tail of the planning flow (replayed planning outcome -> recomputed P1 -> approval readiness), extracted
 * UNCHANGED from `runGatedPlanning` so the offline/experimental path and the production worker path share one implementation. It
 * mutates only the outcome fields it always mutated and returns the final status. No transport, authorization or network is involved.
 */
export function applyPlanningOutcome(
  out: Pick<RealPlanningOutcome, "planning" | "diagnostics" | "approval" | "readiness" | "strictRenderAllowed">,
  planning: PlanningOutcome,
  statusIn: RealPlanningStatus,
  script: ApprovedScriptInput,
  reviewDecisions?: readonly unknown[],
): RealPlanningStatus {
  let finalStatus = statusIn;
  out.planning = planning;
  if (planning.status !== "PLAN_READY" || !planning.accepted || finalStatus !== "PLAN_READY") {
    if (planning.accepted === null && finalStatus === "PLAN_READY")
      finalStatus = "STOPPED_INVALID_DRAFT";
    out.diagnostics.push(...planning.attempts.flatMap((a) => a.diagnostics));
    return finalStatus;
  }
  // Recompute P1 here, then evaluate approval readiness from trusted decisions only (default: none).
  const v = validateSlidePlans(planning.accepted.slides, script);
  const ev = evaluatePlanApproval(v, reviewDecisions ?? [], {
    scriptVersionId: script.scriptVersionId,
  });
  out.approval = ev;
  out.readiness = experimentReadiness(ev, v.reviewItems.length);
  out.strictRenderAllowed = ev.approvable;
  if (v.state === "FAIL" || v.state === "INCONCLUSIVE") {
    // Defensive: the nested pipeline already validated, so a different result here means the inputs changed. Stop;
    // never report PLAN_READY for a blocked plan and never let a decision override it.
    out.strictRenderAllowed = false;
    out.diagnostics.push(
      blocking(
        v.state === "FAIL" ? "p1-fail" : "p1-inconclusive",
        "deck",
        `recomputed validation is ${v.state}; the plan is blocked`,
      ),
    );
    return v.state === "FAIL" ? "STOPPED_P1_FAIL" : "STOPPED_INCONCLUSIVE";
  }
  return "PLAN_READY";
}
