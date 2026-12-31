import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  createProviderSpendService,
  ProviderSpendInternalError,
  type AcquireSendResult,
  type ProviderSendBindings,
  type ProviderSpendAnomaly,
  type ProviderSpendService,
} from "../src/modules/providerSpend/providerSpend.service";
import { takeSealedEvidenceRegistrar, type SealedKnownCostEvidence } from "../src/modules/providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing, priceUsageWithFrozenPricing, buildFrozenTokenPricing, PG_BIGINT_MAX } from "../src/modules/providerSpend/providerSpend.pricing";
// NOTE: `slidePlanSpendBindings` is imported DYNAMICALLY in beforeAll. It statically reaches `src/lib/prisma` (through
// slidePlanExecution), and that module creates the production Prisma singleton from the DEFAULT DATABASE_URL the moment it is first
// evaluated. A static import here would bind every real R3-4A service call to the application database instead of the dedicated one.
type SpendBindings = typeof import("../src/modules/providerSpend/slidePlanSpendBindings");
import { FIX } from "./slideRealPlannerHelpers";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";

/**
 * A4-R3-4C.2.2. REAL-POSTGRES, MULTI-SESSION, PRODUCTION-EQUIVALENT tests of the atomic provider spend service.
 *
 * OPT-IN and DEDICATED: it COMMITS fixtures, so it runs only against a database named provider_spend_r<N>_test[_suffix]
 * (shared guard, `checkDedicatedProviderSpendDbUrl`); `slideplan_r3_test` and every other database are refused. The database
 * must be FRESH for the run (dedicated) with the full migration history applied. Nothing here creates or drops a database.
 *
 * PRODUCTION-EQUIVALENT: the REAL stage "slide_plan", the REAL slide-plan binding (`SLIDE_PLAN_SPEND_BINDINGS`: server-derived
 * provider, model, execution mode and frozen pricing, fixed send gate), jobs and quotes created through the real R3-4A service
 * (credit reservation included) with real approved-script fixtures, and the production composition for the database-clock tests.
 * Only the clock (fixed, NODE_ENV=test only) is injected for the deterministic midnight/month scenarios.
 *
 * ISOLATION INSIDE ONE RUN (attempts can never be deleted, nothing is truncated, no trigger is disabled):
 *  - each test uses its own UTC month (fixed far-future clock), so counters never collide; the two database-clock tests run FIRST
 *    (before any far-future authorisation exists) and release everything they authorise;
 *  - each test releases (PROVEN_NOT_SENT with an ABANDONED claim) or deliberately resolves every authorisation it creates;
 *    UNKNOWN_COST exposure that a test leaves on purpose is registered and is NEVER silently released;
 *  - the sweeper is database-wide by design: tests that call it do so only after earlier tests resolved theirs.
 * Expected residue is derived from the scenarios (see afterAll): zero SEND_AUTHORIZED, UNKNOWN_COST only the registered ones.
 *
 * Timing-sensitive tests are marked TIMING-SENSITIVE (17). Everything else synchronises on lock/state barriers.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("A4-R3-4C.2", setup);
const BASE_YEAR = 3000 + Math.floor(Math.random() * 5000);
const BASE_TIMINGS = { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000, preflightBudgetMs: 30_000, staleJobTimeoutMs: 600_000, lockTimeoutMs: 1_000 };
const USAGE = { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 200, cache_read_input_tokens: 300 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Tenant { userId: string; wsId: string; courseId: string; outlineId: string }
interface RJ { jobId: string; tenant: Tenant; lessonId: string; own: { workerId: string; claimedAt: Date }; auth: ProviderSendBindings }
type Tx = Prisma.TransactionClient;

describe.skipIf(!setup.enabled)("A4-R3-4C.2.2 atomic provider spend service (real Postgres, multi-session, production-equivalent)", () => {
  const clients: PrismaClient[] = [];
  let admin: PrismaClient;
  let gensvc: typeof import("../src/modules/generation/generation.service");
  // Assigned in beforeAll, AFTER the production Prisma singleton has been routed to the dedicated database.
  let SLIDE_PLAN_SEND_GATE_KEY: SpendBindings["SLIDE_PLAN_SEND_GATE_KEY"];
  let SLIDE_PLAN_SPEND_BINDINGS: SpendBindings["SLIDE_PLAN_SPEND_BINDINGS"];
  let createSlidePlanProviderSpendService: SpendBindings["createSlidePlanProviderSpendService"];
  let deriveSlidePlanSendBindings: SpendBindings["deriveSlidePlanSendBindings"];
  /** True only when beforeAll completed. A setup failure must not produce misleading secondary invariant failures. */
  let initialized = false;
  const run = randomUUID().slice(0, 8);
  let seq = 0;
  let c = 0n; // the real slide-plan ceiling (micro-USD) of the fixture lesson
  const anomalies: ProviderSpendAnomaly[] = [];
  const intentionalUnknown = new Set<string>();

  // ---- clock: one UTC month per test ------------------------------------------------------------------------------
  let slot = 0;
  let nowIso = "";
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  function startTest(day = 10, time = "10:00:00.000") {
    slot++;
    const y = BASE_YEAR + Math.floor(slot / 12);
    const m = (slot % 12) + 1;
    nowIso = `${pad(y, 4)}-${pad(m)}-${pad(day)}T${time}`;
    return { monthKey: `${pad(y, 4)}-${pad(m)}`, day: `${pad(y, 4)}-${pad(m)}-${pad(day)}` };
  }
  const setNow = (iso: string) => (nowIso = iso);
  const claimedBefore = (ms = 5_000) => new Date(Date.parse(`${nowIso}Z`) - ms);

  // ---- limits in multiples of the real ceiling c ------------------------------------------------------------------
  const half = (n: bigint) => (c * n) / 2n; // n half-ceilings
  function limits(over: Partial<{ perJob: bigint; global: bigint; userDaily: bigint; userMonthly: bigint; failed: bigint; cap: number }> = {}) {
    return {
      perJobCeilingMicroUsd: over.perJob ?? c,
      globalDailyMicroUsd: over.global ?? c * 1000n,
      userDailyMicroUsd: over.userDaily ?? c * 500n,
      userMonthlyMicroUsd: over.userMonthly ?? c * 800n,
      globalDailyFailedCostMicroUsd: over.failed ?? c * 400n,
      maxConcurrentSends: over.cap ?? 50,
    };
  }
  /** Wrappers around the injected `db` dependency (test-only; the production composition cannot receive them). */
  function wrapTransaction(db: PrismaClient, around: (tx: Tx) => Promise<Tx> | Tx, counter?: { n: number }): PrismaClient {
    return new Proxy(db, {
      get(t, p) {
        if (p === "$transaction")
          return (fn: (tx: Tx) => Promise<unknown>, opts?: unknown) => {
            if (counter) counter.n++;
            return (t.$transaction as (f: (tx: Tx) => Promise<unknown>, o?: unknown) => Promise<unknown>).call(t, async (tx) => fn(await around(tx)), opts);
          };
        const v = Reflect.get(t, p, t) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    }) as PrismaClient;
  }
  function actor(over: Parameters<typeof limits>[0] = {}, timings: Partial<typeof BASE_TIMINGS> = {}, wrap?: (db: PrismaClient) => PrismaClient) {
    const client = newSessionClient(setup.url);
    clients.push(client);
    const svc = createProviderSpendService({
      db: wrap ? wrap(client) : client,
      config: { limits: limits(over), timings: { ...BASE_TIMINGS, ...timings } },
      bindings: SLIDE_PLAN_SPEND_BINDINGS, // the REAL slide-plan binding and fixed gate
      clock: { kind: "fixed_for_tests", utcIso: () => nowIso },
      onAnomaly: (e) => { anomalies.push(e); },
    });
    return { client, svc };
  }
  /** The production composition: real binding, database clock, nothing injectable except config/observer. */
  function productionActor(wrap?: (db: PrismaClient) => PrismaClient, timings: Partial<typeof BASE_TIMINGS> = {}) {
    const client = newSessionClient(setup.url);
    clients.push(client);
    const svc = createSlidePlanProviderSpendService({ db: wrap ? wrap(client) : client, config: { limits: limits(), timings: { ...BASE_TIMINGS, ...timings } } });
    return { client, svc };
  }

  // ---- real fixtures -------------------------------------------------------------------------------------------------
  async function newTenant(): Promise<Tenant> {
    const user = await admin.user.create({ data: { email: `r34c2-${run}-${++seq}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: "r34c2" } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 10_000_000, reservedCredits: 0 } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: "r34c2" } });
    const brief = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "r34c2" } });
    return { userId: user.id, wsId: ws.id, courseId: course.id, outlineId: outline.id };
  }
  async function lesson(t: Tenant) {
    const n = ++seq;
    const mod = await admin.module.create({ data: { courseId: t.courseId, outlineVersionId: t.outlineId, order: n, title: `m${n}` } });
    const l = await admin.lesson.create({ data: { courseId: t.courseId, moduleId: mod.id, order: 1, title: `l${n}` } });
    const s = await admin.scriptVersion.create({
      data: { lessonId: l.id, courseId: t.courseId, outlineVersionId: t.outlineId, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: JSON.parse(JSON.stringify(FIX.script.sections)) } },
    });
    await admin.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: s.id } });
    return l.id;
  }
  /** Quote + job through the REAL R3-4A path (reserves credits), then claimed BY ID exactly as claimNextJob would. */
  async function runningJob(tenant?: Tenant, claimedAt?: Date): Promise<RJ> {
    const t = tenant ?? (await newTenant());
    const lessonId = await lesson(t);
    const q = await gensvc.createGenerationQuote(t.wsId, t.courseId, "slide_plan", { lessonId });
    const created = await gensvc.createGenerationJob(t.wsId, t.userId, t.courseId, { quoteId: q.id, idempotencyKey: `k-${run}-${++seq}` });
    const worker = `pg-${randomUUID().slice(0, 8)}`;
    const at = claimedAt ?? (nowIso ? claimedBefore() : new Date());
    const cl = await admin.generationJob.updateMany({ where: { id: created.id, status: "QUEUED" }, data: { status: "RUNNING", claimedAt: at, lockedBy: worker, startedAt: at } });
    expect(cl.count).toBe(1);
    const job = await admin.generationJob.findUniqueOrThrow({ where: { id: created.id } });
    const quote = await admin.generationQuote.findUniqueOrThrow({ where: { id: job.quoteId } });
    const auth = deriveSlidePlanSendBindings({
      job: { id: job.id, userId: job.userId, courseId: job.courseId, stage: job.stage, quoteId: job.quoteId, targetType: job.targetType, targetId: job.targetId, inputSnapshot: job.inputSnapshot },
      quote: { id: quote.id, workspaceId: quote.workspaceId, courseId: quote.courseId, stage: quote.stage, estimatedCredits: quote.estimatedCredits, costDriversJson: quote.costDriversJson },
    });
    if (!auth) throw new Error("the real slide-plan binding could not derive an authorization for the fixture job");
    return { jobId: job.id, tenant: t, lessonId, own: { workerId: worker, claimedAt: at }, auth };
  }
  const acquire = (svc: ProviderSpendService, j: RJ, auth: ProviderSendBindings = j.auth) =>
    svc.acquireSend({ jobId: j.jobId, ownership: j.own, authorization: auth });
  const acquired = (r: AcquireSendResult) => { if (r.status !== "ACQUIRED") throw new Error(`expected ACQUIRED, got ${JSON.stringify(r)}`); return r; };
  const denied = (r: AcquireSendResult) => { if (r.status !== "DENIED") throw new Error(`expected DENIED, got ${JSON.stringify(r)}`); return r; };
  // R3-4C.4B: settlement evidence is a genuine claim, obtained once per ticket and advanced one way (CLAIMED -> INVOKED | ABANDONED).
  const claimCache = new WeakMap<object, import("../src/modules/providerSpend/providerSpend.evidence").TicketClaim>();
  const claimOf = (r: Extract<AcquireSendResult, { status: "ACQUIRED" }>) => {
    let c = claimCache.get(r.ticket);
    if (!c) {
      c = r.ticket.claim({ attemptId: r.ticket.attemptId, jobId: r.ticket.jobId, authorizationFingerprint: r.ticket.authorizationFingerprint })!;
      claimCache.set(r.ticket, c);
    }
    return c;
  };
  const invokedFor = (r: Extract<AcquireSendResult, { status: "ACQUIRED" }>) => { const c = claimOf(r); if (c.state === "CLAIMED") c.markInvoked(); return c; };
  const abandonedFor = (r: Extract<AcquireSendResult, { status: "ACQUIRED" }>) => { const c = claimOf(r); if (c.state === "CLAIMED") c.abandon(); return c; };
  // R3-4C.4C.1 FIXTURE STRATEGY: known-cost settlement needs SEALED evidence. This file holds a TEST-class registrar (granted by caller identity
  // because it lives under `tests/`; production modules cannot obtain it). The evidence carries exactly the usage the old tests passed raw
  // (USAGE with cache tokens), so every cost, counter, rollback, concurrency and idempotency scenario keeps its coverage and its numbers; only
  // the way usage reaches the service changed. The genuine end-to-end route through the real transport is covered offline in the unit suites.
  const sealedRegistrar = takeSealedEvidenceRegistrar();
  const knownCost = (r: Extract<AcquireSendResult, { status: "ACQUIRED" }>, outcome: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST", usage: unknown = USAGE) => {
    const claim = invokedFor(r);
    const evidence = sealedRegistrar({ claim, settlement: outcome, usage, ...(outcome === "FAILED_KNOWN_COST" ? { errorCategory: "provider-error" } : {}) });
    if (!evidence) throw new Error("fixture evidence must register");
    return { outcome, claim, evidence } as { outcome: typeof outcome; claim: typeof claim; evidence: SealedKnownCostEvidence };
  };
  async function release(svc: ProviderSpendService, r: AcquireSendResult) {
    if (r.status !== "ACQUIRED") return;
    const s = await svc.settleAttempt({ attemptId: r.attempt.attemptId, settlement: { outcome: "PROVEN_NOT_SENT", claim: abandonedFor(r) } });
    expect(["APPLIED", "NOT_APPLIED"]).toContain(s.status);
  }
  const frozenOf = (j: RJ) => parseFrozenTokenPricing(j.auth.pricing)!;
  const costOf = (j: RJ, usage: unknown = USAGE) => priceUsageWithFrozenPricing(frozenOf(j), usage)!.actualCostMicroUsd;

  // ---- database observations (admin session, independent of the services under test) ----------------------------
  const q1 = async <T>(sql: string): Promise<T[]> => admin.$queryRawUnsafe<T[]>(sql);
  const stateOf = async (id: string) => (await q1<{ s: string }>(`SELECT "state"::text AS s FROM "ProviderExecutionAttempt" WHERE "id" = '${id}'`))[0]!.s;
  const attemptCount = async (jobId: string) => (await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!.n;
  const ledgerCount = async (jobId: string) => admin.creditLedgerEntry.count({ where: { jobId } });
  async function counter(scope: string, key: string, period: string) {
    const r = await q1<{ r: string; s: string }>(
      `SELECT "reservedMicroUsd"::text AS r, "settledMicroUsd"::text AS s FROM "ProviderSpendCounter" WHERE "scope" = '${scope}'::"ProviderSpendCounterScope" AND "scopeKey" = '${key}' AND "periodKey" = '${period}'`);
    return r[0] ? { reserved: r[0].r, settled: r[0].s } : null;
  }
  const cnt = (reserved: bigint, settled: bigint) => ({ reserved: reserved.toString(), settled: settled.toString() });
  /** A loser must leave NOTHING behind: no attempt, no customer-credit change, job untouched. */
  async function expectNoTrace(j: RJ) {
    expect(await attemptCount(j.jobId)).toBe(0);
    expect(await ledgerCount(j.jobId)).toBe(1); // only the original RESERVE
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: j.jobId } })).status).toBe("RUNNING");
  }
  async function parity(svc: ProviderSpendService, monthKey: string) {
    const rep = await svc.reconstructAndCompare({ monthKeys: [monthKey] });
    expect(rep.discrepancies, JSON.stringify(rep.discrepancies)).toEqual([]);
    return rep;
  }
  const pidOf = async (cl: PrismaClient) => (await cl.$queryRawUnsafe<{ p: number }[]>(`SELECT pg_backend_pid()::int AS p`))[0]!.p;
  /** Holds `SELECT ... FOR UPDATE` on rows in ANOTHER session until released. Resolves once the lock is actually held. */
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

  // ---- R3-4D.4.D.8.1.6: helpers used ONLY by test 17 (deterministic ownership-expiry-while-waiting) -----------------------------------
  /** The database UTC clock in epoch milliseconds, truncated to milliseconds exactly as production's `readNowFor` derives it. */
  async function dbClockMs(cl: PrismaClient): Promise<number> {
    const r = await cl.$queryRawUnsafe<{ ms: string }[]>(
      `SELECT floor(extract(epoch FROM date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')) * 1000)::bigint::text AS ms`);
    return Number(r[0]!.ms);
  }
  /**
   * Holds `SELECT ... FOR UPDATE` on the gate row in its OWN session (its own client, one connection) and reports that session's backend PID.
   * Resolves only once the lock is actually held. `release()` is idempotent and always awaits the holder transaction.
   */
  async function holdGateLockWithPid(gateKey: string) {
    const holder = newSessionClient(setup.url);
    clients.push(holder);
    let releaseGate!: () => void;
    const gate = new Promise<void>((res) => (releaseGate = res));
    let held!: (pid: number) => void;
    let heldFailed!: (e: unknown) => void;
    const acquiredLock = new Promise<number>((res, rej) => { held = res; heldFailed = rej; });
    const done = holder.$transaction(async (tx) => {
      const pid = (await tx.$queryRaw<{ p: number }[]>`SELECT pg_backend_pid()::int AS p`)[0]!.p;
      await tx.$queryRaw`SELECT "id" FROM "ProviderSendGate" WHERE "gateKey" = ${gateKey} FOR UPDATE`;
      held(pid);
      await gate;
    }, { timeout: 30_000 });
    done.catch((e: unknown) => heldFailed(e)); // a holder that fails before holding the lock must fail the test, never hang it
    const pid = await acquiredLock;
    return { pid, release: async () => { releaseGate(); await done; } };
  }
  interface GateWaitObservation { waitType: string | null; blockedByHolder: boolean; onGateLock: boolean; holderState: string | null; holderOnGateLock: boolean; dbNowMs: number }
  /** One read-only observation, from the OBSERVER session, of the intended acquirer backend and the intended holder backend (and the database clock). */
  async function observeGateWait(observer: PrismaClient, holderPid: number, acquirerPid: number): Promise<GateWaitObservation | null> {
    if (!Number.isInteger(holderPid) || !Number.isInteger(acquirerPid)) throw new Error("backend pids must be integers");
    const r = await observer.$queryRawUnsafe<{ waitType: string | null; blockedByHolder: boolean; onGate: boolean; holderState: string | null; holderOnGate: boolean; ms: string }[]>(`
      SELECT a.wait_event_type AS "waitType",
             (${holderPid} = ANY(pg_blocking_pids(a.pid))) AS "blockedByHolder",
             (a.query LIKE '%"ProviderSendGate"%' AND a.query LIKE '%FOR UPDATE%') AS "onGate",
             h.state AS "holderState",
             (h.query LIKE '%"ProviderSendGate"%' AND h.query LIKE '%FOR UPDATE%') AS "holderOnGate",
             floor(extract(epoch FROM date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')) * 1000)::bigint::text AS "ms"
        FROM pg_stat_activity a
        JOIN pg_stat_activity h ON h.pid = ${holderPid} AND h.datname = current_database()
       WHERE a.pid = ${acquirerPid} AND a.datname = current_database()`);
    const o = r[0];
    return o ? { waitType: o.waitType, blockedByHolder: o.blockedByHolder === true, onGateLock: o.onGate === true, holderState: o.holderState, holderOnGateLock: o.holderOnGate === true, dbNowMs: Number(o.ms) } : null;
  }
  const isGateWait = (o: GateWaitObservation | null): o is GateWaitObservation =>
    o !== null && o.waitType === "Lock" && o.blockedByHolder && o.onGateLock && o.holderState === "idle in transaction" && o.holderOnGateLock;
  /**
   * Barrier: wait (bounded, monotonic application time only) until THE acquirer's backend is blocked by THE holder's backend on the gate-row
   * `FOR UPDATE`. An unrelated lock waiter never satisfies it. Fails if the acquisition finishes first or the bound elapses.
   */
  async function waitUntilAcquirerBlockedByHolder(observer: PrismaClient, holderPid: number, acquirerPid: () => number | null, isSettled: () => boolean, maxMs = 2_500): Promise<GateWaitObservation> {
    const t0 = performance.now();
    let last: GateWaitObservation | null = null;
    for (;;) {
      if (isSettled()) throw new Error("barrier: the acquisition finished before it was observed blocked on the gate lock");
      const pid = acquirerPid();
      if (pid !== null) {
        last = await observeGateWait(observer, holderPid, pid);
        if (isGateWait(last)) return last;
      }
      if (performance.now() - t0 > maxMs) throw new Error(`barrier timeout: the acquirer is not blocked by the holder on the gate (acquirerPidKnown=${pid !== null}, last=${JSON.stringify(last)})`);
      await sleep(25); // polling cadence only; never a duration the test depends on
    }
  }
  /** Everything a denied acquisition must leave untouched, on both the provider side and the customer side (compared as text, no precision loss). */
  async function noTraceSnapshot(j: RJ) {
    const rows = async (table: string, where = "") =>
      (await q1<{ r: string }>(`SELECT r FROM (SELECT to_jsonb(t)::text AS r FROM "${table}" t ${where}) s ORDER BY r`)).map((x) => x.r);
    return {
      attemptsOfJob: await rows("ProviderExecutionAttempt", `WHERE t."jobId" = '${j.jobId}'`),
      attemptsAll: await rows("ProviderExecutionAttempt"),
      counters: await rows("ProviderSpendCounter"),
      gates: await rows("ProviderSendGate"),
      ledgerOfJob: (await admin.creditLedgerEntry.findMany({ where: { jobId: j.jobId } })).map((e) => JSON.stringify(e)).sort(),
      balance: JSON.stringify(await admin.workspaceCreditBalance.findFirstOrThrow({ where: { workspaceId: j.tenant.wsId } })),
      job: JSON.stringify(await admin.generationJob.findUniqueOrThrow({ where: { id: j.jobId } })),
    };
  }

  beforeAll(async () => {
    admin = newSessionClient(setup.url); // dedicated database, explicit URL (already accepted by the dedicated guard)
    await assertConnectedToExpectedDb(admin, setup.dbName);
    // ROUTING: the production singleton (src/lib/prisma) must be the dedicated client BEFORE any module that imports it is evaluated.
    registerProductionPrismaClient(globalThis as { prisma?: unknown }, admin); // refuses if another client is already registered
    const prismaModule = await import("../src/lib/prisma");
    assertProductionSingletonIsDedicated(prismaModule.prisma, admin);
    await assertConnectedToExpectedDb(prismaModule.prisma, setup.dbName); // the production client itself reports the dedicated database
    gensvc = await import("../src/modules/generation/generation.service"); // the real R3-4A services, now bound to the dedicated database
    await installAvailableSlidePlanForTests(); // A4-R3-4C.3: controlled trusted availability input (never touches the database)
    const bindings: SpendBindings = await import("../src/modules/providerSpend/slidePlanSpendBindings");
    ({ SLIDE_PLAN_SEND_GATE_KEY, SLIDE_PLAN_SPEND_BINDINGS, createSlidePlanProviderSpendService, deriveSlidePlanSendBindings } = bindings);
    const t = await q1<{ a: string | null; b: string | null }>(
      `SELECT (SELECT conname FROM pg_constraint WHERE conname = 'ProviderExecutionAttempt_period_matches_authorization') AS a, to_regclass('"ProviderSpendCounter"')::text AS b`);
    if (!t[0]?.a || !t[0]?.b) throw new Error("apply the full migration history (including the R3-4C.2 hardening migration) to this FRESH dedicated database first");
    const prior = await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderExecutionAttempt"`);
    if (prior[0]!.n !== 0) throw new Error("this suite requires a FRESH dedicated database (found existing execution attempts); create a new provider_spend_r<N>_test_<suffix> database");
    // Probe the real ceiling of the fixture lesson through the real quote path (the job stays QUEUED; no authorisation is made).
    const tenant = await newTenant();
    const probe = await runningJob(tenant, new Date());
    c = probe.auth.estimatedCeilingMicroUsd;
    expect(c > 0n && c <= 500_000n, "slide-plan ceiling must be within the approved 500000 micro-USD per-job limit").toBe(true);
    await admin.generationJob.update({ where: { id: probe.jobId }, data: { status: "CANCELLED" } }); // the probe is never authorised
    initialized = true;
  }, 120_000);

  afterAll(async () => {
    try {
      if (!initialized) {
        // Setup failed: the original beforeAll error is the failure to fix. Workload invariants cannot hold (nothing ran) and must not add noise.
        console.warn("[R3-4C.2.4] suite initialisation did not complete; workload residue assertions are skipped. Nothing was deleted or repaired.");
        return;
      }
      const dist = await q1<{ state: string; n: number }>(`SELECT "state"::text AS state, count(*)::int AS n FROM "ProviderExecutionAttempt" GROUP BY 1 ORDER BY 1`);
      const gates = await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderSendGate"`);
      console.info("[R3-4C.2.2] residue by state:", JSON.stringify(dist), "gates:", gates[0]?.n);
      const unknown = await q1<{ id: string }>(`SELECT "id" FROM "ProviderExecutionAttempt" WHERE "state" = 'UNKNOWN_COST'`);
      expect(dist.find((d) => d.state === "SEND_AUTHORIZED")?.n ?? 0, "every authorisation must be resolved").toBe(0);
      expect(unknown.map((u) => u.id).filter((id) => !intentionalUnknown.has(id)), "unregistered UNKNOWN_COST residue").toEqual([]);
      expect(gates[0]!.n, "all covered slide-plan sends must share ONE gate").toBe(1);
      const gk = await q1<{ gateKey: string }>(`SELECT "gateKey" FROM "ProviderSendGate"`);
      expect(gk[0]!.gateKey).toBe(SLIDE_PLAN_SEND_GATE_KEY);
    } finally {
      // Always release every client that was created, including those of a partially initialised run. Never masks an earlier error.
      await Promise.allSettled([admin, ...clients].filter((cl): cl is PrismaClient => cl !== undefined && cl !== null).map((cl) => cl.$disconnect()));
    }
  });

  // ================================================================================== A. real database clock (run FIRST)
  it("A1. production composition + REAL database clock: acquisition commits, UTC keys and deadline are correct, the DB constraints accept it", async () => {
    nowIso = "";
    const { svc } = productionActor();
    const j = await runningJob(undefined, new Date());
    const before = (await q1<{ t: string }>(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS t`))[0]!.t;
    const r = acquired(await acquire(svc, j));
    const after = (await q1<{ t: string }>(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS t`))[0]!.t;
    expect(r.attempt.sendAuthorizedAt >= before && r.attempt.sendAuthorizedAt <= after).toBe(true);
    const row = (await q1<{ day: string; month: string; secs: string; auth: string }>(
      `SELECT "globalDayKey" AS day, "userMonthKey" AS month, extract(epoch FROM ("inFlightUntil" - "sendAuthorizedAt"))::text AS secs, to_char("sendAuthorizedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS') AS auth FROM "ProviderExecutionAttempt" WHERE "id" = '${r.attempt.attemptId}'`))[0]!;
    expect(row.auth).toBe(r.attempt.sendAuthorizedAt);
    expect(row.day).toBe(r.attempt.sendAuthorizedAt.slice(0, 10));
    expect(row.month).toBe(r.attempt.sendAuthorizedAt.slice(0, 7));
    expect(Number(row.secs)).toBe(160); // deadline 120 + persistence 10 + margin 30 seconds
    await release(svc, r);
    await parity(svc, row.month);
  });

  it("A2. database clock under a NON-UTC PostgreSQL session time zone (UTC+14 and UTC-8): stored UTC timestamp and keys are unchanged", async () => {
    nowIso = "";
    for (const tz of ["Pacific/Kiritimati", "America/Los_Angeles"]) {
      const wrap = (db: PrismaClient) => wrapTransaction(db, async (tx) => { await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${tz}'`); return tx; });
      const { svc } = productionActor(wrap);
      const j = await runningJob(undefined, new Date());
      const r = acquired(await acquire(svc, j));
      const row = (await q1<{ utcDay: string; day: string; month: string; secs: string; skew: string }>(
        `SELECT to_char("sendAuthorizedAt",'YYYY-MM-DD') AS "utcDay", "globalDayKey" AS day, "userMonthKey" AS month,
                extract(epoch FROM ("inFlightUntil" - "sendAuthorizedAt"))::text AS secs,
                abs(extract(epoch FROM (("sendAuthorizedAt") - (clock_timestamp() AT TIME ZONE 'UTC'))))::text AS skew
           FROM "ProviderExecutionAttempt" WHERE "id" = '${r.attempt.attemptId}'`))[0]!;
      expect(row.day).toBe(row.utcDay); // the CHECK constraint also enforces this
      expect(row.month).toBe(row.utcDay.slice(0, 7));
      expect(Number(row.secs)).toBe(160);
      expect(Number(row.skew)).toBeLessThan(30); // the stored instant is the real UTC time (a zone leak would be 8 or 14 hours off)
      await release(svc, r);
    }
  });

  it("A3. lock_timeout is transaction-local: it does not leak into the pooled session", async () => {
    nowIso = "";
    const { client, svc } = productionActor();
    const j = await runningJob(undefined, new Date());
    const r = acquired(await acquire(svc, j));
    const show = await client.$queryRawUnsafe<{ lock_timeout: string }[]>(`SHOW lock_timeout`);
    expect(show[0]!.lock_timeout).toBe("0");
    await release(svc, r);
  });

  // ================================================================================== B. identity of sessions and the happy path
  it("0. actors use independent PostgreSQL sessions", async () => {
    const a = actor(), b = actor();
    const pids = await Promise.all([pidOf(a.client), pidOf(b.client), pidOf(admin)]);
    expect(new Set(pids).size).toBe(3);
  });

  it("1. happy path with the real binding: exact attempt, frozen pricing stored, ticket bound, exact counters", async () => {
    const { monthKey, day } = startTest();
    const { svc } = actor();
    const j = await runningJob();
    const r = acquired(await acquire(svc, j));
    const row = (await q1<{ provider: string; model: string; mode: string; stage: string; pricing: unknown; fp: string; ceil: string; cfg: string }>(
      `SELECT "provider" AS provider, "model" AS model, "executionMode" AS mode, "stage" AS stage, "pricingSnapshotJson" AS pricing, "authorizationFingerprint" AS fp, "estimatedCeilingMicroUsd"::text AS ceil, "limitConfigFingerprint" AS cfg
         FROM "ProviderExecutionAttempt" WHERE "id" = '${r.attempt.attemptId}'`))[0]!;
    expect(row).toMatchObject({ provider: "anthropic", mode: "production", stage: "slide_plan", ceil: c.toString() });
    expect(row.model).toBe(j.auth.model);
    expect(parseFrozenTokenPricing(row.pricing, { provider: "anthropic", modelId: row.model })).not.toBeNull();
    expect(r.ticket).toMatchObject({ attemptId: r.attempt.attemptId, jobId: j.jobId, authorizationFingerprint: row.fp, transportInvoked: false, state: "ISSUED" });
    expect(r.attempt.globalDayKey).toBe(day);
    for (const [scope, key] of [["GLOBAL_DAILY_SPEND", "platform"], ["GLOBAL_DAILY_FAILED_COST", "platform"]] as const)
      expect(await counter(scope, key, day)).toEqual(cnt(c, 0n));
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(c, 0n));
    expect(await counter("USER_MONTHLY_SPEND", j.tenant.userId, monthKey)).toEqual(cnt(c, 0n));
    await parity(svc, monthKey);
    await release(svc, r);
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(0n, 0n));
  });

  // ================================================================================== C. races (separate sessions)
  it("2. two simultaneous acquisitions for the same job: exactly one wins; the loser changes nothing", async () => {
    const { monthKey, day } = startTest();
    const a = actor(), b = actor();
    const j = await runningJob();
    const [r1, r2] = await Promise.all([acquire(a.svc, j), acquire(b.svc, j)]);
    expect([r1, r2].filter((r) => r.status === "ACQUIRED")).toHaveLength(1);
    expect(denied(r1.status === "DENIED" ? r1 : r2).code).toBe("ATTEMPT_ALREADY_EXISTS");
    expect(await attemptCount(j.jobId)).toBe(1);
    expect(await ledgerCount(j.jobId)).toBe(1);
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(c, 0n)); // reserved ONCE
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(c, 0n));
    await parity(a.svc, monthKey);
    await release(a.svc, r1.status === "ACQUIRED" ? r1 : r2);
  });

  it("3. different jobs of one user compete for the last daily budget: exactly one wins, the loser leaves no trace", async () => {
    const { monthKey, day } = startTest();
    const o = { userDaily: half(3n), userMonthly: half(3n) };
    const a = actor(o), b = actor(o);
    const t = await newTenant();
    const [j1, j2] = [await runningJob(t), await runningJob(t)];
    const [r1, r2] = await Promise.all([acquire(a.svc, j1), acquire(b.svc, j2)]);
    expect([r1, r2].filter((r) => r.status === "ACQUIRED")).toHaveLength(1);
    const loser = denied(r1.status === "DENIED" ? r1 : r2);
    expect(loser.code).toBe("USER_DAILY_LIMIT");
    await expectNoTrace(r1.status === "DENIED" ? j1 : j2);
    expect(await counter("USER_DAILY_SPEND", t.userId, day)).toEqual(cnt(c, 0n)); // exactly the winner's reservation
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(c, 0n));
    await parity(a.svc, monthKey);
    await Promise.all([release(a.svc, r1), release(b.svc, r2)]);
    expect(await counter("USER_DAILY_SPEND", t.userId, day)).toEqual(cnt(0n, 0n));
  });

  it("4. the final in-flight slot goes to exactly one of two users on two service instances (shared gate)", async () => {
    const { monthKey, day } = startTest();
    const a = actor({ cap: 1 }), b = actor({ cap: 1 });
    const [j1, j2] = [await runningJob(), await runningJob()];
    const [r1, r2] = await Promise.all([acquire(a.svc, j1), acquire(b.svc, j2)]);
    expect([r1, r2].filter((r) => r.status === "ACQUIRED")).toHaveLength(1);
    expect(denied(r1.status === "DENIED" ? r1 : r2).code).toBe("IN_FLIGHT_CAP");
    await expectNoTrace(r1.status === "DENIED" ? j1 : j2);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(c, 0n));
    await Promise.all([release(a.svc, r1), release(b.svc, r2)]);
    await parity(a.svc, monthKey);
  });

  it("5. global daily race across different users: exactly one wins, the loser leaves no trace", async () => {
    const { monthKey, day } = startTest();
    const o = { global: half(3n), userDaily: half(3n), userMonthly: half(3n), failed: half(3n) };
    const a = actor(o), b = actor(o);
    const [j1, j2] = [await runningJob(), await runningJob()];
    const [r1, r2] = await Promise.all([acquire(a.svc, j1), acquire(b.svc, j2)]);
    expect([r1, r2].filter((r) => r.status === "ACQUIRED")).toHaveLength(1);
    expect(denied(r1.status === "DENIED" ? r1 : r2).code).toBe("GLOBAL_DAILY_LIMIT");
    await expectNoTrace(r1.status === "DENIED" ? j1 : j2);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(c, 0n));
    await Promise.all([release(a.svc, r1), release(b.svc, r2)]);
    await parity(a.svc, monthKey);
  });

  it("6. user monthly race on a later day of the month: exactly one wins; the earlier day's settled cost counts", async () => {
    const { monthKey } = startTest(10);
    const o = { userDaily: c * 3n, userMonthly: c * 3n };
    const a = actor(o), b = actor(o), d = actor(o);
    const t = await newTenant();
    const first = await runningJob(t);
    const r0 = acquired(await acquire(a.svc, first));
    await a.svc.settleAttempt({ attemptId: r0.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(r0) } });
    intentionalUnknown.add(r0.attempt.attemptId);
    const done = await a.svc.reconcileAttempt({ attemptId: r0.attempt.attemptId, reconciliation: { source: "MANUAL_ADMIN", outcome: "COMPLETED_KNOWN_COST", reconciledBy: "admin-1", reason: "provider console shows 1.5c", actualCostMicroUsd: half(3n) } });
    expect(done.status).toBe("APPLIED");
    intentionalUnknown.delete(r0.attempt.attemptId);
    setNow(nowIso.replace("-10T", "-11T"));
    const [j1, j2] = [await runningJob(t), await runningJob(t)];
    const [r1, r2] = await Promise.all([acquire(b.svc, j1), acquire(d.svc, j2)]);
    // month: settled 1.5c + c = 2.5c <= 3c for the first; second would be 3.5c > 3c. (daily on day 11 is only 2c <= 3c)
    expect([r1, r2].filter((r) => r.status === "ACQUIRED")).toHaveLength(1);
    expect(denied(r1.status === "DENIED" ? r1 : r2).code).toBe("USER_MONTHLY_LIMIT");
    await expectNoTrace(r1.status === "DENIED" ? j1 : j2);
    expect(await counter("USER_MONTHLY_SPEND", t.userId, monthKey)).toEqual(cnt(c, half(3n)));
    await Promise.all([release(b.svc, r1), release(d.svc, r2)]);
    await parity(a.svc, monthKey);
  });

  it("7. failed-cost budget race: exactly one wins, exposure reserved BEFORE any send, loser leaves no trace", async () => {
    const { monthKey, day } = startTest();
    const o = { failed: half(3n) };
    const a = actor(o), b = actor(o);
    const [j1, j2] = [await runningJob(), await runningJob()];
    const [r1, r2] = await Promise.all([acquire(a.svc, j1), acquire(b.svc, j2)]);
    expect([r1, r2].filter((r) => r.status === "ACQUIRED")).toHaveLength(1);
    expect(denied(r1.status === "DENIED" ? r1 : r2).code).toBe("FAILED_COST_LIMIT");
    await expectNoTrace(r1.status === "DENIED" ? j1 : j2);
    expect(await counter("GLOBAL_DAILY_FAILED_COST", "platform", day)).toEqual(cnt(c, 0n));
    await Promise.all([release(a.svc, r1), release(b.svc, r2)]);
    await parity(a.svc, monthKey);
  });

  it("8. first-use gate and counter creation race: every actor succeeds, one gate row, one counter row per scope, exact total", async () => {
    const { monthKey, day } = startTest();
    const actors = Array.from({ length: 6 }, () => actor());
    const jobs: RJ[] = [];
    for (let i = 0; i < 6; i++) jobs.push(await runningJob());
    const rs = await Promise.all(actors.map((a, i) => acquire(a.svc, jobs[i]!)));
    rs.forEach(acquired);
    expect((await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderSendGate"`))[0]!.n).toBe(1);
    expect((await q1<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderSpendCounter" WHERE "scope" = 'GLOBAL_DAILY_SPEND' AND "periodKey" = '${day}'`))[0]!.n).toBe(1);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(c * 6n, 0n));
    await Promise.all(rs.map((r, i) => release(actors[i]!.svc, r)));
    await parity(actors[0]!.svc, monthKey);
  });

  it("9. concurrent acquisition and settlement: EXACT final reserved and settled amounts (not just parity)", async () => {
    const { monthKey, day } = startTest();
    const a = actor(), b = actor();
    const j1 = await runningJob();
    const r1 = acquired(await acquire(a.svc, j1));
    const j2 = await runningJob();
    const [s, r2] = await Promise.all([
      a.svc.settleAttempt({ attemptId: r1.attempt.attemptId, settlement: knownCost(r1, "COMPLETED_KNOWN_COST") }),
      acquire(b.svc, j2),
    ]);
    expect(s.status).toBe("APPLIED");
    acquired(r2);
    const k = costOf(j1);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(c, k)); // j2 reserved c, j1 settled k
    expect(await counter("GLOBAL_DAILY_FAILED_COST", "platform", day)).toEqual(cnt(c, 0n)); // completed adds nothing to failed cost
    expect(await counter("USER_DAILY_SPEND", j1.tenant.userId, day)).toEqual(cnt(0n, k));
    expect(await counter("USER_DAILY_SPEND", j2.tenant.userId, day)).toEqual(cnt(c, 0n));
    await parity(a.svc, monthKey);
    await release(b.svc, r2);
  });

  it("10. duplicate settlement: exactly one applies, counters move once", async () => {
    const { monthKey, day } = startTest();
    const a = actor(), b = actor();
    const j = await runningJob();
    const r = acquired(await acquire(a.svc, j));
    const input = { attemptId: r.attempt.attemptId, settlement: knownCost(r, "FAILED_KNOWN_COST") };
    const [s1, s2] = await Promise.all([a.svc.settleAttempt(input), b.svc.settleAttempt(input)]);
    expect([s1.status, s2.status].sort()).toEqual(["APPLIED", "NOT_APPLIED"]);
    const k = costOf(j);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(0n, k));
    expect(await counter("GLOBAL_DAILY_FAILED_COST", "platform", day)).toEqual(cnt(0n, k)); // failed cost counted ONCE
    await parity(a.svc, monthKey);
  });

  it("11. unknown cost stays reserved; TRUSTED_LATE_RESPONSE is rejected (R3-4C.4C, deferred); concurrent MANUAL_ADMIN reconciliation applies once, never reopens the job or touches credits", async () => {
    const { monthKey, day } = startTest();
    const a = actor(), b = actor();
    const j = await runningJob();
    const r = acquired(await acquire(a.svc, j));
    const u = await a.svc.settleAttempt({ attemptId: r.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(r), errorCategory: "timeout" } });
    expect(u).toMatchObject({ status: "APPLIED", state: "UNKNOWN_COST", actualCostMicroUsd: null });
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(c, 0n)); // exposure kept at the ceiling
    // the late-response source is temporarily refused even with a genuine INVOKED claim and valid usage: no state change at all
    const late = { attemptId: r.attempt.attemptId, reconciliation: { source: "TRUSTED_LATE_RESPONSE" as const, outcome: "COMPLETED_KNOWN_COST" as const, claim: invokedFor(r), usage: USAGE, providerRequestId: "req_late_1" } };
    const [l1, l2] = await Promise.all([a.svc.reconcileAttempt(late), b.svc.reconcileAttempt(late)]);
    expect(l1).toMatchObject({ status: "REJECTED", code: "EVIDENCE_INSUFFICIENT" });
    expect(l2).toMatchObject({ status: "REJECTED", code: "EVIDENCE_INSUFFICIENT" });
    expect(await stateOf(r.attempt.attemptId)).toBe("UNKNOWN_COST");
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(c, 0n));
    // MANUAL_ADMIN is unchanged: two concurrent identical reconciliations -> exactly one applies
    const k = costOf(j);
    const manual = { attemptId: r.attempt.attemptId, reconciliation: { source: "MANUAL_ADMIN" as const, outcome: "COMPLETED_KNOWN_COST" as const, reconciledBy: "admin-1", reason: "provider console record", actualCostMicroUsd: k } };
    const [x, y] = await Promise.all([a.svc.reconcileAttempt(manual), b.svc.reconcileAttempt(manual)]);
    expect([x.status, y.status].sort()).toEqual(["APPLIED", "NOT_APPLIED"]);
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(0n, k));
    expect(await stateOf(r.attempt.attemptId)).toBe("COMPLETED_KNOWN_COST");
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: j.jobId } })).status).toBe("RUNNING");
    expect(await ledgerCount(j.jobId)).toBe(1);
    await parity(a.svc, monthKey);
  });

  it("12. manual reconciliation needs attribution and reason; known zero is recorded; a second reconciliation is refused", async () => {
    const { monthKey, day } = startTest();
    const { svc } = actor();
    const j = await runningJob();
    const r = acquired(await acquire(svc, j));
    await svc.settleAttempt({ attemptId: r.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(r) } });
    const bad = await svc.reconcileAttempt({ attemptId: r.attempt.attemptId, reconciliation: { source: "MANUAL_ADMIN", outcome: "FAILED_KNOWN_COST", reconciledBy: "", reason: "x", actualCostMicroUsd: 5n } });
    expect(bad).toMatchObject({ status: "REJECTED" });
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(c, 0n)); // a rejected request changed nothing
    const ok = await svc.reconcileAttempt({ attemptId: r.attempt.attemptId, reconciliation: { source: "MANUAL_ADMIN", outcome: "FAILED_KNOWN_COST", reconciledBy: "admin-1", reason: "provider console record", actualCostMicroUsd: 0n } });
    expect(ok).toMatchObject({ status: "APPLIED", actualCostMicroUsd: "0" });
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(0n, 0n));
    const again = await svc.reconcileAttempt({ attemptId: r.attempt.attemptId, reconciliation: { source: "MANUAL_ADMIN", outcome: "COMPLETED_KNOWN_COST", reconciledBy: "admin-1", reason: "again", actualCostMicroUsd: 9n } });
    expect(again).toMatchObject({ status: "NOT_APPLIED", currentState: "FAILED_KNOWN_COST" });
    await parity(svc, monthKey);
  });

  it("13. expiry versus settlement: deterministic orders and the concurrent race all end in valid, exactly accounted states", async () => {
    const { monthKey, day } = startTest();
    const a = actor(), b = actor();
    // (i) sweeper first, then a late first-settlement is refused (the caller must reconcile instead)
    const j1 = await runningJob();
    const r1 = acquired(await acquire(a.svc, j1));
    setNow(nowIso.replace("T10:00:00.000", "T10:05:00.000"));
    expect((await b.svc.expireInFlightAuthorizations({ limit: 1000 })).expiredAttemptIds).toContain(r1.attempt.attemptId);
    intentionalUnknown.add(r1.attempt.attemptId);
    expect(await a.svc.settleAttempt({ attemptId: r1.attempt.attemptId, settlement: knownCost(r1, "COMPLETED_KNOWN_COST") })).toMatchObject({ status: "NOT_APPLIED", currentState: "UNKNOWN_COST" });
    expect(await counter("USER_DAILY_SPEND", j1.tenant.userId, day)).toEqual(cnt(c, 0n));
    // (ii) settlement first, then the sweeper has nothing to do for that attempt
    const j2 = await runningJob();
    const r2 = acquired(await acquire(a.svc, j2));
    await a.svc.settleAttempt({ attemptId: r2.attempt.attemptId, settlement: knownCost(r2, "COMPLETED_KNOWN_COST") });
    setNow(nowIso.replace("T10:05:00.000", "T10:10:00.000"));
    expect((await b.svc.expireInFlightAuthorizations({ limit: 1000 })).expiredAttemptIds).not.toContain(r2.attempt.attemptId);
    expect(await stateOf(r2.attempt.attemptId)).toBe("COMPLETED_KNOWN_COST");
    // (iii) the concurrent race: whichever wins, the other is a no-op and the counters are exact
    const j3 = await runningJob();
    const r3 = acquired(await acquire(a.svc, j3));
    setNow(nowIso.replace("T10:10:00.000", "T10:20:00.000"));
    const [s, e] = await Promise.all([
      a.svc.settleAttempt({ attemptId: r3.attempt.attemptId, settlement: knownCost(r3, "COMPLETED_KNOWN_COST") }),
      b.svc.expireInFlightAuthorizations({ limit: 1000 }),
    ]);
    const final = await stateOf(r3.attempt.attemptId);
    const k = costOf(j3);
    if (final === "COMPLETED_KNOWN_COST") {
      expect(s.status).toBe("APPLIED");
      expect(e.expiredAttemptIds).not.toContain(r3.attempt.attemptId);
      expect(await counter("USER_DAILY_SPEND", j3.tenant.userId, day)).toEqual(cnt(0n, k));
    } else {
      expect(final).toBe("UNKNOWN_COST");
      intentionalUnknown.add(r3.attempt.attemptId);
      expect(s.status).toBe("NOT_APPLIED");
      expect(e.expiredAttemptIds).toContain(r3.attempt.attemptId);
      expect(await counter("USER_DAILY_SPEND", j3.tenant.userId, day)).toEqual(cnt(c, 0n)); // ambiguous exposure NOT released
    }
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: j3.jobId } })).status).toBe("RUNNING");
    expect(await ledgerCount(j3.jobId)).toBe(1);
    await parity(a.svc, monthKey);
  });

  it("13b. sweeper first, then the legitimate claim is ABANDONED and a valid PROVEN_NOT_SENT arrives: NOT_APPLIED, UNKNOWN_COST stays, counters unchanged", async () => {
    const { monthKey, day } = startTest();
    const a = actor(), b = actor();
    const j = await runningJob();
    const r = acquired(await acquire(a.svc, j));
    setNow(nowIso.replace("T10:00:00.000", "T10:05:00.000"));
    expect((await b.svc.expireInFlightAuthorizations({ limit: 1000 })).expiredAttemptIds).toContain(r.attempt.attemptId);
    intentionalUnknown.add(r.attempt.attemptId);
    expect(await stateOf(r.attempt.attemptId)).toBe("UNKNOWN_COST");
    const before = await counter("USER_DAILY_SPEND", j.tenant.userId, day);
    expect(before).toEqual(cnt(c, 0n));
    const claim = abandonedFor(r); // the legitimate owner abandons its claim (never invoked)
    expect(claim.state).toBe("ABANDONED");
    const s = await a.svc.settleAttempt({ attemptId: r.attempt.attemptId, settlement: { outcome: "PROVEN_NOT_SENT", claim } });
    expect(s).toMatchObject({ status: "NOT_APPLIED", currentState: "UNKNOWN_COST" });
    expect(await stateOf(r.attempt.attemptId)).toBe("UNKNOWN_COST"); // the sweeper's ambiguous exposure is NOT silently released
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(before);
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: j.jobId } })).status).toBe("RUNNING");
    await parity(a.svc, monthKey);
  });

  it("14. expiry races a reconciliation of a DIFFERENT unknown attempt: both apply, exactly once each", async () => {
    const { monthKey, day } = startTest();
    const a = actor(), b = actor();
    const ju = await runningJob();
    const ru = acquired(await acquire(a.svc, ju));
    await a.svc.settleAttempt({ attemptId: ru.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(ru) } });
    const js = await runningJob();
    const rs = acquired(await acquire(a.svc, js));
    setNow(nowIso.replace("T10:00:00.000", "T10:30:00.000"));
    const [rec, exp] = await Promise.all([
      a.svc.reconcileAttempt({ attemptId: ru.attempt.attemptId, reconciliation: { source: "MANUAL_ADMIN", outcome: "PROVEN_NOT_SENT", reconciledBy: "admin-1", reason: "provider console: no request recorded" } }),
      b.svc.expireInFlightAuthorizations({ limit: 1000 }),
    ]);
    expect(rec.status).toBe("APPLIED");
    expect(exp.expiredAttemptIds).toEqual([rs.attempt.attemptId]);
    intentionalUnknown.add(rs.attempt.attemptId);
    expect(await counter("USER_DAILY_SPEND", ju.tenant.userId, day)).toEqual(cnt(0n, 0n)); // explicitly, attributably released
    expect(await counter("USER_DAILY_SPEND", js.tenant.userId, day)).toEqual(cnt(c, 0n)); // the swept one stays reserved
    await parity(a.svc, monthKey);
  });

  it("15. ownership identity: lockedBy matches but claimedAt differs; also a lost owner and a failed job. Nothing is created or reserved", async () => {
    startTest();
    const { svc } = actor();
    const j = await runningJob();
    const stale = { workerId: j.own.workerId, claimedAt: new Date(j.own.claimedAt.getTime() - 1) };
    expect(denied(await svc.acquireSend({ jobId: j.jobId, ownership: stale, authorization: j.auth })).code).toBe("OWNERSHIP_LOST");
    await expectNoTrace(j);
    await admin.generationJob.update({ where: { id: j.jobId }, data: { lockedBy: "someone-else" } });
    expect(denied(await acquire(svc, j)).code).toBe("OWNERSHIP_LOST");
    const j2 = await runningJob();
    await admin.generationJob.update({ where: { id: j2.jobId }, data: { status: "FAILED", errorCode: "WORKER_ABANDONED" } });
    expect(denied(await acquire(svc, j2)).code).toBe("OWNERSHIP_LOST");
    expect(await attemptCount(j2.jobId)).toBe(0);
    expect(await ledgerCount(j2.jobId)).toBeGreaterThanOrEqual(1);
  });

  it("16. an insufficient remaining ownership window is denied up front with no trace", async () => {
    startTest();
    const { svc } = actor();
    const j = await runningJob(undefined, claimedBefore(600_000 - 100_000)); // 100 s left < 160 s required
    expect(denied(await acquire(svc, j)).code).toBe("OWNERSHIP_WINDOW_INSUFFICIENT");
    await expectNoTrace(j);
  });

  it("17. TIMING-SENSITIVE: the ownership window expiring WHILE waiting for the gate lock is denied (database clock), nothing left behind", async () => {
    // R3-4D.4.D.8.1.6: deterministic. Every time judgement uses the DATABASE clock (the clock production uses for the ownership window); the
    // application clock is used only as a monotonic bound on polling. Three independent sessions: holder, acquirer, observer.
    nowIso = "";
    const lockTimeoutMs = 4_000; // unchanged test-only override of the production lock timeout
    const slackMs = 2_000; // database-clock distance between the (re-anchored) claim and the latest admissible authorization when the fixture is armed
    const required = BASE_TIMINGS.wholeCallDeadlineMs + BASE_TIMINGS.persistenceBudgetMs + BASE_TIMINGS.safetyMarginMs;
    expect(required).toBe(160_000); // the configured required authorization window
    expect(BASE_TIMINGS.staleJobTimeoutMs).toBe(600_000);
    const latestOffsetMs = BASE_TIMINGS.staleJobTimeoutMs - required; // 440_000: the latest admissible authorization is claimedAt + 440000 ms
    expect(latestOffsetMs).toBe(440_000);

    const observer = newSessionClient(setup.url);
    clients.push(observer);
    let acquirerPid: number | null = null; // read INSIDE the acquisition transaction (the acquirer client has exactly one connection)
    const prod = productionActor(
      (db) => wrapTransaction(db, async (tx) => { acquirerPid = (await tx.$queryRaw<{ p: number }[]>`SELECT pg_backend_pid()::int AS p`)[0]!.p; return tx; }),
      { lockTimeoutMs },
    );

    // Fixture: claimedAt from the DATABASE clock (same UTC / millisecond convention as production), then re-anchored right before arming so that
    // fixture creation time cannot consume the slack. No Date.now() takes part in the deadline.
    const j = await runningJob(undefined, new Date(await dbClockMs(observer)));
    const claimedMs = (await dbClockMs(observer)) - (latestOffsetMs - slackMs);
    const claimedAt = new Date(claimedMs);
    const rearmed = await admin.generationJob.updateMany({ where: { id: j.jobId, status: "RUNNING", lockedBy: j.own.workerId }, data: { claimedAt, startedAt: claimedAt } });
    expect(rearmed.count).toBe(1);
    j.own = { workerId: j.own.workerId, claimedAt };
    const persisted = await q1<{ ms: string }>(`SELECT floor(extract(epoch FROM "claimedAt") * 1000)::bigint::text AS ms FROM "GenerationJob" WHERE "id" = '${j.jobId}'`);
    expect(Number(persisted[0]!.ms)).toBe(j.own.claimedAt.getTime()); // the persisted claim equals the ownership identity handed to acquireSend
    const latestAdmissibleMs = claimedMs + latestOffsetMs;

    // The gate row must exist before the holder can lock it and before the baseline is taken (this test must not depend on test order).
    await admin.$executeRawUnsafe(`INSERT INTO "ProviderSendGate" ("id","gateKey") VALUES ('psg-${randomUUID()}', '${SLIDE_PLAN_SEND_GATE_KEY}') ON CONFLICT DO NOTHING`);
    const before = await noTraceSnapshot(j); // AFTER the intentional job/reservation/gate setup, BEFORE the acquisition

    let held: Awaited<ReturnType<typeof holdGateLockWithPid>> | undefined;
    let outcome: Promise<{ ok: true; value: AcquireSendResult } | { ok: false; error: unknown }> | undefined;
    let settled = false;
    try {
      held = await holdGateLockWithPid(SLIDE_PLAN_SEND_GATE_KEY);
      const tStart = performance.now(); // monotonic; bounds polling and the lock-timeout margin only
      outcome = acquire(prod.svc, j).then(
        (value) => { settled = true; return { ok: true as const, value }; },
        (error: unknown) => { settled = true; return { ok: false as const, error }; }, // tracked: never an unhandled rejection
      );

      // (a) THE acquirer is blocked by THE holder on the gate FOR UPDATE: reaching the gate implies the early (pre-gate) window check passed.
      const atGate = await waitUntilAcquirerBlockedByHolder(observer, held.pid, () => acquirerPid, () => settled);
      // (b) the window is still sufficient (database clock) when the acquirer is observed waiting: now <= claimedAt + 440000 ms.
      expect(atGate.dbNowMs, "the ownership window must still be sufficient when the acquirer is observed at the gate").toBeLessThanOrEqual(latestAdmissibleMs);

      // (c) bounded DATABASE-clock polling until the latest admissible authorization has strictly passed, while the acquirer stays blocked.
      let crossedMs = atGate.dbNowMs;
      while (crossedMs <= latestAdmissibleMs) {
        if (settled) throw new Error("the acquisition finished before the database clock passed the latest admissible authorization");
        if (performance.now() - tStart > lockTimeoutMs - 500) throw new Error("blocker: the deadline was not crossed inside the lock-timeout margin; the correction must not weaken the test");
        await sleep(25); // polling cadence only
        crossedMs = await dbClockMs(observer);
      }
      // (d) immediately before the release: still the same blocking relationship, not finished, database clock strictly past the deadline.
      const accPid = acquirerPid as number | null; // assigned inside the acquisition transaction (closure), so re-read through a widening cast
      if (accPid === null) throw new Error("the acquirer backend pid was never observed");
      const preRelease = await observeGateWait(observer, held.pid, accPid);
      expect(isGateWait(preRelease), `the acquirer must still be blocked by the holder at release: ${JSON.stringify(preRelease)}`).toBe(true);
      expect(settled, "the acquisition must not have completed or failed before the gate is released").toBe(false);
      expect(preRelease!.dbNowMs).toBeGreaterThan(latestAdmissibleMs);
      const waitedMs = performance.now() - tStart;
      expect(waitedMs, "the gate must be released inside the lock timeout").toBeLessThan(lockTimeoutMs);
      await held.release();

      const res = await outcome;
      if (!res.ok) throw res.error;
      const d = denied(res.value); // an unexpected ACQUIRED is reported as-is: never settled, hidden or repaired by this test
      expect(d.code).toBe("OWNERSHIP_WINDOW_INSUFFICIENT"); // not LOCK_TIMEOUT (a lock timeout would be retryable and carry no timing detail)
      expect(d.retryable).toBe(false);
      const detail = d.detail as { remainingMs: number; requiredMs: number } | undefined;
      expect(detail?.requiredMs).toBe(required);
      expect(Number(detail?.remainingMs)).toBeLessThan(required);
      expect(Number(detail?.remainingMs)).toBeLessThanOrEqual(claimedMs + BASE_TIMINGS.staleJobTimeoutMs - preRelease!.dbNowMs); // judged at or after the observed instant

      await expectNoTrace(j);
      expect(await noTraceSnapshot(j)).toEqual(before); // attempts, counters (no new rows, no changed values), gate, ledger, balance and job row
    } finally {
      // Always free the gate and drain the acquisition; never mask the original failure, never settle an unexpected attempt.
      if (held) await held.release().catch(() => undefined);
      if (outcome) await outcome;
    }
  }, 30_000);

  it("18. lock contention beyond the 1000 ms lock timeout is a retryable denial: no partial reservation, no automatic retry", async () => {
    const { day } = startTest();
    const calls = { n: 0 };
    const a = actor({}, { lockTimeoutMs: 1_000 }, (db) => wrapTransaction(db, (tx) => tx, calls));
    const j = await runningJob();
    await admin.$executeRawUnsafe(`INSERT INTO "ProviderSendGate" ("id","gateKey") VALUES ('psg-${randomUUID()}', '${SLIDE_PLAN_SEND_GATE_KEY}') ON CONFLICT DO NOTHING`);
    const held = await holdLock(`SELECT "id" FROM "ProviderSendGate" WHERE "gateKey" = '${SLIDE_PLAN_SEND_GATE_KEY}' FOR UPDATE`);
    const t0 = Date.now();
    const res = denied(await acquire(a.svc, j));
    const elapsed = Date.now() - t0;
    expect(res).toMatchObject({ code: "LOCK_TIMEOUT", retryable: true });
    expect(elapsed).toBeLessThan(4_000); // bounded: roughly the lock timeout, never the whole transaction timeout times retries
    await held.release();
    await sleep(300); // a retry (there must be none) would have succeeded now that the gate is free
    expect(calls.n).toBe(1); // exactly ONE transaction was ever opened
    await expectNoTrace(j);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toBeNull(); // the counters the attempt had initialised rolled back
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toBeNull();
  }, 30_000);

  it("19. UTC midnight: sends just before and after midnight use different days", async () => {
    const { monthKey, day } = startTest(10, "23:59:59.999");
    const { svc } = actor();
    const r1 = acquired(await acquire(svc, await runningJob()));
    expect(r1.attempt.globalDayKey).toBe(day);
    setNow(nowIso.replace("-10T23:59:59.999", "-11T00:00:00.000"));
    const r2 = acquired(await acquire(svc, await runningJob()));
    expect(r2.attempt.globalDayKey).toBe(`${monthKey}-11`);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(c, 0n));
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", `${monthKey}-11`)).toEqual(cnt(c, 0n));
    await Promise.all([release(svc, r1), release(svc, r2)]);
    await parity(svc, monthKey);
  });

  it("20. UTC month boundary: Dec 31 23:59:59.999 -> Jan 1 00:00:00.000 changes the user month and keeps original periods", async () => {
    slot += 1;
    const y = BASE_YEAR + 2000 + slot;
    nowIso = `${pad(y, 4)}-12-31T23:59:59.999`;
    const { svc } = actor();
    const t = await newTenant();
    const r1 = acquired(await acquire(svc, await runningJob(t)));
    expect(r1.attempt.userMonthKey).toBe(`${pad(y, 4)}-12`);
    nowIso = `${pad(y + 1, 4)}-01-01T00:00:00.000`;
    const r2 = acquired(await acquire(svc, await runningJob(t)));
    expect([r2.attempt.globalDayKey, r2.attempt.userMonthKey]).toEqual([`${pad(y + 1, 4)}-01-01`, `${pad(y + 1, 4)}-01`]);
    // settling the December attempt in January keeps its ORIGINAL period
    const s = await svc.settleAttempt({ attemptId: r1.attempt.attemptId, settlement: { outcome: "PROVEN_NOT_SENT", claim: abandonedFor(r1) } });
    expect(s.status).toBe("APPLIED");
    expect(await counter("USER_MONTHLY_SPEND", t.userId, `${pad(y, 4)}-12`)).toEqual(cnt(0n, 0n));
    expect(await counter("USER_MONTHLY_SPEND", t.userId, `${pad(y + 1, 4)}-01`)).toEqual(cnt(c, 0n));
    await release(svc, r2);
    await parity(svc, `${pad(y, 4)}-12`);
    await parity(svc, `${pad(y + 1, 4)}-01`);
  });

  it("21. the in-flight cap holds across UTC midnight; the loser leaves no trace", async () => {
    startTest(10, "23:59:00.000");
    const a = actor({ cap: 1 });
    const r1 = acquired(await acquire(a.svc, await runningJob()));
    setNow(nowIso.replace("-10T23:59:00.000", "-11T00:00:30.000")); // 90 s later: new day, still inside the 160 s lease
    const j2 = await runningJob();
    expect(denied(await acquire(a.svc, j2)).code).toBe("IN_FLIGHT_CAP");
    await expectNoTrace(j2);
    await release(a.svc, r1);
    const r2 = acquired(await acquire(a.svc, j2));
    await release(a.svc, r2);
  });

  it("22. a failing counter step rolls the whole settlement back (corrupted counter, test-owned period only)", async () => {
    const { monthKey, day } = startTest();
    const { svc } = actor();
    const j = await runningJob();
    const r = acquired(await acquire(svc, j));

    const settlement = knownCost(r, "FAILED_KNOWN_COST");
    const actualCost = costOf(j);

    await admin.$executeRawUnsafe(`UPDATE "ProviderSpendCounter" SET "reservedMicroUsd" = 0 WHERE "scope" = 'GLOBAL_DAILY_FAILED_COST' AND "scopeKey" = 'platform' AND "periodKey" = '${day}'`);

    const before = await counter("GLOBAL_DAILY_SPEND", "platform", day);

    await expect(svc.settleAttempt({
      attemptId: r.attempt.attemptId,
      settlement,
    })).rejects.toMatchObject({
      code: "COUNTER_INVARIANT_VIOLATION",
    });

    expect(await stateOf(r.attempt.attemptId)).toBe("SEND_AUTHORIZED");
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(before);

    // Restore only the deliberately corrupted test-owned counter.
    await admin.$executeRawUnsafe(`UPDATE "ProviderSpendCounter" SET "reservedMicroUsd" = ${c} WHERE "scope" = 'GLOBAL_DAILY_FAILED_COST' AND "scopeKey" = 'platform' AND "periodKey" = '${day}'`);

    await parity(svc, monthKey);

    // The claim is already INVOKED. Retry the original settlement
    // with the same genuine sealed evidence.
    const retried = await svc.settleAttempt({
      attemptId: r.attempt.attemptId,
      settlement,
    });

    expect(retried.status).toBe("APPLIED");
    expect(await stateOf(r.attempt.attemptId)).toBe("FAILED_KNOWN_COST");

    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day))
      .toEqual(cnt(0n, actualCost));

    expect(await counter("GLOBAL_DAILY_FAILED_COST", "platform", day))
      .toEqual(cnt(0n, actualCost));

    await parity(svc, monthKey);
  });

  it("23. an actual cost above the ceiling is recorded exactly, emits an anomaly, and reduces later headroom", async () => {
    const { monthKey, day } = startTest();
    const { svc } = actor({ userDaily: c * 2n, userMonthly: c * 2n });
    const t = await newTenant();
    const j = await runningJob(t);
    const r = acquired(await acquire(svc, j));
    await svc.settleAttempt({ attemptId: r.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(r) } });
    const over = c + c / 2n;
    const before = anomalies.length;
    const done = await svc.reconcileAttempt({ attemptId: r.attempt.attemptId, reconciliation: { source: "MANUAL_ADMIN", outcome: "FAILED_KNOWN_COST", reconciledBy: "admin-1", reason: "provider console shows 1.5c", actualCostMicroUsd: over } });
    expect(done).toMatchObject({ status: "APPLIED", actualCostMicroUsd: over.toString(), overrunMicroUsd: (over - c).toString() });
    expect(anomalies.slice(before).some((e) => e.kind === "COST_OVERRUN" && e.overrunMicroUsd === (over - c).toString())).toBe(true);
    expect(await counter("USER_DAILY_SPEND", t.userId, day)).toEqual(cnt(0n, over)); // not capped
    const next = await runningJob(t);
    expect(denied(await acquire(svc, next)).code).toBe("USER_DAILY_LIMIT"); // 1.5c + c > 2c
    await expectNoTrace(next);
    await parity(svc, monthKey);
  });

  it("24. reconstruction detects missing, incorrect and unexpected counters without writing anything", async () => {
    const { monthKey, day } = startTest();
    const { svc } = actor();
    const t = await newTenant();
    const j = await runningJob(t);
    const r = acquired(await acquire(svc, j));
    await parity(svc, monthKey);
    await admin.$executeRawUnsafe(`UPDATE "ProviderSpendCounter" SET "settledMicroUsd" = "settledMicroUsd" + 7 WHERE "scope" = 'USER_DAILY_SPEND' AND "scopeKey" = '${t.userId}' AND "periodKey" = '${day}'`);
    await admin.$executeRawUnsafe(`INSERT INTO "ProviderSpendCounter" ("id","scope","scopeKey","periodKey","reservedMicroUsd","settledMicroUsd","updatedAt") VALUES ('psc-${randomUUID()}','USER_DAILY_SPEND','ghost-${run}','${day}',5,0,now())`);
    const savedMonthly = (await counter("USER_MONTHLY_SPEND", t.userId, monthKey))!;
    await admin.$executeRawUnsafe(`DELETE FROM "ProviderSpendCounter" WHERE "scope" = 'USER_MONTHLY_SPEND' AND "scopeKey" = '${t.userId}' AND "periodKey" = '${monthKey}'`); // test-owned counter only
    const rep = await svc.reconstructAndCompare({ monthKeys: [monthKey] });
    expect(rep.consistent).toBe(false);
    expect(rep.discrepancies.map((d) => d.kind).sort()).toEqual(["AMOUNT_MISMATCH", "MISSING_COUNTER", "UNEXPECTED_COUNTER"]);
    const snap = async () => JSON.stringify(await q1(`SELECT "scope"::text,"scopeKey","periodKey","reservedMicroUsd"::text,"settledMicroUsd"::text FROM "ProviderSpendCounter" WHERE "periodKey" LIKE '${monthKey}%' ORDER BY 1,2,3`));
    const s1 = await snap();
    await svc.reconstructAndCompare({ monthKeys: [monthKey] });
    expect(await snap()).toBe(s1); // read-only: nothing repaired, nothing written
    // restore the test-owned fixtures, then parity again
    await admin.$executeRawUnsafe(`UPDATE "ProviderSpendCounter" SET "settledMicroUsd" = "settledMicroUsd" - 7 WHERE "scope" = 'USER_DAILY_SPEND' AND "scopeKey" = '${t.userId}' AND "periodKey" = '${day}'`);
    await admin.$executeRawUnsafe(`UPDATE "ProviderSpendCounter" SET "reservedMicroUsd" = 0 WHERE "scopeKey" = 'ghost-${run}'`);
    await admin.$executeRawUnsafe(`INSERT INTO "ProviderSpendCounter" ("id","scope","scopeKey","periodKey","reservedMicroUsd","settledMicroUsd","updatedAt") VALUES ('psc-${randomUUID()}','USER_MONTHLY_SPEND','${t.userId}','${monthKey}',${savedMonthly.reserved},${savedMonthly.settled},now())`);
    await parity(svc, monthKey);
    await release(svc, r);
  });

  it("25. mixed concurrent workload across 8 sessions: no deadlock, no internal error, exact reconstruction", async () => {
    const { monthKey } = startTest();
    const actors = Array.from({ length: 8 }, () => actor());
    const tenants = await Promise.all(Array.from({ length: 4 }, () => newTenant()));
    const jobs: RJ[] = [];
    for (let i = 0; i < 16; i++) jobs.push(await runningJob(tenants[i % 4]));
    const rs = (await Promise.all(jobs.map((j, i) => acquire(actors[i % 8]!.svc, j)))).map(acquired);
    const settle = rs.map((r, i) => {
      const svc = actors[(i + 3) % 8]!.svc;
      const id = r.attempt.attemptId;
      if (i % 4 === 0) return svc.settleAttempt({ attemptId: id, settlement: knownCost(r, "COMPLETED_KNOWN_COST") });
      if (i % 4 === 1) return svc.settleAttempt({ attemptId: id, settlement: knownCost(r, "FAILED_KNOWN_COST") });
      if (i % 4 === 2) { intentionalUnknown.add(id); return svc.settleAttempt({ attemptId: id, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(r), errorCategory: "timeout" } }); }
      return svc.settleAttempt({ attemptId: id, settlement: { outcome: "PROVEN_NOT_SENT", claim: abandonedFor(r) } });
    });
    const extra = Promise.all(Array.from({ length: 6 }, async (_, i) => acquire(actors[i]!.svc, await runningJob())));
    const [applied, more] = await Promise.all([Promise.all(settle), extra]);
    expect(applied.every((s) => s.status === "APPLIED")).toBe(true);
    more.forEach((m) => expect(m.status === "ACQUIRED" || (m.status === "DENIED" && m.code !== "DEADLOCK_DETECTED")).toBe(true));
    await parity(actors[0]!.svc, monthKey);
    await Promise.all(more.map((m, i) => release(actors[i % 8]!.svc, m)));
    await parity(actors[0]!.svc, monthKey);
  }, 120_000);

  // ================================================================================== D. new scenarios
  it("26. UNKNOWN_COST exposure blocks later acquisitions (spend and failed-cost) and is NOT settled to zero", async () => {
    const { monthKey, day } = startTest();
    const o = { userDaily: half(3n), userMonthly: half(3n), failed: half(3n) };
    const { svc } = actor(o);
    const t = await newTenant();
    const j1 = await runningJob(t);
    const r1 = acquired(await acquire(svc, j1));
    await svc.settleAttempt({ attemptId: r1.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(r1), errorCategory: "timeout" } });
    intentionalUnknown.add(r1.attempt.attemptId);
    const j2 = await runningJob(t);
    expect(denied(await acquire(svc, j2)).code).toBe("USER_DAILY_LIMIT"); // the unknown reservation consumes the user budget
    await expectNoTrace(j2);
    // a DIFFERENT user is only blocked by the failed-cost budget (the unknown exposure is also failed-cost exposure)
    const j3 = await runningJob();
    expect(denied(await acquire(svc, j3)).code).toBe("FAILED_COST_LIMIT");
    await expectNoTrace(j3);
    expect(await stateOf(r1.attempt.attemptId)).toBe("UNKNOWN_COST");
    expect(await counter("USER_DAILY_SPEND", t.userId, day)).toEqual(cnt(c, 0n));
    expect(await counter("GLOBAL_DAILY_FAILED_COST", "platform", day)).toEqual(cnt(c, 0n));
    await parity(svc, monthKey);
  });

  it("27. attempt insertion fails AFTER the reservations: everything rolls back (test-only transaction wrapper, no production hook)", async () => {
    const { monthKey, day } = startTest();
    const failInsert = (db: PrismaClient) =>
      wrapTransaction(db, (tx) =>
        new Proxy(tx, {
          get(target, p) {
            if (p === "$executeRaw")
              return (strings: TemplateStringsArray, ...values: unknown[]) => {
                if (strings.join("?").includes('INSERT INTO "ProviderExecutionAttempt"')) throw new Error("test-injected attempt insert failure");
                return (target as unknown as { $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).$executeRaw(strings, ...values);
              };
            const v = Reflect.get(target, p, target) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        }) as Tx);
    const bad = actor({}, {}, failInsert);
    const good = actor();
    const j = await runningJob();
    await expect(acquire(bad.svc, j)).rejects.toBeInstanceOf(ProviderSpendInternalError);
    expect(await attemptCount(j.jobId)).toBe(0);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toBeNull(); // counters created and incremented in the failed tx are gone
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toBeNull();
    expect(await ledgerCount(j.jobId)).toBe(1);
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: j.jobId } })).status).toBe("RUNNING");
    const r = acquired(await acquire(good.svc, j)); // the job is still acquirable afterwards
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(cnt(c, 0n));
    await release(good.svc, r);
    await parity(good.svc, monthKey);
  });

  it("28. missing counters with existing durable exposure FAIL CLOSED (reserved, settled, failed-cost, unknown); legitimately zero history is allowed", async () => {
    const { monthKey, day } = startTest();
    const { svc } = actor();
    const deleteCounter = (scope: string, key: string, period: string) =>
      admin.$executeRawUnsafe(`DELETE FROM "ProviderSpendCounter" WHERE "scope" = '${scope}'::"ProviderSpendCounterScope" AND "scopeKey" = '${key}' AND "periodKey" = '${period}'`); // test-owned counter rows only
    const restore = (scope: string, key: string, period: string, r: string, s: string) =>
      admin.$executeRawUnsafe(`INSERT INTO "ProviderSpendCounter" ("id","scope","scopeKey","periodKey","reservedMicroUsd","settledMicroUsd","updatedAt") VALUES ('psc-${randomUUID()}','${scope}'::"ProviderSpendCounterScope",'${key}','${period}',${r},${s},now())`);

    // (a) missing USER_DAILY counter with RESERVED exposure
    const t1 = await newTenant();
    const a1 = acquired(await acquire(svc, await runningJob(t1)));
    await deleteCounter("USER_DAILY_SPEND", t1.userId, day);
    const j1b = await runningJob(t1);
    const before = await counter("GLOBAL_DAILY_SPEND", "platform", day);
    const ev = anomalies.length;
    expect(denied(await acquire(svc, j1b))).toMatchObject({ code: "COUNTER_INTEGRITY_VIOLATION", retryable: false });
    expect(anomalies.slice(ev).some((e) => e.kind === "COUNTER_INTEGRITY_VIOLATION" && e.scope === "USER_DAILY_SPEND" && e.expectedReservedMicroUsd === c.toString())).toBe(true);
    await expectNoTrace(j1b);
    expect(await counter("GLOBAL_DAILY_SPEND", "platform", day)).toEqual(before); // no partial counter change
    expect(await counter("USER_DAILY_SPEND", t1.userId, day)).toBeNull(); // the zero row we would have created was rolled back, not "repaired"
    await restore("USER_DAILY_SPEND", t1.userId, day, c.toString(), "0");

    // (b) missing USER_MONTHLY counter with SETTLED exposure
    const t2 = await newTenant();
    const j2 = await runningJob(t2);
    const a2 = acquired(await acquire(svc, j2));
    await svc.settleAttempt({ attemptId: a2.attempt.attemptId, settlement: knownCost(a2, "COMPLETED_KNOWN_COST") });
    const k2 = costOf(j2);
    await deleteCounter("USER_MONTHLY_SPEND", t2.userId, monthKey);
    const j2b = await runningJob(t2);
    expect(denied(await acquire(svc, j2b)).code).toBe("COUNTER_INTEGRITY_VIOLATION");
    await expectNoTrace(j2b);
    await restore("USER_MONTHLY_SPEND", t2.userId, monthKey, "0", k2.toString());

    // (c) missing USER_DAILY counter with UNKNOWN exposure
    const t3 = await newTenant();
    const a3 = acquired(await acquire(svc, await runningJob(t3)));
    await svc.settleAttempt({ attemptId: a3.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(a3) } });
    intentionalUnknown.add(a3.attempt.attemptId);
    await deleteCounter("USER_DAILY_SPEND", t3.userId, day);
    const j3b = await runningJob(t3);
    expect(denied(await acquire(svc, j3b)).code).toBe("COUNTER_INTEGRITY_VIOLATION");
    await expectNoTrace(j3b);
    await restore("USER_DAILY_SPEND", t3.userId, day, c.toString(), "0");

    // (d) missing GLOBAL_DAILY_FAILED_COST counter (global exposure exists in this period)
    const fc = (await counter("GLOBAL_DAILY_FAILED_COST", "platform", day))!;
    await deleteCounter("GLOBAL_DAILY_FAILED_COST", "platform", day);
    const j4 = await runningJob();
    expect(denied(await acquire(svc, j4)).code).toBe("COUNTER_INTEGRITY_VIOLATION");
    await expectNoTrace(j4);
    await restore("GLOBAL_DAILY_FAILED_COST", "platform", day, fc.reserved, fc.settled);

    // (e) legitimately ZERO history (PROVEN_NOT_SENT contributes nothing): a missing counter is recreated, not an anomaly
    const t5 = await newTenant();
    const a5 = acquired(await acquire(svc, await runningJob(t5)));
    await release(svc, a5);
    await deleteCounter("USER_DAILY_SPEND", t5.userId, day);
    const j5 = await runningJob(t5);
    const r5 = acquired(await acquire(svc, j5));
    await release(svc, r5);

    // the repaired fixtures leave reconstruction consistent once the held reservations are released
    await release(svc, a1);
    expect(await svc.settleAttempt({ attemptId: a3.attempt.attemptId, settlement: { outcome: "PROVEN_NOT_SENT", claim: abandonedFor(a3) } })).toMatchObject({ status: "REJECTED", code: "EVIDENCE_INSUFFICIENT" }); // contradictory evidence (the same ticket was INVOKED): rejected, so unknown is never silently released
    expect(await stateOf(a3.attempt.attemptId)).toBe("UNKNOWN_COST");
    const rep = await svc.reconstructAndCompare({ monthKeys: [monthKey] });
    expect(rep.discrepancies).toEqual([]);
  });

  it("29. spoofed provider, model, execution mode, pricing or ceiling is rejected with no trace", async () => {
    startTest();
    const { svc } = actor();
    const j = await runningJob();
    const bad = (over: Partial<ProviderSendBindings>) => ({ ...j.auth, ...over });
    const frozen = frozenOf(j);
    const cheaper = buildFrozenTokenPricing({ provider: frozen.provider, modelId: frozen.modelId, rates: { ...frozen.rates, outputMicroUsdPerMTok: "1" }, quote: frozen.quote, sources: frozen.sources, lastVerified: frozen.lastVerified })!;
    const cases: [string, Partial<ProviderSendBindings>, string][] = [
      ["provider", { provider: "openai" }, "provider"],
      ["execution mode", { executionMode: "offline_test" }, "executionMode"],
      ["model", { model: "claude-other-1" }, "model"],
      ["cheaper frozen rates", { pricing: cheaper as unknown as Record<string, unknown> }, "pricing"],
      ["ceiling", { estimatedCeilingMicroUsd: c - 1n }, "estimatedCeilingMicroUsd"],
    ];
    for (const [, over, field] of cases) {
      const r = denied(await acquire(svc, j, bad(over)));
      expect(["AUTHORIZATION_MISMATCH", "INVALID_INPUT"]).toContain(r.code);
      if (r.code === "AUTHORIZATION_MISMATCH") expect(JSON.stringify(r.detail)).toContain(field);
      await expectNoTrace(j);
    }
  });

  it("30. manual reconciliation numeric safety: the largest BIGINT is recordable; a second one overflows the aggregate and rolls back", async () => {
    const { monthKey, day } = startTest();
    const o = { userDaily: PG_BIGINT_MAX / 2n, userMonthly: PG_BIGINT_MAX / 2n, global: PG_BIGINT_MAX / 2n, failed: PG_BIGINT_MAX / 2n };
    const { svc } = actor(o);
    const t = await newTenant();
    const mk = async () => {
      const j = await runningJob(t);
      const r = acquired(await acquire(svc, j));
      await svc.settleAttempt({ attemptId: r.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(r) } });
      return r;
    };
    const r1 = await mk();
    const r2 = await mk();
    const huge = (a: bigint) => ({ source: "MANUAL_ADMIN" as const, outcome: "COMPLETED_KNOWN_COST" as const, reconciledBy: "admin-1", reason: "large administrative reconciliation", actualCostMicroUsd: a });
    expect(await svc.reconcileAttempt({ attemptId: r1.attempt.attemptId, reconciliation: huge(PG_BIGINT_MAX - c * 2n) })).toMatchObject({ status: "APPLIED" }); // representable, above the ceiling: recorded exactly
    await expect(svc.reconcileAttempt({ attemptId: r2.attempt.attemptId, reconciliation: huge(PG_BIGINT_MAX - c * 2n) })).rejects.toMatchObject({ code: "ARITHMETIC_OVERFLOW" });
    expect(await stateOf(r2.attempt.attemptId)).toBe("UNKNOWN_COST"); // rolled back atomically
    expect(await svc.reconcileAttempt({ attemptId: r2.attempt.attemptId, reconciliation: huge(PG_BIGINT_MAX + 1n) })).toMatchObject({ status: "REJECTED", code: "INVALID_COST" });
    expect(await counter("USER_DAILY_SPEND", t.userId, day)).toEqual(cnt(c, PG_BIGINT_MAX - c * 2n)); // only r2's reservation remains
    intentionalUnknown.add(r2.attempt.attemptId);
    await parity(svc, monthKey);
  });

  it("31. two independent service instances using the production binding share ONE gate: the cap cannot be bypassed", async () => {
    startTest();
    const a = actor({ cap: 2 }), b = actor({ cap: 2 }), d = actor({ cap: 2 });
    const jobs: RJ[] = [];
    for (let i = 0; i < 6; i++) jobs.push(await runningJob());
    const rs = await Promise.all(jobs.map((j, i) => acquire([a, b, d][i % 3]!.svc, j)));
    const ok = rs.filter((r) => r.status === "ACQUIRED");
    expect(ok).toHaveLength(2); // the approved cap, across all instances
    rs.filter((r) => r.status === "DENIED").forEach((r) => expect(r).toMatchObject({ code: "IN_FLIGHT_CAP" }));
    for (let i = 0; i < 6; i++) if (rs[i]!.status === "DENIED") await expectNoTrace(jobs[i]!);
    await Promise.all(rs.map((r, i) => release([a, b, d][i % 3]!.svc, r)));
  });
  it("32. R3-4C.4C.1: forged or raw-usage evidence is rejected with no trace; genuine sealed known-cost evidence settles exactly once", async () => {
    const { monthKey, day } = startTest();
    const a = actor(), b = actor();
    const j = await runningJob();
    const r = acquired(await acquire(a.svc, j));
    const other = acquired(await acquire(b.svc, await runningJob()));
    const claim = invokedFor(r);
    const id = r.attempt.attemptId;
    const before = await counter("USER_DAILY_SPEND", j.tenant.userId, day);
    expect(before).toEqual(cnt(c, 0n));
    const genuine = knownCost(r, "COMPLETED_KNOWN_COST");
    const forged: Array<[string, unknown, string]> = [
      ["raw usage next to a genuine INVOKED claim (the closed bypass)", { outcome: "COMPLETED_KNOWN_COST", claim, usage: USAGE }, "INVALID_INPUT"],
      ["raw usage next to genuine evidence", { ...genuine, usage: { input_tokens: 1, output_tokens: 1 } }, "INVALID_INPUT"],
      ["fabricated sealed evidence", { outcome: "COMPLETED_KNOWN_COST", claim, evidence: { kind: "SEALED_KNOWN_COST_EVIDENCE" } }, "EVIDENCE_REQUIRED"],
      ["copied evidence", { ...genuine, evidence: { ...genuine.evidence } }, "EVIDENCE_REQUIRED"],
      ["proxied evidence", { ...genuine, evidence: new Proxy(genuine.evidence, {}) }, "EVIDENCE_REQUIRED"],
      ["evidence of ANOTHER attempt", { outcome: "COMPLETED_KNOWN_COST", claim, evidence: knownCost(other, "COMPLETED_KNOWN_COST").evidence }, "EVIDENCE_REQUIRED"],
    ];
    for (const [label, settlement, code] of forged) {
      const res = await a.svc.settleAttempt({ attemptId: id, settlement: settlement as any });
      expect(res, label).toMatchObject({ status: "REJECTED", code });
      expect(await stateOf(id), label).toBe("SEND_AUTHORIZED"); // nothing changed
      expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day), label).toEqual(before);
    }
    // the legitimate sealed evidence still settles (a rejection poisoned nothing), priced by the service from the stored snapshot
    const k = costOf(j);
    expect(await a.svc.settleAttempt({ attemptId: id, settlement: genuine })).toMatchObject({ status: "APPLIED", state: "COMPLETED_KNOWN_COST", actualCostMicroUsd: k.toString() });
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(0n, k));
    // idempotency: a repeated settlement, from either service instance, changes nothing
    expect(await b.svc.settleAttempt({ attemptId: id, settlement: genuine })).toMatchObject({ status: "NOT_APPLIED", currentState: "COMPLETED_KNOWN_COST" });
    expect(await counter("USER_DAILY_SPEND", j.tenant.userId, day)).toEqual(cnt(0n, k));
    // the second attempt is settled with its own genuine evidence, so no authorization is left unresolved
    expect(await b.svc.settleAttempt({ attemptId: other.attempt.attemptId, settlement: knownCost(other, "COMPLETED_KNOWN_COST") })).toMatchObject({ status: "APPLIED" });
    await parity(a.svc, monthKey);
  });

  it("33. R3-4C.4C.1: known-cost FAILURE evidence settles to FAILED_KNOWN_COST with the failed-cost counter; ambiguous UNKNOWN_COST needs no evidence", async () => {
    const { monthKey, day } = startTest();
    const { svc } = actor();
    const j1 = await runningJob(), j2 = await runningJob();
    const f = acquired(await acquire(svc, j1));
    const u = acquired(await acquire(svc, j2));
    const k = costOf(j1);
    const failure = knownCost(f, "FAILED_KNOWN_COST");
    // a transport failure cannot be upgraded to a successful completion through the settlement outcome: no state change
    expect(await svc.settleAttempt({ attemptId: f.attempt.attemptId, settlement: { ...failure, outcome: "COMPLETED_KNOWN_COST" } as any })).toMatchObject({ status: "REJECTED", code: "EVIDENCE_INSUFFICIENT" });
    expect(await stateOf(f.attempt.attemptId)).toBe("SEND_AUTHORIZED");
    expect(await counter("USER_DAILY_SPEND", j1.tenant.userId, day)).toEqual(cnt(c, 0n)); // still reserved: the rejected upgrade changed nothing
    expect(await svc.settleAttempt({ attemptId: f.attempt.attemptId, settlement: failure })).toMatchObject({ status: "APPLIED", state: "FAILED_KNOWN_COST", actualCostMicroUsd: k.toString() });
    // UNKNOWN_COST stays recordable with only a genuine INVOKED claim (never made impossible by the evidence contract)
    expect(await svc.settleAttempt({ attemptId: u.attempt.attemptId, settlement: { outcome: "UNKNOWN_COST", claim: invokedFor(u), errorCategory: "timeout" } })).toMatchObject({ status: "APPLIED", state: "UNKNOWN_COST" });
    intentionalUnknown.add(u.attempt.attemptId);
    expect(await counter("USER_DAILY_SPEND", j2.tenant.userId, day)).toEqual(cnt(c, 0n)); // the unknown exposure stays reserved at the ceiling
    await parity(svc, monthKey);
  });
});
