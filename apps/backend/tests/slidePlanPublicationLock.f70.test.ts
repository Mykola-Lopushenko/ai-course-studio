import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Prisma } from "@prisma/client";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PUBLICATION_TOTAL_MS,
  PRISMA_DEFAULT_MAX_WAIT_MS,
  PRISMA_DEFAULT_TIMEOUT_MS,
  MAX_PUBLICATION_ATTEMPTS,
  SlidePlanCourseLockTimeoutError,
  SlidePlanCourseUnavailableError,
  SlidePlanPublicationLockContractError,
  acquirePublicationCourseLock,
  assertPublicationCourseLockHeld,
  registerPublicationCourseLockForTests,
  runSlidePlanPublicationTransaction,
  splitRetryBounds,
} from "../src/modules/generation/slidePlanPublicationLock";

/**
 * UX-3C.5A.4B.5.5-Fix3 (F70 / D57-D59). Offline tests of the Course-first publication lock helper against a RECORDING fake transaction. The fake runs statements sequentially: it proves the
 * statement ORDER, the exact lock_timeout restoration, error classification, the retry rules and the shared absolute deadline. It proves nothing about PostgreSQL concurrency; the real
 * lock behaviour is covered by the prepared PostgreSQL suites (slidePlanOutlineApproval.f70.postgres.integration.test.ts and slidePlanPublication.f70.postgres.integration.test.ts).
 */
const SRC = join(__dirname, "..", "src");
const src = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// -------------------------------------------------------------------------------------------------------------------------------------------------------
// R6.FIX3. STRUCTURAL (AST) inspection of the worker's completion-transaction dispatch. The dispatch is ONE conditional chain:
//   requiresCourseFirstCompletion(job.stage) ? runCourseFirstCompletion(...)                      (generic completion-consistency stages)
//   : job.stage === SLIDE_PLAN_GENERATION_STAGE ? runSlidePlanPublicationTransaction({...})       (F70 / D57: Course FOR KEY SHARE, then the ownership fence)
//     : job.stage === "brief_analysis" ? runCourseFirstCompletion(...)                           (UX-3C.5C/5D legacy brief_analysis: Course-first)
//       : prisma.$transaction(...)                                                                (every other stage)
// The previous assertion sliced the SOURCE TEXT from the slide_plan test to the end of the chain, so it also covered the adjacent (legitimate) brief_analysis arm. This analyzer inspects
// each ARM of the parsed conditional on its own, so an arm's contents can never leak into another arm's verdict.
// -------------------------------------------------------------------------------------------------------------------------------------------------------
const calleeNameOf = (c: ts.CallExpression): string | null => (ts.isIdentifier(c.expression) ? c.expression.text : ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : null);
const callsIn = (n: ts.Node): string[] => {
  const out: string[] = [];
  const walk = (x: ts.Node) => {
    if (ts.isCallExpression(x)) {
      const name = calleeNameOf(x);
      if (name) out.push(name);
    }
    ts.forEachChild(x, walk);
  };
  walk(n);
  return out;
};
/** Every violation of the dispatch contract found in the given generation.worker.ts source text (empty = the contract holds). */
function workerDispatchViolations(workerSource: string): string[] {
  const sf = ts.createSourceFile("generation.worker.ts", workerSource, ts.ScriptTarget.Latest, true);
  const chains: ts.ConditionalExpression[] = [];
  const find = (n: ts.Node) => {
    if (ts.isConditionalExpression(n) && /requiresCourseFirstCompletion\(/.test(n.condition.getText(sf))) chains.push(n);
    ts.forEachChild(n, find);
  };
  find(sf);
  if (chains.length !== 1) return [`expected exactly one requiresCourseFirstCompletion(...) dispatch conditional, found ${chains.length}`];
  const v: string[] = [];
  const generic = chains[0]!;
  const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e);
  const conditionOf = (e: ts.Expression) => (ts.isConditionalExpression(unwrap(e)) ? (unwrap(e) as ts.ConditionalExpression) : null);

  // arm 1 - the generic completion-consistency stages: Course-first, and slide_plan is never part of that condition
  if (/SLIDE_PLAN_GENERATION_STAGE|slide_plan/.test(generic.condition.getText(sf))) v.push("the generic completion condition mentions slide_plan");
  const genericCalls = callsIn(generic.whenTrue);
  if (!genericCalls.includes("runCourseFirstCompletion")) v.push("the generic completion arm does not use runCourseFirstCompletion");
  if (genericCalls.includes("$transaction") || genericCalls.includes("runSlidePlanPublicationTransaction")) v.push("the generic completion arm uses another transaction runner");

  // arm 2 - slide_plan: its OWN arm only (whenTrue of the slide_plan conditional) must use the F70 runner exclusively
  const slideCond = conditionOf(generic.whenFalse);
  if (!slideCond || !/job\.stage\s*===\s*SLIDE_PLAN_GENERATION_STAGE/.test(slideCond.condition.getText(sf))) return [...v, "the arm after the generic completion is not the slide_plan conditional (job.stage === SLIDE_PLAN_GENERATION_STAGE)"];
  const slideCalls = callsIn(slideCond.whenTrue);
  if (!slideCalls.includes("runSlidePlanPublicationTransaction")) v.push("the slide_plan arm does not run through runSlidePlanPublicationTransaction");
  for (const forbidden of ["runCourseFirstCompletion", "withCourseLockedTransaction", "$transaction"]) {
    if (slideCalls.includes(forbidden)) v.push(`the slide_plan arm calls ${forbidden}`);
  }
  const slideCall = (() => {
    let found: ts.CallExpression | undefined;
    const w = (x: ts.Node) => {
      if (ts.isCallExpression(x) && calleeNameOf(x) === "runSlidePlanPublicationTransaction") found ??= x;
      ts.forEachChild(x, w);
    };
    w(slideCond.whenTrue);
    return found;
  })();
  const arg = slideCall?.arguments[0];
  const props = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.map((p) => (p.name ? p.name.getText(sf) : "")) : [];
  if (!(props.includes("db") && props.includes("courseId") && props.includes("workspaceId") && props.includes("body"))) v.push("runSlidePlanPublicationTransaction is not called with { db, courseId, workspaceId, body }");

  // arm 3 - legacy brief_analysis: still Course-first (approved UX-3C.5C/5D contract), reached only through the slide_plan arm's false branch
  const briefCond = conditionOf(slideCond.whenFalse);
  if (!briefCond || !/job\.stage\s*===\s*"brief_analysis"/.test(briefCond.condition.getText(sf))) return [...v, "the arm after slide_plan is not the legacy brief_analysis conditional"];
  const briefCalls = callsIn(briefCond.whenTrue);
  if (!briefCalls.includes("runCourseFirstCompletion")) v.push("the legacy brief_analysis arm does not use runCourseFirstCompletion (Course-first)");
  if (briefCalls.includes("$transaction") || briefCalls.includes("runSlidePlanPublicationTransaction")) v.push("the legacy brief_analysis arm uses another transaction runner");

  // arm 4 - every other stage: the plain transaction, and neither slide_plan nor brief_analysis can fall into it silently
  const lastCalls = callsIn(briefCond.whenFalse);
  if (!lastCalls.includes("$transaction")) v.push("the default arm does not use prisma.$transaction");
  if (lastCalls.includes("runSlidePlanPublicationTransaction") || lastCalls.includes("runCourseFirstCompletion")) v.push("the default arm uses a Course-first runner");
  return v;
}

const lockTimeout = () => new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`", { code: "P2010", clientVersion: "test", meta: { code: "55P03" } });
const deadlock = () => new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `40P01`. Message: `deadlock detected`", { code: "P2010", clientVersion: "test", meta: { code: "40P01" } });
const txTimeout = () => new Prisma.PrismaClientKnownRequestError("Transaction already closed: A query cannot be executed on an expired transaction.", { code: "P2028", clientVersion: "test" });
const connection = () => new Prisma.PrismaClientKnownRequestError("Can't reach database server", { code: "P1001", clientVersion: "test" });

interface FakeOpts {
  previous?: unknown;
  courseRows?: { id: string }[];
  courseError?: () => Error;
}
interface Recorded {
  kind: "read" | "set" | "course" | "other";
  sql: string;
  values: unknown[];
}
function fakeTx(o: FakeOpts = {}) {
  const log: Recorded[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (/current_setting\('lock_timeout'\)/.test(sql)) {
        log.push({ kind: "read", sql, values });
        return [{ v: "previous" in o ? o.previous : "0" }];
      }
      if (/set_config\('lock_timeout'/.test(sql)) {
        log.push({ kind: "set", sql, values });
        return [];
      }
      if (/FROM "Course"/.test(sql)) {
        log.push({ kind: "course", sql, values });
        if (o.courseError) throw o.courseError();
        return o.courseRows ?? [{ id: String(values[0]) }];
      }
      log.push({ kind: "other", sql, values });
      return [];
    },
  };
  return { tx: tx as never, log };
}
const ACQ = { courseId: "C1", workspaceId: "W1", lockTimeoutMs: 1000 };

describe("F70 D57 / D59: acquisition statements and exact lock_timeout restoration", () => {
  it("issues exactly: read the previous lock_timeout, set the bounded timeout, Course FOR KEY SHARE (with the course and workspace), restore the previous value", async () => {
    const { tx, log } = fakeTx({ previous: "0" });
    await acquirePublicationCourseLock(tx, ACQ);
    expect(log.map((l) => l.kind)).toEqual(["read", "set", "course", "set"]);
    expect(log[1]!.values).toEqual(["1000ms"]);
    expect(log[2]!.values).toEqual(["C1", "W1"]);
    expect(log[3]!.values).toEqual(["0"]);
    expect(() => assertPublicationCourseLockHeld(tx, "C1", "W1")).not.toThrow();
  });

  it("the Course statement is FOR KEY SHARE, never FOR UPDATE / FOR NO KEY UPDATE (the weakest lock that protects the plan's foreign key)", async () => {
    const { tx, log } = fakeTx();
    await acquirePublicationCourseLock(tx, ACQ);
    const sql = log.find((l) => l.kind === "course")!.sql;
    expect(sql).toMatch(/FOR KEY SHARE\s*$/);
    expect(sql).not.toMatch(/NO KEY UPDATE|FOR UPDATE|FOR SHARE\s*$/);
    expect(sql).toMatch(/"workspaceId"/); // ownership scope is part of the lock statement
  });

  it.each(["0", "2500ms", "1s", "45000"])("restores the EXACT previous value %s (never blindly zero)", async (previous) => {
    const { tx, log } = fakeTx({ previous });
    await acquirePublicationCourseLock(tx, ACQ);
    expect(log[3]!.values).toEqual([previous]);
  });

  it("a unreadable previous value fails closed before any lock statement", async () => {
    for (const previous of [undefined, null, 5, ""]) {
      const { tx, log } = fakeTx({ previous });
      await expect(acquirePublicationCourseLock(tx, ACQ)).rejects.toBeInstanceOf(SlidePlanPublicationLockContractError);
      expect(log.map((l) => l.kind)).toEqual(["read"]);
    }
  });

  it("a non-positive or non-finite lock timeout is refused before any statement (0 would DISABLE the timeout)", async () => {
    for (const lockTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { tx, log } = fakeTx();
      await expect(acquirePublicationCourseLock(tx, { ...ACQ, lockTimeoutMs })).rejects.toBeInstanceOf(SlidePlanPublicationLockContractError);
      expect(log).toHaveLength(0);
    }
  });

  it("a Course-lock timeout (55P03 from the Course statement) is positively identified and NO restore statement masks it", async () => {
    const { tx, log } = fakeTx({ courseError: lockTimeout });
    await expect(acquirePublicationCourseLock(tx, ACQ)).rejects.toBeInstanceOf(SlidePlanCourseLockTimeoutError);
    expect(log.map((l) => l.kind)).toEqual(["read", "set", "course"]); // the aborted transaction receives nothing after the failed statement
    expect(() => assertPublicationCourseLockHeld(tx, "C1", "W1")).toThrow(SlidePlanPublicationLockContractError);
  });

  it.each([
    ["a deadlock (40P01)", deadlock],
    ["a transaction timeout (P2028)", txTimeout],
    ["a connection failure (P1001)", connection],
    ["a plain error", () => new Error("boom")],
  ])("%s at the Course statement is NOT classified as a lock timeout: the original error propagates unchanged, with no restore statement", async (_n, mk) => {
    const original = mk();
    const { tx, log } = fakeTx({ courseError: () => original });
    await expect(acquirePublicationCourseLock(tx, ACQ)).rejects.toBe(original);
    expect(log.map((l) => l.kind)).toEqual(["read", "set", "course"]);
  });

  it("a missing / foreign course restores lock_timeout and then fails safely; the lock is not recorded as held", async () => {
    const { tx, log } = fakeTx({ courseRows: [], previous: "2500ms" });
    await expect(acquirePublicationCourseLock(tx, ACQ)).rejects.toBeInstanceOf(SlidePlanCourseUnavailableError);
    expect(log.map((l) => l.kind)).toEqual(["read", "set", "course", "set"]);
    expect(log[3]!.values).toEqual(["2500ms"]);
    expect(() => assertPublicationCourseLockHeld(tx, "C1", "W1")).toThrow(SlidePlanPublicationLockContractError);
  });

  it("an inconsistent result (two rows) is refused", async () => {
    const { tx } = fakeTx({ courseRows: [{ id: "C1" }, { id: "C1" }] });
    await expect(acquirePublicationCourseLock(tx, ACQ)).rejects.toBeInstanceOf(SlidePlanCourseUnavailableError);
  });
});

describe("F70 D57: the caller-lock contract is enforceable", () => {
  it("accepts only the exact transaction, course and workspace that acquired the lock", async () => {
    const a = fakeTx();
    const b = fakeTx();
    await acquirePublicationCourseLock(a.tx, ACQ);
    expect(() => assertPublicationCourseLockHeld(a.tx, "C1", "W1")).not.toThrow();
    expect(() => assertPublicationCourseLockHeld(b.tx, "C1", "W1")).toThrow(SlidePlanPublicationLockContractError); // another transaction
    expect(() => assertPublicationCourseLockHeld(a.tx, "C2", "W1")).toThrow(SlidePlanPublicationLockContractError); // another course
    expect(() => assertPublicationCourseLockHeld(a.tx, "C1", "W2")).toThrow(SlidePlanPublicationLockContractError); // another workspace
  });

  it("the test seam works under NODE_ENV=test and REFUSES anywhere else (it cannot bypass the contract in production)", () => {
    const t = {};
    registerPublicationCourseLockForTests(t, "C1", "W1");
    expect(() => assertPublicationCourseLockHeld(t, "C1", "W1")).not.toThrow();
    const saved = process.env.NODE_ENV;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      expect(() => registerPublicationCourseLockForTests({}, "C1", "W1")).toThrow(SlidePlanPublicationLockContractError);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = saved;
    }
  });

  it("source: persistSlidePlanStageResultIn verifies the lock; only the standalone transaction acquires it; the worker never routes slide_plan through the generic completion", () => {
    const svc = stripComments(src("modules/lessonPlans/slidePlans.stageResult.service.ts"));
    const joining = svc.slice(svc.indexOf("export async function persistSlidePlanStageResultIn"), svc.indexOf("async function persistInside"));
    expect(joining).toContain("assertPublicationCourseLockHeld(");
    expect(joining).not.toContain("acquirePublicationCourseLock(");
    const standalone = svc.slice(svc.indexOf("export async function persistSlidePlanStageResult("));
    expect(standalone).toContain("acquirePublicationCourseLock(");
    // the Course step precedes every statement of the transaction body (after the pure validation)
    const inside = svc.slice(svc.indexOf("async function persistInside"));
    expect(inside.indexOf("await courseLock(tx, ctx)")).toBeGreaterThan(inside.indexOf("MAX_SLIDE_PLAN_SLIDES"));
    expect(inside.indexOf("await courseLock(tx, ctx)")).toBeLessThan(inside.indexOf("tx.course.findFirst"));
    expect(inside.indexOf("await courseLock(tx, ctx)")).toBeLessThan(inside.indexOf("FOR UPDATE"));

    // R6.FIX3: the worker dispatch is checked arm by arm on the parsed source (see workerDispatchViolations); the adjacent legacy brief_analysis arm may and must use runCourseFirstCompletion.
    expect(workerDispatchViolations(src("modules/generation/generation.worker.ts"))).toEqual([]);
  });

  it("source: slide_plan is not a generic completion-consistency stage; the lock module issues no provider, storage or network call", () => {
    const cc = stripComments(src("modules/generation/completionConsistency.ts"));
    expect(cc.slice(cc.indexOf("COMPLETION_CONSISTENCY_STAGES"), cc.indexOf("export function requiresCourseFirstCompletion"))).not.toContain("slide_plan");
    const lock = stripComments(src("modules/generation/slidePlanPublicationLock.ts"));
    expect(lock).not.toMatch(/providers\/|aiProviders|fetch\(|storage|\.generate\(|providerSpend/);
    expect(lock).not.toMatch(/FOR NO KEY UPDATE|FOR UPDATE/);
  });
});

describe("F70 D57: worker dispatch analyzer - positive and negative controls (R6.FIX3)", () => {
  const WORKER = src("modules/generation/generation.worker.ts");
  const mutate = (from: RegExp | string, to: string): string => {
    const out = WORKER.replace(from, to);
    expect(out).not.toBe(WORKER); // the mutation must actually apply, or the control proves nothing
    return out;
  };

  it("POSITIVE: the REAL worker dispatch satisfies the contract, including the adjacent legacy brief_analysis arm that legitimately calls runCourseFirstCompletion", () => {
    expect(WORKER).toMatch(/job\.stage === "brief_analysis"[\s\S]{0,1200}runCourseFirstCompletion\(/); // the neighbouring arm DOES contain the call the old text slice tripped over
    expect(workerDispatchViolations(WORKER)).toEqual([]);
  });

  it("NEGATIVE: routing slide_plan through the generic completion (the runner replaced by runCourseFirstCompletion) is reported", () => {
    const v = workerDispatchViolations(mutate("await runSlidePlanPublicationTransaction({", "await runCourseFirstCompletion({"));
    expect(v).toContain("the slide_plan arm does not run through runSlidePlanPublicationTransaction");
    expect(v).toContain("the slide_plan arm calls runCourseFirstCompletion");
  });

  it("NEGATIVE: keeping the runner but ALSO invoking runCourseFirstCompletion inside the slide_plan arm is reported (the exact forbidden dispatch)", () => {
    const v = workerDispatchViolations(mutate("body: (tx) => trackedBody(tx),", "body: (tx) => runCourseFirstCompletion(quote.workspaceId, job.courseId, () => trackedBody(tx)),"));
    expect(v).toEqual(["the slide_plan arm calls runCourseFirstCompletion"]);
  });

  it("NEGATIVE: a bare prisma.$transaction in the slide_plan arm is reported", () => {
    const v = workerDispatchViolations(mutate("await runSlidePlanPublicationTransaction({", "await prisma.$transaction({"));
    expect(v).toContain("the slide_plan arm calls $transaction");
    expect(v).toContain("the slide_plan arm does not run through runSlidePlanPublicationTransaction");
  });

  it("NEGATIVE: dropping a required argument of the runner call (no body / no workspace scope) is reported", () => {
    expect(workerDispatchViolations(mutate(/(runSlidePlanPublicationTransaction\(\{[\s\S]*?)workspaceId: quote\.workspaceId,/, "$1"))).toContain("runSlidePlanPublicationTransaction is not called with { db, courseId, workspaceId, body }");
  });

  it("NEGATIVE: adding slide_plan to the generic completion condition is reported", () => {
    expect(workerDispatchViolations(mutate("requiresCourseFirstCompletion(job.stage)", "(requiresCourseFirstCompletion(job.stage) || job.stage === SLIDE_PLAN_GENERATION_STAGE)"))).toContain("the generic completion condition mentions slide_plan");
  });

  it("NEGATIVE: the legacy brief_analysis arm losing its Course-first transaction (approved UX-3C.5C/5D contract) is reported", () => {
    const v = workerDispatchViolations(mutate(/(job\.stage === "brief_analysis"[\s\S]*?)await runCourseFirstCompletion\(quote\.workspaceId, job\.courseId, \(tx, course\) => trackedBody\(tx, course\)\)/, "$1await prisma.$transaction((tx) => trackedBody(tx))"));
    expect(v).toContain("the legacy brief_analysis arm does not use runCourseFirstCompletion (Course-first)");
    expect(v).toContain("the legacy brief_analysis arm uses another transaction runner");
  });

  it("NEGATIVE: a dispatch that is missing or duplicated is reported rather than silently accepted", () => {
    expect(workerDispatchViolations("export const x = 1;")[0]).toMatch(/found 0/);
    expect(workerDispatchViolations(`${WORKER}\nconst y = requiresCourseFirstCompletion(s) ? 1 : 2;`)[0]).toMatch(/found 2/);
  });
});

describe("F70 D58: bounds splitting (pure)", () => {
  it("never exceeds the remaining whole milliseconds; maxWait is capped and at least 1 ms", () => {
    for (const remaining of [2, 3, 10, 999, 1000, 4000, 4000.9]) {
      const b = splitRetryBounds(remaining, 1000)!;
      expect(b.maxWaitMs + b.timeoutMs).toBeLessThanOrEqual(Math.floor(remaining));
      expect(b.maxWaitMs).toBeGreaterThanOrEqual(1);
      expect(b.maxWaitMs).toBeLessThanOrEqual(1000);
      expect(b.timeoutMs).toBeGreaterThanOrEqual(1);
    }
    expect(splitRetryBounds(4000, 1000)).toEqual({ maxWaitMs: 400, timeoutMs: 3600 });
  });
  it("refuses (null) when fewer than 2 whole milliseconds remain or the value is not a finite number", () => {
    for (const v of [1.9, 1, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, "5" as never]) expect(splitRetryBounds(v as number, 1000)).toBeNull();
  });
});

// -------------------------------------------------------------------------------------------------------------------------------------------------------
// D58 retry runner against a fake client
// -------------------------------------------------------------------------------------------------------------------------------------------------------
interface Attempt {
  opts?: { maxWait: number; timeout: number };
  statements: string[];
}
/** A fake client whose Nth transaction can fail at the Course statement with a chosen error; the clock is explicit and deterministic. */
function fakeClient(plan: (n: number) => FakeOpts | undefined, clock: { now: number }, advancePerAttempt = 0) {
  const attempts: Attempt[] = [];
  const db = {
    $transaction: async (fn: (tx: never) => Promise<unknown>, opts?: { maxWait: number; timeout: number }) => {
      const n = attempts.length + 1;
      const { tx, log } = fakeTx(plan(n));
      const rec: Attempt = { ...(opts ? { opts } : {}), statements: [] };
      attempts.push(rec);
      try {
        return await fn(tx);
      } finally {
        rec.statements = log.map((l) => l.kind);
        clock.now += advancePerAttempt;
      }
    },
  };
  return { db: db as never, attempts };
}

const BOUNDS = { maxWaitMs: 1000, timeoutMs: 4000 }; // the finalizer's bounds for the approved 10 000 ms persistence budget
const run = (db: never, clock: { now: number }, body: (tx: never) => Promise<unknown>, extra: Record<string, unknown> = {}) =>
  runSlidePlanPublicationTransaction({ db, courseId: "C1", workspaceId: "W1", body, bounds: BOUNDS, lockTimeoutMs: 1000, nowMs: () => clock.now, startedAtMs: 0, ...extra } as never);

describe("F70 D58: one bounded retry of a positively identified Course-lock timeout", () => {
  it("first Course-lock timeout, then success: the body runs exactly once, in the SECOND transaction, with explicit bounds inside the shared deadline", async () => {
    const clock = { now: 0 };
    const { db, attempts } = fakeClient((n) => (n === 1 ? { courseError: lockTimeout } : undefined), clock, 1000);
    let bodyRuns = 0;
    const out = await run(db, clock, async () => ++bodyRuns);
    expect(out).toBe(1);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.opts).toEqual({ maxWait: BOUNDS.maxWaitMs, timeout: BOUNDS.timeoutMs }); // the first attempt uses the finalizer's bounds exactly as before
    expect(attempts[0]!.statements).toEqual(["read", "set", "course"]); // nothing after the failed Course statement, nothing before the fence
    expect(attempts[1]!.statements).toEqual(["read", "set", "course", "set"]);
    const b = attempts[1]!.opts!;
    expect(b.maxWait + b.timeout).toBeLessThanOrEqual(5000 - 1000); // the deadline is the ORIGINAL start + 5000; 1000 ms were already consumed
    expect(b.maxWait).toBeGreaterThanOrEqual(1);
  });

  it("two Course-lock timeouts: the Course-lock error is rethrown after exactly two attempts and the body is never entered", async () => {
    const clock = { now: 0 };
    const { db, attempts } = fakeClient(() => ({ courseError: lockTimeout }), clock, 1000);
    let bodyRuns = 0;
    await expect(run(db, clock, async () => ++bodyRuns)).rejects.toBeInstanceOf(SlidePlanCourseLockTimeoutError);
    expect(attempts).toHaveLength(MAX_PUBLICATION_ATTEMPTS);
    expect(bodyRuns).toBe(0);
  });

  it("insufficient remaining time prevents the retry (less than twice the lock timeout left)", async () => {
    const clock = { now: 0 };
    const { db, attempts } = fakeClient(() => ({ courseError: lockTimeout }), clock, 3500); // 1500 ms left < 2 x 1000
    const events: string[] = [];
    await expect(run(db, clock, async () => 1, { onEvent: (e: string) => events.push(e) })).rejects.toBeInstanceOf(SlidePlanCourseLockTimeoutError);
    expect(attempts).toHaveLength(1);
    expect(events).toEqual(["attempt-1", "retry-skipped-budget"]);
  });

  it("an exhausted deadline never retries and never restarts the budget", async () => {
    const clock = { now: 0 };
    const { db, attempts } = fakeClient(() => ({ courseError: lockTimeout }), clock, 6000);
    await expect(run(db, clock, async () => 1)).rejects.toBeInstanceOf(SlidePlanCourseLockTimeoutError);
    expect(attempts).toHaveLength(1);
  });

  it("both attempts share ONE absolute deadline: the retry's maxWait + timeout is exactly bounded by what remained of the original window", async () => {
    for (const consumed of [1000, 1500, 2000, 3000]) {
      const clock = { now: 0 };
      const { db, attempts } = fakeClient((n) => (n === 1 ? { courseError: lockTimeout } : undefined), clock, consumed);
      await run(db, clock, async () => 1);
      const b = attempts[1]!.opts!;
      expect(b.maxWait + b.timeout).toBeLessThanOrEqual(5000 - consumed);
    }
  });

  it("the original persistence budget is never restarted: the retry window is strictly smaller than the original publication window, and the verification half is never consumed", async () => {
    const clock = { now: 0 };
    const { db, attempts } = fakeClient((n) => (n === 1 ? { courseError: lockTimeout } : undefined), clock, 1000);
    await run(db, clock, async () => 1);
    const original = BOUNDS.maxWaitMs + BOUNDS.timeoutMs; // half of the 10 000 ms budget; the other half stays reserved for verification and settlement
    const retry = attempts[1]!.opts!.maxWait + attempts[1]!.opts!.timeout;
    expect(retry).toBeLessThan(original);
    expect(retry).toBeLessThanOrEqual(original - 1000);
  });

  it.each([
    ["a deadlock (40P01)", deadlock],
    ["a transaction timeout (P2028)", txTimeout],
    ["a connection failure (P1001)", connection],
    ["a plain error", () => new Error("boom")],
  ])("%s at the Course statement is not retried", async (_n, mk) => {
    const clock = { now: 0 };
    const { db, attempts } = fakeClient(() => ({ courseError: mk }), clock);
    await expect(run(db, clock, async () => 1)).rejects.toBeDefined();
    expect(attempts).toHaveLength(1);
  });

  it("a translated PERSISTENCE_FAILED-like error from a transaction is not evidence of a timeout and is not retried", async () => {
    const clock = { now: 0 };
    const attempts: number[] = [];
    const db = {
      $transaction: async () => {
        attempts.push(1);
        throw Object.assign(new Error("persistence failed"), { code: "PERSISTENCE_FAILED" });
      },
    };
    await expect(run(db as never, clock, async () => 1)).rejects.toMatchObject({ code: "PERSISTENCE_FAILED" });
    expect(attempts).toHaveLength(1);
  });

  it("a failure AFTER the body began is never retried, even when it looks like a lock timeout", async () => {
    for (const thrown of [lockTimeout(), new SlidePlanCourseLockTimeoutError(), deadlock(), new Error("after fence")]) {
      const clock = { now: 0 };
      const { db, attempts } = fakeClient(() => undefined, clock);
      let bodyRuns = 0;
      await expect(
        run(db, clock, async () => {
          bodyRuns += 1;
          throw thrown;
        }),
      ).rejects.toBe(thrown);
      expect(bodyRuns).toBe(1);
      expect(attempts).toHaveLength(1);
    }
  });

  it("an ambiguous outcome (the transaction rejects after the body completed) is never retried", async () => {
    const clock = { now: 0 };
    let tx = 0;
    let bodyRuns = 0;
    const db = {
      $transaction: async (fn: (t: never) => Promise<unknown>) => {
        tx += 1;
        await fn(fakeTx().tx);
        throw new Error("commit acknowledgement lost");
      },
    };
    await expect(
      run(db as never, clock, async () => {
        bodyRuns += 1;
        return 1;
      }),
    ).rejects.toThrow("commit acknowledgement lost");
    expect(tx).toBe(1);
    expect(bodyRuns).toBe(1);
  });

  it("without finalizer bounds (offline / mock) the first attempt uses Prisma's defaults exactly as before; the retry is still explicitly bounded", async () => {
    const clock = { now: 0 };
    const { db, attempts } = fakeClient((n) => (n === 1 ? { courseError: lockTimeout } : undefined), clock, 1000);
    await runSlidePlanPublicationTransaction({ db, courseId: "C1", workspaceId: "W1", body: async () => 1, lockTimeoutMs: 1000, nowMs: () => clock.now, startedAtMs: 0 } as never);
    expect(attempts[0]!.opts).toBeUndefined();
    expect(attempts[1]!.opts!.maxWait + attempts[1]!.opts!.timeout).toBeLessThanOrEqual(DEFAULT_PUBLICATION_TOTAL_MS - 1000);
  });

  it("each attempt's Course timeout is clamped to that attempt's transaction timeout", async () => {
    const clock = { now: 0 };
    const sets: unknown[][] = [];
    const db = {
      $transaction: async (fn: (t: never) => Promise<unknown>) => {
        const { tx, log } = fakeTx();
        const out = await fn(tx);
        sets.push(log.filter((l) => l.kind === "set").map((l) => l.values[0]));
        return out;
      },
    };
    await runSlidePlanPublicationTransaction({ db, courseId: "C1", workspaceId: "W1", body: async () => 1, bounds: { maxWaitMs: 1, timeoutMs: 300 }, lockTimeoutMs: 1000, nowMs: () => clock.now, startedAtMs: 0 } as never);
    expect(sets[0]).toEqual(["300ms", "0"]);
  });
});

// -------------------------------------------------------------------------------------------------------------------------------------------------------
// Fix4 (D66 / D67): the retry can never exceed an ORIGINAL transaction limit, and the no-finalizer total is DERIVED from Prisma's defaults
// -------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F70 Fix4 D67: transaction budget (never restarted, never larger than the original limits)", () => {
  it("the no-finalizer total (7 000 ms) is exactly Prisma's interactive defaults: maxWait 2 000 + timeout 5 000 (what the original, option-less $transaction allowed)", () => {
    expect(PRISMA_DEFAULT_MAX_WAIT_MS).toBe(2_000);
    expect(PRISMA_DEFAULT_TIMEOUT_MS).toBe(5_000);
    expect(DEFAULT_PUBLICATION_TOTAL_MS).toBe(PRISMA_DEFAULT_MAX_WAIT_MS + PRISMA_DEFAULT_TIMEOUT_MS);
    expect(DEFAULT_PUBLICATION_TOTAL_MS).toBe(7_000);
  });
  it("splitRetryBounds with a timeout cap never returns a timeout above the cap, and never a sum above the remaining time", () => {
    for (const remaining of [2, 10, 999, 1000, 4000, 5999, 6000, 6999, 7000, 60_000]) {
      const b = splitRetryBounds(remaining, 2_000, 5_000)!;
      expect(b.timeoutMs).toBeLessThanOrEqual(5_000);
      expect(b.maxWaitMs).toBeLessThanOrEqual(2_000);
      expect(b.maxWaitMs + b.timeoutMs).toBeLessThanOrEqual(Math.floor(remaining));
    }
    expect(splitRetryBounds(6_000, 2_000, 5_000)).toEqual({ maxWaitMs: 600, timeoutMs: 5_000 }); // uncapped it would have been 5 400 > the original 5 000
  });
  it("offline / mock (no finalizer): attempt 1 passes NO options; the retry's timeout is at most Prisma's 5 000 and maxWait at most 2 000, whatever time remains (never a larger limit than the original)", async () => {
    for (const consumed of [1000, 1100, 1500]) {
      const clock = { now: 0 };
      const { db, attempts } = fakeClient((n) => (n === 1 ? { courseError: lockTimeout } : undefined), clock, consumed);
      await runSlidePlanPublicationTransaction({ db, courseId: "C1", workspaceId: "W1", body: async () => 1, lockTimeoutMs: 1000, nowMs: () => clock.now, startedAtMs: 0 } as never);
      expect(attempts[0]!.opts).toBeUndefined();
      const b = attempts[1]!.opts!;
      expect(b.timeout).toBeLessThanOrEqual(PRISMA_DEFAULT_TIMEOUT_MS);
      expect(b.maxWait).toBeLessThanOrEqual(PRISMA_DEFAULT_MAX_WAIT_MS);
      expect(consumed + b.maxWait + b.timeout).toBeLessThanOrEqual(DEFAULT_PUBLICATION_TOTAL_MS); // attempt 1 + retry never exceed the original 7 000 ms window
    }
  });
  it("finalizer path: the retry's limits are at most the finalizer's own (1 000 / 4 000), and attempt 1 time + the retry window never exceed the original 5 000 ms publication window", async () => {
    for (const consumed of [1000, 1200, 2000, 3000]) {
      const clock = { now: 0 };
      const { db, attempts } = fakeClient((n) => (n === 1 ? { courseError: lockTimeout } : undefined), clock, consumed);
      await run(db, clock, async () => 1);
      const b = attempts[1]!.opts!;
      expect(b.maxWait).toBeLessThanOrEqual(BOUNDS.maxWaitMs);
      expect(b.timeout).toBeLessThanOrEqual(BOUNDS.timeoutMs);
      expect(consumed + b.maxWait + b.timeout).toBeLessThanOrEqual(BOUNDS.maxWaitMs + BOUNDS.timeoutMs);
    }
  });
  it("lock waiting counts against the SAME window: an attempt that consumed the whole window leaves nothing for a retry (the clock is anchored before begin(), never restarted)", async () => {
    const clock = { now: 0 };
    const { db, attempts } = fakeClient(() => ({ courseError: lockTimeout }), clock, 4_100); // 900 ms left < 2 x 1 000
    await expect(run(db, clock, async () => 1, { startedAtMs: 0 })).rejects.toBeInstanceOf(SlidePlanCourseLockTimeoutError);
    expect(attempts).toHaveLength(1);
  });
});

// -------------------------------------------------------------------------------------------------------------------------------------------------------
// Fix5 (F77): the lock marker is bound to ONE transaction identity, ONE course and ONE workspace, and only a SUCCESSFUL acquisition records it
// -------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F70 Fix5 F77: the caller-lock marker is per transaction identity, course and workspace", () => {
  const acquire = (tx: never, courseId = "C1", workspaceId = "W1") => acquirePublicationCourseLock(tx, { courseId, workspaceId, lockTimeoutMs: 1000 });
  it("a marker recorded for transaction A never authorises transaction B (a later, ungated transaction is refused)", async () => {
    const a = fakeTx().tx;
    const b = fakeTx().tx;
    await acquire(a);
    expect(() => assertPublicationCourseLockHeld(a, "C1", "W1")).not.toThrow();
    expect(() => assertPublicationCourseLockHeld(b, "C1", "W1")).toThrow(SlidePlanPublicationLockContractError);
  });
  it("a marker for another course, or another workspace, never authorises publication", async () => {
    const a = fakeTx().tx;
    await acquire(a, "C1", "W1");
    expect(() => assertPublicationCourseLockHeld(a, "C2", "W1")).toThrow(SlidePlanPublicationLockContractError);
    expect(() => assertPublicationCourseLockHeld(a, "C1", "W2")).toThrow(SlidePlanPublicationLockContractError);
  });
  it("a FAILED acquisition (lock timeout, missing course, unreadable setting) records NO marker", async () => {
    const timeout = fakeTx({ courseError: lockTimeout });
    await expect(acquire(timeout.tx)).rejects.toBeInstanceOf(SlidePlanCourseLockTimeoutError);
    expect(() => assertPublicationCourseLockHeld(timeout.tx, "C1", "W1")).toThrow(SlidePlanPublicationLockContractError);
    const missing = fakeTx({ courseRows: [] });
    await expect(acquire(missing.tx)).rejects.toBeInstanceOf(SlidePlanCourseUnavailableError);
    expect(() => assertPublicationCourseLockHeld(missing.tx, "C1", "W1")).toThrow(SlidePlanPublicationLockContractError);
    const unreadable = fakeTx({ previous: undefined });
    await expect(acquire(unreadable.tx)).rejects.toBeInstanceOf(SlidePlanPublicationLockContractError);
    expect(() => assertPublicationCourseLockHeld(unreadable.tx, "C1", "W1")).toThrow(SlidePlanPublicationLockContractError);
  });
  it("the runner gives every attempt its own transaction object: a marker from a rolled-back first attempt cannot authorise the retry's body, and the body still sees its own marker", async () => {
    const clock = { now: 0 };
    const seen: { tx: unknown; heldInBody: boolean }[] = [];
    let n = 0;
    const db = {
      $transaction: async (fn: (tx: never) => Promise<unknown>) => {
        n += 1;
        const { tx } = fakeTx(n === 1 ? { courseError: lockTimeout } : undefined); // a NEW transaction object per attempt, as Prisma does
        return fn(tx);
      },
    };
    await runSlidePlanPublicationTransaction({
      db: db as never,
      courseId: "C1",
      workspaceId: "W1",
      body: async (tx: never) => {
        let heldInBody = true;
        try {
          assertPublicationCourseLockHeld(tx, "C1", "W1");
        } catch {
          heldInBody = false;
        }
        seen.push({ tx, heldInBody });
        return 1;
      },
      lockTimeoutMs: 1000,
      nowMs: () => clock.now,
      startedAtMs: 0,
    } as never);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.heldInBody).toBe(true);
  });
  it("the test seam binds to the exact course and workspace exactly like a real acquisition (it is not a wildcard marker; its refusal outside NODE_ENV=test is covered above)", () => {
    const tx = fakeTx().tx;
    registerPublicationCourseLockForTests(tx, "C1", "W1");
    expect(() => assertPublicationCourseLockHeld(tx, "C1", "W1")).not.toThrow();
    expect(() => assertPublicationCourseLockHeld(tx, "C2", "W1")).toThrow(SlidePlanPublicationLockContractError);
  });
});
