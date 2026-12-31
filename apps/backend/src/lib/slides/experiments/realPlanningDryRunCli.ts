import {
  formatPreparationReport,
  renderApprovalPacketMarkdown,
  runRealPlanningDryRun,
} from "./realPlanningDryRun";

/**
 * Pre-15C Milestone P3B-1 (PREPARATION ONLY). Prints the dry-run preparation report (or, with `--packet`, the full
 * approval packet) to stdout. It makes no request, reads no environment variable or key, and writes no file.
 *
 *   npx tsx apps/backend/src/lib/slides/experiments/realPlanningDryRunCli.ts [--packet] [--fixture <name>]
 */
async function main(argv: readonly string[]): Promise<number> {
  const packet = argv.includes("--packet");
  const i = argv.indexOf("--fixture");
  const fixture = i >= 0 ? argv[i + 1] : undefined;
  const res = await runRealPlanningDryRun(fixture ? { fixture } : {});
  process.stdout.write(
    (packet ? renderApprovalPacketMarkdown(res) : formatPreparationReport(res.report)) + "\n",
  );
  return res.report.readyForUserApproval ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`dry-run failed: ${e instanceof Error ? e.name : "error"}\n`);
      process.exit(2);
    },
  );
}

export { main as runRealPlanningDryRunCli };
