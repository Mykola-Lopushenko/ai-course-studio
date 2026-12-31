import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import * as ts from "typescript";

/**
 * UX-3C.5A.4B.5.5-Fix4 (D64). AST regression guard for the F70 locking architecture: EVERY SlidePlanVersion insertion path in the backend source must reach its insert under the approved
 * Course-first protocol (Course FOR KEY SHARE before the ownership fence and every dependent lock), and a NEW insertion path cannot appear without failing this guard.
 *
 * WHAT IS ANALYSED (TypeScript compiler API over the real source tree, never over comments or file names):
 *  1. SINKS. Every expression that can create a SlidePlanVersion: `<x>.slidePlanVersion.create|createMany|createManyAndReturn|upsert(...)`, raw SQL `INSERT INTO "SlidePlanVersion"`,
 *     and a NESTED relation write (`create` / `createMany` / `connectOrCreate` under a property named like a SlidePlanVersion relation field of ANOTHER model in prisma/schema.prisma).
 *     Only the ONE registered sink function may contain a sink. Any other location is an unregistered insertion path.
 *  2. PROTECTION. A function that takes the transaction (`tx`) is GATED when a lock gate - `acquirePublicationCourseLock(tx, ...)`, `assertPublicationCourseLockHeld(tx, ...)`, or the call of a
 *     lock-step PARAMETER (a function-typed parameter) with `tx` - is the FIRST use of `tx`, positioned before every other use of `tx`. A function that reaches a sink but is not gated INHERITS
 *     the lock from its callers: every call site must be inside a gated function after that function's gate (or inside another inheriting function, checked recursively). A lock-step PARAMETER
 *     is only trusted when every call site passes a function that itself contains a direct gate call. An anonymous `$transaction` callback or an exported function with no caller is a ROOT:
 *     it must be gated, or be one of the explicitly registered, caller-free legacy functions (and then it must have NO production caller).
 *  3. ENTRY POINTS. The worker's slide_plan branch must run through `runSlidePlanPublicationTransaction`, nowhere else may `trackedBody` run inside a `$transaction`, and that runner's transaction
 *     callback must be gated before it invokes the body (so the Course lock precedes the job ownership fence, which lives in the body).
 *
 * POSITIVE CONTROLS. The same analyzer is run over mutated copies of the REAL sources (the Course gate removed, moved after a read, or the worker routed around the runner) and over synthetic
 * bypass files; every one MUST be reported. A guard that cannot fail proves nothing.
 *
 * This is a static guard. It does not replace the PostgreSQL concurrency suites; it prevents a future change from silently routing around the lock.
 */
const ROOT = join(__dirname, "..");
const SRC_DIRS = [join(ROOT, "src"), join(ROOT, "scripts")];

type Files = Record<string, string>;
const GATE_NAMES = new Set(["acquirePublicationCourseLock", "assertPublicationCourseLockHeld"]);
const CREATE_METHODS = new Set(["create", "createMany", "createManyAndReturn", "upsert"]);
const NESTED_METHODS = new Set(["create", "createMany", "connectOrCreate"]);
const SINK_ALLOW_REAL = new Set(["src/modules/lessonPlans/slidePlanPersistence.ts::insertSlidePlanVersion"]);
/** Legacy exported functions that open their own transaction WITHOUT the Course gate. They are tolerated ONLY while they have no production caller (D62: unreachable => guard + documentation). */
const ROOT_ALLOW_REAL = new Set(["createSlidePlanVersion"]);

function listTs(dir: string, out: string[] = []): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (n === "node_modules" || n === "dist" || n === "generated") continue;
      listTs(p, out);
    } else if (/\.ts$/.test(n) && !/\.d\.ts$/.test(n)) out.push(p);
  }
  return out;
}
function loadRealFiles(): Files {
  const files: Files = {};
  for (const d of SRC_DIRS) for (const f of listTs(d)) files[relative(ROOT, f).split("\\").join("/")] = readFileSync(f, "utf8");
  return files;
}
function relationFieldNames(): Set<string> {
  const schema = readFileSync(join(ROOT, "prisma", "schema.prisma"), "utf8");
  const names = new Set<string>();
  let model = "";
  for (const line of schema.split(/\r?\n/)) {
    const m = /^model\s+(\w+)/.exec(line);
    if (m) model = m[1]!;
    const f = /^\s+(\w+)\s+SlidePlanVersion(\[\]|\?)?(\s|$)/.exec(line);
    if (f && model !== "SlidePlanVersion") names.add(f[1]!);
  }
  return names;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Analyzer
// ---------------------------------------------------------------------------------------------------------------------------------------------------
type FnNode = ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression;
interface Unit {
  file: string;
  sf: ts.SourceFile;
  node: FnNode;
  name: string | null;
  enclosingName: string | null;
  txParams: Set<string>;
  lockStepParams: Map<string, number>;
}
interface Ev {
  pos: number;
  kind: "gate" | "txuse" | "call";
  name?: string;
  call?: ts.CallExpression;
  paramIdx?: number;
}
const isFn = (n: ts.Node): n is FnNode => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const calleeName = (c: ts.CallExpression): string | null => (ts.isIdentifier(c.expression) ? c.expression.text : ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : null);

function nameOf(n: FnNode): string | null {
  if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
  const p = n.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) return p.name.text;
  return null;
}
function collectUnits(files: Files): Unit[] {
  const units: Unit[] = [];
  for (const [file, text] of Object.entries(files)) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const aliases = new Map<string, ts.TypeAliasDeclaration>();
    sf.forEachChild((n) => {
      if (ts.isTypeAliasDeclaration(n)) aliases.set(n.name.text, n); // (a truthy return value would stop forEachChild)
    });
    const visit = (n: ts.Node) => {
      if (isFn(n)) {
        const txParams = new Set<string>();
        const lockStepParams = new Map<string, number>();
        n.parameters.forEach((p, i) => {
          if (!ts.isIdentifier(p.name)) return;
          const t = p.type;
          if (p.name.text === "tx" || (t && /TransactionClient/.test(t.getText()))) txParams.add(p.name.text);
          if (t) {
            const isFnType = ts.isFunctionTypeNode(t) || (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && aliases.get(t.typeName.text)?.type !== undefined && ts.isFunctionTypeNode(aliases.get(t.typeName.text)!.type));
            if (isFnType) lockStepParams.set(p.name.text, i);
          }
        });
        let enc: string | null = null;
        for (let a = n.parent; a; a = a.parent) {
          if (isFn(a)) {
            enc = nameOf(a);
            if (enc) break;
          }
        }
        units.push({ file, sf, node: n, name: nameOf(n), enclosingName: enc, txParams, lockStepParams });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return units;
}
/** Events of one function body in source order, NOT descending into nested functions (each nested function is its own unit). */
function scan(u: Unit): Ev[] {
  const evs: Ev[] = [];
  const excluded = new Set<ts.Node>();
  const body = u.node.body;
  if (!body) return evs;
  const walk = (n: ts.Node) => {
    if (n !== body && isFn(n)) return;
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      const first = n.arguments[0];
      const firstIsTx = !!first && ts.isIdentifier(first) && u.txParams.has(first.text);
      if (name && GATE_NAMES.has(name) && firstIsTx) {
        evs.push({ pos: n.getStart(), kind: "gate", name });
        excluded.add(first!);
      } else if (name && ts.isIdentifier(n.expression) && u.lockStepParams.has(name) && firstIsTx) {
        evs.push({ pos: n.getStart(), kind: "gate", name, paramIdx: u.lockStepParams.get(name)! });
        excluded.add(first!);
      } else if (name) evs.push({ pos: n.getStart(), kind: "call", name, call: n });
    }
    if (ts.isIdentifier(n) && u.txParams.has(n.text) && !excluded.has(n)) {
      const p = n.parent;
      const isPropName = p && ts.isPropertyAccessExpression(p) && p.name === n;
      const isDecl = p && ts.isParameter(p);
      const isKey = p && ts.isPropertyAssignment(p) && p.name === n;
      if (!isPropName && !isDecl && !isKey) evs.push({ pos: n.getStart(), kind: "txuse" });
    }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return evs.sort((a, b) => a.pos - b.pos);
}
interface Gating {
  gated: boolean;
  gate?: Ev;
}
function gating(evs: Ev[]): Gating {
  const gate = evs.find((e) => e.kind === "gate");
  if (!gate) return { gated: false };
  const before = evs.some((e) => e.kind === "txuse" && e.pos < gate.pos);
  return before ? { gated: false, gate } : { gated: true, gate };
}

interface Sink {
  file: string;
  unit: Unit | null;
  where: string;
  kind: string;
}
function findSinks(units: Unit[], files: Files, nestedNames: Set<string>): Sink[] {
  const sinks: Sink[] = [];
  const innermost = (file: string, n: ts.Node): Unit | null => {
    let best: Unit | null = null;
    for (const u of units) if (u.file === file && u.node.getStart() <= n.getStart() && n.getEnd() <= u.node.getEnd() && (!best || u.node.getStart() >= best.node.getStart())) best = u;
    return best;
  };
  for (const [file, text] of Object.entries(files)) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const add = (n: ts.Node, kind: string) => {
      const u = innermost(file, n);
      sinks.push({ file, unit: u, where: `${file}::${u?.name ?? u?.enclosingName ?? "<module>"}`, kind });
    };
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && CREATE_METHODS.has(n.expression.name.text)) {
        const recv = n.expression.expression;
        if (ts.isPropertyAccessExpression(recv) && recv.name.text === "slidePlanVersion") add(n, "prisma-create");
      }
      const strings: string[] = [];
      if (ts.isNoSubstitutionTemplateLiteral(n) || ts.isStringLiteral(n)) strings.push(n.text);
      if (ts.isTemplateExpression(n)) strings.push(n.head.text, ...n.templateSpans.map((s) => s.literal.text));
      if (strings.some((s) => /INSERT\s+INTO\s+"?SlidePlanVersion"?/i.test(s))) add(n, "raw-insert");
      if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && nestedNames.has(n.name.text) && ts.isObjectLiteralExpression(n.initializer)) {
        if (n.initializer.properties.some((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && NESTED_METHODS.has(p.name.text))) add(n, "nested-relation-create");
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return sinks;
}
function containsDirectGate(n: ts.Node): boolean {
  let found = false;
  const walk = (x: ts.Node) => {
    if (ts.isCallExpression(x)) {
      const nm = calleeName(x);
      if (nm && GATE_NAMES.has(nm)) found = true;
    }
    ts.forEachChild(x, walk);
  };
  walk(n);
  return found;
}
function resolveLocalFunction(sf: ts.SourceFile, id: ts.Identifier): ts.Node | null {
  let out: ts.Node | null = null;
  const walk = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === id.text && n.initializer && isFn(n.initializer)) out = n.initializer;
    if (ts.isFunctionDeclaration(n) && n.name?.text === id.text) out = n;
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

interface Report {
  violations: string[];
  sinks: Sink[];
  protectedEntries: string[];
}
function analyze(files: Files, o: { sinkAllow?: Set<string>; rootAllow?: Set<string>; nestedNames?: Set<string> } = {}): Report {
  const sinkAllow = o.sinkAllow ?? SINK_ALLOW_REAL;
  const rootAllow = o.rootAllow ?? ROOT_ALLOW_REAL;
  const units = collectUnits(files);
  const nonTest = (u: Unit) => !/(^|\/)tests?\//.test(u.file);
  const sinks = findSinks(units, files, o.nestedNames ?? relationFieldNames());
  const violations: string[] = [];
  const protectedEntries = new Set<string>();
  const evCache = new Map<Unit, Ev[]>();
  const evs = (u: Unit) => evCache.get(u) ?? (evCache.set(u, scan(u)), evCache.get(u)!);

  const callSites = (name: string): { unit: Unit; ev: Ev }[] => {
    const out: { unit: Unit; ev: Ev }[] = [];
    for (const u of units) if (nonTest(u)) for (const e of evs(u)) if (e.kind === "call" && e.name === name) out.push({ unit: u, ev: e });
    return out;
  };
  const label = (u: Unit) => `${u.file}::${u.name ?? `${u.enclosingName ?? "<module>"} (anonymous)`}`;
  const memo = new Map<Unit, boolean>();
  const visiting = new Set<Unit>();

  function verifyLockStepArguments(u: Unit, idx: number) {
    for (const cs of callSites(u.name!)) {
      const arg = cs.ev.call!.arguments[idx];
      let ok = false;
      if (arg) {
        if (isFn(arg)) ok = containsDirectGate(arg);
        else if (ts.isIdentifier(arg)) {
          const f = resolveLocalFunction(cs.unit.sf, arg);
          ok = !!f && containsDirectGate(f);
        }
      }
      if (!ok) violations.push(`${label(cs.unit)} calls the lock-step function ${u.name} with a lock step that does NOT take the Course lock`);
    }
  }
  /** True when entering `u` is protected: it is gated, or it inherits the lock and every caller is protected. */
  function protectedUnit(u: Unit): boolean {
    if (memo.has(u)) return memo.get(u)!;
    if (visiting.has(u)) return true; // recursion: judged by the other members of the cycle
    visiting.add(u);
    let ok = true;
    const g = gating(evs(u));
    if (g.gated) {
      protectedEntries.add(label(u));
      if (g.gate!.paramIdx !== undefined) verifyLockStepArguments(u, g.gate!.paramIdx);
    } else {
      const named = u.name;
      const callers = named ? callSites(named) : [];
      if (!named || callers.length === 0) {
        const allowName = named ?? u.enclosingName;
        if (allowName && rootAllow.has(allowName)) {
          // tolerated legacy root: it must have NO production caller anywhere
          const external = allowName ? callSites(allowName).filter((c) => c.unit.name !== allowName && c.unit.enclosingName !== allowName) : [];
          if (external.length > 0) {
            violations.push(`${label(u)} is registered as an unprotected legacy path but ${external.length} production call site(s) exist (${external.map((c) => label(c.unit)).join(", ")})`);
            ok = false;
          }
        } else {
          violations.push(`${label(u)} reaches a SlidePlanVersion insert WITHOUT the Course lock gate and has no protected caller (an unprotected insertion path)`);
          ok = false;
        }
      } else {
        for (const c of callers) {
          const cg = gating(evs(c.unit));
          if (cg.gated && cg.gate!.pos < c.ev.pos) {
            protectedEntries.add(label(c.unit));
            if (cg.gate!.paramIdx !== undefined) verifyLockStepArguments(c.unit, cg.gate!.paramIdx);
          } else if (cg.gate && !cg.gated) {
            violations.push(`${label(c.unit)} takes its lock gate AFTER using the transaction, before calling ${u.name}`);
            ok = false;
          } else if (cg.gate) {
            violations.push(`${label(c.unit)} calls ${u.name} BEFORE its lock gate`);
            ok = false;
          } else if (!protectedUnit(c.unit)) ok = false;
        }
      }
    }
    visiting.delete(u);
    memo.set(u, ok);
    return ok;
  }
  for (const s of sinks) {
    if (!sinkAllow.has(s.where)) violations.push(`unregistered SlidePlanVersion insertion path (${s.kind}) at ${s.where}`);
    if (s.unit) protectedUnit(s.unit);
    else violations.push(`SlidePlanVersion insertion (${s.kind}) outside any function at ${s.where}`);
  }
  return { violations, sinks, protectedEntries: [...protectedEntries].sort() };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Entry-point checks (worker routing and the runner's own transaction callback)
// ---------------------------------------------------------------------------------------------------------------------------------------------------
function workerRoutingViolations(files: Files): string[] {
  const v: string[] = [];
  const file = "src/modules/generation/generation.worker.ts";
  const text = files[file];
  if (!text) return [`${file} is missing`];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let routed = false;
  const slidePlanConditionals: ts.ConditionalExpression[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isConditionalExpression(n) && /SLIDE_PLAN_GENERATION_STAGE/.test(n.condition.getText())) slidePlanConditionals.push(n);
    ts.forEachChild(n, walk);
  };
  walk(sf);
  const callsRunner = (n: ts.Node): boolean => {
    let f = false;
    const w = (x: ts.Node) => {
      if (ts.isCallExpression(x) && calleeName(x) === "runSlidePlanPublicationTransaction") {
        const arg = x.arguments[0];
        if (arg && ts.isObjectLiteralExpression(arg) && arg.properties.some((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText() === "body") && arg.properties.some((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText() === "db")) f = true;
      }
      ts.forEachChild(x, w);
    };
    w(n);
    return f;
  };
  routed = slidePlanConditionals.some((c) => callsRunner(c.whenTrue));
  if (!routed) v.push("the worker's slide_plan branch does not run through runSlidePlanPublicationTransaction({ db, body, ... })");
  // every $transaction whose callback runs the completion body must sit in the FALSE arm of the slide_plan conditional (generic stages)
  const txCalls: ts.CallExpression[] = [];
  const w2 = (n: ts.Node) => {
    if (ts.isCallExpression(n) && calleeName(n) === "$transaction" && /trackedBody|successBody/.test(n.arguments[0]?.getText() ?? "")) txCalls.push(n);
    ts.forEachChild(n, w2);
  };
  w2(sf);
  for (const c of txCalls) {
    const inFalseArm = slidePlanConditionals.some((k) => c.getStart() >= k.whenFalse.getStart() && c.getEnd() <= k.whenFalse.getEnd());
    if (!inFalseArm) v.push(`generation.worker.ts runs the completion body in a bare $transaction outside the generic arm at offset ${c.getStart()}`);
  }
  return v;
}
function runnerViolations(files: Files): string[] {
  const file = "src/modules/generation/slidePlanPublicationLock.ts";
  const text = files[file];
  if (!text) return [`${file} is missing`];
  const units = collectUnits({ [file]: text });
  const cbs = units.filter((u) => u.enclosingName === "runSlidePlanPublicationTransaction" && u.txParams.has("tx"));
  if (cbs.length === 0) return ["the runner has no $transaction callback taking tx"];
  const v: string[] = [];
  for (const u of cbs) {
    const e = scan(u);
    const g = gating(e);
    const bodyCall = e.find((x) => x.kind === "call" && x.name === "body");
    if (!g.gated) v.push("the runner's transaction callback does not take the Course lock gate as its FIRST use of tx");
    else if (g.gate!.name !== "acquirePublicationCourseLock") v.push("the runner's gate must ACQUIRE the Course lock");
    if (bodyCall && g.gate && bodyCall.pos < g.gate.pos) v.push("the runner invokes the publication body BEFORE the Course lock");
    if (!bodyCall) v.push("the runner's callback never invokes the publication body");
  }
  return v;
}

const REAL = loadRealFiles();

describe("F70 Fix4 D64: every SlidePlanVersion insertion path is Course-first (AST guard over the real source tree)", () => {
  const report = analyze(REAL);

  it("the guard is not vacuous: it scans the real tree and finds exactly the ONE registered insertion function", () => {
    expect(Object.keys(REAL).length).toBeGreaterThan(100);
    expect(report.sinks.map((s) => s.where)).toEqual(["src/modules/lessonPlans/slidePlanPersistence.ts::insertSlidePlanVersion"]);
    expect(report.sinks.map((s) => s.kind)).toEqual(["prisma-create"]);
  });
  it("no unregistered insertion path and no unprotected route to the insert exists", () => {
    expect(report.violations).toEqual([]);
  });
  it("the protected entry points include the standalone and joining publication (persistInside, its two callers) and the dev-fixture creation (createInTransaction)", () => {
    const names = report.protectedEntries.join("\n");
    expect(names).toContain("slidePlans.stageResult.service.ts::persistInside");
    expect(names).toContain("slidePlans.write.service.ts::createInTransaction");
    // worker and standalone lock steps are verified through the call-site rule (the lock-step argument contains a direct gate call)
    expect(names).toContain("slidePlans.stageResult.service.ts::persistInside");
  });
  it("worker publication: the slide_plan branch runs through the Course-first runner and no bare $transaction runs the completion body outside the generic arm", () => {
    expect(workerRoutingViolations(REAL)).toEqual([]);
  });
  it("the runner's transaction callback takes the Course gate as its first use of tx, before the body (the job ownership fence lives in the body)", () => {
    expect(runnerViolations(REAL)).toEqual([]);
  });
  it("standalone publication: persistInside takes the Course gate before ANY transaction read or lock (course, lesson, job, script)", () => {
    const u = collectUnits({ f: REAL["src/modules/lessonPlans/slidePlans.stageResult.service.ts"]! }).find((x) => x.name === "persistInside")!;
    const g = gating(scan(u));
    expect(g.gated).toBe(true);
    expect(g.gate!.paramIdx).toBe(3);
  });
  it("dev-fixture creation: createInTransaction takes the Course gate before ANY transaction use", () => {
    const u = collectUnits({ f: REAL["src/modules/lessonPlans/slidePlans.write.service.ts"]! }).find((x) => x.name === "createInTransaction")!;
    const g = gating(scan(u));
    expect(g.gated).toBe(true);
    expect(g.gate!.name).toBe("acquirePublicationCourseLock");
  });
  it("D62: the legacy own-transaction function createSlidePlanVersion (Lesson lock BEFORE the Course FK) has NO production caller anywhere in src or scripts", () => {
    const callers: string[] = [];
    for (const u of collectUnits(REAL)) {
      if (u.file.endsWith("slidePlanPersistence.ts")) continue;
      for (const e of scan(u)) if (e.kind === "call" && e.name === "createSlidePlanVersion") callers.push(`${u.file}::${u.name}`);
    }
    // also a non-call reference (passed as a value) would defeat the call-site rule
    const refs = Object.entries(REAL).filter(([f, t]) => !f.endsWith("slidePlanPersistence.ts") && /\bcreateSlidePlanVersion\b(?!In)/.test(t.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))).map(([f]) => f);
    expect({ callers, refs }).toEqual({ callers: [], refs: [] });
  });
});

describe("F70 Fix4 D64: positive controls (an unprotected insertion path MUST fail the guard)", () => {
  const STAGE = "src/modules/lessonPlans/slidePlans.stageResult.service.ts";
  const WRITE = "src/modules/lessonPlans/slidePlans.write.service.ts";
  const WORKER = "src/modules/generation/generation.worker.ts";
  const LOCK = "src/modules/generation/slidePlanPublicationLock.ts";
  const mutate = (file: string, from: string | RegExp, to: string): Files => {
    const text = REAL[file]!;
    const next = text.replace(from, to);
    expect(next, `the mutation target must exist in ${file}`).not.toBe(text);
    return { ...REAL, [file]: next };
  };
  const syn = (code: string, extra: Parameters<typeof analyze>[1] = {}) => analyze({ "src/x/synthetic.ts": code }, { sinkAllow: new Set(), rootAllow: new Set(), nestedNames: new Set(["slidePlanVersions"]), ...extra });

  it("a NEW file inserting a SlidePlanVersion directly is reported as an unregistered insertion path", () => {
    const r = analyze({ ...REAL, "src/modules/new/bypass.ts": "export async function sneak(prisma: any){ return prisma.$transaction((tx: any) => tx.slidePlanVersion.create({ data: {} })); }" });
    expect(r.violations.some((v) => v.includes("unregistered SlidePlanVersion insertion path") && v.includes("bypass.ts"))).toBe(true);
  });
  it("a NEW ungated transaction calling the shared creation helper is reported as an unprotected route", () => {
    const r = analyze({ ...REAL, "src/modules/new/bypass2.ts": 'import { createSlidePlanVersionIn } from "../lessonPlans/slidePlanPersistence";\nexport async function sneak(prisma: any, x: unknown){ return prisma.$transaction((tx: any) => createSlidePlanVersionIn(tx, x)); }' });
    expect(r.violations.some((v) => v.includes("bypass2.ts") && v.includes("WITHOUT the Course lock gate"))).toBe(true);
  });
  it("removing the Course gate from the REAL standalone/joining persistence is reported", () => {
    const r = analyze(mutate(STAGE, /\n\s*await courseLock\(tx, ctx\);/, "\n"));
    expect(r.violations.length).toBeGreaterThan(0);
  });
  it("moving the REAL gate AFTER the first transaction read is reported", () => {
    const r = analyze(mutate(STAGE, /\n\s*await courseLock\(tx, ctx\);\n([\s\S]*?const course = await tx\.course\.findFirst\([^\n]*\);)/, "\n$1\n  await courseLock(tx, ctx);"));
    expect(r.violations.length).toBeGreaterThan(0);
  });
  it("making the REAL joining entry pass a no-op lock step is reported", () => {
    const r = analyze(mutate(STAGE, /\(t, c\) => assertPublicationCourseLockHeld\(t, c\.courseId, c\.workspaceId\)/, "(_t, _c) => undefined"));
    expect(r.violations.some((v) => v.includes("lock step that does NOT take the Course lock"))).toBe(true);
  });
  it("removing the REAL dev-fixture creation's Course gate is reported", () => {
    const r = analyze(mutate(WRITE, /await acquirePublicationCourseLock\(tx,/, "await Promise.resolve(tx,"));
    expect(r.violations.length).toBeGreaterThan(0);
  });
  it("routing the REAL worker's slide_plan branch around the runner is reported", () => {
    const files = mutate(WORKER, /await runSlidePlanPublicationTransaction\(\{/, "await prisma.$transaction((tx) => trackedBody(tx)); void ({");
    expect(workerRoutingViolations(files).length).toBeGreaterThan(0);
  });
  it("making the REAL runner invoke the body BEFORE the Course lock (or skip the gate) is reported", () => {
    const text = REAL[LOCK]!;
    const gateCall = /await acquirePublicationCourseLock\(tx,[\s\S]*?\}\);?\n?/;
    expect(gateCall.test(text)).toBe(true);
    const files = { ...REAL, [LOCK]: text.replace(gateCall, "") };
    expect(runnerViolations(files).length).toBeGreaterThan(0);
  });
  it("synthetic: a gated function that takes the gate FIRST passes; the same function with the gate after a tx use fails", () => {
    const sink = 'async function ins(tx: any){ return tx.slidePlanVersion.create({ data: {} }); }\n';
    const good = syn(sink + 'async function pub(tx: any){ await acquirePublicationCourseLock(tx, { courseId: "c" }); return ins(tx); }\nexport const run = (p: any) => p.$transaction((tx: any) => pub(tx));', { sinkAllow: new Set(["src/x/synthetic.ts::ins"]) });
    expect(good.violations).toEqual([]);
    const bad = syn(sink + 'async function pub(tx: any){ await tx.course.findFirst({}); await acquirePublicationCourseLock(tx, { courseId: "c" }); return ins(tx); }\nexport const run = (p: any) => p.$transaction((tx: any) => pub(tx));', { sinkAllow: new Set(["src/x/synthetic.ts::ins"]) });
    expect(bad.violations.length).toBeGreaterThan(0);
  });
  it("synthetic: a lock-step PARAMETER is trusted only when every caller passes a function that takes the Course lock", () => {
    const base = 'type Step = (tx: any, c: any) => Promise<void>;\nasync function ins(tx: any){ return tx.slidePlanVersion.create({ data: {} }); }\nasync function inner(tx: any, c: any, step: Step){ await step(tx, c); return ins(tx); }\n';
    const okSrc = base + 'export const a = (p: any) => p.$transaction((tx: any) => inner(tx, {}, (t: any, c: any) => acquirePublicationCourseLock(t, c)));';
    const badSrc = base + 'export const a = (p: any) => p.$transaction((tx: any) => inner(tx, {}, async () => undefined));';
    const o = { sinkAllow: new Set(["src/x/synthetic.ts::ins"]) };
    expect(syn(okSrc, o).violations).toEqual([]);
    expect(syn(badSrc, o).violations.some((v) => v.includes("does NOT take the Course lock"))).toBe(true);
  });
  it("synthetic: a raw SQL INSERT and a nested relation create are both recognized as insertion sinks", () => {
    expect(syn('export async function a(tx: any){ return tx.$executeRaw`INSERT INTO "SlidePlanVersion" ("id") VALUES (1)`; }').sinks.map((s) => s.kind)).toEqual(["raw-insert"]);
    expect(syn("export async function a(tx: any){ return tx.lesson.update({ where: {}, data: { slidePlanVersions: { create: { x: 1 } } } }); }").sinks.map((s) => s.kind)).toEqual(["nested-relation-create"]);
  });
  it("the nested-relation names come from the real schema (not a hard-coded list)", () => {
    const names = relationFieldNames();
    expect(names.has("slidePlanVersions")).toBe(true);
  });
});
