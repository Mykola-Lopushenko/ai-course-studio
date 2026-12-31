import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { freezeQuoteExecutionModeForTests, worldQuoteStore } from "./helpers/slidePlanOfflineFixture";
import { makeDb, makeWorld, resetWorld, seedWorld } from "./helpers/slidePlanGenerationDb";
import { FIX } from "./slideRealPlannerHelpers";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { faithfulSummaryDraft, invalidSourceDraft, validExactQuoteDraft } from "../src/lib/slides/experiments/mockClaudeResponses";
import { createAuthorizedClaudeTransportForTesting, type AuthorizedCallInput, type AuthorizedCallResult, type TransportRuntime } from "../src/modules/claudeTransport/authorizedClaudeTransport";
import { takeProviderSendTicketIssuer, normalizeFirstSettlement } from "../src/modules/providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { authorizationFingerprintOf } from "../src/modules/providerSpend/providerSpend.serialize";
import type { AttemptSettlementView } from "../src/modules/providerSpend/providerSpend.service";
import { MODEL, PRICING, USAGE, utcText } from "./helpers/claudeTransportFixtures";

/**
 * A4-R3-4C.5B. The WIRED production slide_plan path: the REAL worker (`claimNextJob`/`runClaimedJob`), REAL dispatcher, REAL coordinator,
 * REAL authorized transport, REAL tickets/claims/sealed evidence and REAL R3-3 persistence, against the in-memory Prisma stand-in with a
 * FAKE SDK (no network, no credentials, no paid call). The SPEND SERVICE is an in-memory model of the durable contract (conditional
 * transitions, ownership re-read from the job row, one attempt per job, settlements validated by the REAL normalizeFirstSettlement).
 * It is NOT proof of PostgreSQL behaviour: row locks, the unique indexes and the counters are covered by the prepared real-Postgres
 * file (R3-4C.5C). `PRODUCTION_EXECUTION_READY` stays false; availability is the NODE_ENV=test input seam.
 */
const world = makeWorld();
const fakeDb = makeDb(world);
(globalThis as { prisma?: unknown }).prisma = fakeDb;
const svcP = import("../src/modules/generation/generation.service");
const workerP = import("../src/modules/generation/generation.worker");
const prodP = import("../src/modules/generation/slidePlanProductionExecution");
const execP = import("../src/modules/generation/slidePlanExecution");
const availP = import("../src/modules/slidePlanAvailability/slidePlanAvailability");
const writeP = import("../src/modules/lessonPlans/slidePlans.write.service");
const envP = import("../src/config/env");

const SRC = join(__dirname, "..", "src");
const src = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const issue = takeProviderSendTicketIssuer();
const TIMINGS = { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 };
const WALL0 = Date.UTC(2026, 10, 25, 10, 0, 0, 0);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Yields to the event loop until `cond` holds (bounded, no wall-clock delay). */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 20_000; i++) { if (cond()) return; await new Promise<void>((r) => setImmediate(r)); }
  throw new Error(`barrier timeout: ${what}`);
}

class FakeRuntime implements TransportRuntime {
  mono = 100_000;
  private next = 1;
  timers = new Map<number, { at: number; fn: () => void }>();
  monoNowMs() { return this.mono; }
  wallNowMs() { return WALL0 + (this.mono - 100_000); }
  setTimer(fn: () => void, ms: number) { const id = this.next++; this.timers.set(id, { at: this.mono + ms, fn }); return id; }
  clearTimer(id: unknown) { this.timers.delete(id as number); }
}

type Att = { jobId: string; fingerprint: string; pricing: Record<string, unknown>; state: string; reserved: boolean; cost: string | null; usage: { i: number; o: number; cw: number; cr: number } | null; errorCategory: string | null };
function makeSpend(rt: FakeRuntime) {
  const attempts = new Map<string, Att>();
  const byJob = new Map<string, string>();
  const log = { acquire: 0, settle: 0, read: 0, applied: 0 };
  const hooks = {
    deny: null as null | string,
    settleThrows: 0,
    inTxThrows: 0,
    inTxThrowsAfterApply: 0,
    commitThenThrow: 0,
    settleReject: false,
    readThrows: false,
    readOverride: null as null | Partial<AttemptSettlementView>,
    beforeSettle: null as null | ((a: Att) => void),
    afterSettle: null as null | (() => void),
    afterAcquire: null as null | (() => Promise<void> | void),
  };
  const txLog = { settleTx: 0, lockedRead: 0 };
  const applySettlement = (attemptId: string, settlement: any, inTx: boolean): any => {
    const a = attempts.get(attemptId)!;
    hooks.beforeSettle?.(a);
    if (hooks.settleReject) return { status: "REJECTED" as const, code: "EVIDENCE_INVALID" as any, field: "x" } as any;
    const px = parseFrozenTokenPricing(a.pricing as any, { provider: "anthropic", modelId: MODEL })!;
    const nrm = normalizeFirstSettlement({ attemptId, jobId: a.jobId, authorizationFingerprint: a.fingerprint }, px, settlement);
    if (!nrm.ok) return { status: "REJECTED" as const, code: nrm.code as any } as any;
    if (a.state !== "SEND_AUTHORIZED") return { status: "NOT_APPLIED" as const, attemptId, currentState: a.state } as any;
    const before = { ...a };
    const v = nrm.value;
    a.state = v.to;
    a.reserved = v.to === "UNKNOWN_COST";
    a.cost = v.actualCostMicroUsd === null ? null : v.actualCostMicroUsd.toString(10);
    a.usage = v.usage ? { i: v.usage.inputTokens, o: v.usage.outputTokens, cw: v.usage.cacheCreationInputTokens, cr: v.usage.cacheReadInputTokens } : null;
    a.errorCategory = v.metadata.errorCategory ?? null;
    log.applied++;
    world.events.push("spend.settle");
    if (inTx) world.undo.push(() => { Object.assign(a, before); log.applied--; });
    if (!inTx && hooks.commitThenThrow > 0) { hooks.commitThenThrow--; throw new Error("connection lost after commit"); }
    if (!inTx) hooks.afterSettle?.();
    return { status: "APPLIED" as const, attemptId, state: a.state as any, actualCostMicroUsd: a.cost, overrunMicroUsd: null };
  };
  let n = 0;
  const port = {
    async acquireSend(input: any) {
      log.acquire++;
      if (hooks.deny) return { status: "DENIED" as const, code: hooks.deny as any, retryable: false };
      const job = world.jobs.find((j) => j.id === input.jobId);
      if (!job || job.status !== "RUNNING" || job.lockedBy !== input.ownership.workerId || !job.claimedAt || job.claimedAt.getTime() !== input.ownership.claimedAt.getTime())
        return { status: "DENIED" as const, code: "OWNERSHIP_LOST" as const, retryable: false };
      if (byJob.has(input.jobId)) return { status: "DENIED" as const, code: "ATTEMPT_ALREADY_EXISTS" as const, retryable: false };
      const attemptId = `att-${++n}`;
      const fingerprint = authorizationFingerprintOf(input.authorization);
      attempts.set(attemptId, { jobId: input.jobId, fingerprint, pricing: input.authorization.pricing, state: "SEND_AUTHORIZED", reserved: true, cost: null, usage: null, errorCategory: null });
      byJob.set(input.jobId, attemptId);
      const ticket = issue({ attemptId, jobId: input.jobId, authorizationFingerprint: fingerprint }, { sendAuthorizedAt: utcText(rt.wallNowMs()), inFlightUntil: utcText(rt.wallNowMs() + 160_000) }, { wallMs: rt.wallNowMs(), monoMs: rt.mono });
      if (hooks.afterAcquire) await hooks.afterAcquire();
      return { status: "ACQUIRED" as const, attempt: { attemptId, jobId: input.jobId, authorizationFingerprint: fingerprint } as any, ticket };
    },
    async settleAttempt({ attemptId, settlement }: { attemptId: string; settlement: any }) {
      log.settle++;
      if (hooks.settleThrows > 0) { hooks.settleThrows--; throw new Error("db down"); }
      return applySettlement(attemptId, settlement, false);
    },
    /** R3-4C.5B.3: the SAME settlement inside the caller's open transaction; a rollback of that transaction undoes it (world.undo). */
    async settleAttemptInTransaction(_tx: unknown, { attemptId, settlement }: { attemptId: string; settlement: any }) {
      txLog.settleTx++;
      if (hooks.inTxThrows > 0) { hooks.inTxThrows--; throw new Error("db down inside the transaction"); }
      const applied = applySettlement(attemptId, settlement, true);
      if (hooks.inTxThrowsAfterApply > 0) { hooks.inTxThrowsAfterApply--; throw new Error("failure after the settlement inside the transaction"); }
      return applied;
    },
    /** R3-4C.5B.4: the same read inside the verification transaction (the real service also takes the attempt row lock). Counted as a read. */
    async readAttemptSettlementLocked(_tx: unknown, attemptId: string): Promise<AttemptSettlementView | null> {
      txLog.lockedRead++;
      return port.readAttemptSettlement(attemptId);
    },
    async readAttemptSettlement(attemptId: string): Promise<AttemptSettlementView | null> {
      log.read++;
      if (hooks.readThrows) throw new Error("read failed");
      const a = attempts.get(attemptId);
      if (!a) return null;
      return {
        attemptId, jobId: a.jobId, authorizationFingerprint: a.fingerprint, state: a.state as any, actualCostMicroUsd: a.cost,
        inputTokens: a.usage?.i ?? null, outputTokens: a.usage?.o ?? null, cacheCreationInputTokens: a.usage?.cw ?? null, cacheReadInputTokens: a.usage?.cr ?? null,
        errorCategory: a.errorCategory, httpStatus: null, reconciliationSource: null, ...(hooks.readOverride ?? {}),
      };
    },
    async expireInFlightAuthorizations() {
      const ids: string[] = [];
      for (const [id, a] of attempts) if (a.state === "SEND_AUTHORIZED") { a.state = "UNKNOWN_COST"; a.reserved = true; ids.push(id); }
      return { expiredAttemptIds: ids };
    },
  };
  /** The exact accounting the counters would hold (the model keeps no counters): failed-cost settled = sum of FAILED_KNOWN_COST costs; reserved = SEND_AUTHORIZED + UNKNOWN_COST. */
  const counters = () => {
    let failedCostSettled = 0n; let completedSettled = 0n; let reserved = 0;
    for (const a of attempts.values()) {
      if (a.state === "FAILED_KNOWN_COST") failedCostSettled += BigInt(a.cost!);
      if (a.state === "COMPLETED_KNOWN_COST") completedSettled += BigInt(a.cost!);
      if (a.state === "SEND_AUTHORIZED" || a.state === "UNKNOWN_COST") reserved++;
    }
    return { failedCostSettled: failedCostSettled.toString(), completedSettled: completedSettled.toString(), reserved };
  };
  return { port, attempts, log, hooks, txLog, counters };
}

let buildApprovedScriptInput: (typeof import("../src/modules/lessonPlans/slidePlans.write.service"))["buildApprovedScriptInput"];
function idx() {
  const lesson = world.lessons.find((l) => l.id === "L1")!;
  const sc = world.scripts.find((x) => x.id === lesson.approvedScriptVersionId)!;
  return buildSentenceIndex(buildApprovedScriptInput(sc.id, sc.contentJson) as never);
}
const realFetch = (globalThis as { fetch?: unknown }).fetch;
let networkCalls = 0;
let curJobId = "";
const jobRow = () => world.jobs.find((x) => x.id === curJobId)!;
beforeEach(async () => {
  await installAvailableSlidePlanForTests(); // trusted INPUT through the NODE_ENV=test seam; the readiness constant stays false
  buildApprovedScriptInput = (await writeP).buildApprovedScriptInput;
  resetWorld(world);
  seedWorld(world);
  for (const sc of world.scripts) sc.contentJson = { sections: clone(FIX.script.sections) };
  (await prodP).clearSlidePlanProductionDepsForTests();
  (await execP).clearSlidePlanOfflineRuntimeForTests();
  (await workerP).installSpendMaintenancePort(undefined);
  networkCalls = 0;
  (globalThis as { fetch?: unknown }).fetch = () => { networkCalls++; throw new Error("network attempted"); };
});
afterEach(async () => {
  (await prodP).clearSlidePlanProductionDepsForTests();
});
afterAll(() => { (globalThis as { fetch?: unknown }).fetch = realFetch; });

const okSdk = (text: string, over: Record<string, unknown> = {}) => ({ model: MODEL, content: [{ type: "text", text }], stop_reason: "end_turn", usage: USAGE, _request_id: "req_abc123", ...over });
interface Opts {
  body?: () => string;
  sdk?: (body: any, options: any) => unknown;
  getApiKey?: () => string | undefined;
  tamper?: (i: AuthorizedCallInput) => AuthorizedCallInput;
  pollMs?: number;
  mono?: () => number;
  wall?: () => number;
  /** R3-4D.5.C.3: holds the SDK loader (after authorization, before invocation) until the promise settles. */
  loadGate?: Promise<void>;
}
async function arrange(o: Opts = {}) {
  const rt = new FakeRuntime();
  const spend = makeSpend(rt);
  const sdkCalls: unknown[] = [];
  const handler = o.sdk ?? (() => okSdk(o.body ? o.body() : JSON.stringify(validExactQuoteDraft(idx()))));
  class FakeSdk { messages = { create: (body: any, options: any) => { sdkCalls.push(body); return handler(body, options); } }; constructor(_: unknown) {} }
  const real = createAuthorizedClaudeTransportForTesting({ timings: TIMINGS, getApiKey: o.getApiKey ?? (() => "test-key-not-real"), deps: { loadSdk: async () => { if (o.loadGate) await o.loadGate; return { default: FakeSdk as any }; } }, runtime: rt });
  const transport = { execute: (i: AuthorizedCallInput): Promise<AuthorizedCallResult> => real.execute(o.tamper ? o.tamper(i) : i) };
  (await prodP).installSlidePlanProductionDepsForTests({ spend: spend.port, transport, cancellationPollMs: o.pollMs ?? 60_000, ...(o.mono ? { monotonicNowMs: o.mono } : {}), ...(o.wall ? { wallNowMs: o.wall } : {}) });
  return { rt, spend, sdkCalls };
}
/** F46: quote and job creation now run in the shared intake transaction ({ maxWait: 5000, timeout: 10000 }); the assertions below are about the worker's own transactions. */
const isIntakeTx = (o: unknown): boolean => (o as { maxWait?: number; timeout?: number } | undefined)?.maxWait === 5000 && (o as { timeout?: number }).timeout === 10000;
async function makeJob(key = "k1") {
  const { createGenerationQuote, createGenerationJob } = await svcP;
  const q = await createGenerationQuote("WS1", "C1", "slide_plan", { lessonId: "L1" });
  const j = await createGenerationJob("WS1", "U1", "C1", { quoteId: q.id, idempotencyKey: key });
  const { claimNextJob } = await workerP;
  const claimedRow = await claimNextJob("w-" + key);
  expect(claimedRow?.id).toBe(j.id);
  curJobId = j.id;
  // Prisma returns DETACHED copies; the in-memory stand-in returns the live row, so the worker is given a copy (the Date keeps its identity).
  return { q, claimed: { ...claimedRow! }, row: world.jobs.find((x) => x.id === j.id)! };
}
async function run(key = "k1") {
  const made = await makeJob(key);
  await (await workerP).runClaimedJob(made.claimed);
  return made;
}
/** Claims the job, THEN applies `prep` (so job creation and the claim are not affected), then runs it. */
async function runPrepared(prep: () => void, key = "k1") {
  const made = await makeJob(key);
  prep();
  await (await workerP).runClaimedJob(made.claimed);
  return made;
}
const only = (s: ReturnType<typeof makeSpend>) => [...s.attempts.values()][0]!;
const settled = (a: Att) => ({ state: a.state, reserved: a.reserved });

describe("successful wired execution (atomic financial publication, R3-4C.5B.3)", () => {
  it("1. genuine authorization, ONE fake SDK call; the shared transaction commits plan + terminal job + settlement TOGETHER (settlement is its last statement)", async () => {
    const f = await arrange();
    const { row } = await run();
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.log).toEqual({ acquire: 1, settle: 0, read: 0, applied: 1 }); // no pre-publication settlement and no post-settlement confirmation read
    expect(f.spend.txLog.settleTx).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(only(f.spend).usage).toEqual({ i: 1000, o: 500, cw: 0, cr: 0 });
    expect(f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: only(f.spend).cost, reserved: 0 });
    expect(row).toMatchObject({ status: "SUCCEEDED", errorCode: null });
    expect(row.actualCreditsUsed).toBeGreaterThan(0); // R3-4C.6B: the customer is charged from the validated usage (exact amounts: the R3-4C.6B block below)
    expect(world.plans).toHaveLength(1);
    expect(world.plans[0]).toMatchObject({ generationJobId: row.id, approvalStatus: "PENDING_REVIEW", sourceType: "AI_GENERATED" });
    expect(world.events.indexOf("plan.create")).toBeGreaterThan(-1);
    expect(world.events.indexOf("spend.settle")).toBeGreaterThan(world.events.indexOf("plan.create")); // the settlement follows the persistence inside the SAME transaction
    expect(world.events).not.toContain("ROLLBACK");
    expect(world.txOptions.filter((o) => o !== undefined && !isIntakeTx(o))).toEqual([{ maxWait: 1000, timeout: 4000 }]); // explicit, inside half of the 10,000 ms persistence budget (the global default is untouched)
    expect(networkCalls).toBe(0);
  });
});

describe("authorization and isolation (nothing is sent)", () => {
  it("2. availability denial (the shared gate says unavailable): no authorization, no SDK call", async () => {
    const f = await arrange();
    const made = await makeJob();
    await installAvailableSlidePlanForTests({ productionExecutionReady: false }); // the job already exists; execution re-checks the gate
    await (await workerP).runClaimedJob(made.claimed);
    expect(made.row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(f.spend.log.acquire).toBe(0);
    expect(f.sdkCalls.length).toBe(0);
    expect(world.plans).toHaveLength(0);
    // R3-4D.4 (Q4, AC13-AC16): the denial also releases the WHOLE reservation (exactly RESERVE then RELEASE, no CHARGE) and requeues nothing.
    expect(ledgerOf()).toEqual([["RESERVE", made.q.estimatedCredits], ["RELEASE", made.q.estimatedCredits]]);
    expect(wsBalance()).toEqual({ availableCredits: START, reservedCredits: 0 });
    expect(world.jobs).toHaveLength(1);
  });
  it("2b. R3-4D.4: an offline_test job never enters the production coordinator, even with production dependencies installed: unavailable, zero authorization, zero SDK, full release", async () => {
    const f = await arrange();
    const { createGenerationQuote, createGenerationJob } = await svcP;
    const q = await createGenerationQuote("WS1", "C1", "slide_plan", { lessonId: "L1" });
    await freezeQuoteExecutionModeForTests(worldQuoteStore(world), q.id); // explicit test-only fixture, before the real job creation
    const j = await createGenerationJob("WS1", "U1", "C1", { quoteId: q.id, idempotencyKey: "k-off" });
    const claimed = (await (await workerP).claimNextJob("w-off"))!;
    await (await workerP).runClaimedJob({ ...claimed });
    expect(world.jobs.find((x) => x.id === j.id)).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" }); // no offline runtime in this suite
    expect(f.spend.log.acquire).toBe(0);
    expect(f.sdkCalls.length).toBe(0);
    expect(world.plans).toHaveLength(0);
    expect(ledgerOf()).toEqual([["RESERVE", q.estimatedCredits], ["RELEASE", q.estimatedCredits]]);
  });
  it("2c. R3-4D.4: a valid legacy V1 job/quote pair never starts production execution (unavailable, zero authorization, zero SDK, full release)", async () => {
    const f = await arrange();
    const made = await makeJob("k-v1");
    for (const snap of [made.claimed.inputSnapshot, world.quotes[0]!.costDriversJson] as Record<string, unknown>[]) {
      snap.snapshotVersion = "r3-4a-slide-plan-job-snapshot-1"; // test-only historical-state setup (in place: the claimed copy shares the object)
      delete snap.executionMode;
    }
    await (await workerP).runClaimedJob(made.claimed);
    expect(made.row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(f.spend.log.acquire).toBe(0);
    expect(f.sdkCalls.length).toBe(0);
    expect(ledgerOf()).toEqual([["RESERVE", made.q.estimatedCredits], ["RELEASE", made.q.estimatedCredits]]);
  });
  it("2d. R3-4D.4: a quote/job execution-mode or version mismatch is a snapshot-validation failure before any authorization", async () => {
    for (const [i, mismatch] of [
      (quote: Record<string, unknown>) => void (quote.executionMode = "offline_test"),
      (quote: Record<string, unknown>) => void (quote.snapshotVersion = "r3-4a-slide-plan-job-snapshot-1"),
      (quote: Record<string, unknown>) => void delete quote.executionMode,
    ].entries()) {
      resetWorld(world);
      seedWorld(world);
      for (const sc of world.scripts) sc.contentJson = { sections: clone(FIX.script.sections) };
      const f = await arrange();
      const made = await makeJob(`k-mm${i}`);
      // R3-4D.4.D.2.1: the in-memory stand-in stores `inputSnapshot` by REFERENCE to the quote's `costDriversJson`, so the quote and the job initially share ONE object and editing
      // the quote would silently edit the job too (a consistent offline_test pair, which is legitimately UNAVAILABLE, not a mismatch). Real PostgreSQL stores two separate JSON values, so
      // the quote is given its own copy first; the job (and the claimed row) keep the original valid V2 production snapshot.
      expect(world.quotes[0]!.costDriversJson).toBe(made.claimed.inputSnapshot); // documents the aliasing being removed
      world.quotes[0]!.costDriversJson = clone(world.quotes[0]!.costDriversJson);
      expect(world.quotes[0]!.costDriversJson).not.toBe(made.claimed.inputSnapshot);
      mismatch(world.quotes[0]!.costDriversJson as Record<string, unknown>);
      expect(made.claimed.inputSnapshot, String(i)).toMatchObject({ snapshotVersion: "r3-4a-slide-plan-job-snapshot-2", executionMode: "production" }); // the job side is untouched
      expect(world.jobs.find((x) => x.id === made.claimed.id)!.inputSnapshot, String(i)).toMatchObject({ snapshotVersion: "r3-4a-slide-plan-job-snapshot-2", executionMode: "production" });
      await (await workerP).runClaimedJob(made.claimed);
      expect(made.row, String(i)).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID" });
      expect(f.spend.log.acquire, String(i)).toBe(0);
      expect(f.spend.attempts.size, String(i)).toBe(0); // no provider attempt
      expect(world.plans, String(i)).toHaveLength(0); // no publication
      expect(wsBalance(), String(i)).toEqual({ availableCredits: START, reservedCredits: 0 });
      expect(f.sdkCalls.length, String(i)).toBe(0);
      expect(ledgerOf(), String(i)).toEqual([["RESERVE", made.q.estimatedCredits], ["RELEASE", made.q.estimatedCredits]]);
    }
  });
  it("3. financial denial from the durable gate: no attempt, no SDK call", async () => {
    const f = await arrange();
    f.spend.hooks.deny = "RESERVATION_INVALID";
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(f.spend.log).toEqual({ acquire: 1, settle: 0, read: 0, applied: 0 });
    expect(f.spend.attempts.size).toBe(0);
    expect(f.sdkCalls.length).toBe(0);
  });
  it("4. request verification failure: authorized, NOT sent, PROVEN_NOT_SENT, exposure released", async () => {
    const f = await arrange({ tamper: (i) => ({ ...i, request: { ...(i.request as object), maxTokens: 1 } }) });
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(f.sdkCalls.length).toBe(0);
    expect(f.spend.log).toEqual({ acquire: 1, settle: 1, read: 0, applied: 1 });
    expect(settled(only(f.spend))).toEqual({ state: "PROVEN_NOT_SENT", reserved: false });
  });
  it("5. missing production dependencies never fall through to a sending path; readiness is false; the MODE-AWARE selector is exact", async () => {
    const p = await prodP;
    p.clearSlidePlanProductionDepsForTests();
    // R3-4D.4: the old process-wide fallback ("offline" whenever nothing was installed and readiness was false) is gone. The FROZEN mode of the job decides which
    // path may run; installed dependencies decide only whether it can. A production-required job without production dependencies is unavailable, never offline.
    expect(p.selectSlidePlanExecutionPath("production")).toBe("unavailable");
    expect(p.selectSlidePlanExecutionPath("offline_test")).toBe("offline");
    const { row } = await run(); // an ordinary (production-required) job
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect((await availP).PRODUCTION_EXECUTION_READY).toBe(false);
    const code = stripComments(src("modules/generation/slidePlanProductionExecution.ts"));
    expect(code).not.toMatch(/PRODUCTION_EXECUTION_READY/); // the readiness constant never defines (or relaxes) the frozen requirement
    expect(code).toMatch(/if \(mode === "offline_test"\) return "offline";\s*return productionDeps \? "production" : "unavailable";/);
    await arrange();
    expect(p.selectSlidePlanExecutionPath("production")).toBe("production");
    expect(p.selectSlidePlanExecutionPath("offline_test")).toBe("offline"); // installed production dependencies never take an offline_test job
  });
  it("6. the production dependency seam installs ONLY when NODE_ENV is exactly test", async () => {
    const p = await prodP;
    const env = (await envP).env as unknown as Record<string, unknown>;
    const deps: any = { spend: { acquireSend() {}, settleAttempt() {}, readAttemptSettlement() {} }, transport: { execute() {} } };
    const saved = env.NODE_ENV;
    try {
      for (const value of ["production", "development", undefined, "Test"]) {
        env.NODE_ENV = value;
        expect(() => p.installSlidePlanProductionDepsForTests(deps)).toThrow(/NODE_ENV is test/);
      }
    } finally {
      env.NODE_ENV = saved;
    }
    expect(p.selectSlidePlanExecutionPath("production")).toBe("unavailable"); // the refused installs left nothing behind
  });
  it("7. the experimental and offline paths stay isolated; no direct SDK, no legacy transport, no authorization phrase", () => {
    const code = stripComments(src("modules/generation/slidePlanProductionExecution.ts"));
    expect(code).not.toMatch(/ExperimentalAuthorization|createExperimentalAuthorization|AUTHORIZATION_PHRASE|installSlidePlanOfflineRuntimeForTests|PlannerTransport|claudeMessagesTransport|@anthropic-ai\/sdk|runSlidePlanStage\(/);
    const exec = stripComments(src("modules/generation/slidePlanExecution.ts"));
    expect(exec).not.toMatch(/slidePlanProductionExecution|slidePlanSendCoordinator|authorizedClaudeTransport/);
    expect(exec).toMatch(/const EXECUTION_MODE = "offline_test"/);
    const coord = stripComments(src("modules/generation/slidePlanSendCoordinator.ts"));
    expect(coord).not.toMatch(/@anthropic-ai\/sdk|@prisma\/client|lib\/prisma|process\.env/);
  });
});

describe("financial outcomes (exact SDK count, settlement, durable state, reservation)", () => {
  it("8. known-cost REJECTED verdict (draft with invalid sources): FAILED_KNOWN_COST, response-rejected, no plan, no publication", async () => {
    const f = await arrange({ body: () => JSON.stringify(invalidSourceDraft(idx())) });
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_INVALID_PLAN" });
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.log).toEqual({ acquire: 1, settle: 1, read: 1, applied: 1 });
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(only(f.spend).errorCategory).toBe("response-rejected");
    expect(only(f.spend).cost).toMatch(/^[0-9]+$/);
    expect(world.plans).toHaveLength(0);
  });
  it("9. valid usage with unusable content (not JSON): FAILED_KNOWN_COST, FAILED_VALIDATION, one SDK call", async () => {
    const f = await arrange({ body: () => "this is not json" });
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_INVALID_PLAN" });
    expect(f.sdkCalls.length).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(world.plans).toHaveLength(0);
  });
  it("10. a truncated answer (stop_reason max_tokens) is a priceable failure at the transport: FAILED_KNOWN_COST (response-stop-reason), TRANSPORT_ERROR, no verdict needed, no plan", async () => {
    const f = await arrange({ sdk: () => okSdk(JSON.stringify(validExactQuoteDraft(idx())), { stop_reason: "max_tokens" }) });
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_TRANSPORT_ERROR" });
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.log).toMatchObject({ acquire: 1, settle: 1, applied: 1 });
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(only(f.spend).errorCategory).toBe("response-stop-reason");
    expect(world.plans).toHaveLength(0);
  });
  it("11. UNKNOWN_COST (the SDK call fails): exposure stays reserved, never PROVEN_NOT_SENT, no publication", async () => {
    const f = await arrange({ sdk: () => { throw new Error("socket hang up"); } });
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_TRANSPORT_ERROR" });
    expect(f.sdkCalls.length).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
    expect(world.plans).toHaveLength(0);
  });
  it("12. genuine PROVEN_NOT_SENT (missing credentials): SDK never invoked, reservation released", async () => {
    const f = await arrange({ getApiKey: () => undefined });
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(f.sdkCalls.length).toBe(0);
    expect(settled(only(f.spend))).toEqual({ state: "PROVEN_NOT_SENT", reserved: false });
  });
  it("13. transport rejection yields NO settlement evidence: the attempt stays SEND_AUTHORIZED and reserved until the sweep makes it UNKNOWN_COST", async () => {
    const f = await arrange({ tamper: (i) => ({ ...i, authorization: { ...(i.authorization as object), model: "other-model" } }) });
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_TRANSPORT_ERROR" });
    expect(f.sdkCalls.length).toBe(0);
    expect(f.spend.log.settle).toBe(0);
    expect(settled(only(f.spend))).toEqual({ state: "SEND_AUTHORIZED", reserved: true });
    expect(await f.spend.port.expireInFlightAuthorizations()).toEqual({ expiredAttemptIds: ["att-1"] });
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// R3-4C.6B (approved F3/F4; PASS and NEEDS_HUMAN_REVIEW are billable on successful publication). The in-memory stand-in observes the ledger rows and the
// balance cache of the SAME shared transaction (rollback restores them), so the assertions below are about the real worker/coordinator/finalizer wiring.
// It is NOT proof of PostgreSQL behaviour (row locks, constraints, concurrency): that is the prepared real-Postgres file. Expected values are computed by an
// INDEPENDENT BigInt reference (cost from the attempt's own frozen rates; credits by floor-then-adjust division), never by calling the production helper.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const MIL = 1_000_000n;
const refProviderCost = (pricing: any, u: { i: number; o: number; cw: number; cr: number }): bigint => {
  const c = (tokens: number, rate: unknown) => { const n = BigInt(tokens) * BigInt(rate as never); return (n + MIL - 1n) / MIL; };
  const r = pricing.rates;
  return c(u.i, r.inputMicroUsdPerMTok) + c(u.o, r.outputMicroUsdPerMTok) + c(u.cw, r.cacheWriteMicroUsdPerMTok) + c(u.cr, r.cacheReadMicroUsdPerMTok);
};
/** credits = ceil(cost / (1 - margin) / creditValue) in integers, via floor-then-adjust (deliberately not the production formulation), uncapped. */
const refUncappedCredits = (cost: bigint, ppm: bigint, microUsdPerCredit: bigint): bigint => {
  const num = cost * MIL; const den = (MIL - ppm) * microUsdPerCredit;
  let c = num / den; if (c * den < num) c += 1n; return c;
};
const frozenOf = (row: { inputSnapshot?: unknown }) => {
  const c = (row.inputSnapshot as { ceiling: { targetGrossMarginPpm: number; microUsdPerCredit: number; reservedCredits: number } }).ceiling;
  return { ppm: BigInt(c.targetGrossMarginPpm), per: BigInt(c.microUsdPerCredit), reserved: BigInt(c.reservedCredits) };
};
const ledgerOf = () => world.ledger.map((l: any) => [l.type, l.amount] as [string, number]);
const wsBalance = () => { const b = world.balances.get("WS1")!; return { availableCredits: b.availableCredits, reservedCredits: b.reservedCredits }; };
const START = 1_000_000;

describe("R3-4C.6B customer credit billing: frozen pricing, exact integers, capped at the reservation (approved F3, F4)", () => {
  /** Runs one production job whose provider response carries `usage` and checks the exact customer/provider financial state. */
  async function billed(opts: { body?: () => string; usage?: Record<string, number>; spare?: boolean } = {}) {
    let usage: Record<string, number> = opts.usage ?? USAGE;
    const body = opts.body ?? (() => JSON.stringify(validExactQuoteDraft(idx())));
    const f = await arrange({ sdk: () => okSdk(body(), { usage }) });
    const made = await makeJob();
    const fz = frozenOf(made.row);
    return { f, made, fz, setUsage: (u: Record<string, number>) => { usage = u; }, go: async () => { await (await workerP).runClaimedJob(made.claimed); } };
  }
  /** The smallest input-token count whose independent credit figure reaches `target` credits (costs are monotonic in tokens). */
  function tokensForCredits(pricing: any, fz: { ppm: bigint; per: bigint }, target: bigint, o = 500): number {
    let lo = 0; let hi = 2_000_000_000;
    while (lo < hi) { const mid = Math.floor((lo + hi) / 2); const c = refUncappedCredits(refProviderCost(pricing, { i: mid, o, cw: 0, cr: 0 }), fz.ppm, fz.per); if (c >= target) hi = mid; else lo = mid + 1; }
    return lo;
  }
  const pricingOf = (f: Awaited<ReturnType<typeof arrange>>) => only(f.spend).pricing;

  it("B1. PASS: the actual credits are charged from the frozen snapshot and validated usage; the rest of the reservation is released; the plan is published; the provider cost is recorded in full", async () => {
    const t = await billed();
    await t.go();
    const row = t.made.row;
    const cost = refProviderCost(pricingOf(t.f), { i: 1000, o: 500, cw: 0, cr: 0 });
    const expected = refUncappedCredits(cost, t.fz.ppm, t.fz.per);
    expect(expected >= 1n && expected < t.fz.reserved).toBe(true); // a genuine nonzero charge strictly below the reservation
    expect(row).toMatchObject({ status: "SUCCEEDED", errorCode: null, actualCreditsUsed: Number(expected) });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(expected)], ["RELEASE", Number(t.fz.reserved - expected)]]);
    expect(wsBalance()).toEqual({ availableCredits: START - Number(expected), reservedCredits: 0 });
    expect((row.usageMetadataJson as any).slidePlanExecution.billedCredits).toBe(row.actualCreditsUsed); // consistent
    expect(world.plans).toHaveLength(1);
    expect(settled(only(t.f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(only(t.f.spend).cost).toBe(cost.toString(10)); // the provider cost is the real cost, independent of the customer figure
    expect(refProviderCost({ rates: PRICING.rates }, { i: 1000, o: 500, cw: 0, cr: 0 })).toBe(cost); // the rates used by B4/B5 are the attempt's frozen rates
    expect(t.f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: cost.toString(10), reserved: 0 });
    expect(t.f.sdkCalls.length).toBe(1);
  });
  it("B2. NEEDS_HUMAN_REVIEW is billable exactly like PASS (same usage, same charge)", async () => {
    const t = await billed({ body: () => JSON.stringify(faithfulSummaryDraft(idx())) });
    await t.go();
    expect(world.plans[0]).toMatchObject({ validationState: "NEEDS_HUMAN_REVIEW", approvalStatus: "PENDING_REVIEW" });
    const expected = refUncappedCredits(refProviderCost(pricingOf(t.f), { i: 1000, o: 500, cw: 0, cr: 0 }), t.fz.ppm, t.fz.per);
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: Number(expected) });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(expected)], ["RELEASE", Number(t.fz.reserved - expected)]]);
  });
  it("B3. frozen pricing: a LIVE configuration change after the job was created does not change the charge (margin and credit value come from the snapshot)", async () => {
    const t = await billed();
    const env = (await envP).env as unknown as Record<string, unknown>;
    const saved = { m: env.TARGET_GROSS_MARGIN, u: env.USD_PER_CREDIT };
    try { env.TARGET_GROSS_MARGIN = 0.1; env.USD_PER_CREDIT = 0.5; await t.go(); } finally { env.TARGET_GROSS_MARGIN = saved.m; env.USD_PER_CREDIT = saved.u; }
    const expected = refUncappedCredits(refProviderCost(pricingOf(t.f), { i: 1000, o: 500, cw: 0, cr: 0 }), t.fz.ppm, t.fz.per);
    expect(t.fz.ppm).toBe(500_000n); expect(t.fz.per).toBe(10_000n);
    expect(t.made.row.actualCreditsUsed).toBe(Number(expected));
  });
  it("B4. actual credits EQUAL to the reservation: the whole reservation is charged and nothing positive is released", async () => {
    const t = await billed();
    const probe = { rates: PRICING.rates };
    const i = tokensForCredits(probe, t.fz, t.fz.reserved);
    t.setUsage({ input_tokens: i, output_tokens: 500 });
    await t.go();
    const cost = refProviderCost(probe, { i, o: 500, cw: 0, cr: 0 });
    expect(refUncappedCredits(cost, t.fz.ppm, t.fz.per)).toBe(t.fz.reserved); // exactly the reservation, by construction
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: Number(t.fz.reserved) });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(t.fz.reserved)]]); // no zero-value RELEASE
    expect(wsBalance()).toEqual({ availableCredits: START - Number(t.fz.reserved), reservedCredits: 0 });
    expect(only(t.f.spend).cost).toBe(cost.toString(10));
  });
  it("B4b. REACHABILITY (contract-valid usage): the worst case the quote ceiling itself assumes (input = inputTokensWithMargin, output = maxOutputTokens) is a valid usage, costs exactly the frozen ceiling and converts to the reservation; equality is reached without any synthetic token count", async () => {
    const t = await billed();
    const c = (t.made.row.inputSnapshot as any).ceiling as { inputTokensWithMargin: number; maxOutputTokens: number; maxProviderCostMicroUsd: number; reservedCredits: number };
    const usage = { input_tokens: c.inputTokensWithMargin, output_tokens: c.maxOutputTokens };
    t.setUsage(usage);
    await t.go();
    const cost = refProviderCost({ rates: PRICING.rates }, { i: usage.input_tokens, o: usage.output_tokens, cw: 0, cr: 0 });
    const credits = refUncappedCredits(cost, t.fz.ppm, t.fz.per);
    expect(credits).toBe(t.fz.reserved); // EQUAL: the worst case lies in the interval (reserved-1, reserved] x (1e6-ppm) x per / 1e6 (ceiling cost 189,216 uUSD in (189,000; 192,000] for 64 credits at 3,000 uUSD per credit)
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(t.fz.reserved)]]); // the whole reservation is charged, no zero-value RELEASE
    expect(cost).toBe(BigInt(c.maxProviderCostMicroUsd)); // the ceiling is, by construction, this worst case at the same frozen rates
    expect(credits <= t.fz.reserved).toBe(true);
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: Number(credits) });
    expect(only(t.f.spend).cost).toBe(cost.toString(10));
  });
  // Above the reservation. CONTRACT-VALID usage: every field is a non-negative integer, input stays far below the model's 1,000,000-token context window and
  // output is the request's own max_tokens. It exceeds the ESTIMATE the ceiling used (the ceiling is "ESTIMATED_MAXIMUM_NOT_AN_ACTUAL_CHARGE"), which is exactly
  // what the cap exists for: no production limit, price, ceiling or transport validation is changed to produce it.
  for (const spare of [true, false]) {
    it(`B5${spare ? "a" : "b"}. actual credits ABOVE the reservation (${spare ? "spare credits available" : "no spare credits"}): the charge is capped at the reservation, nothing extra is taken, no negative balance, no pause; the full provider cost is recorded`, async () => {
      const t = await billed();
      const c = (t.made.row.inputSnapshot as any).ceiling as { inputTokensWithMargin: number; maxOutputTokens: number };
      const probe = { rates: PRICING.rates };
      const i = 2 * c.inputTokensWithMargin; // the provider counted twice the estimated input: contract-valid (<= 1,000,000), above the quote
      expect(i).toBeLessThanOrEqual(1_000_000);
      t.setUsage({ input_tokens: i, output_tokens: c.maxOutputTokens });
      if (!spare) world.balances.get("WS1")!.availableCredits = 0; // after the reservation was taken
      await t.go();
      const cost = refProviderCost(probe, { i, o: c.maxOutputTokens, cw: 0, cr: 0 });
      expect(refUncappedCredits(cost, t.fz.ppm, t.fz.per) > t.fz.reserved).toBe(true); // genuinely above
      expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: Number(t.fz.reserved) });
      expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(t.fz.reserved)]]);
      expect(wsBalance()).toEqual({ availableCredits: spare ? START - Number(t.fz.reserved) : 0, reservedCredits: 0 });
      expect(world.plans).toHaveLength(1);
      expect(only(t.f.spend).cost).toBe(cost.toString(10)); // NOT capped to the customer reservation
      expect(t.f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: cost.toString(10), reserved: 0 });
    });
  }
  it("B5c. SYNTHETIC defensive stress test (NOT a realistic provider response): an absurd usage (twice the input that exactly reaches the reservation, ~1.5M tokens) is still capped and fully recorded", async () => {
    const t = await billed();
    const probe = { rates: PRICING.rates };
    const i = tokensForCredits(probe, t.fz, t.fz.reserved) * 2;
    t.setUsage({ input_tokens: i, output_tokens: 500 });
    await t.go();
    const cost = refProviderCost(probe, { i, o: 500, cw: 0, cr: 0 });
    expect(refUncappedCredits(cost, t.fz.ppm, t.fz.per) > t.fz.reserved).toBe(true);
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: Number(t.fz.reserved) });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(t.fz.reserved)]]);
    expect(only(t.f.spend).cost).toBe(cost.toString(10));
  });
  it("B6. a valid response with ZERO reported usage and zero cost charges zero credits and releases the whole reservation (existing ledger convention)", async () => {
    const t = await billed({ usage: { input_tokens: 0, output_tokens: 0 } });
    await t.go();
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: 0 });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", 0], ["RELEASE", Number(t.fz.reserved)]]);
    expect(wsBalance()).toEqual({ availableCredits: START, reservedCredits: 0 });
  });

  // ---- fail-closed conversion through the REAL production branch (6B.1). Reached ONLY through existing seams and contract-valid values: the quote reads the
  // margin and the credit value from configuration and freezes them into the snapshot (the snapshot schema allows ppm 999,999 and 1 microUSD per credit); the
  // SDK usage is a contract-valid safe integer pair. cost x 1,000,000 / ((1,000,000 - ppm) x per) then exceeds Number.MAX_SAFE_INTEGER, so the exact conversion
  // returns null for a REAL priced response. No hook, no bypass, no change to snapshot validation.
  it("B17. fail closed through the production branch: a valid response whose cost cannot be converted to a safe credit figure is NOT published and NOT charged; sanitized SLIDE_PLAN_INTERNAL_ERROR; genuine REJECTED outcome keeps the known provider cost; the whole reservation is released; no second invocation", async () => {
    const env = (await envP).env as unknown as Record<string, unknown>;
    const saved = { m: env.TARGET_GROSS_MARGIN, u: env.USD_PER_CREDIT };
    const usage = { input_tokens: 2_000_000_000, output_tokens: 1_000_000_000 }; // contract-valid integers (< 2^31); never realistic, but accepted by the evidence contract
    const f = await arrange({ sdk: () => okSdk(JSON.stringify(validExactQuoteDraft(idx())), { usage }) });
    let made: Awaited<ReturnType<typeof makeJob>>;
    try {
      env.TARGET_GROSS_MARGIN = 0.999999; env.USD_PER_CREDIT = 0.000001;
      world.balances.get("WS1")!.availableCredits = 10 ** 13; // the (huge) frozen reservation of this configuration must be affordable
      made = await makeJob();
    } finally { env.TARGET_GROSS_MARGIN = saved.m; env.USD_PER_CREDIT = saved.u; }
    const fz = frozenOf(made.row);
    expect(fz.ppm).toBe(999_999n); expect(fz.per).toBe(1n);
    await (await workerP).runClaimedJob(made.claimed);
    const cost = refProviderCost({ rates: PRICING.rates }, { i: usage.input_tokens, o: usage.output_tokens, cw: 0, cr: 0 });
    expect(cost * MIL > BigInt(Number.MAX_SAFE_INTEGER) * (MIL - fz.ppm) * fz.per).toBe(true); // independently: the credit figure is genuinely not a safe integer
    expect((await prodP).customerCreditsForActualCost(cost, { targetGrossMarginPpm: 999_999, microUsdPerCredit: 1 }, Number(fz.reserved))).toBeNull();
    expect(made.row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(String(made.row.errorMessage ?? "")).not.toMatch(/MAX_SAFE|RangeError|cannot be converted|9007199254740991/); // sanitized
    expect(world.plans).toHaveLength(0);
    expect(ledgerOf()).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]); // no CHARGE; the whole reservation released through the fenced failure path
    expect(wsBalance()).toEqual({ availableCredits: 10 ** 13, reservedCredits: 0 });
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false }); // the genuine REJECTED outcome: known provider cost preserved
    expect(only(f.spend).cost).toBe(cost.toString(10));
    expect(f.sdkCalls.length).toBe(1);
    await (await workerP).runClaimedJob(made.claimed).catch(() => undefined);
    expect(f.sdkCalls.length).toBe(1); // no second provider invocation
    expect(ledgerOf()).toHaveLength(2);
  });

  // ---- failures: F4 (no customer charge; the whole reservation is released through the fenced failure path; provider exposure independent) ----
  const released = (reserved: bigint) => {
    expect(ledgerOf()).toEqual([["RESERVE", Number(reserved)], ["RELEASE", Number(reserved)]]);
    expect(wsBalance()).toEqual({ availableCredits: START, reservedCredits: 0 });
    expect(world.plans).toHaveLength(0);
  };
  it("B7. rejected response with KNOWN provider cost: no customer charge, full release; FAILED_KNOWN_COST keeps the real cost", async () => {
    const t = await billed({ body: () => JSON.stringify(invalidSourceDraft(idx())) });
    await t.go();
    released(t.fz.reserved);
    expect(settled(only(t.f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(t.f.spend.counters()).toEqual({ failedCostSettled: only(t.f.spend).cost, completedSettled: "0", reserved: 0 });
    expect(BigInt(only(t.f.spend).cost!) > 0n).toBe(true);
  });
  it("B8. provider invocation failure (UNKNOWN cost): no customer charge, full release; the provider exposure stays reserved independently", async () => {
    const f = await arrange({ sdk: () => { throw new Error("socket hang up"); } });
    const made = await makeJob(); await (await workerP).runClaimedJob(made.claimed);
    released(frozenOf(made.row).reserved);
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
    expect(f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: "0", reserved: 1 });
  });
  it("B9. proven request NOT sent: no customer charge, full release, provider exposure released", async () => {
    const f = await arrange({ getApiKey: () => undefined });
    const made = await makeJob(); await (await workerP).runClaimedJob(made.claimed);
    released(frozenOf(made.row).reserved);
    expect(settled(only(f.spend))).toEqual({ state: "PROVEN_NOT_SENT", reserved: false });
    expect(f.sdkCalls.length).toBe(0);
  });
  it("B10. provider authorization DENIED: no send, no attempt, no customer charge, full release", async () => {
    const f = await arrange(); f.spend.hooks.deny = "RESERVATION_INVALID";
    const made = await makeJob(); await (await workerP).runClaimedJob(made.claimed);
    released(frozenOf(made.row).reserved);
    expect(f.sdkCalls.length).toBe(0);
    expect(f.spend.attempts.size).toBe(0);
  });

  // ---- the atomic publication transaction with a NONZERO customer charge ----
  it("B11. rollback AFTER the customer reconciliation and the tentative provider settlement were applied: the charge does not persist; the fenced failure path releases the reservation ONCE; the provider cost is recorded once", async () => {
    const t = await billed();
    t.f.spend.hooks.inTxThrowsAfterApply = 1;
    await t.go();
    released(t.fz.reserved);
    expect(t.made.row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(settled(only(t.f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(t.f.spend.counters()).toEqual({ failedCostSettled: only(t.f.spend).cost, completedSettled: "0", reserved: 0 });
    expect(t.f.sdkCalls.length).toBe(1);
  });
  it("B12. the customer reconciliation write ITSELF fails (a CHARGE attempt inside the transaction): everything rolls back, one release, FAILED_KNOWN_COST, no plan", async () => {
    const t = await billed();
    world.failLedgerCreate = true; world.failLedgerOnce = true;
    await t.go();
    released(t.fz.reserved);
    expect(t.made.row.status).toBe("FAILED");
    expect(settled(only(t.f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
  });
  it("B13. the commit succeeded but its acknowledgement was LOST: exactly one CHARGE, one RELEASE, one plan, one COMPLETED_KNOWN_COST; nothing more is charged, released or settled", async () => {
    const t = await billed();
    world.commitThenThrow = true;
    await t.go();
    const expected = refUncappedCredits(refProviderCost(pricingOf(t.f), { i: 1000, o: 500, cw: 0, cr: 0 }), t.fz.ppm, t.fz.per);
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: Number(expected) });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(expected)], ["RELEASE", Number(t.fz.reserved - expected)]]);
    expect(world.plans).toHaveLength(1);
    expect(settled(only(t.f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(t.f.spend.log).toEqual({ acquire: 1, settle: 0, read: 1, applied: 1 }); // the verification only READS; no second settlement
    expect(t.f.sdkCalls.length).toBe(1);
  });
  it("B14. an unreadable witness after a committed nonzero charge: unresolved, nothing more is charged, released or settled", async () => {
    const t = await billed();
    world.commitThenThrow = true; world.witnessThrows = true;
    await t.go();
    expect(t.made.row.status).toBe("SUCCEEDED");
    expect(ledgerOf().map((e) => e[0])).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
    expect(world.plans).toHaveLength(1);
    expect(t.f.spend.log.settle).toBe(0);
  });
  it("B15. a repeat execution of the same job cannot send again and cannot charge or release again", async () => {
    const t = await billed();
    await t.go();
    const before = JSON.stringify([ledgerOf(), wsBalance()]);
    const p = await prodP;
    await expect(p.runSlidePlanJob(fakeDb, t.made.claimed, world.quotes.find((q) => q.id === t.made.claimed.quoteId)! as never)).rejects.toMatchObject({ code: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    await (await workerP).runClaimedJob(t.made.claimed).catch(() => undefined); // the fenced worker paths are no-ops on a finished job
    expect(JSON.stringify([ledgerOf(), wsBalance()])).toBe(before);
    expect(t.f.sdkCalls.length).toBe(1);
    expect(world.plans).toHaveLength(1);
  });
  it("B16. ownership lost during the call: no plan and no customer action by THIS worker (the reservation stays outstanding; recovery is R3-4D); the known provider cost is still recorded", async () => {
    const f = await arrange({ sdk: () => { jobRow().lockedBy = "other-worker"; return okSdk(JSON.stringify(validExactQuoteDraft(idx()))); } });
    const made = await makeJob(); await (await workerP).runClaimedJob(made.claimed);
    expect(ledgerOf()).toEqual([["RESERVE", Number(frozenOf(made.row).reserved)]]);
    expect(world.plans).toHaveLength(0);
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
  });

  // -----------------------------------------------------------------------------------------------------------------------------------------------------
  // Fix4 (D67). The Course-first publication under NONZERO, contract-derived financial amounts: expected values come from the SAME reference pricing / settlement functions B1 uses
  // (refProviderCost, refUncappedCredits and the frozen snapshot), never from literals, and never from a forced outcome.
  // -----------------------------------------------------------------------------------------------------------------------------------------------------
  const f70TimeoutErr = () => {
    const e = new Error("Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`") as Error & { code: string; meta: { code: string }; clientVersion: string };
    Object.defineProperty(e, "name", { value: "PrismaClientKnownRequestError" });
    e.code = "P2010";
    e.meta = { code: "55P03" };
    e.clientVersion = "test";
    return e;
  };
  const f70CourseLocks = () => world.events.filter((e) => e === "lock:Course:FOR KEY SHARE").length;
  /** The exact, contract-derived amounts of one billed production job (usage 1000 input / 500 output tokens, as B1). */
  function f70Amounts(t: Awaited<ReturnType<typeof billed>>) {
    const cost = refProviderCost(pricingOf(t.f), { i: 1000, o: 500, cw: 0, cr: 0 });
    const charge = refUncappedCredits(cost, t.fz.ppm, t.fz.per);
    const release = t.fz.reserved - charge;
    expect(cost > 0n && charge >= 1n && release >= 1n).toBe(true); // a genuine nonzero provider cost, nonzero CHARGE and nonzero RELEASE (the reservation is only partly consumed)
    return { cost, charge, release };
  }

  it("F70-B1. Course-first success with NONZERO amounts: exact CHARGE, RELEASE, balances, provider cost and spend counters; the Course lock precedes the fence, the plan and the settlement; one provider call", async () => {
    const t = await billed();
    world.events.length = 0;
    await t.go();
    const { cost, charge, release } = f70Amounts(t);
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", errorCode: null, actualCreditsUsed: Number(charge) });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(charge)], ["RELEASE", Number(release)]]);
    expect(wsBalance()).toEqual({ availableCredits: START - Number(charge), reservedCredits: 0 }); // available = start - charge (the reservation moved out and the unused part came back); nothing left reserved
    expect(Number(charge) + Number(release)).toBe(Number(t.fz.reserved)); // the reservation is exactly consumed: charge + release
    expect(only(t.f.spend).cost).toBe(cost.toString(10));
    expect(settled(only(t.f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(t.f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: cost.toString(10), reserved: 0 });
    expect(t.f.spend.log).toEqual({ acquire: 1, settle: 0, read: 0, applied: 1 }); // exactly one provider-spend settlement, in the shared transaction
    expect(t.f.sdkCalls.length).toBe(1);
    expect(world.plans).toHaveLength(1);
    expect(f70CourseLocks()).toBe(1);
    const at = (n: string) => world.events.indexOf(n);
    expect(at("lock:Course:FOR KEY SHARE")).toBeGreaterThanOrEqual(0);
    expect(at("lock:Course:FOR KEY SHARE")).toBeLessThan(at("job.fence"));
    expect(at("job.fence")).toBeLessThan(at("plan.create"));
    expect(at("plan.create")).toBeLessThan(at("spend.settle"));
  });

  it("F70-B2. ONE Course-lock timeout, then success: the SAME nonzero amounts (one CHARGE, one RELEASE, one settlement), the provider is called ONCE, and the retry is the only extra Course statement", async () => {
    const t = await billed();
    world.events.length = 0;
    world.courseLockFailure = { times: 1, error: f70TimeoutErr };
    await t.go();
    const { cost, charge, release } = f70Amounts(t);
    expect(f70CourseLocks()).toBe(2);
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: Number(charge) });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(charge)], ["RELEASE", Number(release)]]);
    expect(wsBalance()).toEqual({ availableCredits: START - Number(charge), reservedCredits: 0 });
    expect(t.f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: cost.toString(10), reserved: 0 });
    expect(t.f.spend.log).toEqual({ acquire: 1, settle: 0, read: 0, applied: 1 });
    expect(t.f.sdkCalls.length).toBe(1);
    expect(world.plans).toHaveLength(1);
    expect(world.events.filter((e) => e === "job.fence")).toHaveLength(1); // the failed first attempt never reached the fence
  });

  it("F70-B3. TWO Course-lock timeouts (nonzero known provider cost): a CONFIRMED rollback, the WHOLE reservation released once, the failed-cost counter holds the exact provider cost, no plan, no charge, one provider call", async () => {
    const t = await billed();
    world.courseLockFailure = { times: 2, error: f70TimeoutErr };
    await t.go();
    const cost = refProviderCost(pricingOf(t.f), { i: 1000, o: 500, cw: 0, cr: 0 });
    expect(cost > 0n).toBe(true);
    expect(t.made.row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_PERSISTENCE_FAILED" });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["RELEASE", Number(t.fz.reserved)]]); // no CHARGE; exactly one full release
    expect(wsBalance()).toEqual({ availableCredits: START, reservedCredits: 0 });
    expect(settled(only(t.f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(only(t.f.spend).cost).toBe(cost.toString(10));
    expect(t.f.spend.counters()).toEqual({ failedCostSettled: cost.toString(10), completedSettled: "0", reserved: 0 });
    expect(world.plans).toHaveLength(0);
    expect(f70CourseLocks()).toBe(2);
    expect(t.f.sdkCalls.length).toBe(1);
  });

  it("F70-B4. a Course-lock timeout, the retry's commit succeeds but its ACKNOWLEDGEMENT is lost: verification finds the durable witness; exactly one CHARGE, one RELEASE, one plan, one settlement; NO third publication attempt; one provider call", async () => {
    const t = await billed();
    world.events.length = 0;
    world.courseLockFailure = { times: 1, error: f70TimeoutErr };
    world.commitThenThrow = true;
    await t.go();
    const { charge, release } = f70Amounts(t);
    expect(f70CourseLocks()).toBe(2); // attempt 1 (timeout) + the retry; the ambiguous commit is never retried
    expect(t.made.row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: Number(charge) });
    expect(ledgerOf()).toEqual([["RESERVE", Number(t.fz.reserved)], ["CHARGE", Number(charge)], ["RELEASE", Number(release)]]);
    expect(world.plans).toHaveLength(1);
    expect(settled(only(t.f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(t.f.spend.log).toEqual({ acquire: 1, settle: 0, read: 1, applied: 1 }); // the verification only READS; no second settlement
    expect(t.f.sdkCalls.length).toBe(1);
    expect(world.events.filter((e) => e === "job.fence")).toHaveLength(1);
  });
});

describe("R3-4C.6B customerCreditsForActualCost (numeric safety, exact integers, never above the reservation)", () => {
  const P = { targetGrossMarginPpm: 400_000, microUsdPerCredit: 10_000 };
  const call = async (cost: bigint, pricing = P, reserved = 50) => (await prodP).customerCreditsForActualCost(cost, pricing, reserved);
  it("U1. zero cost is zero credits; any positive cost rounds UP to at least one credit", async () => {
    expect(await call(0n)).toBe(0);
    expect(await call(1n)).toBe(1);
    expect(await call(6_000n)).toBe(1);   // exactly one credit: 6,000 / (1 - 0.4) / 10,000 = 1
    expect(await call(6_001n)).toBe(2);   // one micro-USD over the boundary rounds up
  });
  it("U2. below, equal to and above the reservation (above is capped at the reservation, never more)", async () => {
    expect(await call(60_000n)).toBe(10);
    expect(await call(300_000n)).toBe(50);       // exactly the reservation
    expect(await call(300_001n)).toBe(50);       // above: capped
    expect(await call(9_000_000_000n)).toBe(50);
  });
  it("U3. matches an independent exact reference across boundaries and pseudo-random costs, and is deterministic", async () => {
    const ref = (c: bigint, ppm: bigint, per: bigint, cap: bigint) => { const num = c * MIL; const den = (MIL - ppm) * per; let q = num / den; if (q * den < num) q += 1n; return q > cap ? cap : q; };
    let x = 12345n;
    for (let n = 0; n < 300; n++) {
      x = (x * 6364136223846793005n + 1442695040888963407n) % (1n << 62n);
      const cost = n % 3 === 0 ? x % 1_000_000_000n : x % 200_000n;
      const ppm = [0, 500_000, 400_000, 999_999][n % 4]!; const per = [1, 7, 10_000, 123_457][n % 4]!; const cap = [1, 50, 5_000, 1_000_000_000][(n >> 2) % 4]!;
      const want = ref(cost, BigInt(ppm), BigInt(per), BigInt(cap));
      const got = await call(cost, { targetGrossMarginPpm: ppm, microUsdPerCredit: per }, cap);
      expect(BigInt(got!), `cost=${cost} ppm=${ppm} per=${per} cap=${cap}`).toBe(want);
      expect(await call(cost, { targetGrossMarginPpm: ppm, microUsdPerCredit: per }, cap)).toBe(got); // deterministic
    }
  });
  it("U4. intermediate precision: costs whose product with 1,000,000 exceeds 2^53 are still exact", async () => {
    const cost = BigInt(Number.MAX_SAFE_INTEGER); // 9,007,199,254,740,991
    const want = (() => { const num = cost * MIL; const den = 600_000n * 10_000n; let q = num / den; if (q * den < num) q += 1n; return q; })();
    const cap = Number.MAX_SAFE_INTEGER;
    expect(BigInt((await call(cost, P, cap))!)).toBe(want);
    expect(cost * MIL > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true); // the intermediate product genuinely exceeded the safe-integer range
  });
  it("U5. unsafe or invalid cost fails closed (null): negative, above the safe-integer range, not a bigint", async () => {
    const f = (await prodP).customerCreditsForActualCost;
    expect(f(-1n, P, 50)).toBeNull();
    expect(f(BigInt(Number.MAX_SAFE_INTEGER) + 1n, P, 50)).toBeNull();
    expect(f(2n ** 63n, P, 50)).toBeNull();
    expect(f(100 as unknown as bigint, P, 50)).toBeNull();
    expect(f(undefined as unknown as bigint, P, 50)).toBeNull();
  });
  it("U6. invalid pricing or reservation fails closed (null), never zero and never a saturated value", async () => {
    for (const bad of [
      { targetGrossMarginPpm: 1_000_000, microUsdPerCredit: 10_000 }, { targetGrossMarginPpm: -1, microUsdPerCredit: 10_000 },
      { targetGrossMarginPpm: 0.5, microUsdPerCredit: 10_000 }, { targetGrossMarginPpm: 400_000, microUsdPerCredit: 0 },
      { targetGrossMarginPpm: 400_000, microUsdPerCredit: 1.5 }, { targetGrossMarginPpm: Number.NaN, microUsdPerCredit: 10_000 },
    ]) expect(await call(5_000n, bad as never)).toBeNull();
    expect(await call(5_000n, P, 0)).toBeNull();
    expect(await call(5_000n, P, -3)).toBeNull();
    expect(await call(5_000n, P, 2.5)).toBeNull();
  });
  it("U7. source order: the charge is calculated once from the FROZEN snapshot before ACCEPTED; an unusable conversion fails closed through the genuine REJECTED outcome; no live pricing is read", () => {
    const s = stripComments(src("modules/generation/slidePlanProductionExecution.ts"));
    expect(s).not.toMatch(/actualCreditsUsed:\s*0/);
    expect(s).not.toMatch(/billedCredits:\s*0/);
    expect(s).not.toMatch(/TARGET_GROSS_MARGIN|USD_PER_CREDIT/);
    expect(s).toMatch(/snap\.ceiling\.targetGrossMarginPpm/);
    expect(s).toMatch(/snap\.ceiling\.microUsdPerCredit/);
    expect(s).toMatch(/snap\.reservedCredits/);
    expect(s.match(/customerCreditsForActualCost\(/g)!.length).toBe(2); // the definition and exactly ONE call site
    const call = s.indexOf("customerCreditsForActualCost(priced");
    const nullCheck = s.indexOf("billed === null");
    const accepted = s.indexOf('verdict = "ACCEPTED"');
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(nullCheck);
    expect(nullCheck).toBeLessThan(accepted);
    expect(s.slice(nullCheck, nullCheck + 120)).toMatch(/SLIDE_PLAN_INTERNAL_ERROR/);
    const offline = stripComments(src("modules/generation/slidePlanExecution.ts"));
    expect(offline).toMatch(/actualCreditsUsed:\s*0,/); // the offline/mock path still bills zero
  });
});

describe("durable settlement confirmation (C1) for the REJECTED verdict: a failure is reported as the typed failure only if the expected FAILED_KNOWN_COST is confirmed", () => {
  const rej = (): { body: () => string } => ({ body: () => JSON.stringify(invalidSourceDraft(idx())) });
  const denied = (f: Awaited<ReturnType<typeof arrange>>, row: any) => {
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(world.plans).toHaveLength(0);
    expect(f.sdkCalls.length).toBe(1);
  };
  it("14. failure before commit: the single re-attempt applies and the typed failure is confirmed", async () => {
    const f = await arrange(rej()); f.spend.hooks.settleThrows = 1;
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_INVALID_PLAN" });
    expect(f.spend.log).toMatchObject({ settle: 2, applied: 1 });
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(f.sdkCalls.length).toBe(1);
  });
  it("15. commit followed by a caller-visible exception: NOT_APPLIED is accepted ONLY because the durable state matches exactly", async () => {
    const f = await arrange(rej()); f.spend.hooks.commitThenThrow = 1;
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_INVALID_PLAN" });
    expect(f.spend.log).toMatchObject({ settle: 2, applied: 1, read: 1 });
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
  });
  it("16. NOT_APPLIED after UNKNOWN_COST (the sweeper won): never confirmed, exposure stays reserved", async () => {
    const f = await arrange(rej()); f.spend.hooks.beforeSettle = (a) => { a.state = "UNKNOWN_COST"; a.reserved = true; };
    const { row } = await run();
    denied(f, row);
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
  });
  it("17. NOT_APPLIED with a CONFLICTING prior verdict (COMPLETED_KNOWN_COST): never confirmed, the committed state is untouched", async () => {
    const f = await arrange(rej()); f.spend.hooks.beforeSettle = (a) => { a.state = "COMPLETED_KNOWN_COST"; a.reserved = false; };
    const { row } = await run();
    denied(f, row);
    expect(only(f.spend).state).toBe("COMPLETED_KNOWN_COST");
  });
  it("18. a matching state name with different immutable attributes (cost) is not confirmation", async () => {
    const f = await arrange(rej()); f.spend.hooks.readOverride = { actualCostMicroUsd: "1" };
    const { row } = await run();
    denied(f, row);
  });
  it("19. an unreadable or unverifiable durable state fails closed; the settled cost is not erased", async () => {
    const f = await arrange(rej()); f.spend.hooks.readThrows = true;
    const { row } = await run();
    denied(f, row);
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
  });
  it("20. a mismatched attempt identity (job or fingerprint) is not confirmation", async () => {
    const f = await arrange(rej()); f.spend.hooks.readOverride = { authorizationFingerprint: "f".repeat(64) };
    const { row } = await run();
    denied(f, row);
  });
  it("21. an explicit REJECTED settlement is not retried and is not confirmed", async () => {
    const f = await arrange(rej()); f.spend.hooks.settleReject = true;
    const { row } = await run();
    denied(f, row);
    expect(f.spend.log.settle).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "SEND_AUTHORIZED", reserved: true });
  });
});

describe("ownership, duplicates and persistence (atomic publication, failed-cost policy)", () => {
  it("22. duplicate execution of the same claimed job produces no second send", async () => {
    const f = await arrange();
    const made = await run();
    expect(made.row.status).toBe("SUCCEEDED");
    const p = await prodP;
    await expect(p.runSlidePlanJob(fakeDb, made.claimed, world.quotes.find((q) => q.id === made.claimed.quoteId)! as never)).rejects.toMatchObject({ code: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.attempts.size).toBe(1);
    expect(world.plans).toHaveLength(1);
    expect(f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: only(f.spend).cost, reserved: 0 }); // the cost is accounted exactly once
  });
  it("23. ownership lost BEFORE authorization: nothing sent, nothing overwritten", async () => {
    const f = await arrange();
    const made = await makeJob();
    made.row.lockedBy = "other-worker"; made.row.claimedAt = new Date(Date.now() + 5);
    await (await workerP).runClaimedJob(made.claimed);
    expect(f.sdkCalls.length).toBe(0);
    expect(f.spend.attempts.size).toBe(0);
    expect(made.row).toMatchObject({ status: "RUNNING", lockedBy: "other-worker" }); // the stale worker published nothing
    expect(world.plans).toHaveLength(0);
  });
  it("24. ownership lost AFTER authorization (during the call): the fenced update affects no row, nothing is published, the KNOWN cost settles FAILED_KNOWN_COST (late response after job termination)", async () => {
    const f = await arrange({ sdk: () => { const r = jobRow(); r.lockedBy = "other-worker"; return okSdk(JSON.stringify(validExactQuoteDraft(idx()))); } });
    const made = await run();
    expect(f.sdkCalls.length).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(only(f.spend).errorCategory).toBe("response-rejected");
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 });
    expect(f.spend.txLog.settleTx).toBe(0);
    expect(world.plans).toHaveLength(0);
    expect(made.row).toMatchObject({ status: "RUNNING", lockedBy: "other-worker" });
  });
  it("24b. (R3-4D.5.C, AC17) the REAL cancelGenerationJob service commits the atomic RUNNING cancellation while the SDK call is HELD: job CANCELLED, completedAt set, ONE full RELEASE, balance restored. The genuine response then settles FAILED_KNOWN_COST exactly once; the customer ledger and balance stay exactly as the cancellation left them, nothing is published, no second send", async () => {
    // The SDK call is held at a controlled boundary; nothing inside the SDK callback asserts, mutates a job or touches the ledger.
    let deliver!: (v: unknown) => void;
    const held = new Promise<unknown>((res) => { deliver = res; });
    const f = await arrange({ sdk: () => held });
    const made = await makeJob(); // the REAL quote, job, RESERVE entry, guarded balance reservation and worker claim (all created by the production services)
    const { cancelGenerationJob } = await svcP; // the production service, exercised unmodified
    const worker = await workerP;
    // Test-local adapter for a read the in-memory world does not model: the cancellation's plain provider-attempt SELECT is answered FAITHFULLY from this
    // fixture's attempt model (state per jobId). Every other raw statement is delegated to the original implementation. It writes nothing, and it does not
    // bypass the cancellation transaction, the fence or the financial validation.
    const realRaw = fakeDb.$queryRaw;
    const attemptReads: unknown[] = [];
    fakeDb.$queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (/FROM "ProviderExecutionAttempt"/.test(strings.join("?"))) {
        attemptReads.push(values[0]);
        return [...f.spend.attempts.values()].filter((a) => a.jobId === values[0]).map((a) => ({ state: a.state }));
      }
      return realRaw(strings, ...values);
    };
    let running: Promise<unknown> | undefined;
    try {
      const reserved = made.q.estimatedCredits;
      const lockedBy = made.claimed.lockedBy;
      running = worker.runClaimedJob(made.claimed);
      await until(() => f.sdkCalls.length === 1, "the single SDK call was invoked");

      // ---- BEFORE the cancellation: owned RUNNING job, one reservation, one authorization, one invocation, attempt SEND_AUTHORIZED
      expect(made.row).toMatchObject({ status: "RUNNING", lockedBy });
      expect(ledgerOf()).toEqual([["RESERVE", reserved]]);
      expect(wsBalance()).toEqual({ availableCredits: START - reserved, reservedCredits: reserved });
      expect(f.spend.log.acquire).toBe(1);
      expect(f.sdkCalls.length).toBe(1);
      expect(f.spend.attempts.size).toBe(1);
      expect(settled(only(f.spend))).toEqual({ state: "SEND_AUTHORIZED", reserved: true });
      const attemptBefore = structuredClone([...f.spend.attempts.values()]);
      const countersBefore = f.spend.counters();
      const spendLogBefore = { ...f.spend.log };

      // ---- the REAL cancellation (the production service, its fenced transaction, reservation validation, RELEASE and guarded balance move)
      const out = await cancelGenerationJob("WS1", made.row.id);
      expect(out.status).toBe("cancelled");
      expect(attemptReads).toEqual([made.row.id]); // the cancellation's ONE plain attempt SELECT, for this job
      expect(made.row).toMatchObject({ status: "CANCELLED", lockedBy, errorCode: null });
      expect(made.row.completedAt).toBeInstanceOf(Date);
      expect(made.row.actualCreditsUsed ?? null).toBeNull();
      expect(made.row.claimedAt).toBeInstanceOf(Date); // ownership retained
      expect(ledgerOf()).toEqual([["RESERVE", reserved], ["RELEASE", reserved]]); // exactly ONE full RELEASE, no CHARGE
      expect(world.ledger[1]).toMatchObject({ type: "RELEASE", amount: reserved, jobId: made.row.id });
      expect(wsBalance()).toEqual({ availableCredits: START, reservedCredits: 0 });
      expect(world.plans).toHaveLength(0);
      // provider state is untouched by the cancellation: attempt row, counters and spend-call accounting
      expect(structuredClone([...f.spend.attempts.values()])).toEqual(attemptBefore);
      expect(f.spend.counters()).toEqual(countersBefore);
      expect(f.spend.log).toEqual(spendLogBefore);
      expect(f.sdkCalls.length).toBe(1);
      const afterCancel = { ledger: structuredClone(world.ledger), balance: wsBalance(), jobs: world.jobs.length };

      // ---- the genuine, valid, priceable response is delivered AFTER the cancellation committed (no abort or timeout can have won: the watch poll is 60 s and the fake clock does not move)
      deliver(okSdk(JSON.stringify(validExactQuoteDraft(idx()))));
      await running;

      // ---- AFTER: genuine known-cost evidence settled exactly once; the customer state is exactly the post-cancellation snapshot
      expect(made.row).toMatchObject({ status: "CANCELLED", lockedBy });
      expect(f.sdkCalls.length).toBe(1); // no second invocation
      expect(f.spend.log.acquire).toBe(1); // no second authorization
      expect(f.spend.attempts.size).toBe(1);
      expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
      expect(only(f.spend).errorCategory).toBe("response-rejected");
      expect(only(f.spend).usage).toEqual({ i: 1000, o: 500, cw: 0, cr: 0 }); // the genuine reported usage
      const cost = only(f.spend).cost;
      expect(cost).not.toBeNull();
      expect(BigInt(cost!) > 0n).toBe(true);
      // R3-4D.5.D.2.7B: the expected provider cost is computed INDEPENDENTLY (refProviderCost: BigInt ceiling arithmetic from the frozen per-MTok rates and the
      // genuine reported usage; it never calls the production calculator), not merely compared with a figure derived from the same settlement. The rates are
      // the ones frozen into THIS test's own authorized attempt, and they are the shared fixture's PRICING rates.
      const expectedProviderCost = refProviderCost(only(f.spend).pricing, { i: 1000, o: 500, cw: 0, cr: 0 });
      expect(refProviderCost({ rates: PRICING.rates }, { i: 1000, o: 500, cw: 0, cr: 0 })).toBe(expectedProviderCost); // the attempt's frozen rates ARE PRICING.rates
      expect(cost).toBe(expectedProviderCost.toString(10)); // the stored cost is a decimal string; the reference is a bigint
      expect(f.spend.counters()).toEqual({ failedCostSettled: cost, completedSettled: "0", reserved: 0 }); // exact known cost in the failed-cost counter, nothing completed
      expect(f.spend.counters().failedCostSettled).toBe(expectedProviderCost.toString(10)); // ...and that counter equals the independently computed cost
      // settlement accounting: invocations vs applied vs transactional publication settlements
      expect(f.spend.log.settle + f.spend.txLog.settleTx).toBe(f.spend.attempts.size); // one settlement invocation for the one attempt
      expect(f.spend.log.settle).toBe(1);
      expect(f.spend.log.applied).toBe(1); // exactly ONE applied settlement (FAILED_KNOWN_COST)
      expect(f.spend.txLog.settleTx).toBe(0); // no accepted-publication settlement
      expect(world.plans).toHaveLength(0);
      expect({ ledger: world.ledger, balance: wsBalance(), jobs: world.jobs.length }).toEqual(afterCancel); // no CHARGE, no second RELEASE, balance unchanged, no requeue
      expect(world.jobs.every((j) => j.status === "CANCELLED")).toBe(true);
    } finally {
      deliver(okSdk(JSON.stringify(validExactQuoteDraft(idx())))); // idempotent: guarantees the held call is drained if an assertion failed above
      await Promise.allSettled([running]);
      fakeDb.$queryRaw = realRaw;
    }
  });
  it("25. the in-transaction settlement is NOT_APPLIED (the sweeper made it UNKNOWN_COST first): the WHOLE transaction rolls back, nothing is published, the evidence is consumed, exposure is retained, no failure is settled", async () => {
    const f = await arrange(); f.spend.hooks.beforeSettle = (a) => { a.state = "UNKNOWN_COST"; a.reserved = true; };
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(world.plans).toHaveLength(0);
    expect(world.events).toContain("ROLLBACK");
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
    expect(f.spend.log.settle).toBe(0); // no REJECTED evidence can exist after ACCEPTED was minted: no failure settlement was attempted
    expect(f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: "0", reserved: 1 });
  });
  it("26. persistence failure BEFORE the evidence exists (script changed during the call): rollback is CONFIRMED, then the genuine REJECTED evidence settles FAILED_KNOWN_COST exactly once", async () => {
    const f = await arrange({ sdk: () => { const body = JSON.stringify(validExactQuoteDraft(idx())); world.scripts[0]!.contentJson.sections[1].content += " Changed while the call ran."; return okSdk(body); } });
    const made = await run();
    expect(made.row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SCRIPT_CHANGED" });
    expect(world.plans).toHaveLength(0); // no partial publication
    expect(world.events).toContain("ROLLBACK");
    expect(f.spend.txLog).toEqual({ settleTx: 1, lockedRead: 1 }); // the REJECTED settlement ran INSIDE the single locked verification transaction (R3-4C.5B.4)
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(only(f.spend).errorCategory).toBe("response-rejected");
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 }); // the failed-cost counter holds the actual cost, once
    expect(f.spend.log).toEqual({ acquire: 1, settle: 0, read: 1, applied: 1 }); // no out-of-transaction settlement; the ONE read is the locked read inside the verification transaction
  });
  it("27. a repeat execution after a settled failure cannot send again and accounts nothing twice", async () => {
    const f = await arrange({ sdk: () => { const body = JSON.stringify(validExactQuoteDraft(idx())); world.scripts[0]!.contentJson.sections[1].content += " Changed while the call ran."; return okSdk(body); } });
    const made = await run();
    const p = await prodP;
    await expect(p.runSlidePlanJob(fakeDb, made.claimed, world.quotes.find((q) => q.id === made.claimed.quoteId)! as never)).rejects.toBeTruthy();
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.attempts.size).toBe(1);
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 });
  });
});

describe("atomic publication: every failure point of the shared transaction (R3-4C.5B.3)", () => {
  it("A. failure in the existing customer-credit reconciliation (BEFORE the evidence): rollback confirmed, FAILED_KNOWN_COST, no partial result", async () => {
    const f = await arrange();
    const { row } = await runPrepared(() => { world.failLedgerCreate = true; world.failLedgerOnce = true; });
    expect(row.status).toBe("FAILED");
    expect(world.plans).toHaveLength(0);
    expect(f.spend.txLog.settleTx).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 });
    expect(f.sdkCalls.length).toBe(1);
  });
  it("B. failure of the terminal job update (BEFORE the evidence): rollback confirmed, FAILED_KNOWN_COST, the job is not left SUCCEEDED", async () => {
    const f = await arrange();
    const { row } = await runPrepared(() => { world.beforeTerminalUpdate = () => { throw new Error("terminal update failed"); }; });
    expect(row.status).toBe("FAILED");
    expect(world.plans).toHaveLength(0);
    expect(f.spend.txLog.settleTx).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(f.sdkCalls.length).toBe(1);
  });
  it("C. failure of the in-transaction settlement itself (AFTER the tentative ACCEPTED evidence was minted): whole rollback, then the VERIFIED rollback supersedes it ONCE and settles FAILED_KNOWN_COST (R3-4C.5B.4: case B is now policy-compliant)", async () => {
    const f = await arrange(); f.spend.hooks.inTxThrows = 1;
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(world.plans).toHaveLength(0);
    expect(world.events).toContain("ROLLBACK");
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(only(f.spend).errorCategory).toBe("response-rejected");
    expect(f.spend.txLog).toEqual({ settleTx: 2, lockedRead: 1 }); // the failed ACCEPTED attempt, then the superseding REJECTED settlement
    expect(f.spend.log).toEqual({ acquire: 1, settle: 0, read: 1, applied: 1 });
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 }); // exact cost, once, in the failed-cost scope
    expect(f.sdkCalls.length).toBe(1);
    expect(await f.spend.port.expireInFlightAuthorizations()).toEqual({ expiredAttemptIds: [] }); // nothing is left for the sweeper
  });
  it("C2. the ACCEPTED settlement APPLIED inside the transaction and a LATER failure rolls EVERYTHING back (the settlement included): the verified rollback then settles FAILED_KNOWN_COST exactly once", async () => {
    const f = await arrange(); f.spend.hooks.inTxThrowsAfterApply = 1;
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(world.plans).toHaveLength(0);
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(f.spend.log.applied).toBe(1); // the rolled-back application was undone (applied--), the superseding one counted once
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 });
    expect(only(f.spend).usage).toEqual({ i: 1000, o: 500, cw: 0, cr: 0 }); // the ORIGINAL sealed usage
  });
  it("D. commit followed by a caller-visible exception: the witness (job SUCCEEDED, one plan, matching COMPLETED_KNOWN_COST) proves the commit; nothing more is settled or published", async () => {
    const f = await arrange();
    const { row } = await runPrepared(() => { world.commitThenThrow = true; });
    expect(row).toMatchObject({ status: "SUCCEEDED", errorCode: null });
    expect(world.plans).toHaveLength(1);
    expect(settled(only(f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(f.spend.log).toEqual({ acquire: 1, settle: 0, read: 1, applied: 1 }); // no failure settlement against a committed success
    expect(f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: only(f.spend).cost, reserved: 0 });
  });
  it("E. commit followed by an exception AND an unreadable witness: unresolved, no failure settlement; the fenced failure path cannot override the committed job", async () => {
    const f = await arrange();
    const { row } = await runPrepared(() => { world.commitThenThrow = true; world.witnessThrows = true; });
    expect(row).toMatchObject({ status: "SUCCEEDED" });
    expect(world.plans).toHaveLength(1);
    expect(settled(only(f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(f.spend.log.settle).toBe(0);
  });
  it("F. rollback with an UNREADABLE witness: the outcome is unresolved, NO failure settlement, exposure stays reserved (then the sweep)", async () => {
    const f = await arrange({ sdk: () => { const body = JSON.stringify(validExactQuoteDraft(idx())); world.scripts[0]!.contentJson.sections[1].content += " Changed while the call ran."; return okSdk(body); } });
    const made = await runPrepared(() => { world.witnessThrows = true; });
    expect(made.row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SCRIPT_CHANGED" });
    expect(world.plans).toHaveLength(0);
    expect(settled(only(f.spend))).toEqual({ state: "SEND_AUTHORIZED", reserved: true });
    expect(f.spend.log).toEqual({ acquire: 1, settle: 0, read: 0, applied: 0 });
  });
  it("G. rollback with a CONFLICTING durable picture (attempt already UNKNOWN_COST): unresolved, no failure settlement, exposure retained", async () => {
    const f = await arrange({ sdk: () => { const body = JSON.stringify(validExactQuoteDraft(idx())); world.scripts[0]!.contentJson.sections[1].content += " Changed while the call ran."; return okSdk(body); } });
    f.spend.hooks.afterAcquire = () => { /* the sweeper wins before the response arrives */ };
    const orig = f.spend.port.readAttemptSettlement;
    f.spend.port.readAttemptSettlement = async (id: string) => { const a = f.spend.attempts.get(id)!; a.state = "UNKNOWN_COST"; a.reserved = true; return orig(id); };
    const made = await run();
    expect(made.row).toMatchObject({ status: "FAILED_VALIDATION" });
    expect(f.spend.log.settle).toBe(0);
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
  });
  it("H. the transaction receives the explicit bounds and the failure transaction keeps the global default (no options)", async () => {
    await arrange({ sdk: () => { const body = JSON.stringify(validExactQuoteDraft(idx())); world.scripts[0]!.contentJson.sections[1].content += " Changed while the call ran."; return okSdk(body); } });
    await run();
    const bounded = world.txOptions.filter((o) => o !== undefined && !isIntakeTx(o)) as Array<{ maxWait: number; timeout: number }>;
    expect(bounded[0]).toEqual({ maxWait: 1000, timeout: 4000 }); // the shared transaction: explicit, within half of the 10,000 ms budget
    // the verification transaction: bounded by what REMAINS of the one shared budget (a real monotonic clock here), split so that maxWait + timeout never exceeds it
    expect(Number.isInteger(bounded[1]!.maxWait) && bounded[1]!.maxWait >= 900 && bounded[1]!.maxWait <= 1_000).toBe(true);
    expect(Number.isInteger(bounded[1]!.timeout) && bounded[1]!.timeout > 8_000).toBe(true);
    expect(bounded[1]!.maxWait + bounded[1]!.timeout).toBeLessThanOrEqual(10_000);
    expect(world.txOptions[world.txOptions.length - 1]).toBeUndefined(); // the worker's failure transaction keeps the global default
  });
  it("I. the persistence budget is ONE shared deadline: when it is exhausted before the outcome can be established, nothing is settled and exposure is retained", async () => {
    let monoNow = 1_000;
    const f = await arrange({ mono: () => monoNow, wall: () => jobRow().claimedAt!.getTime() + 1, sdk: () => { const body = JSON.stringify(validExactQuoteDraft(idx())); world.scripts[0]!.contentJson.sections[1].content += " Changed while the call ran."; return okSdk(body); } });
    world.beforeTerminalUpdate = null;
    const orig = f.spend.port.readAttemptSettlement; void orig;
    // The persistence failure happens inside the transaction; the clock then jumps past the whole 10,000 ms budget.
    const realDb = fakeDb.generationJob.updateMany;
    fakeDb.generationJob.updateMany = async (a: any) => { const r = await realDb(a); monoNow += 10_001; return r; };
    let made;
    try { made = await run(); } finally { fakeDb.generationJob.updateMany = realDb; }
    expect(made.row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SCRIPT_CHANGED" });
    expect(settled(only(f.spend))).toEqual({ state: "SEND_AUTHORIZED", reserved: true });
    expect(f.spend.log.settle).toBe(0);
  });
});

describe("cancellation (visibility is not a guarantee that nothing was sent)", () => {
  it("28. before authorization: the job is no longer RUNNING, so nothing is authorized or sent", async () => {
    const f = await arrange();
    const made = await makeJob();
    made.row.status = "CANCEL_REQUESTED";
    await (await workerP).runClaimedJob(made.claimed);
    expect(f.spend.attempts.size).toBe(0);
    expect(f.sdkCalls.length).toBe(0);
    expect(made.row.status).toBe("CANCEL_REQUESTED");
  });
  it("29. after authorization, before invocation: the abort is seen, PROVEN_NOT_SENT with the transport's own proof, exposure released", async () => {
    const f = await arrange({ pollMs: 5 });
    f.spend.hooks.afterAcquire = async () => { jobRow().status = "CANCEL_REQUESTED"; await sleep(60); };
    const made = await run();
    expect(f.sdkCalls.length).toBe(0);
    expect(settled(only(f.spend))).toEqual({ state: "PROVEN_NOT_SENT", reserved: false });
    expect(made.row.status).toBe("CANCEL_REQUESTED");
    expect(world.plans).toHaveLength(0);
  });
  it("30. during invocation: UNKNOWN_COST stays reserved; the watcher and timers are cleaned up", async () => {
    const f = await arrange({ pollMs: 5, sdk: () => { jobRow().status = "CANCEL_REQUESTED"; return new Promise(() => { /* never resolves */ }); } });
    const made = await run();
    expect(f.sdkCalls.length).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
    expect(made.row.status).toBe("CANCEL_REQUESTED");
    expect(f.rt.timers.size).toBe(0);
    let reads = 0; const orig = fakeDb.generationJob.findUnique; fakeDb.generationJob.findUnique = async (a: any) => { reads++; return orig(a); };
    await sleep(40);
    fakeDb.generationJob.findUnique = orig;
    expect(reads).toBe(0); // the watcher is stopped
  });
  it("31. cancellation becomes visible after the provider response but before publication: the fence discards the result and the KNOWN cost settles FAILED_KNOWN_COST", async () => {
    const f = await arrange({ sdk: () => { jobRow().status = "CANCEL_REQUESTED"; return okSdk(JSON.stringify(validExactQuoteDraft(idx()))); } });
    const made = await run();
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(world.plans).toHaveLength(0);
    expect(made.row.status).toBe("CANCEL_REQUESTED");
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 });
  });
});

describe("spend maintenance (independent of production readiness)", () => {
  it("32. with production generation disabled the sweeper still converts expired attempts to UNKNOWN_COST (exposure retained)", async () => {
    const f = await arrange({ sdk: () => { throw new Error("never"); }, tamper: (i) => ({ ...i, authorization: { ...(i.authorization as object), model: "x" } }) });
    await run(); // leaves a SEND_AUTHORIZED attempt (transport rejection)
    (await prodP).clearSlidePlanProductionDepsForTests();
    const w = await workerP;
    w.installSpendMaintenancePort(f.spend.port);
    expect((await availP).PRODUCTION_EXECUTION_READY).toBe(false);
    expect(await w.runSpendMaintenance()).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
    w.installSpendMaintenancePort(undefined);
  });
  it("33. concurrent maintenance never overlaps within one worker instance", async () => {
    const w = await workerP;
    let calls = 0; let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    w.installSpendMaintenancePort({ expireInFlightAuthorizations: async () => { calls++; await gate; return { expiredAttemptIds: ["a"] }; } });
    const first = w.runSpendMaintenance();
    expect(await w.runSpendMaintenance()).toBe(0);
    release();
    expect(await first).toBe(1);
    expect(calls).toBe(1);
    w.installSpendMaintenancePort(undefined);
  });
  it("34. a maintenance failure is contained and sanitized; after shutdown no new sweep starts", async () => {
    const w = await workerP;
    const logged: unknown[][] = []; const orig = console.error; console.error = (...a: unknown[]) => { logged.push(a); };
    try {
      w.installSpendMaintenancePort({ expireInFlightAuthorizations: async () => { throw new Error("secret database detail"); } });
      expect(await w.runSpendMaintenance()).toBe(0);
      expect(logged).toEqual([["[generation-worker] spend maintenance failed"]]);
      let calls = 0;
      w.installSpendMaintenancePort({ expireInFlightAuthorizations: async () => { calls++; return { expiredAttemptIds: [] }; } });
      w.stopGenerationWorker();
      expect(await w.runSpendMaintenance()).toBe(0);
      expect(calls).toBe(0);
    } finally {
      console.error = orig;
      w.installSpendMaintenancePort(undefined);
      w.startGenerationWorker(1_000_000); w.stopGenerationWorker(); // resets then re-stops; no timer remains
    }
  });
});

/** Intercepts ONLY the watcher's ownership read (select of exactly status, lockedBy, claimedAt); the handler gets the 1-based read number and a detached snapshot of the row at the START of the read. */
function stubWatcherReads(handler: (n: number, snap: { status: string; lockedBy: string | null; claimedAt: Date | null }) => unknown) {
  const orig = fakeDb.generationJob.findUnique;
  const stats = { started: 0, active: 0, maxActive: 0, finished: 0 };
  fakeDb.generationJob.findUnique = async (a: any) => {
    const sel = a?.select;
    if (!sel || Object.keys(sel).sort().join() !== "claimedAt,lockedBy,status") return orig(a);
    const n = ++stats.started;
    stats.active++; stats.maxActive = Math.max(stats.maxActive, stats.active);
    try {
      const live: any = await orig(a);
      const snap = live ? { status: live.status, lockedBy: live.lockedBy, claimedAt: live.claimedAt } : (null as never);
      const r = await handler(n, snap);
      return r === undefined ? snap : r;
    } finally {
      stats.active--; stats.finished++;
    }
  };
  return { stats, restore: () => { fakeDb.generationJob.findUnique = orig; } };
}

describe("ownership watcher hardening (R3-4C.5B.2): fail closed before invocation, never interpret a failed read after it", () => {
  it("35. ownership read FAILS before authorization: fail closed, nothing authorized, nothing sent", async () => {
    const f = await arrange();
    const w = stubWatcherReads(() => { throw new Error("read failed"); });
    try {
      const { row } = await run();
      expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    } finally { w.restore(); }
    expect(w.stats.started).toBe(1);
    expect(f.spend.log).toEqual({ acquire: 0, settle: 0, read: 0, applied: 0 });
    expect(f.sdkCalls.length).toBe(0);
    expect(world.plans).toHaveLength(0);
  });
  it("36. TIMER-DRIVEN ownership watch: a periodic read FAILS after authorization while the SDK loader is still pending: the watch aborts, the transport yields its own NOT_SENT proof, PROVEN_NOT_SENT, exposure released, no SDK call (no read ordinals; the loader is released by the failing tick itself)", async () => {
    let release!: () => void;
    const loadGate = new Promise<void>((r) => (release = r));
    const f = await arrange({ pollMs: 2, loadGate });
    const w = stubWatcherReads(() => { if (f.spend.log.acquire >= 1 && f.sdkCalls.length === 0) { release(); throw new Error("read failed"); } return undefined; });
    try {
      const { row } = await run();
      expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    } finally { release(); w.restore(); }
    expect(w.stats.started).toBeGreaterThanOrEqual(2); // the initial preflight read plus at least the failing tick
    expect(f.sdkCalls.length).toBe(0);
    expect(f.spend.log.acquire).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "PROVEN_NOT_SENT", reserved: false });
    expect(world.plans).toHaveLength(0);
  });
  it("36b. FINAL pre-invocation verification FAILS (no timer: poll 60 s): the verifier read after authorization throws, the transport abandons, PROVEN_NOT_SENT, exposure released, no SDK call (gated on 'authorized and not yet invoked', not on a read ordinal)", async () => {
    const f = await arrange();
    const w = stubWatcherReads(() => { if (f.spend.log.acquire >= 1 && f.sdkCalls.length === 0) throw new Error("read failed"); return undefined; });
    try {
      const { row } = await run();
      expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    } finally { w.restore(); }
    expect(f.sdkCalls.length).toBe(0);
    expect(f.spend.log.acquire).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "PROVEN_NOT_SENT", reserved: false });
    expect(world.plans).toHaveLength(0);
  });
  it("37. ownership read FAILS during invocation: not an abort, not proof of 'not sent': the genuine response is settled and published", async () => {
    const f = await arrange({ pollMs: 2, sdk: async () => { await sleep(60); return okSdk(JSON.stringify(validExactQuoteDraft(idx()))); } });
    // R3-4D.5.C: the final pre-invocation ownership verification is itself a watcher read, so read ordinals shifted; gate on "the SDK has been invoked" instead.
    const w = stubWatcherReads(() => { if (f.sdkCalls.length > 0) throw new Error("read failed"); return undefined; });
    let row;
    try { row = (await run()).row; } finally { w.restore(); }
    expect(w.stats.started).toBeGreaterThanOrEqual(3);
    expect(f.sdkCalls.length).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(row).toMatchObject({ status: "SUCCEEDED" });
    expect(world.plans).toHaveLength(1);
  });
  it("38. a DELAYED initial read that exhausts the preflight budget (monotonic) denies before authorization", async () => {
    let monoNow = 1_000;
    const f = await arrange({ mono: () => monoNow, wall: () => jobRow().claimedAt!.getTime() + 1 });
    const w = stubWatcherReads(() => { monoNow += 30_001; });
    try {
      const { row } = await run();
      expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    } finally { w.restore(); }
    expect(f.spend.log.acquire).toBe(0);
    expect(f.sdkCalls.length).toBe(0);
  });
  it("39. overlapping timer ticks: never more than ONE read pending, and ticks are skipped while a read is pending", async () => {
    const f = await arrange({ pollMs: 1, sdk: async () => { await sleep(120); return okSdk(JSON.stringify(validExactQuoteDraft(idx()))); } });
    const w = stubWatcherReads(async () => { await sleep(15); });
    try { await run(); } finally { w.restore(); }
    expect(w.stats.maxActive).toBe(1);
    expect(w.stats.started).toBeGreaterThanOrEqual(3);
    expect(w.stats.started).toBeLessThan(15); // 1 ms ticks over ~120 ms would be ~120 reads without the in-flight guard
    expect(f.sdkCalls.length).toBe(1);
  });
  it("40. cancellation during a PENDING read: the stale read cannot vouch for the new state; the next serialized read aborts, UNKNOWN_COST stays reserved", async () => {
    const f = await arrange({ pollMs: 2, sdk: () => new Promise(() => { /* never resolves */ }) });
    let fired = false; // R3-4D.5.C: gate on the first read started AFTER the SDK invocation (the final verification is also a read)
    const w = stubWatcherReads(async () => { if (f.sdkCalls.length > 0 && !fired) { fired = true; jobRow().status = "CANCEL_REQUESTED"; await sleep(25); } });
    let row;
    try { row = (await run()).row; } finally { w.restore(); }
    expect(f.sdkCalls.length).toBe(1);
    expect(w.stats.maxActive).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
    expect(row).toMatchObject({ status: "CANCEL_REQUESTED" });
    expect(world.plans).toHaveLength(0);
  });
  it("41. cleanup after success and after failure: no timer survives and a read that was pending at the end has no late effect", async () => {
    const f = await arrange({ pollMs: 2, sdk: async () => { await sleep(30); return okSdk(JSON.stringify(validExactQuoteDraft(idx()))); } });
    const lateLost = stubWatcherReads(async () => { if (f.sdkCalls.length > 0) { await sleep(80); return { status: "CANCEL_REQUESTED", lockedBy: "x", claimedAt: null }; } });
    let row;
    try {
      row = (await run()).row; // finishes while a slow read is still pending; its late "lost" verdict must change nothing
      expect(row).toMatchObject({ status: "SUCCEEDED" });
      const startedAtEnd = lateLost.stats.started;
      await sleep(120);
      expect(lateLost.stats.started).toBe(startedAtEnd); // no further ticks after the execution finished
      expect(lateLost.stats.active).toBe(0);
    } finally { lateLost.restore(); }
    expect(settled(only(f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(world.plans).toHaveLength(1);
    // failure path
    const g = await arrange({ pollMs: 2, body: () => "not json" });
    const w2 = stubWatcherReads(() => undefined);
    try {
      await run("k2");
      const n = w2.stats.started;
      await sleep(40);
      expect(w2.stats.started).toBe(n);
    } finally { w2.restore(); }
    expect(g.spend.attempts.size).toBe(1);
  });
});

describe("preflight boundary (R3-4C.5B.2): inclusive 30,000 ms, monotonic + claim age, invalid readings fail closed", () => {
  const BUDGET = 30_000;
  it("42. exactly at the budget (monotonic elapsed and claim age both 30,000 ms) is still within budget", async () => {
    let monoNow = 5_000;
    const f = await arrange({ mono: () => monoNow, wall: () => jobRow().claimedAt!.getTime() + BUDGET });
    const w = stubWatcherReads(() => { monoNow = 5_000 + BUDGET; });
    try { const { row } = await run(); expect(row).toMatchObject({ status: "SUCCEEDED" }); } finally { w.restore(); }
    expect(f.sdkCalls.length).toBe(1);
  });
  it("43. claim age one millisecond over the budget: denied before authorization", async () => {
    const f = await arrange({ mono: () => 5_000, wall: () => jobRow().claimedAt!.getTime() + BUDGET + 1 });
    const { row } = await run();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(f.spend.log.acquire).toBe(0);
    expect(f.sdkCalls.length).toBe(0);
  });
  it("44. monotonic elapsed one millisecond over the budget while the wall clock looks fine: denied (divergence cannot extend the budget)", async () => {
    let monoNow = 5_000;
    const f = await arrange({ mono: () => monoNow, wall: () => jobRow().claimedAt!.getTime() + 1 });
    const w = stubWatcherReads(() => { monoNow = 5_000 + BUDGET + 1; });
    try { const { row } = await run(); expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" }); } finally { w.restore(); }
    expect(f.spend.log.acquire).toBe(0);
  });
  it("45. non-finite, backward and future-claim readings fail closed", async () => {
    const cases: Array<[string, { mono: () => number; wall: () => number }]> = [
      ["NaN wall clock", { mono: () => 5_000, wall: () => Number.NaN }],
      ["Infinity monotonic", { mono: () => Number.POSITIVE_INFINITY, wall: () => jobRow().claimedAt!.getTime() + 1 }],
      ["backward monotonic", (() => { let c = 0; return { mono: () => (c++ === 0 ? 9_000 : 8_000), wall: () => jobRow().claimedAt!.getTime() + 1 }; })()],
      ["claim stamped in the future of the wall clock", { mono: () => 5_000, wall: () => jobRow().claimedAt!.getTime() - 1 }],
    ];
    for (const [label, c] of cases) {
      resetWorld(world); seedWorld(world); for (const sc of world.scripts) sc.contentJson = { sections: clone(FIX.script.sections) };
      const f = await arrange({ mono: c.mono, wall: c.wall });
      const { row } = await run("pf-" + label.replace(/\W/g, ""));
      expect(row, label).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
      expect(f.spend.log.acquire, label).toBe(0);
      expect(f.sdkCalls.length, label).toBe(0);
    }
  });
});

describe("preflight INCLUDES authorization acquisition (R3-4C.5B.3): four checkpoints, abort through the genuine transport, never a fabricated proof", () => {
  const BUDGET = 30_000;
  const exhaustedAssertions = (f: Awaited<ReturnType<typeof arrange>>, row: any) => {
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    expect(f.sdkCalls.length).toBe(0); // zero SDK invocations once exhaustion is observed
    expect(f.spend.log.acquire).toBe(1); // an authorization existed
    expect(settled(only(f.spend))).toEqual({ state: "PROVEN_NOT_SENT", reserved: false }); // the transport's OWN NOT_SENT proof (its claim was abandoned), not a fabricated one
    expect(world.plans).toHaveLength(0);
  };
  it("T1. acquisition that ends exactly AT the budget (30,000 ms) is still within it: the call proceeds", async () => {
    let monoNow = 1_000;
    const f = await arrange({ mono: () => monoNow, wall: () => jobRow().claimedAt!.getTime() + BUDGET });
    f.spend.hooks.afterAcquire = () => { monoNow = 1_000 + BUDGET; };
    const { row } = await run();
    expect(row.status).toBe("SUCCEEDED");
    expect(f.sdkCalls.length).toBe(1);
  });
  it("T2. checkpoint 2: acquisition itself consumes the budget (one millisecond over): the signal aborts, the transport abandons, PROVEN_NOT_SENT, zero SDK calls", async () => {
    let monoNow = 1_000;
    const f = await arrange({ mono: () => monoNow, wall: () => jobRow().claimedAt!.getTime() + 1 });
    f.spend.hooks.afterAcquire = () => { monoNow = 1_000 + BUDGET + 1; };
    const { row } = await run();
    exhaustedAssertions(f, row);
  });
  it("T3. checkpoint 3: the post-authorization ownership read consumes the budget: same outcome", async () => {
    let monoNow = 1_000;
    const f = await arrange({ mono: () => monoNow, wall: () => jobRow().claimedAt!.getTime() + 1 });
    const w = stubWatcherReads((n) => { if (n === 2) monoNow = 1_000 + BUDGET + 1; });
    let row;
    try { row = (await run()).row; } finally { w.restore(); }
    exhaustedAssertions(f, row);
  });
  it("T4. checkpoint 4: exhaustion observed immediately before the transport invocation path: same outcome", async () => {
    let calls = 0;
    // mono() calls in order: entry (1), checkpoint 1 (2), after the initial ownership read (3), checkpoint 2 (4), checkpoint 3 (5), checkpoint 4 (6).
    const f = await arrange({ mono: () => (++calls >= 6 ? 1_000 + BUDGET + 1 : 1_000), wall: () => jobRow().claimedAt!.getTime() + 1 });
    const { row } = await run();
    expect(calls).toBeGreaterThanOrEqual(6);
    exhaustedAssertions(f, row);
  });
  it("T5. a wall clock that diverges AFTER authorization (claim age over the budget) also aborts; the provider deadline and the lease are not extended", async () => {
    let wallOffset = 1;
    const f = await arrange({ mono: () => 1_000, wall: () => jobRow().claimedAt!.getTime() + wallOffset });
    f.spend.hooks.afterAcquire = () => { wallOffset = BUDGET + 1; };
    const { row } = await run();
    exhaustedAssertions(f, row);
  });
});

describe("expiry-only maintenance composition (R3-4C.5B.3, D-C4.48)", () => {
  const LOCK = "SLIDE_PLAN_LOCK_TIMEOUT_MS";
  const SEND_VARS = [
    "SLIDE_PLAN_SPEND_PER_JOB_CEILING_MICRO_USD", "SLIDE_PLAN_SPEND_GLOBAL_DAILY_MICRO_USD", "SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD", "SLIDE_PLAN_SPEND_USER_MONTHLY_MICRO_USD",
    "SLIDE_PLAN_SPEND_GLOBAL_DAILY_FAILED_COST_MICRO_USD", "SLIDE_PLAN_MAX_CONCURRENT_SENDS", "SLIDE_PLAN_WHOLE_CALL_DEADLINE_MS", "SLIDE_PLAN_PERSISTENCE_BUDGET_MS",
    "SLIDE_PLAN_SAFETY_MARGIN_MS", "SLIDE_PLAN_PREFLIGHT_BUDGET_MS",
  ];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of [LOCK, ...SEND_VARS]) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    (await workerP).installSpendMaintenancePort(undefined);
  });
  const compose = async () => (await import("../src/modules/generation/slidePlanSpendMaintenance")).composeSlidePlanSpendMaintenance();
  it("46. an invalid or absent MAINTENANCE configuration installs NO sweeper and logs ONE fixed sanitized line (no names, no values); existing attempts are untouched", async () => {
    const f = await arrange({ sdk: () => { throw new Error("never"); }, tamper: (i) => ({ ...i, authorization: { ...(i.authorization as object), model: "x" } }) });
    await run(); // leaves a SEND_AUTHORIZED attempt
    (await prodP).clearSlidePlanProductionDepsForTests();
    const logged: unknown[][] = []; const orig = console.error; console.error = (...a: unknown[]) => { logged.push(a); };
    try {
      for (const bad of [undefined, "super-secret-bad-value", "99", "5000", "1.5", "-1"]) {
        if (bad === undefined) delete process.env[LOCK]; else process.env[LOCK] = bad;
        expect(await compose()).toBe(false);
      }
    } finally { console.error = orig; }
    const line = "[generation-worker] provider spend maintenance NOT installed: invalid maintenance configuration (expired send authorizations will not be swept)";
    expect(logged).toEqual(Array.from({ length: 6 }, () => [line]));
    expect(JSON.stringify(logged)).not.toMatch(/SLIDE_PLAN|super-secret/);
    expect(await (await workerP).runSpendMaintenance()).toBe(0);
    expect(settled(only(f.spend))).toEqual({ state: "SEND_AUTHORIZED", reserved: true }); // exposure stays reserved; nothing was released or invented
  });
  it("47. a valid lock timeout installs the sweeper EVEN THOUGH every send-authorization value is absent, independently of readiness and the activation switch", async () => {
    process.env[LOCK] = "1000";
    expect((await availP).PRODUCTION_EXECUTION_READY).toBe(false);
    expect(await compose()).toBe(true);
  });
  it("48. invalid SEND configuration with a valid maintenance configuration: sends stay blocked (the full configuration is invalid) while maintenance is still installed", async () => {
    const { parseSlidePlanProductionConfig, parseSlidePlanMaintenanceConfig } = await import("../src/modules/slidePlanAvailability/slidePlanProduction.config");
    const sendEnv = { SLIDE_PLAN_LOCK_TIMEOUT_MS: "1000", SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD: "not-a-number" };
    const full = parseSlidePlanProductionConfig(sendEnv, 600_000);
    expect(full.ok).toBe(false);
    expect(parseSlidePlanMaintenanceConfig(sendEnv)).toEqual({ ok: true, lockTimeoutMs: 1000 });
    process.env[LOCK] = "1000"; process.env.SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD = "not-a-number";
    try { expect(await compose()).toBe(true); } finally { delete process.env.SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD; }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// R3-4D.4.C.2 (H-V1-01 .. H-V1-03). HISTORICAL V1 PROVIDER-STATE COVERAGE, in the fake-database unit world so the production PostgreSQL financial footprint is not increased.
//
// HOW THE HISTORICAL STATE IS BUILT (test-only, no V1 authorization is ever created). The new admission can no longer START a V1 job, so "an already-authorized historical job" is reproduced as follows:
// a genuine V2 production job is authorized through the REAL path (the attempt and its authorization exist), and EXACTLY at the moment after that authorization the persisted job, the job object the worker holds
// and the quote are rewritten into valid V1 form (version literal V1, `executionMode` removed). From then on only the already-authorized work completes through the REAL transport, the REAL R3-3
// publication / failure transaction and the REAL settlement boundaries, with V1 records. The hook records the acquisition and SDK counts at that instant, so the tests prove that NOTHING is acquired or sent
// afterwards beyond the one already-authorized invocation. This is the closest legitimate representation of work authorized before this change; it is NOT proof of PostgreSQL behaviour (that is the prepared PG suite).
// ---------------------------------------------------------------------------------------------------------------------------------------------
describe("R3-4D.4.C.2 historical V1 provider settlement (H-V1-01..H-V1-03): already-authorized work completes and settles exactly as before; nothing new is authorized", () => {
  type Obj = Record<string, unknown>;
  const V1_LITERAL = "r3-4a-slide-plan-job-snapshot-1";
  const toV1 = (s: Obj): Obj => { const c = clone(s); c.snapshotVersion = V1_LITERAL; delete c.executionMode; return c; };
  async function runHistorical(f: Awaited<ReturnType<typeof arrange>>) {
    const snap = await import("../src/modules/generation/slidePlanSnapshot");
    const made = await makeJob();
    const fz = frozenOf(made.row);
    const mark = { acquire: -1, sdk: -1, admission: "" };
    f.spend.hooks.afterAcquire = () => {
      const held = made.claimed as unknown as { inputSnapshot: unknown };
      held.inputSnapshot = toV1(held.inputSnapshot as Obj); // the job object the worker keeps using
      (made.row as unknown as { inputSnapshot: unknown }).inputSnapshot = toV1((made.row as unknown as { inputSnapshot: unknown }).inputSnapshot as Obj); // the persisted job
      const quote = world.quotes.find((x) => x.id === made.claimed.quoteId)!;
      quote.costDriversJson = toV1(quote.costDriversJson as Obj); // the persisted quote
      mark.acquire = f.spend.log.acquire;
      mark.sdk = f.sdkCalls.length;
      mark.admission = snap.admitSlidePlanSnapshots(held.inputSnapshot, quote.costDriversJson).kind;
    };
    await (await workerP).runClaimedJob(made.claimed);
    return { made, fz, mark };
  }
  const expectLegacyAtAuthorization = (mark: { acquire: number; sdk: number; admission: string }) =>
    expect(mark).toEqual({ acquire: 1, sdk: 0, admission: "legacy_v1" }); // records were valid, consistent V1 right after the one authorization and before anything was sent

  it("H-V1-01. historical authorized result: the V1 job publishes its plan and settles customer credits and provider known cost exactly once; no second acquisition or invocation; the ownership fence still blocks a repeat", async () => {
    const f = await arrange();
    const { made, fz, mark } = await runHistorical(f);
    expectLegacyAtAuthorization(mark);
    const cost = refProviderCost(only(f.spend).pricing, { i: 1000, o: 500, cw: 0, cr: 0 });
    const expected = refUncappedCredits(cost, fz.ppm, fz.per);
    expect(made.row).toMatchObject({ status: "SUCCEEDED", errorCode: null, actualCreditsUsed: Number(expected) });
    expect(world.plans).toHaveLength(1);
    expect(world.plans[0]).toMatchObject({ generationJobId: made.row.id, approvalStatus: "PENDING_REVIEW", sourceType: "AI_GENERATED" });
    expect(ledgerOf()).toEqual([["RESERVE", Number(fz.reserved)], ["CHARGE", Number(expected)], ["RELEASE", Number(fz.reserved - expected)]]);
    expect(wsBalance()).toEqual({ availableCredits: START - Number(expected), reservedCredits: 0 });
    expect(settled(only(f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(only(f.spend).cost).toBe(cost.toString(10));
    expect(f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: cost.toString(10), reserved: 0 });
    expect(f.spend.log).toEqual({ acquire: 1, settle: 0, read: 0, applied: 1 }); // one acquisition ever, one settlement applied (no duplicate)
    expect(f.sdkCalls.length).toBe(1); // the one already-authorized invocation
    // a repeat of the same claimed job cannot publish, charge, settle or send again (the fenced failure path discards it)
    await (await workerP).runClaimedJob(made.claimed).catch(() => undefined);
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.log.acquire).toBe(1);
    expect(f.spend.log.applied).toBe(1);
    expect(world.plans).toHaveLength(1);
    expect(ledgerOf()).toHaveLength(3);
    expect(made.row.status).toBe("SUCCEEDED");
  });

  it("H-V1-02. historical KNOWN failed provider cost: FAILED_KNOWN_COST keeps the real cost, the customer is not charged and the whole reservation is released exactly once; nothing new is authorized", async () => {
    const f = await arrange({ body: () => JSON.stringify(invalidSourceDraft(idx())) });
    const { made, fz, mark } = await runHistorical(f);
    expectLegacyAtAuthorization(mark);
    expect(made.row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_INVALID_PLAN" });
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(only(f.spend).cost).toMatch(/^[0-9]+$/);
    expect(BigInt(only(f.spend).cost!) > 0n).toBe(true);
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 });
    expect(ledgerOf()).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]); // no CHARGE, exactly one full RELEASE
    expect(wsBalance()).toEqual({ availableCredits: START, reservedCredits: 0 });
    expect(world.plans).toHaveLength(0);
    expect(f.spend.log.acquire).toBe(1);
    expect(f.sdkCalls.length).toBe(1);
    await (await workerP).runClaimedJob(made.claimed).catch(() => undefined); // a repeat releases nothing more and sends nothing
    expect(ledgerOf()).toHaveLength(2);
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.log.acquire).toBe(1);
  });

  it("H-V1-03. historical UNKNOWN_COST: the unresolved attempt and its conservative reserved exposure are preserved (never zeroed, released or deleted) while the customer reservation settles by the existing policy; nothing new is authorized", async () => {
    const f = await arrange({ sdk: () => { throw new Error("socket hang up"); } });
    const { made, fz, mark } = await runHistorical(f);
    expectLegacyAtAuthorization(mark);
    expect(made.row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_TRANSPORT_ERROR" });
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
    expect(only(f.spend).cost).toBeNull(); // the unknown cost is not invented
    expect(f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: "0", reserved: 1 });
    expect(ledgerOf()).toEqual([["RESERVE", Number(fz.reserved)], ["RELEASE", Number(fz.reserved)]]); // customer credits: existing policy (no charge, full release), independent of provider exposure
    expect(wsBalance()).toEqual({ availableCredits: START, reservedCredits: 0 });
    expect(world.plans).toHaveLength(0);
    // the expiry sweep has nothing to convert, and nothing resolves, releases or deletes the exposure
    expect(await f.spend.port.expireInFlightAuthorizations()).toEqual({ expiredAttemptIds: [] });
    await (await workerP).runClaimedJob(made.claimed).catch(() => undefined); // a repeat neither re-sends nor re-releases
    expect(f.spend.attempts.size).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "UNKNOWN_COST", reserved: true });
    expect(f.spend.counters()).toEqual({ failedCostSettled: "0", completedSettled: "0", reserved: 1 });
    expect(f.spend.log.acquire).toBe(1);
    expect(f.sdkCalls.length).toBe(1);
    expect(ledgerOf()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.4B.5.5-Fix3 (F70 / D57-D59). The PRODUCTION publication path (finalizer bounds, shared persistence budget, provider-spend settlement) is Course-first through the same helper as
// the mock path. Sequential statements: order, classification, retry and exactly-once financial behaviour, never PostgreSQL concurrency.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F70: Course-first production publication", () => {
  const timeoutErr = () => {
    const e = new Error("Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`") as Error & { code: string; meta: { code: string }; clientVersion: string };
    Object.defineProperty(e, "name", { value: "PrismaClientKnownRequestError" });
    e.code = "P2010";
    e.meta = { code: "55P03" };
    e.clientVersion = "test";
    return e;
  };
  const courseLocks = () => world.events.filter((e) => e === "lock:Course:FOR KEY SHARE").length;

  it("the Course FOR KEY SHARE precedes the ownership fence, every later lock, the plan insert and the provider-spend settlement; the bounds are the finalizer's, unchanged", async () => {
    const f = await arrange();
    await runPrepared(() => {
      world.events.length = 0;
    });
    const at = (n: string) => world.events.indexOf(n);
    expect(courseLocks()).toBe(1);
    expect(at("lock:Course:FOR KEY SHARE")).toBeLessThan(at("job.fence"));
    expect(at("job.fence")).toBeLessThan(at("lock:ScriptVersion:FOR SHARE"));
    expect(at("lock:ScriptVersion:FOR SHARE")).toBeLessThan(at("lock:Lesson:FOR UPDATE"));
    expect(at("lock:Lesson:FOR UPDATE")).toBeLessThan(at("plan.create"));
    expect(at("plan.create")).toBeLessThan(at("spend.settle"));
    expect(world.events).not.toContain("lock:Course:FOR NO KEY UPDATE");
    expect(world.txOptions.filter((o) => o !== undefined && !isIntakeTx(o))).toEqual([{ maxWait: 1000, timeout: 4000 }]);
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.txLog.settleTx).toBe(1);
  });

  it("D58 / D59: ONE Course-lock timeout then success: the retry is a NEW transaction with explicit bounds inside the shared deadline; one plan, one settlement, ONE provider call", async () => {
    const f = await arrange();
    world.lockTimeoutSets.length = 0;
    const { row } = await runPrepared(() => {
      world.courseLockFailure = { times: 1, error: timeoutErr };
    });
    expect(row).toMatchObject({ status: "SUCCEEDED", errorCode: null });
    expect(courseLocks()).toBe(2);
    expect(f.sdkCalls.length).toBe(1);
    expect(world.plans).toHaveLength(1);
    expect(f.spend.log).toEqual({ acquire: 1, settle: 0, read: 0, applied: 1 }); // no verification read, no second settlement
    expect(f.spend.txLog.settleTx).toBe(1);
    expect(settled(only(f.spend))).toEqual({ state: "COMPLETED_KNOWN_COST", reserved: false });
    const bounds = world.txOptions.filter((o) => o !== undefined && !isIntakeTx(o)) as { maxWait: number; timeout: number }[];
    expect(bounds[0]).toEqual({ maxWait: 1000, timeout: 4000 });
    expect(bounds).toHaveLength(2);
    expect(bounds[1]!.maxWait + bounds[1]!.timeout).toBeLessThanOrEqual(5000); // never more than the original publication window: the persistence budget is not restarted
    expect(world.lockTimeoutSets.filter((v) => v === "0")).toHaveLength(1); // exactly one restoration (the successful attempt); none after the failed Course statement
  });

  it("D58: TWO Course-lock timeouts: a CONFIRMED rollback, then the existing failure finalization settles FAILED_KNOWN_COST exactly once (no plan, no repeated provider call, no third attempt)", async () => {
    const f = await arrange();
    const { row } = await runPrepared(() => {
      world.courseLockFailure = { times: 2, error: timeoutErr };
    });
    expect(courseLocks()).toBe(2);
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_PERSISTENCE_FAILED" });
    expect(world.plans).toHaveLength(0);
    expect(world.events).toContain("ROLLBACK");
    expect(world.events).not.toContain("job.fence"); // the ownership fence was never reached in either attempt
    expect(f.sdkCalls.length).toBe(1);
    expect(f.spend.txLog).toEqual({ settleTx: 1, lockedRead: 1 });
    expect(settled(only(f.spend))).toEqual({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(f.spend.counters()).toEqual({ failedCostSettled: only(f.spend).cost, completedSettled: "0", reserved: 0 });
  });

  it("D58: a failure AFTER the ownership fence is never retried by the Course helper (the ledger-side failure is the existing in-transaction error): one Course lock, one rollback", async () => {
    const f = await arrange();
    f.spend.hooks.beforeSettle = (a) => {
      a.state = "UNKNOWN_COST";
      a.reserved = true;
    };
    const { row } = await run();
    expect(courseLocks()).toBe(1);
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(world.plans).toHaveLength(0);
  });
});
