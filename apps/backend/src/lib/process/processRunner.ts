import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

/**
 * TASK 15B.1 (Real Video Rendering Prerequisites). Small, reusable
 * external-process execution utility, built so Task 15B.2 (LibreOffice
 * rasterization), 15B.3 (ffprobe-based validation), and 15B.4 (FFmpeg
 * encoding) can all invoke system binaries through ONE safe, tested
 * primitive rather than each hand-rolling `spawn`/timeout/cleanup logic.
 *
 * Deliberately NOT built on `child_process.exec` or any shell string -
 * every caller passes an explicit executable path/name plus an argument
 * ARRAY, so nothing here ever interpolates untrusted content (a lesson
 * title, a script excerpt, a slide path) into a shell command line. This
 * is the single most important security property of this module and is
 * exercised by this module's own test suite (args containing spaces,
 * quotes, `;`, `$()`, backticks, etc. - see processRunner.test.ts).
 *
 * This module intentionally does NOT depend on ffmpeg/ffprobe/soffice
 * being installed - its own tests exercise it exclusively against small,
 * deterministic Node-spawned helper scripts (see processRunner.test.ts),
 * so `npx vitest run` for this file never requires real video tooling.
 */

/** Default caps, chosen to comfortably hold a diagnostic ffmpeg/ffprobe
 * stderr tail without ever letting a runaway/misbehaving process grow
 * this process's own memory unbounded - see `boundedCollector` below for
 * how the limit is enforced (oldest bytes are dropped, not newest, so the
 * MOST RECENT output - the actual error - survives truncation). */
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000; // 1 MB per stream
const DEFAULT_TIMEOUT_MS = 30_000;
/** How long to wait after a graceful termination request (SIGTERM, or its
 * Windows equivalent) before escalating to a forceful kill (SIGKILL / a
 * Windows hard terminate). */
const DEFAULT_GRACE_PERIOD_MS = 3_000;

export interface RunProcessOptions {
  /** Executable name or path - resolved via PATH exactly like a shell
   * would, but NEVER through a shell (see module doc comment). */
  executable: string;
  /** Argument array - each element is passed to the OS as one argv entry,
   * verbatim, with no shell-quoting/escaping/interpretation of any kind.
   * This is what makes shell injection structurally impossible here: there
   * is no shell to inject into. */
  args: string[];
  cwd?: string;
  /** Extra environment variables merged over (not replacing) the current
   * process's environment, mirroring `child_process.spawn`'s own default
   * behavior of inheriting `process.env` when `env` is provided alongside
   * it rather than instead of it. */
  env?: Record<string, string>;
  /** Milliseconds before the process is considered hung and termination
   * begins. Default 30s - callers rendering real video (Task 15B.4) are
   * expected to pass a much larger, render-size-aware value; this
   * default exists only so a caller that forgets to set one fails fast
   * rather than hanging a test/worker tick forever. */
  timeoutMs?: number;
  /** Milliseconds to wait after a graceful termination signal before
   * escalating to a forceful kill. Default 3s. */
  gracePeriodMs?: number;
  /** External cancellation, independent of the timeout above - e.g. a
   * caller that wants to cancel a render when its own job is cancelled.
   * Follows the same terminate-then-escalate sequence as a timeout. */
  signal?: AbortSignal;
  /** Maximum bytes retained per stream (stdout/stderr independently).
   * Default 1 MB. When exceeded, the OLDEST captured bytes are dropped
   * first, so the retained text is always the most recent "tail" of
   * output - the part most likely to contain the actual error. */
  maxOutputBytes?: number;
}

export interface RunProcessResult {
  exitCode: number | null;
  /** POSIX signal that ended the process, if any (always null on a normal
   * exit, and always null on Windows - Node cannot report a Windows exit
   * as a POSIX signal name). */
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  /** The OS process id Node assigned to the spawned process, if spawn
   * succeeded. Exposed so a caller/test can independently verify the
   * process has actually exited after a timeout/abort (e.g. via
   * `process.kill(pid, 0)`'s existence probe) rather than only trusting
   * this module's own bookkeeping - see processRunner.test.ts's "actually
   * terminates the underlying process" test, added after a real-Windows
   * test run surfaced that this module's internal escalation bookkeeping
   * alone was not being verified against real OS process state. */
  pid: number | undefined;
}

/** Thrown when the OS could not even start the process - wrong path,
 * `ENOENT` (binary not found), permission denied, etc. Distinguished from
 * a non-zero exit code (which is a normal, resolved `RunProcessResult` -
 * whether a given exit code means "failure" is the caller's business, not
 * this module's) and from a timeout (see `ProcessTimeoutError` below). */
export class ProcessSpawnError extends Error {
  constructor(
    message: string,
    public readonly executable: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ProcessSpawnError";
  }
}

/** Thrown when the process did not exit within `timeoutMs` and had to be
 * terminated. Carries whatever output was captured before termination so
 * a caller can still report a useful diagnostic (e.g. "ffmpeg timed out
 * after 30s; last stderr: ..."). */
export class ProcessTimeoutError extends Error {
  constructor(
    message: string,
    public readonly partialResult: Omit<RunProcessResult, "exitCode" | "signal">,
    public readonly timeoutMs: number,
  ) {
    super(message);
    this.name = "ProcessTimeoutError";
  }
}

/** Thrown when the caller's own `AbortSignal` was aborted before the
 * process exited naturally. Mirrors `ProcessTimeoutError`'s shape. */
export class ProcessAbortedError extends Error {
  constructor(
    message: string,
    public readonly partialResult: Omit<RunProcessResult, "exitCode" | "signal">,
  ) {
    super(message);
    this.name = "ProcessAbortedError";
  }
}

/**
 * Retains at most `maxBytes` of appended text, always keeping the most
 * RECENT bytes (dropping/trimming from the front, never the back) once
 * the cap is exceeded - a long-running ffmpeg process's most useful
 * diagnostic text is almost always near the end of its stderr, not the
 * beginning.
 *
 * BUGFIX (found by a real Windows `vitest` run, not in this module's
 * original Linux-sandbox testing): the first version of this function's
 * eviction loop only evicted a front chunk WHOLESALE, and only trimmed a
 * partial chunk when EXACTLY ONE chunk remained. That left a real gap:
 * with two or more chunks each individually smaller than the excess but
 * collectively still over the cap (e.g. two 400-byte chunks against a
 * 500-byte cap - removing the first wholesale isn't enough on its own,
 * but the "single chunk left" partial-trim branch never ran because two
 * chunks remained), NOTHING got trimmed and the cap was silently
 * exceeded. This depends on exactly how the OS groups writes into
 * `data` events, which is why it reproduced on native Windows (different
 * pipe-buffering/scheduling than the original Linux sandbox run) without
 * reproducing there. Fixed below with a single, uniform algorithm - track
 * the exact byte `excess` over the cap and repeatedly either evict a
 * whole front chunk (when it's entirely within the excess) or partially
 * trim just its head (keeping its tail), until no excess remains. This
 * leaves `totalLength <= maxBytes` as an exact invariant after every
 * `append` call, regardless of how many chunks or what sizes `data`
 * events happen to arrive in - see processRunner.test.ts's
 * `createBoundedCollector` unit tests, which exercise this directly with
 * controlled chunk sizes rather than relying on real OS pipe chunking.
 *
 * Known, accepted limitation (not fixed here - out of scope for a
 * diagnostic-only tail buffer): trimming can land mid-UTF-8-codepoint if
 * multi-byte characters straddle the cut point, which can produce a
 * single stray replacement character at the start of the decoded string.
 * This is cosmetic only (diagnostic ffmpeg/ffprobe stderr is
 * overwhelmingly ASCII) and does not affect the byte-count guarantee
 * above.
 */
export function createBoundedCollector(maxBytes: number) {
  const chunks: Buffer[] = [];
  let totalLength = 0;
  let truncated = false;

  function append(chunk: Buffer): void {
    chunks.push(chunk);
    totalLength += chunk.length;
    if (totalLength <= maxBytes) {
      return;
    }
    truncated = true;
    let excess = totalLength - maxBytes;
    while (excess > 0 && chunks.length > 0) {
      const front = chunks[0];
      if (front.length <= excess) {
        // The whole front chunk is within the excess - evict it entirely
        // and continue; there may still be more excess to remove from
        // the next chunk.
        chunks.shift();
        totalLength -= front.length;
        excess -= front.length;
      } else {
        // Only part of the front chunk needs to go - trim its head,
        // keep its tail (the most recent bytes of this chunk).
        chunks[0] = front.subarray(excess);
        totalLength -= excess;
        excess = 0;
      }
    }
  }

  function getString(): string {
    return Buffer.concat(chunks, totalLength).toString("utf-8");
  }

  return {
    append,
    getString,
    get truncated() {
      return truncated;
    },
  };
}

/**
 * Best-effort termination of `child` and (where the platform allows it)
 * its descendants. This is DELIBERATELY documented as best-effort, not
 * guaranteed - see the module/task doc comments:
 *
 * - On POSIX, the child is spawned detached in its own process group
 *   (see `runProcess` below), so `process.kill(-pid, signal)` (the
 *   negative-pid convention) signals the WHOLE process group in one
 *   call - this covers a direct child that execs a shell wrapper or
 *   forks helpers without needing a third-party tree-kill dependency.
 * - On Windows there is no process-group equivalent reachable from
 *   Node's own API. `child.kill()` terminates only the immediate
 *   process; a program that spawns its own descendants (LibreOffice's
 *   `soffice` launcher is a documented example - it can start a second
 *   `soffice.bin` process) may leave orphans. As a best-effort
 *   improvement that adds no new dependency, this also shells out to the
 *   OS-builtin `taskkill /PID <pid> /T /F` on Windows, which DOES walk
 *   the process tree - but `taskkill` has its own documented race (it
 *   enumerates children at the moment it runs, so a process spawned a
 *   moment later can still be missed), so this is still not a guarantee.
 *   Callers must not assume every descendant is always gone after this
 *   returns; this is explicitly called out again in docs/video-generation.md.
 */
function terminateProcessTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform === "win32") {
    if (signal === "SIGKILL" && child.pid) {
      try {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        }).on("error", () => {
          // taskkill itself failed to start - fall through to the plain
          // child.kill() below, which still terminates the direct child.
        });
      } catch {
        // Ignore - best-effort only.
      }
    }
    child.kill();
    return;
  }
  try {
    if (child.pid) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Process group signal failed (e.g. already exited, or this process
    // lacks permission) - fall back to signaling the direct child only.
  }
  child.kill(signal);
}

/**
 * Runs `executable` with `args` and resolves once it exits normally (any
 * exit code - interpreting the exit code is the caller's job). Rejects
 * with `ProcessSpawnError` if the OS could not start the process,
 * `ProcessTimeoutError` if it did not exit within `timeoutMs`, or
 * `ProcessAbortedError` if the caller's `signal` was aborted first.
 *
 * Never uses a shell (`exec`, `shell: true`) - see module doc comment.
 */
export function runProcess(options: RunProcessOptions): Promise<RunProcessResult> {
  const {
    executable,
    args,
    cwd,
    env,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    gracePeriodMs = DEFAULT_GRACE_PERIOD_MS,
    signal,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  } = options;

  return new Promise<RunProcessResult>((resolve, reject) => {
    const startedAt = Date.now();
    const stdout = createBoundedCollector(maxOutputBytes);
    const stderr = createBoundedCollector(maxOutputBytes);

    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;

    function clearTimers(): void {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      if (abortListener && signal) signal.removeEventListener("abort", abortListener);
    }

    function currentPartial(): Omit<RunProcessResult, "exitCode" | "signal"> {
      return {
        stdout: stdout.getString(),
        stderr: stderr.getString(),
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        durationMs: Date.now() - startedAt,
        pid: child?.pid,
      };
    }

    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(new ProcessSpawnError(`Failed to start "${executable}": ${(err as Error).message}`, executable, { cause: err }));
      return;
    }

    let killEscalated = false;
    let terminationReason: "timeout" | "abort" | undefined;

    function beginTermination(reason: "timeout" | "abort"): void {
      if (settled) return;
      terminationReason = reason;
      terminateProcessTree(child, "SIGTERM");
      graceTimer = setTimeout(() => {
        if (settled) return;
        killEscalated = true;
        terminateProcessTree(child, "SIGKILL");
      }, gracePeriodMs);
    }

    timeoutTimer = setTimeout(() => beginTermination("timeout"), timeoutMs);

    if (signal) {
      if (signal.aborted) {
        queueMicrotask(() => beginTermination("abort"));
      } else {
        abortListener = () => beginTermination("abort");
        signal.addEventListener("abort", abortListener);
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => stdout.append(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.append(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(new ProcessSpawnError(`Failed to start "${executable}": ${err.message}`, executable, { cause: err }));
    });

    child.on("close", (exitCode, closeSignal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (terminationReason === "timeout") {
        reject(
          new ProcessTimeoutError(
            `Process "${executable}" did not exit within ${timeoutMs}ms and was terminated${killEscalated ? " (forcefully, after the grace period elapsed)" : ""}.`,
            currentPartial(),
            timeoutMs,
          ),
        );
        return;
      }
      if (terminationReason === "abort") {
        reject(new ProcessAbortedError(`Process "${executable}" was aborted.`, currentPartial()));
        return;
      }
      resolve({
        exitCode,
        signal: closeSignal,
        ...currentPartial(),
      });
    });
  });
}
