import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { clearSlidePlanAvailabilityForTests, installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { assertConnectedToExpectedDb, failVisiblyIfRejected, newSessionClient, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { FIX, okResponse } from "./slideRealPlannerHelpers";
import { freezeQuoteExecutionModeForTests, prismaQuoteStore } from "./helpers/slidePlanOfflineFixture";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { AUTHORIZATION_PHRASE, createExperimentalAuthorization } from "../src/lib/slides/planner/realPlannerConfig";
import type { PlannerTransport } from "../src/lib/slides/planner/realClaudeAdapter";
import { validExactQuoteDraft } from "../src/lib/slides/experiments/mockClaudeResponses";
import { classifyError } from "./helpers/pgErrorDiagnostics";

/**
 * UX-3C.5A.4B.5.5-Fix3 (F70 / D57-D62). REAL-POSTGRES worker-path concurrency suite for the Course-first Slide Plan publication. PREPARED, NOT EXECUTED by the implementer
 * (no database access was authorized). Every statement below is a hypothesis until the independent run on `slideplan_r3_c5_test`.
 *
 * WHAT IS REAL. The production `runClaimedJob` (claim by id, offline planner double, the real worker success transaction, the real Course KEY SHARE publication lock and its bounded retry, the real
 * publication service, billing reconciliation) and the REAL pointer writers (`approveOutlineVersion`, `waiveOutlineVersion`, `approveStrategyVersion`, `waiveStrategyVersion`). The only controlled
 * pieces are the offline transport double (no AI provider, no network) and PostgreSQL LOCK GATES held by short-lived single-connection test sessions: a session holds ONE ordinary lock
 * (Lesson FOR UPDATE, Course FOR UPDATE, or a table lock on a table the real writer touches only at its very end) and releases it in `finally`. No production code is mocked or hooked.
 *
 * HOW THE TWO ORDERS ARE FORCED WITHOUT HOOKS
 *   PUBLICATION FIRST  - a gate holds the Lesson row FOR UPDATE; the worker passes Course KEY SHARE, the job fence and the Script FOR SHARE and then WAITS on the Lesson lock, i.e. it provably holds
 *                        Course KEY SHARE; the real pointer writer is then started and must WAIT at its unique-pointer update (FOR UPDATE vs the held KEY SHARE); then the gate opens.
 *   APPROVAL FIRST     - the real writer runs its pointer update and its stale cascade (holding Course FOR UPDATE) and is held at the END of its transaction by a gate that holds ACCESS EXCLUSIVE on a table
 *                        the writer only touches after the cascade ("Approval" for outline approve/waive, "StrategyOption" for strategy approve/waive); the worker is then started and must WAIT at its
 *                        FIRST lock (Course KEY SHARE); then the gate opens.
 * The persistence transaction has a 4 s Prisma timeout and the Course lock a 1 s lock_timeout (one retry), so every gate is released immediately after the blocked session is observed
 * through pg_stat_activity (poll 20 ms). On a heavily loaded machine this can become timing sensitive; that would show as a documented PERSISTENCE_FAILED outcome, never as a wrong publication.
 *
 * DIAGNOSTICS (D61). pg_stat_database.deadlocks is read before and after every concurrent test (a dedicated, otherwise idle database makes the delta attributable); the original error class of every
 * pointer writer is classified with a FIXED vocabulary (no message, SQL, URL or value is stored or printed). Worker outcomes are asserted from the committed job row (status + errorCode).
 *
 * RESIDUE. Rows are never deleted (append-only tables, dedicated database). Fixture prefixes: users `f70w-<8hex>@example.test`, workspaces/courses `f70w-<8hex>`. The 77 residual `b54-<8hex>` users of the
 * earlier package are neither read nor modified. Not covered here (and why): an AMBIGUOUS COMMIT cannot be forced deterministically against a real server without a hook inside the commit; it is covered
 * by the offline suites (slidePlanPublicationLock.f70 + slidePlanExecution F70 block) and a CONNECTION-LOSS test below.
 */
const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("F70-worker", setup);

class Gate {
  private res!: () => void;
  readonly promise = new Promise<void>((r) => (this.res = r));
  open() {
    this.res();
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = 4_000, diagnose?: () => Promise<unknown>): Promise<void> {
  const started = Date.now();
  while (!(await cond())) {
    if (Date.now() - started > timeoutMs) {
      // Fix6 (F79/F80): a timeout carries SANITIZED evidence (fixed vocabulary only: pids, wait events, blocker pids, ages, settled outcomes). It never prints SQL text, values or URLs.
      let evidence: unknown = "unavailable";
      try {
        evidence = diagnose ? await diagnose() : "none";
      } catch {
        evidence = "diagnostics-failed";
      }
      throw new Error(`timed out waiting for: ${what} :: ${JSON.stringify({ elapsedMs: Date.now() - started, deadlineMs: timeoutMs, evidence })}`);
    }
    await sleep(20);
  }
}

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.5-Fix3 F70 worker-path publication vs pointer writers (real Postgres, prepared; not run by the implementer)", () => {
  let prisma: PrismaClient;
  let initialized = false;
  const run = randomUUID().slice(0, 8);
  let seq = 0;
  let worker: typeof import("../src/modules/generation/generation.worker");
  let exec: typeof import("../src/modules/generation/slidePlanExecution");
  let gensvc: typeof import("../src/modules/generation/generation.service");
  let outlineSvc: typeof import("../src/modules/outline/outline.service");
  let strategySvc: typeof import("../src/modules/strategy/strategy.service");
  let scriptSvc: typeof import("../src/modules/scripts/scripts.service");
  let buildApprovedScriptInput: (typeof import("../src/modules/lessonPlans/slidePlans.write.service"))["buildApprovedScriptInput"];
  const plannedIndexes: { scriptId: string; index: ReturnType<typeof buildSentenceIndex>; ids: string[] }[] = [];
  const temp: PrismaClient[] = [];
  const inflight: Promise<unknown>[] = [];
  const gates: Gate[] = [];
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.push(p.then(() => undefined, () => undefined));
    return p;
  };
  const gate = (): Gate => {
    const g = new Gate();
    gates.push(g);
    return g;
  };
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    temp.push(c);
    return c;
  };

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Observation and gates
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Fix6 (F79/F80). ALL observation runs on ONE dedicated, independent single-connection observer session, never on the pool that the worker and the pointer writers use (no pool starvation, and a blocked
  // writer can never hide the observer). The observer is created lazily and disconnected by afterEach.
  let observerClient: PrismaClient | undefined;
  const observer = (): PrismaClient => (observerClient ??= session());
  /** Settled outcomes of every started operation (fixed vocabulary). Reported by every observation timeout. */
  const outcomes = new Map<string, string>();
  const deadlocks = async (): Promise<number> =>
    Number((await observer().$queryRaw<{ n: bigint | number }[]>`SELECT deadlocks AS "n" FROM pg_stat_database WHERE datname = current_database()`)[0]!.n);
  /** Number of sessions currently WAITING on a lock whose statement text matches. ONLY for statements this suite issues as RAW SQL (unqualified table names); never for Prisma-generated statements, which are schema-qualified. */
  const waitingOn = async (pattern: string): Promise<number> =>
    Number((await observer().$queryRaw<{ n: bigint | number }[]>`SELECT count(*) AS "n" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query ILIKE ${pattern}`)[0]!.n);
  const waitWaiting = (pattern: string, what: string) => waitUntil(async () => (await waitingOn(pattern)) >= 1, what, 4_000, diagnose);
  /** For each session waiting on a lock with matching statement text (raw SQL only): the backend pids that block it (pg_blocking_pids), i.e. PROOF of what actually blocks what. */
  const blockersOf = async (pattern: string): Promise<number[][]> =>
    (await observer().$queryRaw<{ b: number[] }[]>`SELECT pg_blocking_pids(pid) AS b FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query ILIKE ${pattern}`).map((r) => r.b.map(Number));

  /** Backends currently WAITING on a lock that is held by `blockerPid` (PostgreSQL's own pg_blocking_pids), independent of any statement text. */
  const waitersBlockedBy = async (blockerPid: number): Promise<number[]> =>
    (await observer().$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND ${blockerPid}::int = ANY(pg_blocking_pids(pid)) ORDER BY pid`).map((r) => Number(r.pid));
  /** Waits until EXACTLY the expected number of backends are blocked by `blockerPid` and returns their pids. Verified backend identities, not SQL text. */
  async function waitForBlockedBy(blockerPid: number, what: string, count = 1, timeoutMs = 2_500): Promise<number[]> {
    let last: number[] = [];
    await waitUntil(async () => ((last = await waitersBlockedBy(blockerPid)), last.length >= count), what, timeoutMs, diagnose);
    return last;
  }
  /** Sanitized snapshot: pid, state, wait event, blocker pids, age of the state, a FIXED statement class (never the statement), plus every started operation's settled outcome. */
  async function diagnose(): Promise<unknown> {
    const rows = await observer().$queryRaw<{ pid: number; state: string | null; wt: string | null; we: string | null; blockers: number[]; ageMs: number | null; cls: string }[]>`
      SELECT pid, state, wait_event_type AS wt, wait_event AS we, pg_blocking_pids(pid) AS blockers,
             round(extract(epoch FROM (now() - state_change)) * 1000)::int AS "ageMs",
             CASE WHEN query ILIKE '%"Lesson"%FOR UPDATE%' THEN 'LESSON_FOR_UPDATE'
                  WHEN query ILIKE '%"Course"%FOR KEY SHARE%' THEN 'COURSE_KEY_SHARE'
                  WHEN query ILIKE '%"Course"%FOR NO KEY UPDATE%' THEN 'COURSE_NO_KEY_UPDATE'
                  WHEN query ILIKE '%UPDATE%"Course"%' THEN 'COURSE_UPDATE'
                  WHEN query ILIKE 'LOCK TABLE%' THEN 'LOCK_TABLE'
                  ELSE 'OTHER' END AS cls
      FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend' ORDER BY pid`;
    return {
      observerPidExcluded: true,
      backends: rows.map((r) => ({ pid: Number(r.pid), state: r.state, waitEventType: r.wt, waitEvent: r.we, blockedBy: (r.blockers ?? []).map(Number), stateAgeMs: r.ageMs, statementClass: r.cls })),
      outcomes: Object.fromEntries(outcomes),
    };
  }

  const LESSON_LOCK = '%"Lesson"%FOR UPDATE%';
  const COURSE_KEY_SHARE = '%"Course"%FOR KEY SHARE%';
  // Fix6 (F79 root cause): the former COURSE_POINTER_UPDATE text pattern ('%UPDATE "Course"%') cannot match Prisma's schema-qualified statement (UPDATE "public"."Course" ...). The pointer writer is now identified by pg_blocking_pids.

  interface Held { pid: number; release: () => Promise<void> }
  /** Holds ONE lock in a dedicated single-connection session until released; resolves once the lock is held. `pid` is that session's backend pid (for pg_blocking_pids evidence). */
  async function hold(sql: string): Promise<Held> {
    const c = session();
    const locked = new Gate();
    const go = gate();
    let pid = 0;
    const op = track(
      c.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(sql); // fixed statements built in this file only
          pid = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
          locked.open();
          await go.promise;
        },
        { timeout: 60_000, maxWait: 10_000 },
      ),
    );
    await Promise.race([locked.promise, op]);
    return {
      pid,
      release: async () => {
        go.open();
        await op.catch(() => undefined);
      },
    };
  }
  const holdLesson = (id: string) => hold(`SELECT "id" FROM "Lesson" WHERE "id" = '${id.replace(/'/g, "")}' FOR UPDATE`);
  const holdCourse = (id: string) => hold(`SELECT "id" FROM "Course" WHERE "id" = '${id.replace(/'/g, "")}' FOR UPDATE`);
  const holdTable = (table: "Approval" | "StrategyOption") => hold(`LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // Fixture: a course with an approved outline pointer, optional approved strategy, an approved script, a quote and a claimed RUNNING slide_plan job
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  interface W {
    userId: string;
    wsId: string;
    courseId: string;
    lessonId: string;
    scriptId: string;
    outline1Id: string;
    outline2Id: string;
    strategy2Id: string | null;
  }
  interface WorldOpts {
    /** outline 2 carries a fork of the lesson with an identical signature (outline kinds): the dependency is UNCHANGED and the script stays APPROVED. */
    lineage?: boolean;
    /** strategy kinds: true = outline 1 recorded the replaced strategy (the script is staled by the replacement); false = it recorded none (unchanged). */
    strategyChanged?: boolean;
    /** outline 2 / strategy 2 start STALE so that the waive path is valid. */
    stale?: boolean;
    withStrategy?: boolean;
  }
  async function world(o: WorldOpts = {}): Promise<W> {
    const n = randomUUID().slice(0, 8);
    const user = await prisma.user.create({ data: { email: `f70w-${n}@example.test` } });
    const ws = await prisma.workspace.create({ data: { ownerId: user.id, name: `f70w-${n}` } });
    await prisma.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 10_000_000, reservedCredits: 0 } });
    const course = await prisma.course.create({ data: { workspaceId: ws.id, title: `f70w-${n}`, status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    const brief = await prisma.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await prisma.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {}, status: "APPROVED" } });
    let s1: string | null = null;
    let s2: string | null = null;
    if (o.withStrategy) {
      const mk = async (version: number, status: "APPROVED" | "IN_REVIEW" | "STALE") => {
        const v = await prisma.strategyVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version, strategyJson: {}, approvalStatus: status, ...(status === "APPROVED" ? { approvedAt: new Date() } : {}) } });
        const opt = await prisma.strategyOption.create({ data: { strategyVersionId: v.id, label: "o", generatedContentJson: {} } });
        await prisma.strategyVersion.update({ where: { id: v.id }, data: { selectedOptionId: opt.id } });
        return v.id;
      };
      s1 = await mk(1, "APPROVED");
      s2 = await mk(2, o.stale ? "STALE" : "IN_REVIEW");
      await prisma.course.update({ where: { id: course.id }, data: { approvedStrategyVersionId: s1 } });
    }
    const outline1 = await prisma.outlineVersion.create({
      data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "o1", status: "APPROVED", ...(o.withStrategy && o.strategyChanged ? { strategyVersionId: s1 } : {}) },
    });
    const mod = await prisma.module.create({ data: { courseId: course.id, outlineVersionId: outline1.id, order: 1, title: "m" } });
    const lesson = await prisma.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const script = await prisma.scriptVersion.create({
      data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline1.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: JSON.parse(JSON.stringify(FIX.script.sections)) } },
    });
    await prisma.lesson.update({ where: { id: lesson.id }, data: { approvedScriptVersionId: script.id, currentScriptVersionId: script.id, lastScriptVersionNumber: 1 } });
    await prisma.course.update({ where: { id: course.id }, data: { approvedOutlineVersionId: outline1.id } });
    const outline2 = await prisma.outlineVersion.create({
      data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 2, title: "o2", status: o.stale && !o.withStrategy ? "STALE" : "IN_REVIEW" },
    });
    const mod2 = await prisma.module.create({ data: { courseId: course.id, outlineVersionId: outline2.id, order: 1, title: "m" } });
    if (o.lineage) await prisma.lesson.create({ data: { courseId: course.id, moduleId: mod2.id, order: 1, title: "l", forkedFromId: lesson.id } });
    const index = buildSentenceIndex(buildApprovedScriptInput(script.id, script.contentJson as never) as never);
    plannedIndexes.push({ scriptId: script.id, index, ids: index.sentences.map((x) => x.id) });
    return { userId: user.id, wsId: ws.id, courseId: course.id, lessonId: lesson.id, scriptId: script.id, outline1Id: outline1.id, outline2Id: outline2.id, strategy2Id: s2 };
  }
  /** A second lesson (own approved script) in the same course, for concurrent-publication tests. */
  async function extraLesson(w: W): Promise<{ lessonId: string; scriptId: string }> {
    const k = ++seq;
    const mod = await prisma.module.create({ data: { courseId: w.courseId, outlineVersionId: w.outline1Id, order: 100 + k, title: `mx${k}` } });
    const l = await prisma.lesson.create({ data: { courseId: w.courseId, moduleId: mod.id, order: 1, title: `lx${k}` } });
    const s = await prisma.scriptVersion.create({
      data: { lessonId: l.id, courseId: w.courseId, outlineVersionId: w.outline1Id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: JSON.parse(JSON.stringify(FIX.script.sections)) } },
    });
    await prisma.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: s.id, currentScriptVersionId: s.id, lastScriptVersionNumber: 1 } });
    const index = buildSentenceIndex(buildApprovedScriptInput(s.id, s.contentJson as never) as never);
    plannedIndexes.push({ scriptId: s.id, index, ids: index.sentences.map((x) => x.id) });
    return { lessonId: l.id, scriptId: s.id };
  }

  async function queuedClaimed(w: W, lessonId = w.lessonId) {
    const q = await gensvc.createGenerationQuote(w.wsId, w.courseId, "slide_plan", { lessonId });
    await freezeQuoteExecutionModeForTests(prismaQuoteStore(prisma as never), q.id, "offline_test");
    const { id } = await gensvc.createGenerationJob(w.wsId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: `f70w-${run}-${++seq}` });
    const c = await prisma.generationJob.updateMany({ where: { id, status: "QUEUED" }, data: { status: "RUNNING", claimedAt: new Date(), lockedBy: "pg-test", startedAt: new Date() } });
    expect(c.count).toBe(1);
    return { quote: q, jobId: id, claimed: await prisma.generationJob.findUniqueOrThrow({ where: { id } }) };
  }
  function install() {
    const transport: PlannerTransport = {
      async send(req) {
        const matches = plannedIndexes.filter((e) => e.ids.length > 0 && e.ids.every((id) => req.user.includes(id)));
        if (matches.length !== 1) throw new Error("pg test double: request did not match exactly one seeded script");
        return okResponse(JSON.stringify(validExactQuoteDraft(matches[0]!.index)), { model: req.model });
      },
    };
    exec.installSlidePlanOfflineRuntimeForTests({
      transport,
      authorizationFor: (b) => createExperimentalAuthorization({ confirmation: AUTHORIZATION_PHRASE, authorizedBy: "pg-test", scope: b }),
    });
  }
  let workerSeq = 0;
  const startWorker = (claimed: Awaited<ReturnType<typeof queuedClaimed>>["claimed"]) => {
    const key = `worker#${++workerSeq}`;
    outcomes.set(key, "pending");
    return track(
      worker.runClaimedJob(claimed).then(
        () => {
          outcomes.set(key, "resolved");
        },
        (e) => {
          outcomes.set(key, `rejected:${classifyError(e)}`);
          throw e;
        },
      ),
    );
  };
  const ledger = (jobId: string) => prisma.creditLedgerEntry.findMany({ where: { jobId }, orderBy: { createdAt: "asc" } });
  const ledgerShape = async (jobId: string) => (await ledger(jobId)).map((e) => e.type);
  const planCount = (lessonId: string) => prisma.slidePlanVersion.count({ where: { lessonId } });
  const jobRow = (id: string) => prisma.generationJob.findUniqueOrThrow({ where: { id } });
  const scriptStatus = async (id: string) => (await prisma.scriptVersion.findUniqueOrThrow({ where: { id } })).status;
  const pointers = async (courseId: string) => {
    const c = await prisma.course.findUniqueOrThrow({ where: { id: courseId } });
    return { outline: c.approvedOutlineVersionId, strategy: c.approvedStrategyVersionId };
  };

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // The four REAL pointer writers
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  type Kind = "outline-approve" | "outline-waive" | "strategy-approve" | "strategy-waive";
  const KINDS: Kind[] = ["outline-approve", "outline-waive", "strategy-approve", "strategy-waive"];
  const isStrategy = (k: Kind) => k.startsWith("strategy");
  const optsFor = (k: Kind, changed: boolean): WorldOpts => ({
    withStrategy: isStrategy(k),
    stale: k.endsWith("waive"),
    ...(isStrategy(k) ? { strategyChanged: changed } : { lineage: !changed }),
  });
  const writer = (k: Kind, w: W): Promise<unknown> => {
    switch (k) {
      case "outline-approve":
        return outlineSvc.approveOutlineVersion(w.wsId, w.courseId, w.outline2Id, w.userId);
      case "outline-waive":
        return outlineSvc.waiveOutlineVersion(w.wsId, w.courseId, w.outline2Id, w.userId);
      case "strategy-approve":
        return strategySvc.approveStrategyVersion(w.wsId, w.courseId, w.strategy2Id!);
      case "strategy-waive":
        return strategySvc.waiveStrategyVersion(w.wsId, w.courseId, w.strategy2Id!);
    }
  };
  /** The table the real writer touches only AFTER its pointer update and stale cascade. */
  const tailTable = (k: Kind): "Approval" | "StrategyOption" => (isStrategy(k) ? "StrategyOption" : "Approval");
  const expectedPointer = (k: Kind, w: W) => (isStrategy(k) ? { strategy: w.strategy2Id } : { outline: w.outline2Id });
  const settleOp = async (p: Promise<unknown>) => {
    try {
      await p;
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, label: classifyError(e) };
    }
  };
  /** Starts a REAL pointer writer and records its settled outcome (fixed vocabulary) for the observation diagnostics. */
  const startWriter = (k: Kind, w: W) => {
    const key = `writer:${k}`;
    outcomes.set(key, "pending");
    return track(
      settleOp(writer(k, w)).then((o) => {
        outcomes.set(key, o.ok ? "ok" : `refused:${o.label}`);
        return o;
      }),
    );
  };

  beforeAll(async () => {
    const { PrismaClient: PC } = await import("@prisma/client");
    prisma = new PC({ datasources: { db: { url: setup.url } } });
    await assertConnectedToExpectedDb(prisma, setup.dbName);
    registerProductionPrismaClient(globalThis as { prisma?: unknown }, prisma);
    const prismaModule = await import("../src/lib/prisma");
    assertProductionSingletonIsDedicated(prismaModule.prisma, prisma);
    await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName);
    worker = await import("../src/modules/generation/generation.worker");
    exec = await import("../src/modules/generation/slidePlanExecution");
    gensvc = await import("../src/modules/generation/generation.service");
    outlineSvc = await import("../src/modules/outline/outline.service");
    strategySvc = await import("../src/modules/strategy/strategy.service");
    scriptSvc = await import("../src/modules/scripts/scripts.service");
    await installAvailableSlidePlanForTests();
    buildApprovedScriptInput = (await import("../src/modules/lessonPlans/slidePlans.write.service")).buildApprovedScriptInput;
    initialized = true;
  });

  afterEach(async () => {
    for (const g of gates.splice(0)) g.open();
    observerClient = undefined; // disconnected below with the other session clients
    outcomes.clear();
    const DEADLINE = Symbol("deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([Promise.allSettled(inflight.splice(0)), new Promise<symbol>((r) => (timer = setTimeout(() => r(DEADLINE), 15_000)))]);
    if (timer) clearTimeout(timer);
    if (outcome === DEADLINE) throw new Error("tracked operations were still running after 15 s; this test's session clients were NOT disconnected");
    const results = await Promise.allSettled(temp.splice(0).map((c) => c.$disconnect()));
    if (results.some((r) => r.status === "rejected")) throw new Error("a temporary session client did not disconnect");
  });

  afterAll(async () => {
    try {
      exec?.clearSlidePlanOfflineRuntimeForTests();
      if (initialized) await clearSlidePlanAvailabilityForTests();
    } finally {
      await prisma?.$disconnect();
    }
  }, 30_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // 1. PUBLICATION FIRST, every pointer writer, changed and unchanged dependency
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  describe.each(KINDS)("publication first, then %s", (kind) => {
    it.each([{ changed: true }, { changed: false }])("dependency changed=$changed: no deadlock; the writer WAITS for the publication's Course KEY SHARE; both commit; one plan; the script is staled only when the dependency changed", async ({ changed }) => {
      const w = await world(optsFor(kind, changed));
      install();
      const { jobId, claimed } = await queuedClaimed(w);
      const before = await deadlocks();
      const lessonGate = await holdLesson(w.lessonId);
      const op = startWorker(claimed);
      // The publication is the ONLY backend blocked by the test's Lesson gate: its verified backend pid (it holds Course KEY SHARE while it waits).
      const [publicationPid] = await waitForBlockedBy(lessonGate.pid, "worker (publication) blocked by the Lesson gate while holding Course KEY SHARE");
      const wr = startWriter(kind, w);
      // The pointer writer's unique-pointer UPDATE needs a FOR UPDATE row lock, which conflicts with the publication's KEY SHARE: the writer is observed BLOCKED BY THE PUBLICATION'S PID.
      const writerPids = await waitForBlockedBy(publicationPid!, "pointer writer blocked by the publication's Course KEY SHARE (pg_blocking_pids contains the publication pid)");
      expect(writerPids).not.toContain(publicationPid);
      expect(writerPids).not.toContain(lessonGate.pid);
      await lessonGate.release();
      await op;
      const outcome = await wr;
      expect(outcome).toEqual({ ok: true });
      expect(await deadlocks()).toBe(before);
      const job = await jobRow(jobId);
      expect({ status: job.status, errorCode: job.errorCode }).toEqual({ status: "SUCCEEDED", errorCode: null });
      expect(await planCount(w.lessonId)).toBe(1);
      expect(await ledgerShape(jobId)).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
      expect(await pointers(w.courseId)).toMatchObject(expectedPointer(kind, w));
      expect(await scriptStatus(w.scriptId)).toBe(changed ? "STALE" : "APPROVED");
    }, 60_000);
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // 2. APPROVAL FIRST, every pointer writer, changed and unchanged dependency (D60)
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  describe.each(KINDS)("%s first, then publication", (kind) => {
    it.each([{ changed: true }, { changed: false }])("dependency changed=$changed: no deadlock; the worker WAITS at its first lock; changed => SNAPSHOT_CHANGED refusal (no plan, one RELEASE), unchanged => published", async ({ changed }) => {
      const w = await world(optsFor(kind, changed));
      install();
      const { jobId, claimed } = await queuedClaimed(w);
      const before = await deadlocks();
      const tail = await holdTable(tailTable(kind));
      const wr = startWriter(kind, w);
      await waitWaiting(`%${tailTable(kind)}%`, "pointer writer at the end of its transaction, holding Course FOR UPDATE with its cascade applied");
      const op = startWorker(claimed);
      await waitWaiting(COURSE_KEY_SHARE, "worker waiting at its FIRST lock (Course KEY SHARE), holding nothing else");
      await tail.release();
      await op;
      expect(await wr).toEqual({ ok: true });
      expect(await deadlocks()).toBe(before);
      const job = await jobRow(jobId);
      if (changed) {
        expect({ status: job.status, errorCode: job.errorCode }).toEqual({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SCRIPT_CHANGED" });
        expect(await planCount(w.lessonId)).toBe(0);
        expect(await ledgerShape(jobId)).toEqual(["RESERVE", "RELEASE"]);
        expect(await scriptStatus(w.scriptId)).toBe("STALE");
      } else {
        expect({ status: job.status, errorCode: job.errorCode }).toEqual({ status: "SUCCEEDED", errorCode: null });
        expect(await planCount(w.lessonId)).toBe(1);
        expect(await ledgerShape(jobId)).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
        expect(await scriptStatus(w.scriptId)).toBe("APPROVED");
      }
      expect(await pointers(w.courseId)).toMatchObject(expectedPointer(kind, w));
    }, 60_000);
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // 3. Course-lock timeout, bounded retry, exhaustion
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  it("Course lock held ~1.3 s: the FIRST attempt times out (55P03 at the Course lock statement), the ONE retry succeeds; one provider call, one plan, one charge", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const hold1 = await holdCourse(w.courseId);
    const t0 = Date.now();
    const op = startWorker(claimed);
    await waitWaiting(COURSE_KEY_SHARE, "worker waiting for Course KEY SHARE");
    await sleep(1_300); // beyond the 1 s Course lock timeout of attempt 1, inside the retry attempt
    await hold1.release();
    await op;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_000);
    expect({ status: (await jobRow(jobId)).status, plans: await planCount(w.lessonId), ledger: await ledgerShape(jobId) }).toEqual({ status: "SUCCEEDED", plans: 1, ledger: ["RESERVE", "CHARGE", "RELEASE"] });
  }, 60_000);

  it("Course lock held ~2.8 s: BOTH attempts time out; the job FAILS with SLIDE_PLAN_PERSISTENCE_FAILED, nothing is published, the reservation is released exactly once", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const hold1 = await holdCourse(w.courseId);
    const op = startWorker(claimed);
    await waitWaiting(COURSE_KEY_SHARE, "worker waiting for Course KEY SHARE");
    await sleep(2_800);
    await hold1.release();
    await op;
    const job = await jobRow(jobId);
    expect({ status: job.status, errorCode: job.errorCode }).toEqual({ status: "FAILED", errorCode: "SLIDE_PLAN_PERSISTENCE_FAILED" });
    expect(await planCount(w.lessonId)).toBe(0);
    expect(await ledgerShape(jobId)).toEqual(["RESERVE", "RELEASE"]);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // 4. Ownership loss while waiting: running cancel, stale recovery
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  it("running cancel while the publication waits for the Course lock: nothing is published or charged; the job is CANCELLED; one RELEASE", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const hold1 = await holdCourse(w.courseId);
    const op = startWorker(claimed);
    await waitWaiting(COURSE_KEY_SHARE, "worker waiting for Course KEY SHARE");
    await gensvc.cancelGenerationJob(w.wsId, jobId); // the cancel fence takes no Course lock
    await hold1.release();
    await op;
    expect({ status: (await jobRow(jobId)).status, plans: await planCount(w.lessonId), ledger: await ledgerShape(jobId) }).toEqual({ status: "CANCELLED", plans: 0, ledger: ["RESERVE", "RELEASE"] });
  }, 60_000);

  it("stale recovery while the publication waits for the Course lock: the late worker publishes and charges nothing; WORKER_ABANDONED; one RELEASE", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const hold1 = await holdCourse(w.courseId);
    const op = startWorker(claimed);
    await waitWaiting(COURSE_KEY_SHARE, "worker waiting for Course KEY SHARE");
    await prisma.generationJob.update({ where: { id: jobId }, data: { claimedAt: new Date(0) } });
    expect(await worker.recoverStaleRunningJob(await jobRow(jobId), new Date(Date.now() - 1_000))).toBe(true);
    await hold1.release();
    await op;
    const job = await jobRow(jobId);
    expect({ status: job.status, errorCode: job.errorCode, plans: await planCount(w.lessonId), ledger: await ledgerShape(jobId) }).toEqual({ status: "FAILED", errorCode: "WORKER_ABANDONED", plans: 0, ledger: ["RESERVE", "RELEASE"] });
  }, 60_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // 5. Accepted job after archive, duplicate publication, multiple concurrent publications
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  it("an ACCEPTED job whose course was archived before publication still completes (D60): one plan, one charge", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    await prisma.course.update({ where: { id: w.courseId }, data: { archivedAt: new Date() } });
    await worker.runClaimedJob(claimed);
    expect({ status: (await jobRow(jobId)).status, plans: await planCount(w.lessonId), ledger: await ledgerShape(jobId) }).toEqual({ status: "SUCCEEDED", plans: 1, ledger: ["RESERVE", "CHARGE", "RELEASE"] });
  }, 60_000);

  it("duplicate publication: two concurrent runClaimedJob calls on the same claimed job yield exactly one plan and one charge; no deadlock", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const before = await deadlocks();
    await Promise.allSettled([worker.runClaimedJob(claimed), worker.runClaimedJob(claimed)]);
    expect(await deadlocks()).toBe(before);
    expect({ status: (await jobRow(jobId)).status, plans: await planCount(w.lessonId) }).toEqual({ status: "SUCCEEDED", plans: 1 });
    const l = await ledger(jobId);
    expect(l.filter((e) => e.type === "CHARGE")).toHaveLength(1);
    expect(l.filter((e) => e.type === "RELEASE")).toHaveLength(1);
  }, 60_000);

  it("three concurrent publications on ONE course (different lessons): Course KEY SHARE is shared; no deadlock; three plans; every ledger is RESERVE, CHARGE, RELEASE", async () => {
    const w = await world();
    install();
    const lessons = [{ lessonId: w.lessonId }, await extraLesson(w), await extraLesson(w)];
    const jobs = [] as Awaited<ReturnType<typeof queuedClaimed>>[];
    for (const l of lessons) jobs.push(await queuedClaimed(w, l.lessonId));
    const before = await deadlocks();
    await Promise.all(jobs.map((j) => worker.runClaimedJob(j.claimed)));
    expect(await deadlocks()).toBe(before);
    for (let i = 0; i < jobs.length; i++) {
      expect({ status: (await jobRow(jobs[i]!.jobId)).status, plans: await planCount(lessons[i]!.lessonId), ledger: await ledgerShape(jobs[i]!.jobId) }).toEqual({ status: "SUCCEEDED", plans: 1, ledger: ["RESERVE", "CHARGE", "RELEASE"] });
    }
  }, 90_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // 6. Queued lock upgrade, three transactions
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  it("THREE transactions: a holder with Course FOR UPDATE, a QUEUED publication (KEY SHARE) and a QUEUED real outline approval (NO KEY UPDATE then the pointer upgrade): both are ACTUALLY blocked by the holder (pg_blocking_pids), both complete within a bound, no deadlock, and the outcome is one of the consistent orders", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const before = await deadlocks();
    const holder = await holdCourse(w.courseId);
    const op = startWorker(claimed);
    await waitWaiting(COURSE_KEY_SHARE, "publication queued behind the FOR UPDATE holder");
    const wr = startWriter("outline-approve", w);
    await waitUntil(async () => (await waitingOn('%"Course"%FOR NO KEY UPDATE%')) >= 1, "approval queued behind the FOR UPDATE holder");
    // ACTUAL blocking, not assumed: each waiting statement is blocked BY the holder's backend (PostgreSQL's own pg_blocking_pids)
    const publicationBlockers = await blockersOf(COURSE_KEY_SHARE);
    const approvalBlockers = await blockersOf('%"Course"%FOR NO KEY UPDATE%');
    expect(publicationBlockers.length).toBeGreaterThanOrEqual(1);
    expect(publicationBlockers.every((b) => b.includes(holder.pid))).toBe(true);
    expect(approvalBlockers.length).toBeGreaterThanOrEqual(1);
    expect(approvalBlockers.every((b) => b.includes(holder.pid))).toBe(true);
    const releasedAt = Date.now();
    await holder.release();
    await op;
    expect(await wr).toEqual({ ok: true });
    expect(Date.now() - releasedAt).toBeLessThan(8_000); // BOUNDED completion after the holder left (the publication window is 5 s, the writer's lock timeout 3 s)
    expect(await deadlocks()).toBe(before);
    const job = await jobRow(jobId);
    expect((await pointers(w.courseId)).outline).toBe(w.outline2Id);
    // consistent orders: publication committed before the pointer move (plan 1, charged, script staled afterwards); the pointer move committed first (SNAPSHOT_CHANGED refusal, no plan, one RELEASE);
    // or - only if the publication's own bounded Course-lock timeouts were exhausted while queued - the existing PERSISTENCE_FAILED finalization (no plan, one RELEASE). Never a half state.
    if (job.status === "SUCCEEDED") {
      expect(await planCount(w.lessonId)).toBe(1);
      expect(await ledgerShape(jobId)).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
    } else {
      expect({ status: job.status, code: job.errorCode }).toMatchObject({ status: expect.stringMatching(/^FAILED/), code: expect.stringMatching(/^SLIDE_PLAN_(SCRIPT_CHANGED|PERSISTENCE_FAILED)$/) });
      expect(await planCount(w.lessonId)).toBe(0);
      expect(await ledgerShape(jobId)).toEqual(["RESERVE", "RELEASE"]);
    }
  }, 60_000);

  it("D63 OBSERVATION (not an assumption): while a real pointer writer is QUEUED for FOR UPDATE behind a publication's KEY SHARE, a SECOND publication on the same course is measured: whether it is blocked is RECORDED, and either way everything completes within a bound without a deadlock", async () => {
    const w = await world();
    install();
    const second = await extraLesson(w);
    const first = await queuedClaimed(w);
    const other = await queuedClaimed(w, second.lessonId);
    const before = await deadlocks();
    const lessonGate = await holdLesson(w.lessonId); // publication 1 passes Course KEY SHARE, then waits on ITS lesson: it keeps holding KEY SHARE
    const op1 = startWorker(first.claimed);
    const [publication1Pid] = await waitForBlockedBy(lessonGate.pid, "publication 1 (verified pid) blocked by its Lesson gate while holding Course KEY SHARE");
    const wr = startWriter("outline-approve", w);
    const [writerPid] = await waitForBlockedBy(publication1Pid!, "pointer writer QUEUED for FOR UPDATE behind publication 1's KEY SHARE (pg_blocking_pids contains publication 1's pid)");
    const t0 = Date.now();
    const op2 = startWorker(other.claimed); // a NEW KEY SHARE request while the FOR UPDATE request is queued
    // MEASURE (never assume): sample for up to 500 ms (inside the 1 s Course-lock timeout of publication 2). Publication 2 is blocked iff some backend OTHER than the writer is waiting on a lock
    // whose blockers include the writer or publication 1 (its own Course KEY SHARE statement is raw SQL, so its text class is also recorded).
    let op2Settled = false;
    void op2.then(() => (op2Settled = true), () => (op2Settled = true));
    let secondBlockedOnCourse = false;
    let secondBlockers: number[] = [];
    const windowStart = Date.now();
    while (!op2Settled && Date.now() - windowStart < 500) {
      const waiting = await observer().$queryRaw<{ pid: number; blockers: number[]; cls: string }[]>`SELECT pid, pg_blocking_pids(pid) AS blockers, CASE WHEN query ILIKE '%"Course"%FOR KEY SHARE%' THEN 'COURSE_KEY_SHARE' ELSE 'OTHER' END AS cls FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
      const hit = waiting.find((r) => r.cls === "COURSE_KEY_SHARE" && Number(r.pid) !== writerPid);
      if (hit) {
        secondBlockedOnCourse = true;
        secondBlockers = (hit.blockers ?? []).map(Number);
        break;
      }
      await sleep(20);
    }
    console.info(`[F70 D63] publication 2 observed ${secondBlockedOnCourse ? `BLOCKED at Course KEY SHARE (blocker pids include writer: ${secondBlockers.includes(writerPid!)}, include publication 1: ${secondBlockers.includes(publication1Pid!)})` : `NOT blocked within the window (settled before the window ended: ${op2Settled})`}`);
    await lessonGate.release();
    await Promise.all([op1, op2]);
    const outcome = await wr;
    console.info(`[F70 D63] result: a new KEY SHARE request behind a queued FOR UPDATE request was ${secondBlockedOnCourse ? "BLOCKED" : "NOT blocked"} (observed on this PostgreSQL version)`);
    expect(Date.now() - t0).toBeLessThan(10_000); // bounded: the second publication's Course timeout and retry are bounded, the writer's lock timeout is bounded
    expect(await deadlocks()).toBe(before);
    expect(outcome.ok || outcome.label === "COURSE_LOCK_TIMEOUT_CLASSIFIED" || outcome.label === "PG_55P03_LOCK_TIMEOUT" || outcome.label === "APP_TYPED_REFUSAL").toBe(true); // 503 INTAKE_BUSY is a typed, bounded refusal
    for (const [job, lessonId] of [[first, w.lessonId], [other, second.lessonId]] as const) {
      const row = await jobRow(job.jobId);
      const plans = await planCount(lessonId);
      const shape = await ledgerShape(job.jobId);
      if (row.status === "SUCCEEDED") {
        expect({ plans, shape }).toEqual({ plans: 1, shape: ["RESERVE", "CHARGE", "RELEASE"] });
      } else {
        expect(row.status).toMatch(/^FAILED/);
        expect({ plans, shape }).toEqual({ plans: 0, shape: ["RESERVE", "RELEASE"] });
      }
    }
  }, 60_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // 7. Connection loss before the body is NOT retried
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  it("the worker's backend is terminated while it waits on the Lesson lock (a connection-class failure after the body began): never retried, never published, no CHARGE", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const lessonGate = await holdLesson(w.lessonId);
    const op = startWorker(claimed);
    await waitWaiting(LESSON_LOCK, "worker waiting on the Lesson lock");
    await prisma.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${LESSON_LOCK} AND pid <> pg_backend_pid()`;
    await lessonGate.release();
    await op;
    const types = await ledgerShape(jobId);
    expect(await planCount(w.lessonId)).toBe(0);
    expect(types.filter((t) => t === "CHARGE")).toHaveLength(0);
    expect(types.filter((t) => t === "RESERVE")).toHaveLength(1);
    expect(types.filter((t) => t === "RELEASE").length).toBeLessThanOrEqual(1);
    expect((await jobRow(jobId)).status).not.toBe("SUCCEEDED");
  }, 60_000);

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // 8. B5.6-Fix3 (H16): the REAL Slide Plan publication (production runClaimedJob + persistSlidePlanStageResult) against the REAL script deletion service (scripts.service.deleteScriptVersion).
  //
  // REACHABILITY (read from source, not assumed): the deletion takes Course FOR NO KEY UPDATE (compatible with the publication's Course KEY SHARE), then performs, in order, the pointer / status
  // guards (current pointer, APPROVED / WAIVED, Lesson.approvedScriptVersionId), then findScriptDeletionBlocker (dependent rows, then NON-TERMINAL jobs whose frozen scriptVersionId equals the target),
  // and only then the guarded DELETE. The script a Slide Plan publication is built from is, by construction, the lesson's APPROVED script, and the job that will publish it is a RUNNING job that
  // freezes that very id. Both protections therefore refuse the deletion BEFORE the contested ScriptVersion ROW-lock / foreign-key boundary can be reached; they are preserved here, never
  // weakened. The boundary itself (the DELETE hitting SlidePlanVersion_scriptVersionId_fkey) remains the last line of defence and is covered by isDependentScriptFkViolation (unit) and by
  // b56.scriptDeletion.postgres.integration.test.ts (a dependent row committed between the count and the delete). What these tests prove on the REAL publication path:
  //   - the deletion is never queued behind (and never deadlocks with) the publication's Course KEY SHARE / Script FOR SHARE / Lesson FOR UPDATE interaction;
  //   - the deletion is refused with the protected 409, nothing is deleted, no pointer is nulled;
  //   - the publication then commits normally: one plan referencing the intact script, RESERVE / CHARGE / RELEASE exactly once.
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
      return null;
    } catch (e) {
      return { status: (e as { statusCode?: number; status?: number }).statusCode ?? (e as { status?: number }).status ?? null, message: String((e as { message?: string }).message ?? "") };
    }
  };

  it("H16 PUBLICATION FIRST: the publication parked holding Course KEY SHARE + Script FOR SHARE; the REAL deletion of its approved script is refused (409) WITHOUT waiting on the publication; nothing deleted, no pointer nulled; the publication then commits (one plan, RESERVE/CHARGE/RELEASE)", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const before = await deadlocks();
    const lessonGate = await holdLesson(w.lessonId);
    const op = startWorker(claimed);
    const [publicationPid] = await waitForBlockedBy(lessonGate.pid, "worker (publication) blocked by the Lesson gate while holding Course KEY SHARE and the Script FOR SHARE lock");
    // the deletion must COMPLETE (refuse) while the publication is still parked: it is not queued behind the publication
    const deleting = track(refusal(scriptSvc.deleteScriptVersion(w.wsId, w.courseId, w.lessonId, w.scriptId)));
    const raced = await Promise.race([deleting, sleep(2_000).then(() => "STILL_WAITING" as const)]);
    expect(raced).not.toBe("STILL_WAITING");
    expect((raced as { status: number | null }).status).toBe(409);
    // The target is BOTH the lesson's current and approved script; deleteScriptVersion evaluates the CURRENT-pointer guard first (scripts.service.ts), so that is the exact applicable refusal.
    expect((raced as { message: string }).message).toBe("The current script version cannot be deleted");
    expect(await waitersBlockedBy(publicationPid!)).toEqual([]); // no backend is blocked by the publication: the deletion never queued behind it
    expect(await scriptStatus(w.scriptId)).toBe("APPROVED"); // still there, still approved
    await lessonGate.release();
    await op;
    expect(await deadlocks()).toBe(before);
    const job = await jobRow(jobId);
    expect({ status: job.status, errorCode: job.errorCode }).toEqual({ status: "SUCCEEDED", errorCode: null });
    expect(await ledgerShape(jobId)).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
    const plans = await prisma.slidePlanVersion.findMany({ where: { lessonId: w.lessonId } });
    expect(plans).toHaveLength(1);
    expect(plans[0]!.scriptVersionId).toBe(w.scriptId); // no broken Slide Plan reference
    const lesson = await prisma.lesson.findUniqueOrThrow({ where: { id: w.lessonId } });
    expect([lesson.approvedScriptVersionId, lesson.currentScriptVersionId]).toEqual([w.scriptId, w.scriptId]); // no silent pointer nullification
  }, 60_000);

  it("H16 DELETION FIRST: the REAL deletion and the REAL publication both queue behind a Course FOR UPDATE gate (deletion first); after release the deletion is refused (409) and the publication commits; both are observed BLOCKED BY THE GATE (pg_blocking_pids); no deadlock", async () => {
    const w = await world();
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const before = await deadlocks();
    const gateHold = await holdCourse(w.courseId);
    const deleting = track(refusal(scriptSvc.deleteScriptVersion(w.wsId, w.courseId, w.lessonId, w.scriptId)));
    await waitForBlockedBy(gateHold.pid, "the REAL deletion blocked by the Course gate (its first lock: Course FOR NO KEY UPDATE)", 1);
    const op = startWorker(claimed);
    const both = await waitForBlockedBy(gateHold.pid, "the REAL publication ALSO blocked by the Course gate (Course KEY SHARE)", 2);
    expect(new Set(both).size).toBe(2);
    await gateHold.release();
    const refused = await deleting;
    await op;
    expect(refused?.status).toBe(409);
    expect(await deadlocks()).toBe(before);
    const job = await jobRow(jobId);
    expect({ status: job.status, errorCode: job.errorCode }).toEqual({ status: "SUCCEEDED", errorCode: null });
    expect(await ledgerShape(jobId)).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
    expect(await planCount(w.lessonId)).toBe(1);
    expect(await scriptStatus(w.scriptId)).toBe("APPROVED");
    const lesson = await prisma.lesson.findUniqueOrThrow({ where: { id: w.lessonId } });
    expect([lesson.approvedScriptVersionId, lesson.currentScriptVersionId]).toEqual([w.scriptId, w.scriptId]);
  }, 60_000);

  it("H16 UNRELATED version: while the publication is parked, the REAL deletion of an ELIGIBLE older version of the SAME lesson proceeds and commits (no queuing behind the publication, no deadlock); the publication's script and plan are untouched", async () => {
    const w = await world();
    const older = await prisma.scriptVersion.create({
      data: { lessonId: w.lessonId, courseId: w.courseId, outlineVersionId: w.outline1Id, version: 2, status: "IN_REVIEW", contentJson: { sections: JSON.parse(JSON.stringify(FIX.script.sections)) } },
    });
    install();
    const { jobId, claimed } = await queuedClaimed(w);
    const before = await deadlocks();
    const lessonGate = await holdLesson(w.lessonId);
    const op = startWorker(claimed);
    const [publicationPid] = await waitForBlockedBy(lessonGate.pid, "publication parked holding Course KEY SHARE and Script FOR SHARE");
    const deleting = track(scriptSvc.deleteScriptVersion(w.wsId, w.courseId, w.lessonId, older.id).then(() => "DELETED" as const, () => "REFUSED" as const));
    const raced = await Promise.race([deleting, sleep(2_000).then(() => "STILL_WAITING" as const)]);
    expect(raced).toBe("DELETED");
    expect(await waitersBlockedBy(publicationPid!)).toEqual([]);
    expect(await prisma.scriptVersion.count({ where: { id: older.id } })).toBe(0);
    await lessonGate.release();
    await op;
    expect(await deadlocks()).toBe(before);
    expect((await jobRow(jobId)).status).toBe("SUCCEEDED");
    expect(await ledgerShape(jobId)).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
    expect(await planCount(w.lessonId)).toBe(1);
    expect(await scriptStatus(w.scriptId)).toBe("APPROVED");
  }, 60_000);
});
