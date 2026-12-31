import { runProcess, ProcessSpawnError, ProcessTimeoutError } from "../process/processRunner";
import { buildUserInstallationArg, createShortLibreOfficeProfile } from "./libreOfficeConvert";

/**
 * TASK 15B.1 (Real Video Rendering Prerequisites). Reusable availability
 * checker for the external binaries Task 15B.2 (LibreOffice rasterization)
 * and 15B.4 (FFmpeg encoding) will need: `ffmpeg`, `ffprobe`, `soffice`
 * (LibreOffice headless), and `pdftoppm` (Poppler, only needed if the
 * confirmed 15B.2 rasterization path goes through a PDF-then-rasterize
 * step rather than a direct PPTX->image export - see docs/video-generation.md).
 *
 * Deliberately does NOT run at ordinary backend startup and does NOT make
 * these binaries mandatory for `npm run dev`/`npm start` - Task 15A's
 * MockVideoRenderer remains the default (see providers/video/registry.ts),
 * and a developer working on billing/scripts/auth must still be able to
 * run the whole app with none of these installed. This module only
 * exposes an explicit, on-demand check - something a future Task 15B.5
 * can call when the real renderer is actually selected, and something an
 * operator/developer can run directly via the CLI script this task adds
 * (see scripts/check-video-prerequisites.ts).
 */

export type VideoToolName = "ffmpeg" | "ffprobe" | "soffice" | "pdftoppm";

/** Per-tool arguments used purely to print a version string - every one
 * of these exits 0 and writes identifying output in both common
 * cross-platform builds, without doing any real work (no file I/O, no
 * rendering). */
const VERSION_ARGS: Record<VideoToolName, string[]> = {
  ffmpeg: ["-version"],
  ffprobe: ["-version"],
  soffice: ["--headless", "--version"],
  pdftoppm: ["-v"],
};

export interface VideoToolCheckResult {
  tool: VideoToolName;
  executable: string;
  available: boolean;
  versionInfo?: string;
  error?: string;
  failureReason?: "not_found" | "exited_unsuccessfully" | "timed_out" | "unknown";
}

export interface VideoPrerequisiteReport {
  platform: NodeJS.Platform;
  checkedAt: string;
  results: VideoToolCheckResult[];
  allAvailable: boolean;
}

/**
 * Explicit path overrides, read from environment variables so an operator
 * can point at a non-PATH install (e.g. a portable FFmpeg build on
 * Windows) without this module hardcoding any installation-specific path.
 * Intentionally NOT added to config/env.ts's `envSchema`: these are
 * optional, tool-discovery hints only, never required for ordinary
 * backend startup - adding them to the shared schema would wrongly imply
 * every environment must set them.
 */
const PATH_OVERRIDE_ENV_VARS: Record<VideoToolName, string> = {
  ffmpeg: "FFMPEG_PATH",
  ffprobe: "FFPROBE_PATH",
  soffice: "SOFFICE_PATH",
  pdftoppm: "PDFTOPPM_PATH",
};

function resolveExecutable(tool: VideoToolName): string {
  const override = process.env[PATH_OVERRIDE_ENV_VARS[tool]];
  if (override && override.trim().length > 0) {
    return override;
  }
  // TASK 15B.5B (Windows LibreOffice Conversion Failure): mirrors
  // libreOfficeConvert.ts's own resolveSofficeExecutable exactly (see
  // that function's doc comment for the full confirmed-on-real-Windows
  // rationale - the soffice.exe/soffice.com GUI-vs-console launcher-stub
  // split). Kept in sync deliberately: this module's own availability
  // probe must resolve to the SAME executable convertPptxToPdf will
  // actually invoke, or an operator could see "soffice available" from
  // a probe of one launcher while the real conversion uses the other.
  if (tool === "soffice" && process.platform === "win32") {
    return "soffice.com";
  }
  return tool;
}

const CHECK_TIMEOUT_MS = 15_000;

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

/**
 * TASK 15B.5B (Windows LibreOffice Crash - exit code 3221226505 /
 * 0xC0000409). Resolves the exact `{executable, args}` this module uses
 * for its own normal (non-`invocation`-injected) availability probe, plus
 * a `cleanup` to run afterward. Exported and factored out specifically so
 * the soffice-isolation behavior below has its own direct, deterministic
 * unit test (see binaryCheck.test.ts) that does not require a real
 * soffice binary to be installed.
 *
 * CONFIRMED (by reading this module and `libreOfficeConvert.ts` side by
 * side, not assumed): every OTHER `soffice` invocation in this codebase -
 * the real PPTX->PDF conversion in `convertPptxToPdf` - is required to
 * run with its own fresh, unique `-env:UserInstallation` profile
 * specifically to avoid LibreOffice's documented Windows multi-instance/
 * single-instance-negotiation contention (see that module's own doc
 * comments and `rasterizePptx.ts`'s per-call `randomUUID()` profile dir).
 * This module's `soffice --headless --version` availability probe was the
 * ONE soffice invocation in this codebase that never got that treatment -
 * it always ran against the user's real, shared, default LibreOffice
 * profile. A real-Windows integration-test run reported the FIRST real
 * conversion of a test run crashing with exit code 3221226505
 * (0xC0000409) - a native LibreOffice/soffice.bin crash, not a Node-level
 * timeout or kill - immediately after this module's `checkAllVideoTools()`
 * had just run a real, unisolated `soffice --headless --version` probe
 * moments earlier in the same test file. This is the one concrete,
 * code-level inconsistency found: the probe is a real soffice invocation
 * that was never given the same instance-isolation every other soffice
 * call in this codebase requires.
 *
 * NOT YET CONFIRMED as the full root cause (honest limitation - this
 * sandbox cannot run real soffice to reproduce the native crash directly):
 * whether isolating the probe's profile is sufficient on its own to
 * prevent the crash, versus the crash being caused purely by the back-
 * to-back TIMING of two soffice process lifecycles with no settling
 * delay between them (a documented class of Windows LibreOffice
 * multi-instance bug that is not always strictly scoped by profile). This
 * change is applied because it is unconditionally correct on its own
 * terms - it makes the one soffice call that skipped isolation consistent
 * with every other one - not because it has been proven to eliminate the
 * crash. See this task's final report for the diagnostic experiment that
 * can confirm or rule out the remaining timing hypothesis.
 *
 * Zero behavior change for any other tool, and zero behavior change on
 * any platform for the ARGUMENTS this produces beyond the one added
 * `-env:UserInstallation` flag (Linux's `soffice` already tolerates this
 * flag fine - it is the same flag the real conversion path already passes
 * there).
 */
export async function buildVersionCheckInvocation(
  tool: VideoToolName,
): Promise<{ executable: string; args: string[]; cleanup: () => Promise<void> }> {
  const executable = resolveExecutable(tool);
  if (tool !== "soffice") {
    return { executable, args: VERSION_ARGS[tool], cleanup: async () => {} };
  }
  // Same short, unique, always-cleaned-up profile the real conversion uses
  // (TASK 15B.5B: long profile paths crash soffice on real Windows - see
  // `createShortLibreOfficeProfile`), so the probe and the conversion can
  // never disagree about profile handling.
  const profile = await createShortLibreOfficeProfile();
  return {
    executable,
    args: [...VERSION_ARGS.soffice, buildUserInstallationArg(profile.profileDir)],
    cleanup: profile.cleanup,
  };
}

/**
 * Checks one tool's availability. Never throws - every failure mode is
 * captured into the returned result's `available: false` /
 * `failureReason` / `error` fields, so a caller checking several tools
 * can always run every check without an early one aborting the rest.
 */
export interface VideoToolCheckOptions {
  timeoutMs?: number;
  /**
   * TEST-ONLY dependency injection. When provided, bypasses this tool's
   * normal executable-path/argument resolution (`resolveExecutable`/
   * `VERSION_ARGS`) entirely and runs exactly this `{executable, args}`
   * invocation instead - everything else (exit-code/timeout/spawn-error
   * classification, result shape) is unchanged, so this never weakens
   * what production actually verifies.
   *
   * Exists because the FIRST fix attempt for testing this module's
   * failure classification cross-platform used a `.cmd` wrapper file on
   * Windows (to let a Node.js fixture script stand in for a real
   * ffmpeg/ffprobe/soffice/pdftoppm binary) - and that ALSO failed on
   * real Windows. Root cause (confirmed, not assumed): `child_process
   * .spawn()` without `shell: true` calls Windows `CreateProcess`
   * directly, and `CreateProcess` can only launch a real PE executable
   * (`.exe`) - it has no ability to interpret a `.bat`/`.cmd` batch file
   * at all (that requires `cmd.exe /c`, which only `exec`/`execFile`'s
   * shell-based path, or an explicit `shell: true`, provides). So every
   * `.cmd` fixture failed to even START (`ProcessSpawnError` ->
   * `failureReason: "not_found"`), uniformly, regardless of what the
   * wrapped script would have done - exactly the symptom that was
   * reported. (This module's own `processRunner.ts` deliberately never
   * sets `shell: true` - see that module's doc comment - so reintroducing
   * a shell here, even just for tests, was never an acceptable fix.)
   *
   * This option sidesteps the whole problem rather than working around
   * it: `process.execPath` (the real `node.exe`/`node` binary already
   * running the test) IS a real PE executable on every platform, so
   * `{executable: process.execPath, args: [fixtureScriptPath]}` is
   * directly launchable by `CreateProcess` with no wrapper, no shebang,
   * and no shell of any kind - see binaryCheck.test.ts.
   *
   * Never read from any HTTP request, environment variable, or other
   * external input - a plain TypeScript function parameter that only
   * this module's own test file ever passes.
   */
  invocation?: { executable: string; args: string[] };
}

export async function checkVideoTool(
  tool: VideoToolName,
  options?: VideoToolCheckOptions,
): Promise<VideoToolCheckResult> {
  const timeoutMs = options?.timeoutMs ?? CHECK_TIMEOUT_MS;
  if (options?.invocation) {
    return runCheck(tool, options.invocation.executable, options.invocation.args, timeoutMs);
  }
  const { executable, args, cleanup } = await buildVersionCheckInvocation(tool);
  try {
    return await runCheck(tool, executable, args, timeoutMs);
  } finally {
    await cleanup();
  }
}

async function runCheck(
  tool: VideoToolName,
  executable: string,
  args: string[],
  timeoutMs: number,
): Promise<VideoToolCheckResult> {
  try {
    const result = await runProcess({
      executable,
      args,
      timeoutMs,
    });
    if (result.exitCode !== 0) {
      return {
        tool,
        executable,
        available: false,
        failureReason: "exited_unsuccessfully",
        error: `"${executable} ${args.join(" ")}" exited with code ${result.exitCode}.${
          result.stderr ? ` stderr: ${firstLine(result.stderr)}` : ""
        }`,
      };
    }
    const versionSource = result.stdout.trim().length > 0 ? result.stdout : result.stderr;
    return {
      tool,
      executable,
      available: true,
      versionInfo: firstLine(versionSource) || "(no version output)",
    };
  } catch (err) {
    if (err instanceof ProcessSpawnError) {
      return {
        tool,
        executable,
        available: false,
        failureReason: "not_found",
        error: `"${executable}" could not be launched - it is likely not installed or not on PATH. ${err.message}`,
      };
    }
    if (err instanceof ProcessTimeoutError) {
      return {
        tool,
        executable,
        available: false,
        failureReason: "timed_out",
        error: `"${executable} ${args.join(" ")}" did not respond within ${timeoutMs}ms.`,
      };
    }
    return {
      tool,
      executable,
      available: false,
      failureReason: "unknown",
      error: `Unexpected error checking "${executable}": ${(err as Error).message}`,
    };
  }
}

/**
 * Checks every tool the approved Task 15B rasterization/encoding
 * architecture needs (see docs/video-generation.md). `pdftoppm` is
 * included unconditionally today because the current 15B.2 plan renders
 * PPTX -> PDF (via soffice) -> PNG (via pdftoppm); if a later task
 * changes that rasterization approach, this list is the one place to
 * update, not every call site.
 */
export async function checkAllVideoTools(): Promise<VideoPrerequisiteReport> {
  const tools: VideoToolName[] = ["ffmpeg", "ffprobe", "soffice", "pdftoppm"];
  const results = await Promise.all(tools.map((tool) => checkVideoTool(tool)));
  return {
    platform: process.platform,
    checkedAt: new Date().toISOString(),
    results,
    allAvailable: results.every((r) => r.available),
  };
}
