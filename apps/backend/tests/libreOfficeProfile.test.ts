import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildUserInstallationArg,
  convertPptxToPdf,
  createShortLibreOfficeProfile,
  PROFILE_ROOT_ENV_VAR,
} from "../src/lib/video/libreOfficeConvert";
import {
  runProcess,
  ProcessSpawnError,
  ProcessTimeoutError,
  ProcessAbortedError,
  type RunProcessResult,
} from "../src/lib/process/processRunner";
import {
  LibreOfficeConversionFailedError,
  LibreOfficeTimeoutError,
  MissingLibreOfficeError,
  PdfInvalidError,
  PdfMissingError,
  RasterizationCancelledError,
} from "../src/lib/video/rasterizationErrors";

/**
 * TASK 15B.5B (Windows LibreOffice crash caused by long UserInstallation
 * paths). Focused tests for the short, unique, always-cleaned-up
 * per-conversion LibreOffice profile (`createShortLibreOfficeProfile` and
 * its use inside `convertPptxToPdf`).
 *
 * Module-identity convention (see rasterizePptx.test.ts's header): every
 * production module is imported ONCE, statically; `runProcess` is replaced
 * through a hoisted `vi.mock` factory only; no `vi.resetModules()`.
 *
 * These tests never run a real soffice. They prove the profile lifecycle
 * and argument construction; they do NOT prove the Windows crash is fixed -
 * that requires the real Windows run of the unmodified production path
 * (renderRealVideo.integration.test.ts).
 */

vi.mock("../src/lib/process/processRunner", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/process/processRunner")>(
    "../src/lib/process/processRunner",
  );
  return { ...actual, runProcess: vi.fn(actual.runProcess) };
});

const WIN32 = process.platform === "win32";
const createdDirs: string[] = [];

beforeEach(() => {
  delete process.env[PROFILE_ROOT_ENV_VAR];
});

afterEach(async () => {
  delete process.env[PROFILE_ROOT_ENV_VAR];
  vi.mocked(runProcess).mockReset();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkDir(prefix = "lo-profile-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function runResult(overrides: Partial<RunProcessResult> = {}): RunProcessResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 5,
    pid: 1,
    ...overrides,
  };
}

function partialResult() {
  return { stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, durationMs: 5, pid: undefined };
}

function profileFromArgs(args: string[]): string {
  const arg = args.find((a) => a.startsWith("-env:UserInstallation="));
  if (!arg) throw new Error("no -env:UserInstallation argument was passed to soffice");
  return fileURLToPath(arg.slice("-env:UserInstallation=".length));
}

function outdirFromArgs(args: string[]): string {
  return args[args.indexOf("--outdir") + 1];
}

/** Writes the PDF soffice would have produced, next to the requested outdir. */
async function writePdfLikeSoffice(args: string[], content = "%PDF-1.4\n%test\n"): Promise<void> {
  const pptx = args[args.length - 1];
  await writeFile(path.join(outdirFromArgs(args), `${path.basename(pptx, path.extname(pptx))}.pdf`), content);
}

async function makeConversionFixture(): Promise<{ pptxPath: string; outputDir: string }> {
  const dir = await makeWorkDir();
  const pptxPath = path.join(dir, "deck one.pptx"); // space on purpose
  await writeFile(pptxPath, Buffer.from("PK\x03\x04fake"));
  const outputDir = path.join(dir, "out dir");
  await mkdir(outputDir, { recursive: true });
  return { pptxPath, outputDir };
}

describe("createShortLibreOfficeProfile", () => {
  it("creates an existing, empty <tmp>/lo-XXXXXX/profile directory", async () => {
    const profile = await createShortLibreOfficeProfile();
    try {
      expect(path.basename(profile.profileDir)).toBe("profile");
      const root = path.dirname(profile.profileDir);
      expect(path.dirname(root)).toBe(path.resolve(tmpdir()));
      expect(path.basename(root)).toMatch(/^lo-[A-Za-z0-9]{6}$/);
      expect((await stat(profile.profileDir)).isDirectory()).toBe(true);
    } finally {
      await profile.cleanup();
    }
  });

  it("is short: adds only the fixed 'lo-XXXXXX/profile' suffix to the temp directory path", async () => {
    const profile = await createShortLibreOfficeProfile();
    try {
      const suffixLength = path.join("lo-xxxxxx", "profile").length + 1; // + separator
      expect(profile.profileDir.length).toBe(path.resolve(tmpdir()).length + suffixLength);
    } finally {
      await profile.cleanup();
    }
  });

  it("gives every call a unique profile, including many concurrent calls", async () => {
    const profiles = await Promise.all(Array.from({ length: 25 }, () => createShortLibreOfficeProfile()));
    try {
      expect(new Set(profiles.map((p) => p.profileDir)).size).toBe(25);
      for (const p of profiles) expect(await exists(p.profileDir)).toBe(true);
    } finally {
      await Promise.all(profiles.map((p) => p.cleanup()));
    }
  });

  it("cleanup removes the whole throwaway directory, and is safe to call twice", async () => {
    const profile = await createShortLibreOfficeProfile();
    const root = path.dirname(profile.profileDir);
    await writeFile(path.join(profile.profileDir, "registrymodifications.xcu"), "x"); // like soffice would
    await profile.cleanup();
    expect(await exists(root)).toBe(false);
    await expect(profile.cleanup()).resolves.toBeUndefined();
  });

  it(`honors ${PROFILE_ROOT_ENV_VAR} (creating it if missing) instead of os.tmpdir()`, async () => {
    const base = await makeWorkDir();
    const customRoot = path.join(base, "short-root");
    process.env[PROFILE_ROOT_ENV_VAR] = customRoot;
    const profile = await createShortLibreOfficeProfile();
    try {
      expect(path.dirname(path.dirname(profile.profileDir))).toBe(path.resolve(customRoot));
      expect(await exists(profile.profileDir)).toBe(true);
    } finally {
      await profile.cleanup();
    }
  });
});

describe("buildUserInstallationArg with a short profile (path formatting)", () => {
  it("round-trips the short profile path through the file URL on this platform", async () => {
    const profile = await createShortLibreOfficeProfile();
    try {
      const arg = buildUserInstallationArg(profile.profileDir);
      expect(arg.startsWith("-env:UserInstallation=file:///")).toBe(true);
      expect(fileURLToPath(arg.slice("-env:UserInstallation=".length))).toBe(path.resolve(profile.profileDir));
    } finally {
      await profile.cleanup();
    }
  });

  it.runIf(WIN32)("Windows: uses a drive-letter file URL with forward slashes and no backslashes", async () => {
    const profile = await createShortLibreOfficeProfile();
    try {
      const arg = buildUserInstallationArg(profile.profileDir);
      expect(arg).toMatch(/^-env:UserInstallation=file:\/\/\/[A-Za-z]:\//);
      expect(arg).not.toContain("\\");
    } finally {
      await profile.cleanup();
    }
  });

  it.runIf(!WIN32)("Linux: uses an absolute POSIX file URL", async () => {
    const profile = await createShortLibreOfficeProfile();
    try {
      const arg = buildUserInstallationArg(profile.profileDir);
      expect(arg).toMatch(/^-env:UserInstallation=file:\/\/\/[^:]/);
      expect(arg.startsWith(`-env:UserInstallation=file://${path.resolve(profile.profileDir).split(" ").join("%20")}`)).toBe(true);
    } finally {
      await profile.cleanup();
    }
  });
});

describe("convertPptxToPdf - own short profile lifecycle (mocked soffice)", () => {
  it("success: uses a short profile that exists during the run, preserves input/output paths, and removes the profile afterward", async () => {
    const { pptxPath, outputDir } = await makeConversionFixture();
    let seenProfile = "";
    let existedDuringRun = false;
    let seenArgs: string[] = [];
    vi.mocked(runProcess).mockImplementation(async (opts) => {
      seenArgs = opts.args;
      seenProfile = profileFromArgs(opts.args);
      existedDuringRun = await exists(seenProfile);
      await writePdfLikeSoffice(opts.args);
      return runResult();
    });

    const result = await convertPptxToPdf(pptxPath, { outputDir });

    expect(existedDuringRun).toBe(true);
    expect(await exists(path.dirname(seenProfile))).toBe(false);
    expect(path.basename(seenProfile)).toBe("profile");
    expect(path.dirname(path.dirname(seenProfile))).toBe(path.resolve(tmpdir()));
    // Existing input/output behavior is unchanged.
    expect(outdirFromArgs(seenArgs)).toBe(path.resolve(outputDir));
    expect(seenArgs[seenArgs.length - 1]).toBe(path.resolve(pptxPath));
    expect(result.pdfPath).toBe(path.resolve(outputDir, "deck one.pdf"));
    expect(await exists(result.pdfPath)).toBe(true); // outputs are NOT cleaned up
  });

  const failureCases: Array<{
    name: string;
    arrange: (args: string[]) => Promise<RunProcessResult>;
    expected: new (...a: never[]) => Error;
  }> = [
    { name: "non-zero exit", arrange: async () => runResult({ exitCode: 3221226505 }), expected: LibreOfficeConversionFailedError },
    {
      name: "timeout",
      arrange: async () => {
        throw new ProcessTimeoutError("timed out", partialResult(), 1000);
      },
      expected: LibreOfficeTimeoutError,
    },
    {
      name: "spawn failure",
      arrange: async () => {
        throw new ProcessSpawnError("could not start", "soffice");
      },
      expected: MissingLibreOfficeError,
    },
    {
      name: "abort",
      arrange: async () => {
        throw new ProcessAbortedError("aborted", partialResult());
      },
      expected: RasterizationCancelledError,
    },
    { name: "exit 0 but no PDF", arrange: async () => runResult(), expected: PdfMissingError },
    {
      name: "exit 0 but invalid PDF",
      arrange: async (args) => {
        await writePdfLikeSoffice(args, "this is not a pdf");
        return runResult();
      },
      expected: PdfInvalidError,
    },
    {
      name: "unexpected exception",
      arrange: async () => {
        throw new Error("boom");
      },
      expected: LibreOfficeConversionFailedError,
    },
  ];

  for (const failure of failureCases) {
    it(`removes the profile and propagates the mapped error after: ${failure.name}`, async () => {
      const { pptxPath, outputDir } = await makeConversionFixture();
      let profileRoot = "";
      vi.mocked(runProcess).mockImplementation(async (opts) => {
        profileRoot = path.dirname(profileFromArgs(opts.args));
        expect(await exists(profileRoot)).toBe(true);
        return failure.arrange(opts.args);
      });

      await expect(convertPptxToPdf(pptxPath, { outputDir })).rejects.toBeInstanceOf(failure.expected);

      expect(profileRoot).not.toBe("");
      expect(await exists(profileRoot)).toBe(false);
    });
  }

  it("maps a failure to create the profile directory to LibreOfficeConversionFailedError, without launching soffice", async () => {
    const { pptxPath, outputDir } = await makeConversionFixture();
    // A regular FILE as the profile root's parent makes mkdir fail on every platform.
    const blocker = path.join(await makeWorkDir(), "not-a-directory");
    await writeFile(blocker, "x");
    process.env[PROFILE_ROOT_ENV_VAR] = path.join(blocker, "child");

    await expect(convertPptxToPdf(pptxPath, { outputDir })).rejects.toBeInstanceOf(LibreOfficeConversionFailedError);
    expect(vi.mocked(runProcess)).not.toHaveBeenCalled();
  });

  it("runs concurrent conversions with distinct, simultaneously-existing profiles, all cleaned up", async () => {
    const N = 6;
    const fixtures = await Promise.all(Array.from({ length: N }, () => makeConversionFixture()));
    const profileRoots: string[] = [];
    let arrived = 0;
    let release!: () => void;
    const allArrived = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(runProcess).mockImplementation(async (opts) => {
      profileRoots.push(path.dirname(profileFromArgs(opts.args)));
      arrived += 1;
      if (arrived === N) release();
      await allArrived; // barrier: every conversion is in flight at the same time
      await writePdfLikeSoffice(opts.args);
      return runResult();
    });

    await Promise.all(fixtures.map((f) => convertPptxToPdf(f.pptxPath, { outputDir: f.outputDir })));

    expect(new Set(profileRoots).size).toBe(N);
    for (const root of profileRoots) expect(await exists(root)).toBe(false);
  });

  it("never deletes a caller-supplied profileDir and uses it exactly as given", async () => {
    const { pptxPath, outputDir } = await makeConversionFixture();
    const callerProfile = path.join(await makeWorkDir(), "caller-owned-profile");
    await mkdir(callerProfile, { recursive: true });
    await writeFile(path.join(callerProfile, "keep-me.txt"), "x");
    let seenProfile = "";
    vi.mocked(runProcess).mockImplementation(async (opts) => {
      seenProfile = profileFromArgs(opts.args);
      await writePdfLikeSoffice(opts.args);
      return runResult();
    });

    await convertPptxToPdf(pptxPath, { outputDir, profileDir: callerProfile });

    expect(seenProfile).toBe(path.resolve(callerProfile));
    expect(await exists(path.join(callerProfile, "keep-me.txt"))).toBe(true);
  });

  it(`flags an unusually long profile path in server-side diagnostics (using ${PROFILE_ROOT_ENV_VAR}), without rejecting it`, async () => {
    const { pptxPath, outputDir } = await makeConversionFixture();
    const longRoot = path.join(await makeWorkDir(), "x".repeat(90));
    process.env[PROFILE_ROOT_ENV_VAR] = longRoot;
    let profileRoot = "";
    vi.mocked(runProcess).mockImplementation(async (opts) => {
      profileRoot = path.dirname(profileFromArgs(opts.args));
      return runResult({ exitCode: 3221226505 });
    });

    const error = (await convertPptxToPdf(pptxPath, { outputDir }).catch((e: unknown) => e)) as LibreOfficeConversionFailedError;

    expect(error).toBeInstanceOf(LibreOfficeConversionFailedError);
    expect(error.diagnostics).toContain("profile path length:");
    expect(error.diagnostics).toContain(PROFILE_ROOT_ENV_VAR);
    expect(error.message).not.toContain(longRoot); // public message stays path-free
    expect(await exists(profileRoot)).toBe(false);
  });
});
