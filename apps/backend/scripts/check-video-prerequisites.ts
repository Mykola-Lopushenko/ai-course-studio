/**
 * TASK 15B.1 (Real Video Rendering Prerequisites). Dev/operator CLI that
 * runs `checkAllVideoTools()` (lib/video/binaryCheck.ts) and prints a
 * human-readable report of whether ffmpeg/ffprobe/soffice/pdftoppm are
 * available on this machine - the explicit, on-demand diagnostic this
 * task calls for, deliberately NOT run automatically at backend startup
 * (see that module's own doc comment for why: Task 15A's MockVideoRenderer
 * stays the default, so ordinary `npm run dev`/`npm start` must still work
 * with none of these installed).
 *
 * Usage (from apps/backend):
 *   npm run video:check-prerequisites
 *
 * Usage (from the repo root):
 *   npm run video:check-prerequisites --workspace=apps/backend
 *
 * Exits with code 0 if every tool is available, 1 otherwise - so this can
 * also be used as a CI/deployment gate once a real video renderer is
 * actually selected (Task 15B.5+), without requiring any code change here.
 */
import { checkAllVideoTools } from "../src/lib/video/binaryCheck";

async function main(): Promise<void> {
  const report = await checkAllVideoTools();
  console.log(`Video rendering prerequisite check (platform: ${report.platform})`);
  console.log("");
  for (const result of report.results) {
    if (result.available) {
      console.log(`  [OK]      ${result.tool.padEnd(10)} ${result.versionInfo}`);
    } else {
      console.log(`  [MISSING] ${result.tool.padEnd(10)} ${result.error}`);
    }
  }
  console.log("");
  if (report.allAvailable) {
    console.log("All video rendering prerequisites are available.");
    process.exit(0);
  } else {
    console.log(
      "One or more video rendering prerequisites are missing. This does NOT block " +
        "ordinary backend startup (the mock video renderer requires none of these) - " +
        "see docs/video-generation.md for installation guidance for the tool(s) above.",
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Unexpected error while checking video prerequisites:", err);
  process.exit(1);
});
