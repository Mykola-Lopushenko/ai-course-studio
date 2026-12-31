import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  planElementTypeSchema,
  planProvenanceSchema,
  planRelationTypeSchema,
} from "@ai-course-builder/shared";

/**
 * P3A isolation guard (source-level, no git needed): the offline planner/experiment code must be unreachable from
 * production, must not import any real AI/Gamma client, worker, queue, database or billing module, must read no
 * environment, and must need no dependency beyond those already installed.
 */
const SRC = join(__dirname, "..", "src");
const PLANNER = join(SRC, "lib", "slides", "planner");
const EXPERIMENTS = join(SRC, "lib", "slides", "experiments");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /(?<!\.d)\.(ts|js)$/.test(p) ? [p] : [];
  });
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const all = walk(SRC);
const p3a = [...walk(PLANNER), ...walk(EXPERIMENTS)];
// P3B-2B.1: the live-readiness folder may import the planner/experiments code (that is its job). It is constrained by
// its own guard, slideLiveExperimentIsolation.test.ts, and nothing outside it may import it.
const live = walk(join(SRC, "lib", "slides", "liveExperiment"));
// A4-R3-4A: exactly ONE production file may import the planner: slide_plan quote/job CREATION, which uses only the pure,
// transport-free preflight (R3-1 quote ceiling). It builds no transport and makes no request; pinned by
// slidePlanGeneration.test.ts. Everything else stays forbidden.
// A4-R3-4B adds exactly ONE more: the OFFLINE execution module (hard-coded offline_test mode, injected test transport only;
// pinned by slidePlanExecution.test.ts and the adapter isolation test). It imports no SDK, registry or real transport.
// A4-R3-4C.3 REMOVED the A4-R3-4C.2.5 exemption of the spend bindings: the verified-model registry and the snapshot parser now
// live in neutral modules (lib/providerModels/verifiedModels, modules/generation/slidePlanSnapshot), so NO file under
// modules/providerSpend or modules/slidePlanAvailability imports planner code any more. Only the two consumers above remain.
const PLANNER_CONSUMERS = [
  "modules/generation/slidePlanGeneration",
  "modules/generation/slidePlanExecution",
  // R3-4C.5B: the production worker path reuses the provider-neutral planner processing (never the legacy transport); pinned in slidePlanRendererIsolation.
  "modules/generation/slidePlanProductionExecution",
];
const rel = (f: string) =>
  relative(SRC, f)
    .split(sep)
    .join("/")
    .replace(/\.(ts|js)$/, "");
const specifiers = (code: string): string[] => [
  ...[...code.matchAll(/^\s*(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']/gm)].map(
    (m) => m[1]!,
  ),
  ...[...code.matchAll(/^\s*import\s*["']([^"']+)["']/gm)].map((m) => m[1]!),
  ...[...code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!),
];

const NODE_ALLOWED = new Set(["node:fs", "node:path", "node:module"]);
const PACKAGE_ALLOWED = new Set(["zod", "zod-to-json-schema", "@ai-course-builder/shared"]);

describe("P3A isolation", () => {
  it("scans real source (guards against vacuous passes)", () => {
    expect(p3a.length).toBeGreaterThanOrEqual(15);
    expect(walk(PLANNER).length).toBeGreaterThanOrEqual(8);
    expect(walk(EXPERIMENTS).length).toBeGreaterThanOrEqual(7);
  });

  it("no production module imports the planner or experiment code", () => {
    const offenders = all.filter(
      (f) =>
        !p3a.includes(f) &&
        !live.includes(f) &&
        !PLANNER_CONSUMERS.includes(rel(f)) &&
        specifiers(stripComments(readFileSync(f, "utf8"))).some((s) =>
          /(^|\/)(planner|experiments)(\/|$)/.test(s),
        ),
    );
    expect(offenders.map(rel)).toEqual([]);
  });

  it("A4-R3-4C.3: no provider spend, availability or neutral module reaches planner code; the bindings use the neutral registry and parser", () => {
    const dirs = [
      join(SRC, "modules", "providerSpend"),
      join(SRC, "modules", "slidePlanAvailability"),
      join(SRC, "lib", "providerModels"),
      join(SRC, "lib", "providerTransport"),
      join(SRC, "modules", "claudeTransport"),
    ];
    const neutralFiles = [...dirs.flatMap((d) => walk(d)), join(SRC, "modules", "generation", "slidePlanSnapshot.ts"), join(SRC, "modules", "generation", "slidePlanGenerationSettings.ts")];
    expect(neutralFiles.length).toBeGreaterThanOrEqual(20); // guards against a vacuous pass
    for (const f of neutralFiles) {
      const planner = specifiers(stripComments(readFileSync(f, "utf8"))).filter((s) =>
        /(^|\/)(planner|experiments)(\/|$)|lib\/slides/.test(s),
      );
      expect(planner, rel(f)).toEqual([]);
    }
    const code = stripComments(readFileSync(join(SRC, "modules", "providerSpend", "slidePlanSpendBindings.ts"), "utf8"));
    expect(code).toMatch(/import\s*\{\s*VERIFIED_MODELS\s*\}\s*from\s*"\.\.\/\.\.\/lib\/providerModels\/verifiedModels"/);
    expect(code).toMatch(/import\s*\{\s*parseSlidePlanSnapshotV2\s*\}\s*from\s*"\.\.\/generation\/slidePlanSnapshot"/);
    expect(code).not.toMatch(/realPlannerConfig|slidePlanExecution"/);
    // no experimental authorization, no transport or SDK, no offline runtime installation or execution entry point
    expect(code).not.toMatch(
      /AUTHORIZATION_PHRASE|createExperimentalAuthorization|checkAuthorization|ExperimentalAuthorization|runSlidePlanStage|createClaudeMessagesTransport|createRealClaudeAdapter|@anthropic-ai\/sdk|installSlidePlanOfflineRuntimeForTests|clearSlidePlanOfflineRuntimeForTests|runSlidePlanExecution|SlidePlanOfflineRuntime/,
    );
  });

  it("planner and experiment code import only slide modules, node builtins on the allow-list, and installed packages", () => {
    for (const f of p3a) {
      for (const s of specifiers(stripComments(readFileSync(f, "utf8")))) {
        if (s.startsWith(".")) {
          const target = relative(SRC, join(f, "..", s))
            .split(sep)
            .join("/");
          // A4-R3-4C.3: the planner config re-exports the NEUTRAL verified-model registry (exact module, never a directory).
          const ok =
            target.startsWith("lib/slides/") ||
            target === "providers/ai/anthropicSchemaNormalizer" ||
            target === "lib/providerModels/verifiedModels" ||
            // A4-R3-4C.4B: the legacy diagnostics path is a pure compatibility re-export of the neutral module (exact module only).
            target === "lib/providerTransport/safeProviderDiagnostics";
          expect(ok, `${rel(f)} -> ${s}`).toBe(true);
        } else if (s.startsWith("node:")) {
          expect(NODE_ALLOWED.has(s), `${rel(f)} -> ${s}`).toBe(true);
        } else {
          expect(PACKAGE_ALLOWED.has(s), `${rel(f)} -> ${s}`).toBe(true);
        }
      }
    }
  });

  it("uses no dependency beyond those already declared by the backend or shared package", () => {
    const candidates = [
      join(__dirname, "..", "package.json"),
      join(process.cwd(), "apps", "backend", "package.json"),
      join(process.cwd(), "package.json"),
    ];
    const found = candidates.find((c) => {
      try {
        return Boolean(JSON.parse(readFileSync(c, "utf8")).dependencies?.zod);
      } catch {
        return false;
      }
    });
    expect(found, "backend package.json").toBeDefined();
    const be = JSON.parse(readFileSync(found!, "utf8"));
    const declared = new Set(Object.keys({ ...be.dependencies, ...be.devDependencies }));
    for (const p of PACKAGE_ALLOWED)
      expect(p === "@ai-course-builder/shared" || declared.has(p), p).toBe(true);
  });

  it("never imports a real Claude/Gamma client, worker, queue, database or billing code", () => {
    const banned =
      /@anthropic-ai\/sdk|claudeProvider|providers\/ai\/(?!anthropicSchemaNormalizer)|providers\/presentation|gamma|prisma|@prisma|billing|workers?\/|queue|bullmq|redis|config\/env|slides\.service|pptxgenjsProvider|axios|undici|node-fetch|node:(https?|net|tls|dgram|child_process|worker_threads|cluster|dns)/i;
    for (const f of p3a)
      for (const s of specifiers(stripComments(readFileSync(f, "utf8"))))
        expect(banned.test(s), `${rel(f)} -> ${s}`).toBe(false);
  });

  it("contains no network, environment, process-spawn or dynamic-code call (code, not comments or lesson text)", () => {
    const banned =
      /\bfetch\s*\(|XMLHttpRequest|new\s+WebSocket|process\.env|\beval\s*\(|new\s+Function\s*\(|child_process|spawn\s*\(|(?<![.\w])exec\s*\(|https?:\/\/(?!json-schema\.org)/;
    for (const f of p3a)
      expect(banned.test(stripComments(readFileSync(f, "utf8"))), rel(f)).toBe(false);
  });

  it("only the runner reaches the P2 renderer; the planner reaches P2 only through its layout table", () => {
    for (const f of walk(PLANNER)) {
      const specs = specifiers(stripComments(readFileSync(f, "utf8"))).filter((s) =>
        /render/.test(s),
      );
      for (const s of specs)
        expect(s.endsWith("render/layoutEngine"), `${rel(f)} -> ${s}`).toBe(true);
    }
    const users = p3a.filter((f) =>
      /renderSlidePlanV2/.test(stripComments(readFileSync(f, "utf8"))),
    );
    expect(users.map(rel)).toEqual(["lib/slides/experiments/runOfflinePlanningExperiment"]);
  });

  it("does not use the production slides prompt or the production AI output schema", () => {
    for (const f of p3a) {
      const code = stripComments(readFileSync(f, "utf8"));
      expect(
        /slideDeckAiOutputSchema|buildSlidesPrompt|prompts\/slides|prompts\//.test(code),
        rel(f),
      ).toBe(false);
    }
  });

  it("does not write inside the repository: the only file writes are the runner's explicit output files", () => {
    for (const f of p3a) {
      const code = stripComments(readFileSync(f, "utf8"));
      const writes =
        /writeFileSync|writeFile\(|appendFile|mkdirSync|createWriteStream|rmSync|unlinkSync/.test(
          code,
        );
      if (writes) expect(rel(f)).toBe("lib/slides/experiments/runOfflinePlanningExperiment");
    }
  });

  it("the shared plan vocabulary the draft schema relies on is unchanged", () => {
    expect([...planProvenanceSchema.options].sort()).toEqual([
      "decorative-non-text",
      "exact-quote",
      "faithful-summary",
      "provider-generated-addition",
      "user-approved-addition",
    ]);
    expect([...planRelationTypeSchema.options].sort()).toEqual([
      "cause",
      "contrast",
      "grouping",
      "juxtaposition",
      "none",
      "sequence",
    ]);
    expect([...planElementTypeSchema.options].sort()).toEqual([
      "agenda-chip",
      "callout",
      "card",
      "decorative-shape",
      "key-phrase",
      "paragraph",
      "process-step",
    ]);
  });
});
