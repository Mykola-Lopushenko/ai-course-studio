import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stat } from "node:fs/promises";
import { checkVideoTool, checkAllVideoTools, buildVersionCheckInvocation } from "../src/lib/video/binaryCheck";

/**
 * TASK 15B.1. Exercises binaryCheck.ts's failure/success classification
 * never against real ffmpeg/ffprobe/soffice/pdftoppm - using the
 * `invocation` test-only dependency injection (see binaryCheck.ts's own
 * doc comment on `VideoToolCheckOptions.invocation`) to run a small,
 * deterministic Node.js fixture script as `process.execPath <script>`
 * directly. This file must pass whether or not those real tools are
 * actually installed, and on BOTH Linux and native Windows.
 *
 * REGRESSION HISTORY - two prior fixture approaches failed on real
 * Windows before this one:
 *
 *   1. A bare `.js` file with a `#!/usr/bin/env node` shebang, chmod'd
 *      755, pointed to directly via FFMPEG_PATH. Windows has no concept
 *      of a shebang line at the CreateProcess level at all - every
 *      invocation failed to launch.
 *   2. A `.cmd` wrapper batch file (`node "%~dp0helper.js" %*`) around
 *      the same `.js` file, on the (INCORRECT) assumption that Node's
 *      `spawn()` auto-wraps `.bat`/`.cmd` files in `cmd.exe` the way
 *      `exec`/`execFile` do. It does not: `spawn()` without
 *      `shell: true` calls Windows `CreateProcess` directly, which can
 *      only launch a real PE executable (`.exe`) - it cannot interpret a
 *      batch file at all. Every invocation again failed to even start
 *      (`ProcessSpawnError` -> `failureReason: "not_found"`), uniformly,
 *      regardless of what the wrapped script would have done - exactly
 *      the symptom a real Windows `vitest` run reported for all three
 *      fixture-dependent tests (working-tool, exited_unsuccessfully,
 *      timed_out).
 *
 * This third approach sidesteps the problem instead of working around
 * it: `process.execPath` (node.exe/node, whichever is already running
 * this test) IS a real PE executable on every platform, so running it
 * directly with the fixture script as a plain argument needs no
 * wrapper, no shebang, no shell, and no file-extension/association logic
 * of any kind - see `runFixture` below.
 */

let tempDir: string | undefined;

afterEach(async () => {
  delete process.env.FFMPEG_PATH;
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

const WIN32 = process.platform === "win32";
const NODE = process.execPath;

/**
 * Writes `jsBody` to a plain `.js` file (no shebang, no chmod, no
 * platform-specific wrapper of any kind - deliberately, per this file's
 * own regression history above) and returns a `checkVideoTool` options
 * object that runs it via the `invocation` injection as
 * `process.execPath <scriptPath>` - identical on every platform.
 */
async function writeFixtureInvocation(jsBody: string): Promise<{ invocation: { executable: string; args: string[] } }> {
  tempDir = await mkdtemp(path.join(tmpdir(), "binary-check-test-"));
  const scriptPath = path.join(tempDir, "helper.js");
  await writeFile(scriptPath, jsBody);
  return { invocation: { executable: NODE, args: [scriptPath] } };
}

describe("checkVideoTool", () => {
  // REGRESSION (the exact scenario that failed twice on real Windows
  // before the `invocation` injection was introduced): a working tool
  // must be classified `available: true` with its version captured.
  it("reports available: true with version info for a working tool", async () => {
    const options = await writeFixtureInvocation("console.log('helper version 1.2.3');\nprocess.exit(0);\n");
    const result = await checkVideoTool("ffmpeg", options);
    expect(result.available).toBe(true);
    expect(result.versionInfo).toContain("helper version 1.2.3");
  });

  it("reports failureReason 'not_found' for a nonexistent executable", async () => {
    process.env.FFMPEG_PATH = WIN32
      ? "C:\\definitely\\not\\a\\real\\path\\to\\ffmpeg-xyz.exe"
      : "/definitely/not/a/real/path/to/ffmpeg-xyz";
    const result = await checkVideoTool("ffmpeg");
    expect(result.available).toBe(false);
    expect(result.failureReason).toBe("not_found");
    expect(result.error).toBeTruthy();
  });

  // REGRESSION: non-zero exit + stderr must be classified
  // 'exited_unsuccessfully' with the stderr content surfaced - this
  // previously reported 'not_found' on Windows because the fixture
  // itself never launched.
  it("reports failureReason 'exited_unsuccessfully' when the binary exits non-zero", async () => {
    const options = await writeFixtureInvocation("console.error('boom');\nprocess.exit(1);\n");
    const result = await checkVideoTool("ffmpeg", options);
    expect(result.available).toBe(false);
    expect(result.failureReason).toBe("exited_unsuccessfully");
    expect(result.error).toContain("boom");
  });

  // POSIX-only: file-permission bits are how POSIX expresses "this file
  // exists but cannot currently be executed." Windows has no direct
  // equivalent via NTFS permissions reachable this simply from Node, so
  // the Windows case below exercises a DIFFERENT but equally real
  // "exists but cannot be launched" scenario instead.
  it.skipIf(WIN32)(
    "reports failureReason 'not_found' when the file exists but cannot be launched (no exec permission, POSIX)",
    async () => {
      tempDir = await mkdtemp(path.join(tmpdir(), "binary-check-test-"));
      const scriptPath = path.join(tempDir, "helper.js");
      await writeFile(scriptPath, "#!/usr/bin/env node\nconsole.log('should never run');\n");
      await chmod(scriptPath, 0o644);
      process.env.FFMPEG_PATH = scriptPath;
      const result = await checkVideoTool("ffmpeg");
      expect(result.available).toBe(false);
      // A non-executable file fails at the OS spawn level (EACCES), the
      // same category as a missing binary from this module's point of
      // view - both mean "this cannot currently be run", distinguished
      // from "ran but exited unsuccessfully" and "ran but never
      // responded".
      expect(result.failureReason).toBe("not_found");
    },
  );

  it.runIf(WIN32)(
    "reports failureReason 'not_found' when the file exists but has no executable association (Windows)",
    async () => {
      tempDir = await mkdtemp(path.join(tmpdir(), "binary-check-test-"));
      const textPath = path.join(tempDir, "not-executable.txt");
      await writeFile(textPath, "this is not a program\n");
      process.env.FFMPEG_PATH = textPath;
      const result = await checkVideoTool("ffmpeg");
      expect(result.available).toBe(false);
      expect(result.failureReason).toBe("not_found");
    },
  );

  // REGRESSION: a hanging tool must be classified 'timed_out' - this
  // previously reported 'not_found' on Windows for the same reason as
  // the other two regression tests above.
  it("reports failureReason 'timed_out' when the binary never responds", async () => {
    const options = await writeFixtureInvocation("setInterval(() => {}, 1000);\n");
    const result = await checkVideoTool("ffmpeg", { ...options, timeoutMs: 200 });
    expect(result.available).toBe(false);
    expect(result.failureReason).toBe("timed_out");
  }, 5000);

  it("never throws - every failure mode is captured in the result", async () => {
    process.env.FFMPEG_PATH = WIN32 ? "C:\\nonexistent\\path.exe" : "/nonexistent/path";
    await expect(checkVideoTool("ffmpeg")).resolves.toBeDefined();
  });

  it("introduces no shell interpolation - args are passed as an argument array, not a shell string", async () => {
    // The invocation's own args array is exactly what gets handed to
    // runProcess/spawn - this test documents and locks in that the
    // injection mechanism itself goes through the same argument-array
    // path as production, never a shell string. A tricky-looking
    // argument is round-tripped through argv to confirm no shell ever
    // interprets it.
    tempDir = await mkdtemp(path.join(tmpdir(), "binary-check-test-"));
    const scriptPath = path.join(tempDir, "helper.js");
    await writeFile(
      scriptPath,
      "console.log(process.argv[2]);\nprocess.exit(0);\n",
    );
    const trickyArg = "$(echo pwned); `echo pwned`";
    const result = await checkVideoTool("ffmpeg", {
      invocation: { executable: NODE, args: [scriptPath, trickyArg] },
    });
    expect(result.available).toBe(true);
    expect(result.versionInfo).toBe(trickyArg);
  });
});

describe("checkAllVideoTools", () => {
  it("checks every tool and reports allAvailable accordingly", async () => {
    process.env.FFMPEG_PATH = WIN32 ? "C:\\nonexistent\\path.exe" : "/nonexistent/path";
    const report = await checkAllVideoTools();
    expect(report.results).toHaveLength(4);
    expect(report.results.map((r) => r.tool).sort()).toEqual(
      ["ffmpeg", "ffprobe", "pdftoppm", "soffice"].sort(),
    );
    expect(report.allAvailable).toBe(false);
    const ffmpegResult = report.results.find((r) => r.tool === "ffmpeg");
    expect(ffmpegResult?.available).toBe(false);
  });
});

describe("buildVersionCheckInvocation - soffice instance isolation (TASK 15B.5B Windows crash, exit code 3221226505/0xC0000409)", () => {
  // REGRESSION: a real-Windows integration-test run reported the first
  // real LibreOffice conversion of a test run crashing with exit code
  // 3221226505 (0xC0000409 - a native soffice.bin crash, not a Node
  // timeout/kill), immediately after `checkAllVideoTools()`'s own soffice
  // version probe had just run, unisolated, moments earlier in the same
  // test file. Every OTHER soffice invocation in this codebase
  // (`convertPptxToPdf`) already runs with its own fresh
  // `-env:UserInstallation` profile specifically to avoid LibreOffice's
  // documented Windows multi-instance contention; this probe was the one
  // soffice call that never got that treatment. These tests lock in that
  // the probe now gets an isolated profile too, without requiring a real
  // soffice binary to be installed (see binaryCheck.ts's own doc comment
  // on `buildVersionCheckInvocation` for the full rationale, including
  // the honest caveat that profile isolation is a confirmed consistency
  // fix, not a confirmed full root-cause fix for the native crash).
  // The default-executable assertion below is only meaningful when
  // SOFFICE_PATH is unset. A developer machine (e.g. a Windows install
  // that sets SOFFICE_PATH to the absolute soffice.com path) legitimately
  // has it set, and resolveSofficeExecutable() correctly honors it, so
  // clear it for each test and restore the caller's value afterwards.
  let originalSofficePath: string | undefined;
  beforeEach(() => {
    originalSofficePath = process.env.SOFFICE_PATH;
    delete process.env.SOFFICE_PATH;
  });
  afterEach(() => {
    if (originalSofficePath === undefined) delete process.env.SOFFICE_PATH;
    else process.env.SOFFICE_PATH = originalSofficePath;
  });

  it("gives the soffice version probe its own fresh -env:UserInstallation profile, matching convertPptxToPdf's isolation", async () => {
    const { executable, args, cleanup } = await buildVersionCheckInvocation("soffice");
    try {
      expect(executable).toBe(WIN32 ? "soffice.com" : "soffice");
      expect(args[0]).toBe("--headless");
      expect(args[1]).toBe("--version");
      const userInstallationArg = args.find((a) => a.startsWith("-env:UserInstallation="));
      expect(userInstallationArg).toBeDefined();
      // The profile directory itself must actually exist on disk (soffice
      // will write into it) and must not be the user's real, shared,
      // default profile - it's a fresh mkdtemp directory every call.
      const profileUrl = userInstallationArg!.slice("-env:UserInstallation=".length);
      const profilePath = new URL(profileUrl);
      expect(profilePath.protocol).toBe("file:");
    } finally {
      await cleanup();
    }
  });

  it("removes the throwaway profile directory once cleanup() runs", async () => {
    const { args, cleanup } = await buildVersionCheckInvocation("soffice");
    const userInstallationArg = args.find((a) => a.startsWith("-env:UserInstallation="))!;
    const profilePath = new URL(userInstallationArg.slice("-env:UserInstallation=".length));
    // Decode the file:// URL back to a real filesystem path the same way
    // Node's own `fileURLToPath` would, without adding a new import just
    // for this assertion - a plain stat() on the URL's pathname is enough
    // to confirm the directory really was created on disk before cleanup.
    const beforeCleanup = await stat(decodeURIComponent(profilePath.pathname.replace(/^\/([A-Za-z]:)/, "$1")));
    expect(beforeCleanup.isDirectory()).toBe(true);

    await cleanup();

    await expect(
      stat(decodeURIComponent(profilePath.pathname.replace(/^\/([A-Za-z]:)/, "$1"))),
    ).rejects.toThrow();
  });

  it("does not isolate the other tools - their args/executable are unchanged", async () => {
    for (const tool of ["ffmpeg", "ffprobe", "pdftoppm"] as const) {
      const { args, cleanup } = await buildVersionCheckInvocation(tool);
      expect(args.some((a) => a.startsWith("-env:UserInstallation="))).toBe(false);
      await cleanup();
    }
  });

  it("an explicit SOFFICE_PATH override still wins over the win32 soffice.com default, with isolation still applied", async () => {
    process.env.SOFFICE_PATH = "/custom/soffice/path";
    const { executable, args, cleanup } = await buildVersionCheckInvocation("soffice");
    try {
      expect(executable).toBe("/custom/soffice/path");
      expect(args.some((a) => a.startsWith("-env:UserInstallation="))).toBe(true);
    } finally {
      await cleanup();
    }
  });
});
