import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import * as nodePath from "node:path";

/**
 * Pre-15C Milestone P3A (OFFLINE). Output-directory validation for the experiment runner. It only READS the
 * filesystem (stat, realpath, directory listing); creating the directory and writing files is done by the runner.
 *
 * Windows is case-insensitive, accepts `/` and `\`, has drive letters, and may expose short (8.3) names, junctions
 * and symlinks. Containment is therefore decided with the platform's own `relative()` (case-insensitive on win32,
 * boundary-correct, different-drive aware) and BOTH the lexical path and the canonical (`realpathSync.native`) path
 * are checked against BOTH forms of every forbidden root. There is no `startsWith` on raw strings.
 */
export type PathPlatform = "win32" | "posix";

const hostPlatform = (): PathPlatform => (process.platform === "win32" ? "win32" : "posix");
const flavour = (p: PathPlatform) => (p === "win32" ? nodePath.win32 : nodePath.posix);

export class UnsafeOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeOutputError";
  }
}

/** True when `child` equals `parent` or lies inside it, on a proper path-segment boundary. Pure. */
export function isPathInside(
  child: string,
  parent: string,
  platform: PathPlatform = hostPlatform(),
): boolean {
  const f = flavour(platform);
  const rel = f.relative(f.resolve(parent), f.resolve(child));
  if (rel === "") return true;
  if (f.isAbsolute(rel)) return false; // a different drive or root
  return rel !== ".." && !rel.startsWith(".." + f.sep);
}

/** Canonical path of an existing location (symlinks, junctions, case and 8.3 names resolved where the OS can). */
function canonical(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  }
}

/** Repository roots: every ancestor of this module or of the working directory whose package.json has workspaces. */
export function findRepoRoots(): string[] {
  const roots = new Set<string>();
  for (const start of [__dirname, process.cwd()]) {
    let dir = nodePath.resolve(start);
    for (let i = 0; i < 12; i++) {
      const pkg = nodePath.join(dir, "package.json");
      if (existsSync(pkg)) {
        try {
          const j = JSON.parse(readFileSync(pkg, "utf8")) as { workspaces?: unknown };
          if (j.workspaces) roots.add(dir);
        } catch {
          /* unreadable package.json: ignore */
        }
      }
      const up = nodePath.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return [...roots];
}

const WIN_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/;

/**
 * Validates an output directory WITHOUT creating it. Returns the absolute path to use.
 * Production-storage exclusion is covered by the repository exclusion (storage/ lives inside the repository).
 */
export function validateOutputDir(
  outputDir: string,
  extraForbiddenRoots: string[] = [],
  platform: PathPlatform = hostPlatform(),
): string {
  if (typeof outputDir !== "string" || outputDir.trim() === "")
    throw new UnsafeOutputError("an explicit output directory is required");
  if (outputDir.includes("\0")) throw new UnsafeOutputError("output path contains a NUL byte");
  if (!nodePath.isAbsolute(outputDir) || (platform === "win32" && !WIN_ABSOLUTE.test(outputDir)))
    throw new UnsafeOutputError(
      "the output directory must be an absolute path (with a drive letter on Windows)",
    );
  const abs = nodePath.resolve(outputDir);
  if (nodePath.parse(abs).root === abs)
    throw new UnsafeOutputError("a filesystem root is not a valid output directory");

  const forbiddenLexical = [
    ...findRepoRoots(),
    ...extraForbiddenRoots.map((e) => nodePath.resolve(e)),
  ];
  const forbidden = [...forbiddenLexical, ...forbiddenLexical.map(canonical)];

  // Canonical form of the target: resolve the nearest EXISTING ancestor (links, junctions, case, 8.3), then re-append
  // the not-yet-existing remainder.
  let probe = abs;
  while (!existsSync(probe)) {
    const up = nodePath.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  const canonicalAbs = existsSync(probe)
    ? nodePath.join(canonical(probe), nodePath.relative(probe, abs))
    : abs;

  for (const root of forbidden) {
    if (isPathInside(abs, root, platform) || isPathInside(canonicalAbs, root, platform))
      throw new UnsafeOutputError(
        `the output directory must be outside the repository and production storage (${root})`,
      );
  }

  if (existsSync(abs)) {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) throw new UnsafeOutputError("the output directory is a symbolic link");
    if (!st.isDirectory()) throw new UnsafeOutputError("the output path is not a directory");
    if (readdirSync(abs).length > 0)
      throw new UnsafeOutputError("the output directory is not empty; refusing to overwrite");
  }
  return abs;
}
