import { formatUsd } from "../planner/budgetGuard";
import {
  PROPOSED_FIRST_RUN_CONFIG,
  renderApprovalPacketMarkdown,
  runRealPlanningDryRun,
} from "../experiments/realPlanningDryRun";
import type { RealPlannerConfig } from "../planner/realPlannerConfig";
import {
  EXPERIMENT_PACKET_VERSION,
  expectedExperimentId,
  type IdParts,
} from "../planner/experimentIdentity";
import { draftWireSchemaFingerprint } from "../planner/wireSchemaFingerprint";

/**
 * Pre-15C Milestone P3B-2B.1 (READINESS ONLY). The experiment packet is the human-readable AND machine-checkable
 * description of ONE proposed experiment. It is NOT an authorization and carries no consent. Every bound value is
 * recomputed by the runner from the real fixture; the packet only states what the user is asked to approve.
 */
export { EXPERIMENT_PACKET_VERSION, expectedExperimentId, type IdParts };

/**
 * Experiments that were already dispatched and consumed. Their ids can never be reused: the packet version and the
 * wire schema fingerprint are part of the id, so a current packet cannot collide with these (a test asserts it).
 * exp-944d6ddfd42df18e: P3B-2B.2, packet v1 (no wire schema binding), failed with HTTP 400 `invalid-request`.
 */
export const CONSUMED_EXPERIMENT_IDS: readonly string[] = ["exp-944d6ddfd42df18e"];

/** Hard ceilings the live runner enforces regardless of any file: these must never be raised by a packet. */
export const LIVE_HARD_CAP_MICRO_USD = 500_000;
export const LIVE_HARD_MAX_OUTPUT_TOKENS = 16_000;
export const LIVE_MAX_CALLS = 1;

export interface ExperimentPacket {
  packetVersion: typeof EXPERIMENT_PACKET_VERSION;
  experimentId: string;
  fixtureName: string;
  lessonTitle: string;
  dataClassification: string;
  scriptVersionId: string;
  scriptFingerprint: string;
  promptVersion: string;
  promptFingerprint: string;
  /** SHA-256 of the exact schema sent as output_config.format.schema (recomputed and verified by the runner). */
  wireSchemaFingerprint: string;
  modelId: string;
  maxOutputTokens: number;
  maxCalls: number;
  repairAllowed: false;
  estimatedInputTokens: { raw: number; withMargin: number };
  estimatedMaxOutputTokens: number;
  estimatedMaxCostMicroUsd: number;
  authorizedSpendCeilingMicroUsd: number;
  spendCeilingNote: string;
  compatibility: Record<string, string>;
  expectedArtifacts: string[];
  manualReviewRequirements: string[];
  executionStatus: "NOT_EXECUTED";
}

export const COMPATIBILITY_STATUS: Record<string, string> = {
  liveModelStructuredOutputs:
    "UNVERIFIED: official docs do not name claude-sonnet-5-5 for output_config; only a live request can show it.",
  sdkRequestFormat:
    "UNVERIFIED live: SDK 0.40.1 does not type output_config; it is sent as raw body data, the same shape the production provider uses. Offline fake-client tests prove the shape sent, not acceptance.",
  modelIdentifier:
    "VERIFIED by official docs (model overview page): claude-sonnet-5-5. Availability to this account is unverified.",
  adaptiveThinking:
    "UNRESOLVED: thinking is on by default for this model and its tokens may count against max_tokens, which could truncate the answer. Truncation stops the experiment (no retry).",
  previousAttempt:
    "exp-944d6ddfd42df18e (packet v1) failed with HTTP 400 invalid-request and is consumed. Its root cause is UNCONFIRMED: path-based $ref in the wire schema is only a suspect. This packet sends a fully inlined schema and is bound to its fingerprint; acceptance by the API is still unverified.",
  liveBillingBehaviour: "UNVERIFIED: the local estimate and cap are not provider-enforced limits.",
};

export async function buildExperimentPacket(
  opts: { fixture?: string; config?: RealPlannerConfig } = {},
): Promise<{ packet: ExperimentPacket; markdown: string }> {
  const config = opts.config ?? PROPOSED_FIRST_RUN_CONFIG;
  const dry = await runRealPlanningDryRun({ fixture: opts.fixture, config });
  const r = dry.report;
  const wireFp = draftWireSchemaFingerprint();
  const experimentId = expectedExperimentId({
    scriptFingerprint: r.scriptFingerprint,
    promptFingerprint: r.promptFingerprint,
    wireSchemaFingerprint: wireFp,
    promptVersion: r.promptVersion,
    modelId: config.modelId,
    maxOutputTokens: config.maxOutputTokens,
    maxCalls: config.maxCalls,
    maxEstimatedCostMicroUsd: config.maxEstimatedCostMicroUsd,
  });
  const packet: ExperimentPacket = {
    packetVersion: EXPERIMENT_PACKET_VERSION,
    experimentId,
    fixtureName: r.fixture.name,
    lessonTitle: dry.packet.lessonSections[0]?.heading ?? "",
    dataClassification:
      "SYNTHETIC, written for this experiment; contains no personal, customer or confidential data (the fixture status says it is not approved for external use until you approve it).",
    scriptVersionId: r.scriptVersionId,
    scriptFingerprint: r.scriptFingerprint,
    promptVersion: r.promptVersion,
    promptFingerprint: r.promptFingerprint,
    wireSchemaFingerprint: wireFp,
    modelId: config.modelId,
    maxOutputTokens: config.maxOutputTokens,
    maxCalls: config.maxCalls,
    repairAllowed: false,
    estimatedInputTokens: r.inputTokenEstimate,
    estimatedMaxOutputTokens: config.maxOutputTokens,
    estimatedMaxCostMicroUsd: r.estimatedMaxSpendMicroUsd,
    authorizedSpendCeilingMicroUsd: config.maxEstimatedCostMicroUsd,
    spendCeilingNote:
      "A LOCAL guard on the estimated maximum. Anthropic does not enforce it. Actual billing can differ (heuristic token count, thinking tokens, cache, residency multiplier, price changes).",
    compatibility: { ...COMPATIBILITY_STATUS },
    expectedArtifacts: [
      "experiment-summary.json (safe diagnostics only)",
      "sensitive/claude-response.txt (untrusted model output; restricted handling)",
      "sensitive/review-packet.json (lesson excerpts; only when a plan is accepted)",
      "<state-dir>/<experiment-id>.consumed.json (one-shot record, written BEFORE dispatch, never reset)",
    ],
    manualReviewRequirements: [
      "Read the full lesson and the final prompt in the packet before approving.",
      "Any faithful summary or relation in the plan needs its own review decision.",
      "A successful response is not approval; P1 FAIL and INCONCLUSIVE stay blocking.",
      "Review artifacts are local and sensitive; they are never published to GitHub.",
    ],
    executionStatus: "NOT_EXECUTED",
  };
  const md = [
    renderApprovalPacketMarkdown(dry),
    "## Experiment packet (this experiment has NOT been executed)",
    "",
    `- Experiment id: \`${packet.experimentId}\``,
    `- Estimated maximum cost: ${formatUsd(packet.estimatedMaxCostMicroUsd)}; local ceiling: ${formatUsd(packet.authorizedSpendCeilingMicroUsd)} (not provider-enforced)`,
    `- Max requests: ${packet.maxCalls}; repair: not allowed`,
    `- Wire schema fingerprint (exact output_config schema): \`${packet.wireSchemaFingerprint}\``,
    ...Object.entries(packet.compatibility).map(([k, v]) => `- ${k}: ${v}`),
    "",
    "```json",
    JSON.stringify(packet, null, 2),
    "```",
    "",
  ].join("\n");
  return { packet, markdown: md };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Strict structural parse. Throws a short, content-free error. The runner recomputes every bound value anyway. */
export function parseExperimentPacket(json: unknown): ExperimentPacket {
  if (!isObj(json) || json.packetVersion !== EXPERIMENT_PACKET_VERSION)
    throw new Error("packet: unsupported or missing packetVersion");
  for (const k of [
    "experimentId",
    "fixtureName",
    "scriptVersionId",
    "scriptFingerprint",
    "promptVersion",
    "promptFingerprint",
    "wireSchemaFingerprint",
    "modelId",
  ])
    if (typeof json[k] !== "string" || json[k] === "") throw new Error(`packet: ${k} is required`);
  for (const k of [
    "maxOutputTokens",
    "maxCalls",
    "authorizedSpendCeilingMicroUsd",
    "estimatedMaxCostMicroUsd",
  ])
    if (typeof json[k] !== "number" || !Number.isSafeInteger(json[k]) || (json[k] as number) <= 0)
      throw new Error(`packet: ${k} must be a positive integer`);
  if (json.repairAllowed !== false) throw new Error("packet: repair must not be allowed");
  if (json.executionStatus !== "NOT_EXECUTED")
    throw new Error("packet: executionStatus must be NOT_EXECUTED");
  return json as unknown as ExperimentPacket;
}
