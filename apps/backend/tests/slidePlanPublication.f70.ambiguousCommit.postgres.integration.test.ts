import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { GenerationJob, PrismaClient } from "@prisma/client";
import type { ProviderSpendService } from "../src/modules/providerSpend/providerSpend.service";
import { createAuthorizedClaudeTransportForTesting } from "../src/modules/claudeTransport/authorizedClaudeTransport";
import { readCommitWitness, type CommitWitness } from "../src/modules/generation/slidePlanPublicationFinalizer";
import { FIX } from "./slideRealPlannerHelpers";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { validExactQuoteDraft } from "../src/lib/slides/experiments/mockClaudeResponses";
import { assertConnectedToExpectedDb, failVisiblyIfRejected, newSessionClient, slidePlanDedicatedPgTestSetup } from "./providerSpendPgTestKit";
import { assertProductionSingletonIsDedicated, registerProductionPrismaClient } from "./providerSpendProdRouting";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { MODEL, USAGE } from "./helpers/claudeTransportFixtures";

/**
 * UX-3C.5A.4B.5.5-Fix4 (D65). REAL-POSTGRES AMBIGUOUS-COMMIT coverage of the Course-first production publication. PREPARED, NOT EXECUTED by the implementer (no database access was authorized).
 * Run it only on the dedicated database `slideplan_r3_c5_test` (guard: SLIDE_PLAN_DB_TEST_URL, the slide-plan dedicated-name policy), with all 24 migrations applied.
 *
 * WHAT IS REAL. `runClaimedJob` of the production worker, the production Slide Plan execution (frozen V2 production quote and job, real provider-spend service and database, the REAL authorized
 * transport with a FAKE SDK object: no network, no credential), the Course-first publication transaction (Course FOR KEY SHARE, fence, Script/Lesson locks, plan insert, credit reconciliation
 * and provider-spend settlement in ONE PostgreSQL transaction) and the real verification transaction (`readCommitWitness`).
 *
 * HOW THE LOSS OF THE COMMIT ACKNOWLEDGEMENT IS SIMULATED (the previously established commit-then-throw approach, no production change). The production client's `$transaction` is wrapped for the
 * duration of ONE test: the REAL transaction runs and PostgreSQL COMMITS it; only THEN the wrapper throws, exactly as a connection lost after COMMIT looks to the caller. Production code is not
 * modified and no production seam is added: the wrapper sits on the client object that production code already calls, and the commit witness is observed through the finalizer's existing
 * `readWitness` dependency (a pass-through that records the REAL witness and returns it unchanged).
 *
 * This is NOT the connection-loss test of slidePlanPublication.f70.postgres.integration.test.ts: there the backend is terminated BEFORE the commit (a rollback), here the commit succeeds.
 *
 * RESIDUE. Rows are never deleted (append-only provider tables). Fixture prefixes: users `f70amb-<8hex>@example.test`, workspaces/courses `f70amb`. The 77 residual `b54-<8hex>` users are
 * neither read nor modified. A fresh database is NOT required, but unresolved SEND_AUTHORIZED attempts left by other suites would consume the concurrent-send cap: the suite fails visibly in
 * beforeAll when any exist (run the provider-spend maintenance first).
 */
const setup = slidePlanDedicatedPgTestSetup();
failVisiblyIfRejected("F70-ambiguous-commit", setup);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TIMINGS = { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000, preflightBudgetMs: 30_000, staleJobTimeoutMs: 600_000, lockTimeoutMs: 1_000 };
// Synthetic limits, deliberately roomy: spend accumulates over the whole suite in one database, and only the tests that set their own limit may reach one.
const LIMITS = { perJobCeilingMicroUsd: 500_000n, globalDailyMicroUsd: 50_000_000n, userDailyMicroUsd: 8_000_000n, userMonthlyMicroUsd: 80_000_000n, globalDailyFailedCostMicroUsd: 12_000_000n, maxConcurrentSends: 2 };

describe.skipIf(!setup.enabled)("UX-3C.5A.4B.5.5-Fix4 F70 ambiguous commit on the real Course-first publication transaction (real Postgres, prepared; not run by the implementer)", () => {
  const clients: PrismaClient[] = [];
  let persistentCount = 0;
  let admin: PrismaClient; // ALSO the production singleton (one pooled connection)
  let probe: PrismaClient; // everything a test reads while the production transaction is open
  let audit: ProviderSpendService;
  let gensvc: typeof import("../src/modules/generation/generation.service");
  let worker: typeof import("../src/modules/generation/generation.worker");
  let prod: typeof import("../src/modules/generation/slidePlanProductionExecution");
  let write: typeof import("../src/modules/lessonPlans/slidePlans.write.service");
  let makeService: () => ProviderSpendService;
  let initialized = false;
  const run = randomUUID().slice(0, 8);
  let seq = 0;
  const restores: (() => void)[] = [];
  const releases: (() => Promise<void>)[] = [];

  const q = async <T>(sql: string): Promise<T[]> => probe.$queryRawUnsafe<T[]>(sql);
  const ok = (text: string) => ({ model: MODEL, content: [{ type: "text", text }], stop_reason: "end_turn", usage: USAGE, _request_id: "req_pg_f70amb" });

  async function newJob(): Promise<{ job: GenerationJob; lessonId: string; scriptId: string; workspaceId: string; courseId: string }> {
    const user = await admin.user.create({ data: { email: `f70amb-${run}-${++seq}@example.test` } });
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: "f70amb" } });
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 10_000_000, reservedCredits: 0 } });
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: "f70amb" } });
    const brief = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: {} } });
    const canon = await admin.canonicalBriefVersion.create({ data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} } });
    const outline = await admin.outlineVersion.create({ data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: "f70amb" } });
    const mod = await admin.module.create({ data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: "m" } });
    const l = await admin.lesson.create({ data: { courseId: course.id, moduleId: mod.id, order: 1, title: "l" } });
    const s = await admin.scriptVersion.create({
      data: { lessonId: l.id, courseId: course.id, outlineVersionId: outline.id, version: 1, status: "APPROVED", approvedAt: new Date(), contentJson: { sections: JSON.parse(JSON.stringify(FIX.script.sections)) } },
    });
    await admin.lesson.update({ where: { id: l.id }, data: { approvedScriptVersionId: s.id } });
    const quote = await gensvc.createGenerationQuote(ws.id, course.id, "slide_plan", { lessonId: l.id });
    const created = await gensvc.createGenerationJob(ws.id, user.id, course.id, { quoteId: quote.id, idempotencyKey: `f70amb-${run}-${++seq}` });
    const at = new Date();
    const cl = await admin.generationJob.updateMany({ where: { id: created.id, status: "QUEUED" }, data: { status: "RUNNING", claimedAt: at, lockedBy: `pg-f70amb-${run}-${seq}`, startedAt: at } });
    expect(cl.count).toBe(1);
    return { job: await admin.generationJob.findUniqueOrThrow({ where: { id: created.id } }), lessonId: l.id, scriptId: s.id, workspaceId: ws.id, courseId: course.id };
  }
  async function draftBody(scriptId: string): Promise<string> {
    const sc = await admin.scriptVersion.findUniqueOrThrow({ where: { id: scriptId } });
    return JSON.stringify(validExactQuoteDraft(buildSentenceIndex(write.buildApprovedScriptInput(sc.id, sc.contentJson as never) as never)));
  }
  /** Real spend service + real authorized transport (fake SDK only); the commit witness is observed through the existing `readWitness` dependency (pass-through). */
  async function wire(svc: ProviderSpendService, body: string) {
    const sdkCalls: unknown[] = [];
    const witnesses: { status: string | null; lockedByPresent: boolean; claimedAtPresent: boolean; planCount: number }[] = [];
    class FakeSdk {
      messages = { create: (b: unknown) => { sdkCalls.push(b); return ok(body); } };
      constructor(_: unknown) {}
    }
    const transport = createAuthorizedClaudeTransportForTesting({
      timings: { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 },
      getApiKey: () => "test-key-not-real",
      deps: { loadSdk: async () => ({ default: FakeSdk as never }) },
    } as never);
    const spend = {
      acquireSend: svc.acquireSend,
      settleAttempt: svc.settleAttempt,
      settleAttemptInTransaction: svc.settleAttemptInTransaction,
      readAttemptSettlement: svc.readAttemptSettlement,
      readAttemptSettlementLocked: svc.readAttemptSettlementLocked,
    };
    const readWitness = async (tx: Parameters<typeof readCommitWitness>[0], jobId: string, b: { lockTimeoutMs: number }): Promise<CommitWitness> => {
      const w = await readCommitWitness(tx, jobId, b); // the REAL witness read; returned unchanged
      witnesses.push({ status: w.job?.status ?? null, lockedByPresent: !!w.job?.lockedBy, claimedAtPresent: !!w.job?.claimedAt, planCount: w.planCount });
      return w;
    };
    prod.installSlidePlanProductionDepsForTests({ spend: spend as never, transport, cancellationPollMs: 60_000, readWitness } as never);
    return { sdkCalls, witnesses };
  }
  /**
   * The PostgreSQL COMMIT succeeds and only then the call REJECTS (a lost acknowledgement). Applies to the FIRST publication-sized transaction that RESOLVES (maxWait <= 1000, timeout <= 4000: the
   * finalizer's publication bounds or the retry's tighter ones); a rejected (rolled back) attempt does not consume the arming. Counts every publication-sized call.
   */
  function commitThenThrowOnFirstPublicationCommit(): { calls: () => { resolved: number; rejected: number; threw: number } } {
    const c = admin as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const real = c.$transaction.bind(admin);
    let armed = true;
    const stat = { resolved: 0, rejected: 0, threw: 0 };
    c.$transaction = async (...a: unknown[]) => {
      const o = a[1] as { maxWait?: number; timeout?: number } | undefined;
      const isPublication = !!o && typeof o.maxWait === "number" && typeof o.timeout === "number" && o.maxWait >= 1 && o.maxWait <= 1000 && o.timeout <= 4000;
      let out: unknown;
      try {
        out = await real(...a);
      } catch (e) {
        if (isPublication) stat.rejected += 1;
        throw e;
      }
      if (isPublication) {
        stat.resolved += 1;
        if (armed) {
          armed = false;
          stat.threw += 1;
          throw new Error("connection lost after commit"); // the commit is durable; the caller sees an error
        }
      }
      return out;
    };
    restores.push(() => { c.$transaction = real; });
    return { calls: () => ({ ...stat }) };
  }
  /** Holds Course FOR UPDATE in a separate single-connection session until released. */
  async function holdCourse(courseId: string) {
    const holder = newSessionClient(setup.url);
    clients.push(holder);
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let held!: () => void;
    const acquired = new Promise<void>((res) => (held = res));
    const done = holder.$transaction(async (tx) => { await tx.$queryRawUnsafe(`SELECT "id" FROM "Course" WHERE "id" = '${courseId.replace(/'/g, "")}' FOR UPDATE`); held(); await gate; }, { timeout: 30_000 });
    await acquired;
    const r = async () => { release(); await done.catch(() => undefined); };
    releases.push(r);
    return { release: r };
  }

  /** The shared outcome contract after the lost acknowledgement. */
  async function expectCommittedExactlyOnce(svc: ProviderSpendService, ctx: Awaited<ReturnType<typeof newJob>>, env: { sdkCalls: unknown[]; witnesses: { status: string | null; lockedByPresent: boolean; claimedAtPresent: boolean; planCount: number }[] }) {
    const jobId = ctx.job.id;
    // (a) exactly ONE persisted SlidePlanVersion for the job, bound to the lesson
    expect(await admin.slidePlanVersion.count({ where: { generationJobId: jobId } })).toBe(1);
    expect(await admin.slidePlanVersion.count({ where: { lessonId: ctx.lessonId } })).toBe(1);
    // (b) the correct terminal GenerationJob state
    const row = await admin.generationJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(row).toMatchObject({ status: "SUCCEEDED", errorCode: null });
    expect(row.completedAt).not.toBeNull();
    expect(typeof row.actualCreditsUsed).toBe("number");
    // (c) exactly ONE applicable customer credit reconciliation: one RESERVE, one CHARGE (= the job's actual credits), one RELEASE (= the unused remainder); the balance is exact
    const ledger = await admin.creditLedgerEntry.findMany({ where: { jobId }, orderBy: { createdAt: "asc" } });
    expect(ledger.map((e) => e.type)).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
    const [reserve, charge, release] = ledger;
    expect(charge!.amount).toBe(row.actualCreditsUsed);
    expect(release!.amount).toBe(reserve!.amount - charge!.amount);
    const bal = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: ctx.workspaceId } });
    expect({ availableCredits: bal.availableCredits, reservedCredits: bal.reservedCredits }).toEqual({ availableCredits: 10_000_000 - charge!.amount, reservedCredits: 0 });
    // (d) exactly ONE provider-spend settlement: one attempt, COMPLETED_KNOWN_COST, and the counters reconstruct exactly
    const attempts = await q<{ state: string }>(`SELECT "state"::text AS state FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`);
    expect(attempts).toEqual([{ state: "COMPLETED_KNOWN_COST" }]);
    const month = (await q<{ m: string }>(`SELECT "userMonthKey" AS m FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`))[0]!.m;
    const rep = await svc.reconstructAndCompare({ monthKeys: [month] });
    expect(rep.discrepancies, JSON.stringify(rep.discrepancies)).toEqual([]);
    // (e) the DURABLE commit witness: the verification read the committed job (SUCCEEDED, same claim) and exactly one plan, once
    expect(env.witnesses).toEqual([{ status: "SUCCEEDED", lockedByPresent: true, claimedAtPresent: true, planCount: 1 }]);
    // (f) no repeated provider invocation
    expect(env.sdkCalls.length).toBe(1);
    // (g) no duplicate evidence consumption / settlement: executing the SAME claimed job again sends nothing, settles nothing and changes no row
    const snapshot = JSON.stringify([await q(`SELECT * FROM "CreditLedgerEntry" WHERE "jobId" = '${jobId}' ORDER BY "createdAt"`), await q(`SELECT "state"::text AS s FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`)]);
    await worker.runClaimedJob(ctx.job).catch(() => undefined);
    expect(env.sdkCalls.length).toBe(1);
    expect(env.witnesses).toHaveLength(1); // the repeat never reached a publication, hence never a verification
    expect(await admin.slidePlanVersion.count({ where: { generationJobId: jobId } })).toBe(1);
    expect(JSON.stringify([await q(`SELECT * FROM "CreditLedgerEntry" WHERE "jobId" = '${jobId}' ORDER BY "createdAt"`), await q(`SELECT "state"::text AS s FROM "ProviderExecutionAttempt" WHERE "jobId" = '${jobId}'`)])).toBe(snapshot);
  }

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
    const t = await q<{ a: string | null; b: string | null }>(`SELECT (SELECT conname FROM pg_constraint WHERE conname = 'ProviderExecutionAttempt_period_matches_authorization') AS a, to_regclass('"ProviderSpendCounter"')::text AS b`);
    if (!t[0]?.a || !t[0]?.b) throw new Error("apply the full migration history (24 migrations) to this dedicated database first");
    const inflight = await q<{ n: number }>(`SELECT count(*)::int AS n FROM "ProviderExecutionAttempt" WHERE "state" = 'SEND_AUTHORIZED'`);
    if (inflight[0]!.n !== 0) throw new Error(`${inflight[0]!.n} unresolved SEND_AUTHORIZED attempt(s) exist in this database; run the provider-spend expiry maintenance first (they would consume the concurrent-send cap)`);
    audit = makeService();
    persistentCount = clients.length;
    initialized = true;
  }, 120_000);

  afterEach(async () => {
    for (const r of restores.splice(0)) r(); // the production client is ALWAYS restored
    for (const r of releases.splice(0)) await r().catch(() => undefined);
    if (!initialized) return;
    prod.clearSlidePlanProductionDepsForTests();
    worker.installSpendMaintenancePort(undefined);
    const owned = clients.splice(persistentCount);
    const results = await Promise.allSettled(owned.map((c) => c.$disconnect()));
    if (results.some((r) => r.status === "rejected")) throw new Error("a test-owned client did not disconnect");
  }, 30_000);

  afterAll(async () => {
    try {
      if (initialized) {
        prod.clearSlidePlanProductionDepsForTests();
        worker.installSpendMaintenancePort(undefined);
      }
    } finally {
      const results = await Promise.allSettled(clients.map((c) => c.$disconnect()));
      // eslint-disable-next-line no-unsafe-finally -- a failed cleanup must fail the suite
      if (results.some((r) => r.status === "rejected")) throw new Error("afterAll: a client did not disconnect cleanly");
      void audit;
    }
  });

  it("AMB-1. the REAL worker publication transaction COMMITS and its acknowledgement is lost: verification proves COMMITTED; one plan, SUCCEEDED, one CHARGE and one RELEASE, one settlement, one provider call, ONE publication transaction (no retry), nothing consumed twice", async () => {
    const svc = makeService();
    const ctx = await newJob();
    const env = await wire(svc, await draftBody(ctx.scriptId));
    const spy = commitThenThrowOnFirstPublicationCommit();
    await worker.runClaimedJob(ctx.job);
    expect(spy.calls()).toEqual({ resolved: 1, rejected: 0, threw: 1 }); // exactly ONE publication-sized transaction ran, it committed, and its acknowledgement was dropped: never re-run
    await expectCommittedExactlyOnce(svc, ctx, env);
  }, 120_000);

  it("AMB-2. a Course-lock TIMEOUT (attempt 1), the bounded retry COMMITS, and ITS acknowledgement is lost: still exactly one plan / charge / release / settlement / provider call; the ambiguous commit is NOT retried", async () => {
    const svc = makeService();
    const ctx = await newJob();
    const env = await wire(svc, await draftBody(ctx.scriptId));
    const spy = commitThenThrowOnFirstPublicationCommit();
    const held = await holdCourse(ctx.courseId);
    const op = worker.runClaimedJob(ctx.job);
    // Observe, do not guess the timing: attempt 1 waits at the Course statement (transaction start T1); after its 1 s lock timeout the retry is a NEW transaction (start T2 != T1) that waits at the
    // same statement. Only then is the holder released, so the retry's lock wait ends and the retry commits. (A bounded wait: the whole sequence is inside the 5 s publication window.)
    const waiting = () => q<{ x: string | null }>(`SELECT xact_start::text AS x FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%"Course"%FOR KEY SHARE%' AND pid <> pg_backend_pid()`);
    let first: string | null = null;
    const t0 = Date.now();
    for (;;) {
      const rows = await waiting();
      if (rows[0]?.x) {
        if (first === null) first = rows[0].x;
        else if (rows[0].x !== first) break; // the retry (a new transaction) is now waiting
      }
      if (Date.now() - t0 > 4_500) throw new Error("barrier timeout: the retry never started waiting for the Course lock");
      await sleep(25);
    }
    await held.release();
    await op;
    expect(spy.calls()).toEqual({ resolved: 1, rejected: 1, threw: 1 }); // attempt 1 rolled back at the Course statement; the retry committed and was never repeated
    await expectCommittedExactlyOnce(svc, ctx, env);
  }, 120_000);
});
