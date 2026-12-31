import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findRepoRoots,
  isPathInside,
  UnsafeOutputError,
  validateOutputDir,
} from "../src/lib/slides/experiments/outputPathSafety";
import { assertSafeOutputDir } from "../src/lib/slides/experiments/runOfflinePlanningExperiment";

const REPO = "C:\\Users\\dev\\Projects\\AI course";
const win = (child: string, parent = REPO) => isPathInside(child, parent, "win32");
const rejects = (fn: () => unknown): boolean => {
  try {
    fn();
  } catch (e) {
    return e instanceof UnsafeOutputError;
  }
  return false;
};
const tmp = () => mkdtempSync(join(tmpdir(), "p3a-path-"));

describe("P3A output path containment, Windows semantics (pure, runs on any OS)", () => {
  it("treats the same path with different casing as the same path", () => {
    expect(win("c:\\users\\dev\\projects\\ai course")).toBe(true);
    expect(win("C:\\USERS\\DEV\\PROJECTS\\AI COURSE\\out")).toBe(true);
    expect(win(REPO, "c:\\USERS\\dev\\Projects\\ai course")).toBe(true);
  });

  it("detects a repository path written with different casing, drive-letter case and slashes", () => {
    expect(win("c:/users/dev/projects/ai course/apps/backend/out")).toBe(true);
    expect(win("C:\\Users\\dev\\Projects\\AI course\\.\\storage\\x")).toBe(true);
    expect(win("C:\\Users\\dev\\Projects\\AI course\\sub\\..\\sub2")).toBe(true);
    expect(win("C:\\Users\\dev\\Projects\\AI course\\")).toBe(true);
  });

  it("respects path-segment boundaries: a sibling that shares a prefix is NOT inside", () => {
    expect(win("C:\\Users\\dev\\Projects\\AI course-extra\\out")).toBe(false);
    expect(win("C:\\Users\\dev\\Projects\\AI course2")).toBe(false);
    expect(win("C:\\Users\\dev\\Projects\\AI cours")).toBe(false);
    expect(win("C:\\Users\\dev\\Projects")).toBe(false);
  });

  it("a different drive letter is not inside", () => {
    expect(win("D:\\Users\\dev\\Projects\\AI course\\out")).toBe(false);
    expect(win("d:\\users\\dev\\projects\\ai course\\out")).toBe(false);
  });

  it("a safe external directory is not inside", () => {
    expect(win("C:\\Users\\dev\\gamma-spike\\pre15c\\p3a\\A")).toBe(false);
  });

  it("parent traversal cannot hide a repository path", () => {
    expect(win("C:\\Users\\dev\\gamma-spike\\..\\Projects\\AI course\\out")).toBe(true);
    expect(win("C:\\Users\\dev\\Projects\\AI course\\..\\other")).toBe(false);
  });

  it("POSIX stays case-sensitive and boundary-correct", () => {
    expect(isPathInside("/home/u/Repo/out", "/home/u/repo", "posix")).toBe(false);
    expect(isPathInside("/home/u/repo/out", "/home/u/repo", "posix")).toBe(true);
    expect(isPathInside("/home/u/repo-extra", "/home/u/repo", "posix")).toBe(false);
  });
});

describe("P3A output directory validation (filesystem)", () => {
  it("rejects the real repository, whatever the casing on case-insensitive systems", () => {
    const roots = findRepoRoots();
    expect(roots.length).toBeGreaterThan(0);
    for (const root of roots) {
      expect(rejects(() => validateOutputDir(join(root, "p3a-never-created")))).toBe(true);
      expect(existsSync(join(root, "p3a-never-created"))).toBe(false);
      if (process.platform === "win32") {
        expect(
          rejects(() => validateOutputDir(join(root.toLowerCase(), "p3a-never-created"))),
        ).toBe(true);
        expect(
          rejects(() => validateOutputDir(join(root.toUpperCase(), "p3a-never-created"))),
        ).toBe(true);
      }
    }
  });

  it("rejects a path inside an extra forbidden root and accepts a safe sibling that shares a prefix", () => {
    const base = tmp();
    try {
      const forbidden = join(base, "repo");
      const sibling = join(base, "repo-extra");
      mkdirSync(forbidden);
      mkdirSync(sibling);
      expect(rejects(() => validateOutputDir(join(forbidden, "out"), [forbidden]))).toBe(true);
      expect(validateOutputDir(join(sibling, "out"), [forbidden])).toBe(join(sibling, "out"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects a link (symlink or Windows junction) that leads into a forbidden root", () => {
    const base = tmp();
    try {
      const forbidden = join(base, "repo");
      mkdirSync(forbidden);
      const link = join(base, "link");
      try {
        symlinkSync(forbidden, link, "junction"); // junction needs no privilege on Windows; ignored on POSIX
      } catch {
        return; // links cannot be created in this environment; covered by the pure tests above
      }
      expect(rejects(() => validateOutputDir(link, [forbidden]))).toBe(true);
      expect(rejects(() => validateOutputDir(join(link, "child", "out"), [forbidden]))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("accepts a safe external directory (validation does not create it) and creation happens in the runner helper", () => {
    const base = tmp();
    try {
      const dir = join(base, "safe", "out");
      expect(validateOutputDir(dir)).toBe(dir);
      expect(existsSync(dir)).toBe(false);
      expect(assertSafeOutputDir(dir)).toBe(dir);
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects an existing non-empty directory and never touches its files", () => {
    const base = tmp();
    try {
      writeFileSync(join(base, "keep.txt"), "x");
      expect(rejects(() => validateOutputDir(base))).toBe(true);
      expect(rejects(() => assertSafeOutputDir(base))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects relative paths, blanks, NUL bytes and filesystem roots", () => {
    for (const bad of ["", "  ", "rel/dir", "./x", "..\\x", "a\0b"])
      expect(rejects(() => validateOutputDir(bad))).toBe(true);
    expect(rejects(() => validateOutputDir(process.platform === "win32" ? "C:\\" : "/"))).toBe(
      true,
    );
  });
});
