import { estimateMaxCost, formatUsd, type BudgetEstimate } from "../planner/budgetGuard";
import { runGatedPlanning } from "../planner/realPlanningPipeline";
import type { PlannerTransport } from "../planner/realClaudeAdapter";
import {
  FIRST_RUN_POLICY,
  REAL_PLANNER_VERSION,
  validateRealPlannerConfig,
  type RealPlannerConfig,
} from "../planner/realPlannerConfig";
import { buildSentenceIndex, scriptFingerprint } from "../planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../planner/slidePlanPrompt";
import { draftWireJsonSchema, parseClaudeDraft } from "../planner/slidePlanDraftSchema";
import { canonicalJson } from "../reviewItems";
import { buildScenario } from "./mockClaudeResponses";
import { getFixture } from "./syntheticLesson";

/**
 * Pre-15C Milestone P3B-1 (PREPARATION ONLY). A safe dry-run of the proposed real-Claude configuration. It makes NO
 * request: the transport is a spy that counts (and rejects) any send, and no authorization is supplied. It writes no
 * file and reads no environment. It returns data; the caller decides where to print it.
 */
export const DRY_RUN_VERSION = "p3b1-dry-run-1";

/** Proposed first P3B-2 configuration. Proposed only: nothing authorizes it. */
export const PROPOSED_FIRST_RUN_CONFIG: RealPlannerConfig = Object.freeze({
  modelId: "claude-sonnet-5-5",
  maxInputTokens: 60_000,
  maxOutputTokens: 16_000,
  maxCalls: FIRST_RUN_POLICY.maxCalls,
  maxEstimatedCostMicroUsd: 500_000,
  safetyMarginPercent: 50,
  allowRepair: FIRST_RUN_POLICY.allowRepair,
});

export interface SpyTransport extends PlannerTransport {
  requestCount(): number;
}

/** A transport that proves "zero requests": any attempt to use it is counted and rejected. */
export function createSpyTransport(): SpyTransport {
  let n = 0;
  return {
    requestCount: () => n,
    async send() {
      n++;
      throw new Error("spy transport: a request was attempted");
    },
  };
}

export interface PreparationReport {
  reportVersion: string;
  plannerVersion: string;
  fixture: { name: string; status: string };
  modelId: string;
  modelVerificationStatus: string;
  structuredOutputSupport: string;
  scriptVersionId: string;
  scriptFingerprint: string;
  sentenceCount: number;
  promptVersion: string;
  promptFingerprint: string;
  inputTokenEstimate: { raw: number; withMargin: number };
  maxOutputTokens: number;
  maxCallCount: number;
  repairAllowed: boolean;
  estimatedMaxSpendMicroUsd: number;
  estimatedMaxSpendUsd: string;
  spendCapMicroUsd: number;
  pricingVerificationSources: readonly string[];
  pricingLastVerified: string;
  configValid: boolean;
  draftSchemaChecks: { wireSchemaBuilt: boolean; knownValidMockDraftAccepted: boolean };
  budgetOk: boolean;
  gatedRunOutcome: string;
  sdkRequestCount: number;
  transportRequestCount: number;
  apiExecutionStatus: "NOT AUTHORIZED";
  gammaExecutionStatus: "DISABLED";
  productionIntegrationStatus: "NONE";
  credentialsIncluded: false;
  readyForUserApproval: boolean;
  blockers: string[];
}

export interface DryRunResult {
  report: PreparationReport;
  /** The exact material a human must review before authorizing anything (P3B-2). Contains the full lesson. */
  packet: {
    lessonSections: { id: string; heading: string; content: string }[];
    system: string;
    user: string;
    estimate: BudgetEstimate | null;
  };
}

export async function runRealPlanningDryRun(
  opts: {
    fixture?: string;
    config?: RealPlannerConfig;
    transport?: SpyTransport;
  } = {},
): Promise<DryRunResult> {
  const fixture = getFixture(opts.fixture ?? "synthetic-customer-support");
  const config = opts.config ?? PROPOSED_FIRST_RUN_CONFIG;
  const spy = opts.transport ?? createSpyTransport();
  const blockers: string[] = [];

  const cfg = validateRealPlannerConfig(config);
  if (!cfg.ok) blockers.push(...cfg.diagnostics.map((d) => `${d.code}: ${d.path}`));

  const index = buildSentenceIndex(fixture.script);
  const prompt = buildSlidePlanPrompt({ index, script: fixture.script });
  const fp = scriptFingerprint(fixture.script);
  const budget = estimateMaxCost(config, [prompt.system, prompt.user]);
  if (!budget.ok) blockers.push(...budget.diagnostics.map((d) => `${d.code}: ${d.path}`));

  let wireSchemaBuilt = false;
  try {
    wireSchemaBuilt = Object.keys(draftWireJsonSchema()).length > 0;
  } catch {
    blockers.push("draft wire schema could not be built");
  }
  const mock = buildScenario("A", index);
  const knownValid = parseClaudeDraft(mock.plan).ok;
  if (!knownValid) blockers.push("a known-valid mock draft was not accepted by the draft schema");

  // Exercise the whole gated flow with NO authorization and a spy transport: it must stop before any request.
  const run = await runGatedPlanning({
    script: fixture.script,
    config,
    transport: spy,
    authorization: null,
  });
  if (run.status !== "BLOCKED_BEFORE_REQUEST")
    blockers.push("the gated flow did not stop before a request");
  if (run.requestCount !== 0 || spy.requestCount() !== 0) blockers.push("a request was attempted");

  const est = budget.ok ? budget.estimate : null;
  const plan = est?.calls[0];
  const report: PreparationReport = {
    reportVersion: DRY_RUN_VERSION,
    plannerVersion: REAL_PLANNER_VERSION,
    fixture: { name: fixture.fixtureName, status: fixture.status },
    modelId: config.modelId,
    modelVerificationStatus: cfg.ok
      ? `${cfg.model.verification} (${cfg.model.lastVerified})`
      : "UNVERIFIED / UNSUPPORTED",
    structuredOutputSupport:
      "UNVERIFIED: the official pricing and model pages fetched do not describe structured outputs; the installed SDK (0.40.1) does not model output_config. The response is validated locally regardless.",
    scriptVersionId: fixture.script.scriptVersionId,
    scriptFingerprint: fp,
    sentenceCount: index.sentences.length,
    promptVersion: prompt.promptVersion,
    promptFingerprint: prompt.fingerprint,
    inputTokenEstimate: {
      raw: plan?.inputTokensRaw ?? 0,
      withMargin: plan?.inputTokensWithMargin ?? 0,
    },
    maxOutputTokens: config.maxOutputTokens,
    maxCallCount: config.maxCalls,
    repairAllowed: config.allowRepair,
    estimatedMaxSpendMicroUsd: est?.estimatedMaxCostMicroUsd ?? 0,
    estimatedMaxSpendUsd: est ? formatUsd(est.estimatedMaxCostMicroUsd) : "n/a",
    spendCapMicroUsd: config.maxEstimatedCostMicroUsd,
    pricingVerificationSources: est?.pricingSources ?? [],
    pricingLastVerified: est?.pricingLastVerified ?? "n/a",
    configValid: cfg.ok,
    draftSchemaChecks: { wireSchemaBuilt, knownValidMockDraftAccepted: knownValid },
    budgetOk: budget.ok,
    gatedRunOutcome: run.status,
    sdkRequestCount: 0,
    transportRequestCount: spy.requestCount(),
    apiExecutionStatus: "NOT AUTHORIZED",
    gammaExecutionStatus: "DISABLED",
    productionIntegrationStatus: "NONE",
    credentialsIncluded: false,
    readyForUserApproval: blockers.length === 0,
    blockers,
  };
  return {
    report,
    packet: {
      lessonSections: fixture.script.sections.map((s, i) => ({
        id: s.id ?? `section-${i + 1}`,
        heading: s.heading,
        content: s.content,
      })),
      system: prompt.system,
      user: prompt.user,
      estimate: est,
    },
  };
}

/** Deterministic text form of the report (no timestamps, no host paths, no credentials). */
export function formatPreparationReport(r: PreparationReport): string {
  return canonicalJson(r);
}

/** Markdown approval packet: the full canonical lesson and the exact prompt, for human review before any paid call. */
export function renderApprovalPacketMarkdown(res: DryRunResult): string {
  const r = res.report;
  const lines: string[] = [
    "# P3B approval packet (NOT AUTHORIZED, nothing has been sent)",
    "",
    "| Field | Value |",
    "|---|---|",
    `| Fixture | ${r.fixture.name} (${r.fixture.status}) |`,
    `| Script version | ${r.scriptVersionId} |`,
    `| Script fingerprint (sha256) | ${r.scriptFingerprint} |`,
    `| Prompt version / fingerprint | ${r.promptVersion} / ${r.promptFingerprint} |`,
    `| Model | ${r.modelId} (${r.modelVerificationStatus}) |`,
    `| Max output tokens | ${r.maxOutputTokens} |`,
    `| Input tokens (estimate raw / with margin) | ${r.inputTokenEstimate.raw} / ${r.inputTokenEstimate.withMargin} |`,
    `| Max calls / repair allowed | ${r.maxCallCount} / ${r.repairAllowed} |`,
    `| Estimated MAXIMUM spend (not a charge) | ${r.estimatedMaxSpendUsd} |`,
    `| Spend cap | ${formatUsd(r.spendCapMicroUsd)} |`,
    `| Pricing sources | ${r.pricingVerificationSources.join("; ")} (verified ${r.pricingLastVerified}) |`,
    `| API execution | ${r.apiExecutionStatus} |`,
    `| Gamma execution | ${r.gammaExecutionStatus} |`,
    `| Production integration | ${r.productionIntegrationStatus} |`,
    "",
    "## Full canonical lesson (exactly what would be sent as data)",
    "",
  ];
  for (const s of res.packet.lessonSections)
    lines.push(`### [${s.id}] ${s.heading}`, "", s.content, "");
  lines.push(
    "## Final system prompt",
    "",
    "```text",
    res.packet.system,
    "```",
    "",
    "## Final user prompt",
    "",
    "```text",
    res.packet.user,
    "```",
    "",
  );
  return lines.join("\n");
}
