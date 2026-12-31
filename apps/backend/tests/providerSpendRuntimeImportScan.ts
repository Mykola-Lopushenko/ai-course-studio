import ts from "typescript";

/**
 * A4-R3-4C.3.5. Syntax-aware (TypeScript parser) scanner for RUNTIME module loading and PostgreSQL-suite initialisation order.
 * It replaces text `indexOf` searches that could not tell `let x: typeof import("m")` (a type, never executed) from `await import("m")`.
 *
 * Counts as runtime: non-type-only `import ... from`, bare `import "m"`, non-type-only `export ... from`, `import("m")` calls and
 * `require("m")` calls with a string-literal argument. Does NOT count: `import type`, `export type ... from`, `typeof import("m")`
 * and every other import TYPE node, comments, and string/template text. A call whose argument is not a string literal cannot be
 * resolved statically and is reported as `unresolvedDynamic` (never silently ignored).
 */
export interface RuntimeLoad { specifier: string; pos: number; kind: "static" | "reexport" | "dynamic" | "require" }
export interface RuntimeScan { loads: RuntimeLoad[]; unresolvedDynamic: number[] }

const strArg = (n: ts.CallExpression): string | undefined => {
  const a = n.arguments[0];
  return a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) ? a.text : undefined;
};

export function scanRuntimeLoads(source: string): RuntimeScan {
  const sf = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const loads: RuntimeLoad[] = [];
  const unresolvedDynamic: number[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const c = n.importClause;
      const typeOnly = c?.isTypeOnly === true;
      if (!typeOnly) loads.push({ specifier: n.moduleSpecifier.text, pos: n.getStart(sf), kind: "static" }); // `import { type A, b }` stays runtime (conservative)
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      if (!n.isTypeOnly) loads.push({ specifier: n.moduleSpecifier.text, pos: n.getStart(sf), kind: "reexport" });
    } else if (ts.isCallExpression(n)) {
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const s = strArg(n);
        if (s === undefined) unresolvedDynamic.push(n.getStart(sf));
        else loads.push({ specifier: s, pos: n.getStart(sf), kind: "dynamic" });
      } else if (ts.isIdentifier(n.expression) && n.expression.text === "require") {
        const s = strArg(n);
        if (s !== undefined) loads.push({ specifier: s, pos: n.getStart(sf), kind: "require" });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  loads.sort((a, b) => a.pos - b.pos);
  return { loads, unresolvedDynamic };
}

const calleeName = (n: ts.CallExpression): string | undefined =>
  ts.isIdentifier(n.expression) ? n.expression.text : ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : undefined;

/** Source offsets of every call to `name(...)` (identifier or property call), in source order. */
export function callPositions(source: string, name: string, argText?: RegExp): number[] {
  const sf = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: number[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && calleeName(n) === name && (!argText || argText.test(n.arguments[0]?.getText(sf) ?? ""))) out.push(n.getStart(sf));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out.sort((a, b) => a - b);
}
export function newExpressionPositions(source: string, ctor: string): number[] {
  const sf = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: number[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === ctor) out.push(n.getStart(sf));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out.sort((a, b) => a - b);
}
export function assignmentPositions(source: string, lhs: string, rhsText: string): number[] {
  const sf = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: number[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.left.getText(sf) === lhs && n.right.getText(sf) === rhsText) out.push(n.getStart(sf));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out.sort((a, b) => a - b);
}

const isPrismaSpec = (s: string) => /(^|\/)src\/lib\/prisma$/.test(s.replace(/\\/g, "/"));
const isSrcSpec = (s: string) => /(^|\/)src\//.test(s.replace(/\\/g, "/"));

/**
 * Checks the mandatory PostgreSQL-suite initialisation order and returns human-readable problems (empty = the order is proven
 * by SOURCE POSITION of runtime expressions; this establishes written order, not execution, and cannot see conditional control flow).
 * Required order: guard < dedicated client created < its database identity < register < runtime import of lib/prisma <
 * singleton identity < singleton database identity < EVERY other runtime load of src/ < `initialized = true`.
 * The EARLIEST runtime src load other than lib/prisma is compared, so an early unsafe import cannot be masked by a later safe one.
 * Static src imports are rejected unless `staticSrcAllowed` vouches for them (the real-tree test passes a predicate backed by the static import graph).
 */
export function checkPgInitOrder(source: string, o: { guardCall: string; staticSrcAllowed?: (specifier: string) => boolean }): string[] {
  const problems: string[] = [];
  const { loads, unresolvedDynamic } = scanRuntimeLoads(source);
  const guard = callPositions(source, o.guardCall)[0];
  const create = newExpressionPositions(source, "PrismaClient")[0];
  const clientIdentity = callPositions(source, "assertConnectedToExpectedDb", /^prisma$/)[0];
  const register = callPositions(source, "registerProductionPrismaClient")[0];
  const prismaLoad = loads.find((l) => isPrismaSpec(l.specifier));
  const singleton = callPositions(source, "assertProductionSingletonIsDedicated")[0];
  const singletonDb = callPositions(source, "assertConnectedToExpectedDb", /prismaModule\.prisma/)[0];
  const init = assignmentPositions(source, "initialized", "true")[0];
  const named: [string, number | undefined][] = [
    ["dedicated guard call", guard], ["dedicated PrismaClient creation", create], ["dedicated client identity check", clientIdentity],
    ["registerProductionPrismaClient", register], ["runtime load of src/lib/prisma", prismaLoad?.pos], ["singleton object-identity check", singleton],
    ["singleton database-identity check", singletonDb], ["initialized = true", init],
  ];
  for (const [label, pos] of named) if (pos === undefined) problems.push(`missing required initialisation step: ${label}`);
  if (problems.length) return problems;
  const chain: [string, number][] = named.map(([l, p]) => [l, p!]);
  // required relative order (guard, create, clientIdentity, register, prismaLoad, singleton, singletonDb, init)
  const order = ["dedicated guard call", "dedicated PrismaClient creation", "dedicated client identity check", "registerProductionPrismaClient", "runtime load of src/lib/prisma", "singleton object-identity check", "singleton database-identity check", "initialized = true"];
  const at = (l: string) => chain.find(([x]) => x === l)![1];
  for (let i = 1; i < order.length; i++) if (!(at(order[i - 1]!) < at(order[i]!))) problems.push(`order violation: "${order[i - 1]}" must precede "${order[i]}"`);
  const services = loads.filter((l) => isSrcSpec(l.specifier) && !isPrismaSpec(l.specifier));
  if (!services.some((l) => l.kind === "dynamic" || l.kind === "require")) problems.push("no runtime service load found after initialisation");
  for (const s of services) {
    if (s.kind === "static" || s.kind === "reexport") {
      // a static src import is evaluated at module load, before ANY initialisation: allowed only if the caller proves (import graph) that it cannot reach lib/prisma
      if (!(o.staticSrcAllowed?.(s.specifier) ?? false)) problems.push(`static runtime import of ${s.specifier} is evaluated before any initialisation`);
    }
    else if (s.pos < at("singleton database-identity check")) problems.push(`runtime load of ${s.specifier} precedes the singleton database-identity check`);
    else if (s.pos > at("initialized = true")) problems.push(`runtime load of ${s.specifier} follows "initialized = true"`);
  }
  for (const p of unresolvedDynamic) if (p < at("singleton database-identity check")) problems.push("unresolvable dynamic import before the singleton database-identity check");
  const prismaLoads = loads.filter((l) => isPrismaSpec(l.specifier));
  for (const l of prismaLoads) if (l.kind === "static") problems.push("static runtime import of src/lib/prisma");
  if (prismaLoads.some((l) => l.pos < at("registerProductionPrismaClient"))) problems.push("src/lib/prisma loaded before the dedicated client was registered");
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// A4-R3-4C.3.8B. Structural export contract for the offline execution module (`slidePlanExecution.ts`).
//
// It REPLACES a text regex that rejected every `export { ... } from`, including the approved neutral-snapshot compatibility
// re-export (D-C3.2). The contract below is an exact structural allowlist, not a permission: the snapshot module's schema and
// parser (runtime) and its type may be re-exported, nothing else may be. Zero authorized re-exports FAILS (removal needs a
// design decision), and syntax that cannot be parsed FAILS CLOSED.
//
// Limits (deliberately narrow; this is not a JavaScript security analyzer): it inspects syntax of ONE file. It does not follow
// bindings across files, evaluate computed expressions, or see `eval`, `Function(...)`, `module.require`, getters, class
// `extends` of imported bindings or aliasing through destructuring/object spreads. Those remain covered by the neighbouring
// text assertions (no mention of `runSlidePlanStage` outside the adapter/executor, hard-coded offline mode, etc.) and by review.
// ---------------------------------------------------------------------------------------------------------------------------------
export interface ExportFromName { exported: string; local: string; typeOnly: boolean }
export interface ExportFromDeclaration {
  specifier: string;
  declTypeOnly: boolean;
  star: boolean;
  namespaceName: string | undefined;
  names: ExportFromName[];
  pos: number;
}

/** Every `export ... from "m"` declaration (value or type-only), with its exact specifier list, in source order. */
export function exportFromDeclarations(source: string): ExportFromDeclaration[] {
  const sf = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: ExportFromDeclaration[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const c = n.exportClause;
      out.push({
        specifier: n.moduleSpecifier.text,
        declTypeOnly: n.isTypeOnly,
        star: c === undefined,
        namespaceName: c !== undefined && ts.isNamespaceExport(c) ? c.name.text : undefined,
        names:
          c !== undefined && ts.isNamedExports(c)
            ? c.elements.map((e) => ({ exported: e.name.text, local: (e.propertyName ?? e.name).text, typeOnly: e.isTypeOnly }))
            : [],
        pos: n.getStart(sf),
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out.sort((a, b) => a.pos - b.pos);
}

export const AUTHORIZED_SNAPSHOT_REEXPORT = Object.freeze({
  specifier: "./slidePlanSnapshot",
  runtime: Object.freeze(["slidePlanExecutionSnapshotSchema", "parseSlidePlanExecutionSnapshot"]),
  types: Object.freeze(["SlidePlanExecutionSnapshot"]),
});

/** Modules whose bindings must never leave the execution module (adapter entry points, planner/Claude transport, authorization, provider registry, SDK). */
export const PROHIBITED_EXPORT_SOURCE = /(^|\/)(slidePlanStageAdapter|realClaudeAdapter|realPlannerConfig|claudeMessagesTransport|registry)$|^@anthropic-ai\//;
const specKey = (s: string): string => s.replace(/\.[cm]?[jt]s$/, "");

const isFunctionLike = (n: ts.Node): boolean =>
  ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n) || ts.isConstructorDeclaration(n);

/** Identifier references in `node` that are evaluated when the node itself is evaluated (not inside a function body, type, or property-name position). */
function evaluatedReferences(node: ts.Node): string[] {
  const refs: string[] = [];
  const visit = (n: ts.Node): void => {
    if (isFunctionLike(n) || ts.isTypeNode(n)) return;
    if (ts.isPropertyAccessExpression(n)) return visit(n.expression);
    if (ts.isPropertyAssignment(n)) {
      if (ts.isComputedPropertyName(n.name)) visit(n.name.expression);
      return visit(n.initializer);
    }
    if (ts.isIdentifier(n)) refs.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return refs;
}

/**
 * Returns the list of violations (empty = the module satisfies the contract). Rejects: parse errors; dynamic import (literal or not);
 * any `require(...)`; import-equals require; any export-from other than the single exact authorized snapshot re-export; and local
 * exposure (named/renamed/aliased/default/variable initializer) of bindings imported from the prohibited sources.
 */
export function checkExecutionModuleExportContract(source: string): string[] {
  const problems: string[] = [];
  const syntax = ts.transpileModule(source, { fileName: "scan.ts", reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).diagnostics ?? [];
  const errors = syntax.filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errors.length > 0) return [`unparseable source (fail closed): ${errors.length} syntax diagnostic(s)`];

  // 1. runtime loads (existing scanner): no dynamic import, no require, nothing unresolvable
  const scan = scanRuntimeLoads(source);
  for (const l of scan.loads) {
    if (l.kind === "dynamic") problems.push(`dynamic import() of "${l.specifier}"`);
    if (l.kind === "require") problems.push(`require() of "${l.specifier}"`);
  }
  if (scan.unresolvedDynamic.length > 0) problems.push(`unresolved dynamic import() (non-literal argument) x${scan.unresolvedDynamic.length}`);

  // 2. the single exact authorized re-export
  const decls = exportFromDeclarations(source);
  const exact = decls.filter((d) => d.specifier === AUTHORIZED_SNAPSHOT_REEXPORT.specifier);
  for (const d of decls) {
    if (d.specifier === AUTHORIZED_SNAPSHOT_REEXPORT.specifier) continue;
    problems.push(
      PROHIBITED_EXPORT_SOURCE.test(specKey(d.specifier))
        ? `re-export from prohibited module "${d.specifier}"`
        : `unauthorized export-from "${d.specifier}"${d.declTypeOnly ? " (type-only)" : ""}`,
    );
  }
  if (exact.length === 0) problems.push(`missing authorized compatibility re-export from "${AUTHORIZED_SNAPSHOT_REEXPORT.specifier}"`);
  if (exact.length > 1) problems.push(`duplicate export-from declarations of "${AUTHORIZED_SNAPSHOT_REEXPORT.specifier}" (${exact.length})`);
  if (exact.length === 1) {
    const d = exact[0]!;
    if (d.star) problems.push("wildcard re-export (export *)");
    if (d.namespaceName !== undefined) problems.push(`namespace re-export (export * as ${d.namespaceName})`);
    if (d.declTypeOnly) problems.push("declaration-level `export type` cannot substitute for the required runtime exports");
    const expected = new Map<string, boolean>([
      ...AUTHORIZED_SNAPSHOT_REEXPORT.runtime.map((n): [string, boolean] => [n, false]),
      ...AUTHORIZED_SNAPSHOT_REEXPORT.types.map((n): [string, boolean] => [n, true]),
    ]);
    const seenNames = new Set<string>();
    for (const nm of d.names) {
      if (nm.exported === "default" || nm.local === "default") problems.push("default re-export");
      if (nm.exported !== nm.local) problems.push(`aliased re-export (${nm.local} as ${nm.exported})`);
      if (seenNames.has(nm.exported)) problems.push(`duplicate symbol "${nm.exported}"`);
      seenNames.add(nm.exported);
      const want = expected.get(nm.local);
      if (want === undefined) problems.push(`unexpected re-exported symbol "${nm.local}"`);
      else if (!d.declTypeOnly && want && !nm.typeOnly) problems.push(`"${nm.local}" must be re-exported type-only`);
      else if (!d.declTypeOnly && !want && nm.typeOnly) problems.push(`"${nm.local}" must be re-exported as a runtime symbol`);
    }
    for (const name of expected.keys()) if (!d.names.some((nm) => nm.local === name)) problems.push(`missing required symbol "${name}"`);
  }

  // 3. local bindings: nothing imported from a prohibited source may leave the module (named, renamed, aliased, default, initializer)
  const sf = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const prohibited = new Set<string>();
  const topVars: { name: string; init: ts.Expression | undefined; exported: boolean }[] = [];
  const localExports: { exported: string; local: string }[] = [];
  const defaults: ts.Expression[] = [];
  const visitAll = (n: ts.Node): void => {
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) problems.push("import-equals require()");
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") {
      const a = n.arguments[0];
      if (!(a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)))) problems.push("require() with a non-literal argument");
    }
    ts.forEachChild(n, visitAll);
  };
  visitAll(sf);
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.importClause && PROHIBITED_EXPORT_SOURCE.test(specKey(st.moduleSpecifier.text))) {
      const c = st.importClause;
      if (c.name) prohibited.add(c.name.text);
      if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) prohibited.add(c.namedBindings.name.text);
      if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const e of c.namedBindings.elements) prohibited.add(e.name.text);
    } else if (ts.isVariableStatement(st)) {
      const exported = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
      for (const decl of st.declarationList.declarations) topVars.push({ name: ts.isIdentifier(decl.name) ? decl.name.text : "", init: decl.initializer, exported });
    } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) localExports.push({ exported: e.name.text, local: (e.propertyName ?? e.name).text });
    } else if (ts.isExportAssignment(st)) {
      defaults.push(st.expression);
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const v of topVars) {
      if (v.name && v.init && !prohibited.has(v.name) && evaluatedReferences(v.init).some((r) => prohibited.has(r))) {
        prohibited.add(v.name);
        changed = true;
      }
    }
  }
  for (const e of localExports) if (prohibited.has(e.local)) problems.push(`local export of prohibited binding "${e.local}"${e.exported !== e.local ? ` as "${e.exported}"` : ""}`);
  for (const v of topVars) if (v.exported && v.name && prohibited.has(v.name)) problems.push(`exported variable "${v.name}" exposes a prohibited binding`);
  for (const d of defaults) if (evaluatedReferences(d).some((r) => prohibited.has(r))) problems.push("default export exposes a prohibited binding");
  return problems;
}
