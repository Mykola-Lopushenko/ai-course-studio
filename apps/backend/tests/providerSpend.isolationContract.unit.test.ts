import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A4-R3-4C.2.5 / A4-R3-4C.3. OFFLINE regression coverage for the architecture-isolation contract of the slide-plan spend code.
 *
 * A4-R3-4C.2.5 exempted the spend bindings (by exact name) for their one planner import. A4-R3-4C.3 extracted the verified-model
 * registry and the snapshot parser into NEUTRAL modules, so that exemption was REMOVED: the bindings, and every other spend,
 * availability and neutral module, now reach no planner or slide code at all. The two repository isolation guards
 * (slidePlanExperimentIsolation, slidePlanRendererIsolation) name their remaining exemptions by exact file. This file proves, on
 * synthetic trees and on the real tree, that:
 *  - exemptions work only by exact name (the 4A job creator and 4B offline executor remain the only exempt files);
 *  - the old bindings exemption is gone, so the former legitimate import would now be an offender anywhere;
 *  - the same import anywhere else, including a sibling file of an exempt file, is still an offender (no directory exemption);
 *  - Windows and POSIX path separators are handled identically;
 *  - a forbidden experimental or authorization dependency cannot hide behind the exemption (the pinned specifier set and the
 *    forbidden-symbol checks catch it);
 *  - every static form of import and re-export (and dynamic import and require) is recognised;
 *  - the existing facade exemptions are unchanged.
 * The predicates below mirror the guards; a parity test pins that the guards still contain the same expressions.
 */
const toPosix = (p: string) => p.replace(/\\/g, "/");
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const noExt = (p: string) => toPosix(p).replace(/\.(ts|js)$/, "");

/** Every module specifier in code: static import (incl. multi-line, type-only, side-effect), re-export, dynamic import(), require(). */
function allSpecifiers(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/^\s*(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']/gm)) out.push(m[1]!);
  for (const m of code.matchAll(/^\s*import\s*["']([^"']+)["']/gm)) out.push(m[1]!);
  for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  for (const m of code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
}
const PLANNER_SPEC = /(^|\/)(planner|experiments)(\/|$)/;
const SLIDE_TEXT = /lib\/slides\/|slidePlanValidator|mockSlidePlanner/;
interface F { path: string; text: string }

/** Guard A: production files that import planner/experiment code, excluding exact-name exemptions (extensionless POSIX names). */
const plannerOffenders = (files: F[], exempt: readonly string[]) =>
  files.filter((f) => !exempt.includes(noExt(f.path)) && allSpecifiers(stripComments(f.text)).some((s) => PLANNER_SPEC.test(s))).map((f) => toPosix(f.path));
/** Guard B: production files outside lib/slides whose RAW text mentions slide code, excluding exact-name exemptions (with extension). */
const slideTextOffenders = (files: F[], exempt: readonly string[]) =>
  files.filter((f) => !toPosix(f.path).startsWith("lib/slides/") && !exempt.includes(toPosix(f.path)) && SLIDE_TEXT.test(f.text)).map((f) => toPosix(f.path));

const BINDINGS = "modules/providerSpend/slidePlanSpendBindings";
const NEUTRAL_DIRS = ["modules/providerSpend/", "modules/slidePlanAvailability/", "lib/providerModels/", "lib/providerTransport/", "modules/claudeTransport/"];
const NEUTRAL_FILES = ["modules/generation/slidePlanSnapshot.ts", "modules/generation/slidePlanGenerationSettings.ts"];
const isNeutral = (path: string) => NEUTRAL_DIRS.some((d) => path.startsWith(d)) || NEUTRAL_FILES.includes(path);
/**
 * Mandatory protected inventory (A4-R3-4C.3.3): the files that MUST be selected by `isNeutral`. It is a floor, not an allowlist:
 * every other file in a protected directory is still selected and scanned dynamically. 8 provider-spend + 3 availability +
 * 1 verified-model registry + 2 neutral generation modules = 14. (The earlier magic minimum of 15 was a miscount.)
 */
const MANDATORY_NEUTRAL = [
  "lib/providerModels/verifiedModels.ts",
  "modules/generation/slidePlanGenerationSettings.ts",
  "modules/generation/slidePlanSnapshot.ts",
  "modules/providerSpend/providerSpend.accounting.ts",
  "modules/providerSpend/providerSpend.capability.ts",
  "modules/providerSpend/providerSpend.config.ts",
  "modules/providerSpend/providerSpend.evidence.ts",
  "modules/providerSpend/providerSpend.pricing.ts",
  "modules/providerSpend/providerSpend.serialize.ts",
  "modules/providerSpend/providerSpend.service.ts",
  "modules/providerSpend/providerSpend.time.ts",
  "modules/providerSpend/slidePlanSpendBindings.ts",
  "modules/slidePlanAvailability/slidePlanAvailability.gate.ts",
  "modules/slidePlanAvailability/slidePlanAvailability.ts",
  "modules/slidePlanAvailability/slidePlanProduction.config.ts",
  // R3-4C.4C: provider-neutral transport boundary
  "lib/providerTransport/safeProviderDiagnostics.ts",
  "modules/claudeTransport/authorizedClaudeTransport.ts",
  "modules/claudeTransport/claudeErrorClassification.ts",
  "modules/claudeTransport/claudeTransportOutcome.ts",
  "modules/claudeTransport/immutableSnapshot.ts",
  "modules/claudeTransport/requestVerification.ts",
];
/** The ONLY neutral file allowed to name the Anthropic SDK (exact path, no lookalikes). */
const SDK_IMPORTER_EXEMPT = "modules/claudeTransport/authorizedClaudeTransport.ts";
const SDK_TEXT = /@anthropic-ai\/sdk/;
const sdkOffenders = (files: F[]) => files.filter((f) => isNeutral(f.path) && f.path !== SDK_IMPORTER_EXEMPT && SDK_TEXT.test(f.text)).map((f) => f.path);
/** Mandatory files that do not exist in the tree, or exist but are not selected by the scanner predicate. Paths are POSIX-normalized. */
const coverageGaps = (treePaths: string[], selected: (p: string) => boolean, mandatory: readonly string[]) => {
  const tree = new Set(treePaths.map(toPosix));
  return {
    missing: mandatory.filter((m) => !tree.has(m)),
    unselected: mandatory.filter((m) => tree.has(m) && !selected(toPosix(m))),
  };
};
const FACADE_SERVICES = [
  "modules/lessonPlans/slidePlans.write.service.ts",
  "modules/lessonPlans/slidePlans.approval.service.ts",
  "modules/lessonPlans/slidePlans.stageResult.service.ts",
  "modules/lessonPlans/slidePlans.render.service.ts",
];
const EXEMPT_A = ["modules/generation/slidePlanGeneration", "modules/generation/slidePlanExecution", "modules/generation/slidePlanProductionExecution"];
const EXEMPT_B = [...FACADE_SERVICES, "modules/generation/slidePlanGeneration.ts", "modules/generation/slidePlanExecution.ts", "modules/generation/slidePlanProductionExecution.ts"];

const LEGIT = 'import { VERIFIED_MODELS } from "../../lib/slides/planner/realPlannerConfig";\nexport const x = VERIFIED_MODELS;\n';

describe("exemptions are exact-name only, and the old bindings exemption is gone", () => {
  it("the 4A job creator and 4B executor remain exempt (POSIX and Windows separators); the former bindings exemption no longer applies", () => {
    for (const path of ["modules/generation/slidePlanGeneration.ts", "modules\\generation\\slidePlanExecution.ts"])
      expect(plannerOffenders([{ path, text: LEGIT }], EXEMPT_A), path).toEqual([]);
    for (const path of [`${BINDINGS}.ts`, "modules\\providerSpend\\slidePlanSpendBindings.ts"]) {
      expect(plannerOffenders([{ path, text: LEGIT }], EXEMPT_A), path).toEqual([toPosix(path)]);
      expect(slideTextOffenders([{ path, text: LEGIT }], EXEMPT_B), path).toEqual([toPosix(path)]);
    }
  });
  it("the NEUTRAL replacement imports are accepted anywhere (they are not planner or slide code)", () => {
    const neutral = 'import { VERIFIED_MODELS } from "../../lib/providerModels/verifiedModels";\nimport { parseSlidePlanExecutionSnapshot } from "../generation/slidePlanSnapshot";\n';
    expect(plannerOffenders([{ path: `${BINDINGS}.ts`, text: neutral }], EXEMPT_A)).toEqual([]);
    expect(slideTextOffenders([{ path: `${BINDINGS}.ts`, text: neutral }], EXEMPT_B)).toEqual([]);
  });
  it("the existing facade services and the 4A/4B files stay exempt exactly as before", () => {
    const facade = 'import { fingerprintScript } from "../../lib/slides/slidePlanFacade";\n';
    expect(slideTextOffenders(FACADE_SERVICES.map((path) => ({ path, text: facade })), EXEMPT_B)).toEqual([]);
    expect(plannerOffenders([{ path: "modules/generation/slidePlanGeneration.ts", text: 'import { x } from "../../lib/slides/planner/slidePlanStageAdapter";' }], EXEMPT_A)).toEqual([]);
  });
});

describe("everything else stays subject to the rules", () => {
  it("the same import in a SIBLING of an exempt file is an offender (no directory exemption)", () => {
    for (const path of ["modules/generation/slidePlanGeneration2.ts", "modules\\generation\\slidePlanSnapshot.ts", "modules/slidePlanAvailability/slidePlanAvailability.ts", "modules/providerSpend/providerSpend.service.ts"]) {
      expect(plannerOffenders([{ path, text: LEGIT }], EXEMPT_A), path).toEqual([toPosix(path)]);
      expect(slideTextOffenders([{ path, text: LEGIT }], EXEMPT_B), path).toEqual([toPosix(path)]);
    }
  });
  it("an unrelated production module is an offender, and so is a non-listed service using the facade", () => {
    expect(plannerOffenders([{ path: "modules/billing/billing.service.ts", text: LEGIT }], EXEMPT_A)).toEqual(["modules/billing/billing.service.ts"]);
    expect(slideTextOffenders([{ path: "modules/lessonPlans/slidePlans.other.service.ts", text: 'import { x } from "../../lib/slides/slidePlanFacade";' }], EXEMPT_B)).toEqual(["modules/lessonPlans/slidePlans.other.service.ts"]);
  });
  it("lookalike names do not inherit the exemption (case, prefix, suffix, nested directory)", () => {
    for (const path of ["Modules/generation/slidePlanExecution.ts", "x/modules/generation/slidePlanExecution.ts", "modules/generation/slidePlanExecution/index.ts", "modules/generation/xslidePlanExecution.ts"])
      expect(plannerOffenders([{ path, text: LEGIT }], EXEMPT_A), path).toHaveLength(1);
  });
  it("a forbidden experimental dependency cannot appear in the bindings: the generic guard and the symbol checks both see it", () => {
    const bad = 'import { run } from "../../lib/slides/experiments/runOfflinePlanningExperiment";\n';
    // the bindings are no longer exempt, so the generic guard itself flags any planner or experiment import in them
    expect(plannerOffenders([{ path: `${BINDINGS}.ts`, text: bad }], EXEMPT_A)).toEqual([`${BINDINGS}.ts`]);
    expect(plannerOffenders([{ path: `${BINDINGS}.ts`, text: 'import { VERIFIED_MODELS } from "../../lib/providerModels/verifiedModels";' }], EXEMPT_A)).toEqual([]);
    const forbidden = /AUTHORIZATION_PHRASE|createExperimentalAuthorization|checkAuthorization|ExperimentalAuthorization|runSlidePlanStage|createClaudeMessagesTransport|createRealClaudeAdapter|@anthropic-ai\/sdk|installSlidePlanOfflineRuntimeForTests|runSlidePlanExecution/;
    for (const sym of ["createExperimentalAuthorization", "checkAuthorization", "AUTHORIZATION_PHRASE", "runSlidePlanStage", "@anthropic-ai/sdk", "runSlidePlanExecution"])
      expect(forbidden.test(`const a = ${sym};`), sym).toBe(true);
    expect(forbidden.test(stripComments(LEGIT))).toBe(false);
  });
});

describe("mandatory protected-file coverage cannot silently shrink (A4-R3-4C.3.3)", () => {
  it("every mandatory file is selected by the scanner predicate", () => {
    expect(coverageGaps(MANDATORY_NEUTRAL, isNeutral, MANDATORY_NEUTRAL)).toEqual({ missing: [], unselected: [] });
  });
  it("a mandatory file that disappears from the tree is reported as missing", () => {
    const tree = MANDATORY_NEUTRAL.filter((m) => m !== "modules/slidePlanAvailability/slidePlanAvailability.gate.ts");
    expect(coverageGaps(tree, isNeutral, MANDATORY_NEUTRAL).missing).toEqual(["modules/slidePlanAvailability/slidePlanAvailability.gate.ts"]);
  });
  it("a mandatory file that the scanner would omit is reported as unselected", () => {
    const narrowed = (p: string) => isNeutral(p) && p !== "modules/generation/slidePlanSnapshot.ts";
    expect(coverageGaps(MANDATORY_NEUTRAL, narrowed, MANDATORY_NEUTRAL).unselected).toEqual(["modules/generation/slidePlanSnapshot.ts"]);
  });
  it("new modules in protected directories are selected automatically (the inventory is a floor, not an allowlist)", () => {
    for (const added of ["modules/providerSpend/providerSpend.newThing.ts", "modules/slidePlanAvailability/extra.ts", "lib/providerModels/another.ts"]) expect(isNeutral(added), added).toBe(true);
    for (const other of ["modules/generation/slidePlanGeneration.ts", "modules/generation/slidePlanSnapshot.ts.bak", "modules/billing/x.ts"]) expect(isNeutral(other), other).toBe(false);
  });
  it("a forbidden import in a newly added protected module is detected by the same scan the real-tree test applies", () => {
    const added = { path: "modules/providerSpend/providerSpend.newThing.ts", text: 'import { x } from "../../lib/slides/planner/realPlannerConfig";' };
    expect(isNeutral(added.path)).toBe(true);
    expect(allSpecifiers(stripComments(added.text)).filter((sp) => PLANNER_SPEC.test(sp) || /lib\/slides/.test(sp))).not.toEqual([]);
    expect(SLIDE_TEXT.test(added.text)).toBe(true);
  });
  it("Windows-style paths are normalized before comparison", () => {
    const win = MANDATORY_NEUTRAL.map((m) => m.replace(/\//g, "\\"));
    expect(coverageGaps(win, isNeutral, MANDATORY_NEUTRAL)).toEqual({ missing: [], unselected: [] });
    expect(isNeutral(toPosix("modules\\providerSpend\\x.ts"))).toBe(true);
  });
});

describe("import and re-export detection is preserved", () => {
  const p = "modules/foo/foo.ts";
  it.each([
    ["named import", 'import { a } from "../../lib/slides/planner/x";'],
    ["type-only import (counted, conservatively)", 'import type { A } from "../../lib/slides/planner/x";'],
    ["multi-line import", 'import {\n  a,\n  b,\n} from "../../lib/slides/planner/x";'],
    ["side-effect import", 'import "../../lib/slides/planner/x";'],
    ["export star", 'export * from "../../lib/slides/planner/x";'],
    ["named re-export", 'export { a } from "../../lib/slides/experiments/x";'],
    ["type re-export", 'export type { A } from "../../lib/slides/planner/x";'],
    ["dynamic import", 'const m = await import("../../lib/slides/planner/x");'],
    ["require", 'const m = require("../../lib/slides/planner/x");'],
  ])("flags a %s", (_n, text) => {
    expect(plannerOffenders([{ path: p, text }], [])).toEqual([p]);
  });
  it("does not flag comments, unrelated strings, or non-planner paths", () => {
    expect(plannerOffenders([{ path: p, text: '// import { a } from "../../lib/slides/planner/x";\n/* export * from "../planner/x"; */\nconst s = "planner";\n' }], [])).toEqual([]);
    expect(plannerOffenders([{ path: p, text: 'import { a } from "../../lib/slides/slidePlanFacade";' }], [])).toEqual([]);
  });
  it("guard B is deliberately textual: it also catches a mention in a comment (existing behaviour, unchanged)", () => {
    expect(slideTextOffenders([{ path: p, text: "// see lib/slides/foo\n" }], [])).toEqual([p]);
  });
});

describe("the real source tree and the two repository guards", () => {
  const SRC = join(__dirname, "..", "src");
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const q = join(dir, n);
      return statSync(q).isDirectory() ? walk(q) : /(?<!\.d)\.(ts|js)$/.test(q) ? [q] : [];
    });
  const real: F[] = walk(SRC).map((q) => ({ path: toPosix(relative(SRC, q)), text: readFileSync(q, "utf8") }));
  const guardA = readFileSync(join(__dirname, "slidePlanExperimentIsolation.test.ts"), "utf8");
  const guardB = readFileSync(join(__dirname, "slidePlanRendererIsolation.test.ts"), "utf8");

  it("scans a real tree", () => {
    expect(real.length).toBeGreaterThan(30);
    expect(real.some((f) => f.path === `${BINDINGS}.ts`)).toBe(true);
  });
  it("no spend, availability or neutral module reaches planner or slide code, including the bindings", () => {
    const neutral = real.filter((f) => isNeutral(f.path));
    expect(coverageGaps(real.map((f) => f.path), isNeutral, MANDATORY_NEUTRAL), "mandatory protected files missing from the tree or not scanned").toEqual({ missing: [], unselected: [] });
    expect(neutral.length).toBeGreaterThanOrEqual(MANDATORY_NEUTRAL.length); // floor derived from the explicit inventory; more files are scanned too
    for (const f of neutral) {
      expect(allSpecifiers(stripComments(f.text)).filter((s) => PLANNER_SPEC.test(s) || /lib\/slides/.test(s)), f.path).toEqual([]);
      expect(SLIDE_TEXT.test(f.text), f.path).toBe(false);
    }
  });
  it("R3-4C.4C: no neutral file except the authorized transport names the Anthropic SDK; lookalike paths get no exemption", () => {
    expect(sdkOffenders(real)).toEqual([]);
    expect(real.find((f) => f.path === SDK_IMPORTER_EXEMPT && SDK_TEXT.test(f.text))).toBeDefined(); // the exemption is exercised, not vacuous
    const text = 'const m = await import("@anthropic-ai/sdk");';
    expect(sdkOffenders([{ path: "modules/claudeTransport/requestVerification.ts", text }])).toEqual(["modules/claudeTransport/requestVerification.ts"]);
    for (const path of ["modules/claudeTransport/authorizedClaudeTransport2.ts", "modules/claudeTransport/sub/authorizedClaudeTransport.ts", "lib/providerTransport/authorizedClaudeTransport.ts", "modules/providerSpend/providerSpend.service.ts"])
      expect(sdkOffenders([{ path, text }]), path).toEqual([path]);
  });
  it("R3-4C.4C: the transport boundary directories are protected as neutral", () => {
    for (const p of ["lib/providerTransport/x.ts", "modules/claudeTransport/x.ts"]) expect(isNeutral(p), p).toBe(true);
    expect(isNeutral("modules/claudeTransportX/x.ts")).toBe(false);
  });
  it("the bindings reach exactly the neutral registry and the neutral snapshot parser (no offline execution, no experimental config)", () => {
    const b = real.find((f) => f.path === `${BINDINGS}.ts`)!;
    const specs = allSpecifiers(stripComments(b.text)).filter((s) => /providerModels|generation|lib\/slides|planner|experiments/i.test(s)).sort();
    expect(specs).toEqual(["../../lib/providerModels/verifiedModels", "../generation/slidePlanSnapshot"].sort());
  });
  it("the pricing module stays provider- and stage-agnostic", () => {
    const f = real.find((x) => x.path === "modules/providerSpend/providerSpend.pricing.ts")!;
    expect(allSpecifiers(stripComments(f.text)).some((s) => /lib\/slides|planner|providerModels|generation/.test(s))).toBe(false);
  });
  it("under the broader scanner (dynamic imports and require included) the only planner importers outside lib/slides are the three named files", () => {
    const names = real.filter((f) => !f.path.startsWith("lib/slides/") && allSpecifiers(stripComments(f.text)).some((s) => PLANNER_SPEC.test(s))).map((f) => noExt(f.path)).sort();
    expect(names).toEqual([...EXEMPT_A].sort());
  });
  it("under the textual scanner the only exempt slide-code mentions outside lib/slides are the named files", () => {
    expect(slideTextOffenders(real, EXEMPT_B)).toEqual([]);
  });
  it("PARITY: the guards still contain the mirrored expressions and no longer exempt the bindings", () => {
    expect(guardA).toContain("/(^|\\/)(planner|experiments)(\\/|$)/.test(s)");
    expect(guardB).toContain("/lib\\/slides\\/|slidePlanValidator|mockSlidePlanner/.test(readFileSync(f, \"utf8\"))");
    const consumers = /const PLANNER_CONSUMERS = \[([\s\S]*?)\];/.exec(guardA)?.[1] ?? "";
    expect([...consumers.matchAll(/"([^"]+)"/g)].map((m) => m[1]!)).toEqual(EXEMPT_A);
    // the obsolete 4C.2.5 bindings exemption is gone from BOTH guards
    expect(consumers).not.toMatch(/slidePlanSpendBindings/);
    expect(guardB).not.toContain("const SPEND_BINDINGS");
    expect(guardB).not.toContain("isSpendBindings(f) &&");
  });
});
