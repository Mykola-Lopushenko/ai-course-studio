import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { allEvaluationFixtures } from "./evaluationFixtures";
import { renderSlidePlanV2 } from "./renderSlidePlanV2";

/**
 * Pre-15C P2. Evaluation runner (EXPERIMENT TOOLING, not production code). Renders every evaluation fixture in
 * `evaluation` mode and writes PPTX + content manifest + diagnostics + a summary into a caller-chosen directory.
 * Run with an explicit, non-repo output directory, for example from apps/backend:
 *
 *   npx tsx src/lib/slides/render/evaluateSlidePlanRenderer.ts <outputDir>
 *
 * The default (no argument) writes under the OS temp directory, never into the repository or production storage.
 */
export interface EvaluationSummaryRow {
  fixture: string;
  status: string;
  success: boolean;
  validationState: string;
  reviewPending: boolean;
  slideCount: number;
  layouts: (string | null)[];
  blocking: number;
  warnings: number;
  info: number;
  pptx: string | null;
}

export async function runRendererEvaluation(outDir: string): Promise<EvaluationSummaryRow[]> {
  mkdirSync(outDir, { recursive: true });
  const rows: EvaluationSummaryRow[] = [];
  for (const f of allEvaluationFixtures()) {
    const pptxPath = join(outDir, `${f.id}.pptx`);
    const r = await renderSlidePlanV2({
      slides: f.slides,
      approvedScript: f.script,
      mode: "evaluation",
      outputPath: pptxPath,
      deckTitle: f.title,
    });
    writeFileSync(join(outDir, `${f.id}.diagnostics.json`), JSON.stringify(r.diagnostics, null, 2));
    if (r.manifest)
      writeFileSync(join(outDir, `${f.id}.manifest.json`), JSON.stringify(r.manifest, null, 2));
    rows.push({
      fixture: f.id,
      status: r.status,
      success: r.success,
      validationState: r.validationState,
      reviewPending: r.reviewPending,
      slideCount: r.slideCount,
      layouts: r.layouts.map((l) => l.layout),
      blocking: r.diagnostics.filter((d) => d.severity === "blocking").length,
      warnings: r.diagnostics.filter((d) => d.severity === "warning").length,
      info: r.diagnostics.filter((d) => d.severity === "info").length,
      pptx: r.outputPath,
    });
  }
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(rows, null, 2));
  return rows;
}

if (require.main === module) {
  const out = resolve(process.argv[2] ?? join(tmpdir(), "p2-slide-plan-eval"));
  runRendererEvaluation(out).then((rows) => {
    console.log(`Wrote evaluation artifacts to ${out}`);
    console.table(rows);
  });
}
