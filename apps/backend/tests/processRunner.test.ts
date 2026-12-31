import { describe, expect, it } from "vitest";
import {
  runProcess,
  createBoundedCollector,
  ProcessSpawnError,
  ProcessTimeoutError,
  ProcessAbortedError,
} from "../src/lib/process/processRunner";

/**
 * TASK 15B.1. Exercises processRunner.ts exclusively against small,
 * deterministic child processes spawned from `process.execPath` (the
 * same Node binary already running this test) - never against
 * ffmpeg/ffprobe/soffice. This file must pass with none of those
 * installed, on BOTH Linux and native Windows - see each test's own
 * comment for the platform differences that matter.
 */

const NODE = process.execPath;
const WIN32 = process.platform === "win32";

/** Polls until `pid` no longer exists (via the cross-platform
 * `process.kill(pid, 0)` existence probe - Node implements signal 0 as a
 * liveness check without actually delivering anything, on both POSIX and
 * Windows), or gives up after `maxWaitMs`. Used to independently confirm
 * that a process this module says it "terminated" has ACTUALLY exited at
 * the OS level, rather than only trusting this module's own internal
 * bookkeeping - added after a real Windows test run showed that
 * Windows's termination semantics differ enough from POSIX's that
 * internal bookkeeping alone was not a reliable cross-platform signal. */
async function waitUntilProcessGone(pid: number, maxWaitMs = 2000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true; // ESRCH (POSIX) / equivalent (Windows) - process is gone.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

describe("runProcess", () => {
  it("resolves with exitCode 0 for a successful process", async () => {
    const result = await runProcess({
      executable: NODE,
      args: ["-e", "process.exit(0)"],
    });
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
  });

  it("resolves (not rejects) with the real exit code for a non-zero exit", async () => {
    const result = await runProcess({
      executable: NODE,
      args: ["-e", "process.exit(3)"],
    });
    expect(result.exitCode).toBe(3);
  });

  it("rejects with ProcessSpawnError for a missing executable", async () => {
    await expect(
      runProcess({ executable: "definitely-not-a-real-binary-xyz123", args: [] }),
    ).rejects.toBeInstanceOf(ProcessSpawnError);
  });

  it("does not leave a hanging Promise after a spawn failure", async () => {
    // Regression-shaped: a buggy implementation could forget to settle
    // the Promise on the 'error' event, hanging forever. If this test
    // times out, that is the defect being caught.
    await expect(
      runProcess({ executable: "definitely-not-a-real-binary-xyz123", args: [] }),
    ).rejects.toBeInstanceOf(ProcessSpawnError);
  }, 2000);

  it("passes arguments containing spaces and shell-special characters through verbatim, with no shell interpretation", async () => {
    const trickyArgs = [
      "hello world",
      "$(echo pwned)",
      "`echo pwned`",
      "a;b",
      "a&&b",
      "a|b",
      'a"b',
      "a'b",
      "a\\b",
    ];
    const result = await runProcess({
      executable: NODE,
      args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...trickyArgs],
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual(trickyArgs);
  });

  it("rejects with ProcessTimeoutError when the process does not exit in time", async () => {
    const result = runProcess({
      executable: NODE,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 200,
      gracePeriodMs: 200,
    });
    await expect(result).rejects.toBeInstanceOf(ProcessTimeoutError);
  });

  it("actually terminates the underlying OS process after a timeout (cross-platform guarantee)", async () => {
    // This is the guarantee that holds on EVERY platform: whatever
    // happened internally (graceful request, immediate forceful kill, or
    // an escalation in between), the real OS process is independently
    // confirmed gone afterward - verified via `process.kill(pid, 0)`
    // rather than this module's own `killEscalated`/message bookkeeping.
    let pid: number | undefined;
    try {
      await runProcess({
        executable: NODE,
        args: ["-e", "setInterval(() => {}, 1000)"],
        timeoutMs: 150,
        gracePeriodMs: 150,
      });
      throw new Error("expected runProcess to reject");
    } catch (err) {
      expect(err).toBeInstanceOf(ProcessTimeoutError);
      pid = (err as ProcessTimeoutError).partialResult.pid;
    }
    expect(pid).toBeTypeOf("number");
    expect(await waitUntilProcessGone(pid as number)).toBe(true);
  });

  // POSIX-only: a POSIX process can install a SIGTERM handler and ignore
  // it, which is exactly what exercises this module's grace-period ->
  // SIGKILL escalation path. Windows has NO equivalent scenario reachable
  // from Node: `ChildProcess.kill()` on Windows always calls
  // TerminateProcess immediately regardless of the signal argument (Node's
  // own documented behavior - "on Windows, where POSIX signals do not
  // exist, the signal argument will be ignored... the process will be
  // killed forcefully and abruptly"), so there is no graceful request a
  // Windows process could ignore in the first place, and this module's
  // "escalate after a grace period" branch is simply never reached there -
  // the process is already gone after the FIRST termination call. This
  // is exactly what a real Windows `vitest` run surfaced: the test
  // originally asserted the "forcefully" escalation wording
  // unconditionally and failed on Windows because `killEscalated` was
  // correctly `false` (no escalation ever happened, because none was
  // needed) - that was a test-correctness defect, not a production bug.
  // The cross-platform guarantee Windows DOES get is the test above:
  // the process is confirmed gone, immediately, by the first call.
  it.skipIf(WIN32)(
    "escalates to a forceful kill when a POSIX process ignores graceful termination",
    async () => {
      let error: unknown;
      try {
        await runProcess({
          executable: NODE,
          args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
          timeoutMs: 150,
          gracePeriodMs: 150,
        });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ProcessTimeoutError);
      expect((error as ProcessTimeoutError).message).toContain("forcefully");
      const pid = (error as ProcessTimeoutError).partialResult.pid;
      expect(pid).toBeTypeOf("number");
      expect(await waitUntilProcessGone(pid as number)).toBe(true);
    },
    5000,
  );

  it("rejects with ProcessAbortedError when the caller's AbortSignal fires", async () => {
    const controller = new AbortController();
    const resultPromise = runProcess({
      executable: NODE,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 10_000,
      gracePeriodMs: 200,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    await expect(resultPromise).rejects.toBeInstanceOf(ProcessAbortedError);
  });

  it("bounds captured stderr end-to-end and reports truncation, keeping the most recent output", async () => {
    // End-to-end sanity check against a REAL child process - not fully
    // deterministic about exact OS `data`-event chunk boundaries (see the
    // dedicated `createBoundedCollector` unit tests below for the
    // deterministic regression coverage), but must hold regardless of how
    // the OS happens to chunk the output, on every platform.
    const script =
      "for (let i = 0; i < 50; i++) { process.stderr.write('LINE_' + i + '_'.repeat(50) + '\\n'); }";
    const result = await runProcess({
      executable: NODE,
      args: ["-e", script],
      maxOutputBytes: 500,
    });
    expect(result.stderrTruncated).toBe(true);
    expect(result.stderr.length).toBeLessThanOrEqual(500);
    expect(result.stderr).toContain("LINE_49");
    expect(result.stderr).not.toContain("LINE_0_");
  });

  it("does not truncate output under the configured cap", async () => {
    const result = await runProcess({
      executable: NODE,
      args: ["-e", "process.stdout.write('short output')"],
      maxOutputBytes: 1000,
    });
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stdout).toBe("short output");
  });
});

/**
 * REGRESSION (Failure C from the first real Windows test run):
 * `createBoundedCollector` previously only evicted a front chunk WHOLESALE
 * while iterating, and only trimmed a PARTIAL chunk when exactly one
 * chunk remained - so two or more chunks that were each individually
 * smaller than the excess, but collectively still over the cap, were left
 * completely untrimmed (observed on Windows as 616 bytes retained against
 * a 500-byte cap; see processRunner.ts's own doc comment on the fix).
 * These tests feed `append()` directly with CONTROLLED chunk sizes -
 * deterministic on every platform, not dependent on how the OS happens to
 * group real process output into `data` events.
 */
describe("createBoundedCollector", () => {
  it("never exceeds maxBytes for a single oversized chunk", () => {
    const collector = createBoundedCollector(500);
    collector.append(Buffer.from("x".repeat(3250)));
    expect(collector.getString().length).toBeLessThanOrEqual(500);
    expect(collector.truncated).toBe(true);
  });

  it("never exceeds maxBytes across MULTIPLE chunks that are each individually under the cap but collectively over it (the exact Failure C scenario)", () => {
    const collector = createBoundedCollector(500);
    collector.append(Buffer.from("A".repeat(400)));
    collector.append(Buffer.from("B".repeat(400)));
    // Total appended: 800 bytes, against a 500-byte cap. The buggy
    // version left this completely untrimmed (800 > 500).
    expect(collector.getString().length).toBeLessThanOrEqual(500);
    expect(collector.truncated).toBe(true);
  });

  it("keeps the most recent bytes, never the oldest, when trimming across chunk boundaries", () => {
    const collector = createBoundedCollector(500);
    // 400 + 600 = 1000 total against a 500-byte cap: the first chunk
    // (400 bytes of "A") is small enough to be evicted ENTIRELY, and the
    // second chunk (600 bytes of "B") still has to be partially trimmed
    // down to exactly the cap - this exercises BOTH branches of the fixed
    // algorithm (whole-chunk eviction, then a partial head-trim) in one
    // call, and the correct "most recent 500 bytes" of this exact input
    // contains no "A" at all.
    collector.append(Buffer.from("A".repeat(400)));
    collector.append(Buffer.from("B".repeat(600)));
    const result = collector.getString();
    expect(result.length).toBeLessThanOrEqual(500);
    expect(result).not.toContain("A");
    expect(result).toBe("B".repeat(500));
  });

  it("keeps a partial tail of an older chunk when the most recent N bytes genuinely span a chunk boundary", () => {
    // 400 + 400 = 800 against a 500-byte cap: the mathematically correct
    // "most recent 500 bytes" of this exact input is the LAST 100 bytes
    // of the first chunk plus all 400 bytes of the second - i.e. it is
    // CORRECT for this result to still contain some "A"s, because those
    // bytes genuinely are among the most recent 500 appended. This test
    // exists specifically so a future change doesn't "fix" this case
    // into wrongly evicting the whole first chunk just because it's
    // older - partial-chunk retention is the whole point of the
    // boundary-spanning case in the Failure C bugfix.
    const collector = createBoundedCollector(500);
    collector.append(Buffer.from("A".repeat(400)));
    collector.append(Buffer.from("B".repeat(400)));
    const result = collector.getString();
    expect(result.length).toBe(500);
    expect(result).toBe("A".repeat(100) + "B".repeat(400));
  });

  it("holds the invariant across many small chunks (simulating many rapid writes)", () => {
    const collector = createBoundedCollector(500);
    for (let i = 0; i < 100; i++) {
      collector.append(Buffer.from(`chunk-${i}-`));
      expect(collector.getString().length).toBeLessThanOrEqual(500);
    }
    expect(collector.truncated).toBe(true);
    expect(collector.getString()).toContain("chunk-99-");
  });

  it("does not report truncated when total stays within the cap", () => {
    const collector = createBoundedCollector(500);
    collector.append(Buffer.from("short"));
    expect(collector.truncated).toBe(false);
    expect(collector.getString()).toBe("short");
  });
});
