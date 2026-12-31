import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { estimateMaxCost } from "../planner/budgetGuard";
import {
  createClaudeMessagesTransport,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type ClaudeMessagesClient,
} from "../planner/claudeMessagesTransport";
import {
  checkAuthorization,
  validateRealPlannerConfig,
  type GateBindings,
  type RealPlannerConfig,
} from "../planner/realPlannerConfig";
import type { SafeProviderDiagnostics } from "../planner/providerErrorDiagnostics";
import { draftWireSchemaFingerprint } from "../planner/wireSchemaFingerprint";
import { runGatedPlanning, type RealPlanningStatus } from "../planner/realPlanningPipeline";
import { buildSentenceIndex, scriptFingerprint } from "../planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../planner/slidePlanPrompt";
import { buildReviewPacket } from "../experiments/reviewPacket";
import { validateOutputDir } from "../experiments/outputPathSafety";
import { PROPOSED_FIRST_RUN_CONFIG } from "../experiments/realPlanningDryRun";
import { getFixture } from "../experiments/syntheticLesson";
import {
  expectedExperimentId,
  LIVE_HARD_CAP_MICRO_USD,
  LIVE_HARD_MAX_OUTPUT_TOKENS,
  LIVE_MAX_CALLS,
  parseExperimentPacket,
  type ExperimentPacket,
} from "./experimentPacket";
import {
  parseLiveAuthorization,
  toExperimentalAuthorization,
  type LiveAuthorizationArtifact,
} from "./liveAuthorization";
import { createOneShotLedger, OneShotAlreadyConsumedError } from "./oneShotLedger";

/**
 * Pre-15C Milestone P3B-2B.1 (READINESS ONLY; never executed in this milestone). The controlled experiment runner.
 *
 * Fixed order; every failure before step 12 means ZERO SDK requests:
 *  1 load packet  2 canonical script + prompt  3 fingerprints (+ safe paths)  4 model  5 output-token limit
 *  6 authorization  7 call allowance  8 budget  9 not consumed  10 mode is exactly "LIVE"
 *  11 construct the client (lazy)  [atomic one-shot consume, BEFORE dispatch]  12 at most ONE request
 *  13 sanitized capture  14 existing P3B-1 pipeline (P1)  15 report + review artifacts.
 *
 * There is no retry, no repair, no fallback model, no automatic reset of the one-shot record, and no live default:
 * any mode other than the exact string "LIVE" only checks readiness. The runner never reads the API key; the client
 * factory it is handed does (in the CLI that is `createLiveAnthropicClient`).
 */
export const LIVE_RUNNER_VERSION = "p3b2b1-live-runner-1";

export type LiveRunStatus =
  "REFUSED_BEFORE_DISPATCH" | "READINESS_OK_NOT_DISPATCHED" | "DISPATCHED";

export interface StepRecord {
  step: number;
  name: string;
  ok: boolean;
}

export interface LiveSummary {
  summaryVersion: string;
  experimentId: string;
  model: string;
  scriptFingerprint: string;
  promptFingerprint: string;
  wireSchemaFingerprint: string;
  promptVersion: string;
  dispatchAttemptedAt: string;
  pipelineStatus: RealPlanningStatus;
  sdkRequestCount: number;
  diagnostics: { code: string; path: string }[];
  /** Sanitized category of a transport failure (for example rate-limit, timeout); null when there was none. */
  transportErrorCategory: string | null;
  /**
   * P3B-2B.2A: allowlisted, sanitized provider error fields (HTTP status, error type, request id, a redacted and
   * capped message that is omitted when it cannot be guaranteed safe). null when there was none. Never a raw error.
   */
  providerError: SafeProviderDiagnostics | null;
  /** Estimated MAXIMUM before the request (a local guard, not an Anthropic limit). */
  estimatedMaxCostMicroUsd: number | null;
  /** Reported usage after the request; null when none was reported. */
  actualUsage: { inputTokens: number; outputTokens: number }[];
  /** Locally calculated from reported usage. NOT an invoice. */
  actualCalculatedCostMicroUsd: number;
  actualExceededEstimate: boolean;
  validationReadiness: string | null;
  p1ApprovalStatus: string | null;
  strictRenderAllowed: boolean;
  humanApprovalEstablished: false;
  billingCaveat: string;
  artifacts: string[];
}

export interface LiveRunResult {
  status: LiveRunStatus;
  runnerVersion: string;
  mode: string;
  experimentId: string | null;
  steps: StepRecord[];
  refusal: { step: number; code: string; message: string } | null;
  dispatchAttempted: boolean;
  sdkRequestCount: number;
  pipelineStatus: RealPlanningStatus | null;
  summary: LiveSummary | null;
  artifactsWritten: string[];
}

export interface LiveRunOptions {
  mode: string;
  packet: unknown;
  authorization: unknown;
  stateDir: string;
  outputDir: string;
  /** Required only to dispatch. Called after all checks, never at import. */
  clientFactory?: () => ClaudeMessagesClient;
  now?: () => string;
  timeoutMs?: number;
  extraForbiddenRoots?: string[];
}

const BILLING_CAVEAT =
  "Estimated cost is a local maximum guard, not an Anthropic-enforced limit. Actual cost is calculated locally from reported usage and is not an invoice. A timeout or network error does not prove the request was not received or billed.";

class Refusal extends Error {
  constructor(
    readonly step: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function writeNew(path: string, content: string): void {
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
}

export async function runLiveExperiment(opts: LiveRunOptions): Promise<LiveRunResult> {
  const steps: StepRecord[] = [];
  const now = opts.now ?? (() => new Date().toISOString());
  let experimentId: string | null = null;
  let sdkRequests = 0;
  let dispatchAttempted = false;
  const mark = (step: number, name: string) => steps.push({ step, name, ok: true });
  const result = (status: LiveRunStatus, extra: Partial<LiveRunResult> = {}): LiveRunResult => ({
    status,
    runnerVersion: LIVE_RUNNER_VERSION,
    mode: String(opts.mode),
    experimentId,
    steps,
    refusal: null,
    dispatchAttempted,
    sdkRequestCount: sdkRequests,
    pipelineStatus: null,
    summary: null,
    artifactsWritten: [],
    ...extra,
  });

  let packet: ExperimentPacket;
  let artifact: LiveAuthorizationArtifact;
  let config: RealPlannerConfig;
  let bindings: GateBindings;
  let fixtureStatus: string;
  let script: ReturnType<typeof getFixture>["script"];
  let index: ReturnType<typeof buildSentenceIndex>;
  let outputDir: string;
  let ledgerObj: ReturnType<typeof createOneShotLedger>;
  let authorization: ReturnType<typeof toExperimentalAuthorization>;
  let estimatedMax = 0;

  try {
    // 1. packet
    try {
      packet = parseExperimentPacket(opts.packet);
    } catch (e) {
      throw new Refusal(1, "packet-invalid", e instanceof Error ? e.message : "packet invalid");
    }
    experimentId = packet.experimentId;
    mark(1, "load packet");

    // 2. canonical script and prompt, recomputed from real source content
    let fixture;
    try {
      fixture = getFixture(packet.fixtureName);
      script = fixture.script;
      index = buildSentenceIndex(script);
    } catch {
      throw new Refusal(
        2,
        "script-unavailable",
        "the approved fixture could not be loaded or indexed",
      );
    }
    fixtureStatus = fixture.status;
    const prompt = buildSlidePlanPrompt({ index, script });
    mark(2, "canonical script and prompt");

    // 3. fingerprints and safe paths
    const fp = scriptFingerprint(script);
    if (
      fp !== packet.scriptFingerprint ||
      script.scriptVersionId !== packet.scriptVersionId ||
      prompt.fingerprint !== packet.promptFingerprint ||
      prompt.promptVersion !== packet.promptVersion
    )
      throw new Refusal(
        3,
        "fingerprint-mismatch",
        "script or prompt differs from the approved packet",
      );
    try {
      outputDir = validateOutputDir(opts.outputDir, opts.extraForbiddenRoots ?? []);
      ledgerObj = createOneShotLedger(opts.stateDir, opts.extraForbiddenRoots ?? []);
    } catch (e) {
      throw new Refusal(3, "unsafe-path", e instanceof Error ? e.message : "unsafe path");
    }
    mark(3, "fingerprints and paths");

    // 3b. the wire schema is recomputed from the real schema object; the packet's value is only compared, never trusted
    if (draftWireSchemaFingerprint() !== packet.wireSchemaFingerprint)
      throw new Refusal(
        3,
        "wire-schema-mismatch",
        "the wire schema differs from the approved packet",
      );

    // 4. model (and the derived configuration). Hard ceilings are fixed in code, not read from any file.
    config = {
      modelId: packet.modelId,
      maxInputTokens: PROPOSED_FIRST_RUN_CONFIG.maxInputTokens,
      maxOutputTokens: packet.maxOutputTokens,
      maxCalls: packet.maxCalls,
      maxEstimatedCostMicroUsd: packet.authorizedSpendCeilingMicroUsd,
      safetyMarginPercent: PROPOSED_FIRST_RUN_CONFIG.safetyMarginPercent,
      allowRepair: false,
    };
    const cfg = validateRealPlannerConfig(config);
    if (!cfg.ok)
      throw new Refusal(
        4,
        "config-invalid",
        cfg.diagnostics.map((d) => `${d.code}:${d.path}`).join(", "),
      );
    if (config.modelId !== PROPOSED_FIRST_RUN_CONFIG.modelId)
      throw new Refusal(4, "model-not-approved", "the model differs from the approved model");
    mark(4, "model");

    // 5. output-token limit and spending ceiling are within the fixed hard limits
    if (config.maxOutputTokens > LIVE_HARD_MAX_OUTPUT_TOKENS)
      throw new Refusal(
        5,
        "token-limit-above-hard-ceiling",
        "max output tokens exceed the hard ceiling",
      );
    if (config.maxEstimatedCostMicroUsd > LIVE_HARD_CAP_MICRO_USD)
      throw new Refusal(
        5,
        "cap-above-hard-ceiling",
        "the spending ceiling exceeds the hard ceiling",
      );
    bindings = {
      modelId: config.modelId,
      promptFingerprint: prompt.fingerprint,
      scriptFingerprint: fp,
      wireSchemaFingerprint: draftWireSchemaFingerprint(),
    };
    const idNow = expectedExperimentId({
      scriptFingerprint: fp,
      promptFingerprint: prompt.fingerprint,
      wireSchemaFingerprint: bindings.wireSchemaFingerprint,
      promptVersion: prompt.promptVersion,
      modelId: config.modelId,
      maxOutputTokens: config.maxOutputTokens,
      maxCalls: config.maxCalls,
      maxEstimatedCostMicroUsd: config.maxEstimatedCostMicroUsd,
    });
    if (idNow !== packet.experimentId)
      throw new Refusal(
        5,
        "experiment-id-mismatch",
        "the packet experiment id does not match its bound values",
      );
    mark(5, "output-token limit and ceiling");

    // 6. explicit authorization (the P3B-1 gate), plus the extra bindings of the live artifact
    if (opts.authorization === null || opts.authorization === undefined)
      throw new Refusal(6, "not-authorized", "API execution status: NOT AUTHORIZED");
    try {
      artifact = parseLiveAuthorization(opts.authorization);
      authorization = toExperimentalAuthorization(artifact);
    } catch (e) {
      throw new Refusal(
        6,
        "authorization-invalid",
        e instanceof Error ? e.message : "authorization invalid",
      );
    }
    if (
      artifact.experimentId !== packet.experimentId ||
      artifact.promptVersion !== prompt.promptVersion ||
      artifact.maxOutputTokens !== config.maxOutputTokens ||
      artifact.repairAuthorized
    )
      throw new Refusal(
        6,
        "authorization-mismatch",
        "the authorization does not match this experiment",
      );
    const gate = checkAuthorization(authorization, config, bindings, "plan");
    if (!gate.ok) throw new Refusal(6, gate.code, gate.message);
    if (
      authorization.scope.maxCalls !== config.maxCalls ||
      authorization.scope.maxEstimatedCostMicroUsd !== config.maxEstimatedCostMicroUsd
    )
      throw new Refusal(
        6,
        "authorization-mismatch",
        "the authorized call count or spending ceiling differs",
      );
    mark(6, "authorization");

    // 7. call allowance: exactly one request, no repair
    if (config.maxCalls !== LIVE_MAX_CALLS)
      throw new Refusal(7, "call-count", "exactly one request is permitted");
    mark(7, "call allowance");

    // 8. estimated budget
    const budget = estimateMaxCost(config, [prompt.system, prompt.user]);
    if (!budget.ok)
      throw new Refusal(
        8,
        "budget",
        budget.diagnostics.map((d) => `${d.code}:${d.path}`).join(", "),
      );
    estimatedMax = budget.estimate.estimatedMaxCostMicroUsd;
    mark(8, "budget");

    // 9. not already consumed
    if (ledgerObj.isConsumed(packet.experimentId))
      throw new Refusal(
        9,
        "already-consumed",
        "this experiment was already dispatched or attempted",
      );
    mark(9, "not consumed");

    // 10. explicit LIVE mode. Anything else stops here with zero requests and no state change.
    if (opts.mode !== "LIVE") return result("READINESS_OK_NOT_DISPATCHED");
    if (!opts.clientFactory)
      throw new Refusal(10, "no-client-factory", "no client factory was supplied");
    mark(10, "LIVE mode");
  } catch (e) {
    if (e instanceof Refusal)
      return result("REFUSED_BEFORE_DISPATCH", {
        refusal: { step: e.step, code: e.code, message: e.message },
      });
    throw e;
  }

  // 11-12. The transport re-verifies the gates, then calls this factory exactly once. Order inside: construct the
  // client, then atomically consume the one-shot record, then (back in the transport) dispatch the single request.
  let raceLost = false;
  let attemptedAt = "";
  const factory = (): ClaudeMessagesClient => {
    const inner = opts.clientFactory!();
    attemptedAt = now();
    try {
      ledgerObj.consume(
        packet.experimentId,
        {
          modelId: config.modelId,
          scriptFingerprint: bindings.scriptFingerprint,
          promptFingerprint: bindings.promptFingerprint,
          wireSchemaFingerprint: bindings.wireSchemaFingerprint,
          promptVersion: packet.promptVersion,
          maxOutputTokens: config.maxOutputTokens,
          maxEstimatedCostMicroUsd: config.maxEstimatedCostMicroUsd,
          maxCalls: config.maxCalls,
        },
        attemptedAt,
      );
    } catch (e) {
      if (e instanceof OneShotAlreadyConsumedError) raceLost = true;
      throw e;
    }
    dispatchAttempted = true;
    return {
      messages: {
        create: (params, options) => {
          sdkRequests++;
          return inner.messages.create(params, options);
        },
      },
    };
  };
  const transport = createClaudeMessagesTransport({
    config,
    authorization,
    bindings,
    clientFactory: factory,
    timeoutMs: opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  });
  const out = await runGatedPlanning({ script, config, transport, authorization });
  if (raceLost || (!dispatchAttempted && out.status === "TRANSPORT_ERROR")) {
    // Lost the atomic race, or the client could not be built (for example no key): nothing was dispatched.
    return result("REFUSED_BEFORE_DISPATCH", {
      refusal: {
        step: 11,
        code: raceLost ? "already-consumed" : "client-unavailable",
        message: raceLost
          ? "another attempt consumed this experiment first"
          : "the client could not be constructed; nothing was sent",
      },
    });
  }
  if (!dispatchAttempted)
    return result("REFUSED_BEFORE_DISPATCH", {
      refusal: { step: 12, code: out.status.toLowerCase(), message: "stopped before dispatch" },
      pipelineStatus: out.status,
    });
  mark(12, "single request dispatched");
  mark(13, "sanitized capture");
  mark(14, "P3B-1 pipeline (P1)");

  // 15. report and review artifacts. Safe diagnostics and sensitive content are kept in separate places.
  const written: string[] = [];
  const summaryPath = join(outputDir, "experiment-summary.json");
  const sensitiveDir = join(outputDir, "sensitive");
  const summary: LiveSummary = {
    summaryVersion: "p3b2b1-live-summary-1",
    experimentId: packet.experimentId,
    model: config.modelId,
    scriptFingerprint: bindings.scriptFingerprint,
    promptFingerprint: bindings.promptFingerprint,
    wireSchemaFingerprint: bindings.wireSchemaFingerprint,
    promptVersion: packet.promptVersion,
    dispatchAttemptedAt: attemptedAt,
    pipelineStatus: out.status,
    sdkRequestCount: sdkRequests,
    diagnostics: out.diagnostics.map((d) => ({ code: d.code, path: d.path })),
    transportErrorCategory:
      /ClaudeTransportError\(([\w-]+)\)/.exec(
        out.diagnostics.find((d) => d.code === "transport-error")?.message ?? "",
      )?.[1] ?? null,
    providerError: transport.providerDiagnostics(),
    estimatedMaxCostMicroUsd: estimatedMax,
    actualUsage: out.actualUsage,
    actualCalculatedCostMicroUsd: out.actualCostMicroUsd,
    actualExceededEstimate: out.actualCostMicroUsd > estimatedMax,
    validationReadiness: out.readiness,
    p1ApprovalStatus: out.approval?.status ?? null,
    strictRenderAllowed: out.strictRenderAllowed,
    humanApprovalEstablished: false,
    billingCaveat: BILLING_CAVEAT,
    artifacts: [],
  };
  try {
    mkdirSync(sensitiveDir, { recursive: true });
    writeNew(
      join(sensitiveDir, "RETENTION.txt"),
      "SENSITIVE LOCAL ARTIFACTS. Untrusted model output and lesson excerpts. Keep local, do not commit or publish, delete when the review is done.\n",
    );
    written.push("sensitive/RETENTION.txt");
    const raw = out.planning?.rawResponses[0];
    if (raw !== undefined) {
      writeNew(join(sensitiveDir, "claude-response.txt"), raw);
      written.push("sensitive/claude-response.txt");
    }
    if (out.planning?.accepted) {
      const acc = out.planning.accepted;
      const rp = buildReviewPacket({
        experimentId: packet.experimentId,
        fixtureStatus,
        index,
        draft: acc.draft,
        slides: acc.slides,
        sourceMap: acc.sourceMap,
        validation: acc.validation,
      });
      writeNew(join(sensitiveDir, "review-packet.json"), JSON.stringify(rp, null, 2));
      written.push("sensitive/review-packet.json");
    }
    summary.artifacts = [...written, "experiment-summary.json"];
    writeNew(summaryPath, JSON.stringify(summary, null, 2));
    written.push("experiment-summary.json");
    writeNew(
      join(ledgerObj.stateDir, `${packet.experimentId}.result.json`),
      JSON.stringify(
        { experimentId: packet.experimentId, pipelineStatus: out.status, attemptedAt },
        null,
        2,
      ),
    );
  } catch {
    // Artifact writing failed AFTER dispatch. The one-shot record already stands; report it, never re-dispatch.
    summary.diagnostics.push({ code: "artifact-write-failed", path: "outputDir" });
  }
  mark(15, "report and review artifacts");
  return result("DISPATCHED", { pipelineStatus: out.status, summary, artifactsWritten: written });
}
