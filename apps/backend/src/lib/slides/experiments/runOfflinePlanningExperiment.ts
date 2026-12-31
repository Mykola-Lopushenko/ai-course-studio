import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { evaluatePlanApproval, canonicalJson, sha256Hex } from "../reviewItems";
import { validateSlidePlans } from "../slidePlanValidator";
import { renderSlidePlanV2 } from "../render/renderSlidePlanV2";
import {
  buildSentenceIndex,
  scriptFingerprint,
  SentenceIndexError,
} from "../planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../planner/slidePlanPrompt";
import { createOfflineClaudeAdapter } from "../planner/offlineClaudeAdapter";
import { planOffline } from "../planner/offlinePlanningPipeline";
import { DRAFT_SCHEMA_VERSION } from "../planner/slidePlanDraftSchema";
import { getFixture } from "./syntheticLesson";
import { buildScenario, SCENARIO_NAMES, type ScenarioName } from "./mockClaudeResponses";
import { buildReviewPacket, experimentIdFor } from "./reviewPacket";
import {
  loadOfflineDecisions,
  readDecisionsFile,
  type LoadedDecisions,
} from "./reviewDecisionLoader";
import {
  experimentReadiness,
  READINESS_MEANING,
  SAFETY,
  SUMMARY_VERSION,
  toolVersions,
  type ExperimentSummary,
} from "./experimentManifest";
import { renderExperimentReport } from "./experimentReport";
import { UnsafeOutputError, validateOutputDir } from "./outputPathSafety";
import { verifySavedExperimentArtifacts } from "./savedResponseVerification";
import {
  buildEvaluationReport,
  renderEvaluationReportMarkdown,
  type EvaluationReport,
  type EvaluationReportData as EvaluationReportInput,
} from "./replayReport";

/**
 * Pre-15C Milestone P3A (OFFLINE). Runs one scripted planning experiment end to end and writes artifacts to an
 * EXPLICIT output directory outside the repository. It reads no environment variables and no API keys, opens no
 * network connection, imports no production worker/provider, and never writes to production storage.
 * It only produces artifacts for stages that were actually reached.
 */
export interface RunOptions {
  fixture: string;
  scenario: string;
  outputDir: string;
  decisionsPath?: string;
  mode?: "evaluation" | "strict";
  /** P3B-2B.6: replay a saved model response instead of a scripted scenario. Verified by `replaySavedResponse`. */
  replay?: ReplayInput;
  /** Test hook: extra directories (besides the discovered repository root) the output must not be inside. */
  extraForbiddenRoots?: string[];
}

export interface ReplayInput {
  rawText: string;
  experimentId: string;
  expectedReviewPacket: unknown;
}

export interface RunResult {
  outputDir: string;
  summary: ExperimentSummary;
  artifactsWritten: string[];
}

export { UnsafeOutputError };

/** Validates (see outputPathSafety.ts) and then creates the output directory. */
export function assertSafeOutputDir(outputDir: string, extra: string[] = []): string {
  const abs = validateOutputDir(outputDir, extra);
  mkdirSync(abs, { recursive: true });
  return abs;
}

const json = (v: unknown): string => JSON.stringify(v, null, 2) + "\n";

export async function runOfflinePlanningExperiment(opts: RunOptions): Promise<RunResult> {
  const mode = opts.mode ?? "evaluation";
  if (mode !== "evaluation" && mode !== "strict") throw new Error(`unknown mode: ${String(mode)}`);
  if (opts.replay && (mode !== "evaluation" || opts.decisionsPath !== undefined))
    throw new Error("a saved-response replay is evaluation-only and takes no review decisions");
  if (!opts.replay && !(SCENARIO_NAMES as readonly string[]).includes(opts.scenario))
    throw new Error(
      `unknown scenario "${opts.scenario}" (expected one of ${SCENARIO_NAMES.join(", ")})`,
    );
  const fixture = getFixture(opts.fixture);
  const out = assertSafeOutputDir(opts.outputDir, opts.extraForbiddenRoots);
  const artifacts: string[] = [];
  const write = (name: string, content: string | Buffer) => {
    writeFileSync(join(out, name), content, { flag: "wx" });
    artifacts.push(name);
  };

  const script = fixture.script;
  const fp = scriptFingerprint(script);
  const summary: ExperimentSummary = {
    summaryVersion: SUMMARY_VERSION,
    experimentId: "",
    fixture: {
      name: fixture.fixtureName,
      status: fixture.status,
      contentFingerprint: fixture.contentFingerprint,
    },
    scenario: { name: opts.scenario, description: "", expectation: "" },
    script: {
      versionId: script.scriptVersionId,
      fingerprint: fp,
      sections: script.sections.length,
      sentences: 0,
    },
    prompt: null,
    draftSchemaVersion: DRAFT_SCHEMA_VERSION,
    planner: null,
    validation: null,
    approval: null,
    render: {
      requestedMode: mode,
      attempted: false,
      skippedReason: "not reached",
      status: null,
      mode: null,
      success: null,
      strictGatePassed: null,
      reviewPending: null,
      slideCount: null,
      blockingDiagnostics: null,
      warningDiagnostics: null,
    },
    safety: SAFETY,
    tools: toolVersions(),
    blocked: null,
    artifactsWritten: artifacts,
  };
  const finish = (): RunResult => {
    summary.experimentId =
      summary.experimentId ||
      experimentIdFor({
        fixtureFingerprint: fixture.contentFingerprint,
        scenario: opts.scenario,
        promptFingerprint: summary.prompt?.fingerprint ?? "none",
      });
    const names = [...artifacts, "experiment-summary.json", "experiment-report.md"];
    summary.artifactsWritten = names;
    write("experiment-summary.json", json(summary));
    write("experiment-report.md", renderExperimentReport(summary));
    summary.artifactsWritten = [...artifacts];
    return { outputDir: out, summary, artifactsWritten: [...artifacts] };
  };
  const stop = (stage: string, reason: string) => {
    summary.blocked = { stage, reason };
    return finish();
  };

  // 1. fixture + fingerprint
  write("script.json", json({ fixtureStatus: fixture.status, script }));
  write(
    "script-fingerprint.json",
    json({
      scriptVersionId: script.scriptVersionId,
      scriptFingerprint: fp,
      fixtureContentFingerprint: fixture.contentFingerprint,
      fixtureStatus: fixture.status,
    }),
  );

  // 2. sentence index
  let index;
  try {
    index = buildSentenceIndex(script);
  } catch (e) {
    if (e instanceof SentenceIndexError) return stop("index", e.message);
    throw e;
  }
  summary.script.sentences = index.sentences.length;
  write("sentence-index.json", json(index));

  // 3. prompt (never sent anywhere)
  const prompt = buildSlidePlanPrompt({ index, script });
  summary.prompt = { version: prompt.promptVersion, fingerprint: prompt.fingerprint };
  summary.experimentId =
    opts.replay?.experimentId ??
    experimentIdFor({
      fixtureFingerprint: fixture.contentFingerprint,
      scenario: opts.scenario,
      promptFingerprint: prompt.fingerprint,
    });
  write("claude-prompt.txt", `${prompt.system}\n\n=====\n\n${prompt.user}\n`);

  // 4. scripted planner response(s) -> parse -> resolve -> assemble -> P1
  const scenario = opts.replay
    ? {
        name: "saved-live-response",
        description: "Replay of a saved model response; no request was made.",
        expectation:
          "Parsed, assembled and validated by the same offline code as a scripted scenario.",
        plan: opts.replay.rawText,
        repair: undefined as string | undefined,
      }
    : buildScenario(opts.scenario as ScenarioName, index);
  summary.scenario = {
    name: scenario.name,
    description: scenario.description,
    expectation: scenario.expectation,
  };
  const adapter = createOfflineClaudeAdapter({ plan: scenario.plan, repair: scenario.repair });
  const plan = await planOffline({
    script,
    index,
    prompt,
    adapter,
    allowRepair: scenario.repair !== undefined,
  });
  if (opts.replay) {
    // The raw text stays in the original sensitive file; only its hash and size are recorded here.
    write(
      "replayed-response-reference.json",
      json({
        mode: "saved-response-replay",
        responseSha256: sha256Hex(opts.replay.rawText),
        responseChars: opts.replay.rawText.length,
        note: "The response text is not copied. This hash was computed now; the live run recorded none.",
      }),
    );
  } else {
    write(
      "mock-claude-response.json",
      json({
        mode: "offline-mock",
        scenario: scenario.name,
        note: "Scripted test data, not model output.",
        responses: plan.rawResponses,
      }),
    );
  }
  summary.planner = {
    status: plan.status,
    adapterCalls: plan.adapterCalls,
    attempts: plan.attempts.map((a) => ({
      kind: a.kind,
      endedAt: a.endedAt,
      validationState: a.validationState,
      diagnosticCount: a.diagnostics.length,
      diagnosticCodes: [...new Set(a.diagnostics.map((d) => d.code))],
      rawResponseSha256: a.rawResponseSha256,
    })),
  };
  if (plan.scriptFingerprintAfter !== plan.scriptFingerprintBefore)
    return stop("planner", "the approved script changed during planning");
  if (!plan.accepted) {
    write("planner-diagnostics.json", json({ status: plan.status, attempts: plan.attempts }));
    summary.render.skippedReason = "no accepted plan";
    return stop("planner", `planner status ${plan.status}; no plan was accepted`);
  }
  const accepted = plan.accepted;
  write("assembled-slide-plan.json", json(accepted.slides));

  // 5. validation + review packet
  const v1 = accepted.validation;
  write(
    "validation.json",
    json({
      state: v1.state,
      layers: v1.layers,
      items: v1.items,
      warnings: v1.warnings,
      stats: v1.stats,
      reviewItemCount: v1.reviewItems.length,
    }),
  );
  const packet = buildReviewPacket({
    experimentId: summary.experimentId,
    fixtureStatus: fixture.status,
    index,
    draft: accepted.draft,
    slides: accepted.slides,
    sourceMap: accepted.sourceMap,
    validation: v1,
  });
  write("review-packet.json", json(packet));
  if (
    opts.replay &&
    canonicalJson(JSON.parse(JSON.stringify(packet))) !==
      canonicalJson(opts.replay.expectedReviewPacket)
  )
    return stop("replay", "the rebuilt review packet differs from the saved review packet");

  // 6. optional offline decisions, then RECOMPUTE validation before any approval evaluation
  let loaded: LoadedDecisions = {
    decisions: [],
    diagnostics: [],
    stats: { received: 0, accepted: 0, invalid: 0, conflicting: 0, unknown: 0 },
  };
  if (opts.decisionsPath !== undefined) {
    let raw: unknown = null;
    try {
      raw = readDecisionsFile(opts.decisionsPath);
    } catch {
      raw = null;
    }
    loaded = loadOfflineDecisions(raw, {
      knownItems: new Map(v1.reviewItems.map((r) => [r.id, r.fingerprint])),
      scriptVersionId: script.scriptVersionId,
    });
  }
  const v2 = validateSlidePlans(accepted.slides, script);
  const sameAsFirst =
    canonicalJson({ s: v2.state, r: v2.reviewItems.map((r) => [r.id, r.fingerprint]) }) ===
    canonicalJson({ s: v1.state, r: v1.reviewItems.map((r) => [r.id, r.fingerprint]) });
  summary.validation = {
    state: v2.state,
    reviewItemCount: v2.reviewItems.length,
    reviewGroupCount: v2.reviewGroups.length,
    recomputedBeforeApproval: true,
    recomputeMatchesFirstRun: sameAsFirst,
  };
  if (!sameAsFirst) return stop("validation", "recomputed validation differs from the first run");
  const ev = evaluatePlanApproval(v2, loaded.decisions, {
    scriptVersionId: script.scriptVersionId,
  });
  const readiness = experimentReadiness(ev, v2.reviewItems.length);
  summary.approval = {
    experimentReadiness: readiness,
    p1EvaluatorStatus: ev.status,
    p1Approvable: ev.approvable,
    reviewDecisionsSatisfied: ev.approvable && v2.reviewItems.length > 0,
    readinessMeaning: READINESS_MEANING,
    openItems: ev.openReviewItemIds.length,
    rejectedItems: ev.rejectedReviewItemIds.length,
    staleDecisions: ev.staleDecisionItemIds.length,
    invalidDecisions: ev.invalidDecisionCount,
    decisionsFileSupplied: opts.decisionsPath !== undefined,
    decisionsAccepted: loaded.stats.accepted,
    decisionDiagnostics: loaded.diagnostics.length,
  };
  write(
    "approval-readiness.json",
    json({
      experimentReadiness: readiness,
      readinessMeaning: READINESS_MEANING,
      p1ValidationState: v2.state,
      p1EvaluatorStatus: ev.status,
      p1Approvable: ev.approvable,
      p1EvaluatorReason: ev.reason,
      reviewItemCount: v2.reviewItems.length,
      reviewDecisionsSatisfied: ev.approvable && v2.reviewItems.length > 0,
      openReviewItemIds: ev.openReviewItemIds,
      rejectedReviewItemIds: ev.rejectedReviewItemIds,
      staleDecisionItemIds: ev.staleDecisionItemIds,
      invalidDecisionCount: ev.invalidDecisionCount,
      humanApprovalOfSource: false,
      externalApiUseAuthorized: false,
      offlineSimulationOnly: true,
      productionApproval: false,
      reviewerIdentityAuthenticated: false,
      note: "A reviewerId in a local JSON file is not an authenticated identity. This is not production authorization.",
      decisionsFileSupplied: opts.decisionsPath !== undefined,
      decisionStats: loaded.stats,
      decisionDiagnostics: loaded.diagnostics,
    }),
  );

  // 7. render
  if (v2.state === "FAIL" || v2.state === "INCONCLUSIVE") {
    summary.render.skippedReason = `P1 state ${v2.state} blocks rendering; no override exists`;
    return stop("validation", `P1 state ${v2.state}`);
  }
  if (mode === "strict" && !ev.approvable) {
    summary.render.skippedReason = `strict render needs every review decision satisfied (${readiness})`;
    return stop("approval", `strict render blocked: ${readiness}`);
  }
  const pptxPath = join(out, opts.replay ? "EVALUATION-UNAPPROVED.pptx" : "presentation.pptx");
  const result = await renderSlidePlanV2({
    slides: accepted.slides,
    approvedScript: script,
    mode,
    outputPath: pptxPath,
    reviewDecisions: mode === "strict" ? loaded.decisions : undefined,
    deckTitle: opts.replay
      ? `EVALUATION (UNAPPROVED) - ${summary.experimentId}`
      : `Offline experiment ${summary.experimentId}`,
  });
  if (result.outputPath)
    artifacts.push(opts.replay ? "EVALUATION-UNAPPROVED.pptx" : "presentation.pptx");
  summary.render = {
    requestedMode: mode,
    attempted: true,
    skippedReason: null,
    status: result.status,
    mode: result.mode,
    success: result.success,
    strictGatePassed: result.approvalEstablished,
    reviewPending: result.reviewPending,
    slideCount: result.slideCount,
    blockingDiagnostics: result.diagnostics.filter((d) => d.severity === "blocking").length,
    warningDiagnostics: result.diagnostics.filter((d) => d.severity === "warning").length,
  };
  if (result.manifest) write("presentation.manifest.json", json(result.manifest));
  write(
    "presentation.diagnostics.json",
    json({
      status: result.status,
      mode: result.mode,
      strictGatePassed: result.approvalEstablished,
      note: "strictGatePassed is a render gate, not human approval of the content.",
      reviewPending: result.reviewPending,
      layouts: result.layouts,
      diagnostics: result.diagnostics,
    }),
  );
  return finish();
}

// ---- P3B-2B.6: offline replay of a saved live response -----------------------------------------------------------
export interface ReplayOptions {
  packetPath: string;
  responsePath: string;
  reviewPacketPath: string;
  summaryPath: string;
  outputDir: string;
  /** Explicit operator decision: the response file cannot be cryptographically bound to the experiment. */
  trustLocalResponse: boolean;
  extraForbiddenRoots?: string[];
}

export interface ReplayResult {
  ok: boolean;
  failures: string[];
  outputDir: string | null;
  run: RunResult | null;
  report: EvaluationReport | null;
}

const norm = (p: string): string =>
  resolve(p)
    .replace(/[\\/]+$/, "")
    .toLowerCase();
const inside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent + sep) || child.startsWith(parent + "/");

/**
 * Verifies the saved artifacts, replays the saved response through the existing parser, assembler and P1, compares the
 * rebuilt review packet with the saved one, and renders with the EXISTING renderer in evaluation mode only. Input files
 * are only read. Nothing is created until verification has passed. It makes no request, constructs no SDK client, and
 * writes no authorization or ledger record. It never records or infers a review decision.
 */
export async function replaySavedResponse(opts: ReplayOptions): Promise<ReplayResult> {
  const failures: string[] = [];
  const load = (label: string, path: string, parse: boolean): unknown => {
    try {
      const t = readFileSync(path, "utf8");
      return parse ? (JSON.parse(t) as unknown) : t;
    } catch (e) {
      failures.push(`${e instanceof SyntaxError ? "malformed" : "missing"}-artifact: ${label}`);
      return null;
    }
  };
  const packet = load("packet", opts.packetPath, true);
  const summary = load("summary", opts.summaryPath, true);
  const reviewPacket = load("review packet", opts.reviewPacketPath, true);
  const responseText = load("response", opts.responsePath, false);
  if (failures.length) return { ok: false, failures, outputDir: null, run: null, report: null };

  const verification = verifySavedExperimentArtifacts({
    packet,
    summary,
    reviewPacket,
    responseText,
    trustLocalResponse: opts.trustLocalResponse,
  });
  if (!verification.ok)
    return { ok: false, failures: verification.failures, outputDir: null, run: null, report: null };

  // The output must be separate from every input artifact (no overwrite of the live experiment directory).
  const outAbs = norm(opts.outputDir);
  for (const input of [
    opts.packetPath,
    opts.responsePath,
    opts.reviewPacketPath,
    opts.summaryPath,
  ]) {
    const dir = norm(dirname(input));
    // artifacts of a live run sit in <run dir> and <run dir>/sensitive: protect the whole run directory
    const runDir = /[\\/]sensitive$/i.test(dir) ? norm(dirname(dir)) : dir;
    if (inside(outAbs, runDir) || inside(norm(input), outAbs))
      return {
        ok: false,
        failures: ["output directory overlaps an input artifact directory"],
        outputDir: null,
        run: null,
        report: null,
      };
  }

  const packetObj = packet as { experimentId: string; fixtureName: string };
  const run = await runOfflinePlanningExperiment({
    fixture: packetObj.fixtureName,
    scenario: "A",
    outputDir: opts.outputDir,
    mode: "evaluation",
    extraForbiddenRoots: opts.extraForbiddenRoots,
    replay: {
      rawText: responseText as string,
      experimentId: packetObj.experimentId,
      expectedReviewPacket: reviewPacket,
    },
  });
  const out = run.outputDir;
  const readBack = (name: string): unknown => {
    try {
      return JSON.parse(readFileSync(join(out, name), "utf8")) as unknown;
    } catch {
      return null;
    }
  };
  const manifest = readBack("presentation.manifest.json") as EvaluationReportInput["manifest"];
  const diagFile = readBack("presentation.diagnostics.json") as {
    diagnostics?: EvaluationReportInput["diagnostics"];
  } | null;
  const s = run.summary;
  const report = buildEvaluationReport({
    experimentId: packetObj.experimentId,
    verification,
    reviewPacketMatchesRebuilt: s.blocked?.stage !== "replay",
    manifest,
    diagnostics: diagFile?.diagnostics ?? [],
    renderStatus: s.render.status,
    validationState: s.validation?.state ?? null,
    readiness: s.approval?.experimentReadiness ?? null,
    openReviewItems: s.approval?.openItems ?? null,
    pptxFile: run.artifactsWritten.includes("EVALUATION-UNAPPROVED.pptx")
      ? "EVALUATION-UNAPPROVED.pptx"
      : null,
  });
  const w = (name: string, content: string) =>
    writeFileSync(join(out, name), content, { flag: "wx" });
  w("replay-verification.json", json(verification));
  w("evaluation-report.json", json(report));
  w("evaluation-report.md", renderEvaluationReportMarkdown(report));
  w(
    "EVALUATION-ONLY-NOT-APPROVED.txt",
    "EVALUATION OUTPUT - NOT AN APPROVED DECK.\nHuman approval is not established; strict rendering was not run and stays blocked.\nDo not publish, upload or present this as a finished lesson.\n",
  );
  const blocked = s.blocked ? [`${s.blocked.stage}: ${s.blocked.reason}`] : [];
  return {
    ok: blocked.length === 0 && report.pptxFile !== null,
    failures: blocked,
    outputDir: out,
    run,
    report,
  };
}

/** One-line CLI summary. Readiness is NOT human approval, and the line says so. */
export function formatCliSummary(res: RunResult): string {
  const s = res.summary;
  return (
    `experiment ${s.experimentId} scenario ${s.scenario.name}: planner=${s.planner?.status ?? "n/a"} ` +
    `P1=${s.validation?.state ?? "n/a"} readiness=${s.approval?.experimentReadiness ?? "n/a"} (not human approval) ` +
    `render=${s.render.status ?? "not attempted"} blocked=${s.blocked ? s.blocked.stage : "no"} ` +
    `paidCalls=0\noutput: ${res.outputDir}\n`
  );
}

// ---- manual CLI (no environment access, no network) -------------------------------------------------------------
function parseArgs(argv: string[]): Record<string, string> {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`missing value for ${a}`);
    o[a.slice(2)] = v;
    i++;
  }
  return o;
}

if (require.main === module) {
  (async () => {
    try {
      const argv = process.argv.slice(2);
      if (argv[0] === "replay") {
        const trust = argv.includes("--accept-local-response-provenance");
        const a = parseArgs(
          argv.slice(1).filter((x) => x !== "--accept-local-response-provenance"),
        );
        if (!a.packet || !a.response || !a["review-packet"] || !a.summary || !a.output)
          throw new Error(
            "usage: replay --packet <f> --response <f> --review-packet <f> --summary <f> --output <new absolute dir outside the repo> --accept-local-response-provenance",
          );
        const r = await replaySavedResponse({
          packetPath: a.packet,
          responsePath: a.response,
          reviewPacketPath: a["review-packet"],
          summaryPath: a.summary,
          outputDir: a.output,
          trustLocalResponse: trust,
        });
        process.stdout.write(
          `replay ${r.ok ? "OK" : "FAILED"} (evaluation only, not approved, paidCalls=0)\n` +
            r.failures.map((f) => `  - ${f}\n`).join("") +
            (r.outputDir ? `output: ${r.outputDir}\n` : ""),
        );
        if (!r.ok) process.exitCode = 1;
        return;
      }
      const a = parseArgs(argv);
      if (!a.fixture || !a.output)
        throw new Error(
          "usage: --fixture <name> --output <absolute dir outside the repo> [--scenario A|B|C|D|E|F|F-fail] [--decisions <file>] [--mode evaluation|strict]",
        );
      const res = await runOfflinePlanningExperiment({
        fixture: a.fixture,
        scenario: a.scenario ?? "A",
        outputDir: a.output,
        decisionsPath: a.decisions,
        mode: (a.mode as "evaluation" | "strict" | undefined) ?? "evaluation",
      });
      process.stdout.write(formatCliSummary(res));
    } catch (e) {
      process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 2;
    }
  })();
}
