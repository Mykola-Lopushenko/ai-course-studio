import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * TASK 15B.1 (Real Video Rendering Prerequisites). Reusable isolated
 * temporary-workspace lifecycle for Task 15B.2/15B.4's rendering steps
 * (rasterized slide PNGs, intermediate PDFs, the assembled MP4 before it
 * is handed to storage - see lib/storage/LocalFilesystemStorageAdapter.ts's
 * new `putFile`). Every render gets its OWN directory, created fresh and
 * guaranteed to be removed afterward (success, failure, timeout, or
 * cancellation - see `withTempWorkspace` below), so two concurrent
 * renders can never collide or interfere with each other's intermediate
 * files, and a crashed/killed render never leaves a permanent orphan
 * directory as long as the process that created it is still alive to run
 * the `finally` block (a process-level crash is a separate, pre-existing,
 * out-of-scope concern - see docs/video-generation.md's "known gaps").
 */

export interface VideoWorkspace {
  /** Absolute path to this workspace's root directory. */
  readonly root: string;
  /**
   * Resolves `relativePath` against `root`, rejecting any path that
   * would escape it - the ONLY sanctioned way to build a path inside the
   * workspace. Rejects `..` segments and absolute paths that resolve
   * outside root; the workspace directory is always freshly created and
   * empty, so nothing inside it can be an attacker-controlled symlink
   * unless a caller writes one there itself - callers must not do that
   * with externally-supplied content.
   */
  resolve(relativePath: string): string;
}

/** Thrown by `VideoWorkspace.resolve` when a caller-supplied relative path
 * would resolve outside the workspace root. */
export class WorkspacePathEscapeError extends Error {
  constructor(relativePath: string) {
    super(`Path "${relativePath}" would resolve outside its temporary workspace.`);
    this.name = "WorkspacePathEscapeError";
  }
}

function makeWorkspace(root: string): VideoWorkspace {
  const resolvedRoot = path.resolve(root);
  return {
    root: resolvedRoot,
    resolve(relativePath: string): string {
      const target = path.resolve(resolvedRoot, relativePath);
      if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
        throw new WorkspacePathEscapeError(relativePath);
      }
      return target;
    },
  };
}

/**
 * Creates a fresh, uniquely-named temporary directory under the OS temp
 * root (`os.tmpdir()` - respects `TMPDIR`/`TEMP`/`TMP`, works unmodified
 * on both Windows and Linux) and runs `fn` with a `VideoWorkspace` bound
 * to it. The directory and everything written inside it are removed
 * unconditionally in a `finally` block - on success, on `fn` throwing, and
 * on a timed-out or aborted render (since in every one of those cases the
 * caller composing this with `runProcess`'s own timeout/abort handling -
 * see processRunner.ts - still has `fn`'s promise settle one way or the
 * other, which is what triggers this `finally`).
 *
 * Deliberately never derives the directory name from any caller-supplied
 * string (a lesson title, a lesson id) - always a fresh `randomUUID()` -
 * so there is no path-traversal or collision surface from untrusted
 * content, per this task's own explicit instruction not to construct
 * workspace paths from user-controlled data.
 */
export async function withTempWorkspace<T>(
  fn: (workspace: VideoWorkspace) => Promise<T>,
): Promise<T> {
  const dirPrefix = path.join(tmpdir(), `ai-course-builder-video-${randomUUID()}-`);
  const root = await mkdtemp(dirPrefix);
  const workspace = makeWorkspace(root);
  try {
    return await fn(workspace);
  } finally {
    // `force: true` - don't throw if something already removed part of
    // this directory; `recursive: true` - the workspace commonly holds
    // nested input/output files. Deliberately scoped to exactly `root`
    // (never a parent, never a caller-supplied path) - this can only
    // ever delete the one directory this function itself just created.
    await rm(root, { recursive: true, force: true }).catch((err) => {
      console.error(`[tempWorkspace] failed to clean up temporary workspace ${root}:`, err);
    });
  }
}
