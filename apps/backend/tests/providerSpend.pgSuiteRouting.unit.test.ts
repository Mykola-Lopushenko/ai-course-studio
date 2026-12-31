import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findStaticChainsTo, staticSpecifiers } from "./providerSpendImportGraph";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient, type PrismaRegistry } from "./providerSpendProdRouting";
import { assertConnectedToExpectedDb } from "./providerSpendPgTestKit";
import { callPositions, checkPgInitOrder, scanRuntimeLoads } from "./providerSpendRuntimeImportScan";

/**
 * A4-R3-4C.2.4. OFFLINE regression coverage for the real-PostgreSQL suite initialisation: the production Prisma singleton must
 * be routed to the dedicated database BEFORE any module that imports it is evaluated. No connection is ever made here.
 *
 * Failure this guards against (A4-R3-4C.2.4): `slidePlanSpendBindings` statically reached `src/lib/prisma` (via slidePlanExecution; since
 * A4-R3-4C.3 it no longer does, but the dynamic-import ordering stays mandatory). Evaluating
 * that module creates `new PrismaClient()` from the DEFAULT DATABASE_URL, so the real R3-4A services (`findOwnedCourse`, quotes,
 * jobs) queried the application database while the fixtures lived in the dedicated one ("Course not found").
 */
const testsDir = __dirname;
const srcDir = join(testsDir, "..", "src");
const isProdPrisma = (f: string) => f.replace(/\\/g, "/").endsWith("/src/lib/prisma.ts");
const rel = (f: string) => f.replace(/\\/g, "/").replace(/^.*\/apps\/backend\//, "");

describe("production Prisma singleton routing helpers", () => {
  it("registers the dedicated client on an empty registry", () => {
    const reg: PrismaRegistry = {};
    const dedicated = {};
    registerProductionPrismaClient(reg, dedicated);
    expect(reg.prisma).toBe(dedicated);
  });
  it("is idempotent for the same client", () => {
    const dedicated = {};
    const reg: PrismaRegistry = { prisma: dedicated };
    expect(() => registerProductionPrismaClient(reg, dedicated)).not.toThrow();
    expect(reg.prisma).toBe(dedicated);
  });
  it("REFUSES when another client (for example the application-database singleton) is already registered, leaving it untouched", () => {
    const primary = {};
    const reg: PrismaRegistry = { prisma: primary };
    expect(() => registerProductionPrismaClient(reg, {})).toThrow(/already registered/);
    expect(reg.prisma).toBe(primary);
  });
  it.each([undefined, null, "client", 5])("refuses a missing or non-object dedicated client %s", (v) => {
    expect(() => registerProductionPrismaClient({}, v)).toThrow(/dedicated Prisma client is missing/);
  });
  it("the singleton identity check passes only for the very same object", () => {
    const d = {};
    expect(() => assertProductionSingletonIsDedicated(d, d)).not.toThrow();
    expect(() => assertProductionSingletonIsDedicated({}, d)).toThrow(/not the dedicated test client/);
    expect(() => assertProductionSingletonIsDedicated(new Proxy(d, {}), d)).toThrow(); // a wrapper is not the registered client
    expect(() => assertProductionSingletonIsDedicated(undefined, d)).toThrow();
  });
  it("error messages never echo URLs or credentials", () => {
    const reg: PrismaRegistry = { prisma: { url: "postgresql://u:SECRETPW@localhost:5432/ai_course_builder" } };
    try {
      registerProductionPrismaClient(reg, {});
    } catch (e) {
      expect((e as Error).message).not.toMatch(/SECRETPW|postgresql:|ai_course_builder/);
    }
  });
  it("the post-connect database identity check fails for the wrong database and passes for the expected one", async () => {
    const stub = (d: string) => ({ $queryRawUnsafe: async () => [{ d }] }) as never;
    await expect(assertConnectedToExpectedDb(stub("provider_spend_r3_test_a1"), "provider_spend_r3_test_a1")).resolves.toBeUndefined();
    await expect(assertConnectedToExpectedDb(stub("ai_course_builder"), "provider_spend_r3_test_a1")).rejects.toThrow();
  });
});

describe("static import graph scanner", () => {
  const dir = mkdtempSync(join(tmpdir(), "r34c24-graph-"));
  const write = (name: string, text: string) => {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const target = (f: string) => f.replace(/\\/g, "/").endsWith("/prisma.ts");
  write("prisma.ts", "export const prisma = 1;\n");

  it("finds a transitive runtime import and reports the chain", () => {
    write("c.ts", 'import { prisma } from "./prisma";\nexport const c = prisma;\n');
    write("b.ts", 'import { c } from "./c";\nexport const b = c;\n');
    const a = write("a.ts", 'import { b } from "./b";\nexport const a = b;\n');
    const chains = findStaticChainsTo(a, target);
    expect(chains).toHaveLength(1);
    expect(chains[0]!.map((f) => f.replace(/\\/g, "/").split("/").pop())).toEqual(["a.ts", "b.ts", "c.ts"]);
  });
  it("ignores type-only imports and exports", () => {
    const e = write("e1.ts", 'import type { X } from "./prisma";\nexport type { Y } from "./prisma";\n');
    expect(findStaticChainsTo(e, target)).toEqual([]);
  });
  it("does NOT follow dynamic imports (they run after the environment is prepared)", () => {
    const e = write("e2.ts", 'export async function load() { return import("./prisma"); }\n');
    expect(findStaticChainsTo(e, target)).toEqual([]);
  });
  it("counts a mixed `import { type A, b }` and multi-line imports as runtime", () => {
    const m = write("e3.ts", 'import {\n  type A,\n  prisma,\n} from "./prisma";\n');
    expect(findStaticChainsTo(m, target)).toHaveLength(1);
  });
  it("follows `export * from`, side-effect imports and default-plus-named imports", () => {
    expect(findStaticChainsTo(write("e4.ts", 'export * from "./prisma";\n'), target)).toHaveLength(1);
    expect(findStaticChainsTo(write("e5.ts", 'import "./prisma";\n'), target)).toHaveLength(1);
    expect(findStaticChainsTo(write("e6.ts", 'import d, { prisma } from "./prisma";\n'), target)).toHaveLength(1);
  });
  it("ignores commented-out imports and package imports, and terminates on cycles", () => {
    write("cy1.ts", 'import "./cy2";\n');
    write("cy2.ts", 'import "./cy1";\n// import "./prisma";\n/* import "./prisma"; */\nimport { z } from "zod";\n');
    expect(findStaticChainsTo(join(dir, "cy1.ts"), target)).toEqual([]);
  });
  it("staticSpecifiers lists only static specifiers", () => {
    expect(staticSpecifiers('import a from "./a";\nimport type { B } from "./b";\nconst c = await import("./c");\nexport * from "./d";\n')).toEqual(["./a", "./d"]);
  });
});

describe("the real-PostgreSQL suites cannot statically evaluate the production Prisma singleton", () => {
  const pgSuites = [
    "providerSpend.service.postgres.integration.test.ts",
    "providerSpendHardening.postgres.integration.test.ts",
    "providerSpendFoundation.postgres.integration.test.ts",
    "slidePlanAvailability.postgres.integration.test.ts", // A4-R3-4C.3
    "slidePlanGeneration.postgres.integration.test.ts", // A4-R3-4C.3.4
    "slidePlanExecution.postgres.integration.test.ts", // A4-R3-4C.3.4
    "providerSpend.finalIntegrity.postgres.integration.test.ts", // A4-R3-4C.3.4
  ];
  it("sanity: the scanner DOES find static chains to lib/prisma for modules that import it (the real services)", () => {
    const chains = findStaticChainsTo(join(srcDir, "modules", "generation", "generation.service.ts"), isProdPrisma);
    expect(chains.length).toBeGreaterThan(0);
    const viaExecution = findStaticChainsTo(join(srcDir, "modules", "generation", "slidePlanExecution.ts"), isProdPrisma);
    expect(viaExecution.length).toBeGreaterThan(0); // the original 4C.2.4 failure chain still exists for the OFFLINE executor
  });
  it("A4-R3-4C.3: the spend bindings, neutral parser, neutral registry and availability gate no longer reach lib/prisma statically", () => {
    for (const rel2 of [
      ["modules", "providerSpend", "slidePlanSpendBindings.ts"],
      ["modules", "generation", "slidePlanSnapshot.ts"],
      ["modules", "generation", "slidePlanGenerationSettings.ts"],
      ["lib", "providerModels", "verifiedModels.ts"],
      ["modules", "slidePlanAvailability", "slidePlanAvailability.gate.ts"],
      ["modules", "slidePlanAvailability", "slidePlanProduction.config.ts"],
    ])
      expect(findStaticChainsTo(join(srcDir, ...rel2), isProdPrisma), rel2.join("/")).toEqual([]);
  });
  it.each(pgSuites)("%s has NO static runtime import path to src/lib/prisma", (file) => {
    const chains = findStaticChainsTo(join(testsDir, file), isProdPrisma);
    expect(chains.map((c) => c.map(rel).join(" -> "))).toEqual([]);
  });
  it("the shared kit and guard also have no static path to src/lib/prisma", () => {
    for (const f of ["providerSpendPgTestKit.ts", "providerSpendDbGuard.ts", "providerSpendProdRouting.ts", join("helpers", "slidePlanAvailabilityFixture.ts"), join("helpers", "providerSpendFinalIntegrity.ts")])
      expect(findStaticChainsTo(join(testsDir, f), isProdPrisma), f).toEqual([]);
  });
  it("A4-R3-4C.3: the availability PostgreSQL suite registers the dedicated client, THEN imports lib/prisma, THEN the services (source order), and imports no service statically", () => {
    const text = readFileSync(join(testsDir, "slidePlanAvailability.postgres.integration.test.ts"), "utf8");
    const reg = text.indexOf("registerProductionPrismaClient(globalThis");
    const prismaImport = text.indexOf('await import("../src/lib/prisma")');
    const identity = text.indexOf("assertProductionSingletonIsDedicated(prismaModule.prisma, admin)");
    const dbName = text.indexOf("assertConnectedToExpectedDb(prismaModule.prisma");
    const gen = text.indexOf('await import("../src/modules/generation/generation.service")');
    const firstFixture = text.indexOf("await newTenant()");
    expect([reg, prismaImport, identity, dbName, gen].every((i) => i > 0)).toBe(true);
    expect(reg).toBeLessThan(prismaImport);
    expect(prismaImport).toBeLessThan(identity);
    expect(identity).toBeLessThan(dbName);
    expect(dbName).toBeLessThan(gen);
    expect(gen).toBeLessThan(text.indexOf("avail = await import("));
    expect(text.indexOf("avail = await import(")).toBeLessThan(text.indexOf("initialized = true"));
    expect(firstFixture).toBeGreaterThan(gen);
    // no static runtime import of any src module (only type imports and the test helpers)
    const staticSrc = text.split("\n").filter((l) => /^import (?!type\b)[^;]*from "\.\.\/src\//.test(l));
    expect(staticSrc.filter((l) => !/@prisma\/client/.test(l)), staticSrc.join("\n")).toEqual([]);
    // teardown is lifecycle-aware and always disconnects
    expect(text).toContain("if (!initialized)");
    expect(text).toMatch(/finally\s*\{\s*await admin\?\.\$disconnect\(\);/);
    // scenarios: counted, so a silently deleted one is noticed
    expect((text.match(/^\s+it\(/gm) ?? []).length).toBe(10);
  });
  it("the multi-session suite registers the dedicated client, THEN imports lib/prisma, THEN the real services (source order)", () => {
    const text = readFileSync(join(testsDir, "providerSpend.service.postgres.integration.test.ts"), "utf8");
    const reg = text.indexOf("registerProductionPrismaClient(globalThis");
    const prismaImport = text.indexOf('await import("../src/lib/prisma")');
    const identity = text.indexOf("assertProductionSingletonIsDedicated(prismaModule.prisma, admin)");
    const dbName = text.indexOf("assertConnectedToExpectedDb(prismaModule.prisma");
    const gen = text.indexOf('await import("../src/modules/generation/generation.service")');
    const bind = text.indexOf('await import("../src/modules/providerSpend/slidePlanSpendBindings")');
    const firstFixture = text.indexOf("const tenant = await newTenant()"); // the first fixture written by beforeAll itself
    for (const i of [reg, prismaImport, identity, dbName, gen, bind, firstFixture]) expect(i).toBeGreaterThan(-1);
    expect(reg).toBeLessThan(prismaImport);
    expect(prismaImport).toBeLessThan(identity);
    expect(identity).toBeLessThan(dbName);
    expect(dbName).toBeLessThan(gen);
    expect(gen).toBeLessThan(bind);
    expect(bind).toBeLessThan(firstFixture);
    expect(text).not.toMatch(/^import[^;]*from "\.\.\/src\/modules\/providerSpend\/slidePlanSpendBindings"/m);
  });
  it("the multi-session suite only builds its clients with an explicit dedicated URL and never from DATABASE_URL", () => {
    const text = readFileSync(join(testsDir, "providerSpend.service.postgres.integration.test.ts"), "utf8");
    expect(text).not.toMatch(/process\.env\.DATABASE_URL|new PrismaClient\(\s*\)/);
    expect((text.match(/newSessionClient\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
  it("teardown is lifecycle-aware: workload assertions only after a completed initialisation, clients always disconnected", () => {
    const text = readFileSync(join(testsDir, "providerSpend.service.postgres.integration.test.ts"), "utf8");
    const after = text.slice(text.indexOf("afterAll(async () => {"));
    expect(after.indexOf("if (!initialized)")).toBeGreaterThan(-1);
    expect(after.indexOf("if (!initialized)")).toBeLessThan(after.indexOf("ONE gate"));
    expect(after).toMatch(/finally\s*\{[\s\S]*Promise\.allSettled[\s\S]*\$disconnect/);
    expect(text.indexOf("initialized = true;")).toBeGreaterThan(text.indexOf('data: { status: "CANCELLED" }')); // set only after the last setup step
    for (const must of ["every authorisation must be resolved", "unregistered UNKNOWN_COST residue", "all covered slide-plan sends must share ONE gate"])
      expect(text, must).toContain(must);
  });
  it("all 38 scenarios are still present (35 original + 13b, 32 and 33 from R3-4C.4C.1)", () => {
    const text = readFileSync(join(testsDir, "providerSpend.service.postgres.integration.test.ts"), "utf8");
    expect((text.match(/^ {2}it\(/gm) ?? []).length).toBe(38);
  });
});

describe("A4-R3-4C.3.4: generation and execution PostgreSQL suites (routing, guard, lifecycle)", () => {
  const suites: [string, number][] = [
    ["slidePlanGeneration.postgres.integration.test.ts", 12], // F82 (Fix7): +1 separate foreign-workspace rejection test
    // R3-4D.4.C.2: 10 plain `it(` declarations (9 historical + 1 R3-4D.4 test). The count is of PLAIN declarations (exactly the regex below), which is also the registered count for this file (no loops, no it.each).
    ["slidePlanExecution.postgres.integration.test.ts", 10],
  ];
  it.each(suites)("%s: validated URL -> dedicated client -> register -> lib/prisma -> identity -> db name -> services (syntax-aware order)", (file, count) => {
    const text = readFileSync(join(testsDir, file), "utf8");
    // a static src import is acceptable only when its own static closure cannot reach src/lib/prisma (proved by the import graph, not assumed)
    const staticSrcAllowed = (spec: string) => {
      const f = join(testsDir, `${spec}.ts`);
      return existsSync(f) && findStaticChainsTo(f, isProdPrisma).length === 0;
    };
    expect(checkPgInitOrder(text, { guardCall: "slidePlanDedicatedPgTestSetup", staticSrcAllowed })).toEqual([]);
    expect(text).toContain('failVisiblyIfRejected("A4-R3-4');
    const { loads } = scanRuntimeLoads(text);
    const services = loads.filter((l) => (l.kind === "dynamic" || l.kind === "require") && /src\//.test(l.specifier) && !/src\/lib\/prisma$/.test(l.specifier));
    const singletonDb = callPositions(text, "assertConnectedToExpectedDb", /prismaModule\.prisma/)[0]!;
    expect(services.length).toBeGreaterThan(0);
    expect(Math.min(...services.map((l) => l.pos))).toBeGreaterThan(singletonDb); // the EARLIEST runtime service load, not the last
    expect(text).not.toMatch(/process\.env\.DATABASE_URL|new PrismaClient\(\s*\)|globalThis\.prisma\s*=/);
    const staticSrc = scanRuntimeLoads(text).loads.filter((l) => l.kind === "static" && /src\//.test(l.specifier));
    for (const l of staticSrc) expect(staticSrcAllowed(l.specifier), l.specifier).toBe(true); // every static src import is proven prisma-free
    expect((text.match(/^\s+it\(/gm) ?? []).length).toBe(count);
  });
  it.each(suites)("%s: teardown is lifecycle-aware and always disconnects, with no unscoped deletion", (file) => {
    const text = readFileSync(join(testsDir, file), "utf8");
    const after = text.slice(text.indexOf("afterAll("));
    expect(after).toContain("if (initialized)");
    expect(after).toMatch(/finally\s*\{\s*await prisma\?\.\$disconnect\(\);/);
    expect(text).not.toMatch(/deleteMany\(\s*\)|TRUNCATE|DROP\s+(DATABASE|TABLE)|DISABLE\s+TRIGGER/i);
  });
  it("the final-integrity suite is read-only, identity-checked, independent of src/, and never touches DATABASE_URL", () => {
    const text = readFileSync(join(testsDir, "providerSpend.finalIntegrity.postgres.integration.test.ts"), "utf8");
    expect(text).toContain("dedicatedPgTestSetup()");
    expect(text).toContain("SET TRANSACTION READ ONLY");
    expect(text.indexOf("assertConnectedToExpectedDb(db")).toBeLessThan(text.indexOf("SET TRANSACTION READ ONLY"));
    expect(text).not.toMatch(/process\.env\.DATABASE_URL|\.\.\/src\/|deleteMany|\.create\(|\.update\(|INSERT|UPDATE |DELETE |TRUNCATE/);
    expect(text).toMatch(/finally|afterAll/);
    const helper = readFileSync(join(testsDir, "helpers", "providerSpendFinalIntegrity.ts"), "utf8");
    expect(helper).not.toMatch(/from "\.\.\/\.\.\/src|from "@prisma|providerSpend\.accounting/);
  });
});

describe("A4-R3-4C.3.5: syntax-aware runtime-import scanner and initialisation-order checker (synthetic sources)", () => {
  const good = (middle = "", services = 'svc = await import("../src/modules/generation/slidePlanGeneration");') => `
import type { X } from "../src/types";
let svc: typeof import("../src/modules/generation/slidePlanGeneration"); // typeof import is a TYPE
// import("../src/modules/generation/comment")
const note = 'import("../src/modules/generation/string")';
let initialized = false;
beforeAll(async () => {
  const setup = slidePlanDedicatedPgTestSetup();
  const prisma = new PrismaClient({ datasources: { db: { url: setup.url } } });
  await assertConnectedToExpectedDb(prisma, setup.dbName);
  registerProductionPrismaClient(globalThis, prisma);
  const prismaModule = await import("../src/lib/prisma");
  assertProductionSingletonIsDedicated(prismaModule.prisma, prisma);
  await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName);
  ${middle}
  ${services}
  initialized = true;
});`;
  const check = (s: string) => checkPgInitOrder(s, { guardCall: "slidePlanDedicatedPgTestSetup" });
  it("accepts a type-only import, a typeof import() type, comments and strings before initialisation", () => {
    expect(check(good())).toEqual([]);
    expect(scanRuntimeLoads(good()).loads.map((l) => l.specifier)).toEqual(["../src/lib/prisma", "../src/modules/generation/slidePlanGeneration"]);
  });
  it("rejects a runtime service import before database identity verification", () => {
    const bad = good().replace("beforeAll(async () => {", 'beforeAll(async () => {\n  const early = await import("../src/modules/generation/generation.service");');
    expect(check(bad).join("|")).toMatch(/precedes the singleton database-identity check/);
  });
  it("an earlier unsafe runtime import cannot be hidden by a later safe one", () => {
    const bad = good('const later = await import("../src/modules/generation/slidePlanExecution");').replace("beforeAll(async () => {", 'beforeAll(async () => {\n  await import("../src/modules/generation/generation.worker");');
    expect(check(bad).filter((p) => /generation\.worker/.test(p))).toHaveLength(1);
  });
  it("accepts a runtime service import after database identity verification, including require()", () => {
    expect(check(good("const r = require(\"../src/modules/x/y\");"))).toEqual([]);
  });
  it("a static src import is allowed only when the caller proves it prisma-free", () => {
    const src = 'import { m } from "../src/lib/slides/mockSlidePlanner";\n' + good();
    expect(check(src).join("|")).toMatch(/static runtime import of \.\.\/src\/lib\/slides\/mockSlidePlanner/);
    expect(checkPgInitOrder(src, { guardCall: "slidePlanDedicatedPgTestSetup", staticSrcAllowed: (s) => s.endsWith("mockSlidePlanner") })).toEqual([]);
    expect(checkPgInitOrder(src, { guardCall: "slidePlanDedicatedPgTestSetup", staticSrcAllowed: () => false }).length).toBe(1);
  });
  it("rejects a static runtime import of a service or of lib/prisma, but not a type-only one", () => {
    expect(check('import { svc } from "../src/modules/generation/slidePlanGeneration";\n' + good()).join("|")).toMatch(/static runtime import/);
    expect(check('import { prisma } from "../src/lib/prisma";\n' + good()).join("|")).toMatch(/static runtime import of src\/lib\/prisma/);
    expect(check('import type { svc } from "../src/modules/generation/slidePlanGeneration";\nimport { type T } from "node:fs";\n' + good())).toEqual([]);
  });
  it("rejects lib/prisma loaded before registration and reports unresolvable dynamic imports", () => {
    const early = good().replace("beforeAll(async () => {", 'beforeAll(async () => {\n  await import("../src/lib/prisma");');
    expect(check(early).join("|")).toMatch(/loaded before the dedicated client was registered/);
    expect(check(good('const m = await import(name);')).join("|")).not.toMatch(/unresolvable/); // after identity: allowed
    expect(check(good().replace("beforeAll(async () => {", "beforeAll(async () => {\n  await import(name);")).join("|")).toMatch(/unresolvable dynamic import/);
  });
  it("fails visibly when a required step is missing", () => {
    for (const [needle, label] of [
      ["registerProductionPrismaClient(globalThis, prisma);", "registerProductionPrismaClient"],
      ["assertProductionSingletonIsDedicated(prismaModule.prisma, prisma);", "singleton object-identity"],
      ["await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName);", "singleton database-identity"],
      ["initialized = true;", "initialized = true"],
    ] as const)
      expect(check(good().replace(needle, "")).join("|"), label).toMatch(new RegExp(`missing required initialisation step: .*${label}`));
    expect(check(good().replace('svc = await import("../src/modules/generation/slidePlanGeneration");', "")).join("|")).toMatch(/no runtime service load/);
  });
  it("rejects wrong order of the identity steps and services loaded after `initialized = true`", () => {
    expect(check(good().replace("assertProductionSingletonIsDedicated(prismaModule.prisma, prisma);", "").replace("initialized = true;", "assertProductionSingletonIsDedicated(prismaModule.prisma, prisma);\n  initialized = true;")).join("|")).toMatch(/order violation/);
    expect(check(good().replace("initialized = true;", "") + "\ninitialized = true;\nconst z = await import('../src/modules/generation/late');").join("|")).toMatch(/follows "initialized = true"|order violation/);
  });
  it("supports Windows-style (escaped backslash) and POSIX specifiers", () => {
    const win = good().replaceAll("../src/lib/prisma", "..\\\\src\\\\lib\\\\prisma").replaceAll("../src/modules/generation/slidePlanGeneration", "..\\\\src\\\\modules\\\\x");
    expect(win).toContain("..\\\\src");
    expect(scanRuntimeLoads(win).loads.map((l) => l.specifier)).toContain("..\\src\\lib\\prisma");
    expect(check(win)).toEqual([]);
    expect(check(good())).toEqual([]);
  });
  it("keeps detecting every supported runtime form", () => {
    const forms = scanRuntimeLoads('import a from "./a";\nimport "./b";\nexport * from "./c";\nexport { d } from "./d";\nconst e = import("./e");\nconst f = require("./f");\nimport type g from "./g";\nexport type { h } from "./h";\nlet i: typeof import("./i");');
    expect(forms.loads.map((l) => `${l.kind}:${l.specifier}`)).toEqual(["static:./a", "static:./b", "reexport:./c", "reexport:./d", "dynamic:./e", "require:./f"]);
  });
});
