import type { ExperimentSummary } from "./experimentManifest";

/** Pre-15C Milestone P3A (OFFLINE). Plain Markdown report of one experiment run. Deterministic. */
export function renderExperimentReport(s: ExperimentSummary): string {
  const L: string[] = [];
  L.push(`# Offline slide-planning experiment ${s.experimentId}`);
  L.push("");
  L.push(
    "> OFFLINE SIMULATION. Scripted mock planner output, no network, no paid call, no API key. " +
      "Nothing here is production approval, and no reviewer identity is authenticated.",
  );
  L.push("");
  L.push("## Inputs");
  L.push(`- Fixture: \`${s.fixture.name}\` (${s.fixture.status})`);
  L.push(`- Fixture content fingerprint: \`${s.fixture.contentFingerprint}\``);
  L.push(`- Script version: \`${s.script.versionId}\`, fingerprint \`${s.script.fingerprint}\``);
  L.push(`- Sections: ${s.script.sections}, indexed sentences: ${s.script.sentences}`);
  L.push(`- Scenario ${s.scenario.name}: ${s.scenario.description}`);
  L.push(`- Expectation: ${s.scenario.expectation}`);
  if (s.prompt) L.push(`- Prompt ${s.prompt.version}, fingerprint \`${s.prompt.fingerprint}\``);
  L.push(`- Draft schema: \`${s.draftSchemaVersion}\``);
  L.push("");
  L.push("## Result");
  if (s.blocked) L.push(`- **Stopped at stage \`${s.blocked.stage}\`:** ${s.blocked.reason}`);
  if (s.planner) {
    L.push(
      `- Planner status: **${s.planner.status}** (${s.planner.adapterCalls} mock adapter call(s))`,
    );
    for (const a of s.planner.attempts)
      L.push(
        `  - ${a.kind}: ended at ${a.endedAt}, P1 state ${a.validationState ?? "n/a"}, ${a.diagnosticCount} diagnostic(s)` +
          (a.diagnosticCodes.length ? ` [${a.diagnosticCodes.join(", ")}]` : ""),
      );
  }
  if (s.validation) {
    L.push(
      `- P1 validation (recomputed from the assembled plan and canonical script): **${s.validation.state}**, ` +
        `${s.validation.reviewItemCount} review item(s) in ${s.validation.reviewGroupCount} low-risk group(s)`,
    );
  }
  if (s.approval) {
    L.push(
      `- Experiment readiness: **${s.approval.experimentReadiness}** (P1 evaluator status \`${s.approval.p1EvaluatorStatus}\`, kept for compatibility); open ${s.approval.openItems}, ` +
        `rejected ${s.approval.rejectedItems}, stale ${s.approval.staleDecisions}, invalid ${s.approval.invalidDecisions}`,
    );
    L.push(
      `- ${s.approval.readinessMeaning}`,
      `- Decision file supplied: ${s.approval.decisionsFileSupplied}; accepted decisions: ${s.approval.decisionsAccepted}`,
    );
  }
  L.push(
    s.render.attempted
      ? `- Render (${s.render.mode}): **${s.render.status}**, ${s.render.slideCount} slide(s), strict gate passed (not human approval): ${s.render.strictGatePassed}, review pending: ${s.render.reviewPending}`
      : `- Render not attempted: ${s.render.skippedReason ?? "n/a"}`,
  );
  if (s.render.attempted && s.render.mode === "evaluation")
    L.push("- This is EVALUATION output for layout inspection. It is not approved for use.");
  L.push("");
  L.push("## Safety flags");
  for (const [k, v] of Object.entries(s.safety)) L.push(`- ${k}: ${v}`);
  L.push("");
  L.push("## Tools");
  L.push(`- node ${s.tools.node}, pptxgenjs ${s.tools.pptxgenjs}, zod ${s.tools.zod}`);
  L.push("");
  L.push("## Artifacts written");
  for (const a of s.artifactsWritten) L.push(`- ${a}`);
  L.push("");
  return L.join("\n");
}
