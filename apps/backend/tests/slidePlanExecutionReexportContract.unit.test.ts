import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AUTHORIZED_SNAPSHOT_REEXPORT,
  checkExecutionModuleExportContract,
  exportFromDeclarations,
  scanRuntimeLoads,
} from "./providerSpendRuntimeImportScan";

/**
 * A4-R3-4C.3.8B. Tests the REAL structural helper that `slidePlanStageAdapter.test.ts` applies to the actual
 * `slidePlanExecution.ts` (not an imitation). Every fixture is an in-memory string; no production file is mutated.
 *
 * Guarantee under test: the execution module may re-export EXACTLY the neutral snapshot module's schema and parser (runtime) and its
 * snapshot type (type-only) from EXACTLY "./slidePlanSnapshot"; zero such re-exports fails; no dynamic import(), require() or
 * unparseable syntax; and nothing imported from the stage adapter, planner/Claude transport, authorization config, registry or SDK is
 * exposed by a local export, alias, initializer or default export. Limits are documented in providerSpendRuntimeImportScan.ts.
 */
const ADAPTER = "../../lib/slides/planner/slidePlanStageAdapter";
const IMPORTS = [
  `import { preflightSlidePlanStage, runSlidePlanStage, type SlidePlanStageResult } from "${ADAPTER}";`,
  `import type { PlannerTransport } from "../../lib/slides/planner/realClaudeAdapter";`,
  `import type { ExperimentalAuthorization } from "../../lib/slides/planner/realPlannerConfig";`,
  `import { parseSlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`,
].join("\n");
const REEXPORT = `export {\n  slidePlanExecutionSnapshotSchema,\n  parseSlidePlanExecutionSnapshot,\n  type SlidePlanExecutionSnapshot,\n} from "./slidePlanSnapshot";`;
const LOCAL = [
  `export const SLIDE_PLAN_EXECUTION_VERSION = "r3-4b";`,
  `export interface Runtime { mode: "offline_test" }`,
  `export type Code = "A" | "B";`,
  `export function slidePlanFailure(c: Code): Code { return c; }`,
  `export async function runSlidePlanExecution(): Promise<unknown> { return runSlidePlanStage(); }`,
  `export const normalize = async (): Promise<unknown> => preflightSlidePlanStage();`,
].join("\n");
const src = (...parts: string[]): string => [IMPORTS, ...parts].join("\n");
const check = (s: string): string[] => checkExecutionModuleExportContract(s);
const rejected = (s: string, reason: RegExp): void => {
  const problems = check(s);
  expect(problems.length, "must be rejected").toBeGreaterThan(0);
  expect(problems.join("\n")).toMatch(reason);
};

describe("execution-module export contract: accepted", () => {
  it("P1 the exact compatibility re-export plus the legitimate local exports", () => {
    expect(check(src(REEXPORT, LOCAL))).toEqual([]);
  });
  it("P2 formatting and whitespace are irrelevant", () => {
    const oneLine = `export{slidePlanExecutionSnapshotSchema,parseSlidePlanExecutionSnapshot,type SlidePlanExecutionSnapshot}from"./slidePlanSnapshot";`;
    const spaced = `export   {\n\n   slidePlanExecutionSnapshotSchema ,\n\t parseSlidePlanExecutionSnapshot , type   SlidePlanExecutionSnapshot\n}\n   from   './slidePlanSnapshot'  ;`;
    expect(check(src(oneLine, LOCAL))).toEqual([]);
    expect(check(src(spaced, LOCAL))).toEqual([]);
  });
  it("P3 any order of the same exact symbols", () => {
    for (const names of [
      "type SlidePlanExecutionSnapshot, parseSlidePlanExecutionSnapshot, slidePlanExecutionSnapshotSchema",
      "parseSlidePlanExecutionSnapshot, type SlidePlanExecutionSnapshot, slidePlanExecutionSnapshotSchema",
    ])
      expect(check(src(`export { ${names} } from "./slidePlanSnapshot";`, LOCAL))).toEqual([]);
  });
  it("P4 comments containing prohibited syntax are not loads or exports", () => {
    const comments = [
      `// export * from "./evil"; require("x"); await import("y"); export { runSlidePlanStage };`,
      `/* export { a } from "../../lib/slides/planner/slidePlanStageAdapter"; import z = require("q"); */`,
      `/** @example export * as ns from "./evil" */`,
    ].join("\n");
    expect(check(src(comments, REEXPORT, LOCAL))).toEqual([]);
  });
  it("P5 string and template literals containing prohibited syntax are not loads or exports", () => {
    const strings = [
      `export const TEXT_A = 'export * from "./evil"; require("x"); import("y")';`,
      "export const TEXT_B = `export { runSlidePlanStage } from \"${ADAPTER}\"; export default runSlidePlanStage`;",
      `export const TEXT_C = "import x = require('q')";`,
    ].join("\n");
    expect(check(src(strings, REEXPORT, LOCAL))).toEqual([]);
  });
  it("P6 legitimate local exports remain permitted: functions and arrow functions that USE the adapter, constants, interfaces, types", () => {
    const more = [
      `export const handler = { run: async () => runSlidePlanStage() };`,
      `export function viaAlias() { const a = runSlidePlanStage; return a(); }`,
      `export default function offline() { return preflightSlidePlanStage(); }`,
    ].join("\n");
    expect(check(src(REEXPORT, LOCAL, more))).toEqual([]);
  });
  it("P7 the ACTUAL slidePlanExecution.ts satisfies the contract", () => {
    const actual = readFileSync(join(__dirname, "..", "src", "modules", "generation", "slidePlanExecution.ts"), "utf8");
    expect(check(actual)).toEqual([]);
    const decls = exportFromDeclarations(actual);
    expect(decls).toHaveLength(1);
    expect(decls[0]!.specifier).toBe("./slidePlanSnapshot");
    expect(decls[0]!.names.filter((n) => !n.typeOnly).map((n) => n.exported).sort()).toEqual([...AUTHORIZED_SNAPSHOT_REEXPORT.runtime].sort());
    expect(decls[0]!.names.filter((n) => n.typeOnly).map((n) => n.exported)).toEqual([...AUTHORIZED_SNAPSHOT_REEXPORT.types]);
  });
});

describe("execution-module export contract: the snapshot re-export is exact", () => {
  it("N1 zero authorized re-exports FAILS (removal of the compatibility contract needs a design decision)", () => {
    rejected(src(LOCAL), /missing authorized compatibility re-export/);
  });
  it("N2 a missing required symbol, runtime or type", () => {
    rejected(src(`export { parseSlidePlanExecutionSnapshot, type SlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /missing required symbol "slidePlanExecutionSnapshotSchema"/);
    rejected(src(`export { slidePlanExecutionSnapshotSchema, type SlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /missing required symbol "parseSlidePlanExecutionSnapshot"/);
    rejected(src(`export { slidePlanExecutionSnapshotSchema, parseSlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /missing required symbol "SlidePlanExecutionSnapshot"/);
  });
  it("N3 an additional symbol from the snapshot module", () => {
    rejected(src(`export { slidePlanExecutionSnapshotSchema, parseSlidePlanExecutionSnapshot, type SlidePlanExecutionSnapshot, somethingElse } from "./slidePlanSnapshot";`, LOCAL), /unexpected re-exported symbol "somethingElse"/);
  });
  it("N4 a duplicate symbol, and a duplicate declaration", () => {
    rejected(src(`export { slidePlanExecutionSnapshotSchema, slidePlanExecutionSnapshotSchema, parseSlidePlanExecutionSnapshot, type SlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /duplicate symbol "slidePlanExecutionSnapshotSchema"/);
    rejected(src(REEXPORT, REEXPORT, LOCAL), /duplicate export-from declarations/);
  });
  it("N5 an aliased exported symbol", () => {
    rejected(src(`export { slidePlanExecutionSnapshotSchema as schema, parseSlidePlanExecutionSnapshot, type SlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /aliased re-export \(slidePlanExecutionSnapshotSchema as schema\)/);
  });
  it("N6 a runtime symbol incorrectly exported as a type", () => {
    rejected(src(`export { type slidePlanExecutionSnapshotSchema, parseSlidePlanExecutionSnapshot, type SlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /"slidePlanExecutionSnapshotSchema" must be re-exported as a runtime symbol/);
  });
  it("N7 the type-only symbol incorrectly exported as a runtime symbol", () => {
    rejected(src(`export { slidePlanExecutionSnapshotSchema, parseSlidePlanExecutionSnapshot, SlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /"SlidePlanExecutionSnapshot" must be re-exported type-only/);
  });
  it("N8 the entire declaration marked type-only cannot substitute for the runtime exports", () => {
    rejected(src(`export type { slidePlanExecutionSnapshotSchema, parseSlidePlanExecutionSnapshot, SlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /declaration-level `export type`/);
  });
  it("N9 export *", () => {
    rejected(src(`export * from "./slidePlanSnapshot";`, LOCAL), /wildcard re-export/);
    rejected(src(REEXPORT, `export * from "./slidePlanSnapshot";`, LOCAL), /wildcard re-export|duplicate export-from/);
  });
  it("N10 export * as namespace", () => {
    rejected(src(`export * as snapshot from "./slidePlanSnapshot";`, LOCAL), /namespace re-export \(export \* as snapshot\)/);
  });
  it("N11 a default re-export", () => {
    rejected(src(`export { default } from "./slidePlanSnapshot";`, LOCAL), /default re-export/);
    rejected(src(`export { default as snapshot, slidePlanExecutionSnapshotSchema, parseSlidePlanExecutionSnapshot, type SlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`, LOCAL), /default re-export/);
  });
  it("N16 a lookalike specifier with an extension", () => {
    rejected(src(REEXPORT.replace('"./slidePlanSnapshot"', '"./slidePlanSnapshot.js"'), LOCAL), /unauthorized export-from "\.\/slidePlanSnapshot\.js"|missing authorized/);
  });
  it("N17 a lookalike specifier with a suffix, or a different directory", () => {
    rejected(src(REEXPORT.replace('"./slidePlanSnapshot"', '"./slidePlanSnapshotX"'), LOCAL), /unauthorized export-from "\.\/slidePlanSnapshotX"/);
    rejected(src(REEXPORT.replace('"./slidePlanSnapshot"', '"../generation/slidePlanSnapshot"'), LOCAL), /unauthorized export-from/);
  });
});

describe("execution-module export contract: other export-from declarations", () => {
  it("N12 a named re-export from the stage adapter", () => {
    rejected(src(REEXPORT, `export { runSlidePlanStage } from "${ADAPTER}";`, LOCAL), /re-export from prohibited module/);
    rejected(src(REEXPORT, `export { type SlidePlanStageResult } from "${ADAPTER}";`, LOCAL), /re-export from prohibited module/);
  });
  it("N13 a named re-export from the planner/Claude transport", () => {
    rejected(src(REEXPORT, `export { createClaudeMessagesTransport } from "../../lib/slides/planner/claudeMessagesTransport";`, LOCAL), /re-export from prohibited module/);
    rejected(src(REEXPORT, `export { createRealClaudeAdapter } from "../../lib/slides/planner/realClaudeAdapter";`, LOCAL), /re-export from prohibited module/);
  });
  it("N14 a named re-export from realPlannerConfig (experimental authorization)", () => {
    rejected(src(REEXPORT, `export { createExperimentalAuthorization } from "../../lib/slides/planner/realPlannerConfig";`, LOCAL), /re-export from prohibited module/);
  });
  it("N14b production provider registry and SDK re-exports", () => {
    rejected(src(REEXPORT, `export { getProvider } from "../../providers/ai/registry";`, LOCAL), /re-export from prohibited module/);
    rejected(src(REEXPORT, `export { default as Anthropic } from "@anthropic-ai/sdk";`, LOCAL), /re-export from prohibited module/);
  });
  it("N15 an additional unauthorized export-from declaration", () => {
    rejected(src(REEXPORT, `export { helper } from "./helper";`, LOCAL), /unauthorized export-from "\.\/helper"/);
  });
  it("N26 an additional type-only export-from declaration outside the exact contract", () => {
    rejected(src(REEXPORT, `export type { Helper } from "./helper";`, LOCAL), /unauthorized export-from "\.\/helper" \(type-only\)/);
  });
});

describe("execution-module export contract: runtime loading", () => {
  it("N18 dynamic import() with a literal argument", () => {
    rejected(src(REEXPORT, `export const lazy = () => import("../../lib/slides/planner/realClaudeAdapter");`, LOCAL), /dynamic import\(\) of/);
  });
  it("N19 dynamic import() with a non-literal argument", () => {
    rejected(src(REEXPORT, `export const lazy = (m: string) => import(m);`, LOCAL), /unresolved dynamic import\(\)/);
  });
  it("N20 require() calls, literal or not", () => {
    rejected(src(REEXPORT, `const t = require("../../lib/slides/planner/claudeMessagesTransport");`, LOCAL), /require\(\) of/);
    rejected(src(REEXPORT, `export const t = (m: string) => require(m);`, LOCAL), /require\(\) with a non-literal argument/);
  });
  it("N21 import-equals require syntax", () => {
    rejected(src(REEXPORT, `import transport = require("../../lib/slides/planner/claudeMessagesTransport");`, LOCAL), /import-equals require\(\)/);
  });
  it("N27 an unresolved relevant runtime load fails (it can never be silently ignored)", () => {
    const s = src(REEXPORT, `export async function lazy(name: string) { return await import(\`./\${name}\`); }`, LOCAL);
    expect(scanRuntimeLoads(s).unresolvedDynamic.length).toBeGreaterThan(0); // the existing scanner reports it; the contract fails on it
    rejected(s, /unresolved dynamic import\(\)/);
  });
  it("N28 malformed or unsupported syntax fails closed instead of passing silently", () => {
    rejected(src(`export { slidePlanExecutionSnapshotSchema, parseSlidePlanExecutionSnapshot, type SlidePlanExecutionSnapshot from "./slidePlanSnapshot";`, LOCAL), /unparseable source \(fail closed\)/);
    rejected(src(REEXPORT, `export const broken = ;`), /unparseable source \(fail closed\)/);
    rejected("", /missing authorized compatibility re-export/);
  });
});

describe("execution-module export contract: bypasses through local bindings", () => {
  it("N22 a prohibited imported binding exported locally", () => {
    rejected(src(REEXPORT, LOCAL, `export { runSlidePlanStage };`), /local export of prohibited binding "runSlidePlanStage"/);
    rejected(src(REEXPORT, LOCAL, `export { type SlidePlanStageResult };`), /local export of prohibited binding "SlidePlanStageResult"/);
  });
  it("N23 a prohibited imported ALIAS exported locally, and renamed local exports", () => {
    const aliased = [
      `import { runSlidePlanStage as run } from "${ADAPTER}";`,
      `import { parseSlidePlanExecutionSnapshot } from "./slidePlanSnapshot";`,
      REEXPORT,
      LOCAL.replace("runSlidePlanStage()", "run()"),
      `export { run };`,
    ].join("\n");
    rejected(aliased, /local export of prohibited binding "run"/);
    rejected(src(REEXPORT, LOCAL, `export { runSlidePlanStage as execute };`), /local export of prohibited binding "runSlidePlanStage" as "execute"/);
    rejected(src(REEXPORT, LOCAL, `import * as adapter from "${ADAPTER}";\nexport { adapter };`), /local export of prohibited binding "adapter"/);
  });
  it("N24 a prohibited binding assigned to an exported local alias", () => {
    rejected(src(REEXPORT, LOCAL, `export const execute = runSlidePlanStage;`), /exported variable "execute" exposes a prohibited binding/);
    rejected(src(REEXPORT, LOCAL, `export const bag = { run: runSlidePlanStage };`), /exported variable "bag" exposes a prohibited binding/);
    rejected(src(REEXPORT, LOCAL, `const a = runSlidePlanStage;\nconst b = a;\nexport { b as hidden };`), /local export of prohibited binding "b" as "hidden"/);
    rejected(src(REEXPORT, LOCAL, `const a = runSlidePlanStage;\nexport const c = a;`), /exported variable "c" exposes a prohibited binding/);
  });
  it("N25 a prohibited binding exposed by a default export", () => {
    rejected(src(REEXPORT, LOCAL, `export default runSlidePlanStage;`), /default export exposes a prohibited binding/);
    rejected(src(REEXPORT, LOCAL, `export default { run: runSlidePlanStage };`), /default export exposes a prohibited binding/);
    rejected(src(REEXPORT, LOCAL, `const alias = runSlidePlanStage;\nexport default alias;`), /default export exposes a prohibited binding/);
  });
});

describe("execution-module export contract: wiring and preserved assertions", () => {
  const stageTest = readFileSync(join(__dirname, "slidePlanStageAdapter.test.ts"), "utf8");
  it("slidePlanStageAdapter.test.ts applies THIS helper to the real slidePlanExecution.ts", () => {
    expect(stageTest).toMatch(/import \{ checkExecutionModuleExportContract \} from "\.\/providerSpendRuntimeImportScan";/);
    expect(stageTest).toMatch(/expect\(checkExecutionModuleExportContract\(readFileSync\(join\(src, "modules", "generation", "slidePlanExecution\.ts"\), "utf8"\)\)\)\.toEqual\(\[\]\);/);
  });
  it("the quote/job module keeps the original text assertion and the adapter import restrictions are unchanged", () => {
    expect(stageTest.split('expect(code).not.toMatch(/import\\s*\\(|require\\s*\\(|export\\s+\\*|export\\s*\\{[^}]*\\}\\s*from/);').length - 1).toBe(1);
    expect(stageTest).toContain('"{ preflightSlidePlanStage }"');
    expect(stageTest).toContain('"{ preflightSlidePlanStage, runSlidePlanStage, type SlidePlanStageResult, type StageUsage, }"');
    expect(stageTest).not.toMatch(/expect\(exec\)\.not\.toMatch\(\/import/);
  });
  it("exportFromDeclarations reports exact specifiers, names and type-only flags", () => {
    const d = exportFromDeclarations(src(REEXPORT, `export * as ns from "./a";\nexport type { T } from "./b";\nexport * from "./c";`));
    expect(d.map((x) => x.specifier)).toEqual(["./slidePlanSnapshot", "./a", "./b", "./c"]);
    expect(d[0]!.names).toEqual([
      { exported: "slidePlanExecutionSnapshotSchema", local: "slidePlanExecutionSnapshotSchema", typeOnly: false },
      { exported: "parseSlidePlanExecutionSnapshot", local: "parseSlidePlanExecutionSnapshot", typeOnly: false },
      { exported: "SlidePlanExecutionSnapshot", local: "SlidePlanExecutionSnapshot", typeOnly: true },
    ]);
    expect(d[1]!.namespaceName).toBe("ns");
    expect(d[2]!.declTypeOnly).toBe(true);
    expect(d[3]!.star).toBe(true);
  });
});
