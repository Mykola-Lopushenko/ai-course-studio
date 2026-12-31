import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * P3B-2B.1 isolation guard for the live-readiness folder. The offline planner/experiment trees stay SDK-free and
 * env-free (slidePlanExperimentIsolation.test.ts, unchanged in that respect). The ONLY file that may import the
 * Anthropic SDK or read the API key is liveExperiment/anthropicLiveClient.ts, and nothing outside the folder may
 * import anything from it.
 */
const SRC = join(__dirname, "..", "src");
const LIVE = join(SRC, "lib", "slides", "liveExperiment");
const SLIDES = join(SRC, "lib", "slides");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /(?<!\.d)\.(ts|js)$/.test(p) ? [p] : [];
  });
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const rel = (f: string) =>
  relative(SRC, f)
    .split(sep)
    .join("/")
    .replace(/\.(ts|js)$/, "");
const specifiers = (code: string): string[] => [
  ...[...code.matchAll(/^\s*(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']/gm)].map(
    (m) => m[1]!,
  ),
  ...[...code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!),
  ...[...code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!),
];
const live = walk(LIVE);
const all = walk(SRC);
const CLIENT = "lib/slides/liveExperiment/anthropicLiveClient";

describe("P3B-2B.1 live-readiness isolation", () => {
  it("scans real source", () => {
    expect(live.length).toBeGreaterThanOrEqual(6);
    expect(all.length).toBeGreaterThan(30);
  });

  it("nothing outside the folder imports it (production cannot reach the live path)", () => {
    const offenders = all.filter(
      (f) =>
        !live.includes(f) &&
        specifiers(strip(readFileSync(f, "utf8"))).some((s) =>
          /(^|\/)liveExperiment(\/|$)/.test(s),
        ),
    );
    expect(offenders.map(rel)).toEqual([]);
  });

  it("only anthropicLiveClient.ts imports the SDK within lib/slides", () => {
    const users = walk(SLIDES).filter((f) =>
      specifiers(strip(readFileSync(f, "utf8"))).some((s) => s.startsWith("@anthropic-ai/")),
    );
    expect(users.map(rel)).toEqual([CLIENT]);
  });

  it("only anthropicLiveClient.ts reads the environment within lib/slides", () => {
    const users = walk(SLIDES).filter((f) => /process\.env/.test(strip(readFileSync(f, "utf8"))));
    expect(users.map(rel)).toEqual([CLIENT]);
  });

  it("the client file has no import-time effects: no top-level construction or call", () => {
    const clientFile = live.find((f) => rel(f) === CLIENT)!;
    const code = strip(readFileSync(clientFile, "utf8"));
    expect(/^(const|let|var)\s+\w+\s*=\s*new\s+Anthropic/m.test(code)).toBe(false);
    expect(/^new\s+Anthropic/m.test(code)).toBe(false);
    expect(/maxRetries:\s*0/.test(code)).toBe(true);
    expect(/timeout:/.test(code)).toBe(true);
  });

  it("the live folder imports only slides modules, node:fs/path, and (client file only) the SDK", () => {
    for (const f of live) {
      for (const s of specifiers(strip(readFileSync(f, "utf8")))) {
        if (s.startsWith(".")) {
          const target = relative(SRC, join(f, "..", s))
            .split(sep)
            .join("/");
          expect(target.startsWith("lib/slides/"), `${rel(f)} -> ${s}`).toBe(true);
          expect(
            /render\/|prisma|billing|workers?\/|providers\//.test(target),
            `${rel(f)} -> ${s}`,
          ).toBe(false);
        } else if (s === "@anthropic-ai/sdk") expect(rel(f)).toBe(CLIENT);
        else expect(["node:fs", "node:path"].includes(s), `${rel(f)} -> ${s}`).toBe(true);
      }
    }
  });

  it("no network primitive, URL literal, spawn or dynamic code in the live folder (code, not comments)", () => {
    for (const f of live) {
      const code = strip(readFileSync(f, "utf8"));
      expect(
        /\bfetch\s*\(|XMLHttpRequest|new\s+WebSocket|https?:\/\/|child_process|spawn\s*\(|\beval\s*\(|new\s+Function\s*\(|baseURL/.test(
          code,
        ),
        rel(f),
      ).toBe(false);
    }
  });

  it("file writes live only in the ledger and the runner; the CLI guard is the only require.main user", () => {
    for (const f of live) {
      const code = strip(readFileSync(f, "utf8"));
      const writes = /writeFileSync|openSync|mkdirSync|appendFile|rmSync|unlinkSync/.test(code);
      if (writes)
        expect([
          "lib/slides/liveExperiment/oneShotLedger",
          "lib/slides/liveExperiment/liveExperimentRunner",
        ]).toContain(rel(f));
      expect(
        /rmSync|unlinkSync|rmdirSync|renameSync|truncateSync|ftruncate/.test(code),
        `${rel(f)} must never delete or reset state`,
      ).toBe(false);
      if (/require\.main/.test(code))
        expect(rel(f)).toBe("lib/slides/liveExperiment/liveExperimentCli");
    }
  });

  it("the transport and every offline tree remain SDK-free and env-free", () => {
    const trees = [join(SLIDES, "planner"), join(SLIDES, "experiments")];
    for (const f of trees.flatMap(walk)) {
      const code = strip(readFileSync(f, "utf8"));
      expect(/@anthropic-ai|process\.env\[|process\.env\./.test(code), rel(f)).toBe(false);
    }
  });

  it("no npm script runs the live CLI (tests, build, start and dev cannot trigger it)", () => {
    const pkgs = [
      join(__dirname, "..", "package.json"),
      join(process.cwd(), "package.json"),
      join(process.cwd(), "apps", "backend", "package.json"),
    ].filter(existsSync);
    expect(pkgs.length).toBeGreaterThan(0);
    for (const p of pkgs) {
      const scripts = JSON.stringify(JSON.parse(readFileSync(p, "utf8")).scripts ?? {});
      expect(/liveExperiment|liveExperimentCli|anthropicLiveClient/.test(scripts), p).toBe(false);
    }
  });
});
