import path from "node:path";
import { pathToFileURL } from "node:url";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  runProcess,
  ProcessSpawnError,
  ProcessTimeoutError,
  ProcessAbortedError,
  type RunProcessResult,
} from "../process/processRunner";
import {
  MissingLibreOfficeError,
  LibreOfficeTimeoutError,
  LibreOfficeConversionFailedError,
  PdfMissingError,
  PdfInvalidError,
  RasterizationCancelledError,
} from "./rasterizationErrors";

/**
 * TASK 15B.2 (Real PPTX Slide Rasterization). Converts one real .pptx
 * file to PDF using headless LibreOffice, through the Task 15B.1 process
 * runner (never a shell string - see processRunner.ts's own doc comment
 * on why this matters).
 *
 * Deliberately the ONLY presentation-rendering step this module performs:
 * it never lays out or draws a slide itself (that remains the existing
 * pptxgenjs PresentationProvider's job - see
 * providers/presentation/pptxgenjsProvider.ts) - it only asks LibreOffice
 * to re-render an ALREADY-RENDERED .pptx into PDF, exactly mirroring this
 * task's own "no second rendering engine" requirement.
 */

const DEFAULT_SOFFICE_TIMEOUT_MS = 60_000;

const SOFFICE_PATH_ENV_VAR = "SOFFICE_PATH";

/**
 * TASK 15B.5B (Windows LibreOffice Conversion Failure). Exported (like
 * buildUserInstallationArg/buildLibreOfficeArgs below) so this
 * resolution logic has its own focused, platform-independent unit test
 * rather than only being exercised indirectly through a real soffice
 * invocation.
 *
 * Confirmed on real Windows 11 (LibreOffice 26.8.2.2): invoking the
 * bare GUI-subsystem launcher `soffice.exe` directly produces NO
 * captured stdout at all (e.g. `soffice.exe --version` exits 0 with
 * empty stdout), while the console-subsystem launcher LibreOffice ships
 * specifically for scripting, `soffice.com`, exits 0 and correctly
 * produces real stdout for the identical invocation. Defaulting to
 * `soffice.com` on win32 - only when no explicit SOFFICE_PATH override
 * is set; that override always wins, exactly as before - fixes this at
 * the source rather than requiring every Windows operator to discover
 * and set SOFFICE_PATH themselves, and is what makes the diagnostics
 * `convertPptxToPdf` now captures below actually contain real stdout/
 * stderr on Windows by default instead of silently-empty strings.
 * Linux is unaffected: "soffice" there is a single real binary (a shell
 * script wrapper, no GUI/console launcher-stub split at all), so this
 * change is gated strictly to `process.platform === "win32"`.
 */
export function resolveSofficeExecutable(): string {
  const override = process.env[SOFFICE_PATH_ENV_VAR];
  if (override && override.trim().length > 0) {
    return override;
  }
  return process.platform === "win32" ? "soffice.com" : "soffice";
}

/** Optional operator override for the directory under which per-conversion
 * LibreOffice profiles are created (defaults to `os.tmpdir()`). Exists so
 * a machine whose system temp directory is itself unusually long can point
 * profiles at a short directory (e.g. `C:\lo`) without a code change. */
export const PROFILE_ROOT_ENV_VAR = "SOFFICE_PROFILE_ROOT";

/**
 * Advisory only - NEVER used to reject or alter a conversion. Used solely
 * to add a "profile path is long" note to failure diagnostics. Derived
 * from the observed real-Windows results, not from any known LibreOffice
 * limit: profile paths of 44-58 characters converted successfully, while
 * profile paths of 150 characters crashed soffice (exit 0xC0000409) in
 * every layout tested. The true failure threshold is NOT established.
 */
const PROFILE_PATH_ADVISORY_LENGTH = 100;

export interface ShortLibreOfficeProfile {
  /** Absolute path LibreOffice should use as its isolated user profile.
   * Already created (empty), exactly as the previous workspace-based
   * profile was. */
  profileDir: string;
  /** Removes the whole throwaway directory this profile lives in. Never
   * throws (a failure is logged), so calling it from a `finally` can never
   * mask the original conversion error. Safe to call more than once. */
  cleanup: () => Promise<void>;
}

/**
 * TASK 15B.5B (Windows LibreOffice crash). Creates a unique, SHORT,
 * throwaway LibreOffice profile directory: `<tmp>/lo-XXXXXX/profile`,
 * where `<tmp>` is `SOFFICE_PROFILE_ROOT` if set, else `os.tmpdir()`.
 *
 * Why short: on real Windows (LibreOffice 26.8.2.2, native Vitest) the
 * production conversion crashed with exit code 3221226505 (0xC0000409,
 * a native fast-fail inside soffice - no stdout/stderr) whenever the
 * `-env:UserInstallation` profile path was long (150 chars), and succeeded
 * whenever it was short (44-58 chars) - independent of nesting depth, of
 * the PPTX path length, and of the output directory length (diagnostic
 * variants A/F/G/H/I/J/K/L/M, identical PPTX bytes). The previous layout
 * put the profile inside the video workspace
 * (`ai-course-builder-video-<uuid>-xxxxxx/lo-profiles/<uuid>`), which is
 * ~150 chars under a typical Windows temp directory. The underlying
 * LibreOffice defect and its exact threshold are unknown, so no threshold
 * is enforced here; the profile is simply kept as short as the platform
 * temp directory allows. `mkdtemp` makes every call's directory unique and
 * race-free, so concurrent conversions never share a profile.
 */
export async function createShortLibreOfficeProfile(): Promise<ShortLibreOfficeProfile> {
  const override = process.env[PROFILE_ROOT_ENV_VAR];
  const baseDir = override && override.trim().length > 0 ? path.resolve(override) : tmpdir();
  await mkdir(baseDir, { recursive: true });
  const root = await mkdtemp(path.join(baseDir, "lo-"));
  const profileDir = path.join(root, "profile");
  const cleanup = async (): Promise<void> => {
    await rm(root, { recursive: true, force: true }).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[libreOfficeConvert] failed to clean up temporary LibreOffice profile ${root}:`, err);
    });
  };
  try {
    await mkdir(profileDir, { recursive: true });
  } catch (err) {
    await cleanup();
    throw err;
  }
  return { profileDir, cleanup };
}

export interface ConvertPptxToPdfOptions {
  /** OPTIONAL caller-owned profile directory. When omitted (the production
   * default), `convertPptxToPdf` creates its own short, unique, throwaway
   * profile (see `createShortLibreOfficeProfile`) and ALWAYS removes it
   * afterward. When provided, it is used as-is and NEVER deleted - it
   * belongs to the caller. Either way it MUST be unique per concurrent
   * call. */
  profileDir?: string;
  /** Directory the converted .pdf is written into - MUST already exist. */
  outputDir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ConvertPptxToPdfResult {
  /** Absolute path to the produced PDF, inside `outputDir`. */
  pdfPath: string;
}

/**
 * Builds the `-env:UserInstallation=<fileUrl>` argument LibreOffice uses
 * to pick an isolated profile directory instead of the real user's
 * shared one. Exported so this piece of string-building - the part most
 * likely to silently break on Windows (a `C:\...` path needs its
 * backslashes turned into forward slashes and its drive letter kept
 * intact inside the file URL) - has a focused, platform-independent
 * unit test (see rasterizePptx.test.ts) rather than only being exercised
 * indirectly through a real LibreOffice invocation.
 */
export function buildUserInstallationArg(profileDir: string): string {
  const url = pathToFileURL(path.resolve(profileDir));
  return `-env:UserInstallation=${url.toString()}`;
}

/**
 * Builds the full `soffice` argument array for one PPTX -> PDF
 * conversion. Exported for the same "string/array construction deserves
 * its own unit test" reason as `buildUserInstallationArg`.
 */
export function buildLibreOfficeArgs(pptxPath: string, outputDir: string, profileDir: string): string[] {
  return [
    "--headless",
    "--invisible",
    "--nologo",
    "--nofirststartwizard",
    "--norestore",
    buildUserInstallationArg(profileDir),
    "--convert-to",
    "pdf",
    "--outdir",
    path.resolve(outputDir),
    path.resolve(pptxPath),
  ];
}

const PDF_SIGNATURE = Buffer.from("%PDF-", "utf-8");

/** Reads just enough of a file to check it starts with the PDF magic
 * bytes, rather than reading (or trusting the mere existence of) the
 * whole file. */
async function looksLikeNonEmptyPdf(filePath: string): Promise<boolean> {
  const { open } = await import("node:fs/promises");
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    if (info.size < PDF_SIGNATURE.length) return false;
    const buffer = Buffer.alloc(PDF_SIGNATURE.length);
    await handle.read(buffer, 0, PDF_SIGNATURE.length, 0);
    return buffer.equals(PDF_SIGNATURE);
  } finally {
    await handle.close();
  }
}

/**
 * TASK 15B.5B (Windows LibreOffice Conversion Failure). Builds a
 * server-side-only diagnostic string from a completed soffice
 * invocation - mirrors assembleMp4.ts's own `summarizeFfmpegFailure`
 * exactly (executable, exit code/signal, stdout/stderr tails, full
 * argument list). Every `RasterizationError` subclass's own `message`
 * stays a short, fixed, caller-safe string (per rasterizationErrors.ts's
 * own explicit convention) - this string is passed only as that error's
 * separate `diagnostics` field, never as `message`, so it is never
 * forwarded to an end user/HTTP response even though it may contain raw
 * filesystem paths.
 */
function summarizeSofficeInvocation(
  result: RunProcessResult,
  executable: string,
  args: string[],
  profileDir: string,
): string {
  const stdoutTail = result.stdout.trim().length > 0 ? result.stdout.trim() : "(empty)";
  const stderrTail = result.stderr.trim().length > 0 ? result.stderr.trim() : "(empty)";
  const profilePathLength = path.resolve(profileDir).length;
  return [
    `executable: ${executable}`,
    `exit code: ${result.exitCode}${result.signal ? ` (signal ${result.signal})` : ""}`,
    `stdout${result.stdoutTruncated ? " (truncated, showing tail)" : ""}: ${stdoutTail}`,
    `stderr${result.stderrTruncated ? " (truncated, showing tail)" : ""}: ${stderrTail}`,
    `profile path length: ${profilePathLength}${
      profilePathLength > PROFILE_PATH_ADVISORY_LENGTH
        ? ` (long - soffice crashed with 0xC0000409 on real Windows with 150-char profile paths; consider setting ${PROFILE_ROOT_ENV_VAR} to a short directory)`
        : ""
    }`,
    `args: ${args.join(" ")}`,
  ].join("\n");
}

/**
 * Converts `pptxPath` to a PDF inside `options.outputDir`, using an
 * isolated LibreOffice profile. Throws one of this module's
 * `RasterizationError` subclasses on every failure mode this task names
 * (missing soffice, timeout, non-zero exit, no PDF produced, an empty/
 * invalid PDF) - never a raw `ProcessSpawnError`/`ProcessTimeoutError`
 * from processRunner.ts, so a caller only needs to handle one error
 * family across the whole rasterization pipeline (see rasterizePptx.ts).
 *
 * Profile ownership (TASK 15B.5B, Windows LibreOffice crash): unless the
 * caller supplies `options.profileDir` (caller-owned, used as-is, never
 * deleted), this function creates its OWN short, unique profile
 * (`createShortLibreOfficeProfile`) and removes it in a `finally` on every
 * path - success, non-zero exit, timeout, abort, spawn failure, missing or
 * invalid PDF, or any unexpected exception. Cleanup never throws, so it
 * cannot mask the original error. `outputDir` and the PDF location are
 * unchanged and remain caller-owned.
 */
export async function convertPptxToPdf(
  pptxPath: string,
  options: ConvertPptxToPdfOptions,
): Promise<ConvertPptxToPdfResult> {
  if (options.profileDir !== undefined) {
    return convertWithProfile(pptxPath, options, options.profileDir);
  }
  let profile: ShortLibreOfficeProfile;
  try {
    profile = await createShortLibreOfficeProfile();
  } catch (err) {
    throw new LibreOfficeConversionFailedError(
      `could not create a temporary LibreOffice profile directory: ${(err as Error).message}`,
      err,
    );
  }
  try {
    return await convertWithProfile(pptxPath, options, profile.profileDir);
  } finally {
    await profile.cleanup();
  }
}

async function convertWithProfile(
  pptxPath: string,
  options: ConvertPptxToPdfOptions,
  profileDir: string,
): Promise<ConvertPptxToPdfResult> {
  const executable = resolveSofficeExecutable();
  const args = buildLibreOfficeArgs(pptxPath, options.outputDir, profileDir);
  let result: RunProcessResult;
  try {
    result = await runProcess({
      executable,
      args,
      timeoutMs: options.timeoutMs ?? DEFAULT_SOFFICE_TIMEOUT_MS,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof ProcessSpawnError) {
      throw new MissingLibreOfficeError(`soffice could not be launched: ${err.message}`, err);
    }
    if (err instanceof ProcessTimeoutError) {
      throw new LibreOfficeTimeoutError(`soffice timed out: ${err.message}`, err);
    }
    if (err instanceof ProcessAbortedError) {
      throw new RasterizationCancelledError("soffice conversion was cancelled.", err);
    }
    throw new LibreOfficeConversionFailedError(`soffice failed: ${(err as Error).message}`, err);
  }

  // TASK 15B.5B (Windows LibreOffice Conversion Failure): `runProcess`
  // never throws on a non-zero exit code by design (interpreting it is
  // the caller's job - see processRunner.ts's own doc comment) -
  // previously this function never checked it at all, so a soffice
  // invocation that genuinely failed (non-zero exit) was indistinguishable
  // from one that exited 0 but silently produced nothing: both surfaced
  // only as a contentless PdfMissingError. Checked explicitly now, with
  // full diagnostics, mirroring assembleMp4.ts's own exit-code check.
  if (result.exitCode !== 0) {
    throw new LibreOfficeConversionFailedError(summarizeSofficeInvocation(result, executable, args, profileDir));
  }

  // soffice's --convert-to names its output after the INPUT file's own
  // basename (never something this module chooses), so the expected
  // path is fully deterministic from pptxPath + outputDir alone.
  const expectedPdfName = `${path.basename(pptxPath, path.extname(pptxPath))}.pdf`;
  const pdfPath = path.resolve(options.outputDir, expectedPdfName);

  let exists = true;
  try {
    const info = await stat(pdfPath);
    exists = info.size > 0;
  } catch {
    exists = false;
  }
  if (!exists) {
    // TASK 15B.5B: this is the exact failure mode reported on real
    // Windows (LibreOffice 26.8.2.2) - soffice exits 0 (no exception
    // above, no non-zero-exit throw above either) yet produces no PDF
    // at the expected, fully-deterministic path. Previously this error's
    // only content was that expected path; now it also carries the real
    // exit code and the real stdout/stderr soffice itself produced,
    // which is what actually distinguishes the several different real
    // causes this symptom can have (e.g. a lingering/contending soffice
    // instance, a launcher stub that doesn't forward output, a profile
    // initialization problem) - never guessed at here, left to whoever
    // reads these (server-side-only - see RasterizationError's own doc
    // comment) diagnostics.
    throw new PdfMissingError(
      `${summarizeSofficeInvocation(result, executable, args, profileDir)}\nexpected output: ${pdfPath}`,
    );
  }
  // LibreOffice's own exit code is not a reliable invalid-input signal:
  // it has been observed to exit 0 and silently produce a PDF from a
  // completely non-presentation, non-OOXML file (e.g. treating a plain
  // text file as a Writer document) rather than failing. The PDF
  // signature check below, plus rasterizePptx.ts's slide-count
  // validation against the PDF's actual page count, are what actually
  // catch that case - exit code alone cannot.
  if (!(await looksLikeNonEmptyPdf(pdfPath))) {
    throw new PdfInvalidError(
      `${summarizeSofficeInvocation(result, executable, args, profileDir)}\nfile checked: ${pdfPath}`,
    );
  }
  return { pdfPath };
}
