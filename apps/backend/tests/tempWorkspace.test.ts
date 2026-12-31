import { describe, expect, it } from "vitest";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withTempWorkspace, WorkspacePathEscapeError } from "../src/lib/video/tempWorkspace";

/**
 * TASK 15B.1. Uses REAL filesystem operations (no fs mocking) against the
 * real OS temp directory, per this task's own instruction that temp-
 * workspace tests must exercise actual OS facilities, not only mocks.
 */

describe("withTempWorkspace", () => {
  it("creates a workspace directory that exists while the callback runs", async () => {
    let observedRoot = "";
    await withTempWorkspace(async (workspace) => {
      observedRoot = workspace.root;
      await expect(access(workspace.root)).resolves.toBeUndefined();
    });
    // And removed again after the callback returns.
    await expect(access(observedRoot)).rejects.toThrow();
  });

  it("gives two concurrent calls different, non-colliding directories", async () => {
    const roots: string[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        withTempWorkspace(async (workspace) => {
          roots.push(workspace.root);
          await writeFile(workspace.resolve(`file-${n}.txt`), `content-${n}`);
          // Give the other concurrent calls a chance to run too, so this
          // actually tests overlap rather than accidental serialization.
          await new Promise((r) => setTimeout(r, 20));
          const content = await readFile(workspace.resolve(`file-${n}.txt`), "utf-8");
          expect(content).toBe(`content-${n}`);
        }),
      ),
    );
    expect(new Set(roots).size).toBe(3);
  });

  it("allows writing and reading nested files inside the workspace", async () => {
    await withTempWorkspace(async (workspace) => {
      const nestedDir = workspace.resolve("slides");
      await mkdir(nestedDir, { recursive: true });
      const filePath = path.join(nestedDir, "slide-1.png");
      await writeFile(filePath, "fake-png-bytes");
      const content = await readFile(filePath, "utf-8");
      expect(content).toBe("fake-png-bytes");
    });
  });

  it("cleans up the workspace after the callback completes successfully", async () => {
    let root = "";
    await withTempWorkspace(async (workspace) => {
      root = workspace.root;
    });
    await expect(access(root)).rejects.toThrow();
  });

  it("cleans up the workspace even when the callback throws", async () => {
    let root = "";
    await expect(
      withTempWorkspace(async (workspace) => {
        root = workspace.root;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(access(root)).rejects.toThrow();
  });

  it("cleans up the workspace when the callback's operation times out (rejects)", async () => {
    // Simulates composing withTempWorkspace with processRunner's own
    // timeout behavior: the inner operation rejects (as a
    // ProcessTimeoutError would), and cleanup must still happen.
    let root = "";
    await expect(
      withTempWorkspace(async (workspace) => {
        root = workspace.root;
        return Promise.reject(new Error("simulated timeout"));
      }),
    ).rejects.toThrow("simulated timeout");
    await expect(access(root)).rejects.toThrow();
  });

  it("rejects a path that would escape the workspace via '..'", async () => {
    await withTempWorkspace(async (workspace) => {
      expect(() => workspace.resolve("../escape.txt")).toThrow(WorkspacePathEscapeError);
      expect(() => workspace.resolve("nested/../../escape.txt")).toThrow(WorkspacePathEscapeError);
    });
  });

  it("rejects an absolute path that resolves outside the workspace", async () => {
    await withTempWorkspace(async (workspace) => {
      expect(() => workspace.resolve("/etc/passwd")).toThrow(WorkspacePathEscapeError);
    });
  });

  it("allows a path that merely shares a string prefix with the root to be rejected, not accidentally accepted", async () => {
    await withTempWorkspace(async (workspace) => {
      // workspace.root + "-evil" is NOT inside workspace.root, even though
      // it shares a string prefix - resolving ".." out and back into a
      // sibling directory with a similar name must still be rejected.
      const siblingAttempt = `${workspace.root}-evil/file.txt`;
      expect(() => workspace.resolve(path.relative(workspace.root, siblingAttempt))).toThrow(
        WorkspacePathEscapeError,
      );
    });
  });

  it("does not remove unrelated directories outside the workspace", async () => {
    const canaryDir = path.join(os.tmpdir(), "unrelated-canary-dir-that-should-survive");
    await mkdir(canaryDir, { recursive: true });
    await writeFile(path.join(canaryDir, "canary.txt"), "still here");
    try {
      await withTempWorkspace(async (workspace) => {
        await writeFile(workspace.resolve("own-file.txt"), "own content");
      });
      await expect(access(path.join(canaryDir, "canary.txt"))).resolves.toBeUndefined();
    } finally {
      await rm(canaryDir, { recursive: true, force: true });
    }
  });
});
