import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationJob, PrismaClient } from "@prisma/client";
import type { ProviderSpendService } from "../src/modules/providerSpend/providerSpend.service";
import { createAuthorizedClaudeTransportForTesting } from "../src/modules/claudeTransport/authorizedClaudeTransport";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { validExactQuoteDraft } from "../src/lib/slides/experiments/mockClaudeResponses";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { MODEL, USAGE } from "./helpers/claudeTransportFixtures";
import { identityOf } from "./helpers/slidePlanRequestRouting";
import { FIX } from "./slideRealPlannerHelpers";

/**
 * R3-4D.5.C PREPARED REAL-POSTGRES integration tests of atomic RUNNING slide-plan cancellation. NOT RUN by the implementer: no database was created, migrated or
 * modified. OPT-IN and DEDICATED exactly like slidePlanProduction.postgres.integration.test.ts: it is skipped unless SLIDE_PLAN_DB_TEST_URL names a FRESH,
 * dedicated database whose name matches /^provider_spend_r\d+_test(_[a-z0-9]+)*$/ (e.g. provider_spend_r3_test_d5c) with the full migration history applied.
 * It COMMITS fixtures and refuses a database that already holds provider execution attempts. Barriers are ownership/lock observations through a separate PROBE
 * session or gated test seams (deferred SDK, gated SDK loader, gated acquireSend), never sleeps as synchronization. The cross-process race between the final
 * ownership verification and the SDK call is ACCEPTED (Q2) and is deliberately NOT asserted away here.
 * Every fixture ends financially consistent: each job is CANCELLED with exactly one full RELEASE (corrupted fixtures are repaired and then cancelled).
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("A4-R3-4D.5.C", setup);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TIMINGS = { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000, preflightBudgetMs: 30_000, staleJobTimeoutMs: 600_000, lockTimeoutMs: 1_000 };
// Synthetic limits, deliberately roomy: spend accumulates over the whole suite in one database, and only the tests that set their own limit may reach one.
const LIMITS = { perJobCeilingMicroUsd: 500_000n, globalDailyMicroUsd: 50_000_000n, userDailyMicroUsd: 8_000_000n, userMonthlyMicroUsd: 80_000_000n, globalDailyFailedCostMicroUsd: 12_000_000n, maxConcurrentSends: 2 };

describe.skipIf(!setup.enabled)("R3-4D.5.C atomic RUNNING slide-plan cancellation (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = [];
  // R3-4D.3.D.3 client lifecycle: `clients` holds every Prisma session client this file created. The first `persistentCount` entries (admin, probe, audit) live until afterAll;
  // every later entry is TEST-OWNED and is disconnected by afterEach (each client pins one PostgreSQL connection, so leaking them exhausts max_connections across 80 cases).
  let persistentCount = 0;
  // Test-owned clients whose disconnect FAILED: ownership is retained here so the afterAll fallback retries them once (no unbounded retry).
  const undisconnected: PrismaClient[] = [];
  /** Sanitized record of acquireSend outcomes for the CURRENT test only (diagnostics; never alters a result or an exception). */
  const acquisitionLog: string[] = [];
  const safeErr = (e: unknown) => `${(e as { constructor?: { name?: string } })?.constructor?.name ?? "unknown"}${(e as { code?: unknown })?.code != null ? `:${String((e as { code?: unknown }).code).replace(/[^A-Za-z0-9_]/g, "").slice(0, 40)}` : ""}`;
  /** Wrap an acquireSend port with a pass-through recorder: result returned unchanged, exception rethrown unchanged. */
  const recordAcquire = <F extends (...a: never[]) => Promise<unknown>>(fn: F): F =>
    (async (...a: never[]) => {
      acquisitionLog.push("reached");
      try {
        const r = await fn(...a);
        // Real result shape (providerSpend.service.ts AcquireSendResult): { status: "ACQUIRED", ... } | { status: "DENIED", code, retryable, detail? }. Only the status and the denial code are recorded.
        const x = r as { status?: string; code?: string } | undefined;
        acquisitionLog.push(x?.status === "DENIED" ? `DENIED:${String(x.code ?? "?").replace(/[^A-Za-z0-9_]/g, "").slice(0, 60)}` : `result:${String(x?.status ?? "ok").replace(/[^A-Za-z0-9_]/g, "").slice(0, 40)}`);
        return r;
      } catch (e) {
        acquisitionLog.push(`threw:${safeErr(e)}`);
        throw e;
      }
    }) as F;
  /** Failure-message suffix: sanitized acquisition summary plus a bounded connection count via the independent probe session. Never throws. */

  let admin: PrismaClient;
  /**
   * A SEPARATE database session for everything a test does WHILE the production worker's transaction is open. `admin` is also the production singleton
   * (`registerProductionPrismaClient`) and, like every session client, has exactly ONE pooled connection: any `admin` query issued from inside a worker
   * transaction hook waits for the connection that very transaction holds (a circular wait that only ends when the 4,000 ms transaction timeout kills it).
   */
  let probe: PrismaClient;
  let audit: ProviderSpendService;
  let gensvc: typeof import("../src/modules/generation/generation.service");
  let worker: typeof import("../src/modules/generation/generation.worker");
  let prod: typeof import("../src/modules/generation/slidePlanProductionExecution");
  let write: typeof import("../src/modules/lessonPlans/slidePlans.write.service");
  let makeService: (clock?: () => string) => ProviderSpendService;
  /** R3-4D.5.C.3: like makeService but with caller-chosen spend limits (a test-only configuration of the REAL service; production limits are untouched). */
  let makeLimitedService: (limits: typeof LIMITS) => ProviderSpendService;
  let initialized = false;
  const run = randomUUID().slice(0, 8);
  let seq = 0;

  const q1 = async <T>(sql: string): Promise<T[]> => admin.$queryRawUnsafe<T[]>(sql);
  const stateOf = async (jobId: string) => (await q1<{ s: string }>(`SELECT "state"::text AS s FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]?.s ?? null;
  const attemptCount = async (jobId: string) => (await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!.n;
  const planCount = async (jobId: string) => admin.slidePlanVersion.count({ where: { generationJobId: jobId } });

  /** Read through the PROBE session: safe to call from inside a hook that runs within the production transaction. */
  const qp = async <T>(sql: string): Promise<T[]> => probe.$queryRawUnsafe<T[]>(sql);

  async function newJob(shared?: { user: { id: string }; ws: { id: string } }, opts: { queued?: boolean } = {}): Promise<{ job: GenerationJob; lessonId: string; scriptId: string; workspaceId: string; clientKey: string }> {
    const user = shared?.user ?? await admin.user.create({ data: { email: `r345b-${run}-${++seq}@example.test` } });
    const ws = shared?.ws ?? await admin.workspace.create({ data: { ownerId: user.id, name: "r345b" } });
    if (!shared) await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 10_000_000, reservedCredits: 0 } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: "r345b" } });
    const brief = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "r345b" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const l = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const s = await admin.scriptVersion.create({ data: { lessonId: l.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: JSON.parse(JSON.stringify(FIX.script.sections)) } } });
    await admin.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: s.id } });
    const q = await gensvc.createGenerationQuote(ws.id, course.id, "slide_plan", { lessonId: l.id });
    const clientKey = `k-${run}-${++seq}`;
    const created = await gensvc.createGenerationJob(ws.id, user.id, course.id, { quoteId: q.id, idempotencyKey: clientKey });
    if (!opts.queued) { // R3-4D.2: `queued: true` leaves the job exactly as createGenerationJob made it (QUEUED, reservation held) for the cancellation tests
      const at = new Date();
      const cl = await admin.generationJob.updateMany({ where: { id: created.id, status: "QUEUED" }, data: { status: "RUNNING", claimedAt: at, lockedBy: `pg-${run}-${seq}`, startedAt: at } });
      expect(cl.count).toBe(1);
    }
    return { job: await admin.generationJob.findUniqueOrThrow({ where: { id: created.id } }), lessonId: l.id, scriptId: s.id, workspaceId: ws.id, clientKey };
  }
  async function draftBody(scriptId: string): Promise<string> {
    const sc = await admin.scriptVersion.findUniqueOrThrow({ where: { id: scriptId } });
    return JSON.stringify(validExactQuoteDraft(buildSentenceIndex(write.buildApprovedScriptInput(sc.id, sc.contentJson as never) as never)));
  }
  /** The request identity (sentence-id prefix, derived from the script version id) and the valid draft for exactly that script version. */
  async function draftFor(scriptId: string): Promise<{ identity: string; body: string }> {
    const sc = await admin.scriptVersion.findUniqueOrThrow({ where: { id: scriptId } });
    const index = buildSentenceIndex(write.buildApprovedScriptInput(sc.id, sc.contentJson as never) as never);
    return { identity: identityOf(index), body: JSON.stringify(validExactQuoteDraft(index)) };
  }
  /** Jobs whose attempt is INTENTIONALLY left unresolved (SEND_AUTHORIZED) by the running test. Anything else left in flight fails the test. */
  const expectedUnresolved = new Set<string>();
  type TxSettle = NonNullable<ProviderSpendService["settleAttemptInTransaction"]>;
  type ReadWitnessFn = import("../src/modules/generation/slidePlanPublicationFinalizer").ReadWitness;
  /** Installs the REAL spend service and the REAL authorized transport (fake SDK only). `settleTx` wraps the REAL in-transaction settlement. */
  async function wire(svc: ProviderSpendService, sdk: (body: unknown) => unknown, o: { settleTx?: (real: TxSettle) => TxSettle; readWitness?: ReadWitnessFn } = {}) {
    const sdkCalls: unknown[] = [];
    class FakeSdk { messages = { create: (body: unknown) => { sdkCalls.push(body); return sdk(body); } }; constructor(_: unknown) {} }
    const transport = createAuthorizedClaudeTransportForTesting({ timings: { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 }, getApiKey: () => "test-key-not-real", deps: { loadSdk: async () => ({ default: FakeSdk as never }) } });
    const spend = { acquireSend: recordAcquire(svc.acquireSend), settleAttempt: svc.settleAttempt, settleAttemptInTransaction: o.settleTx ? o.settleTx(svc.settleAttemptInTransaction) : svc.settleAttemptInTransaction, readAttemptSettlement: svc.readAttemptSettlement, readAttemptSettlementLocked: svc.readAttemptSettlementLocked };
    prod.installSlidePlanProductionDepsForTests({ spend, transport, cancellationPollMs: 60_000, ...(o.readWitness ? { readWitness: o.readWitness } : {}) });
    return sdkCalls;
  }
  /** After a SUCCESS-path transaction COMMITS, throws (the caller sees an error although the commit is durable): the ambiguous-commit case, on the real database. */
  function commitThenThrowOnce(): () => void {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let armed = true;
    c.$transaction = async (...a: unknown[]) => {
      const out = await real(...a);
      const opts = a[1] as { maxWait?: number; timeout?: number } | undefined;
      if (armed && opts?.maxWait === 1000 && opts?.timeout === 4000) { armed = false; throw new Error("connection lost after commit"); }
      return out;
    };
    return () => { c.$transaction = real; };
  }
  /** The REAL database-time expiry-only service (the production maintenance composition). */
  async function expirySweeper(clock?: { kind: "fixed_for_tests"; utcIso: () => string }) {
    const { createProviderSpendExpiryService } = await import("../src/modules/providerSpend/providerSpend.service");
    const client = newSessionClient(setup.url);
    clients.push(client);
    return createProviderSpendExpiryService({ db: client, lockTimeoutMs: 1_000, ...(clock ? { clock } : {}) });
  }
  const lateClock = () => { const late = new Date(Date.now() + 10 * 60_000).toISOString().replace("Z", ""); return { kind: "fixed_for_tests" as const, utcIso: () => late }; };
  const ok = (text: string) => ({ model: MODEL, content: [{ type: "text", text }], stop_reason: "end_turn", usage: USAGE, _request_id: "req_pg_1" });


  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    clients.push(admin);
    await assertConnectedToExpectedDb(admin, setup.dbName);
    probe = newSessionClient(setup.url);
    clients.push(probe);
    await assertConnectedToExpectedDb(probe, setup.dbName);
    registerProductionPrismaClient(globalThis as { prisma?: unknown }, admin);
    const prismaModule = await import("../src/lib/prisma");
    assertProductionSingletonIsDedicated(prismaModule.prisma, admin);
    await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName);
    gensvc = await import("../src/modules/generation/generation.service");
    worker = await import("../src/modules/generation/generation.worker");
    prod = await import("../src/modules/generation/slidePlanProductionExecution");
    write = await import("../src/modules/lessonPlans/slidePlans.write.service");
    await installAvailableSlidePlanForTests();
    const bindings = await import("../src/modules/providerSpend/slidePlanSpendBindings");
    makeService = () => {
      const client = newSessionClient(setup.url);
      clients.push(client);
      return bindings.createSlidePlanProviderSpendService({ db: client, config: { limits: LIMITS, timings: TIMINGS } });
    };
    makeLimitedService = (limits) => {
      const client = newSessionClient(setup.url);
      clients.push(client);
      return bindings.createSlidePlanProviderSpendService({ db: client, config: { limits, timings: TIMINGS } });
    };
    const t = await q1<{ a: string | null; b: string | null }>(`SELECT (SELECT conname FROM pg_constraint WHERE conname = 'ProviderExecutionAttempt_period_matches_authorization') AS a, to_regclass('"ProviderSpendCounter"')::text AS b`);
    if (!t[0]?.a || !t[0]?.b) throw new Error("apply the full migration history to this FRESH dedicated database first");
    const prior = await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderExecutionAttempt"`);
    if (prior[0]!.n !== 0) throw new Error("this suite requires a FRESH dedicated database (found existing execution attempts)");
    audit = makeService();
    persistentCount = clients.length; // admin, probe, audit: everything created after this point is test-owned
    initialized = true;
  }, 120_000);

  // Test isolation (R3-4C.5C.3A): production dependencies and the maintenance port are installed per test and ALWAYS removed; a test that leaves an in-flight
  // authorization (some do, on purpose) must not consume the approved concurrent-send cap (2) of every later test. Financial consistency is verified BEFORE and
  // AFTER the real expiry maintenance converts such leftovers (SEND_AUTHORIZED -> UNKNOWN_COST, exposure retained), so nothing is hidden.
  beforeEach(() => {
    if (!initialized) return;
    prod.clearSlidePlanProductionDepsForTests();
    worker.installSpendMaintenancePort(undefined);
    expectedUnresolved.clear();
    acquisitionLog.length = 0;
  });
  afterEach(async () => {
    if (!initialized) return;
    let auditFailure: unknown;
    try {
      await runAfterEachAudits();
    } catch (e) {
      auditFailure = e;
    }
    // Cleanup ALWAYS runs (assertion failure, audit failure or success). Test async work is already settled (the test body awaited it or its own finally did).
    const cleanupProblems = await disposeTestOwnedClients();
    if (auditFailure !== undefined && cleanupProblems.length > 0) {
      throw new AggregateError([auditFailure, new Error(`client cleanup also failed: ${cleanupProblems.join("; ")}`)], "afterEach: audit failure AND client cleanup failure");
    }
    if (auditFailure !== undefined) throw auditFailure;
    if (cleanupProblems.length > 0) throw new Error(`afterEach client cleanup failed: ${cleanupProblems.join("; ")}`);
  }, 30_000);
  /** Removes production references to test clients FIRST, then disconnects every test-owned client; returns sanitized problems (empty when all disconnects succeeded). */
  async function disposeTestOwnedClients(): Promise<string[]> {
    prod.clearSlidePlanProductionDepsForTests();
    worker.installSpendMaintenancePort(undefined);
    const owned = clients.splice(persistentCount);
    const results = await Promise.allSettled(owned.map((cl) => cl.$disconnect()));
    const problems: string[] = [];
    results.forEach((r, i) => {
      if (r.status === "rejected") { undisconnected.push(owned[i]!); problems.push(`disconnect #${i}: ${safeErr(r.reason)}`); }
    });
    return problems;
  }
  async function runAfterEachAudits(): Promise<void> {
    prod.clearSlidePlanProductionDepsForTests();
    worker.installSpendMaintenancePort(undefined);
    const auditAll = async (when: string) => {
      const months = (await qp<{ m: string }>(`SELECT DISTINCT "userMonthKey" AS m FROM "ProviderExecutionAttempt"`)).map((r) => r.m);
      if (months.length === 0) return;
      const rep = await audit.reconstructAndCompare({ monthKeys: months });
      expect(rep.discrepancies, `${when}: ${JSON.stringify(rep.discrepancies)}`).toEqual([]);
    };
    await auditAll("before maintenance");
    const inflight = await qp<{ jobId: string }>(`SELECT "jobId" FROM "ProviderExecutionAttempt" WHERE "state" = 'SEND_AUTHORIZED'`);
    if (inflight.length > 0) {
      // Contain first (so one leak cannot consume the cap of every later test), audit, THEN fail on anything that was not declared.
      await (await expirySweeper(lateClock())).expireInFlightAuthorizations({ limit: 1000 });
      await auditAll("after maintenance");
    }
    const declared = new Set(expectedUnresolved);
    expectedUnresolved.clear();
    const unexpected = inflight.map((r) => r.jobId).filter((id) => !declared.has(id));
    expect(unexpected, "unexpected unresolved (SEND_AUTHORIZED) attempt(s) left by this test; a test that leaves one on purpose must declare it via expectedUnresolved").toEqual([]);
    const missing = [...declared].filter((id) => !inflight.some((r) => r.jobId === id));
    expect(missing, "a declared unresolved attempt was not left in flight").toEqual([]);
  }

  afterAll(async () => {
    try {
      if (!initialized) return;
      prod.clearSlidePlanProductionDepsForTests();
      worker.installSpendMaintenancePort(undefined);
    } finally {
      const results = await Promise.allSettled([...clients, ...undisconnected].map((cl) => cl.$disconnect()));
      const failed = results.filter((r) => r.status === "rejected").map((r) => safeErr((r as PromiseRejectedResult).reason));
      // eslint-disable-next-line no-unsafe-finally -- a failed cleanup must fail the suite
      if (failed.length > 0) throw new Error(`afterAll: ${failed.length} client disconnect(s) failed: ${failed.join(", ")}`);
    }
  });


  const parity = async (svc: ProviderSpendService, jobId: string) => {
    const month = (await q1<{ m: string }>(`SELECT "userMonthKey" AS m FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!.m;
    const rep = await svc.reconstructAndCompare({ monthKeys: [month] });
    expect(rep.discrepancies, JSON.stringify(rep.discrepancies)).toEqual([]);
  };

  const ORDER = ["RESERVE", "CHARGE", "RELEASE"];
  const ledgerRows = async (jobId: string) =>
    (await q1<{ t: string; a: number }>(`SELECT "type"::text AS t, "amount"::int AS a FROM "CreditLedgerEntry" WHERE "jobId" = '${jobId}'`))
      .map((r) => [r.t, r.a] as [string, number]).sort((x, y) => ORDER.indexOf(x[0]) - ORDER.indexOf(y[0]));
  const balanceOf = async (workspaceId: string) => { const b = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId } }); return { availableCredits: b.availableCredits, reservedCredits: b.reservedCredits }; };
  const frozen = (row: { inputSnapshot?: unknown }) => {
    const c = (row.inputSnapshot as { ceiling: { targetGrossMarginPpm: number; microUsdPerCredit: number; reservedCredits: number } }).ceiling;
    return { ppm: BigInt(c.targetGrossMarginPpm), per: BigInt(c.microUsdPerCredit), reserved: BigInt(c.reservedCredits) };
  };
  const refCredits = (cost: bigint, ppm: bigint, per: bigint): bigint => {
    if (cost === 0n) return 0n;
    const num = cost * 1_000_000n; const den = (1_000_000n - ppm) * per;
    let c = num / den; if (c * den < num) c += 1n; return c;
  };
  const providerCost = async (jobId: string) => BigInt((await q1<{ c: string }>(`SELECT "actualProviderCostMicroUsd"::text AS c FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!.c);
  const okWith = (text: string, usage: { input_tokens: number; output_tokens: number }) => ({ model: MODEL, content: [{ type: "text", text }], stop_reason: "end_turn", usage, _request_id: "req_pg_6b" });
  const START_CREDITS = 10_000_000;

  const jobRow = (jobId: string) => admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });

  const pidIn = async (tx: PrismaClient) => (await tx.$queryRawUnsafe<{ p: number }[]>(`SELECT pg_backend_pid()::int AS p`))[0]!.p;
  /**
   * Routes the 1st, 2nd, ... `$transaction` call made on the production singleton to the given distinct database sessions, each parked at a gate until `open(i)` (or restore).
   * Needed because cancelGenerationJob does its ownership reads on the production singleton BEFORE opening its transaction: the transaction is therefore parked
   * AFTER those reads and runs on its own session, so the single production connection stays free for the other contender and for the reads. `restore()` is idempotent, opens
   * every gate and MUST be called in `finally`.
   */
  function routeTransactionsInOrder(targets: PrismaClient[]) {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    const gates = targets.map(() => { let open!: () => void; const p = new Promise<void>((res) => (open = res)); return { p, open }; });
    const arrivals = targets.map(() => { let res!: () => void; const p = new Promise<void>((r) => (res = r)); return { p, res }; });
    let calls = 0;
    c.$transaction = (...a: unknown[]) => {
      const i = calls++;
      if (i >= targets.length) return real(...a);
      arrivals[i]!.res();
      return gates[i]!.p.then(() => (targets[i] as unknown as typeof c).$transaction(...a));
    };
    return {
      arrived: (i: number) => Promise.race([arrivals[i]!.p, sleep(5_000).then(() => { throw new Error(`barrier timeout: transaction #${i + 1} never started`); })]),
      open: (i: number) => gates[i]!.open(),
      openAll: () => gates.forEach((g) => g.open()),
      consumed: () => Math.min(calls, targets.length),
      restore: () => { c.$transaction = real; gates.forEach((g) => g.open()); },
    };
  }

  const backendPid = async (client: PrismaClient) => (await client.$queryRawUnsafe<{ p: number }[]>(`SELECT pg_backend_pid()::int AS p`))[0]!.p;
  async function waitUntilBlockedBy(waiterPid: number, blockerPid: number, queryLike: string, maxMs = 2_500) {
    const t0 = Date.now();
    for (;;) {
      const r = await qp<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${waiterPid} AND wait_event_type = 'Lock' AND query LIKE '%${queryLike}%' AND ${blockerPid} = ANY(pg_blocking_pids(pid))`);
      if (r[0]!.n > 0) return;
      if (Date.now() - t0 > maxMs) throw new Error(`barrier timeout: backend ${waiterPid} is not waiting on "${queryLike}" for a lock held by backend ${blockerPid}`);
      await sleep(25);
    }
  }
  const leaseValid = async (jobId: string) => (await qp<{ v: boolean }>(`SELECT ("inFlightUntil" > date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')) AS v FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!.v;
  const staleThreshold = () => new Date(Date.now() - 600_000);
  const backdate = async (jobId: string) => {
    await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "claimedAt" = now() - interval '30 minutes', "startedAt" = now() - interval '30 minutes' WHERE "id" = '${jobId}'`);
    return admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
  };
  const providerTablesSnapshot = async () => {
    const tables = (await qp<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'Provider%' ORDER BY 1`)).map((r) => r.t);
    const out: Record<string, string> = {};
    for (const t of tables) out[t] = JSON.stringify(await qp(`SELECT to_jsonb(x)::text AS j FROM "${t}" x ORDER BY 1`));
    return out;
  };
  function injectTxFault(model: "creditLedgerEntry" | "workspaceCreditBalance" | "generationJob", method: string): () => void {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let armed = true;
    c.$transaction = async (fn: unknown, ...rest: unknown[]) => {
      if (!armed || typeof fn !== "function") return real(fn, ...rest);
      armed = false;
      return real(async (tx: Record<string, unknown>) => {
        const faulty = new Proxy(tx, {
          get: (t, prop) => {
            const v = (t as Record<string | symbol, unknown>)[prop];
            if (prop !== model) return v;
            return new Proxy(v as object, {
              get: (d, m) => (m === method ? async () => { throw new Error("injected test fault"); } : typeof (d as Record<string | symbol, unknown>)[m] === "function" ? ((d as Record<string | symbol, unknown>)[m] as (...a: unknown[]) => unknown).bind(d) : (d as Record<string | symbol, unknown>)[m]),
            });
          },
        });
        return (fn as (t: unknown) => Promise<unknown>)(faulty);
      }, ...rest);
    };
    return () => { c.$transaction = real; };
  }
  function commitThenThrowOnceAny(): () => void {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let armed = true;
    c.$transaction = async (...a: unknown[]) => {
      const out = await real(...a);
      if (armed) { armed = false; throw new Error("connection lost after commit"); }
      return out;
    };
    return () => { c.$transaction = real; };
  }
  function failAfterCallbackOnce(): () => void {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let armed = true;
    c.$transaction = async (fn: unknown, ...rest: unknown[]) => {
      if (!armed || typeof fn !== "function") return real(fn, ...rest);
      armed = false;
      return real(async (tx: unknown) => { await (fn as (t: unknown) => Promise<unknown>)(tx); throw new Error("injected failure after every write, before commit"); }, ...rest);
    };
    return () => { c.$transaction = real; };
  }
  const lateRecoveryThreshold = () => new Date(Date.now() + 60_000);
  const d3Bindings = () => import("../src/modules/providerSpend/slidePlanSpendBindings");
  async function pastClockService(minutesAgo = 20): Promise<ProviderSpendService> {
    const bindings = await d3Bindings();
    const { createProviderSpendService } = await import("../src/modules/providerSpend/providerSpend.service");
    const client = newSessionClient(setup.url);
    clients.push(client);
    const past = new Date(Date.now() - minutesAgo * 60_000).toISOString().replace("Z", "");
    return createProviderSpendService({ db: client, config: { limits: LIMITS, timings: TIMINGS }, bindings: bindings.SLIDE_PLAN_SPEND_BINDINGS, clock: { kind: "fixed_for_tests", utcIso: () => past } });
  }
  function installTamperedTransport(svc: ProviderSpendService, timings = { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 }): unknown[] {
    const sdkCalls: unknown[] = [];
    const realTransport = createAuthorizedClaudeTransportForTesting({ timings, getApiKey: () => "test-key-not-real", deps: { loadSdk: async () => ({ default: class { messages = { create: (b: unknown) => { sdkCalls.push(b); return ok("x"); } }; constructor(_: unknown) {} } as never }) } });
    prod.installSlidePlanProductionDepsForTests({
      spend: { acquireSend: recordAcquire(svc.acquireSend), settleAttempt: svc.settleAttempt, readAttemptSettlement: svc.readAttemptSettlement },
      transport: { execute: (i) => realTransport.execute({ ...i, authorization: { ...(i.authorization as object), model: "x" } }) },
      cancellationPollMs: 60_000,
    });
    return sdkCalls;
  }
  function installAbortedSignalTransport(svc: ProviderSpendService): unknown[] {
    const sdkCalls: unknown[] = [];
    const realTransport = createAuthorizedClaudeTransportForTesting({ timings: { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 }, getApiKey: () => "test-key-not-real", deps: { loadSdk: async () => ({ default: class { messages = { create: (b: unknown) => { sdkCalls.push(b); return ok("x"); } }; constructor(_: unknown) {} } as never }) } });
    prod.installSlidePlanProductionDepsForTests({
      spend: { acquireSend: recordAcquire(svc.acquireSend), settleAttempt: svc.settleAttempt, readAttemptSettlement: svc.readAttemptSettlement },
      transport: { execute: (i) => realTransport.execute({ ...i, signal: AbortSignal.abort() }) },
      cancellationPollMs: 60_000,
    });
    return sdkCalls;
  }
  function injectCustomerFailureFault(): { restore: () => void; reached: () => boolean } {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let hit = false;
    c.$transaction = async (fn: unknown, ...rest: unknown[]) => {
      if (typeof fn !== "function") return real(fn, ...rest);
      return real(async (tx: Record<string, unknown>) => {
        const guarded = new Proxy(tx, {
          get: (t, prop) => {
            const v = (t as Record<string | symbol, unknown>)[prop];
            if (prop !== "generationJob") return v;
            return new Proxy(v as Record<string | symbol, unknown>, {
              get: (d, m) => {
                if (m === "updateMany") {
                  return async (args: { data?: { status?: string; errorCode?: unknown } }) => {
                    const st = args?.data?.status;
                    if ((st === "FAILED" || st === "FAILED_VALIDATION") && args.data!.errorCode === undefined) { hit = true; throw new Error("injected customer-settlement fault"); }
                    return (d as { updateMany: (a: unknown) => Promise<unknown> }).updateMany(args);
                  };
                }
                const x = d[m];
                return typeof x === "function" ? (x as (...a: unknown[]) => unknown).bind(d) : x;
              },
            });
          },
        });
        return (fn as (t: unknown) => Promise<unknown>)(guarded);
      }, ...rest);
    };
    return { restore: () => { c.$transaction = real; }, reached: () => hit };
  }
  async function interruptBeforeCustomerSettlement(job: GenerationJob, expectedAttemptState: string | null): Promise<void> {
    const f = injectCustomerFailureFault();
    try {
      await expect(worker.runClaimedJob(job)).rejects.toThrow("injected customer-settlement fault");
    } finally {
      f.restore();
      prod.clearSlidePlanProductionDepsForTests();
    }
    expect(f.reached()).toBe(true);
    const row = await jobRow(job.id);
    expect(row.status).toBe("RUNNING");
    expect(row.lockedBy).toBe(job.lockedBy);
    expect(row.claimedAt!.getTime()).toBe(job.claimedAt!.getTime());
    const gotState = await stateOf(job.id);
    expect(gotState, gotState === expectedAttemptState ? "" : `expected attempt state ${String(expectedAttemptState)} but found ${String(gotState)} `).toBe(expectedAttemptState);
  }
  const attemptRow = async (jobId: string) => JSON.stringify(await qp(`SELECT to_jsonb(a)::text AS j FROM "ProviderExecutionAttempt" a WHERE "jobId" = '${jobId}'`));
  const counters = async () => JSON.stringify(await qp(`SELECT to_jsonb(c)::text AS j FROM "ProviderSpendCounter" c ORDER BY 1`));
  /** The exact settled provider cost of the job's attempt (bigint) or null when none is recorded. */
  const attemptCostOf = async (jobId: string): Promise<bigint | null> => {
    const r = (await q1<{ c: string | null }>(`SELECT "actualProviderCostMicroUsd"::text AS c FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0];
    return r?.c == null ? null : BigInt(r.c);
  };
  /** The user-scoped daily spend counter (reserved and settled, exact). The counter is created per user, so it is isolated from every other test. */
  const userSpend = async (userId: string) => {
    const r = await q1<{ r: string; s: string }>(`SELECT "reservedMicroUsd"::text AS r, "settledMicroUsd"::text AS s FROM "ProviderSpendCounter" WHERE "scope" = 'USER_DAILY_SPEND' AND "scopeKey" = '${userId}'`);
    return { reserved: BigInt(r[0]?.r ?? "0"), settled: BigInt(r[0]?.s ?? "0") };
  };
  const releases = async (jobId: string) => (await ledgerRows(jobId)).filter(([t]) => t === "RELEASE").length;
  const charges = async (jobId: string) => (await ledgerRows(jobId)).filter(([t]) => t === "CHARGE").length;
  async function finishLeftoverJob(jobId: string) {
    await (await expirySweeper(lateClock())).expireInFlightAuthorizations({ limit: 1000 });
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(jobId), lateRecoveryThreshold())).toBe("RECOVERED");
  }
  async function expectGenuineSuccess(svc: ProviderSpendService, jobId: string, workspaceId: string, sdkCalls: unknown[]): Promise<bigint> {
    expect(sdkCalls.length).toBe(1);
    const row = await jobRow(jobId);
    const fz = frozen(row);
    const cost = await providerCost(jobId); // the durable provider cost of the real (fake-SDK) call; the CONVERSION below is the independent reference, as in PG-A
    const want = refCredits(cost, fz.ppm, fz.per);
    expect(want > 0n && want < fz.reserved).toBe(true); // genuinely nonzero and below the reservation, so a positive RELEASE exists
    expect(row.status).toBe("SUCCEEDED");
    expect(row.errorCode).toBeNull();
    expect(row.actualCreditsUsed).toBe(Number(want));
    expect(await ledgerRows(jobId)).toEqual([["RESERVE", Number(fz.reserved)], ["CHARGE", Number(want)], ["RELEASE", Number(fz.reserved - want)]]);
    expect(await attemptCount(jobId)).toBe(1);
    expect(await stateOf(jobId)).toBe("COMPLETED_KNOWN_COST");
    expect(await planCount(jobId)).toBe(1);
    await parity(svc, jobId);
    void workspaceId;
    return want;
  }
  async function withOpenSession(acquire: (tx: PrismaClient) => Promise<void>, during: () => Promise<void>): Promise<void> {
    const holder = newSessionClient(setup.url);
    clients.push(holder);
    let go!: () => void;
    const gate = new Promise<void>((res) => (go = res));
    let held!: () => void;
    const locked = new Promise<void>((res) => (held = res));
    const holderDone = holder.$transaction(async (tx) => { await acquire(tx as unknown as PrismaClient); held(); await gate; }, { timeout: 30_000 });
    holderDone.catch(() => undefined);
    await Promise.race([locked, holderDone]);
    let err: unknown;
    try { await during(); } catch (e) { err = e; } finally { go(); }
    const h = await Promise.allSettled([holderDone]);
    if (err) throw err;
    if (h[0]!.status === "rejected") throw (h[0] as PromiseRejectedResult).reason;
  }
  async function waitUntilBlockedByAny(holderPid: number, queryLike: string, maxMs = 2_500) {
    const t0 = Date.now();
    for (;;) {
      const r = await qp<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%${queryLike}%' AND pid <> pg_backend_pid() AND ${holderPid} = ANY(pg_blocking_pids(pid))`);
      if (r[0]!.n > 0) return;
      if (Date.now() - t0 > maxMs) throw new Error(`barrier timeout: no backend running "${queryLike}" is waiting for a lock held by backend ${holderPid}`);
      await sleep(25);
    }
  }
  async function inconsistentCompletedJob() {
    const svc = makeService();
    const made = await newJob();
    const body = await draftBody(made.scriptId);
    await wire(svc, () => ok(body));
    await worker.runClaimedJob(made.job);
    prod.clearSlidePlanProductionDepsForTests();
    const done = await jobRow(made.job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect(await stateOf(made.job.id)).toBe("COMPLETED_KNOWN_COST");
    let corrupted = false;
    const restore = async () => {
      if (!corrupted) return;
      corrupted = false;
      await admin.generationJob.update({ where: { id: made.job.id }, data: { status: done.status, completedAt: done.completedAt, claimedAt: done.claimedAt, startedAt: done.startedAt, actualCreditsUsed: done.actualCreditsUsed } });
    };
    corrupted = true;
    await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "status" = 'RUNNING', "completedAt" = NULL, "claimedAt" = now() - interval '30 minutes', "startedAt" = now() - interval '30 minutes' WHERE "id" = '${made.job.id}'`);
    return { ...made, svc, restore };
  }
  const d3Snapshot = async (jobId: string, workspaceId: string) => {
    const j = await jobRow(jobId);
    return JSON.stringify({
      job: { status: j.status, lockedBy: j.lockedBy, claimedAt: j.claimedAt, errorCode: j.errorCode, completedAt: j.completedAt, actualCreditsUsed: j.actualCreditsUsed },
      ledger: await ledgerRows(jobId), balance: await balanceOf(workspaceId), plans: await planCount(jobId), provider: await providerTablesSnapshot(),
    });
  };

  // ---------------------------------------------------------------------------------------------------------------------------------
  // Scenario infrastructure. Ordering evidence is of two kinds and every test says which one it establishes:
  //   LOCK CONTENTION  = a backend is observed WAITING for a lock held by another backend (pg_stat_activity + pg_blocking_pids, read through the PROBE session).
  //   ORDERED EXECUTION = deterministic sequencing through gated test seams (deferred SDK, gated SDK loader, gated acquireSend, a wrapper around the injected
  //                       transport port that parks the REAL durable ownership verification). Not a lock-race proof.
  // ---------------------------------------------------------------------------------------------------------------------------------
  const waitFor = async (cond: () => boolean | Promise<boolean>, what: string, maxMs = 5_000) => {
    const t0 = Date.now();
    while (!(await cond())) { if (Date.now() - t0 > maxMs) throw new Error(`barrier timeout: ${what}`); await sleep(20); }
  };
  const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => (resolve = r)); return { promise, resolve }; };
  type Gates = {
    loadGate?: Promise<void>; beforeAcquire?: Promise<void>; afterAcquire?: Promise<void>; pollMs?: number;
    /** Wraps the REAL ownership verifier handed to the injected transport port (test-only dependency injection; the production synchronous invocation block is untouched). */
    verifyWrap?: (real: () => Promise<boolean>) => () => Promise<boolean>;
  };
  /** Like wire(): REAL spend service + REAL authorized transport, fake SDK only; plus optional gates. `probe` reports which gate was reached. */
  async function wireX(svc: ProviderSpendService, sdk: (body: unknown) => unknown, g: Gates = {}) {
    const sdkCalls: unknown[] = [];
    const probe = { beforeAcquireEntered: false, afterAcquireEntered: false, verifyEntered: false };
    class FakeSdk { messages = { create: (body: unknown) => { sdkCalls.push(body); return sdk(body); } }; constructor(_: unknown) {} }
    const realTransport = createAuthorizedClaudeTransportForTesting({ timings: { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 }, getApiKey: () => "test-key-not-real", deps: { loadSdk: async () => { if (g.loadGate) await g.loadGate; return { default: FakeSdk as never }; } } });
    const acquire = recordAcquire(svc.acquireSend);
    const acquireSend = (async (...a: never[]) => {
      if (g.beforeAcquire) { probe.beforeAcquireEntered = true; await g.beforeAcquire; }
      const r = await (acquire as (...x: never[]) => Promise<unknown>)(...a);
      if (g.afterAcquire) { probe.afterAcquireEntered = true; await g.afterAcquire; }
      return r;
    }) as typeof svc.acquireSend;
    const transport = { execute: (i: Parameters<typeof realTransport.execute>[0]) => realTransport.execute(g.verifyWrap ? { ...i, verifyOwnership: g.verifyWrap(() => { probe.verifyEntered = true; return i.verifyOwnership(); }) } : i) };
    const spend = { acquireSend, settleAttempt: svc.settleAttempt, settleAttemptInTransaction: svc.settleAttemptInTransaction, readAttemptSettlement: svc.readAttemptSettlement, readAttemptSettlementLocked: svc.readAttemptSettlementLocked };
    prod.installSlidePlanProductionDepsForTests({ spend, transport, cancellationPollMs: g.pollMs ?? 60_000 });
    return { sdkCalls, probe };
  }
  const acquired = () => acquisitionLog.includes("result:ACQUIRED");
  const reservedOf = (j: GenerationJob) => Number(frozen(j).reserved);
  const cancelBody = (job: GenerationJob, ws: string) => gensvc.cancelGenerationJob(ws, job.id);
  /** The final valid state of every CANCELLED fixture: CANCELLED, completedAt set, ownership retained, exactly RESERVE + ONE full RELEASE, no CHARGE, balance restored, no plan. */
  const expectCancelledReleased = async (job: GenerationJob, ws: string) => {
    const row = await jobRow(job.id);
    expect(row.status).toBe("CANCELLED");
    expect(row.completedAt).not.toBeNull();
    expect(row.errorCode).toBeNull();
    expect(row.actualCreditsUsed).toBeNull();
    expect(row.lockedBy).toBe(job.lockedBy);
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", reservedOf(job)], ["RELEASE", reservedOf(job)]]);
    expect(await balanceOf(ws)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await planCount(job.id)).toBe(0);
  };
  const sdkOk = async (scriptId: string) => ok(await draftBody(scriptId));

  // ---- A. cancellation before authorization -------------------------------------------------------------------------------------------------
  it("PG-RC1. [A, AC1] a RUNNING slide-plan job with NO attempt cancels atomically (CANCELLED, one full RELEASE, balance restored); the stale claim then cannot obtain ANY provider acquisition; a repeat cancel is the 409. Evidence: ordered execution. Winner: cancel", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const sdk = await wireX(svc, () => sdkOk(scriptId));
    const providerBefore = await providerTablesSnapshot();
    await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ id: job.id, status: "cancelled" });
    await expectCancelledReleased(job, workspaceId);
    expect(await attemptCount(job.id)).toBe(0);
    await worker.runClaimedJob(job).catch(() => undefined); // the stale claim fails closed at its first durable ownership check
    expect(acquisitionLog).toEqual([]); // acquireSend was never even reached
    expect(sdk.sdkCalls.length).toBe(0);
    expect(await attemptCount(job.id)).toBe(0);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    await expectCancelledReleased(job, workspaceId); // the worker's failure path did not overwrite the terminal row or release again
    await expect(cancelBody(job, workspaceId)).rejects.toMatchObject({ status: 409, message: "Job has already finished and cannot be cancelled" });
    await expectCancelledReleased(job, workspaceId);
  }, 30_000);

  // ---- D. cancellation during SDK initialisation ------------------------------------------------------------------------------------------
  it("PG-RC2. [D, AC13] cancel while the SDK loader is still pending (attempt SEND_AUTHORIZED, nothing sent): the final verification abandons the GENUINE claim, zero SDK calls, PROVEN_NOT_SENT (no cost, no usage), exposure released. Evidence: ordered execution (deferred loader). Winner: cancel", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const load = deferred<void>();
    const { sdkCalls } = await wireX(svc, () => sdkOk(scriptId), { loadGate: load.promise });
    const running = worker.runClaimedJob(job).catch(() => undefined);
    await waitFor(() => acquired(), "attempt acquired");
    expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
    const before = await attemptRow(job.id);
    await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" });
    expect(await attemptRow(job.id)).toBe(before); // cancel never touches the attempt
    load.resolve();
    await running;
    expect(sdkCalls.length).toBe(0);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("PROVEN_NOT_SENT");
    await expectCancelledReleased(job, workspaceId);
    await parity(svc, job.id);
  }, 30_000);

  // ---- E. cancellation during the final ownership verification -----------------------------------------------------------------------------------
  it("PG-RC3. [E, AC11/AC13] cancel commits while the final ownership verification is parked BEFORE its durable read (a test wrapper, NOT an abort signal): when released, the REAL read observes CANCELLED, the transport abandons the genuine claim: zero SDK calls, PROVEN_NOT_SENT, one authorization, one RELEASE, no CHARGE, no publication", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const park = deferred<void>();
    let wrapperEntered = false; // set by the WRAPPER before it parks: the real verifier (and `probe.verifyEntered`) cannot run until the park is released
    const { sdkCalls, probe } = await wireX(svc, () => sdkOk(scriptId), { verifyWrap: (real) => async () => { wrapperEntered = true; await park.promise; return real(); } });
    let running: Promise<unknown> = Promise.resolve();
    try {
      running = worker.runClaimedJob(job).catch(() => undefined);
      await waitFor(() => wrapperEntered, "the final-verification wrapper entered (before any durable ownership read)");
      expect(probe.verifyEntered).toBe(false); // the real durable read has NOT happened yet
      expect(sdkCalls.length).toBe(0);
      expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED"); // the genuine authorization exists
      await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" }); // committed BEFORE the real read
    } finally {
      park.resolve(); // always release the gate and drain the worker
      await running;
    }
    expect(probe.verifyEntered).toBe(true); // the real verifier ran only after the release, and then observed the cancelled job
    expect(sdkCalls.length).toBe(0);
    expect(acquisitionLog.filter((x) => x === "result:ACQUIRED")).toHaveLength(1);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("PROVEN_NOT_SENT"); // genuine pre-invocation abandonment
    await expectCancelledReleased(job, workspaceId); // one RELEASE, no CHARGE, no publication, final CANCELLED
    await parity(svc, job.id);
  }, 30_000);

  // ---- F. ACCEPTED residual cross-process race -------------------------------------------------------------------------------------------------
  it("PG-RC4. [F, AC16] ACCEPTED RESIDUAL RACE: the final durable ownership read genuinely observes the job as OWNED, THEN an independent session commits the cancellation, THEN the previously authorized invocation proceeds: exactly ONE SDK call and ONE authorization/attempt, no second authorization, no publication, no CHARGE, exactly one full RELEASE; the genuine response is settled FAILED_KNOWN_COST (provider exposure preserved). Evidence: ordered execution (a wrapper of the injected transport port parks AFTER the real read returns true; no production seam and no await was added to the synchronous invocation block). NOT lock contention. Winner: cancel commit, invocation still occurs by design (Q2)", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const parked = deferred<void>(); let observed: boolean | undefined;
    const { sdkCalls, probe } = await wireX(svc, () => sdkOk(scriptId), { verifyWrap: (real) => async () => { observed = await real(); await parked.promise; return observed; } });
    const running = worker.runClaimedJob(job).catch(() => undefined);
    await waitFor(() => observed !== undefined, "the real ownership read completed");
    expect(observed).toBe(true); // the read genuinely observed ownership
    expect(probe.verifyEntered).toBe(true);
    expect(sdkCalls.length).toBe(0);
    await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" }); // independent session commits the cancellation
    parked.resolve();
    await running;
    expect(sdkCalls.length).toBe(1); // the previously authorized invocation proceeded: exactly ONE SDK invocation
    // Authorization EVENTS, observed at the acquireSend port (test-only pass-through recorder), not inferred from durable rows: exactly one call and one success.
    expect(acquisitionLog.filter((x) => x === "reached")).toHaveLength(1);
    expect(acquisitionLog.filter((x) => x === "result:ACQUIRED")).toHaveLength(1);
    expect(acquisitionLog.filter((x) => x.startsWith("DENIED") || x.startsWith("threw"))).toHaveLength(0);
    expect(await attemptCount(job.id)).toBe(1); // one durable attempt
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST"); // genuine known-cost evidence, discarded: cost preserved
    const cost = await attemptCostOf(job.id);
    expect(cost).not.toBeNull();
    const userId = (await jobRow(job.id)).userId;
    expect(await userSpend(userId)).toEqual({ reserved: 0n, settled: cost }); // provider counters: the reservation released, the exact known cost settled (once)
    await expectCancelledReleased(job, workspaceId); // no publication, no CHARGE, exactly one RELEASE
    expect(await jobRow(job.id)).toMatchObject({ status: "CANCELLED", completedAt: expect.any(Date) }); // no automatic retry: the job was not re-run
    expect((await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "GenerationJob" WHERE "id" = '${job.id}' AND "status" IN ('QUEUED','RUNNING')`))[0]!.n).toBe(0); // no requeue
    await parity(svc, job.id);
  }, 30_000);

  // ---- G/H/L. in-flight invocation, known cost ---------------------------------------------------------------------------------------------------
  it("PG-RC5. [G,H,L, AC2/AC17/AC33] cancel while the SDK call is in flight, then a late GENUINE response: cancel changes NO provider table (attempt, counters, gate); the response then settles FAILED_KNOWN_COST exactly once; customer ledger unchanged by the late response; no publication; job stays CANCELLED. Evidence: ordered execution (deferred SDK). Winner: cancel before the publication fence", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const resp = deferred<unknown>();
    const { sdkCalls } = await wireX(svc, () => resp.promise);
    const running = worker.runClaimedJob(job).catch(() => undefined);
    await waitFor(() => sdkCalls.length === 1, "SDK invoked");
    expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
    const providerBefore = await providerTablesSnapshot();
    await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" });
    expect(await providerTablesSnapshot()).toEqual(providerBefore); // AC2/AC33: the cancellation transaction wrote no provider row
    const ledgerAtCancel = await ledgerRows(job.id);
    resp.resolve(await sdkOk(scriptId));
    await running;
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST"); // legitimate INDEPENDENT provider settlement (AC33), distinct from the cancel transaction
    expect(await ledgerRows(job.id)).toEqual(ledgerAtCancel);
    await expectCancelledReleased(job, workspaceId);
    await parity(svc, job.id);
  }, 30_000);

  // ---- I. ambiguous abort after invocation --------------------------------------------------------------------------------------------------------
  it("PG-RC6. [I] cancel while the call is in flight with the production ownership WATCH enabled (20 ms poll): the watch observes CANCELLED and aborts the already invoked call: INVOKED_FAILED/cancelled settles UNKNOWN_COST (never PROVEN_NOT_SENT, never released automatically); one SDK call; no publication; job CANCELLED with one RELEASE. Evidence: ordered execution + the real watch. Winner: cancel", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const { sdkCalls } = await wireX(svc, () => new Promise(() => undefined), { pollMs: 20 }); // the SDK promise never settles
    const running = worker.runClaimedJob(job).catch(() => undefined);
    await waitFor(() => sdkCalls.length === 1, "SDK invoked");
    await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" });
    await running;
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    await expectCancelledReleased(job, workspaceId);
    await parity(svc, job.id);
  }, 30_000);

  // ---- J. expiry-first and late response ---------------------------------------------------------------------------------------------------------
  it("PG-RC7. [J, AC22] cancel, then the EXISTING expiry maintenance (an independent operation) makes the in-flight attempt UNKNOWN_COST, then a late genuine response: UNKNOWN_COST is NOT overwritten (never FAILED_KNOWN_COST), no publication, one attempt, ledger unchanged. Evidence: ordered execution. Winner: cancel, then expiry", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const resp = deferred<unknown>();
    const { sdkCalls } = await wireX(svc, () => resp.promise);
    const running = worker.runClaimedJob(job).catch(() => undefined);
    await waitFor(() => sdkCalls.length === 1, "SDK invoked");
    await cancelBody(job, workspaceId);
    expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED"); // cancel did not expire or settle it
    await (await expirySweeper(lateClock())).expireInFlightAuthorizations({ limit: 1000 });
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    resp.resolve(await sdkOk(scriptId));
    await running;
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    expect(await attemptCount(job.id)).toBe(1);
    await expectCancelledReleased(job, workspaceId);
    await parity(svc, job.id);
  }, 30_000);

  // ---- C. unexpired / expired SEND_AUTHORIZED, and the other attempt states (positive financial fixtures) --------------------------------------------
  it("PG-RC8. [C, AC6/AC24/AC25] an EXPIRED genuine SEND_AUTHORIZED (acquired under a test-only past clock, worker interrupted before customer settlement): cancellation SUCCEEDS and does not settle, expire or release the attempt or touch counters; the expiry maintenance then converts it independently. Evidence: ordered execution. (The UNEXPIRED case is PG-RC5/PG-RC9.)", async () => {
    const svc = await pastClockService();
    const { job, workspaceId } = await newJob();
    installTamperedTransport(svc);
    await interruptBeforeCustomerSettlement(job, "SEND_AUTHORIZED");
    expect(await leaseValid(job.id)).toBe(false); // really expired by DATABASE time
    const attemptBefore = await attemptRow(job.id);
    const countersBefore = await counters();
    await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" });
    expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
    expect(await attemptRow(job.id)).toBe(attemptBefore);
    expect(await counters()).toBe(countersBefore);
    await expectCancelledReleased(job, workspaceId);
    await (await expirySweeper()).expireInFlightAuthorizations({ limit: 1000 }); // independent maintenance, real database time
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    expect(await counters()).toBe(countersBefore);
    await expectCancelledReleased(job, workspaceId);
    await parity(svc, job.id);
  }, 60_000);

  for (const fx of [
    { id: "PG-RC9a", state: "UNKNOWN_COST", prep: (svc: ProviderSpendService, _scriptId: string) => wire(svc, () => { throw new Error("socket hang up"); }) },
    { id: "PG-RC9b", state: "FAILED_KNOWN_COST", prep: async (svc: ProviderSpendService, scriptId: string) => {
        const sc = await admin.scriptVersion.findUniqueOrThrow({ where: { id: scriptId } });
        const { invalidSourceDraft } = await import("../src/lib/slides/experiments/mockClaudeResponses");
        const index = buildSentenceIndex(write.buildApprovedScriptInput(sc.id, sc.contentJson as never) as never);
        return wire(svc, () => ok(JSON.stringify(invalidSourceDraft(index))));
      } },
    { id: "PG-RC9c", state: "PROVEN_NOT_SENT", prep: async (svc: ProviderSpendService, _scriptId: string) => installAbortedSignalTransport(svc) },
  ] as const) {
    it(`${fx.id}. [AC6/AC24] a RUNNING job whose attempt is ${fx.state} (worker interrupted before customer settlement) cancels: attempt row and every provider table unchanged by the cancel; CANCELLED + one full RELEASE; strict-verifier-compatible final state. Evidence: ordered execution`, async () => {
      const svc = makeService();
      const { job, scriptId, workspaceId } = await newJob();
      await fx.prep(svc, scriptId);
      await interruptBeforeCustomerSettlement(job, fx.state);
      const providerBefore = await providerTablesSnapshot();
      await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" });
      expect(await providerTablesSnapshot()).toEqual(providerBefore);
      expect(await stateOf(job.id)).toBe(fx.state);
      await expectCancelledReleased(job, workspaceId);
      await parity(svc, job.id);
    }, 30_000);
  }

  // ---- B. cancellation versus acquisition, both orders -------------------------------------------------------------------------------------------
  it("PG-RC10. [B, AC18] ORDER 1 - CANCELLATION FIRST, LOCK CONTENTION: the cancellation owns the job row (its fenced UPDATE ran) while parked on a balance lock held by another session; the worker's genuine acquireSend is PROVEN blocked BY the cancellation's backend; the cancellation commits; acquireSend then answers OWNERSHIP_LOST: no attempt, no counter change, no SDK call", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const { sdkCalls } = await wireX(svc, () => sdkOk(scriptId));
    const s1 = newSessionClient(setup.url); clients.push(s1);
    const pidS1 = await backendPid(s1);
    const router = routeTransactionsInOrder([s1]);
    const providerBefore = await providerTablesSnapshot();
    let holderPid = 0; let cancelP!: Promise<unknown>; let runP!: Promise<unknown>;
    try {
      cancelP = cancelBody(job, workspaceId); cancelP.catch(() => undefined);
      await router.arrived(0); // the cancellation has READ the job as RUNNING and is parked before its transaction
      await withOpenSession(
        async (tx) => { holderPid = await pidIn(tx); await tx.$queryRawUnsafe(`SELECT 1 FROM "WorkspaceCreditBalance" WHERE "workspaceId" = '${workspaceId}' FOR UPDATE`); },
        async () => {
          router.open(0);
          await waitUntilBlockedBy(pidS1, holderPid, "WorkspaceCreditBalance"); // the cancel's guarded balance UPDATE waits => its fenced job UPDATE already ran: it OWNS the job row
          runP = worker.runClaimedJob(job).catch(() => undefined);
          // the worker's preflight read (no lock) sees status RUNNING; its acquireSend then blocks on the job row FOR UPDATE held by the cancellation's backend
          await waitUntilBlockedByAny(pidS1, "FOR UPDATE");
        },
      );
    } finally { router.restore(); await Promise.allSettled([cancelP, runP].filter(Boolean)); }
    await expect(cancelP).resolves.toMatchObject({ status: "cancelled" });
    expect(sdkCalls.length).toBe(0);
    expect(await attemptCount(job.id)).toBe(0);
    expect(acquisitionLog).toContain("DENIED:OWNERSHIP_LOST");
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    await expectCancelledReleased(job, workspaceId);
  }, 40_000);

  it("PG-RC11. [B, AC18] ORDER 1b - CANCELLATION COMMITS BEFORE THE ACQUISITION STATEMENT (gated acquireSend): acquireSend answers OWNERSHIP_LOST, no attempt, no counter mutation, no SDK call; the worker never overwrites the CANCELLED job. Evidence: ordered execution", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const gate = deferred<void>();
    const { sdkCalls, probe } = await wireX(svc, () => sdkOk(scriptId), { beforeAcquire: gate.promise });
    const providerBefore = await providerTablesSnapshot();
    const running = worker.runClaimedJob(job).catch(() => undefined);
    await waitFor(() => probe.beforeAcquireEntered, "worker is about to call acquireSend");
    await cancelBody(job, workspaceId);
    gate.resolve();
    await running;
    expect(acquisitionLog).toContain("DENIED:OWNERSHIP_LOST");
    expect(sdkCalls.length).toBe(0);
    expect(await attemptCount(job.id)).toBe(0);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    await expectCancelledReleased(job, workspaceId);
  }, 30_000);

  it("PG-RC12. [B, AC18] ORDER 2 - ACQUISITION FIRST: the genuine SEND_AUTHORIZED attempt commits first, THEN the cancellation commits (ordered execution, NOT lock contention): the reservation is fully released, the provider attempt, counters and gate are untouched (existing exposure remains), and the in-flight authorization still counts toward the cap", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const after = deferred<void>();
    const { sdkCalls, probe } = await wireX(svc, () => sdkOk(scriptId), { afterAcquire: after.promise });
    const running = worker.runClaimedJob(job).catch(() => undefined);
    await waitFor(() => probe.afterAcquireEntered, "attempt committed");
    expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
    const providerBefore = await providerTablesSnapshot();
    await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" });
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    after.resolve();
    await running; // the final verification observes the cancellation and abandons: nothing was sent
    expect(sdkCalls.length).toBe(0);
    expect(await stateOf(job.id)).toBe("PROVEN_NOT_SENT");
    await expectCancelledReleased(job, workspaceId);
    await parity(svc, job.id);
  }, 30_000);

  // ---- K. publication-first race ---------------------------------------------------------------------------------------------------------------
  it("PG-RC13. [K, AC5/AC19] PUBLICATION FIRST, LOCK CONTENTION: the worker's genuine publication transaction holds the job row; the cancellation's fenced UPDATE is PROVEN blocked BY that backend; publication commits; the cancellation matches zero rows: HTTP 409, job SUCCEEDED, valid plan, exact CHARGE/RELEASE reconciliation, NO additional RELEASE, no provider-state mutation by the cancel", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const body = await draftBody(scriptId);
    const s1 = newSessionClient(setup.url); clients.push(s1);
    const pidS1 = await backendPid(s1); const adminPid = await backendPid(admin);
    const router = routeTransactionsInOrder([s1]);
    let cancelP!: Promise<unknown>; let barrierError: unknown;
    try {
      cancelP = cancelBody(job, workspaceId); cancelP.catch(() => undefined);
      await router.arrived(0);
      const sdkCalls = await wire(svc, () => ok(body), {
        // Runs INSIDE the publication transaction, after its fenced job UPDATE took the job row lock.
        settleTx: (real) => async (tx, i) => {
          router.open(0);
          try { await waitUntilBlockedBy(pidS1, adminPid, "GenerationJob"); } catch (e) { barrierError = e; throw e; }
          return real(tx, i);
        },
      });
      try { await worker.runClaimedJob(job); } finally { router.restore(); await Promise.allSettled([cancelP]); }
      expect(barrierError).toBeUndefined();
      await expect(cancelP).rejects.toMatchObject({ status: 409, message: "Job has already finished and cannot be cancelled" });
      await expectGenuineSuccess(svc, job.id, workspaceId, sdkCalls);
    } finally { router.restore(); }
  }, 40_000);

  // ---- M. failure-first race ------------------------------------------------------------------------------------------------------------------
  it("PG-RC14. [M, AC32] FAILURE FIRST (ordered execution): the cancellation has READ the job as RUNNING and is parked; the worker's genuine failure path (invalid provider output, known cost) completes first; the cancellation then matches zero rows: HTTP 409, job FAILED, exactly one RELEASE, no CHARGE, attempt FAILED_KNOWN_COST, no duplicate settlement", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const s1 = newSessionClient(setup.url); clients.push(s1);
    const router = routeTransactionsInOrder([s1]);
    let cancelP!: Promise<unknown>;
    try {
      cancelP = cancelBody(job, workspaceId); cancelP.catch(() => undefined);
      await router.arrived(0);
      await wire(svc, () => ok("not json"));
      await worker.runClaimedJob(job);
      router.open(0);
      await Promise.allSettled([cancelP]);
    } finally { router.restore(); }
    await expect(cancelP).rejects.toMatchObject({ status: 409, message: "Job has already finished and cannot be cancelled" });
    expect(["FAILED", "FAILED_VALIDATION"]).toContain((await jobRow(job.id)).status); // the worker's genuine failure terminal state
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", reservedOf(job)], ["RELEASE", reservedOf(job)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    expect(await planCount(job.id)).toBe(0);
    await parity(svc, job.id);
  }, 30_000);

  // ---- N. stale-recovery-first race ------------------------------------------------------------------------------------------------------------
  it("PG-RC15. [N, AC32] STALE RECOVERY FIRST (ordered execution, the genuine existing recovery): the cancellation has READ the RUNNING job and is parked; stale recovery commits FAILED WORKER_ABANDONED + one RELEASE; the cancellation then matches zero rows: HTTP 409; exactly one customer terminal transition, no duplicate RELEASE", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    const s1 = newSessionClient(setup.url); clients.push(s1);
    const router = routeTransactionsInOrder([s1]);
    let cancelP!: Promise<unknown>;
    try {
      cancelP = cancelBody(stale, workspaceId); cancelP.catch(() => undefined);
      await router.arrived(0);
      expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
      router.open(0);
      await Promise.allSettled([cancelP]);
    } finally { router.restore(); }
    await expect(cancelP).rejects.toMatchObject({ status: 409, message: "Job has already finished and cannot be cancelled" });
    expect(await jobRow(job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await attemptCount(job.id)).toBe(0);
  }, 30_000);

  // ---- O. concurrent cancellation ---------------------------------------------------------------------------------------------------------------
  it("PG-RC16. [O, AC20] TWO CONCURRENT CANCELS on distinct sessions, LOCK CONTENTION proven: cancel #1 owns the job row (parked on a balance lock held by a third session); cancel #2's fenced UPDATE is PROVEN blocked BY cancel #1's backend; exactly one wins, the loser is the 409, exactly one full RELEASE", async () => {
    const { job, workspaceId } = await newJob();
    const s1 = newSessionClient(setup.url); clients.push(s1);
    const s2 = newSessionClient(setup.url); clients.push(s2);
    const pid1 = await backendPid(s1); const pid2 = await backendPid(s2);
    const router = routeTransactionsInOrder([s1, s2]);
    let holderPid = 0; let a!: Promise<unknown>; let b!: Promise<unknown>; let rs: PromiseSettledResult<unknown>[] = [];
    try {
      a = cancelBody(job, workspaceId); a.catch(() => undefined);
      await router.arrived(0);
      b = cancelBody(job, workspaceId); b.catch(() => undefined);
      await router.arrived(1); // both have READ the job as RUNNING
      await withOpenSession(
        async (tx) => { holderPid = await pidIn(tx); await tx.$queryRawUnsafe(`SELECT 1 FROM "WorkspaceCreditBalance" WHERE "workspaceId" = '${workspaceId}' FOR UPDATE`); },
        async () => {
          router.open(0);
          await waitUntilBlockedBy(pid1, holderPid, "WorkspaceCreditBalance"); // #1 owns the job row (its fenced UPDATE ran)
          router.open(1);
          await waitUntilBlockedBy(pid2, pid1, "GenerationJob"); // #2's fenced UPDATE waits for #1's row lock
        },
      );
      rs = await Promise.allSettled([a, b]);
    } finally { router.restore(); await Promise.allSettled([a, b].filter(Boolean)); }
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((rs.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    await expectCancelledReleased(job, workspaceId);
  }, 40_000);

  // ---- Q. rollback after financial writes --------------------------------------------------------------------------------------------------------
  it("PG-RC17. [Q, AC8] failure AFTER every write succeeded (fenced job UPDATE, RELEASE insert AND guarded balance UPDATE all executed; commit never reached; test-only transaction wrapper): the WHOLE transaction rolls back - job RUNNING, no completedAt, no RELEASE, balance as before, every provider table unchanged; the cancel is then retried by the caller and succeeds", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const balanceBefore = await balanceOf(workspaceId);
    const providerBefore = await providerTablesSnapshot();
    const restore = failAfterCallbackOnce();
    try { await expect(cancelBody(job, workspaceId)).rejects.toThrow("injected failure after every write, before commit"); } finally { restore(); }
    expect(await jobRow(job.id)).toMatchObject({ status: "RUNNING", completedAt: null, errorCode: null, lockedBy: job.lockedBy });
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", reservedOf(job)]]);
    expect(await balanceOf(workspaceId)).toEqual(balanceBefore);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" });
    await expectCancelledReleased(job, workspaceId);
    void svc;
  }, 30_000);

  it("PG-RC18. [AC9] AMBIGUOUS COMMIT: the cancellation committed but the caller saw an error; it is NOT retried; a repeated cancel is the 409 and performs no second RELEASE", async () => {
    const { job, workspaceId } = await newJob();
    const restore = commitThenThrowOnceAny();
    try { await expect(cancelBody(job, workspaceId)).rejects.toThrow("connection lost after commit"); } finally { restore(); }
    await expectCancelledReleased(job, workspaceId);
    await expect(cancelBody(job, workspaceId)).rejects.toMatchObject({ status: 409 });
    await expectCancelledReleased(job, workspaceId);
  }, 30_000);

  it("PG-RC19. [AC6/AC34] INTENTIONALLY INCONSISTENT NEGATIVE FIXTURE (isolated, restored in a finally): a RUNNING job whose attempt is COMPLETED_KNOWN_COST is REFUSED (409 'could not be verified'): no job, ledger, balance, attempt or counter change", async () => {
    const fx = await inconsistentCompletedJob();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const before = await d3Snapshot(fx.job.id, fx.workspaceId);
      await expect(cancelBody(fx.job, fx.workspaceId)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/could not be verified/) });
      expect(await d3Snapshot(fx.job.id, fx.workspaceId)).toBe(before);
      expect(errSpy.mock.calls.some((c) => (c[1] as { reason?: string } | undefined)?.reason === "COMPLETED_ATTEMPT_ON_RUNNING_JOB")).toBe(true);
    } finally { errSpy.mockRestore(); await fx.restore(); }
    expect((await jobRow(fx.job.id)).status).toBe("SUCCEEDED"); // the clean-state verifier never sees the corrupted fixture
  }, 40_000);

  // ---- R. cancel-and-regenerate ------------------------------------------------------------------------------------------------------------------
  it("PG-RC20. [R, AC23, Q7] CANCEL AND REGENERATE through the genuine quote/job/reservation/acquisition paths. A: genuine in-flight SEND_AUTHORIZED, cancelled (exposure and cap slot REMAIN). Replay returns the ORIGINAL job (no new job, no new reservation); a consumed quote with a different key is refused with 409; an expired quote is refused with 400 before any replay. B: a NEW quote, job, reservation and authorization (admitted: capacity exists). C: a third send is DENIED (IN_FLIGHT_CAP) although A is cancelled, because A's unexpired authorization still counts. Everything then resolves to valid financial states", async () => {
    const svc = makeService();
    const A = await newJob();
    const respA = deferred<unknown>(); const respB = deferred<unknown>();
    let n = 0;
    const { sdkCalls } = await wireX(svc, () => { n += 1; if (n === 1) return respA.promise; if (n === 2) return respB.promise; throw new Error("no third SDK call may happen"); });
    const runA = worker.runClaimedJob(A.job).catch(() => undefined);
    await waitFor(() => sdkCalls.length === 1, "A invoked");
    expect(await stateOf(A.job.id)).toBe("SEND_AUTHORIZED");
    const providerBefore = await providerTablesSnapshot();
    const ledgerBefore = await ledgerRows(A.job.id);
    expect(ledgerBefore).toEqual([["RESERVE", reservedOf(A.job)]]);

    await expect(cancelBody(A.job, A.workspaceId)).resolves.toMatchObject({ status: "cancelled" });
    expect(await providerTablesSnapshot()).toEqual(providerBefore); // provider attempt, counters and gate unchanged by the cancellation
    expect(await stateOf(A.job.id)).toBe("SEND_AUTHORIZED"); // exposure remains, still unexpired
    expect(await leaseValid(A.job.id)).toBe(true);
    expect(await ledgerRows(A.job.id)).toEqual([["RESERVE", reservedOf(A.job)], ["RELEASE", reservedOf(A.job)]]);

    // replay of the SAME idempotent request returns the ORIGINAL job: no new job, no new reservation, ledger and balance unchanged
    const row = await jobRow(A.job.id);
    const owner = row.userId;
    const balanceBeforeReplay = await balanceOf(A.workspaceId);
    const replay = await gensvc.createGenerationJob(A.workspaceId, owner, A.job.courseId, { quoteId: row.quoteId, idempotencyKey: A.clientKey });
    expect(replay).toMatchObject({ id: A.job.id, status: "cancelled" });
    expect(await admin.generationJob.count({ where: { courseId: A.job.courseId } })).toBe(1);
    expect(await ledgerRows(A.job.id)).toEqual([["RESERVE", reservedOf(A.job)], ["RELEASE", reservedOf(A.job)]]);
    expect(await balanceOf(A.workspaceId)).toEqual(balanceBeforeReplay);
    // a CONSUMED quote cannot back an independent replacement job: exact 409, nothing created
    await expect(gensvc.createGenerationJob(A.workspaceId, owner, A.job.courseId, { quoteId: row.quoteId, idempotencyKey: `other-${run}` })).rejects.toMatchObject({ status: 409, message: "This quote has already been used to create a job" });
    expect(await admin.generationJob.count({ where: { courseId: A.job.courseId } })).toBe(1);
    expect(await ledgerRows(A.job.id)).toEqual([["RESERVE", reservedOf(A.job)], ["RELEASE", reservedOf(A.job)]]);
    expect(await balanceOf(A.workspaceId)).toEqual(balanceBeforeReplay);
    // regression: an EXPIRED quote is refused (400) BEFORE the replay lookup, and creates nothing
    await admin.$executeRawUnsafe(`UPDATE "GenerationQuote" SET "expiresAt" = now() - interval '1 hour' WHERE "id" = '${row.quoteId}'`);
    await expect(gensvc.createGenerationJob(A.workspaceId, owner, A.job.courseId, { quoteId: row.quoteId, idempotencyKey: A.clientKey })).rejects.toMatchObject({ status: 400, message: "Quote has expired; request a new quote" });
    expect(await admin.generationJob.count({ where: { courseId: A.job.courseId } })).toBe(1);

    // job B: a NEW quote, a NEW job, a NEW reservation (same course and lesson)
    const qB = await gensvc.createGenerationQuote(A.workspaceId, A.job.courseId, "slide_plan", { lessonId: A.lessonId });
    expect(qB.id).not.toBe(row.quoteId);
    const createdB = await gensvc.createGenerationJob(A.workspaceId, owner, A.job.courseId, { quoteId: qB.id, idempotencyKey: `regen-${run}-${++seq}` });
    expect(createdB.id).not.toBe(A.job.id);
    const atB = new Date();
    expect((await admin.generationJob.updateMany({ where: { id: createdB.id, status: "QUEUED" }, data: { status: "RUNNING", claimedAt: atB, lockedBy: `pg-${run}-regen`, startedAt: atB } })).count).toBe(1);
    const jobB = await jobRow(createdB.id);
    expect(await ledgerRows(jobB.id)).toEqual([["RESERVE", reservedOf(jobB)]]);
    expect((await balanceOf(A.workspaceId)).reservedCredits).toBe(reservedOf(jobB)); // only B holds a reservation now
    const runB = worker.runClaimedJob(jobB).catch(() => undefined);
    await waitFor(() => sdkCalls.length === 2, "B invoked (capacity existed: A counts 1 of 2)");
    expect(await attemptCount(jobB.id)).toBe(1);
    expect(await attemptCount(A.job.id)).toBe(1); // no reuse of A's authorization
    expect(await leaseValid(A.job.id)).toBe(true); // A's cancelled-but-in-flight authorization is still unexpired and still counted
    expect(await leaseValid(jobB.id)).toBe(true);

    // job C (another lesson, same workspace): the cap is FULL (A cancelled-but-in-flight + B): denied although A is cancelled
    const C = await newJob({ user: { id: owner }, ws: { id: A.workspaceId } });
    await worker.runClaimedJob(C.job).catch(() => undefined);
    expect(acquisitionLog).toContain("DENIED:IN_FLIGHT_CAP");
    expect(sdkCalls.length).toBe(2);
    expect(await attemptCount(C.job.id)).toBe(0);
    expect(["FAILED", "FAILED_VALIDATION"]).toContain((await jobRow(C.job.id)).status);
    expect(await ledgerRows(C.job.id)).toEqual([["RESERVE", reservedOf(C.job)], ["RELEASE", reservedOf(C.job)]]);

    // resolve A and B with their genuine responses
    const body = await draftBody(A.scriptId);
    respA.resolve(ok(body)); respB.resolve(ok(body));
    await Promise.all([runA, runB]);
    expect(await stateOf(A.job.id)).toBe("FAILED_KNOWN_COST"); // A: cancelled, known cost retained
    expect(await jobRow(A.job.id)).toMatchObject({ status: "CANCELLED", errorCode: null });
    expect(await ledgerRows(A.job.id)).toEqual([["RESERVE", reservedOf(A.job)], ["RELEASE", reservedOf(A.job)]]);
    expect((await jobRow(jobB.id)).status).toBe("SUCCEEDED"); // B: a genuine, separately reserved and separately authorized success
    expect((await ledgerRows(jobB.id)).some(([t]) => t === "CHARGE")).toBe(true);
    expect(await planCount(jobB.id)).toBe(1);
    expect(await planCount(A.job.id)).toBe(0);
    await parity(svc, jobB.id);
  }, 60_000);

  // ---- R2. Q10 null fence, regeneration under retained provider exposure, cancellation-first publication ------------------------------------
  it("PG-RC21. [Q10, AC3] a RUNNING slide-plan job whose lockedBy/claimedAt are NULL (inconsistent with the normal claim lifecycle) is cancelled on REAL Postgres through the exact nullable fence (IS NULL semantics): CANCELLED, ownership columns retained as NULL, one RELEASE, no CHARGE, provider tables untouched", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    await wireX(svc, () => { throw new Error("no SDK call may happen"); });
    await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "lockedBy" = NULL, "claimedAt" = NULL WHERE "id" = '${job.id}'`);
    const ownerless = await jobRow(job.id);
    expect(ownerless).toMatchObject({ status: "RUNNING", lockedBy: null, claimedAt: null });
    const providerBefore = await providerTablesSnapshot();
    await expect(cancelBody(ownerless, workspaceId)).resolves.toMatchObject({ id: job.id, status: "cancelled" });
    expect(await jobRow(job.id)).toMatchObject({ status: "CANCELLED", lockedBy: null, claimedAt: null });
    await expectCancelledReleased(ownerless, workspaceId);
    expect(await charges(job.id)).toBe(0);
    expect(await releases(job.id)).toBe(1);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    await expect(cancelBody(ownerless, workspaceId)).rejects.toMatchObject({ status: 409 }); // repeat: terminal, no second RELEASE
    expect(await releases(job.id)).toBe(1);
  }, 40_000);

  /**
   * R3-4D.5.D.3.3B.3: the replacement's GENUINE frozen per-job cost ceiling, read from its own frozen snapshot (the exact figure the production admission
   * rule compares: slidePlanSpendBindings `estimatedCeilingMicroUsd = BigInt(snapshot.ceiling.maxProviderCostMicroUsd)`).
   */
  const frozenCeilingMicroUsd = (j: GenerationJob): bigint => BigInt((j.inputSnapshot as unknown as { ceiling: { maxProviderCostMicroUsd: number } }).ceiling.maxProviderCostMicroUsd);
  /** A genuinely new quote, job and reservation for the same lesson as `A`, claimed RUNNING like a worker claim. */
  async function createReplacement(A: { job: GenerationJob; lessonId: string; workspaceId: string }, tag: string) {
    const row = await jobRow(A.job.id);
    const qB = await gensvc.createGenerationQuote(A.workspaceId, A.job.courseId, "slide_plan", { lessonId: A.lessonId });
    expect(qB.id).not.toBe(row.quoteId);
    const created = await gensvc.createGenerationJob(A.workspaceId, row.userId, A.job.courseId, { quoteId: qB.id, idempotencyKey: `${tag}-${run}-${++seq}` });
    expect(created.id).not.toBe(A.job.id);
    const at = new Date();
    expect((await admin.generationJob.updateMany({ where: { id: created.id, status: "QUEUED" }, data: { status: "RUNNING", claimedAt: at, lockedBy: `pg-${run}-${tag}`, startedAt: at } })).count).toBe(1);
    return { jobB: await jobRow(created.id), userId: row.userId };
  }

  it("PG-RC22. [AC23, Q7] RETAINED UNKNOWN_COST EXPOSURE blocks regeneration by the SPEND limit (not by concurrency): A authorized, cancelled, released, expired to UNKNOWN_COST; a replacement that would fit ALONE is DENIED USER_DAILY_LIMIT because A's exposure still counts: no SDK call, no attempt for B, B fails with a full RELEASE, A untouched", async () => {
    const svcA = makeService();
    const A = await newJob();
    const resp = deferred<unknown>();
    const { sdkCalls } = await wireX(svcA, () => resp.promise);
    const runA = worker.runClaimedJob(A.job).catch(() => undefined);
    await waitFor(() => sdkCalls.length === 1, "A invoked");
    const userId = (await jobRow(A.job.id)).userId;
    const E = (await userSpend(userId)).reserved; // A's retained exposure ceiling, read from the real counter
    expect(E > 0n).toBe(true);
    await cancelBody(A.job, A.workspaceId);
    await (await expirySweeper(lateClock())).expireInFlightAuthorizations({ limit: 1000 });
    expect(await stateOf(A.job.id)).toBe("UNKNOWN_COST");
    resp.resolve(await sdkOk(A.scriptId));
    await runA;
    expect(await stateOf(A.job.id)).toBe("UNKNOWN_COST"); // not overwritten by the late response
    const attemptABefore = await attemptRow(A.job.id);
    const spendBefore = await userSpend(userId);
    expect(spendBefore.reserved).toBe(E); // exposure retained (never zero-cost reconciled)

    const limit = E + E / 2n; // fits ONE exposure (E <= limit) but not TWO (2E > limit)
    expect(E <= limit && 2n * E > limit).toBe(true);
    const { jobB } = await createReplacement(A, "regen-unknown");
    // The replacement's own genuine frozen ceiling decides every figure below. It fits the daily limit ALONE, but not together with A's retained exposure.
    const cB = frozenCeilingMicroUsd(jobB);
    expect(cB > 0n && cB <= limit).toBe(true);
    expect(E + cB > limit).toBe(true); // => the production USER_DAILY_LIMIT rule (reserved + settled + ceiling > limit) must deny it
    // A valid configuration (validateProviderSpendConfig: perJobCeiling <= userDaily) whose per-job ceiling is exactly the replacement's own ceiling: PER_JOB_CEILING_EXCEEDED
    // (ceiling > perJob) can therefore never be the denial. Every other limit stays the unchanged LIMITS value.
    const limited = makeLimitedService({ ...LIMITS, perJobCeilingMicroUsd: cB, userDailyMicroUsd: limit });
    acquisitionLog.length = 0;
    const sdkB = await wireX(limited, () => { throw new Error("no SDK call may happen for the denied replacement"); });
    await worker.runClaimedJob(jobB).catch(() => undefined);
    expect(acquisitionLog).toContain("DENIED:USER_DAILY_LIMIT");
    expect(acquisitionLog).not.toContain("result:ACQUIRED");
    expect(sdkB.sdkCalls.length).toBe(0);
    expect(await attemptCount(jobB.id)).toBe(0);
    expect(["FAILED", "FAILED_VALIDATION"]).toContain((await jobRow(jobB.id)).status);
    expect(await ledgerRows(jobB.id)).toEqual([["RESERVE", reservedOf(jobB)], ["RELEASE", reservedOf(jobB)]]);
    expect(await planCount(jobB.id)).toBe(0);
    expect(await jobRow(A.job.id)).toMatchObject({ status: "CANCELLED" });
    expect(await attemptRow(A.job.id)).toBe(attemptABefore);
    expect(await stateOf(A.job.id)).toBe("UNKNOWN_COST");
    expect(await userSpend(userId)).toEqual(spendBefore);
    expect(await attemptCostOf(A.job.id)).toBeNull(); // no zero-cost reconciliation
    expect(await balanceOf(A.workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  }, 60_000);

  it("PG-RC23. [AC23, Q7] RETAINED FAILED_KNOWN_COST blocks regeneration by the SPEND limit: A cancelled, then its genuine response is a discarded known-cost result (FAILED_KNOWN_COST, exact cost retained, counters reconstructed); a replacement that fits alone is DENIED USER_DAILY_LIMIT; no SDK call, no attempt for B, A unchanged", async () => {
    const svcA = makeService();
    const A = await newJob();
    const resp = deferred<unknown>();
    const { sdkCalls } = await wireX(svcA, () => resp.promise);
    const runA = worker.runClaimedJob(A.job).catch(() => undefined);
    await waitFor(() => sdkCalls.length === 1, "A invoked");
    const userId = (await jobRow(A.job.id)).userId;
    const E = (await userSpend(userId)).reserved;
    await cancelBody(A.job, A.workspaceId);
    resp.resolve(await sdkOk(A.scriptId));
    await runA;
    expect(await stateOf(A.job.id)).toBe("FAILED_KNOWN_COST");
    const cA = await attemptCostOf(A.job.id);
    expect(cA).not.toBeNull();
    expect(cA! > 0n).toBe(true);
    const spendBefore = await userSpend(userId);
    expect(spendBefore).toEqual({ reserved: 0n, settled: cA! }); // exact reconstruction: exposure reservation released, known cost settled
    const attemptABefore = await attemptRow(A.job.id);

    const limit = E + cA! - 1n; // E alone fits; E + retained known cost does not
    expect(E <= limit && cA! + E > limit).toBe(true);
    const { jobB } = await createReplacement(A, "regen-known");
    // The replacement's own genuine frozen ceiling decides every figure below. It fits the daily limit ALONE, but not together with A's retained known cost.
    const cB = frozenCeilingMicroUsd(jobB);
    expect(cB > 0n && cB <= limit).toBe(true);
    expect(cA! + cB > limit).toBe(true); // => the production USER_DAILY_LIMIT rule (reserved + settled + ceiling > limit) must deny it (counter: reserved 0, settled cA)
    // A valid configuration (perJobCeiling <= userDaily) whose per-job ceiling is exactly the replacement's own ceiling: PER_JOB_CEILING_EXCEEDED can never be the denial.
    const limited = makeLimitedService({ ...LIMITS, perJobCeilingMicroUsd: cB, userDailyMicroUsd: limit });
    acquisitionLog.length = 0;
    const sdkB = await wireX(limited, () => { throw new Error("no SDK call may happen for the denied replacement"); });
    await worker.runClaimedJob(jobB).catch(() => undefined);
    expect(acquisitionLog).toContain("DENIED:USER_DAILY_LIMIT");
    expect(acquisitionLog).not.toContain("result:ACQUIRED");
    expect(sdkB.sdkCalls.length).toBe(0);
    expect(await attemptCount(jobB.id)).toBe(0);
    expect(["FAILED", "FAILED_VALIDATION"]).toContain((await jobRow(jobB.id)).status);
    expect(await ledgerRows(jobB.id)).toEqual([["RESERVE", reservedOf(jobB)], ["RELEASE", reservedOf(jobB)]]);
    expect(await jobRow(A.job.id)).toMatchObject({ status: "CANCELLED" });
    expect(await attemptRow(A.job.id)).toBe(attemptABefore);
    expect(await userSpend(userId)).toEqual(spendBefore);
    expect(await ledgerRows(A.job.id)).toEqual([["RESERVE", reservedOf(A.job)], ["RELEASE", reservedOf(A.job)]]);
    expect(await balanceOf(A.workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  }, 60_000);

  it("PG-RC24. [AC19] CANCELLATION FIRST at the publication fence: the SDK has returned a genuine admissible response and the worker is held immediately BEFORE its publication transaction; the cancellation commits and releases; the worker then runs its REAL fenced publication UPDATE, which matches zero rows (the worker logs the genuine lost-ownership discard, distinguishing it from an early abort exit): job CANCELLED, one RELEASE, no CHARGE, no publication, FAILED_KNOWN_COST settled once, one authorization/invocation, no retry/requeue", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const { sdkCalls } = await wireX(svc, async () => sdkOk(scriptId)); // 60 s cancellation poll: the ownership watch cannot abort this run
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const realTx = c.$transaction.bind(admin);
    let arrive!: () => void; const arrived = new Promise<void>((r) => (arrive = r));
    let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    let held = 0;
    c.$transaction = (...a: unknown[]) => {
      if (held++ === 0) { arrive(); return gate.then(() => realTx(...a)); }
      return realTx(...a);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const running = worker.runClaimedJob(job).catch(() => undefined);
      await Promise.race([arrived, sleep(10_000).then(() => { throw new Error("barrier timeout: the worker never reached its publication transaction"); })]);
      expect(sdkCalls.length).toBe(1); // the genuine response was obtained BEFORE the hold
      expect(await jobRow(job.id)).toMatchObject({ status: "RUNNING" });
      await expect(cancelBody(job, workspaceId)).resolves.toMatchObject({ status: "cancelled" }); // commits while the worker is held
      release();
      await running;
      expect(warn.mock.calls.some((x) => String(x[0]).includes("no longer owns the job"))).toBe(true); // the genuine publication-fence rejection, not an early exit
    } finally { release(); c.$transaction = realTx; warn.mockRestore(); }
    expect(sdkCalls.length).toBe(1);
    expect(acquisitionLog.filter((x) => x === "result:ACQUIRED")).toHaveLength(1);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    expect(await attemptCostOf(job.id)).not.toBeNull();
    expect(await charges(job.id)).toBe(0);
    expect(await releases(job.id)).toBe(1);
    await expectCancelledReleased(job, workspaceId);
    expect(await admin.generationJob.count({ where: { id: job.id, status: { in: ["QUEUED", "RUNNING", "SUCCEEDED"] } } })).toBe(0);
    await parity(svc, job.id);
  }, 60_000);
});
