import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationJob, PrismaClient } from "@prisma/client";
import type { ProviderSendBindings, ProviderSpendService } from "../src/modules/providerSpend/providerSpend.service";
import { createAuthorizedClaudeTransportForTesting } from "../src/modules/claudeTransport/authorizedClaudeTransport";
import { FIX } from "./slideRealPlannerHelpers";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { validExactQuoteDraft } from "../src/lib/slides/experiments/mockClaudeResponses";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { MODEL, USAGE } from "./helpers/claudeTransportFixtures";
import { RequestRouter, identityOf } from "./helpers/slidePlanRequestRouting";

/**
 * A4-R3-4C.5B. PREPARED REAL-POSTGRES integration tests of the wired production worker path (for R3-4C.5C). NOT RUN in the session that wrote them:
 * no database was created, migrated or modified. They are OPT-IN and DEDICATED exactly like providerSpend.service.postgres.integration.test.ts: they COMMIT
 * fixtures, so they run only against a FRESH, dedicated database named provider_spend_r<N>_test[_suffix] with the full migration history applied.
 * The proposed database for R3-4C.5C is `provider_spend_r3_test_c5` (it matches the dedicated-name guard /^provider_spend_r\\d+_test(_[a-z0-9]+)*$/; never a previously validated database). Opt-in variable: SLIDE_PLAN_DB_TEST_URL.
 *
 * What is REAL here: the Prisma schema and every constraint, the REAL provider spend service (production composition: database clock, real slide-plan binding, fixed
 * gate), the REAL worker (`runClaimedJob`), the REAL dispatcher/coordinator/authorized transport/tickets/sealed evidence and REAL R3-3 persistence. FAKE: only the
 * SDK (no network, no credential). The scenarios are the ones an in-memory model cannot prove (durable ownership, unique indexes, replay, counters).
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("A4-R3-4C.5", setup);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TIMINGS = { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000, preflightBudgetMs: 30_000, staleJobTimeoutMs: 600_000, lockTimeoutMs: 1_000 };
// Synthetic limits, deliberately roomy: spend accumulates over the whole suite in one database, and only the tests that set their own limit may reach one.
const LIMITS = { perJobCeilingMicroUsd: 500_000n, globalDailyMicroUsd: 50_000_000n, userDailyMicroUsd: 8_000_000n, userMonthlyMicroUsd: 80_000_000n, globalDailyFailedCostMicroUsd: 12_000_000n, maxConcurrentSends: 2 };

describe.skipIf(!setup.enabled)("A4-R3-4C.5B wired production slide-plan path (real Postgres, prepared for R3-4C.5C)", () => {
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
  const acquireDiag = async (): Promise<string> => {
    let conns = "n/a";
    try { conns = String((await qp<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()`))[0]?.n); } catch { /* diagnostics only */ }
    return `[acquireSend: ${acquisitionLog.length === 0 ? "NOT REACHED" : acquisitionLog.join(" > ")}; db connections=${conns}; test-owned clients=${clients.length - persistentCount}]`;
  };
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
  let initialized = false;
  const run = randomUUID().slice(0, 8);
  let seq = 0;

  const q1 = async <T>(sql: string): Promise<T[]> => admin.$queryRawUnsafe<T[]>(sql);
  const stateOf = async (jobId: string) => (await q1<{ s: string }>(`SELECT "state"::text AS s FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]?.s ?? null;
  const attemptCount = async (jobId: string) => (await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!.n;
  const planCount = async (jobId: string) => admin.slidePlanVersion.count({ where: { generationJobId: jobId } });

  /** Read through the PROBE session: safe to call from inside a hook that runs within the production transaction. */
  const qp = async <T>(sql: string): Promise<T[]> => probe.$queryRawUnsafe<T[]>(sql);
  /**
   * Barrier: resolves when a backend whose query text contains `queryLike` is waiting for a lock. BOUNDED well below the 4,000 ms publication transaction
   * timeout, so an unreachable barrier fails visibly and quickly instead of letting the transaction time out underneath the test.
   */
  async function waitUntilSomeoneWaitsForALock(queryLike: string, maxMs = 2_500) {
    const t0 = Date.now();
    for (;;) {
      const r = await qp<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%${queryLike}%' AND pid <> pg_backend_pid()`);
      if (r[0]!.n > 0) return;
      if (Date.now() - t0 > maxMs) throw new Error(`barrier timeout: no backend running "${queryLike}" is waiting for a lock`);
      await sleep(25);
    }
  }
  /** Holds `SELECT ... FOR UPDATE` in ANOTHER session until released. Resolves once the lock is actually held. */
  async function holdLock(selectForUpdate: string) {
    const holder = newSessionClient(setup.url);
    clients.push(holder);
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let held!: () => void;
    const acquiredLock = new Promise<void>((res) => (held = res));
    const done = holder.$transaction(async (tx) => { await tx.$queryRawUnsafe(selectForUpdate); held(); await gate; }, { timeout: 30_000 });
    await acquiredLock;
    return { release: async () => { release(); await done; } };
  }
  /** A service whose DATABASE-INDEPENDENT test clock is past every in-flight deadline (NODE_ENV=test only): the sweeper side of the races. */
  async function lateSweeper(): Promise<ProviderSpendService> {
    const bindings = await import("../src/modules/providerSpend/slidePlanSpendBindings");
    const { createProviderSpendService } = await import("../src/modules/providerSpend/providerSpend.service");
    const client = newSessionClient(setup.url);
    clients.push(client);
    const late = new Date(Date.now() + 10 * 60_000).toISOString().replace("Z", "");
    return createProviderSpendService({ db: client, config: { limits: LIMITS, timings: TIMINGS }, bindings: bindings.SLIDE_PLAN_SPEND_BINDINGS, clock: { kind: "fixed_for_tests", utcIso: () => late } });
  }

  async function newJob(shared?: { user: { id: string }; ws: { id: string } }, opts: { queued?: boolean } = {}): Promise<{ job: GenerationJob; lessonId: string; scriptId: string; workspaceId: string }> {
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
    const created = await gensvc.createGenerationJob(ws.id, user.id, course.id, { quoteId: q.id, idempotencyKey: `k-${run}-${++seq}` });
    if (!opts.queued) { // R3-4D.2: `queued: true` leaves the job exactly as createGenerationJob made it (QUEUED, reservation held) for the cancellation tests
      const at = new Date();
      const cl = await admin.generationJob.updateMany({ where: { id: created.id, status: "QUEUED" }, data: { status: "RUNNING", claimedAt: at, lockedBy: `pg-${run}-${seq}`, startedAt: at } });
      expect(cl.count).toBe(1);
    }
    return { job: await admin.generationJob.findUniqueOrThrow({ where: { id: created.id } }), lessonId: l.id, scriptId: s.id, workspaceId: ws.id };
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

  it("G1. success: ONE shared transaction publishes the plan, settles COMPLETED_KNOWN_COST and finishes the job; exact counter reconstruction", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body));
    await worker.runClaimedJob(job);
    expect(sdkCalls.length).toBe(1);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.status).toBe("SUCCEEDED");
    expect(await stateOf(job.id)).toBe("COMPLETED_KNOWN_COST");
    expect(await planCount(job.id)).toBe(1);
    await parity(svc, job.id);
  });

  it("G2. duplicate execution of the same claimed job sends nothing more and creates no second attempt or plan", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body));
    await worker.runClaimedJob(job);
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await planCount(job.id)).toBe(1);
    await parity(svc, job.id);
  });

  it("G3. concurrent workers on one job: exactly one SDK call, one attempt, one plan (the durable gate and unique indexes decide)", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, async () => { await sleep(50); return ok(body); });
    await Promise.allSettled([worker.runClaimedJob(job), worker.runClaimedJob(job), worker.runClaimedJob(job)]);
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await planCount(job.id)).toBeLessThanOrEqual(1);
    await parity(svc, job.id);
  });

  it("G4. commit followed by an exception (ambiguous commit): the durable witnesses prove COMMITTED, nothing is settled twice, no second send, one plan", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body));
    const restore = commitThenThrowOnce();
    try { await worker.runClaimedJob(job); } finally { restore(); }
    expect(sdkCalls.length).toBe(1);
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("SUCCEEDED");
    expect(await stateOf(job.id)).toBe("COMPLETED_KNOWN_COST");
    expect(await planCount(job.id)).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    await parity(svc, job.id);
  });

  it("G5. persistence failure after a known-cost response: the shared transaction rolls back completely, then the CONFIRMED rollback settles FAILED_KNOWN_COST exactly once; no plan; a repeat cannot send", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, async () => {
      await admin.$executeRawUnsafe(`UPDATE "ScriptVersion" SET "contentJson" = jsonb_set("contentJson"::jsonb, '{sections,1,content}', to_jsonb(("contentJson"->'sections'->1->>'content') || ' changed')) WHERE "id" = '${scriptId}'`);
      return ok(body);
    });
    await worker.runClaimedJob(job);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SCRIPT_CHANGED" });
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    expect(await planCount(job.id)).toBe(0);
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    await parity(svc, job.id); // the failed-cost counter equals the sum of FAILED_KNOWN_COST attempts (exact reconstruction)
  });

  it("G6a. ownership lost before authorization (durable fence): nothing is authorized or sent and the newer owner's row is untouched", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body));
    await admin.generationJob.update({ where: { id: job.id }, data: { lockedBy: "newer-owner", claimedAt: new Date(Date.now() + 1000) } });
    await worker.runClaimedJob(job);
    expect(sdkCalls.length).toBe(0);
    expect(await attemptCount(job.id)).toBe(0);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row).toMatchObject({ status: "RUNNING", lockedBy: "newer-owner" });
    expect(await planCount(job.id)).toBe(0);
  });

  it("G6b. ownership lost AFTER invocation (the SDK call observes the new owner): the stale worker publishes nothing and the attempt settles FAILED_KNOWN_COST, the newer owner's row is untouched", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, async () => {
      await admin.generationJob.update({ where: { id: job.id }, data: { lockedBy: "newer-owner", claimedAt: new Date(Date.now() + 1000) } });
      return ok(body);
    });
    await worker.runClaimedJob(job);
    expect(sdkCalls.length).toBe(1);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST"); // the response was never published: confirmed non-publication settles as failed known cost
    expect(await planCount(job.id)).toBe(0);
    expect(await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "RUNNING", lockedBy: "newer-owner" });
    await parity(svc, job.id);
  });

  it("G5-policy-target. (APPROVED policy, implemented for confirmed rollbacks: cases A, C, D, ownership loss) a confirmed persistence rollback after a known-cost response settles FAILED_KNOWN_COST and counts toward the failed-cost counter exactly once", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    await wire(svc, async () => {
      await admin.$executeRawUnsafe(`UPDATE "ScriptVersion" SET "contentJson" = jsonb_set("contentJson"::jsonb, '{sections,1,content}', to_jsonb(("contentJson"->'sections'->1->>'content') || ' changed')) WHERE "id" = '${scriptId}'`);
      return ok(body);
    });
    await worker.runClaimedJob(job);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    expect(await planCount(job.id)).toBe(0);
    await parity(svc, job.id);
  });

  it("G8. sweeper versus settlement (deterministic): while the attempt row is locked the sweeper SKIPS it, so the settlement wins exactly once and the job is published", async () => {
    const svc = makeService();
    const sweeper = await lateSweeper();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    let swept = -1;
    const sdkCalls = await wire(svc, () => ok(body), {
      settleTx: (real) => async (tx, i) => {
        // Everything inside this hook runs WHILE the worker's publication transaction holds `admin`'s only connection: use the PROBE session and separate sessions only.
        const att = (await qp<{ id: string }>(`SELECT "id" FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`))[0]!.id;
        const held = await holdLock(`SELECT "id" FROM "ProviderExecutionAttempt" WHERE "id" = '${att}' FOR UPDATE`);
        let racing: ReturnType<typeof real> | undefined;
        try {
          racing = real(tx, i); // the settlement UPDATE blocks on the attempt-row lock held by the other session, INSIDE the real publication transaction
          racing.catch(() => undefined); // the rejection handler exists before the promise can reject; the caller still receives the same promise below
          await waitUntilSomeoneWaitsForALock('UPDATE "ProviderExecutionAttempt"');
          swept = (await sweeper.expireInFlightAuthorizations({ limit: 100 })).expiredAttemptIds.length; // SKIP LOCKED: the locked attempt is not touched
        } finally {
          await held.release(); // always released, even when a barrier fails
        }
        return racing;
      },
    });
    await worker.runClaimedJob(job);
    expect(swept).toBe(0);
    expect(sdkCalls.length).toBe(1);
    expect(await stateOf(job.id)).toBe("COMPLETED_KNOWN_COST");
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("SUCCEEDED");
    expect(await planCount(job.id)).toBe(1);
    await parity(svc, job.id);
  }, 30_000);

  it("G9. sweeper versus settlement (deterministic): the sweeper commits UNKNOWN_COST first, the in-transaction settlement is NOT_APPLIED, the WHOLE transaction rolls back (no plan), the outcome is unresolved so no failure is settled and the exposure stays reserved", async () => {
    const svc = makeService();
    const sweeper = await lateSweeper();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body), {
      settleTx: (real) => async (tx, i) => { await sweeper.expireInFlightAuthorizations({ limit: 100 }); return real(tx, i); },
    });
    await worker.runClaimedJob(job);
    expect(sdkCalls.length).toBe(1);
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    expect(await planCount(job.id)).toBe(0);
    expect(await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(await attemptCount(job.id)).toBe(1);
    await parity(svc, job.id);
  });

  it("G10. unresolved outcomes preserve exposure: an SDK failure leaves UNKNOWN_COST with its ceiling reserved (never zero, never released) and no second send is possible", async () => {
    const svc = makeService();
    const { job } = await newJob();
    const sdkCalls = await wire(svc, () => { throw new Error("socket hang up"); });
    await worker.runClaimedJob(job);
    expect(sdkCalls.length).toBe(1);
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    const r = await q1<{ cost: string | null; ceiling: string }>(`SELECT "actualProviderCostMicroUsd"::text AS cost, "estimatedCeilingMicroUsd"::text AS ceiling FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`);
    expect(r[0]!.cost).toBeNull();
    expect(BigInt(r[0]!.ceiling) > 0n).toBe(true);
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    await parity(svc, job.id);
  });

  it("G11. evidence case B (R3-4C.5B.4): a failure AFTER the tentative ACCEPTED settlement inside the shared transaction rolls EVERYTHING back (result, credit and the spend write); the VERIFIED rollback then supersedes the evidence ONCE and settles FAILED_KNOWN_COST with the exact cost; all four financial scopes reconstruct exactly", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const credit = async () => { const ws = (await admin.course.findUniqueOrThrow({ where: { id: job.courseId } })).workspaceId; const b = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: ws } }); return b.availableCredits + b.reservedCredits; }; // a charge would reduce the sum; a release only moves reserved to available
    const before = await credit();
    const sdkCalls = await wire(svc, () => ok(body), { settleTx: (real) => async (tx, i) => { const r = await real(tx, i); if ((r as { state?: string }).state === "COMPLETED_KNOWN_COST") throw new Error("failure after the tentative ACCEPTED settlement"); return r; } });
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(sdkCalls.length).toBe(1);
    expect(await planCount(job.id)).toBe(0); // no partial publication
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    const r = await q1<{ cost: string | null; cat: string | null; i: number | null; o: number | null; res: string }>(`SELECT "actualProviderCostMicroUsd"::text AS cost, "errorCategory" AS cat, "inputTokens" AS i, "outputTokens" AS o, "estimatedCeilingMicroUsd"::text AS res FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`);
    expect(r[0]!.cat).toBe("response-rejected");
    expect(r[0]!.cost).not.toBeNull();
    expect(r[0]!.i).toBe(USAGE.input_tokens); // the ORIGINAL sealed usage
    expect(r[0]!.o).toBe(USAGE.output_tokens);
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).not.toBe("SUCCEEDED");
    const after = await credit();
    expect(after).toBe(before); // the customer-credit writes of the failed publication did not persist (no charge)
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(sdkCalls.length).toBe(1); // no duplicate provider invocation
    expect(await attemptCount(job.id)).toBe(1);
    await parity(svc, job.id); // global daily, user daily, user monthly and failed-cost counters equal the sum of the settled attempts, exactly
  });

  it("G12. unresolved outcome: a rollback whose durable witness cannot be read settles NOTHING (no failure, no release): the exposure stays reserved", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body), {
      settleTx: (real) => async (tx, i) => { await real(tx, i); throw new Error("terminal write failed after settlement"); },
      readWitness: async () => { throw new Error("witness unreadable"); },
    });
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(sdkCalls.length).toBe(1);
    expect(await planCount(job.id)).toBe(0);
    expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
    expectedUnresolved.add(job.id);
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    await parity(svc, job.id);
  });

  it("G13. unresolved outcome after an ambiguous COMMIT whose witness cannot be read: the committed result is not contradicted (no failure settlement is attempted)", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body), { readWitness: async () => { throw new Error("witness unreadable"); } });
    const restore = commitThenThrowOnce();
    try { await worker.runClaimedJob(job).catch(() => undefined); } finally { restore(); }
    expect(sdkCalls.length).toBe(1);
    expect(await stateOf(job.id)).toBe("COMPLETED_KNOWN_COST"); // a conditional failure settlement could never overwrite it, and none was attempted
    expect(await planCount(job.id)).toBe(1);
    await parity(svc, job.id);
  });

  it("G14. lock ordering under real concurrency WITHIN the approved send cap (2): two jobs are demonstrably in flight at the same time (barrier) while the expiry sweeper runs continuously; no deadlock, one attempt and one plan per job, then a third job runs after the cap frees", async () => {
    const svc = makeService();
    const sweeper = await expirySweeper();
    const jobs = await Promise.all([newJob(), newJob(), newJob()]);
    // Each job has its own script version, hence its own sentence-id prefix and its own valid draft: route by that request identity, never by order.
    const drafts = await Promise.all(jobs.map((j) => draftFor(j.scriptId)));
    expect(new Set(drafts.map((d) => d.identity)).size, "each job must carry a distinct request identity").toBe(3);
    expect(new Set(drafts.map((d) => d.body)).size, "each job must have its own draft body").toBe(3);
    const router = new RequestRouter();
    for (const d of drafts) router.register(d.identity, d.body);
    const entered: number[] = [];
    let latch!: () => void;
    const bothInFlight = new Promise<void>((res) => (latch = res));
    const sdkCalls = await wire(svc, async (request) => {
      const mine = router.route(request); // synchronous and before the barrier: unknown/ambiguous identity throws; never serializes the invocations
      entered.push(1);
      if (entered.length === 2) latch();
      // the FIRST two sends must overlap: each waits (bounded) until the other is also in flight, so the approved cap of 2 is reached for real
      await Promise.race([bothInFlight, sleep(3_000).then(() => { throw new Error("barrier timeout: the two jobs were never in flight at the same time"); })]);
      return ok(mine);
    });
    const deadlocksBefore = (await qp<{ n: number }>(`SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`))[0]!.n;
    let stop = false;
    const sweeps = (async () => { while (!stop) { await sweeper.expireInFlightAuthorizations({ limit: 100 }).catch(() => undefined); await sleep(10); } })();
    let first: PromiseSettledResult<void>[];
    try { first = await Promise.allSettled([worker.runClaimedJob(jobs[0]!.job), worker.runClaimedJob(jobs[1]!.job)]); } finally { stop = true; await sweeps; }
    expect(first.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(sdkCalls.length).toBe(2);
    for (const j of jobs.slice(0, 2)) {
      expect((await admin.generationJob.findUniqueOrThrow({ where: { id: j.job.id } })).status).toBe("SUCCEEDED");
      expect(await stateOf(j.job.id)).toBe("COMPLETED_KNOWN_COST");
      expect(await attemptCount(j.job.id)).toBe(1);
      expect(await planCount(j.job.id)).toBe(1);
    }
    await worker.runClaimedJob(jobs[2]!.job); // the cap is free again (both attempts are settled)
    expect(sdkCalls.length).toBe(3);
    // exactly one SDK request per job identity (each request carried exactly one of the three identities)
    expect(sdkCalls.map((c) => drafts.filter((d) => JSON.stringify(c).includes(`"${d.identity}-S`)).map((d) => d.identity)).map((m) => m.join(",")).sort()).toEqual(drafts.map((d) => d.identity).sort());
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: jobs[2]!.job.id } })).status).toBe("SUCCEEDED");
    expect(await attemptCount(jobs[2]!.job.id)).toBe(1);
    expect(await planCount(jobs[2]!.job.id)).toBe(1);
    const deadlocksAfter = (await qp<{ n: number }>(`SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`))[0]!.n;
    expect(deadlocksAfter).toBe(deadlocksBefore);
    for (const j of jobs) await parity(svc, j.job.id);
  }, 60_000);

  it("G15. rollback verification WAITS for the original transaction's job lock: while another session holds the job row, the verification blocks, then proceeds and settles FAILED_KNOWN_COST (deterministic barrier)", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const fin = await import("../src/modules/generation/slidePlanPublicationFinalizer");
    let waited = false;
    const sdkCalls = await wire(svc, () => ok(body), {
      settleTx: (real) => async (tx, i) => { const r = await real(tx, i); if ((r as { state?: string }).state === "COMPLETED_KNOWN_COST") throw new Error("failure after the tentative ACCEPTED settlement"); return r; },
      readWitness: async (tx, jobId, b) => {
        const held = await holdLock(`SELECT "id" FROM "GenerationJob" WHERE "id" = '${jobId}' FOR UPDATE`);
        let reading: ReturnType<typeof fin.readCommitWitness> | undefined;
        try {
          reading = fin.readCommitWitness(tx, jobId, b); // blocks on the row lock held by the other session (the verification transaction waits)
          reading.catch(() => undefined);
          await waitUntilSomeoneWaitsForALock('FROM "GenerationJob"');
          waited = true;
        } finally {
          await held.release();
        }
        return reading!;
      },
    });
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(waited).toBe(true);
    expect(sdkCalls.length).toBe(1);
    expect(await planCount(job.id)).toBe(0);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    await parity(svc, job.id);
  });

  it("G16. concurrent sweeper and rollback-bound settlement (deterministic): the sweeper runs while the verification holds the attempt lock, SKIPS it (0 swept), and FAILED_KNOWN_COST settles exactly once", async () => {
    const svc = makeService();
    const sweeper = await expirySweeper(lateClock());
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    let swept = -1; let calls = 0;
    await wire(svc, () => ok(body), {
      settleTx: (real) => async (tx, i) => {
        if (++calls === 1) { await real(tx, i); throw new Error("failure after the tentative ACCEPTED settlement"); }
        swept = (await sweeper.expireInFlightAuthorizations({ limit: 100 })).expiredAttemptIds.length; // the attempt row is locked by this verification transaction
        return real(tx, i);
      },
    });
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(calls).toBe(2);
    expect(swept).toBe(0);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    await parity(svc, job.id);
  });

  it("G17. the sweeper WINS before the verification: the attempt is UNKNOWN_COST, nothing is superseded or settled, the exposure stays reserved and no plan exists", async () => {
    const svc = makeService();
    const sweeper = await expirySweeper(lateClock());
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const fin = await import("../src/modules/generation/slidePlanPublicationFinalizer");
    await wire(svc, () => ok(body), {
      settleTx: (real) => async (tx, i) => { await real(tx, i); throw new Error("failure after the tentative ACCEPTED settlement"); },
      readWitness: async (tx, jobId, b) => { await sweeper.expireInFlightAuthorizations({ limit: 100 }); return fin.readCommitWitness(tx, jobId, b); },
    });
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    expect(await planCount(job.id)).toBe(0);
    const r = await q1<{ cost: string | null }>(`SELECT "actualProviderCostMicroUsd"::text AS cost FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`);
    expect(r[0]!.cost).toBeNull();
    await parity(svc, job.id);
  });

  it("G18. repeated finalization after a SUCCESSFUL commit (real verification SQL, twice): both report COMMITTED; no second invocation, no second publication, no settlement of any kind, no duplicate accounting, the committed terminal state is unchanged", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body));
    await worker.runClaimedJob(job);
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("SUCCEEDED");
    const snap = async () => q1<Record<string, unknown>>(`SELECT "state"::text AS s, "actualProviderCostMicroUsd"::text AS c, "errorCategory" AS e, "updatedAt"::text AS u FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`);
    const before = await snap();
    const wsId = (await admin.course.findUniqueOrThrow({ where: { id: job.courseId } })).workspaceId;
    const customer = async () => ({ ledger: await q1<Record<string, unknown>>(`SELECT "id", "type"::text AS t, "amount" AS a FROM "CreditLedgerEntry" WHERE "jobId" = '${job.id}' ORDER BY "id"`), balance: await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: wsId } }).then((b) => ({ a: b.availableCredits, r: b.reservedCredits })) });
    const customerBefore = await customer();
    expect(customerBefore.ledger.length).toBeGreaterThanOrEqual(2); // RESERVE and CHARGE (and RELEASE below the reservation)
    const a = (await q1<{ id: string; fp: string; c: string; i: number; o: number; cw: number; cr: number }>(`SELECT "id", "authorizationFingerprint" AS fp, "actualProviderCostMicroUsd"::text AS c, "inputTokens" AS i, "outputTokens" AS o, "cacheCreationInputTokens" AS cw, "cacheReadInputTokens" AS cr FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`))[0]!;
    const fin = await import("../src/modules/generation/slidePlanPublicationFinalizer");
    const forbidden: string[] = [];
    const never = (name: string) => async () => { forbidden.push(name); };
    let finalized = 0;
    const finalizer = fin.createSlidePlanPublicationFinalizer({
      db: admin,
      job: { id: job.id, lockedBy: job.lockedBy!, claimedAt: job.claimedAt! },
      response: { verdictState: () => "ACCEPTED", settleAcceptedInTransaction: never("accepted"), settleRejectedInTransaction: never("rejected"), supersedeAndSettleRejectedInTransaction: never("supersede"), resolveAndConfirm: async () => { forbidden.push("resolve"); throw new Error("must not be called"); }, finalizeCommitted: () => { finalized++; return true; } } as never,
      expectation: { usage: { inputTokens: a.i, outputTokens: a.o, cacheCreationInputTokens: a.cw, cacheReadInputTokens: a.cr }, actualCostMicroUsd: a.c },
      identity: { attemptId: a.id, jobId: job.id, authorizationFingerprint: a.fp },
      reader: svc,
      timings: { persistenceBudgetMs: 10_000, lockTimeoutMs: 1_000 },
      monotonicNowMs: () => performance.now(),
    });
    finalizer.begin();
    expect(await finalizer.afterTransactionError()).toBe("COMMITTED");
    expect(await finalizer.afterTransactionError()).toBe("COMMITTED");
    expect(forbidden).toEqual([]); // no settlement, supersession or witness-bound action of any kind
    expect(finalized).toBe(2);
    expect(await customer()).toEqual(customerBefore); // repeated finalization adds no customer ledger entry and does not move the balance
    expect(await snap()).toEqual(before); // the committed attempt row is byte-for-byte unchanged (state, cost, error category, updatedAt)
    expect(await stateOf(job.id)).toBe("COMPLETED_KNOWN_COST");
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await planCount(job.id)).toBe(1);
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("SUCCEEDED");
    await parity(svc, job.id);
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  // R3-4C.6B: actual customer-credit billing on the real database (PG-A..PG-G). PREPARED, NOT RUN in the session that wrote them (no database access).
  // Customer CREDITS (CreditLedgerEntry / WorkspaceCreditBalance) and provider MICRO-USD (ProviderExecutionAttempt / ProviderSpendCounter) are asserted
  // separately; the expected credits come from an INDEPENDENT exact-integer reference (BigInt, floor-then-adjust) over the FROZEN values in the job snapshot
  // and the durable provider cost of the attempt, never from the production helper and never from live configuration.
  // ---------------------------------------------------------------------------------------------------------------------------------------------------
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

  it("PG-A. success BELOW the reservation: CHARGE = the exact frozen-pricing credits of the real provider cost, RELEASE = the remainder, balance exact, job.actualCreditsUsed = the charge; provider parity independent", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body));
    await worker.runClaimedJob(job);
    expect(sdkCalls.length).toBe(1);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    const fz = frozen(row);
    const cost = await providerCost(job.id);
    const want = refCredits(cost, fz.ppm, fz.per);
    expect(row.status).toBe("SUCCEEDED");
    expect(want > 0n && want < fz.reserved).toBe(true); // genuinely below the reservation and genuinely nonzero
    expect(row.actualCreditsUsed).toBe(Number(want));
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["CHARGE", Number(want)], ["RELEASE", Number(fz.reserved - want)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS - Number(want), reservedCredits: 0 });
    expect(await planCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("COMPLETED_KNOWN_COST");
    await parity(svc, job.id);
  });

  // The usage fixtures come from the job's own FROZEN quote ceiling: no synthetic token count. The ceiling's worst case (input = inputTokensWithMargin, output = maxOutputTokens,
  // i.e. exactly what the quote assumed) is contract-valid; twice the estimated input is still far below the model's 1,000,000-token context window and the request's own max_tokens.
  const ceilingOf = (job: GenerationJob) => (job.inputSnapshot as { ceiling: { inputTokensWithMargin: number; maxOutputTokens: number; maxProviderCostMicroUsd: number; exactCredits: number; reservedCredits: number } }).ceiling;

  it("PG-B0. credits EQUAL to the reservation (worst case assumed by the quote, contract-valid usage): the whole reservation is charged, there is NO RELEASE row, the balance is exact", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const c = ceilingOf(job);
    expect(c.exactCredits, "precondition: the exact integer figure is the reserved figure (the float formula did not exceed it)").toBe(c.reservedCredits);
    const body = await draftBody(scriptId);
    await wire(svc, () => okWith(body, { input_tokens: c.inputTokensWithMargin, output_tokens: c.maxOutputTokens }));
    await worker.runClaimedJob(job);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    const fz = frozen(row);
    const cost = await providerCost(job.id);
    expect(cost).toBe(BigInt(c.maxProviderCostMicroUsd)); // the ceiling is this worst case at the frozen rates
    expect(refCredits(cost, fz.ppm, fz.per)).toBe(fz.reserved); // independent reference: exactly the reservation, before any cap
    expect(row.status).toBe("SUCCEEDED");
    expect(row.actualCreditsUsed).toBe(Number(fz.reserved));
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["CHARGE", Number(fz.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS - Number(fz.reserved), reservedCredits: 0 });
    await parity(svc, job.id);
  });

  for (const spare of [true, false]) {
    it(`PG-B${spare ? "" : "2"}. provider cost converts ABOVE the reservation (${spare ? "spare credits available" : "NO spare credits"}): the customer charge is CAPPED at the reservation (no RELEASE row, no extra credits, no negative balance); the provider cost is recorded in full and is not capped`, async () => {
      const svc = makeService();
      const { job, scriptId, workspaceId } = await newJob();
      const c = ceilingOf(job);
      const usage = { input_tokens: 2 * c.inputTokensWithMargin, output_tokens: c.maxOutputTokens }; // twice the estimated input: contract-valid, above the quote (see the note above)
      expect(usage.input_tokens).toBeLessThanOrEqual(1_000_000);
      if (!spare) await admin.$executeRawUnsafe(`UPDATE "WorkspaceCreditBalance" SET "availableCredits" = 0 WHERE "workspaceId" = '${workspaceId}'`); // after the reservation was taken
      const body = await draftBody(scriptId);
      const sdkCalls = await wire(svc, () => okWith(body, usage));
      await worker.runClaimedJob(job);
      expect(sdkCalls.length).toBe(1);
      const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
      const fz = frozen(row);
      const cost = await providerCost(job.id);
      expect(refCredits(cost, fz.ppm, fz.per) > fz.reserved).toBe(true); // genuinely above (independent reference)
      expect(row.status).toBe("SUCCEEDED");
      expect(row.actualCreditsUsed).toBe(Number(fz.reserved));
      expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["CHARGE", Number(fz.reserved)]]);
      expect(await balanceOf(workspaceId)).toEqual({ availableCredits: spare ? START_CREDITS - Number(fz.reserved) : 0, reservedCredits: 0 });
      expect(await planCount(job.id)).toBe(1);
      const a = await q1<{ state: string }>(`SELECT "state"::text AS state FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`);
      expect(a[0]!.state).toBe("COMPLETED_KNOWN_COST");
      expect(cost > BigInt(c.maxProviderCostMicroUsd)).toBe(true); // the real provider cost, above the ceiling and independent of the customer cap
      await parity(svc, job.id);
    });
  }

  it("PG-C. two jobs of ONE workspace (shared balance) run concurrently within the send cap: each ledger is exact, the shared balance equals the sum of both charges, no deadlock, no lost update", async () => {
    const svc = makeService();
    const first = await newJob();
    const owner = (await admin.workspace.findUniqueOrThrow({ where: { id: first.workspaceId } })).ownerId;
    const second = await newJob({ user: { id: owner }, ws: { id: first.workspaceId } });
    const drafts = await Promise.all([draftFor(first.scriptId), draftFor(second.scriptId)]);
    expect(new Set(drafts.map((d) => d.identity)).size).toBe(2);
    const router = new RequestRouter();
    for (const d of drafts) router.register(d.identity, d.body);
    const sdkCalls = await wire(svc, (request) => ok(router.route(request)));
    await Promise.all([worker.runClaimedJob(first.job), worker.runClaimedJob(second.job)]);
    expect(sdkCalls.length).toBe(2);
    let charged = 0;
    for (const j of [first, second]) {
      const row = await admin.generationJob.findUniqueOrThrow({ where: { id: j.job.id } });
      const fz = frozen(row);
      const want = refCredits(await providerCost(j.job.id), fz.ppm, fz.per);
      expect(row.status).toBe("SUCCEEDED");
      expect(await ledgerRows(j.job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["CHARGE", Number(want)], ["RELEASE", Number(fz.reserved - want)]]);
      charged += Number(want);
    }
    expect(await balanceOf(first.workspaceId)).toEqual({ availableCredits: START_CREDITS - charged, reservedCredits: 0 });
    await parity(svc, first.job.id);
    await parity(svc, second.job.id);
  });

  it("PG-D. CONFIRMED rollback of the publication after a known-cost response (script changed during the call): no CHARGE, the whole reservation is released through the fenced failure path, balance restored; provider FAILED_KNOWN_COST exact", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const body = await draftBody(scriptId);
    await wire(svc, async () => {
      await admin.$executeRawUnsafe(`UPDATE "ScriptVersion" SET "contentJson" = jsonb_set("contentJson"::jsonb, '{sections,1,content}', to_jsonb(("contentJson"->'sections'->1->>'content') || ' changed')) WHERE "id" = '${scriptId}'`);
      return ok(body);
    });
    await worker.runClaimedJob(job);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    const fz = frozen(row);
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SCRIPT_CHANGED" });
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await planCount(job.id)).toBe(0);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    await parity(svc, job.id);
  });

  it("PG-D2. failure AFTER the nonzero CHARGE was written inside the shared transaction: the whole transaction rolls back (the CHARGE and its RELEASE do not persist); the failure path then releases the full reservation exactly once", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const body = await draftBody(scriptId);
    // The hook runs INSIDE the shared transaction, after reconcileJobSuccess wrote the CHARGE (customer settlement precedes the provider settlement). It reads the ledger through
    // the transaction's OWN connection to PROVE the nonzero charge was really attempted, then throws so the whole transaction rolls back.
    let inTx: Array<{ t: string; a: number }> | null = null;
    await wire(svc, () => ok(body), { settleTx: (real) => async (tx, i) => {
      const r = await real(tx, i);
      if ((r as { state?: string }).state === "COMPLETED_KNOWN_COST") {
        inTx = await (tx as unknown as { $queryRawUnsafe: <T>(q: string) => Promise<T> }).$queryRawUnsafe<Array<{ t: string; a: number }>>(`SELECT "type"::text AS t, "amount"::int AS a FROM "CreditLedgerEntry" WHERE "jobId" = '${job.id}'`);
        throw new Error("failure after the customer charge was written");
      }
      return r;
    } });
    await worker.runClaimedJob(job).catch(() => undefined);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    const fz = frozen(row);
    const seen = (inTx ?? []) as Array<{ t: string; a: number }>;
    const chargeInTx = seen.find((e) => e.t === "CHARGE");
    expect(chargeInTx, "the nonzero CHARGE must have been written inside the transaction before the injected failure").toBeDefined();
    expect(chargeInTx!.a).toBeGreaterThan(0);
    expect(seen.filter((e) => e.t === "CHARGE")).toHaveLength(1);
    expect(row.status).not.toBe("SUCCEEDED");
    expect(row.actualCreditsUsed ?? 0).toBe(0);
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]); // no CHARGE survives
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await planCount(job.id)).toBe(0);
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]); // a repeat adds nothing
    await parity(svc, job.id);
  });

  it("PG-E. LOST commit acknowledgement (commit succeeded, the caller saw an error): the committed ledger is exactly one RESERVE, one CHARGE and one RELEASE with the exact amounts; a repeat run changes nothing", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body));
    const restore = commitThenThrowOnce();
    try { await worker.runClaimedJob(job); } finally { restore(); }
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    const fz = frozen(row);
    const want = refCredits(await providerCost(job.id), fz.ppm, fz.per);
    expect(row.status).toBe("SUCCEEDED");
    expect(row.actualCreditsUsed).toBe(Number(want));
    const expected = [["RESERVE", Number(fz.reserved)], ["CHARGE", Number(want)], ["RELEASE", Number(fz.reserved - want)]];
    expect(await ledgerRows(job.id)).toEqual(expected);
    const counts = await q1<{ t: string; n: number; s: number }>(`SELECT "type"::text AS t, count(*)::int AS n, sum("amount")::int AS s FROM "CreditLedgerEntry" WHERE "jobId" = '${job.id}' GROUP BY 1 ORDER BY 1`);
    expect(counts).toEqual([{ t: "CHARGE", n: 1, s: Number(want) }, { t: "RELEASE", n: 1, s: Number(fz.reserved - want) }, { t: "RESERVE", n: 1, s: Number(fz.reserved) }]); // exactly one committed CHARGE and the exact RELEASE
    await worker.runClaimedJob(job).catch(() => undefined);
    expect(sdkCalls.length).toBe(1);
    expect(await ledgerRows(job.id)).toEqual(expected);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS - Number(want), reservedCredits: 0 });
    await parity(svc, job.id);
  });

  it("PG-F. provider failure with KNOWN cost (response rejected by validation): no customer charge, the full reservation is released, FAILED_KNOWN_COST keeps the real provider cost", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const sc = await admin.scriptVersion.findUniqueOrThrow({ where: { id: scriptId } });
    const { invalidSourceDraft } = await import("../src/lib/slides/experiments/mockClaudeResponses");
    const index = buildSentenceIndex(write.buildApprovedScriptInput(sc.id, sc.contentJson as never) as never);
    await wire(svc, () => ok(JSON.stringify(invalidSourceDraft(index))));
    await worker.runClaimedJob(job);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    const fz = frozen(row);
    expect(row.status).not.toBe("SUCCEEDED");
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    expect(await providerCost(job.id) > 0n).toBe(true);
    expect(await planCount(job.id)).toBe(0);
    await parity(svc, job.id);
  });

  it("PG-G. provider failure with UNKNOWN cost (SDK error): no customer charge and the full reservation is released, while the PROVIDER exposure stays reserved (independent systems)", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const sdkCalls = await wire(svc, () => { throw new Error("socket hang up"); });
    await worker.runClaimedJob(job);
    expect(sdkCalls.length).toBe(1);
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    const fz = frozen(row);
    expect(row.status).not.toBe("SUCCEEDED");
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST"); // the provider exposure is NOT released by the customer release
    const r = await q1<{ cost: string | null }>(`SELECT "actualProviderCostMicroUsd"::text AS cost FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`);
    expect(r[0]!.cost).toBeNull();
    await parity(svc, job.id);
  });

  it("G7. independent maintenance (expiry-only service) with production generation disabled: an expired authorization becomes UNKNOWN_COST and its exposure stays reserved", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    await draftBody(scriptId);
    // Leave a SEND_AUTHORIZED attempt: the transport rejects a tampered authorization AFTER the durable authorization committed (no settlement evidence exists).
    const sdkCalls: unknown[] = [];
    const realTransport = createAuthorizedClaudeTransportForTesting({ timings: { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 }, getApiKey: () => "test-key-not-real", deps: { loadSdk: async () => ({ default: class { messages = { create: (b: unknown) => { sdkCalls.push(b); return ok("x"); } }; constructor(_: unknown) {} } as never }) } });
    prod.installSlidePlanProductionDepsForTests({
      spend: { acquireSend: recordAcquire(svc.acquireSend), settleAttempt: svc.settleAttempt, readAttemptSettlement: svc.readAttemptSettlement },
      transport: { execute: (i) => realTransport.execute({ ...i, authorization: { ...(i.authorization as object), model: "x" } }) },
      cancellationPollMs: 60_000,
    });
    await worker.runClaimedJob(job);
    prod.clearSlidePlanProductionDepsForTests();
    expect(sdkCalls.length).toBe(0);
    expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
    // A service whose clock is past the in-flight deadline (test-only fixed clock) sweeps it; production generation is NOT enabled.
    const sweeper = await expirySweeper(lateClock()); // the EXPIRY-ONLY service: a database handle and a lock timeout, no limits, no send capability
    worker.installSpendMaintenancePort(sweeper);
    expect(await worker.runSpendMaintenance()).toBeGreaterThanOrEqual(1);
    worker.installSpendMaintenancePort(undefined);
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    await parity(svc, job.id);
  });

  // ---------------------------------------------------------------------------------------------------------------------------------
  // R3-4D.1 atomic stale recovery (PG-R1..PG-R9). PREPARED, NOT EXECUTED by the implementer: they require the dedicated real PostgreSQL
  // database and are run only on a dedicated local validation. Race tests use SEPARATE sessions and bounded lock-wait barriers (no sleeps);
  // fault injection wraps the test-owned client's $transaction (no production hook exists or is added). The broader crash matrix is R3-4D.3.
  // ---------------------------------------------------------------------------------------------------------------------------------
  const staleThreshold = () => new Date(Date.now() - 600_000);
  const backdate = async (jobId: string) => {
    await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "claimedAt" = now() - interval '30 minutes', "startedAt" = now() - interval '30 minutes' WHERE "id" = '${jobId}'`);
    return admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
  };
  const jobRow = (jobId: string) => admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
  const providerTablesSnapshot = async () => {
    const tables = (await qp<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'Provider%' ORDER BY 1`)).map((r) => r.t);
    const out: Record<string, string> = {};
    for (const t of tables) out[t] = JSON.stringify(await qp(`SELECT to_jsonb(x)::text AS j FROM "${t}" x ORDER BY 1`));
    return out;
  };
  /** Injects a fault into the NEXT transaction opened through the test-owned (== production singleton) client: the wrapped transaction callback sees a tx whose `model.method` rejects. */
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
  /** The recovery transaction commits, then the caller sees an error (lost commit acknowledgement). */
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
  /**
   * A SEPARATE session locks the job row, the recovery under test is started (it must block on that row), a bounded barrier proves it is waiting,
   * then `winner` writes in the holder's transaction and commits. Returns the recovery's own result.
   */
  async function recoverWhileAnotherSessionOwnsTheRow(job: GenerationJob, winner: (tx: PrismaClient) => Promise<void>): Promise<boolean> {
    const holder = newSessionClient(setup.url);
    clients.push(holder);
    let go!: () => void;
    const gate = new Promise<void>((res) => (go = res));
    let held!: () => void;
    const locked = new Promise<void>((res) => (held = res));
    const holderDone = holder.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT 1 FROM "GenerationJob" WHERE "id" = '${job.id}' FOR UPDATE`);
      held();
      await gate;
      await winner(tx as unknown as PrismaClient);
    }, { timeout: 30_000 });
    await locked;
    const recovery = worker.recoverStaleRunningJob(job, staleThreshold());
    let barrierError: unknown;
    try {
      await waitUntilSomeoneWaitsForALock("GenerationJob");
    } catch (e) {
      barrierError = e;
    } finally {
      go(); // ALWAYS released: the holder commits (or fails) and the recovery can finish
    }
    const [h, r] = await Promise.allSettled([holderDone, recovery]);
    if (barrierError) throw barrierError;
    if (h.status === "rejected") throw h.reason;
    if (r.status === "rejected") throw r.reason;
    return r.value;
  }
  /** Bounded barrier: at least `n` backends whose query text contains `queryLike` are waiting for a lock (never longer than maxMs). */
  async function waitForLockWaiters(queryLike: string, n: number, maxMs = 2_500) {
    const t0 = Date.now();
    for (;;) {
      const r = await qp<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%${queryLike}%' AND pid <> pg_backend_pid()`);
      if (r[0]!.n >= n) return;
      if (Date.now() - t0 > maxMs) throw new Error(`barrier timeout: fewer than ${n} backend(s) running "${queryLike}" are waiting for a lock`);
      await sleep(25);
    }
  }
  /**
   * A SEPARATE session runs `acquire` in an open transaction (which leaves a row lock held, and may write), then `during` runs (it starts the
   * recoveries under test and the bounded barrier), then the holder commits. Every promise is settled and the gate is released in `finally`.
   */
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
  /** The first `$transaction` on the production client runs on it; the SECOND is routed to `other` (a distinct database session), so two worker recoveries are truly concurrent. */
  function routeSecondTransactionTo(other: PrismaClient): () => void {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let calls = 0;
    c.$transaction = (...a: unknown[]) => { calls += 1; return calls === 2 ? (other as unknown as typeof c).$transaction(...a) : real(...a); };
    return () => { c.$transaction = real; };
  }
  /** Rolls back AFTER the whole callback (fence, validation, RELEASE insert, guarded balance UPDATE) has run: the commit is never reached. */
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
  /**
   * SYNTHETIC competing terminal transaction (RECOVERY or FAILURE only). It writes a financially consistent terminal state (FAILED / FAILED_VALIDATION plus ONE full RELEASE and the
   * matching balance move), which is what the independent verifier requires of a failed job (no attempt, no plan, no charge). It is used by PG-R4 and PG-R6 ONLY to hold the job row
   * with a committed competing terminal write; it does NOT prove genuine production worker settlement. There is deliberately NO synthetic SUCCESS: a successful job needs a genuine
   * provider attempt, a published plan and actualCreditsUsed, so every success winner in this file is the real worker (R3-4D.1C.4D).
   */
  const settleLikeAWinner = async (tx: PrismaClient, job: GenerationJob, kind: "RECOVERY" | "FAILURE") => {
    const fz = frozen(job);
    const amount = Number(fz.reserved);
    const ws = (await tx.generationQuote.findUniqueOrThrow({ where: { id: job.quoteId } })).workspaceId;
    await tx.generationJob.update({ where: { id: job.id }, data: { status: kind === "FAILURE" ? "FAILED_VALIDATION" : "FAILED", completedAt: new Date(), ...(kind === "RECOVERY" ? { errorCode: worker.WORKER_ABANDONED_ERROR_CODE } : {}) } });
    await tx.creditLedgerEntry.create({ data: { workspaceId: ws, type: "RELEASE", amount, jobId: job.id, quoteId: job.quoteId } });
    await tx.workspaceCreditBalance.update({ where: { workspaceId: ws }, data: { availableCredits: { increment: amount }, reservedCredits: { decrement: amount } } });
  };

  // ---- R3-4D.1C.4D genuine-success race infrastructure (test-only) ------------------------------------------------------------------------------------------------------------------
  /** The recovery process's clock is later than the active worker's claim by more than the stale timeout. Used ONLY for a job that a genuine worker is currently executing (its fresh claim cannot be backdated without exhausting the 30 s preflight). The ownership epoch, the row locks and the conditional balance UPDATE are the real mechanisms; only the observed clock differs. */
  const lateRecoveryThreshold = () => new Date(Date.now() + 60_000);
  const backendPid = async (client: PrismaClient) => (await client.$queryRawUnsafe<{ p: number }[]>(`SELECT pg_backend_pid()::int AS p`))[0]!.p;
  /**
   * Session-specific barrier: resolves when the backend `waiterPid` is waiting for a lock that the backend `blockerPid` holds (pg_blocking_pids) while running a statement that mentions `queryLike`.
   * Read through the PROBE session only. Bounded well below the 4,000 ms publication transaction timeout.
   */
  async function waitUntilBlockedBy(waiterPid: number, blockerPid: number, queryLike: string, maxMs = 2_500) {
    const t0 = Date.now();
    for (;;) {
      const r = await qp<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${waiterPid} AND wait_event_type = 'Lock' AND query LIKE '%${queryLike}%' AND ${blockerPid} = ANY(pg_blocking_pids(pid))`);
      if (r[0]!.n > 0) return;
      if (Date.now() - t0 > maxMs) throw new Error(`barrier timeout: backend ${waiterPid} is not waiting on "${queryLike}" for a lock held by backend ${blockerPid}`);
      await sleep(25);
    }
  }
  // ---- R3-4D.2 simultaneous blocking-chain barrier (test-only) -----------------------------------------------------------------------------------------------------------------------
  type ChainRow = { pid: number; waitEventType: string | null; waitEvent: string | null; blockers: string | null; predicateMatched: boolean | null };
  type ChainWaiterState = {
    pid: number; observed: boolean; waitEventType: string | null; waitEvent: string | null; blockerPids: number[]; holderPid: number;
    predicateMatched: boolean; waitEventAccepted: boolean; validPathToHolder: boolean; accepted: boolean;
  };
  /** Row-lock waits show up as 'transactionid' (waiting for the lock owner's transaction) or 'tuple' (queued behind another waiter for the same row). */
  const CHAIN_WAIT_EVENTS: ReadonlySet<string> = new Set(["transactionid", "tuple"]);
  /**
   * PURE evaluation of ONE polling observation (no I/O). It accepts only when BOTH expected waiters were observed together, each is in a row-lock wait ('Lock' / transactionid|tuple),
   * each waiting statement matches the expected relation name, each has a NON-EMPTY direct blocker set made only of the holder and/or the OTHER expected waiter (never itself, never any
   * other backend), there is no blocking cycle among the waiters, and EVERY waiter has a blocking path that terminates at the expected holder. Either arrival order is accepted:
   * both directly behind the holder, or one directly behind the holder and the other behind it. pg_blocking_pids reports DIRECT blockers (including backends queued ahead), so the second waiter
   * on one row normally names the first waiter, not the holder; that is exactly the transitive shape this accepts.
   */
  function assessBlockingChain(rows: ChainRow[], waiterPids: readonly number[], holderPid: number): { ok: boolean; waiters: ChainWaiterState[] } {
    const observed = new Map<number, ChainRow>(rows.map((r) => [Number(r.pid), r]));
    const blockersOf = (pid: number): number[] => {
      const b = observed.get(pid)?.blockers;
      return b ? b.split(",").filter((s) => s !== "").map(Number) : [];
    };
    const isWaiter = (pid: number) => waiterPids.includes(pid);
    const onCycle = (start: number): boolean => {
      const seen = new Set<number>();
      const stack = blockersOf(start).filter(isWaiter); // a self-edge puts `start` on the stack: it is a cycle too
      while (stack.length > 0) {
        const p = stack.pop()!;
        if (p === start) return true;
        if (seen.has(p)) continue;
        seen.add(p);
        stack.push(...blockersOf(p).filter(isWaiter));
      }
      return false;
    };
    const reachesHolder = (start: number, seen: Set<number> = new Set<number>()): boolean => {
      if (seen.has(start)) return false;
      seen.add(start);
      return blockersOf(start).some((b) => b === holderPid || (b !== start && isWaiter(b) && observed.has(b) && reachesHolder(b, seen)));
    };
    const waiters = waiterPids.map((pid): ChainWaiterState => {
      const row = observed.get(pid);
      const blockerPids = blockersOf(pid);
      const related = blockerPids.length > 0 && blockerPids.every((b) => b === holderPid || (b !== pid && isWaiter(b)));
      const waitEventAccepted = row !== undefined && row.waitEventType === "Lock" && row.waitEvent !== null && CHAIN_WAIT_EVENTS.has(row.waitEvent);
      const predicateMatched = row?.predicateMatched === true;
      const validPathToHolder = row !== undefined && related && !onCycle(pid) && reachesHolder(pid);
      return {
        pid, observed: row !== undefined, waitEventType: row?.waitEventType ?? null, waitEvent: row?.waitEvent ?? null, blockerPids, holderPid,
        predicateMatched, waitEventAccepted, validPathToHolder, accepted: waitEventAccepted && predicateMatched && validPathToHolder,
      };
    });
    return { ok: waiters.every((w) => w.accepted), waiters };
  }
  /**
   * Barrier for TWO operations that must both be blocked behind ONE holder on the same row, before the holder is released. Row-lock waiters queue, so the second waiter's direct blocker is
   * usually the FIRST waiter (wait_event 'tuple'), not the holder: a pid-specific direct-holder check per waiter would reject a correct state. Both expected waiters are read in the SAME polling
   * iteration through ONE statement on the probe session (each iteration is a polling observation, not an atomic snapshot of PostgreSQL lock-manager state); the verdict is assessBlockingChain.
   * The holder's lock acquisition and the fixture (the row id) are what establish WHICH row is held; the statement-text predicate only requires the waiting statements to mention the relation.
   * Same 25 ms polling and 2,500 ms overall bound as waitUntilBlockedBy. The timeout error carries only the last observed sanitized state: backend pids, wait event, blocker pids, predicate/path verdicts.
   */
  async function waitUntilBlockedChain(waiterPids: readonly [number, number], holderPid: number, queryLike: string, maxMs = 2_500) {
    const ids = [...waiterPids, holderPid];
    if (waiterPids.length !== 2 || ids.some((p) => !Number.isSafeInteger(p) || p <= 0) || new Set(ids).size !== 3) {
      throw new Error("waitUntilBlockedChain: expected exactly two distinct positive waiter backend pids and a third, distinct holder backend pid");
    }
    if (queryLike.length === 0) throw new Error("waitUntilBlockedChain: the relation-name predicate must not be empty");
    // The pids are validated integers (inlined); the predicate is the only free text and is bound as a parameter.
    const sql = `SELECT a.pid::int AS pid, a.wait_event_type::text AS "waitEventType", a.wait_event::text AS "waitEvent",
      array_to_string(pg_blocking_pids(a.pid), ',') AS blockers, COALESCE(strpos(a.query, $1::text) > 0, false) AS "predicateMatched"
      FROM pg_stat_activity a WHERE a.datname = current_database() AND a.pid IN (${waiterPids[0]}, ${waiterPids[1]})`;
    const t0 = Date.now();
    for (;;) {
      const rows = await probe.$queryRawUnsafe<ChainRow[]>(sql, queryLike);
      const verdict = assessBlockingChain(rows, waiterPids, holderPid);
      if (verdict.ok) return;
      if (Date.now() - t0 > maxMs) {
        throw new Error(`barrier timeout: backends ${waiterPids[0]} and ${waiterPids[1]} were not both observed waiting on "${queryLike}" in a valid blocking chain ending at holder backend ${holderPid}; last polling observation (not an atomic lock-manager snapshot): ${JSON.stringify(verdict.waiters)}`);
      }
      await sleep(25);
    }
  }
  /**
   * One-shot reroute of exactly ONE `$transaction` call on the production singleton (the recovery's) to another database session. `startRouted` arms it, synchronously starts the callback
   * (whose first `$transaction` call is consumed) and disarms it again in `finally`, so no other call can be routed. `restore()` is idempotent and MUST be called in the test's `finally`.
   */
  function routeNextTransactionTo(other: PrismaClient) {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let armed = false;
    let consumed = false;
    c.$transaction = (...a: unknown[]) => {
      if (armed) { armed = false; consumed = true; return (other as unknown as typeof c).$transaction(...a); }
      return real(...a);
    };
    return {
      startRouted<T>(start: () => Promise<T>): Promise<T> { armed = true; try { return start(); } finally { armed = false; } },
      consumed: () => consumed,
      restore: () => { c.$transaction = real; },
    };
  }
  /** Asserts a GENUINE production success against an independent expectation and returns the expected customer charge. */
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

  it("PG-R1. atomic stale recovery: the stale slide-plan job becomes FAILED/WORKER_ABANDONED and the full reservation is released in ONE transaction (exact ledger, exact balance, no provider call)", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    const fz = frozen(stale);
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(true);
    const row = await jobRow(job.id);
    expect(row).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(row.completedAt).not.toBeNull();
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await attemptCount(job.id)).toBe(0);
    expect(await planCount(job.id)).toBe(0);
  });

  // Transaction order (see generation.worker.ts): [1] fenced UPDATE job -> FAILED (row lock + terminal write) [2] quote read [3] validation reads
  // [4] RELEASE ledger insert [5] guarded balance UPDATE [6] commit. A fault intercepts operation N BEFORE it runs, so operations [1..N-1] have really executed.
  const r2Cases = [
    { id: "PG-R2a", model: "creditLedgerEntry", method: "create", real: "terminal FAILED write [1]", prevented: "RELEASE insert and balance move", proves: "rollback of the already-executed terminal-state mutation" },
    { id: "PG-R2b", model: "workspaceCreditBalance", method: "updateMany", real: "terminal FAILED write [1] AND the RELEASE ledger insert [4]", prevented: "the balance move", proves: "rollback of an executed FINANCIAL mutation (the RELEASE row) and of the terminal write" },
  ] as const;
  for (const c of r2Cases) {
    it(`${c.id}. fault at ${c.model}.${c.method}: really executed before it = ${c.real}; prevented = ${c.prevented}; asserts ${c.proves} (job RUNNING again, no RELEASE, balance unchanged) and that the job is still recoverable`, async () => {
      const { job, workspaceId } = await newJob();
      const stale = await backdate(job.id);
      const fz = frozen(stale);
      const balanceBefore = await balanceOf(workspaceId);
      const ledgerBefore = await ledgerRows(job.id);
      const restore = injectTxFault(c.model, c.method);
      try { await expect(worker.recoverStaleRunningJob(stale, staleThreshold())).rejects.toThrow(); } finally { restore(); }
      expect(await jobRow(job.id)).toMatchObject({ status: "RUNNING", errorCode: null, completedAt: null });
      expect(await ledgerRows(job.id)).toEqual(ledgerBefore);
      expect(await balanceOf(workspaceId)).toEqual(balanceBefore);
      expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(true); // still eligible
      expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]);
      expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    });
  }

  it("PG-R2c. fault at the FENCE itself (generationJob.updateMany): NOTHING was mutated before it, so this is NOT rollback evidence - it proves only that a failing fence changes nothing and leaves the job eligible", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    const before = { ledger: await ledgerRows(job.id), balance: await balanceOf(workspaceId) };
    const restore = injectTxFault("generationJob", "updateMany");
    try { await expect(worker.recoverStaleRunningJob(stale, staleThreshold())).rejects.toThrow(); } finally { restore(); }
    expect(await jobRow(job.id)).toMatchObject({ status: "RUNNING", errorCode: null });
    expect({ ledger: await ledgerRows(job.id), balance: await balanceOf(workspaceId) }).toEqual(before);
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(true);
  });

  it("PG-R2d. failure AFTER every write succeeded (terminal write, RELEASE insert AND the guarded balance UPDATE all executed; the commit is never reached): the whole transaction rolls back - job RUNNING, no RELEASE, balance exactly as before", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    const fz = frozen(stale);
    const balanceBefore = await balanceOf(workspaceId);
    const ledgerBefore = await ledgerRows(job.id);
    const restore = failAfterCallbackOnce();
    try { await expect(worker.recoverStaleRunningJob(stale, staleThreshold())).rejects.toThrow(); } finally { restore(); }
    expect(await jobRow(job.id)).toMatchObject({ status: "RUNNING", errorCode: null, completedAt: null });
    expect(await ledgerRows(job.id)).toEqual(ledgerBefore);
    expect(await balanceOf(workspaceId)).toEqual(balanceBefore);
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(true);
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]);
  });

  it("PG-R3. LOST commit acknowledgement: the recovery committed but the caller saw an error; a repeated recovery performs NO second release (idempotent from durable job state)", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    const fz = frozen(stale);
    const restore = commitThenThrowOnceAny();
    try { await expect(worker.recoverStaleRunningJob(stale, staleThreshold())).rejects.toThrow(); } finally { restore(); }
    expect((await jobRow(job.id)).status).toBe("FAILED");
    const expected = [["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]];
    expect(await ledgerRows(job.id)).toEqual(expected);
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(false);
    expect(await worker.recoverStaleRunningJobs()).toBeGreaterThanOrEqual(0);
    expect(await ledgerRows(job.id)).toEqual(expected);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-R4. recovery versus ANOTHER RECOVERY (separate sessions, real row lock): exactly one terminal transition and one RELEASE; reserved never negative", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    const fz = frozen(stale);
    const result = await recoverWhileAnotherSessionOwnsTheRow(stale, (tx) => settleLikeAWinner(tx, stale, "RECOVERY"));
    expect(result).toBe(false); // the waiting recovery lost: its fence re-evaluated against the committed FAILED row
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-R5. recovery versus a GENUINE worker success: the worker's publication transaction holds the job row, the recovery (on its own session) is proven blocked by it, the worker commits, and the recovery then skips with no mutation; in the other order the worker's fenced run publishes and settles nothing", async () => {
    const svc = makeService();
    const second = newSessionClient(setup.url);
    clients.push(second);
    const a = await newJob();
    const body = await draftBody(a.scriptId);
    const adminPid = await backendPid(admin); // the worker's (production singleton) backend
    const secondPid = await backendPid(second); // the recovery's backend
    const router = routeNextTransactionTo(second);
    let pending: Promise<boolean> | undefined;
    let barrierError: unknown;
    try {
      const sdkCalls = await wire(svc, () => ok(body), {
        // Runs INSIDE the worker's publication transaction (job row locked, plan inserted, credit reconciled, attempt settlement still to come). It must RETURN so the worker can commit; it never awaits the recovery.
        settleTx: (real) => async (tx, i) => {
          pending = router.startRouted(() => worker.recoverStaleRunningJob(a.job, lateRecoveryThreshold())); // the active worker's claim is fresh: see lateRecoveryThreshold
          pending.catch(() => undefined);
          try { await waitUntilBlockedBy(secondPid, adminPid, "GenerationJob"); } catch (e) { barrierError = e; throw e; }
          return real(tx, i);
        },
      });
      try { await worker.runClaimedJob(a.job); } finally { router.restore(); if (pending) await Promise.allSettled([pending]); }
      expect(barrierError).toBeUndefined();
      expect(router.consumed()).toBe(true); // exactly the recovery's transaction was rerouted
      expect(await pending).toBe(false); // the fence no longer matches once the worker committed
      const want = await expectGenuineSuccess(svc, a.job.id, a.workspaceId, sdkCalls);
      expect(await balanceOf(a.workspaceId)).toEqual({ availableCredits: START_CREDITS - Number(want), reservedCredits: 0 });
      expect(await jobRow(a.job.id)).toMatchObject({ status: "SUCCEEDED", errorCode: null }); // the losing recovery wrote nothing (no WORKER_ABANDONED, no second settlement)
    } finally { router.restore(); }
    // other order: recovery first (truly backdated), then the (stale) worker runs the same claimed job
    const b = await newJob();
    const bodyB = await draftBody(b.scriptId);
    const sdkCallsB = await wire(svc, () => ok(bodyB));
    const staleB = await backdate(b.job.id);
    const fzB = frozen(staleB);
    expect(await worker.recoverStaleRunningJob(staleB, staleThreshold())).toBe(true);
    await worker.runClaimedJob(b.job);
    expect(sdkCallsB.length).toBe(0);
    expect(await attemptCount(b.job.id)).toBe(0);
    expect(await planCount(b.job.id)).toBe(0);
    expect((await jobRow(b.job.id)).status).toBe("FAILED");
    expect(await ledgerRows(b.job.id)).toEqual([["RESERVE", Number(fzB.reserved)], ["RELEASE", Number(fzB.reserved)]]);
  }, 30_000);

  it("PG-R6. recovery versus WORKER FAILURE: the failure transaction committed first (RELEASE) - the waiting recovery skips: exactly one terminal transition and one settlement", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    const fz = frozen(stale);
    expect(await recoverWhileAnotherSessionOwnsTheRow(stale, (tx) => settleLikeAWinner(tx, stale, "FAILURE"))).toBe(false);
    expect((await jobRow(job.id)).status).toBe("FAILED_VALIDATION");
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-R7. candidate ownership epoch changed between discovery and the fence (re-claimed by a newer owner): skipped with no financial mutation", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    await admin.generationJob.update({ where: { id: job.id }, data: { lockedBy: "newer-owner", claimedAt: new Date(Date.now() - 20 * 60_000) } });
    const ledgerBefore = await ledgerRows(job.id);
    const balanceBefore = await balanceOf(workspaceId);
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(false);
    expect(await jobRow(job.id)).toMatchObject({ status: "RUNNING", lockedBy: "newer-owner", errorCode: null });
    expect(await ledgerRows(job.id)).toEqual(ledgerBefore);
    expect(await balanceOf(workspaceId)).toEqual(balanceBefore);
    // and a candidate that became non-stale
    const fresh = await newJob();
    const freshRow = await backdate(fresh.job.id);
    await admin.generationJob.update({ where: { id: fresh.job.id }, data: { claimedAt: new Date() } });
    expect(await worker.recoverStaleRunningJob(freshRow, staleThreshold())).toBe(false);
    expect((await jobRow(fresh.job.id)).status).toBe("RUNNING");
    // R3-4D.1C.4D: leave BOTH jobs financially consistent so this test does not depend on a later sweep and needs no verifier exception.
    const fzJob = frozen(stale);
    const current = await jobRow(job.id); // the stale newer-owner job, read with its CURRENT epoch
    expect(await worker.recoverStaleRunningJob(current, staleThreshold())).toBe(true);
    expect(await jobRow(job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fzJob.reserved)], ["RELEASE", Number(fzJob.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    const freshStale = await backdate(fresh.job.id); // returns the row re-read with its updated ownership snapshot
    const fzFresh = frozen(freshStale);
    expect(await worker.recoverStaleRunningJob(freshStale, staleThreshold())).toBe(true);
    expect(await jobRow(fresh.job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(await ledgerRows(fresh.job.id)).toEqual([["RESERVE", Number(fzFresh.reserved)], ["RELEASE", Number(fzFresh.reserved)]]);
    expect(await balanceOf(fresh.workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-R8. a corrupted reservation (duplicate RESERVE) is REFUSED with no mutation and does not block a valid stale job in the same sweep; once repaired by an operator it recovers", async () => {
    const bad = await newJob();
    const good = await newJob();
    await backdate(bad.job.id);
    await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "claimedAt" = now() - interval '40 minutes' WHERE "id" = '${bad.job.id}'`); // older than the valid job: examined first
    // The candidate snapshot is read AFTER the final claimedAt write: the slide-plan ownership fence compares the claim epoch (lockedBy + claimedAt) by equality,
    // so a snapshot taken before that write would (correctly) no longer own the row. (R3-4D.1C.3A: the first version of this test captured it too early.)
    const badStale = await jobRow(bad.job.id);
    const goodStale = await backdate(good.job.id);
    const fzBad = frozen(badStale);
    const fzGood = frozen(goodStale);
    const dup = await admin.creditLedgerEntry.create({ data: { workspaceId: bad.workspaceId, type: "RESERVE", amount: Number(fzBad.reserved), jobId: bad.job.id, quoteId: badStale.quoteId } });
    const badLedger = await ledgerRows(bad.job.id);
    const badBalance = await balanceOf(bad.workspaceId);
    const recovered = await worker.recoverStaleRunningJobs();
    expect(recovered).toBeGreaterThanOrEqual(1); // guaranteed by `good` alone: this test does not rely on any leftover candidate of another test
    expect((await jobRow(good.job.id)).status).toBe("FAILED");
    expect(await ledgerRows(good.job.id)).toEqual([["RESERVE", Number(fzGood.reserved)], ["RELEASE", Number(fzGood.reserved)]]);
    expect(await jobRow(bad.job.id)).toMatchObject({ status: "RUNNING", errorCode: null, completedAt: null });
    expect(await ledgerRows(bad.job.id)).toEqual(badLedger); // nothing inferred, nothing repaired
    expect(await balanceOf(bad.workspaceId)).toEqual(badBalance);
    // operator repair (test-side only), then the same job is recoverable: it stayed eligible
    await admin.creditLedgerEntry.delete({ where: { id: dup.id } });
    // the snapshot still names the durable ownership epoch (the refusal changed nothing)
    const durable = await jobRow(bad.job.id);
    expect(durable).toMatchObject({ status: "RUNNING", lockedBy: badStale.lockedBy });
    expect(durable.claimedAt!.getTime()).toBe(badStale.claimedAt!.getTime());
    // negative control: a candidate carrying a DIFFERENT claim epoch is skipped by the ownership fence, with no mutation (this is what PG-R7 proves in depth)
    expect(await worker.recoverStaleRunningJob({ ...badStale, claimedAt: new Date(badStale.claimedAt!.getTime() + 60_000) }, staleThreshold())).toBe(false);
    expect(await ledgerRows(bad.job.id)).toEqual([["RESERVE", Number(fzBad.reserved)]]);
    expect(await worker.recoverStaleRunningJob(badStale, staleThreshold())).toBe(true);
    const settled = [["RESERVE", Number(fzBad.reserved)], ["RELEASE", Number(fzBad.reserved)]];
    expect(await ledgerRows(bad.job.id)).toEqual(settled);
    expect(await jobRow(bad.job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(await balanceOf(bad.workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    // repeated recovery cannot release again
    expect(await worker.recoverStaleRunningJob(badStale, staleThreshold())).toBe(false);
    expect(await ledgerRows(bad.job.id)).toEqual(settled);
    expect(await balanceOf(bad.workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-R9. (limited scope) for a job WITHOUT a provider attempt, recovery creates and modifies no provider accounting row (attempts, counters), invokes no provider and does not requeue. It does NOT prove preservation of an existing SEND_AUTHORIZED / FAILED_KNOWN_COST / UNKNOWN_COST attempt: that crash matrix is R3-4D.3", async () => {
    const svc = makeService();
    const { job, scriptId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body));
    const stale = await backdate(job.id);
    const before = await providerTablesSnapshot();
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(true);
    expect(await providerTablesSnapshot()).toEqual(before);
    expect(sdkCalls.length).toBe(0);
    expect(await attemptCount(job.id)).toBe(0);
    expect((await jobRow(job.id)).status).toBe("FAILED"); // terminal: never requeued
  });

  // ---- R3-4D.1A: DISTINCT jobs sharing ONE workspace balance row. The job row lock never protected the shared balance row; protection is the
  // balance UPDATE itself (relative arithmetic, conditional on reservedCredits >= amount, re-evaluated after any lock wait under READ COMMITTED).
  const newSharedPair = async () => {
    const a = await newJob();
    const owner = (await admin.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } })).ownerId;
    const b = await newJob({ user: { id: owner }, ws: { id: a.workspaceId } });
    return { a, b, ws: a.workspaceId };
  };

  it("PG-R10. TWO workspace-sharing jobs recovered CONCURRENTLY from two database sessions (both parked on the one balance row, bounded barrier): both recover, exact ledgers, reserved 0 and never negative, available exact", async () => {
    const { a, b, ws } = await newSharedPair();
    const sa = await backdate(a.job.id);
    const sb = await backdate(b.job.id);
    const fa = frozen(sa), fb = frozen(sb);
    const second = newSessionClient(setup.url);
    clients.push(second);
    expect((await balanceOf(ws)).reservedCredits).toBe(Number(fa.reserved) + Number(fb.reserved));
    const restore = routeSecondTransactionTo(second);
    let ra!: Promise<boolean>;
    let rb!: Promise<boolean>;
    try {
      await withOpenSession(
        async (tx) => { await tx.$queryRawUnsafe(`SELECT 1 FROM "WorkspaceCreditBalance" WHERE "workspaceId" = '${ws}' FOR UPDATE`); },
        async () => {
          ra = worker.recoverStaleRunningJob(sa, staleThreshold()); // transaction 1: the production session
          rb = worker.recoverStaleRunningJob(sb, staleThreshold()); // transaction 2: routed to the second session
          ra.catch(() => undefined);
          rb.catch(() => undefined);
          await waitForLockWaiters("WorkspaceCreditBalance", 2); // both are parked on the same balance row
        },
      );
    } finally { restore(); await Promise.allSettled([ra, rb]); } // settle both before the audit and the client disposal, even when an earlier step threw (ra/rb may be unassigned: allSettled tolerates that)
    const results = await Promise.allSettled([ra, rb]);
    expect(results.map((r) => (r.status === "fulfilled" ? r.value : "rejected"))).toEqual([true, true]);
    expect(await ledgerRows(a.job.id)).toEqual([["RESERVE", Number(fa.reserved)], ["RELEASE", Number(fa.reserved)]]);
    expect(await ledgerRows(b.job.id)).toEqual([["RESERVE", Number(fb.reserved)], ["RELEASE", Number(fb.reserved)]]);
    expect(await balanceOf(ws)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-R11. recovery of job A COMPETES with the GENUINE production success of job B in the SAME workspace, in both winning orders: order 1 the worker's publication transaction holds the shared balance row and A (own session) is proven blocked on it; order 2 A recovers first", async () => {
    const svc = makeService();
    const second = newSessionClient(setup.url);
    clients.push(second);
    const expectPair = async (pair: Awaited<ReturnType<typeof newSharedPair>>, sdkCalls: unknown[]) => {
      const rowA = await jobRow(pair.a.job.id);
      const fzA = frozen(rowA);
      expect(rowA).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
      expect(await ledgerRows(pair.a.job.id)).toEqual([["RESERVE", Number(fzA.reserved)], ["RELEASE", Number(fzA.reserved)]]); // one RESERVE, one FULL RELEASE, no CHARGE
      expect(await attemptCount(pair.a.job.id)).toBe(0);
      expect(await planCount(pair.a.job.id)).toBe(0);
      const want = await expectGenuineSuccess(svc, pair.b.job.id, pair.ws, sdkCalls);
      expect(await balanceOf(pair.ws)).toEqual({ availableCredits: START_CREDITS - Number(want), reservedCredits: 0 }); // no lost update, no duplicate settlement
    };

    // ---- order 1: B's genuine success is in flight (holds the shared balance row), A's recovery waits on that row
    const p1 = await newSharedPair();
    const sA = await backdate(p1.a.job.id); // A is not executing: a truly backdated claim
    const bodyB = await draftBody(p1.b.scriptId);
    const adminPid = await backendPid(admin);
    const secondPid = await backendPid(second);
    const router = routeNextTransactionTo(second);
    let pending: Promise<boolean> | undefined;
    let barrierError: unknown;
    try {
      const sdkCalls = await wire(svc, () => ok(bodyB), {
        // Runs INSIDE B's publication transaction AFTER the credit reconciliation took the shared WorkspaceCreditBalance row lock. It returns so that B can commit.
        settleTx: (real) => async (tx, i) => {
          pending = router.startRouted(() => worker.recoverStaleRunningJob(sA, staleThreshold()));
          pending.catch(() => undefined);
          try { await waitUntilBlockedBy(secondPid, adminPid, "WorkspaceCreditBalance"); } catch (e) { barrierError = e; throw e; }
          return real(tx, i);
        },
      });
      try { await worker.runClaimedJob(p1.b.job); } finally { router.restore(); if (pending) await Promise.allSettled([pending]); }
      expect(barrierError).toBeUndefined();
      expect(router.consumed()).toBe(true);
      expect(await pending).toBe(true); // A recovered once B released the shared balance row
      await expectPair(p1, sdkCalls);
    } finally { router.restore(); }

    // ---- order 2: A's recovery commits first, then B runs through the genuine production path
    const p2 = await newSharedPair();
    const tA = await backdate(p2.a.job.id);
    expect(await worker.recoverStaleRunningJob(tA, staleThreshold())).toBe(true);
    const bodyB2 = await draftBody(p2.b.scriptId);
    const sdkCalls2 = await wire(svc, () => ok(bodyB2));
    await worker.runClaimedJob(p2.b.job);
    await expectPair(p2, sdkCalls2);
  }, 30_000);

  it("PG-R12. DATABASE GUARD (INTENTIONALLY CORRUPTED fixture): another job's settlement - which wrongly consumes more reserved credits than its own reservation, a defect the ledger would not justify - commits WHILE the recovery waits on the balance row. The recovery's conditional UPDATE re-evaluates after the wait, finds reservedCredits < amount, refuses: no terminal transition, no RELEASE, reserved never negative", async () => {
    const { a, b, ws } = await newSharedPair();
    const sA = await backdate(a.job.id);
    const fa = frozen(sA), fb = frozen(b.job);
    const over = Number(fb.reserved) + Number(fa.reserved) - 1; // leaves reservedCredits = 1 < A's reservation
    let pending!: Promise<boolean>;
    await withOpenSession(
      async (tx) => { await tx.$executeRawUnsafe(`UPDATE "WorkspaceCreditBalance" SET "reservedCredits" = "reservedCredits" - ${over} WHERE "workspaceId" = '${ws}'`); }, // CORRUPTION: not matched by any ledger entry
      async () => {
        pending = worker.recoverStaleRunningJob(sA, staleThreshold());
        pending.catch(() => undefined);
        await waitForLockWaiters("WorkspaceCreditBalance", 1);
      },
    );
    expect(await pending).toBe(false); // refused by the guard, not by a mocked rejection: the UPDATE matched 0 rows
    expect(await jobRow(a.job.id)).toMatchObject({ status: "RUNNING", errorCode: null, completedAt: null });
    expect(await ledgerRows(a.job.id)).toEqual([["RESERVE", Number(fa.reserved)]]);
    expect(await balanceOf(ws)).toEqual({ availableCredits: START_CREDITS - Number(fa.reserved) - Number(fb.reserved), reservedCredits: 1 });
    // remove the intentional corruption, then both jobs recover normally (still eligible)
    await admin.$executeRawUnsafe(`UPDATE "WorkspaceCreditBalance" SET "reservedCredits" = "reservedCredits" + ${over} WHERE "workspaceId" = '${ws}'`);
    expect(await worker.recoverStaleRunningJob(sA, staleThreshold())).toBe(true);
    expect(await worker.recoverStaleRunningJob(await backdate(b.job.id), staleThreshold())).toBe(true);
    expect(await balanceOf(ws)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------
  // R3-4D.2 atomic QUEUED cancellation (PG-C1..PG-C9; 11 tests). PREPARED, NOT EXECUTED by the implementer: they need the dedicated real PostgreSQL
  // database and are run only on an isolated local validation. Transaction order (see generation.service.ts cancelGenerationJob):
  // [1] fenced UPDATE job QUEUED -> CANCELLED (job row lock + terminal write) [2] quote read [3] validation reads [4] RELEASE insert
  // [5] guarded balance UPDATE (second row lock) [6] commit. Every fixture ends financially consistent (cancelled with one full RELEASE, or
  // genuinely executed) and corrupted fixtures are repaired and cancelled before the test ends. RUNNING cancellation is covered by generation.cancel.runningSlidePlan.postgres.integration.test.ts (R3-4D.5.C); PG-C5 order 2 below exercises the Q8 QUEUED-to-RUNNING hand-off.
  // ---------------------------------------------------------------------------------------------------------------------------------
  const newQueuedPair = async () => {
    const a = await newJob(undefined, { queued: true });
    const owner = (await admin.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } })).ownerId;
    const b = await newJob({ user: { id: owner }, ws: { id: a.workspaceId } }, { queued: true });
    return { a, b, ws: a.workspaceId };
  };
  const queuedCount = async () => (await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "GenerationJob" WHERE "status" = 'QUEUED'`))[0]!.n;
  /** The job is still exactly as created: QUEUED, no terminal timestamp, only its RESERVE, balance unchanged. */
  const expectStillQueued = async (job: GenerationJob, workspaceId: string, balanceBefore: { availableCredits: number; reservedCredits: number }) => {
    expect(await jobRow(job.id)).toMatchObject({ status: "QUEUED", errorCode: null, completedAt: null, claimedAt: null, lockedBy: null });
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(frozen(job).reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual(balanceBefore);
  };
  const expectCancelledAndReleased = async (job: GenerationJob, workspaceId: string, balance: { availableCredits: number; reservedCredits: number }) => {
    expect(await jobRow(job.id)).toMatchObject({ status: "CANCELLED", errorCode: null });
    expect((await jobRow(job.id)).completedAt).not.toBeNull();
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(frozen(job).reserved)], ["RELEASE", Number(frozen(job).reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual(balance);
    expect(await attemptCount(job.id)).toBe(0);
    expect(await planCount(job.id)).toBe(0);
  };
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

  it("PG-C1. atomic cancel of a QUEUED slide-plan job: CANCELLED + exactly one full RELEASE + exact balance in one transaction; no attempt, plan, CHARGE, provider accounting row or provider call; a repeat is the existing 409 and releases nothing more", async () => {
    const svc = makeService();
    const sdkCalls = await wire(svc, () => { throw new Error("no provider call may happen during cancellation"); });
    const { job, workspaceId } = await newJob(undefined, { queued: true });
    const fz = frozen(job);
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS - Number(fz.reserved), reservedCredits: Number(fz.reserved) });
    const providerBefore = await providerTablesSnapshot();
    const out = await gensvc.cancelGenerationJob(workspaceId, job.id);
    expect(out).toMatchObject({ id: job.id, status: "cancelled" });
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(sdkCalls.length).toBe(0);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    await expect(gensvc.cancelGenerationJob(workspaceId, job.id)).rejects.toMatchObject({ status: 409, message: "Job has already finished and cannot be cancelled" });
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  // A fault intercepts operation N BEFORE it runs, so operations [1..N-1] have really executed inside the open transaction.
  const c2Cases = [
    { id: "PG-C2a", model: "creditLedgerEntry", method: "create", real: "the terminal CANCELLED write [1]", proves: "REAL rollback of an executed terminal-state mutation" },
    { id: "PG-C2b", model: "workspaceCreditBalance", method: "updateMany", real: "the terminal CANCELLED write [1] AND the RELEASE ledger insert [4]", proves: "REAL rollback of an executed FINANCIAL mutation (the RELEASE row) and of the terminal write" },
  ] as const;
  for (const c of c2Cases) {
    it(`${c.id}. fault at ${c.model}.${c.method}: really executed before it = ${c.real}; asserts ${c.proves} (job QUEUED again, no RELEASE, balance unchanged), and that the job is still cancellable`, async () => {
      const { job, workspaceId } = await newJob(undefined, { queued: true });
      const balanceBefore = await balanceOf(workspaceId);
      const restore = injectTxFault(c.model, c.method);
      try { await expect(gensvc.cancelGenerationJob(workspaceId, job.id)).rejects.toThrow(); } finally { restore(); }
      await expectStillQueued(job, workspaceId, balanceBefore);
      await gensvc.cancelGenerationJob(workspaceId, job.id); // still eligible; the retry is the caller's, never automatic
      await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
    });
  }
  it("PG-C2c. failure AFTER every write succeeded (terminal write, RELEASE insert AND the guarded balance UPDATE all executed; the commit is never reached): the whole transaction rolls back - job QUEUED, no RELEASE, balance exactly as before", async () => {
    const { job, workspaceId } = await newJob(undefined, { queued: true });
    const balanceBefore = await balanceOf(workspaceId);
    const restore = failAfterCallbackOnce();
    try { await expect(gensvc.cancelGenerationJob(workspaceId, job.id)).rejects.toThrow("injected failure after every write, before commit"); } finally { restore(); }
    await expectStillQueued(job, workspaceId, balanceBefore);
    await gensvc.cancelGenerationJob(workspaceId, job.id);
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-C3. LOST commit acknowledgement: the cancellation committed but the caller saw an error; a repeated cancel is the existing 409 and performs NO second release", async () => {
    const { job, workspaceId } = await newJob(undefined, { queued: true });
    const restore = commitThenThrowOnceAny();
    try { await expect(gensvc.cancelGenerationJob(workspaceId, job.id)).rejects.toThrow("connection lost after commit"); } finally { restore(); }
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
    await expect(gensvc.cancelGenerationJob(workspaceId, job.id)).rejects.toMatchObject({ status: 409 });
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-C4. TWO concurrent cancellations on independent sessions, each proven blocked BY the holder's backend on the job row: EITHER may win (no order is assumed); exactly one commits, the other is the existing 409; exactly one RELEASE, balance moved once", async () => {
    const { job, workspaceId } = await newJob(undefined, { queued: true });
    const s1 = newSessionClient(setup.url); clients.push(s1);
    const s2 = newSessionClient(setup.url); clients.push(s2);
    const pid1 = await backendPid(s1);
    const pid2 = await backendPid(s2);
    const router = routeTransactionsInOrder([s1, s2]);
    const pend: Promise<unknown>[] = [];
    let holderPid = 0;
    try {
      await withOpenSession(
        async (tx) => { holderPid = await pidIn(tx); await tx.$queryRawUnsafe(`SELECT 1 FROM "GenerationJob" WHERE "id" = '${job.id}' FOR UPDATE`); }, // the holder OWNS the job row
        async () => {
          for (let i = 0; i < 2; i++) { const p = gensvc.cancelGenerationJob(workspaceId, job.id); p.catch(() => undefined); pend.push(p); }
          await router.arrived(0); await router.arrived(1); // both ownership reads are done; both transactions are parked, each on its own session
          router.openAll();
          await waitUntilBlockedChain([pid1, pid2], holderPid, "GenerationJob"); // exact evidence, same polling observation: BOTH fenced UPDATEs wait on the job row, each with a blocking path ending at the holder's backend (the second may queue behind the first)
        },
      );
    } finally { router.restore(); await Promise.allSettled(pend); await gensvc.cancelGenerationJob(workspaceId, job.id).catch(() => undefined); } // always settled; best-effort so no QUEUED job is left behind
    const results = await Promise.allSettled(pend);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ status: 409 });
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-C5. QUEUED cancel versus the GENUINE worker claim (worker.claimNextJob, never a manual RUNNING write). Order 1 (cancel wins) is established by ACTUAL LOCK OWNERSHIP: the cancellation owns the job row (its fenced UPDATE ran) while parked on a balance lock held by another session, and the claim is proven blocked BY the cancellation's backend. Order 2 (claim wins the initial race) is established by SEQUENCING: the claim commits between the cancellation's ownership read and its fenced UPDATE; the QUEUED fence matches zero rows, ONE fresh authorized read follows (R3-4D.5.C.1, Q8) and the job is cancelled atomically as RUNNING (no longer a 409); the stale claim then fails closed in the real worker", async () => {
    const svc = makeService();
    const s1 = newSessionClient(setup.url); clients.push(s1);

    // ---- order 1: the cancellation owns the job row
    const a = await newJob(undefined, { queued: true });
    expect(await queuedCount()).toBe(1); // fresh-database contract: the claim can only ever see this job
    const bodyA = await draftBody(a.scriptId);
    const sdkA = await wire(svc, () => ok(bodyA));
    const pidS1 = await backendPid(s1);
    const adminPid = await backendPid(admin);
    let router = routeTransactionsInOrder([s1]);
    let pend: Promise<unknown>[] = [];
    let holderPid = 0;
    let claimA!: ReturnType<typeof worker.claimNextJob>;
    try {
      const cancelA = gensvc.cancelGenerationJob(a.workspaceId, a.job.id);
      cancelA.catch(() => undefined); pend.push(cancelA);
      await router.arrived(0); // the ownership reads are done; the transaction is parked
      await withOpenSession(
        async (tx) => { holderPid = await pidIn(tx); await tx.$queryRawUnsafe(`SELECT 1 FROM "WorkspaceCreditBalance" WHERE "workspaceId" = '${a.workspaceId}' FOR UPDATE`); },
        async () => {
          router.open(0);
          await waitUntilBlockedBy(pidS1, holderPid, "WorkspaceCreditBalance"); // the cancellation's guarded balance UPDATE waits => its fenced job UPDATE already ran: it OWNS the job row
          claimA = worker.claimNextJob(`pg-claim-${run}`);
          claimA.catch(() => undefined); pend.push(claimA);
          await waitUntilBlockedBy(adminPid, pidS1, "GenerationJob"); // the claim's conditional UPDATE is blocked BY the cancellation's backend
        },
      );
    } finally { router.restore(); await Promise.allSettled(pend); }
    await expect(pend[0]).resolves.toMatchObject({ status: "cancelled" });
    expect(await claimA).toBeNull(); // the claim's UPDATE re-evaluated against the committed CANCELLED row
    expect(sdkA.length).toBe(0); // no provider invocation
    await expectCancelledAndReleased(a.job, a.workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await queuedCount()).toBe(0);

    // ---- order 2: the genuine claim commits first
    const b = await newJob(undefined, { queued: true });
    expect(await queuedCount()).toBe(1);
    const bodyB = await draftBody(b.scriptId);
    const sdkB = await wire(svc, () => ok(bodyB));
    router = routeTransactionsInOrder([s1]);
    pend = [];
    let claimed: Awaited<ReturnType<typeof worker.claimNextJob>> = null;
    try {
      const cancelB = gensvc.cancelGenerationJob(b.workspaceId, b.job.id);
      cancelB.catch(() => undefined); pend.push(cancelB);
      await router.arrived(0); // the cancellation has READ the job as QUEUED and is parked before its fenced UPDATE
      claimed = await worker.claimNextJob(`pg-claim-${run}`); // the genuine claim commits (autocommit) first
      router.open(0);
    } finally { router.restore(); await Promise.allSettled(pend); }
    // R3-4D.5.C.1 (approved Q8): the QUEUED fence matched ZERO rows (the genuine claim won the initial race), the service performed ONE fresh workspace-authorized read, saw an
    // eligible RUNNING slide-plan job and committed ONE fenced RUNNING cancellation. The old contract (HTTP 409 "already running", reservation intact, then a genuine success) is superseded.
    await expect(pend[0]).resolves.toMatchObject({ id: b.job.id, status: "cancelled" });
    expect(claimed?.id).toBe(b.job.id);
    expect(claimed?.status).toBe("RUNNING"); // the claim row as the worker received it, before the cancellation
    await expectCancelledAndReleased(b.job, b.workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 }); // CANCELLED, completedAt, RESERVE + exactly one full RELEASE, balance restored, no attempt, no plan
    expect(await ledgerRows(b.job.id)).toEqual([["RESERVE", Number(frozen(b.job).reserved)], ["RELEASE", Number(frozen(b.job).reserved)]]); // no CHARGE
    const cancelledRow = await jobRow(b.job.id);
    expect(cancelledRow.lockedBy).toBe(claimed!.lockedBy); // ownership fields are retained, not cleared
    expect(cancelledRow.actualCreditsUsed).toBeNull();
    expect(sdkB.length).toBe(0);
    // The stale in-memory claim is now executed by the REAL worker. It must fail closed at its first durable ownership check: no provider authorization, no SDK call, no publication,
    // no CHARGE, no second RELEASE, the terminal CANCELLED row unchanged, no requeue. (Whether the call resolves or rejects is the worker's existing contract; only the durable outcome is asserted.)
    const providerBefore = await providerTablesSnapshot();
    await worker.runClaimedJob(claimed!).catch(() => undefined);
    expect(sdkB.length).toBe(0);
    expect(await attemptCount(b.job.id)).toBe(0);
    expect(await planCount(b.job.id)).toBe(0);
    expect(await ledgerRows(b.job.id)).toEqual([["RESERVE", Number(frozen(b.job).reserved)], ["RELEASE", Number(frozen(b.job).reserved)]]);
    expect(await balanceOf(b.workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    const afterRow = await jobRow(b.job.id);
    expect(afterRow).toMatchObject({ status: "CANCELLED", errorCode: null, lockedBy: cancelledRow.lockedBy });
    expect(afterRow.completedAt?.getTime()).toBe(cancelledRow.completedAt?.getTime());
    expect(await providerTablesSnapshot()).toEqual(providerBefore); // no authorization, attempt or counter appeared
    expect(await queuedCount()).toBe(0); // not requeued
  }, 30_000);

  it("PG-C6. cancel of QUEUED job A COMPETES with the GENUINE production success of job B in the SAME workspace, both orders: order 1 B's publication transaction holds the shared balance row and A's cancellation (own session) is proven blocked on it; order 2 the cancellation commits first", async () => {
    const svc = makeService();
    const second = newSessionClient(setup.url); clients.push(second);
    const expectPair = async (aJob: GenerationJob, bJob: GenerationJob, ws: string, sdkCalls: unknown[]) => {
      const fa = frozen(aJob);
      expect(await jobRow(aJob.id)).toMatchObject({ status: "CANCELLED", errorCode: null });
      expect(await ledgerRows(aJob.id)).toEqual([["RESERVE", Number(fa.reserved)], ["RELEASE", Number(fa.reserved)]]); // one RESERVE, one FULL RELEASE, no CHARGE
      expect(await attemptCount(aJob.id)).toBe(0);
      expect(await planCount(aJob.id)).toBe(0);
      const want = await expectGenuineSuccess(svc, bJob.id, ws, sdkCalls);
      expect(await balanceOf(ws)).toEqual({ availableCredits: START_CREDITS - Number(want), reservedCredits: 0 }); // no lost update, no duplicate settlement
    };
    const mixedPair = async () => {
      const b = await newJob(); // genuinely claimed (RUNNING), executed by the real worker below
      const owner = (await admin.workspace.findUniqueOrThrow({ where: { id: b.workspaceId } })).ownerId;
      const a = await newJob({ user: { id: owner }, ws: { id: b.workspaceId } }, { queued: true });
      return { a, b, ws: b.workspaceId };
    };

    // ---- order 1
    const p1 = await mixedPair();
    const bodyB = await draftBody(p1.b.scriptId);
    const adminPid = await backendPid(admin);
    const secondPid = await backendPid(second);
    const router = routeTransactionsInOrder([second]);
    let pending: Promise<unknown> | undefined;
    let barrierError: unknown;
    try {
      pending = gensvc.cancelGenerationJob(p1.ws, p1.a.job.id);
      pending.catch(() => undefined);
      await router.arrived(0); // A's ownership reads are done; its transaction is parked, so the hook below never needs the (busy) production connection
      const sdkCalls = await wire(svc, () => ok(bodyB), {
        // Runs INSIDE B's publication transaction AFTER the credit reconciliation took the shared WorkspaceCreditBalance row lock. It returns so that B can commit.
        settleTx: (real) => async (tx, i) => {
          router.open(0);
          try { await waitUntilBlockedBy(secondPid, adminPid, "WorkspaceCreditBalance"); } catch (e) { barrierError = e; throw e; }
          return real(tx, i);
        },
      });
      try { await worker.runClaimedJob(p1.b.job); } finally { router.restore(); await Promise.allSettled([pending]); }
      expect(barrierError).toBeUndefined();
      expect(router.consumed()).toBe(1);
      await expect(pending).resolves.toMatchObject({ status: "cancelled" });
      await expectPair(p1.a.job, p1.b.job, p1.ws, sdkCalls);
    } finally { router.restore(); if (pending) await Promise.allSettled([pending]); }

    // ---- order 2: the cancellation commits first, then B runs through the genuine production path
    const p2 = await mixedPair();
    await gensvc.cancelGenerationJob(p2.ws, p2.a.job.id);
    const bodyB2 = await draftBody(p2.b.scriptId);
    const sdkCalls2 = await wire(svc, () => ok(bodyB2));
    await worker.runClaimedJob(p2.b.job);
    await expectPair(p2.a.job, p2.b.job, p2.ws, sdkCalls2);
  }, 30_000);

  it("PG-C7. cancel of QUEUED job A and stale recovery of job B in the SAME workspace run CONCURRENTLY on two database sessions, each proven blocked BY the holder's backend on the one balance row; EITHER may win (no order is assumed): both settle, exact ledgers, reserved 0 and never negative, available exact; no deadlock", async () => {
    const b = await newJob(); // RUNNING, stale after backdating
    const owner = (await admin.workspace.findUniqueOrThrow({ where: { id: b.workspaceId } })).ownerId;
    const a = await newJob({ user: { id: owner }, ws: { id: b.workspaceId } }, { queued: true });
    const ws = b.workspaceId;
    const sb = await backdate(b.job.id);
    const fa = frozen(a.job), fb = frozen(sb);
    expect((await balanceOf(ws)).reservedCredits).toBe(Number(fa.reserved) + Number(fb.reserved));
    const s1 = newSessionClient(setup.url); clients.push(s1);
    const s2 = newSessionClient(setup.url); clients.push(s2);
    const pid1 = await backendPid(s1); // the cancellation's session (transaction #1)
    const pid2 = await backendPid(s2); // the recovery's session (transaction #2)
    const router = routeTransactionsInOrder([s1, s2]);
    const pend: Promise<unknown>[] = [];
    let cancelP!: Promise<unknown>;
    let recoverP!: Promise<boolean>;
    let holderPid = 0;
    try {
      cancelP = gensvc.cancelGenerationJob(ws, a.job.id);
      cancelP.catch(() => undefined); pend.push(cancelP);
      await router.arrived(0); // the cancellation's ownership reads are done; transaction #1 is parked
      await withOpenSession(
        async (tx) => { holderPid = await pidIn(tx); await tx.$queryRawUnsafe(`SELECT 1 FROM "WorkspaceCreditBalance" WHERE "workspaceId" = '${ws}' FOR UPDATE`); },
        async () => {
          recoverP = worker.recoverStaleRunningJob(sb, staleThreshold()); // transaction #2 (its $transaction call is synchronous)
          recoverP.catch(() => undefined); pend.push(recoverP);
          await router.arrived(1);
          router.openAll();
          await waitUntilBlockedChain([pid1, pid2], holderPid, "WorkspaceCreditBalance"); // both statements wait on the balance row in the same observation; each has a blocking path ending at the holder's backend (either order)
        },
      );
    } finally { router.restore(); await Promise.allSettled(pend); }
    await expect(cancelP).resolves.toMatchObject({ status: "cancelled" });
    expect(await recoverP).toBe(true);
    expect(await ledgerRows(a.job.id)).toEqual([["RESERVE", Number(fa.reserved)], ["RELEASE", Number(fa.reserved)]]);
    expect(await ledgerRows(b.job.id)).toEqual([["RESERVE", Number(fb.reserved)], ["RELEASE", Number(fb.reserved)]]);
    expect(await jobRow(a.job.id)).toMatchObject({ status: "CANCELLED" });
    expect(await jobRow(b.job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(await balanceOf(ws)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  it("PG-C8. DATABASE GUARD (INTENTIONALLY CORRUPTED fixture): another session OWNS the balance row with an uncommitted over-decrement; the cancellation is proven blocked BY that backend, the holder commits, and the guarded UPDATE re-evaluates and refuses: existing 409, job still QUEUED, no RELEASE, reserved never negative. The corruption is repaired (also in `finally` if an assertion or barrier fails) and both jobs cancel normally", async () => {
    const { a, b, ws } = await newQueuedPair();
    const fa = frozen(a.job), fb = frozen(b.job);
    const over = Number(fb.reserved) + Number(fa.reserved) - 1; // leaves reservedCredits = 1 < A's reservation
    const s1 = newSessionClient(setup.url); clients.push(s1);
    const pidS1 = await backendPid(s1);
    const router = routeTransactionsInOrder([s1]);
    const pend: Promise<unknown>[] = [];
    let holderPid = 0;
    let corruption: "none" | "committed" | "repaired" = "none";
    const repair = async () => {
      if (corruption !== "committed") return;
      await admin.$executeRawUnsafe(`UPDATE "WorkspaceCreditBalance" SET "reservedCredits" = "reservedCredits" + ${over} WHERE "workspaceId" = '${ws}'`);
      corruption = "repaired";
    };
    try {
      const cancelA = gensvc.cancelGenerationJob(ws, a.job.id);
      cancelA.catch(() => undefined); pend.push(cancelA);
      await router.arrived(0);
      try {
        await withOpenSession(
          async (tx) => { holderPid = await pidIn(tx); await tx.$executeRawUnsafe(`UPDATE "WorkspaceCreditBalance" SET "reservedCredits" = "reservedCredits" - ${over} WHERE "workspaceId" = '${ws}'`); }, // CORRUPTION: not matched by any ledger entry
          async () => {
            router.open(0);
            await waitUntilBlockedBy(pidS1, holderPid, "WorkspaceCreditBalance");
          },
        );
      } finally { corruption = "committed"; } // the holder commits (or rolls back on failure) when withOpenSession ends
      await Promise.allSettled(pend);
      await expect(pend[0]).rejects.toMatchObject({ status: 409 }); // refused by the guard (the UPDATE matched 0 rows), not by a mocked rejection
      await expectStillQueued(a.job, ws, { availableCredits: START_CREDITS - Number(fa.reserved) - Number(fb.reserved), reservedCredits: 1 });
    } finally {
      router.restore();
      await Promise.allSettled(pend);
      await repair(); // idempotent; guarantees the fixture is never left corrupted
    }
    await gensvc.cancelGenerationJob(ws, a.job.id);
    await gensvc.cancelGenerationJob(ws, b.job.id);
    expect(await balanceOf(ws)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await ledgerRows(a.job.id)).toEqual([["RESERVE", Number(fa.reserved)], ["RELEASE", Number(fa.reserved)]]);
    expect(await ledgerRows(b.job.id)).toEqual([["RESERVE", Number(fb.reserved)], ["RELEASE", Number(fb.reserved)]]);
  });

  it("PG-C9. validation refusal AFTER the terminal write (INTENTIONALLY CORRUPTED fixture: a duplicate RESERVE): the already-executed CANCELLED write is really rolled back - existing 409, job QUEUED, no RELEASE, balance unchanged; after the operator repairs the ledger the same job cancels with exactly one RELEASE", async () => {
    const { job, workspaceId } = await newJob(undefined, { queued: true });
    const fz = frozen(job);
    const dup = await admin.creditLedgerEntry.create({ data: { workspaceId, type: "RESERVE", amount: Number(fz.reserved), jobId: job.id, quoteId: job.quoteId } });
    try {
      const balanceBefore = await balanceOf(workspaceId);
      await expect(gensvc.cancelGenerationJob(workspaceId, job.id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/could not be verified/) });
      expect(await jobRow(job.id)).toMatchObject({ status: "QUEUED", completedAt: null });
      expect(await ledgerRows(job.id)).toEqual([["RESERVE", Number(fz.reserved)], ["RESERVE", Number(fz.reserved)]]); // nothing inferred, nothing repaired
      expect(await balanceOf(workspaceId)).toEqual(balanceBefore);
    } finally { await admin.creditLedgerEntry.deleteMany({ where: { id: dup.id } }); } // operator repair (test-side only); idempotent, so the fixture is never left corrupted
    await gensvc.cancelGenerationJob(workspaceId, job.id);
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------
  // R3-4D.3.C / R3-4D.3.C.1 provider-attempt crash recovery (PG-D3-*). PREPARED, NOT EXECUTED by the implementer (no database was opened). Same discipline as
  // PG-R*: separate sessions, bounded lock-wait barriers, no production hooks. "Crash" below means a SIMULATED interruption: the worker's customer-side FAILURE
  // transaction is made to fail (a fault targeted at exactly that transaction, see injectCustomerFailureFault) AFTER the provider-side settlement committed on the
  // spend service's own session. It is NOT a process kill. An authorization that is ALREADY expired by database time without an invoked call (PG-D3-03, -16) is
  // created by the genuine acquisition path under the test-only fixed clock stamped in the past (source-verified against every constraint, see the report):
  // inFlightUntil is immutable by trigger, and the recovery guard itself always uses the real database clock. Scenarios that need REAL lease expiry (PG-D3-14, -15,
  // -19) use a valid SHORT-TIMING composition (availability input, spend service and transport share the same shortened D/P/M) and wait, with bounded polling of the
  // database clock, for the lease to really expire.
  // ---------------------------------------------------------------------------------------------------------------------------------
  const d3Bindings = () => import("../src/modules/providerSpend/slidePlanSpendBindings");
  async function pastClockService(minutesAgo = 20): Promise<ProviderSpendService> {
    const bindings = await d3Bindings();
    const { createProviderSpendService } = await import("../src/modules/providerSpend/providerSpend.service");
    const client = newSessionClient(setup.url);
    clients.push(client);
    const past = new Date(Date.now() - minutesAgo * 60_000).toISOString().replace("Z", "");
    return createProviderSpendService({ db: client, config: { limits: LIMITS, timings: TIMINGS }, bindings: bindings.SLIDE_PLAN_SPEND_BINDINGS, clock: { kind: "fixed_for_tests", utcIso: () => past } });
  }
  // Short-timing composition. Constraints (all source-verified): D > M and floor(D - age - 1000 ms tolerance) >= D - M (transport computeCallBudget), M,P,D >= 1 ms and
  // staleJobTimeoutMs > D+P+M+preflight (validateProviderSpendConfig), availability and spend service must agree. Required window W = D+P+M = 8 s.
  const SHORT_TIMINGS = { wholeCallDeadlineMs: 4_000, persistenceBudgetMs: 1_000, safetyMarginMs: 3_000, preflightBudgetMs: 20_000, staleJobTimeoutMs: 60_000, lockTimeoutMs: 1_000 };
  const SHORT_TRANSPORT_TIMINGS = { wholeCallDeadlineMs: 4_000, persistenceBudgetMs: 1_000, safetyMarginMs: 3_000 };
  async function withShortTimingAvailability<T>(body: () => Promise<T>): Promise<T> {
    const { APPROVED_SLIDE_PLAN_ENV } = await import("./helpers/slidePlanAvailabilityFixture");
    await installAvailableSlidePlanForTests({
      slidePlanEnv: { ...APPROVED_SLIDE_PLAN_ENV, SLIDE_PLAN_WHOLE_CALL_DEADLINE_MS: "4000", SLIDE_PLAN_PERSISTENCE_BUDGET_MS: "1000", SLIDE_PLAN_SAFETY_MARGIN_MS: "3000", SLIDE_PLAN_PREFLIGHT_BUDGET_MS: "20000" },
      staleJobTimeoutMs: 60_000,
    });
    try { return await body(); } finally { await installAvailableSlidePlanForTests(); } // the approved defaults are ALWAYS restored
  }
  async function shortTimingService(): Promise<ProviderSpendService> {
    const bindings = await d3Bindings();
    const client = newSessionClient(setup.url);
    clients.push(client);
    return bindings.createSlidePlanProviderSpendService({ db: client, config: { limits: LIMITS, timings: SHORT_TIMINGS } });
  }
  /** Bounded polling of the DATABASE clock until the attempt's lease is expired (waiting for expiry is the condition under test, not a substitute for synchronization). */
  async function waitForLeaseExpiry(jobId: string, maxMs = 25_000) {
    const t0 = Date.now();
    for (;;) {
      const r = await qp<{ e: boolean }>(`SELECT ("inFlightUntil" <= date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')) AS e FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`);
      if (r[0]?.e === true) return;
      if (Date.now() - t0 > maxMs) throw new Error("bounded wait: the authorization lease did not expire by database time");
      await sleep(100);
    }
  }
  const leaseValid = async (jobId: string) => (await qp<{ v: boolean }>(`SELECT ("inFlightUntil" > date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')) AS v FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!.v;
  /** Genuine acquisition, then the (real) transport rejects a tampered authorization: the attempt stays SEND_AUTHORIZED and nothing is sent (G7 pattern). */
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
  /** Genuine pre-invocation refusal: the real transport abandons its claim (already-aborted signal) -> NOT_SENT proof -> PROVEN_NOT_SENT. No evidence is fabricated. */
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
  /**
   * Short-timing, GENUINE invocation whose VERDICT PATH is stalled: the real transport runs (real claim, real markInvoked, real sealed pending-verdict evidence), and only AFTER it has
   * returned RESPONSE_PENDING_VERDICT does the wrapper wait on a bounded barrier. This models a worker that is paused between receiving a response and settling it (the only way a
   * response can be settled after a recovery: see the report, the transport itself can never accept a response after its deadline). Settlement results are recorded without altering them.
   */
  function installStalledVerdict(svc: ProviderSpendService, body: string) {
    const sdkCalls: unknown[] = [];
    const settleResults: Array<{ via: string; status: string; state?: string; currentState?: string }> = [];
    const realTransport = createAuthorizedClaudeTransportForTesting({ timings: SHORT_TRANSPORT_TIMINGS, getApiKey: () => "test-key-not-real", deps: { loadSdk: async () => ({ default: class { messages = { create: (b: unknown) => { sdkCalls.push(b); return ok(body); } }; constructor(_: unknown) {} } as never }) } });
    let received!: () => void;
    const responseReceived = new Promise<void>((res) => (received = res));
    let open!: () => void;
    const gate = new Promise<void>((res) => (open = res));
    prod.installSlidePlanProductionDepsForTests({
      spend: {
        acquireSend: recordAcquire(svc.acquireSend),
        settleAttempt: async (i) => { const r = await svc.settleAttempt(i); settleResults.push({ via: "settleAttempt", ...(r as object) } as never); return r; },
        settleAttemptInTransaction: async (tx, i) => { const r = await svc.settleAttemptInTransaction!(tx as never, i); settleResults.push({ via: "inTransaction", ...(r as object) } as never); return r; },
        readAttemptSettlement: svc.readAttemptSettlement,
        readAttemptSettlementLocked: svc.readAttemptSettlementLocked,
      },
      transport: { execute: async (i) => { const r = await realTransport.execute(i); received(); await gate; return r; } },
      cancellationPollMs: 60_000,
    });
    return { sdkCalls, settleResults, responseReceived, release: () => open() };
  }
  /**
   * Fault TARGETED at the worker's customer-side FAILURE transaction and nothing else: only a `generationJob.updateMany` whose data sets FAILED / FAILED_VALIDATION WITHOUT an errorCode
   * (the failure path's fence) is failed. The success fence (SUCCEEDED), stale recovery (it always writes errorCode WORKER_ABANDONED) and every other transaction are untouched, so an
   * unrelated transaction can never consume it. `reached()` proves the intended operation was really hit; `restore()` must be called in a finally.
   */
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
  /**
   * SIMULATED crash between the provider-side settlement (own session, committed) and the customer-side failure settlement. Asserts that the INTENDED fault was reached, that the job
   * is still RUNNING with its original ownership epoch, and (when given) the exact durable attempt state before any recovery.
   */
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
    expect(gotState, gotState === expectedAttemptState ? "" : `expected attempt state ${String(expectedAttemptState)} but found ${String(gotState)} ${await acquireDiag()}`).toBe(expectedAttemptState);
  }
  const d3Snapshot = async (jobId: string, workspaceId: string) => {
    const j = await jobRow(jobId);
    return JSON.stringify({
      job: { status: j.status, lockedBy: j.lockedBy, claimedAt: j.claimedAt, errorCode: j.errorCode, completedAt: j.completedAt, actualCreditsUsed: j.actualCreditsUsed },
      ledger: await ledgerRows(jobId), balance: await balanceOf(workspaceId), plans: await planCount(jobId), provider: await providerTablesSnapshot(),
    });
  };
  const attemptRow = async (jobId: string) => JSON.stringify(await qp(`SELECT to_jsonb(a)::text AS j FROM "ProviderExecutionAttempt" a WHERE "jobId" = '${jobId}'`));
  const counters = async () => JSON.stringify(await qp(`SELECT to_jsonb(c)::text AS j FROM "ProviderSpendCounter" c ORDER BY 1`));
  /** Durable evidence columns that recovery must never change (the whole row is also compared byte for byte by attemptRow). */
  const evidenceOf = async (jobId: string) => (await qp<Record<string, unknown>>(`SELECT "state"::text AS state, "actualProviderCostMicroUsd"::text AS cost, "inputTokens" AS i, "outputTokens" AS o, "cacheCreationInputTokens" AS cc, "cacheReadInputTokens" AS cr, "providerRequestId" AS rid, "errorCategory" AS cat, "httpStatus" AS http, "finishedAt"::text AS fin, "unknownRecordedAt"::text AS unk FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!;
  /** Cleanup for tests that end with a RUNNING job: real expiry of anything still in flight, then recovery (so the final database state is financially clean). */
  async function finishLeftoverJob(jobId: string) {
    await (await expirySweeper(lateClock())).expireInFlightAuthorizations({ limit: 1000 });
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(jobId), lateRecoveryThreshold())).toBe("RECOVERED");
  }
  const releases = async (jobId: string) => (await ledgerRows(jobId)).filter(([t]) => t === "RELEASE").length;
  const charges = async (jobId: string) => (await ledgerRows(jobId)).filter(([t]) => t === "CHARGE").length;

  it("PG-D3-01. recovery without an attempt (SMOKE in addition to PG-R1 + PG-R9, whose bodies together assert: FAILED, ledger exactly [RESERVE, RELEASE], exact balance, no attempt, no plan, provider tables byte-identical, no provider call, no requeue): the same facts through the outcome API", async () => {
    const { job, workspaceId } = await newJob();
    const stale = await backdate(job.id);
    const providerBefore = await providerTablesSnapshot();
    expect(await worker.recoverStaleRunningJobOutcome(stale, staleThreshold())).toBe("RECOVERED");
    expect(await attemptCount(job.id)).toBe(0);
    expect(await charges(job.id)).toBe(0);
    expect(await releases(job.id)).toBe(1);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
  });

  it("PG-D3-02. UNEXPIRED genuine SEND_AUTHORIZED (database-time lease valid) while the recovering process's clock says stale: SKIPPED, nothing durable changes, no new authorization, no publication", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const sdkCalls = installTamperedTransport(svc);
    await interruptBeforeCustomerSettlement(job, "SEND_AUTHORIZED");
    expect(await leaseValid(job.id)).toBe(true);
    const before = await d3Snapshot(job.id, workspaceId);
    const attemptBefore = await attemptRow(job.id);
    const current = await jobRow(job.id);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold())).toBe("SKIPPED"); // application clock: stale; database clock: lease still valid
      expect(errSpy).not.toHaveBeenCalled();
    } finally { errSpy.mockRestore(); }
    expect(await d3Snapshot(job.id, workspaceId)).toBe(before);
    expect(await attemptRow(job.id)).toBe(attemptBefore);
    expect((await jobRow(job.id)).status).toBe("RUNNING");
    expect(await releases(job.id)).toBe(0);
    expect(await charges(job.id)).toBe(0);
    expect(await attemptCount(job.id)).toBe(1);
    expect(sdkCalls.length).toBe(0);
    await finishLeftoverJob(job.id); // once the lease is treated as expired (late sweeper) the job is recoverable under the existing rules
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    expect(await releases(job.id)).toBe(1);
    await parity(svc, job.id);
  });

  it("PG-D3-03. EXPIRED genuine SEND_AUTHORIZED: recovery commits FAILED + one RELEASE and leaves the attempt SEND_AUTHORIZED with counters untouched; the existing expiry maintenance then makes it UNKNOWN_COST with the full ceiling and no customer change", async () => {
    const svc = await pastClockService();
    const { job, workspaceId } = await newJob();
    installTamperedTransport(svc);
    await interruptBeforeCustomerSettlement(job, "SEND_AUTHORIZED");
    expect(await leaseValid(job.id)).toBe(false); // really expired by DATABASE time
    const attemptBefore = await attemptRow(job.id);
    const countersBefore = await counters();
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
    expect(await jobRow(job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await attemptRow(job.id)).toBe(attemptBefore);
    expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
    expect(await counters()).toBe(countersBefore);
    const customerBefore = JSON.stringify([await ledgerRows(job.id), await balanceOf(workspaceId), (await jobRow(job.id)).status]);
    await (await expirySweeper()).expireInFlightAuthorizations({ limit: 1000 }); // real database time
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    expect(await counters()).toBe(countersBefore); // the full unresolved ceiling stays accounted for (the sweep writes no counter)
    expect(JSON.stringify([await ledgerRows(job.id), await balanceOf(workspaceId), (await jobRow(job.id)).status])).toBe(customerBefore);
    await parity(svc, job.id);
  });

  it("PG-D3-04. EXACT COMPARISON SEMANTICS on PostgreSQL with FIXED operands (not a live-clock equality test): the production predicate text is taken from the worker source and executed with fixed lease/evaluation operands; strict '>', millisecond truncation, column type and UTC conversion", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "../src/modules/generation/generation.worker.ts"), "utf8");
    const m = /\(a\."inFlightUntil" > (date_trunc\('milliseconds', clock_timestamp\(\) AT TIME ZONE 'UTC'\))\)/.exec(src);
    expect(m, "the production guard predicate was not found in the worker source").not.toBeNull();
    const evalExpr = m![1]!; // the EXACT production evaluation-time expression
    const fixed = (evalAt: string) => evalExpr.replace("clock_timestamp() AT TIME ZONE 'UTC'", `'${evalAt}'::timestamp`);
    const col = await q1<{ t: string; p: number }>(`SELECT data_type AS t, datetime_precision::int AS p FROM information_schema.columns WHERE table_name = 'ProviderExecutionAttempt' AND column_name = 'inFlightUntil'`);
    expect(col[0]).toEqual({ t: "timestamp without time zone", p: 3 }); // the lease column the production predicate compares
    const unexpired = async (lease: string, evalAt: string) => (await q1<{ u: boolean }>(`SELECT ('${lease}'::timestamp(3) > ${fixed(evalAt)}) AS u`))[0]!.u;
    const L = "2030-01-01 00:00:00.500";
    expect(await unexpired(L, "2030-01-01 00:00:00.499")).toBe(true); // lease later than the evaluation time: unexpired
    expect(await unexpired(L, "2030-01-01 00:00:00.500")).toBe(false); // equal: NOT unexpired (strict)
    expect(await unexpired(L, "2030-01-01 00:00:00.501")).toBe(false); // lease earlier: expired
    expect(await unexpired(L, "2030-01-01 00:00:00.500400")).toBe(false); // 500.4 ms truncates to 500 -> equal -> expired
    expect(await unexpired(L, "2030-01-01 00:00:00.500999")).toBe(false); // truncates to 500 (never rounds up to 501)
    expect(await unexpired(L, "2030-01-01 00:00:00.499999")).toBe(true); // truncates to 499
    expect(await unexpired("2030-01-01 00:00:00.501", "2030-01-01 00:00:00.500999")).toBe(true); // 501 > 500: a sub-millisecond remainder never expires a lease early
    // The production operand itself: type and independence from the session time zone (the real expression, not fixed).
    const tz = await probe.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
      return tx.$queryRawUnsafe<{ ty: string; skew: number }[]>(`SELECT pg_typeof(${evalExpr})::text AS ty, abs(extract(epoch FROM (${evalExpr} - (now() AT TIME ZONE 'UTC'))))::float8 AS skew`);
    });
    expect(tz[0]!.ty).toBe("timestamp without time zone");
    expect(tz[0]!.skew).toBeLessThan(5);
  });

  it("PG-D3-05. existing UNKNOWN_COST (genuine SDK failure) on a RUNNING job after a simulated interruption: recovery FAILS the job with one RELEASE; the attempt, its durable evidence columns and every provider table are unchanged; no second authorization", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const sdkCalls = await wire(svc, () => { throw new Error("socket hang up"); });
    await interruptBeforeCustomerSettlement(job, "UNKNOWN_COST");
    const evidence = await evidenceOf(job.id);
    expect(evidence).toMatchObject({ state: "UNKNOWN_COST", cost: null, i: null, o: null });
    expect(evidence.unk).not.toBeNull(); // unknownRecordedAt is persisted; providerRequestId is NOT written for UNKNOWN_COST (transitionBody)
    const attemptBefore = await attemptRow(job.id);
    const providerBefore = await providerTablesSnapshot();
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
    expect((await jobRow(job.id)).status).toBe("FAILED");
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await evidenceOf(job.id)).toEqual(evidence);
    expect(await attemptRow(job.id)).toBe(attemptBefore);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    expect(await attemptCount(job.id)).toBe(1);
    expect(sdkCalls.length).toBe(1); // only the original call; recovery sent nothing
    await parity(svc, job.id);
  });

  it("PG-D3-06. existing FAILED_KNOWN_COST (genuine rejected response with usage) on a RUNNING job after a simulated interruption: recovery FAILS the job with one RELEASE; known cost, request id, usage, finishedAt, attempt and provider tables unchanged", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const sc = await admin.scriptVersion.findUniqueOrThrow({ where: { id: scriptId } });
    const { invalidSourceDraft } = await import("../src/lib/slides/experiments/mockClaudeResponses");
    const index = buildSentenceIndex(write.buildApprovedScriptInput(sc.id, sc.contentJson as never) as never);
    const sdkCalls = await wire(svc, () => ok(JSON.stringify(invalidSourceDraft(index))));
    await interruptBeforeCustomerSettlement(job, "FAILED_KNOWN_COST");
    const cost = await providerCost(job.id);
    expect(cost > 0n).toBe(true);
    const evidence = await evidenceOf(job.id);
    expect(evidence.rid).toBe("req_pg_1"); // settleAttempt persists the sealed provider request id for known-cost outcomes
    expect(evidence.i).not.toBeNull();
    expect(evidence.o).not.toBeNull();
    expect(evidence.fin).not.toBeNull();
    const attemptBefore = await attemptRow(job.id);
    const providerBefore = await providerTablesSnapshot();
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
    expect((await jobRow(job.id)).status).toBe("FAILED");
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await providerCost(job.id)).toBe(cost);
    expect(await evidenceOf(job.id)).toEqual(evidence);
    expect(await attemptRow(job.id)).toBe(attemptBefore);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    expect(sdkCalls.length).toBe(1);
    expect(await planCount(job.id)).toBe(0);
    await parity(svc, job.id);
  });

  it("PG-D3-07. existing PROVEN_NOT_SENT (genuine ABANDONED claim: the real transport abandons before invocation) on a RUNNING job after a simulated interruption: recovery FAILS the job with one RELEASE; attempt (zero cost, no usage, no request id) and provider tables unchanged; no provider invocation", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const sdkCalls = installAbortedSignalTransport(svc);
    await interruptBeforeCustomerSettlement(job, "PROVEN_NOT_SENT");
    const evidence = await evidenceOf(job.id);
    expect(evidence).toMatchObject({ state: "PROVEN_NOT_SENT", cost: "0", i: null, o: null, rid: null });
    const attemptBefore = await attemptRow(job.id);
    const providerBefore = await providerTablesSnapshot();
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
    expect((await jobRow(job.id)).status).toBe("FAILED");
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await evidenceOf(job.id)).toEqual(evidence);
    expect(await attemptRow(job.id)).toBe(attemptBefore);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    expect(sdkCalls.length).toBe(0);
    await parity(svc, job.id);
  });

  /**
   * INTENTIONALLY CORRUPTED fixture (explicitly NOT a financially valid state): a GENUINE successful job (COMPLETED_KNOWN_COST, plan, CHARGE+RELEASE) is flipped back to RUNNING by direct SQL.
   * The recovery guard must refuse it BEFORE any ledger validation. Every user MUST call `restore()` in a `finally`, so the final clean-state verifier never sees this fixture.
   */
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

  it("PG-D3-08. INCONSISTENT RUNNING job with a COMPLETED_KNOWN_COST attempt (deliberately corrupted fixture): REFUSED with the fixed reason, no job/ledger/balance/attempt/counter change, no new anomaly; fixture restored in a finally", async () => {
    const fx = await inconsistentCompletedJob();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const before = await d3Snapshot(fx.job.id, fx.workspaceId);
      expect(await worker.recoverStaleRunningJobOutcome(await jobRow(fx.job.id), staleThreshold())).toBe("REFUSED");
      expect(await d3Snapshot(fx.job.id, fx.workspaceId)).toBe(before);
      expect(errSpy.mock.calls).toHaveLength(1);
      expect((errSpy.mock.calls[0]![1] as { reason: string }).reason).toBe(worker.COMPLETED_ATTEMPT_ON_RUNNING_JOB_REASON);
      expect(Object.keys(errSpy.mock.calls[0]![1] as object).every((k) => ["jobId", "stage", "reason", "errorName"].includes(k))).toBe(true);
      expect(await releases(fx.job.id)).toBe(1); // the RELEASE of the ORIGINAL genuine success only; recovery added none
      expect((await jobRow(fx.job.id)).status).toBe("RUNNING");
    } finally {
      errSpy.mockRestore();
      await fx.restore();
    }
    expect((await jobRow(fx.job.id)).status).toBe("SUCCEEDED");
    await parity(fx.svc, fx.job.id);
  });

  it("PG-D3-09. acquisition ROLLBACK after every acquisition write (counters reserved, attempt inserted) but before commit: no attempt, counters unchanged, no provider call; the job is then recovered with exactly one RELEASE", async () => {
    const bindings = await d3Bindings();
    const client = newSessionClient(setup.url);
    clients.push(client);
    const svc = bindings.createSlidePlanProviderSpendService({ db: client, config: { limits: LIMITS, timings: TIMINGS } });
    const c = client as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(client);
    let armed = true;
    let rolledBack = false;
    c.$transaction = async (fn: unknown, ...rest: unknown[]) => {
      if (!armed || typeof fn !== "function") return real(fn, ...rest);
      armed = false;
      return real(async (tx: unknown) => { await (fn as (t: unknown) => Promise<unknown>)(tx); rolledBack = true; throw new Error("injected failure after the acquisition writes, before commit"); }, ...rest);
    };
    const { job, workspaceId } = await newJob();
    const countersBefore = await counters();
    const sdkCalls = await wire(svc, () => ok("unused"));
    try { await interruptBeforeCustomerSettlement(job, null); } finally { c.$transaction = real; }
    expect(rolledBack).toBe(true); // the acquisition callback ran to its end (every write executed) and was then rolled back
    expect(await attemptCount(job.id)).toBe(0);
    expect(await counters()).toBe(countersBefore);
    expect(sdkCalls.length).toBe(0);
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
    expect(await releases(job.id)).toBe(1);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await attemptCount(job.id)).toBe(0);
    expect(await counters()).toBe(countersBefore);
  });

  it("PG-D3-10. RECOVERY WINS before acquisition (recovery holds the job row after all its writes; acquisition PROVEN blocked on that row by pg_blocking_pids): recovery commits FAILED + one RELEASE, acquisition is then denied - no attempt, no provider call", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const sdkCalls = await wire(svc, () => ok("unused"));
    const current = await jobRow(job.id);
    const recoveryClient = newSessionClient(setup.url);
    clients.push(recoveryClient);
    const recoveryPid = await backendPid(recoveryClient);
    let open!: () => void;
    const gate = new Promise<void>((res) => (open = res));
    let held!: () => void;
    const recoveryHolds = new Promise<void>((res) => (held = res));
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let armed = true;
    // the recovery's transaction is routed to a DEDICATED session (known backend pid) and held open after its callback; the acquisition is not routed
    c.$transaction = async (fn: unknown, ...rest: unknown[]) => {
      if (!armed || typeof fn !== "function") return real(fn, ...rest);
      armed = false;
      return (recoveryClient as unknown as typeof c).$transaction(async (tx: unknown) => { const r = await (fn as (t: unknown) => Promise<unknown>)(tx); held(); await gate; return r; }, ...rest);
    };
    let recovery: Promise<string> | undefined;
    let run: Promise<unknown> | undefined;
    try {
      recovery = worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold());
      recovery.catch(() => undefined);
      await Promise.race([recoveryHolds, recovery]);
      run = worker.runClaimedJob(current);
      run.catch(() => undefined);
      await waitUntilBlockedByAny(recoveryPid, "GenerationJob"); // some backend running a GenerationJob statement is waiting for a lock HELD BY the recovery's backend
    } finally {
      open();
      c.$transaction = real;
      await Promise.allSettled([recovery, run]); // barrier released first; settled here so a failed assertion cannot leave either running into the audit and the client disposal
    }
    expect(await recovery).toBe("RECOVERED");
    await Promise.allSettled([run]);
    expect((await jobRow(job.id)).status).toBe("FAILED");
    expect(await attemptCount(job.id)).toBe(0);
    expect(sdkCalls.length).toBe(0);
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
  });

  /** Bounded barrier: some backend (other than the probe) whose statement mentions `queryLike` is waiting for a lock that backend `holderPid` holds (pg_blocking_pids). */
  async function waitUntilBlockedByAny(holderPid: number, queryLike: string, maxMs = 2_500) {
    const t0 = Date.now();
    for (;;) {
      const r = await qp<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%${queryLike}%' AND pid <> pg_backend_pid() AND ${holderPid} = ANY(pg_blocking_pids(pid))`);
      if (r[0]!.n > 0) return;
      if (Date.now() - t0 > maxMs) throw new Error(`barrier timeout: no backend running "${queryLike}" is waiting for a lock held by backend ${holderPid}`);
      await sleep(25);
    }
  }

  it("PG-D3-11. ACQUISITION WINS before recovery (acquisition holds the job row with the attempt inserted but uncommitted; the recovery's fenced UPDATE is PROVEN waiting on THAT backend; acquisition then commits): recovery OBSERVES the committed attempt and returns SKIPPED - job RUNNING, reservation intact, no RELEASE, one authorization", async () => {
    const bindings = await d3Bindings();
    const client = newSessionClient(setup.url);
    clients.push(client);
    const acquisitionPid = await backendPid(client); // the acquisition's session (one pooled connection per client)
    const svc = bindings.createSlidePlanProviderSpendService({ db: client, config: { limits: LIMITS, timings: TIMINGS } });
    const c = client as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(client);
    let holdOnce = true;
    let openAcq!: () => void;
    const acqGate = new Promise<void>((res) => (openAcq = res));
    let acqHeld!: () => void;
    const acquisitionHolds = new Promise<void>((res) => (acqHeld = res));
    c.$transaction = async (fn: unknown, ...rest: unknown[]) => {
      if (!holdOnce || typeof fn !== "function") return real(fn, ...rest);
      holdOnce = false;
      return real(async (tx: unknown) => { const r = await (fn as (t: unknown) => Promise<unknown>)(tx); acqHeld(); await acqGate; return r; }, ...rest);
    };
    const { job, workspaceId } = await newJob();
    let failSdk!: () => void;
    const sdkPending = new Promise<unknown>((_, rej) => (failSdk = () => rej(new Error("socket hang up"))));
    sdkPending.catch(() => undefined); // never an unhandled rejection if the SDK was not reached
    const sdkCalls = await wire(svc, () => sdkPending);
    const current = await jobRow(job.id);
    let run: Promise<unknown> | undefined;
    let recovery: Promise<string> | undefined;
    try {
      run = worker.runClaimedJob(current);
      run.catch(() => undefined);
      await Promise.race([acquisitionHolds, run]); // the acquisition callback finished: the attempt is INSERTED (uncommitted) and the job row is locked by the acquisition backend
      expect(await attemptCount(job.id)).toBe(0); // uncommitted: invisible to every other session
      recovery = worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold());
      recovery.catch(() => undefined);
      await waitUntilBlockedByAny(acquisitionPid, "GenerationJob"); // PostgreSQL itself reports the recovery's UPDATE waiting for a lock held by the ACQUISITION backend
      openAcq(); // acquisition commits the SEND_AUTHORIZED attempt; the waiting recovery then obtains the lock
      expect(await recovery).toBe("SKIPPED"); // proves statement-level visibility of the attempt committed while the recovery waited
      expect((await jobRow(job.id)).status).toBe("RUNNING");
      expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
      expect(await releases(job.id)).toBe(0);
      expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS - Number(frozen(current).reserved), reservedCredits: Number(frozen(current).reserved) });
      expect(await attemptCount(job.id)).toBe(1);
    } finally {
      openAcq();
      c.$transaction = real;
      failSdk(); // the genuine in-flight call fails: UNKNOWN_COST, then the worker's own failure settlement releases the reservation exactly once
      await Promise.allSettled([run, recovery]); // settled here (after every barrier is released) so a failed assertion cannot leave either running into the audit and the client disposal
    }
    await Promise.allSettled([run]);
    expect(sdkCalls.length).toBe(1);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    await parity(svc, job.id);
  });

  it("PG-D3-12. COMPETING recoveries on two REAL sessions, proven concurrent (the first recovery holds the job row after all its writes; the second recovery's fenced UPDATE is PROVEN waiting on THAT backend by pg_blocking_pids; then the first commits) for a job with an existing UNKNOWN_COST attempt: exactly one RECOVERED, one SKIPPED, exactly one RELEASE, no CHARGE, attempt and provider tables unchanged, no new attempt", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    await wire(svc, () => { throw new Error("socket hang up"); });
    await interruptBeforeCustomerSettlement(job, "UNKNOWN_COST");
    const current = await jobRow(job.id);
    const attemptBefore = await attemptRow(job.id);
    const providerBefore = await providerTablesSnapshot();
    const holderClient = newSessionClient(setup.url);
    const waiterClient = newSessionClient(setup.url);
    clients.push(holderClient, waiterClient);
    const holderPid = await backendPid(holderClient);
    let open!: () => void;
    const gate = new Promise<void>((res) => (open = res));
    let held!: () => void;
    const firstHolds = new Promise<void>((res) => (held = res));
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let calls = 0;
    // Deterministic routing: the 1st recovery transaction runs on the holder session and is held open after its callback (every write executed, nothing committed);
    // the 2nd runs on the waiter session. Each transaction is started only after the previous barrier, so the order is not a race.
    c.$transaction = (fn: unknown, ...rest: unknown[]) => {
      calls += 1;
      if (calls === 1 && typeof fn === "function") return (holderClient as unknown as typeof c).$transaction(async (tx: unknown) => { const r = await (fn as (t: unknown) => Promise<unknown>)(tx); held(); await gate; return r; }, ...rest);
      if (calls === 2) return (waiterClient as unknown as typeof c).$transaction(fn, ...rest);
      return real(fn, ...rest);
    };
    let first: Promise<string> | undefined;
    let second: Promise<string> | undefined;
    try {
      first = worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold());
      first.catch(() => undefined);
      await Promise.race([firstHolds, first]);
      expect(calls).toBe(1);
      second = worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold());
      second.catch(() => undefined);
      await waitUntilBlockedByAny(holderPid, "GenerationJob"); // PostgreSQL itself reports the second recovery waiting for a lock held by the FIRST recovery's backend
      expect(calls).toBe(2);
      expect((await jobRow(job.id)).status).toBe("RUNNING"); // nothing of the first recovery is visible yet
    } finally {
      open();
      c.$transaction = real;
      await Promise.allSettled([first, second]); // settled here so a failed assertion cannot leave either recovery running into the audit and the client disposal
    }
    const results = [await first!, await second!];
    expect(results).toEqual(["RECOVERED", "SKIPPED"]); // the waiter re-evaluated its fence against the committed FAILED row
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await attemptRow(job.id)).toBe(attemptBefore);
    expect(await providerTablesSnapshot()).toEqual(providerBefore);
    expect(await attemptCount(job.id)).toBe(1);
  });

  it("PG-D3-13. recovery ROLLBACK with an existing attempt (fault at the RELEASE insert, after the terminal write): job RUNNING, reservation outstanding, attempt and provider tables unchanged; a normal retry of the LOCAL recovery commits exactly one RELEASE (no provider retry)", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob();
    const sdkCalls = await wire(svc, () => { throw new Error("socket hang up"); });
    await interruptBeforeCustomerSettlement(job, "UNKNOWN_COST");
    const current = await jobRow(job.id);
    const before = await d3Snapshot(job.id, workspaceId);
    const restore = injectTxFault("creditLedgerEntry", "create"); // no other transaction runs between this arm and the recovery call below
    try { await expect(worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold())).rejects.toThrow("injected test fault"); } finally { restore(); }
    expect(await d3Snapshot(job.id, workspaceId)).toBe(before);
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
    expect(await releases(job.id)).toBe(1);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(sdkCalls.length).toBe(1);
    await parity(svc, job.id);
  });

  /** Real lease expiry in the short-timing composition, shared by PG-D3-14 and PG-D3-15. Returns after the recovery committed; the verdict path is still stalled. */
  async function lateVerdictAfterRecovery(sweepBeforeResume: boolean) {
    return withShortTimingAvailability(async () => {
      const svc = await shortTimingService();
      const { job, scriptId, workspaceId } = await newJob();
      const body = await draftBody(scriptId);
      const stall = installStalledVerdict(svc, body);
      const run = worker.runClaimedJob(job);
      run.catch(() => undefined);
      try {
        await Promise.race([stall.responseReceived, run]); // a genuine response was received: the claim is INVOKED, the pending evidence is sealed
        expect(stall.sdkCalls.length).toBe(1);
        expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
        expect(await leaseValid(job.id)).toBe(true);
        // recovery cannot take the job while the lease is valid (the AD2 guard), even though the application clock says stale
        expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("SKIPPED");
        await waitForLeaseExpiry(job.id); // REAL database-time expiry
        const attemptAtRecovery = await attemptRow(job.id);
        expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
        expect(await attemptRow(job.id)).toBe(attemptAtRecovery); // recovery did not touch the attempt
        expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED");
        if (sweepBeforeResume) {
          await (await expirySweeper()).expireInFlightAuthorizations({ limit: 1000 }); // actual expiry maintenance, real database time
          expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
        }
        expect(await releases(job.id)).toBe(1);
      } finally {
        stall.release(); // ALWAYS: the stalled worker resumes (bounded: its own budgets apply)
        await Promise.allSettled([run]); // settled here so a failed assertion cannot leave the worker running into the audit and the client disposal
      }
      return { svc, job, workspaceId, stall };
    });
  }

  it("PG-D3-14. LATE VERDICT after REAL recovery, attempt still SEND_AUTHORIZED (genuine invocation, real database-time lease expiry, short-timing composition): the stalled worker resumes, publishes nothing, charges nothing, and the attempt settles FAILED_KNOWN_COST with the persisted cost/usage/request id", async () => {
    const { svc, job, workspaceId, stall } = await lateVerdictAfterRecovery(false);
    expect(stall.sdkCalls.length).toBe(1); // exactly ONE provider invocation
    expect((await jobRow(job.id)).status).toBe("FAILED");
    expect((await jobRow(job.id)).errorCode).toBe(worker.WORKER_ABANDONED_ERROR_CODE);
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await planCount(job.id)).toBe(0);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("FAILED_KNOWN_COST");
    const ev = await evidenceOf(job.id);
    expect(ev.rid).toBe("req_pg_1");
    expect(ev.i).not.toBeNull();
    expect(await providerCost(job.id) > 0n).toBe(true);
    expect(stall.settleResults.some((r) => r.status === "APPLIED" && r.state === "FAILED_KNOWN_COST")).toBe(true);
    expect((await jobRow(job.id)).status).not.toBe("QUEUED");
    await parity(svc, job.id);
  }, 120_000);

  it("PG-D3-15. LATE VERDICT after REAL recovery AND the real expiry sweep (attempt UNKNOWN_COST): the existing settlement is NOT_APPLIED, the attempt stays UNKNOWN_COST with its ceiling, nothing is published or charged, no reconciliation, one invocation", async () => {
    const { svc, job, workspaceId, stall } = await lateVerdictAfterRecovery(true);
    expect(stall.sdkCalls.length).toBe(1);
    expect((await jobRow(job.id)).status).toBe("FAILED");
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await planCount(job.id)).toBe(0);
    expect(await attemptCount(job.id)).toBe(1);
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    const ev = await evidenceOf(job.id);
    expect(ev).toMatchObject({ cost: null, i: null, o: null, rid: null, cat: "in-flight-expired" }); // the sweeper's marker; the late evidence was NOT applied
    expect(stall.settleResults.some((r) => r.status === "APPLIED")).toBe(false);
    expect(stall.settleResults.some((r) => r.status === "NOT_APPLIED" && r.currentState === "UNKNOWN_COST")).toBe(true); // the actual settlement outcome, observed at the port
    expect(await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}' AND "reconciliationSource" IS NOT NULL`)).toEqual([{ n: 0 }]); // no reconciliation
    await parity(svc, job.id);
  }, 120_000);

  it("PG-D3-14b. a provider response that arrives AFTER the transport deadline never reaches settlement (source-derived: the deadline is shorter than the lease): the attempt is UNKNOWN_COST from the DEADLINE, strictly before the lease expires, and releasing the held SDK response afterwards changes nothing", async () => {
    await withShortTimingAvailability(async () => {
      const svc = await shortTimingService();
      const { job, workspaceId } = await newJob();
      let releaseSdk!: (v: unknown) => void;
      const held = new Promise<unknown>((res) => (releaseSdk = res));
      const sdkCalls: unknown[] = [];
      const realTransport = createAuthorizedClaudeTransportForTesting({ timings: SHORT_TRANSPORT_TIMINGS, getApiKey: () => "test-key-not-real", deps: { loadSdk: async () => ({ default: class { messages = { create: (b: unknown) => { sdkCalls.push(b); return held; } }; constructor(_: unknown) {} } as never }) } });
      prod.installSlidePlanProductionDepsForTests({ spend: { acquireSend: recordAcquire(svc.acquireSend), settleAttempt: svc.settleAttempt, settleAttemptInTransaction: svc.settleAttemptInTransaction, readAttemptSettlement: svc.readAttemptSettlement, readAttemptSettlementLocked: svc.readAttemptSettlementLocked }, transport: realTransport, cancellationPollMs: 60_000 });
      try {
        await worker.runClaimedJob(job); // the transport deadline (about 3 s) fires: ambiguous outcome, UNKNOWN_COST, worker failure path
        expect(sdkCalls.length).toBe(1);
        expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
        expect(await leaseValid(job.id)).toBe(true); // settled while the lease was STILL valid: the deadline precedes the lease end by P + M
        const before = await attemptRow(job.id);
        releaseSdk(ok("late"));
        await sleep(300); // the held promise settles; there is nothing to wait FOR (a negative control): the attempt row must be byte-identical afterwards
        expect(await attemptRow(job.id)).toBe(before);
        expect(await releases(job.id)).toBe(1);
        expect(await charges(job.id)).toBe(0);
        expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
        await parity(svc, job.id);
      } finally { releaseSdk(ok("late")); prod.clearSlidePlanProductionDepsForTests(); }
    });
  }, 120_000);

  it("PG-D3-16a. recovery versus expiry maintenance, SEQUENTIAL: expiry first then recovery - the attempt is UNKNOWN_COST, recovery still releases once and never touches the attempt or counters (recovery first then expiry is PG-D3-03)", async () => {
    const svc = await pastClockService();
    const { job, workspaceId } = await newJob();
    installTamperedTransport(svc);
    await interruptBeforeCustomerSettlement(job, "SEND_AUTHORIZED");
    await (await expirySweeper()).expireInFlightAuthorizations({ limit: 1000 }); // real database time: the past-stamped lease is expired
    expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
    const attemptBefore = await attemptRow(job.id);
    const countersBefore = await counters();
    expect(await worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold())).toBe("RECOVERED");
    expect(await releases(job.id)).toBe(1);
    expect(await charges(job.id)).toBe(0);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await attemptRow(job.id)).toBe(attemptBefore);
    expect(await counters()).toBe(countersBefore);
    await parity(svc, job.id);
  });

  it("PG-D3-16b. recovery versus expiry maintenance, CONCURRENT (genuine operations, both orders, deterministic holds): while the REAL expiry transaction holds the attempt row (UNKNOWN_COST written, uncommitted) the recovery completes WITHOUT waiting; and while the recovery transaction holds the job row the expiry completes WITHOUT waiting; one RELEASE each, no deadlock, no lost counter update, attempts retained", async () => {
    const { createProviderSpendExpiryService } = await import("../src/modules/providerSpend/providerSpend.service");
    const withPausedExpiry = async () => {
      const client = newSessionClient(setup.url);
      clients.push(client);
      const c = client as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
      const real = c.$transaction.bind(client);
      let open!: () => void;
      const gate = new Promise<void>((res) => (open = res));
      let held!: () => void;
      const holds = new Promise<void>((res) => (held = res));
      c.$transaction = async (fn: unknown, ...rest: unknown[]) => real(async (tx: unknown) => { const r = await (fn as (t: unknown) => Promise<unknown>)(tx); held(); await gate; return r; }, ...rest);
      return { svc: createProviderSpendExpiryService({ db: client, lockTimeoutMs: 1_000 }), holds, open, restore: () => { c.$transaction = real; } };
    };
    const bounded = async <T>(p: Promise<T>, what: string, ms = 4_000): Promise<T> => {
      let t: ReturnType<typeof setTimeout> | undefined;
      try { return await Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`bounded wait: ${what} did not finish (would indicate blocking)`)), ms); })]); } finally { if (t) clearTimeout(t); }
    };
    // Order 1: expiry transaction OPEN (holds the attempt row), recovery runs and finishes.
    {
      const svc = await pastClockService();
      const { job, workspaceId } = await newJob();
      installTamperedTransport(svc);
      await interruptBeforeCustomerSettlement(job, "SEND_AUTHORIZED");
      const countersBefore = await counters();
      const exp = await withPausedExpiry();
      let expiring: Promise<unknown> | undefined;
      try {
        expiring = exp.svc.expireInFlightAuthorizations({ limit: 1000 });
        expiring.catch(() => undefined);
        await bounded(Promise.race([exp.holds, expiring]), "the expiry transaction body");
        expect(await bounded(worker.recoverStaleRunningJobOutcome(await jobRow(job.id), lateRecoveryThreshold()), "recovery while expiry holds the attempt row")).toBe("RECOVERED");
        expect(await stateOf(job.id)).toBe("SEND_AUTHORIZED"); // the expiry's write is still uncommitted
      } finally { exp.open(); exp.restore(); if (expiring) await Promise.allSettled([expiring]); }
      await expiring;
      expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
      expect(await releases(job.id)).toBe(1);
      expect(await charges(job.id)).toBe(0);
      expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
      expect(await counters()).toBe(countersBefore);
      expect(await attemptCount(job.id)).toBe(1);
      await parity(svc, job.id);
    }
    // Order 2: recovery transaction OPEN (holds the job row, FAILED + RELEASE written, uncommitted), expiry runs and finishes, then recovery commits.
    {
      const svc = await pastClockService();
      const { job, workspaceId } = await newJob();
      installTamperedTransport(svc);
      await interruptBeforeCustomerSettlement(job, "SEND_AUTHORIZED");
      const current = await jobRow(job.id);
      const countersBefore = await counters();
      let open!: () => void;
      const gate = new Promise<void>((res) => (open = res));
      let held!: () => void;
      const recoveryHolds = new Promise<void>((res) => (held = res));
      const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
      const real = c.$transaction.bind(admin);
      let armed = true;
      c.$transaction = async (fn: unknown, ...rest: unknown[]) => {
        if (!armed || typeof fn !== "function") return real(fn, ...rest);
        armed = false;
        return real(async (tx: unknown) => { const r = await (fn as (t: unknown) => Promise<unknown>)(tx); held(); await gate; return r; }, ...rest);
      };
      let recovery: Promise<string> | undefined;
      let sweeping: ReturnType<ProviderSpendService["expireInFlightAuthorizations"]> | undefined; // explicit reference: `bounded` does not cancel the underlying operation
      try {
        recovery = worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold());
        recovery.catch(() => undefined);
        await bounded(Promise.race([recoveryHolds, recovery]), "the recovery transaction body");
        sweeping = (await expirySweeper()).expireInFlightAuthorizations({ limit: 1000 });
        sweeping.catch(() => undefined);
        const swept = await bounded(sweeping, "expiry while recovery holds the job row");
        // OBSERVE ONLY THROUGH THE INDEPENDENT PROBE SESSION: `admin` is the recovery's client and its single pooled connection is occupied by the held transaction, so any
        // admin-backed read here would wait for that connection until the held transaction times out (the circular wait fixed in R3-4D.3.D.3).
        const att = await qp<{ id: string; state: string }>(`SELECT "id", "state" FROM "ProviderExecutionAttempt" WHERE "jobId" = '${job.id}'`);
        expect(att.length).toBe(1);
        expect(swept.expiredAttemptIds, "the expiry result must contain THIS job's attempt id").toContain(att[0]!.id);
        expect(att[0]!.state).toBe("UNKNOWN_COST");
        const jobStatus = await qp<{ status: string }>(`SELECT "status"::text AS status FROM "GenerationJob" WHERE "id" = '${job.id}'`);
        expect(jobStatus[0]?.status).toBe("RUNNING"); // the recovery is still uncommitted (READ COMMITTED: the probe sees the last committed row)
      } finally {
        open(); // release the barrier first, then restore the wrapper, then settle the started promise (never leave the held transaction or the promise dangling)
        c.$transaction = real;
        await Promise.allSettled([recovery, sweeping]); // both started operations settle here (undefined entries are tolerated)
      }
      expect(await recovery).toBe("RECOVERED");
      expect(await releases(job.id)).toBe(1);
      expect(await charges(job.id)).toBe(0);
      expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
      expect(await counters()).toBe(countersBefore);
      expect(await attemptCount(job.id)).toBe(1);
      await parity(svc, job.id);
    }
  }, 120_000);

  /** Runs EVERY cleanup in reverse order even if one fails, then rethrows the first failure (a failed repair must never leave the remaining fixtures unrestored). */
  async function runCleanups(fns: Array<() => Promise<void>>) {
    const errors: unknown[] = [];
    for (const fn of [...fns].reverse()) { try { await fn(); } catch (e) { errors.push(e); } }
    if (errors.length) throw errors[0];
  }
  /**
   * FAIL-CLOSED precondition for the tests that run a GLOBAL sweep (PG-D3-17, -18a, -18b): a stale RUNNING job that does not belong to the test (for example the intentionally
   * outstanding G6a/G6b fixtures of the earlier part of this file, if the run has lasted longer than the 10-minute stale timeout) would be legitimately recovered by the sweep and
   * would change the suite's expected outstanding reservations. The test then refuses to run instead of altering another test's fixture.
   */
  async function expectNoForeignStaleRunning(ownIds: string[]) {
    const own = ownIds.length ? ownIds.map((i) => `'${i}'`).join(",") : "''";
    const rows = await q1<{ id: string }>(`SELECT "id" FROM "GenerationJob" WHERE "status" = 'RUNNING' AND "claimedAt" < now() - interval '9 minutes' AND "id" NOT IN (${own})`);
    expect(rows.map((r) => r.id), "a foreign stale RUNNING job exists: a global sweep would recover it and change the expected outstanding reservations; run PG-D3 sooner after the earlier tests or on a fresh database").toEqual([]);
  }

  it("PG-D3-17. the ACTUAL worker.pollOnce ordering (recovery, then expiry maintenance) on a database proven to hold NO QUEUED job: an expired-lease job is recovered and then its attempt becomes UNKNOWN_COST; an unexpired-lease job is skipped and untouched; a plain stale job is recovered; no job is claimed and no provider call is made", async () => {
    const queued = await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "GenerationJob" WHERE "status" = 'QUEUED'`);
    // FAIL CLOSED: pollOnce would claim and run ANY QUEUED job of this dedicated database. The suite owns the database, so this must be 0; if it is not, nothing is run.
    expect(queued[0]!.n, "PG-D3-17 refuses to run: a QUEUED job exists that pollOnce would claim").toBe(0);
    const past = await pastClockService();
    const live = makeService();
    const a = await newJob(); // expired lease
    const sdkA = installTamperedTransport(past);
    await interruptBeforeCustomerSettlement(a.job, "SEND_AUTHORIZED");
    const b = await newJob(); // unexpired lease
    const sdkB = installTamperedTransport(live);
    await interruptBeforeCustomerSettlement(b.job, "SEND_AUTHORIZED");
    const c = await newJob(); // no attempt
    await backdate(a.job.id); await backdate(b.job.id); await backdate(c.job.id);
    const bBefore = await attemptRow(b.job.id);
    await expectNoForeignStaleRunning([a.job.id, b.job.id, c.job.id]);
    expect((await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "GenerationJob" WHERE "status" = 'QUEUED'`))[0]!.n).toBe(0); // still none immediately before the call
    prod.clearSlidePlanProductionDepsForTests(); // production deps absent: any accidentally claimed slide-plan job could not reach a provider
    worker.installSpendMaintenancePort(await expirySweeper());
    let claimedAndRan: boolean;
    try {
      claimedAndRan = await worker.pollOnce("pg-d3-poll");
    } finally { worker.installSpendMaintenancePort(undefined); }
    expect(claimedAndRan).toBe(false); // no QUEUED job was claimed or run
    expect((await jobRow(a.job.id)).status).toBe("FAILED");
    expect(await stateOf(a.job.id)).toBe("UNKNOWN_COST");
    expect((await jobRow(b.job.id)).status).toBe("RUNNING");
    expect(await attemptRow(b.job.id)).toBe(bBefore);
    expect(await releases(b.job.id)).toBe(0);
    expect((await jobRow(c.job.id)).status).toBe("FAILED");
    expect(sdkA.length + sdkB.length).toBe(0);
    await finishLeftoverJob(b.job.id);
  }, 60_000);

  it("PG-D3-18a. sweep: a stale job with an unexpired authorization (SKIPPED) and an inconsistent COMPLETED job (REFUSED) do not prevent two other stale jobs from being recovered; every fixture is restored in a finally", async () => {
    const live = makeService();
    const cleanup: Array<() => Promise<void>> = [];
    try {
      // Capacity: maxConcurrentSends = 2 counts SEND_AUTHORIZED attempts with an unexpired lease of the same stage. The genuine success inside inconsistentCompletedJob() therefore runs
      // FIRST (0 in flight); only afterwards the one unexpired authorization is created (1 in flight, below the cap). Each acquisition is asserted by its state before continuing.
      const x = await inconsistentCompletedJob();
      cleanup.push(() => x.restore());
      const s = await newJob();
      installTamperedTransport(live);
      await interruptBeforeCustomerSettlement(s.job, "SEND_AUTHORIZED");
      cleanup.push(() => finishLeftoverJob(s.job.id));
      await backdate(s.job.id);
      const r1 = await newJob();
      const r2 = await newJob();
      await backdate(r1.job.id); await backdate(r2.job.id);
      await expectNoForeignStaleRunning([s.job.id, x.job.id, r1.job.id, r2.job.id]);
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try { await worker.recoverStaleRunningJobs(); } finally { errSpy.mockRestore(); }
      expect((await jobRow(r1.job.id)).status).toBe("FAILED");
      expect((await jobRow(r2.job.id)).status).toBe("FAILED");
      expect((await jobRow(s.job.id)).status).toBe("RUNNING");
      expect((await jobRow(x.job.id)).status).toBe("RUNNING");
      expect(await releases(s.job.id)).toBe(0);
    } finally {
      await runCleanups(cleanup);
    }
  }, 60_000);

  it("PG-D3-18b. CROSS-BATCH fairness (bounded fixture: 22 stale candidates AHEAD of one eligible job, more than one 20-row candidate page): 2 unexpired authorizations (SKIPPED), 1 inconsistent COMPLETED job and 19 corrupted-reservation jobs (REFUSED) never starve the eligible job; nothing is repaired or inferred; every fixture is repaired in a finally", async () => {
    worker.resetStaleRecoveryDiagnosticThrottleForTests();
    const live = makeService();
    const cleanup: Array<() => Promise<void>> = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const ahead: string[] = [];
      // Capacity (maxConcurrentSends = 2 counts SEND_AUTHORIZED attempts with an unexpired lease of the stage): the genuine success inside inconsistentCompletedJob() runs FIRST
      // (0 in flight); the two unexpired authorizations follow (1, then 2 in flight; the second acquisition sees 1 < 2). A third acquisition would be denied by IN_FLIGHT_CAP, so none is made.
      const x = await inconsistentCompletedJob();
      await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "claimedAt" = now() - interval '59 minutes' WHERE "id" = '${x.job.id}'`);
      cleanup.push(() => x.restore());
      ahead.push(x.job.id);
      for (let i = 0; i < 2; i += 1) {
        const s = await newJob();
        installTamperedTransport(live);
        await interruptBeforeCustomerSettlement(s.job, "SEND_AUTHORIZED");
        await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "claimedAt" = now() - interval '${60 + i} minutes' WHERE "id" = '${s.job.id}'`);
        ahead.push(s.job.id);
        cleanup.push(() => finishLeftoverJob(s.job.id));
      }
      const bad: Array<{ id: string; dupId: string; reserved: number }> = [];
      for (let i = 0; i < 19; i += 1) {
        const b = await newJob();
        await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "claimedAt" = now() - interval '${40 + i} minutes' WHERE "id" = '${b.job.id}'`);
        const row = await jobRow(b.job.id);
        const reserved = Number(frozen(row).reserved);
        const dup = await admin.creditLedgerEntry.create({ data: { workspaceId: b.workspaceId, type: "RESERVE", amount: reserved, jobId: b.job.id, quoteId: row.quoteId } });
        bad.push({ id: b.job.id, dupId: dup.id, reserved });
        ahead.push(b.job.id);
        cleanup.push(async () => {
          await admin.creditLedgerEntry.deleteMany({ where: { id: dup.id } }); // operator repair (test side)
          expect(await worker.recoverStaleRunningJobOutcome(await jobRow(b.job.id), staleThreshold())).toBe("RECOVERED");
        });
      }
      expect(ahead.length).toBe(22);
      const eligible = await newJob();
      await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "claimedAt" = now() - interval '15 minutes', "startedAt" = now() - interval '15 minutes' WHERE "id" = '${eligible.job.id}'`);
      const before = await Promise.all(ahead.map(async (id) => JSON.stringify([(await jobRow(id)).status, await ledgerRows(id), await attemptRow(id)])));
      await expectNoForeignStaleRunning([...ahead, eligible.job.id]);
      await worker.recoverStaleRunningJobs(); // ONE sweep: page 1 holds 20 of the 22 candidates ahead; the eligible job sits beyond the batch boundary
      expect((await jobRow(eligible.job.id)).status).toBe("FAILED");
      expect(await releases(eligible.job.id)).toBe(1);
      const after = await Promise.all(ahead.map(async (id) => JSON.stringify([(await jobRow(id)).status, await ledgerRows(id), await attemptRow(id)])));
      expect(after).toEqual(before); // skipped and refused jobs are byte-identical: nothing repaired, nothing inferred, nothing released
      for (const id of ahead) expect((await jobRow(id)).status).toBe("RUNNING");
    } finally {
      errSpy.mockRestore();
      await runCleanups(cleanup);
    }
  }, 180_000);

  it("PG-D3-19. the real sequence on PostgreSQL (short-timing composition, real database-time expiry): recovery SKIPPED while the lease is valid; after REAL expiry recovery succeeds once; a repeat performs no mutation and every durable record is byte-identical", async () => {
    await withShortTimingAvailability(async () => {
      const svc = await shortTimingService();
      const { job, workspaceId } = await newJob();
      installTamperedTransport(svc, SHORT_TRANSPORT_TIMINGS);
      await interruptBeforeCustomerSettlement(job, "SEND_AUTHORIZED");
      const current = await jobRow(job.id);
      expect(await leaseValid(job.id)).toBe(true);
      const before = await d3Snapshot(job.id, workspaceId);
      expect(await worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold())).toBe("SKIPPED");
      expect(await d3Snapshot(job.id, workspaceId)).toBe(before);
      await waitForLeaseExpiry(job.id);
      const attemptBefore = await attemptRow(job.id);
      expect(await worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold())).toBe("RECOVERED");
      expect(await attemptRow(job.id)).toBe(attemptBefore);
      const after = await d3Snapshot(job.id, workspaceId);
      expect(await worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold())).toBe("SKIPPED"); // fence count 0
      expect(await d3Snapshot(job.id, workspaceId)).toBe(after);
      expect(await releases(job.id)).toBe(1);
      expect(await charges(job.id)).toBe(0);
      await (await expirySweeper()).expireInFlightAuthorizations({ limit: 1000 }); // leave no in-flight attempt behind
      expect(await stateOf(job.id)).toBe("UNKNOWN_COST");
      await parity(svc, job.id);
    });
  }, 120_000);

  it("PG-D3-19b. repeated recovery of an already-expired attempt (past-stamped lease): the first commits once; a repeat performs nothing (SKIPPED, fence count 0) and every durable record is byte-identical", async () => {
    const svc = await pastClockService();
    const { job, workspaceId } = await newJob();
    installTamperedTransport(svc);
    await interruptBeforeCustomerSettlement(job, "SEND_AUTHORIZED");
    const current = await jobRow(job.id);
    expect(await worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold())).toBe("RECOVERED");
    const after = await d3Snapshot(job.id, workspaceId);
    expect(await worker.recoverStaleRunningJobOutcome(current, lateRecoveryThreshold())).toBe("SKIPPED");
    expect(await d3Snapshot(job.id, workspaceId)).toBe(after);
    expect(await releases(job.id)).toBe(1);
    await (await expirySweeper()).expireInFlightAuthorizations({ limit: 1000 }); // leave no in-flight attempt behind
  });

  it("PG-D3-20. publication / settlement atomicity (EXISTING bodies re-read: G1 SUCCEEDED+COMPLETED+one plan; G4 ambiguous commit, one SDK call, one plan, one attempt; G5 and PG-D rollback -> FAILED_VALIDATION, FAILED_KNOWN_COST, no plan, no second send, exact RESERVE+RELEASE, balance restored; G11 tentative-accept rollback -> no plan, FAILED_KNOWN_COST, credit total unchanged; PG-D2 CHARGE written then rolled back; PG-E exact CHARGE/RELEASE). ADDED here (missing): after a publication-transaction failure NO COMPLETED_KNOWN_COST attempt exists on a job that is not SUCCEEDED", async () => {
    const svc = makeService();
    const { job, scriptId, workspaceId } = await newJob();
    const body = await draftBody(scriptId);
    const sdkCalls = await wire(svc, () => ok(body), { settleTx: (real) => async (tx, i) => { const r = await real(tx, i); if ((r as { state?: string }).state === "COMPLETED_KNOWN_COST") throw new Error("failure after the tentative ACCEPTED settlement"); return r; } });
    await worker.runClaimedJob(job).catch(() => undefined);
    const row = await jobRow(job.id);
    expect(row.status).not.toBe("SUCCEEDED");
    expect(row.status).not.toBe("RUNNING");
    const gotKnown = await stateOf(job.id);
    expect(gotKnown, gotKnown === "FAILED_KNOWN_COST" ? "" : `expected FAILED_KNOWN_COST but found ${String(gotKnown)} ${await acquireDiag()}`).toBe("FAILED_KNOWN_COST");
    expect(await planCount(job.id)).toBe(0);
    expect(await charges(job.id)).toBe(0);
    expect(await releases(job.id)).toBe(1);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(sdkCalls.length).toBe(1);
    await worker.runClaimedJob(job).catch(() => undefined); // a repeat cannot send again
    expect(sdkCalls.length).toBe(1);
    const bad = await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderExecutionAttempt" a JOIN "GenerationJob" j ON j."id" = a."jobId" WHERE a."state" = 'COMPLETED_KNOWN_COST' AND j."status" <> 'SUCCEEDED'`);
    expect(bad[0]!.n).toBe(0); // no durable completed attempt on a non-SUCCEEDED job (and every corrupted fixture of this block was restored)
    await parity(svc, job.id);
  });

  // ---- R3-4D.4 (PG-D4-01 .. PG-D4-07), reconciled in R3-4D.4.C.2 to the approved mapping. PREPARED, NOT RUN: written as source only; they run in the project's validation, against the fresh dedicated database. ------------
  // (PG-D4-02 lives in slidePlanExecution.postgres.integration.test.ts because it needs the OFFLINE runtime; PG-D4-08 is the adapted offline success test in that same file.)
  // Every case here ends TERMINAL (never an unresolved attempt), creates ZERO provider execution attempts and ZERO provider-spend rows, makes ZERO SDK calls and settles the customer
  // reservation exactly (RESERVE then one full RELEASE, no CHARGE). Frozen records are rewritten with the test's own `admin` session to SIMULATE a corrupted or historical record; production code never does this.
  // The provider-side comparison is the WHOLE `Provider%` table snapshot taken before and after: this file's tests run sequentially against one dedicated database, so any difference is attributable to the test under way.
  type Frozen = Record<string, unknown>;
  async function rewriteFrozen(jobId: string, edit: { job?: (s: Frozen) => Frozen; quote?: (s: Frozen) => Frozen }) {
    const j = await admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
    if (edit.job) await admin.generationJob.update({ where: { id: jobId }, data: { inputSnapshot: edit.job(j.inputSnapshot as Frozen) as never } });
    if (edit.quote) {
      const q = await admin.generationQuote.findUniqueOrThrow({ where: { id: j.quoteId! } });
      await admin.generationQuote.update({ where: { id: q.id }, data: { costDriversJson: edit.quote(q.costDriversJson as Frozen) as never } });
    }
    return admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
  }
  const V1 = "r3-4a-slide-plan-job-snapshot-1";
  const V2 = "r3-4a-slide-plan-job-snapshot-2";
  /** A genuine historical V1 record: the version literal is V1 AND the V2-only `executionMode` field is REMOVED (not a V2 snapshot with a missing mode). */
  const asV1 = (s: Frozen): Frozen => { const c = { ...s, snapshotVersion: V1 }; delete c.executionMode; return c; };
  const withMode = (mode: unknown) => (s: Frozen): Frozen => ({ ...s, executionMode: mode });
  const withoutMode = (s: Frozen): Frozen => { const c = { ...s }; delete c.executionMode; return c; };
  const bothRecords = async (jobId: string) => {
    const j = await admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
    const q = await admin.generationQuote.findUniqueOrThrow({ where: { id: j.quoteId! } });
    return { job: j.inputSnapshot as Frozen, quote: q.costDriversJson as Frozen, quoteId: q.id };
  };
  /** The REAL pure admission over the two persisted records (never a re-implementation). */
  const admissionOf = async (jobId: string) => {
    const mod = await import("../src/modules/generation/slidePlanSnapshot");
    const r = await bothRecords(jobId);
    return mod.admitSlidePlanSnapshots(r.job, r.quote);
  };
  type DenialBaseline = { reserved: number; provider: Record<string, string>; jobCount: number; attempt: number };
  /** Captured BEFORE any corruption: the exact customer state of a freshly created job (RESERVE only) and the whole provider-side state. */
  async function denialBaseline(job: GenerationJob, workspaceId: string): Promise<DenialBaseline> {
    const reserved = Number(frozen(job).reserved);
    expect(await ledgerRows(job.id)).toEqual([["RESERVE", reserved]]);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS - reserved, reservedCredits: reserved });
    return { reserved, provider: await providerTablesSnapshot(), jobCount: await admin.generationJob.count({ where: { courseId: job.courseId } }), attempt: job.attempt };
  }
  /** Shared terminal assertions of every denial: exact customer settlement, nothing provider-side, nothing sent, nothing published, nothing requeued. */
  async function expectDeniedBeforeAnySend(jobId: string, expected: { status: string; errorCode: string }, ctx: { sdkCalls: unknown[]; workspaceId: string; base: DenialBaseline }) {
    const row = await jobRow(jobId);
    expect(row).toMatchObject(expected);
    expect(row.completedAt).not.toBeNull();
    expect(row.attempt).toBe(ctx.base.attempt); // never re-attempted
    expect(ctx.sdkCalls.length).toBe(0);
    expect(await attemptCount(jobId)).toBe(0);
    expect(await planCount(jobId)).toBe(0);
    expect(await ledgerRows(jobId)).toEqual([["RESERVE", ctx.base.reserved], ["RELEASE", ctx.base.reserved]]); // exact amounts, no CHARGE, no duplicate row
    expect(await balanceOf(ctx.workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await providerTablesSnapshot()).toEqual(ctx.base.provider); // no attempt, counter or send-gate change (values, not row counts)
    expect(await admin.generationJob.count({ where: { courseId: row.courseId } })).toBe(ctx.base.jobCount); // no additional job
    expect(await admin.generationJob.count({ where: { courseId: row.courseId, status: "QUEUED" } })).toBe(0); // no requeue
  }
  /** The job is created QUEUED, `prepare` (test-only record rewrite) runs while it is still QUEUED, then the REAL `worker.claimNextJob` claims it. Nothing else may be QUEUED (the same assumption the sweep tests already make). */
  async function queuedThenClaimedByWorker(prepare?: (jobId: string) => Promise<void>) {
    const made = await newJob(undefined, { queued: true });
    const base = await denialBaseline(made.job, made.workspaceId);
    if (prepare) await prepare(made.job.id);
    expect(await queuedCount(), "the claim path requires exactly this one QUEUED job").toBe(1);
    const claimed = await worker.claimNextJob(`pg-d4-${run}-${++seq}`);
    expect(claimed?.id).toBe(made.job.id);
    return { ...made, base, claimed: claimed! };
  }
  /** After the REAL claim the pair is still exactly what `prepare` made it; an eligible production pair is asserted by the caller through admissionOf. */
  const denialCase = async (prepare: ((jobId: string) => Promise<void>) | undefined, expected: { status: string; errorCode: string }, withProductionDeps: boolean) => {
    const svc = makeService();
    const made = await queuedThenClaimedByWorker(prepare);
    const sdkCalls = withProductionDeps ? await wire(svc, async () => ok(await draftBody(made.scriptId))) : [];
    await worker.runClaimedJob(made.claimed);
    await expectDeniedBeforeAnySend(made.job.id, expected, { sdkCalls, workspaceId: made.workspaceId, base: made.base });
    return made;
  };

  it("PG-D4-01. a valid V2 production-required job with production execution UNAVAILABLE (no production dependencies, no offline runtime), claimed by the REAL claimNextJob: FAILED / SLIDE_PLAN_EXECUTION_UNAVAILABLE, exact RESERVE+RELEASE, no provider-side change", async () => {
    // no wire(): beforeEach cleared the production dependencies, and this suite never installs the offline runtime
    const made = await queuedThenClaimedByWorker(async (jobId) => {
      const r = await bothRecords(jobId);
      expect(r.job.snapshotVersion).toBe(V2);
      expect(r.job.executionMode).toBe("production");
      expect(r.quote.snapshotVersion).toBe(V2);
      expect(r.quote.executionMode).toBe("production");
      expect(await admissionOf(jobId)).toMatchObject({ kind: "eligible", mode: "production" }); // a VALID pair: the refusal below is availability, not an invalid snapshot
    });
    expect(acquisitionLog).toEqual([]); // no acquisition port exists to be reached; with no SDK double installed an SDK call is structurally impossible, so zero SDK calls is shown by the zero attempts and the unchanged provider tables
    await worker.runClaimedJob(made.claimed);
    await expectDeniedBeforeAnySend(made.job.id, { status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" }, { sdkCalls: [], workspaceId: made.workspaceId, base: made.base });
  });

  it("PG-D4-03. a valid historical V1 QUEUED job and quote (executionMode REMOVED, legitimate reservation) is claimed by the REAL claimNextJob and never sent, even with production execution available: FAILED / SLIDE_PLAN_EXECUTION_UNAVAILABLE, full release, no new V1 authorization", async () => {
    const made = await denialCase(async (jobId) => {
      await rewriteFrozen(jobId, { job: asV1, quote: asV1 });
      const r = await bothRecords(jobId);
      expect(r.job.snapshotVersion).toBe(V1);
      expect("executionMode" in r.job).toBe(false);
      expect("executionMode" in r.quote).toBe(false);
      expect(await admissionOf(jobId)).toEqual({ kind: "legacy_v1" }); // valid V1 on BOTH sides, consistently linked
    }, { status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" }, true);
    expect(await attemptCount(made.job.id)).toBe(0);
  });

  // PG-D4-04 (a..i): the quote/job snapshot is INCONSISTENT or malformed: FAILED_VALIDATION / SLIDE_PLAN_SNAPSHOT_INVALID, never legacy, never sent. Each subcase is its own registration so one failure names the exact subcase.
  const d404: { id: string; what: string; edit: { job?: (s: Frozen) => Frozen; quote?: (s: Frozen) => Frozen } }[] = [
    { id: "a", what: "V1 job / V2 quote", edit: { job: asV1 } },
    { id: "b", what: "V2 job / V1 quote", edit: { quote: asV1 } },
    { id: "c", what: "production job / offline_test quote", edit: { quote: withMode("offline_test") } },
    { id: "d", what: "offline_test job / production quote", edit: { job: withMode("offline_test") } },
    { id: "e", what: "V2 job with a MISSING mode", edit: { job: withoutMode } },
    { id: "f", what: "V2 job with a NULL mode", edit: { job: withMode(null) } },
    { id: "g", what: "V2 job with an UNKNOWN mode", edit: { job: withMode("mock") } },
    { id: "h", what: "V2 quote with an UNKNOWN mode", edit: { quote: withMode("mock") } },
    { id: "i", what: "V2 quote with a NULL mode", edit: { quote: withMode(null) } },
  ];
  for (const c of d404) {
    it(`PG-D4-04${c.id}. ${c.what} is invalid, never legacy and never sent: FAILED_VALIDATION / SLIDE_PLAN_SNAPSHOT_INVALID, exact RESERVE+RELEASE, no provider-side change`, async () => {
      const made = await denialCase(async (jobId) => {
        await rewriteFrozen(jobId, c.edit);
        expect((await admissionOf(jobId)).kind).toBe("invalid");
      }, { status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID" }, true);
      expect(await attemptCount(made.job.id)).toBe(0);
    });
  }

  // PG-D4-05 (a..l): INDEPENDENT Tier 2. The REAL provider-spend service's acquireSend is called DIRECTLY (not through the worker admission and not through the pure deriver). The legitimate authorization is derived from the
  // still-valid rows FIRST, then the specific corruption is applied, so the denial can only come from the snapshot boundary inside acquireSend (job lock, ownership, attempt-existence and the quote row all remain valid).
  // The quote-snapshot cell is NOT NULL in the schema, so "missing quote snapshot" is the JSON null literal (the only representable form); a SQL NULL is impossible by schema. The job snapshot column IS nullable, so a SQL NULL is covered.
  const sqlNullQuoteJson = async (quoteId: string) => { await admin.$executeRawUnsafe(`UPDATE "GenerationQuote" SET "costDriversJson" = 'null'::jsonb WHERE "id" = '${quoteId}'`); };
  const sqlNullJobSnapshot = async (jobId: string) => { await admin.$executeRawUnsafe(`UPDATE "GenerationJob" SET "inputSnapshot" = NULL WHERE "id" = '${jobId}'`); };
  const UNAVAILABLE = { status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" };
  const INVALID = { status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID" };
  const d405: { id: string; what: string; corrupt: (jobId: string, quoteId: string) => Promise<void>; finish: { status: string; errorCode: string } }[] = [
    { id: "a", what: "a valid V1 job/quote pair", corrupt: async (j) => { await rewriteFrozen(j, { job: asV1, quote: asV1 }); }, finish: UNAVAILABLE },
    { id: "b", what: "a valid V2 offline_test pair", corrupt: async (j) => { await rewriteFrozen(j, { job: withMode("offline_test"), quote: withMode("offline_test") }); }, finish: UNAVAILABLE },
    { id: "c", what: "a production job with an offline_test quote", corrupt: async (j) => { await rewriteFrozen(j, { quote: withMode("offline_test") }); }, finish: INVALID },
    { id: "d", what: "an offline_test job with a production quote", corrupt: async (j) => { await rewriteFrozen(j, { job: withMode("offline_test") }); }, finish: INVALID },
    { id: "e", what: "a V1 job with a V2 quote", corrupt: async (j) => { await rewriteFrozen(j, { job: asV1 }); }, finish: INVALID },
    { id: "f", what: "a V2 job with a V1 quote", corrupt: async (j) => { await rewriteFrozen(j, { quote: asV1 }); }, finish: INVALID },
    { id: "g", what: "a V2 job with a MISSING mode", corrupt: async (j) => { await rewriteFrozen(j, { job: withoutMode }); }, finish: INVALID },
    { id: "h", what: "a V2 job with a NULL mode", corrupt: async (j) => { await rewriteFrozen(j, { job: withMode(null) }); }, finish: INVALID },
    { id: "i", what: "a V2 job with an UNKNOWN mode", corrupt: async (j) => { await rewriteFrozen(j, { job: withMode("mock") }); }, finish: INVALID },
    { id: "j", what: "a V2 quote with an UNKNOWN mode", corrupt: async (j) => { await rewriteFrozen(j, { quote: withMode("mock") }); }, finish: INVALID },
    { id: "k", what: "a quote whose snapshot is the JSON null literal (the representable form of a missing quote snapshot)", corrupt: async (_j, q) => { await sqlNullQuoteJson(q); }, finish: INVALID },
    { id: "l", what: "a job whose snapshot is SQL NULL", corrupt: async (j) => { await sqlNullJobSnapshot(j); }, finish: INVALID },
  ];
  for (const c of d405) {
    it(`PG-D4-05${c.id}. Tier 2: the REAL acquireSend denies ${c.what} at the snapshot boundary (AUTHORIZATION_MISMATCH, fields ["snapshot"], non-retryable), before the send gate, every counter and the attempt; the job is then finished through the real worker`, async () => {
      const svc = makeService();
      const { job, scriptId, workspaceId } = await newJob();
      const bindings = await import("../src/modules/providerSpend/slidePlanSpendBindings");
      const j = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
      const q = await admin.generationQuote.findUniqueOrThrow({ where: { id: j.quoteId! } });
      const authorization = bindings.deriveSlidePlanSendBindings({ job: j, quote: q } as never)!;
      expect(authorization, "the pair is a valid production V2 pair at derivation time").not.toBeNull();
      expect(await admissionOf(job.id)).toMatchObject({ kind: "eligible", mode: "production" });
      const base = await denialBaseline(j, workspaceId);
      await c.corrupt(job.id, q.id); // ownership (RUNNING, lockedBy, claimedAt), quote linkage and the reservation stay valid
      const r = await svc.acquireSend({ jobId: job.id, ownership: { workerId: j.lockedBy!, claimedAt: j.claimedAt! }, authorization });
      expect(r).toEqual({ status: "DENIED", code: "AUTHORIZATION_MISMATCH", retryable: false, detail: { fields: ["snapshot"] } }); // the real denied-result contract: no ticket, no attempt
      expect(Object.keys(r).sort()).toEqual(["code", "detail", "retryable", "status"]);
      expect(await attemptCount(job.id)).toBe(0);
      expect(await providerTablesSnapshot()).toEqual(base.provider); // counters and the send gate: values compared, not row counts
      expect(await ledgerRows(job.id)).toEqual([["RESERVE", base.reserved]]); // the reservation is intact after the denial
      // legitimate terminal workflow: the REAL worker (admission refuses; it never reaches acquisition again)
      const sdkCalls = await wire(svc, async () => ok(await draftBody(scriptId)));
      await worker.runClaimedJob(await jobRow(job.id));
      await expectDeniedBeforeAnySend(job.id, c.finish, { sdkCalls, workspaceId, base });
    });
  }

  /**
   * Fault injection for the FAILURE-settlement transaction. Wraps the NEXT callback transaction on the test-owned (== production singleton) client: the callback runs against a tx whose
   * write methods are RECORDED after they have really executed on PostgreSQL, then, once the whole callback has returned, an error is thrown BEFORE the commit (the commit is never issued,
   * so everything rolls back). Unlike `commitThenThrowOnce`, which throws AFTER the commit and therefore proves nothing about rollback, this one throws before it.
   */
  function failAfterCallbackRecordingWritesOnce(): { restore: () => void; writes: string[] } {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    const writes: string[] = [];
    let armed = true;
    const WRITE_METHODS = new Set(["create", "update", "updateMany", "upsert", "delete", "deleteMany"]);
    c.$transaction = async (fn: unknown, ...rest: unknown[]) => {
      if (!armed || typeof fn !== "function") return real(fn, ...rest);
      armed = false;
      return real(async (tx: Record<string, unknown>) => {
        const recorded = new Proxy(tx, {
          get: (t, prop) => {
            const v = (t as Record<string | symbol, unknown>)[prop];
            if (typeof v === "function") return (v as (...x: unknown[]) => unknown).bind(t);
            if (typeof prop !== "string" || v === null || typeof v !== "object") return v;
            return new Proxy(v as object, {
              get: (d, m) => {
                const f = (d as Record<string | symbol, unknown>)[m];
                if (typeof f !== "function") return f;
                return async (...a: unknown[]) => {
                  const out = await (f as (...x: unknown[]) => unknown).apply(d, a);
                  if (typeof m === "string" && WRITE_METHODS.has(m)) writes.push(`${prop}.${m}`);
                  return out;
                };
              },
            });
          },
        });
        await (fn as (t: unknown) => Promise<unknown>)(recorded);
        throw new Error("injected failure after every write, before commit");
      }, ...rest);
    };
    return { restore: () => { c.$transaction = real; }, writes };
  }

  it("PG-D4-06. atomic FAILURE settlement: a controlled error AFTER the fenced terminal write, the RELEASE insert and the balance move (before commit) rolls EVERYTHING back (job still RUNNING, RESERVE only, balance untouched); legitimate stale recovery then releases exactly once (FAILED / WORKER_ABANDONED), repeats release nothing", async () => {
    const made = await queuedThenClaimedByWorker(); // a valid V2 production job; no production dependencies, so it fails BEFORE any provider authorization
    const { job, workspaceId, base } = made;
    const before = { ledger: await ledgerRows(job.id), balance: await balanceOf(workspaceId) };
    expect(before.ledger).toEqual([["RESERVE", base.reserved]]);
    const fault = failAfterCallbackRecordingWritesOnce();
    try {
      await expect(worker.runClaimedJob(made.claimed)).rejects.toThrow("injected failure after every write, before commit");
    } finally {
      fault.restore();
    }
    // the intended writes REALLY executed inside the transaction before the injected error, in the worker's own order (fence, RELEASE insert, balance move, final job update)
    expect(fault.writes).toEqual(["generationJob.updateMany", "creditLedgerEntry.create", "workspaceCreditBalance.update", "generationJob.update"]);
    // durable state after the rollback
    expect(await jobRow(job.id)).toMatchObject({ status: "RUNNING", errorCode: null, completedAt: null });
    expect(await ledgerRows(job.id)).toEqual(before.ledger); // the original RESERVE only: no RELEASE, no CHARGE
    expect(await balanceOf(workspaceId)).toEqual(before.balance); // available and reserved exactly as before the transaction
    expect(await attemptCount(job.id)).toBe(0);
    expect(await planCount(job.id)).toBe(0);
    expect(await providerTablesSnapshot()).toEqual(base.provider); // no attempt, counter or gate mutation (no SDK double exists: production execution was unavailable)
    // legitimate stale recovery (the existing test-only timestamp preparation makes the claim old)
    const stale = await backdate(job.id);
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(true);
    const recovered = { ledger: [["RESERVE", base.reserved], ["RELEASE", base.reserved]], balance: { availableCredits: START_CREDITS, reservedCredits: 0 } };
    expect(await jobRow(job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(await ledgerRows(job.id)).toEqual(recovered.ledger); // exactly one full RELEASE, no CHARGE
    expect(await balanceOf(workspaceId)).toEqual(recovered.balance);
    expect(await attemptCount(job.id)).toBe(0);
    expect(await planCount(job.id)).toBe(0);
    expect(await providerTablesSnapshot()).toEqual(base.provider);
    // running recovery again, through the same entry point and through the sweep, changes nothing
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(false);
    await worker.recoverStaleRunningJobs();
    expect(await ledgerRows(job.id)).toEqual(recovered.ledger);
    expect(await balanceOf(workspaceId)).toEqual(recovered.balance);
    expect(await jobRow(job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE, attempt: base.attempt });
    expect(await admin.generationJob.count({ where: { courseId: job.courseId } })).toBe(base.jobCount); // no requeue, no new job
  });

  it("PG-D4-07a. historical V1 STALE RECOVERY: a RUNNING job with valid V1 records (and no attempt) is recovered exactly as before: FAILED / WORKER_ABANDONED, one full RELEASE, no CHARGE, exact balance, no provider-side change; a repeat releases nothing more", async () => {
    const { job, workspaceId } = await newJob();
    const base = await denialBaseline(job, workspaceId);
    await rewriteFrozen(job.id, { job: asV1, quote: asV1 });
    expect(await admissionOf(job.id)).toEqual({ kind: "legacy_v1" });
    const stale = await backdate(job.id);
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(true);
    const expectedLedger = [["RESERVE", base.reserved], ["RELEASE", base.reserved]];
    expect(await jobRow(job.id)).toMatchObject({ status: "FAILED", errorCode: worker.WORKER_ABANDONED_ERROR_CODE });
    expect(await ledgerRows(job.id)).toEqual(expectedLedger);
    expect(await balanceOf(workspaceId)).toEqual({ availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(await attemptCount(job.id)).toBe(0);
    expect(await planCount(job.id)).toBe(0);
    expect(await providerTablesSnapshot()).toEqual(base.provider); // no new authorization, attempt or counter
    expect(await worker.recoverStaleRunningJob(stale, staleThreshold())).toBe(false);
    await worker.recoverStaleRunningJobs();
    expect(await ledgerRows(job.id)).toEqual(expectedLedger); // no double release
    expect(await admin.generationJob.count({ where: { courseId: job.courseId, status: "QUEUED" } })).toBe(0);
  });

  it("PG-D4-07b. historical V1 atomic QUEUED CANCELLATION: a QUEUED job with valid V1 records is cancelled exactly as before: CANCELLED, one full RELEASE, no CHARGE, exact balance, no SDK call, no provider-side change; a repeat is the existing 409 and releases nothing more", async () => {
    const svc = makeService();
    const { job, workspaceId } = await newJob(undefined, { queued: true });
    const base = await denialBaseline(job, workspaceId);
    await rewriteFrozen(job.id, { job: asV1, quote: asV1 });
    expect(await admissionOf(job.id)).toEqual({ kind: "legacy_v1" });
    const sdkCalls = await wire(svc, () => { throw new Error("no provider call may happen during cancellation"); });
    const out = await gensvc.cancelGenerationJob(workspaceId, job.id);
    expect(out).toMatchObject({ id: job.id, status: "cancelled" });
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
    expect(sdkCalls.length).toBe(0);
    expect(await providerTablesSnapshot()).toEqual(base.provider);
    await expect(gensvc.cancelGenerationJob(workspaceId, job.id)).rejects.toMatchObject({ status: 409, message: "Job has already finished and cannot be cancelled" });
    await expectCancelledAndReleased(job, workspaceId, { availableCredits: START_CREDITS, reservedCredits: 0 });
  });
});

export type _Unused = ProviderSendBindings;
