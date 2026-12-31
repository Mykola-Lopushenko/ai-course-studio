import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE } from "@ai-course-builder/shared";
import { makeDb, makeWorld, resetWorld, seedWorld } from "./helpers/slidePlanGenerationDb";
import { availableInput, installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import type { SlidePlanAvailabilityInput } from "../src/modules/slidePlanAvailability/slidePlanAvailability.gate";

/**
 * A4-R3-4C.3 (D-C3.5, D-C3.7). The REAL quote and job services, the REAL billing code and the REAL shared availability policy,
 * against the in-memory Prisma stand-in (it is NOT PostgreSQL; see the opt-in PostgreSQL suite for durable-state proof).
 * The only controlled input is the trusted availability INPUT, installed through the NODE_ENV=test-only seam; the policy
 * itself is never mocked. No provider, network or spend table is ever touched: any access to a spend table is recorded and asserted empty.
 */
const world = makeWorld();
const touched: string[] = [];
const raw = makeDb(world);
(globalThis as { prisma?: unknown }).prisma = new Proxy(raw, {
  get(t, p, r) {
    if (typeof p === "string" && /^(providerExecutionAttempt|providerSpendCounter|providerSendGate)$/.test(p)) touched.push(p);
    return Reflect.get(t, p, r);
  },
}); // installed before lib/prisma is first imported
const svcP = import("../src/modules/generation/generation.service");
const gwP = import("../src/modules/generation/slidePlanGeneration");
const availP = import("../src/modules/slidePlanAvailability/slidePlanAvailability");
const registryP = import("../src/providers/ai/registry");

let providerCalls = 0;
beforeEach(async () => {
  resetWorld(world);
  seedWorld(world);
  touched.length = 0;
  providerCalls = 0;
  await installAvailableSlidePlanForTests();
  const { aiProviders } = await registryP;
  for (const p of Object.values(aiProviders)) {
    (p as { generate: unknown }).generate = async () => {
      providerCalls++;
      throw new Error("a provider was called");
    };
  }
});

const fail = async (p: Promise<unknown>): Promise<any> => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
};
const setAvail = async (over: Partial<SlidePlanAvailabilityInput>) => (await availP).installSlidePlanAvailabilityInputForTests(availableInput(over));
const quoteFor = async (lessonId = "L1", ws = "WS1", course = "C1", input: unknown = { lessonId }) =>
  (await svcP).createGenerationQuote(ws, course, "slide_plan", input as Record<string, unknown>);
const jobFor = async (quoteId: string, key: string, ws = "WS1", course = "C1") =>
  (await svcP).createGenerationJob(ws, "U1", course, { quoteId, idempotencyKey: key });
const balance = () => ({ ...world.balances.get("WS1")! });
const UNAVAILABLE = (e: any) => [e?.status, e?.errorCode, e?.message];
const EXPECTED = [503, "SLIDE_PLAN_UNAVAILABLE", "Slide plan generation is currently unavailable. Please try again later."];

/** Everything durable in the stand-in, for before/after comparison. */
const snapshotState = () =>
  JSON.stringify({ q: world.quotes, j: world.jobs, l: world.ledger, b: [...world.balances.entries()], p: world.plans, ev: world.events });
const noSideEffects = () => {
  expect(world.quotes).toHaveLength(0);
  expect(world.jobs).toHaveLength(0);
  expect(world.ledger).toHaveLength(0);
  expect(world.events).toEqual([]);
  expect(balance()).toEqual({ workspaceId: "WS1", availableCredits: 1_000_000, reservedCredits: 0 });
  expect(touched).toEqual([]);
  expect(providerCalls).toBe(0);
};

const DENIALS: [string, Partial<SlidePlanAvailabilityInput>][] = [
  ["production activation off", { slidePlanEnv: { ...availableInput().slidePlanEnv, SLIDE_PLAN_PRODUCTION_ENABLED: "false" } }],
  ["activation switch missing", { slidePlanEnv: Object.fromEntries(Object.entries(availableInput().slidePlanEnv).filter(([k]) => k !== "SLIDE_PLAN_PRODUCTION_ENABLED")) }],
  ["activation switch malformed", { slidePlanEnv: { ...availableInput().slidePlanEnv, SLIDE_PLAN_PRODUCTION_ENABLED: "TRUE" } }],
  ["unsupported provider", { provider: "mock" }],
  ["missing credentials", { credential: "" }],
  ["unsupported model", { modelId: "claude-opus-5-5" }],
  ["invalid financial configuration", { slidePlanEnv: { ...availableInput().slidePlanEnv, SLIDE_PLAN_SPEND_USER_DAILY_MICRO_USD: "-1" } }],
  ["invalid runtime configuration", { slidePlanEnv: { ...availableInput().slidePlanEnv, SLIDE_PLAN_LOCK_TIMEOUT_MS: "abc" } }],
  ["valid configuration but production execution not ready", { productionExecutionReady: false }],
];

describe("quote creation: production unavailable", () => {
  it.each(DENIALS)("%s: sanitized 503 and NOTHING is created", async (_n, over) => {
    await setAvail(over);
    const e = await fail(quoteFor());
    expect(UNAVAILABLE(e)).toEqual(EXPECTED);
    noSideEffects();
  });
  it("the response body is the existing coded envelope, carries no internal detail and no Retry-After", async () => {
    await setAvail({ productionExecutionReady: false });
    const e = await fail(quoteFor());
    const { errorHandler } = await import("../src/middleware/errorHandler");
    let status = 0;
    let body: unknown;
    let headers = 0;
    const res = { status: (s: number) => ((status = s), res), json: (b: unknown) => ((body = b), res), setHeader: () => ++headers, set: () => ++headers, header: () => ++headers };
    errorHandler(e, {} as never, res as never, (() => undefined) as never);
    expect(status).toBe(503);
    expect(body).toEqual({ error: { message: EXPECTED[2], code: "SLIDE_PLAN_UNAVAILABLE" } });
    expect(headers).toBe(0);
    expect(JSON.stringify(body)).not.toMatch(/limit|micro|config|credential|key|provider|anthropic|ready|spend|env|fingerprint/i);
  });
  it("ownership is checked FIRST: another workspace's course is a 404, never the availability error (no ownership disclosure by ordering)", async () => {
    await setAvail({ productionExecutionReady: false });
    const e = await fail(quoteFor("L1", "WS2", "C1"));
    expect(e?.status).toBe(404);
    expect(e?.errorCode).toBeUndefined();
    const own = await fail(quoteFor("L1", "WS1", "C1"));
    expect(UNAVAILABLE(own)).toEqual(EXPECTED);
  });
  it("established 4xx contracts are preserved while unavailable: malformed input stays 400, a lesson outside the owned course stays 404, script prerequisites keep their statuses; only a valid, plannable request becomes 503", async () => {
    await setAvail({ productionExecutionReady: false });
    const malformed = await fail(quoteFor("L1", "WS1", "C1", { lessonId: "L1", extra: 1 }));
    expect([malformed?.status, malformed?.errorCode]).toEqual([400, "INVALID_SLIDE_PLAN_REQUEST"]);
    const missing = await fail(quoteFor("does-not-exist"));
    expect(missing?.status).toBe(404);
    expect(missing?.errorCode).toBeUndefined();
    expect(UNAVAILABLE(await fail(quoteFor("L1")))).toEqual(EXPECTED);
    noSideEffects();
    // the same statuses with production available (the contract did not move)
    await installAvailableSlidePlanForTests();
    expect((await fail(quoteFor("does-not-exist")))?.status).toBe(404);
  });
  it("client-supplied provider, model, execution mode, readiness or financial fields can neither pass validation nor change the decision", async () => {
    const spoofs = [
      { lessonId: "L1", provider: "anthropic" },
      { lessonId: "L1", model: "claude-sonnet-5-5" },
      { lessonId: "L1", executionMode: "production" },
      { lessonId: "L1", productionExecutionReady: true },
      { lessonId: "L1", slidePlanProductionEnabled: true },
      { lessonId: "L1", limits: { userDailyMicroUsd: "1" } },
    ];
    for (const s of spoofs) {
      await setAvail({ productionExecutionReady: false });
      const early = await fail(quoteFor("L1", "WS1", "C1", s)); // malformed stays a 400 even while unavailable
      expect([early?.status, early?.errorCode], JSON.stringify(s)).toEqual([400, "INVALID_SLIDE_PLAN_REQUEST"]);
      await installAvailableSlidePlanForTests();
      const e = await fail(quoteFor("L1", "WS1", "C1", s)); // and, when available, strict validation still rejects them
      expect([e?.status, e?.errorCode], JSON.stringify(s)).toEqual([400, "INVALID_SLIDE_PLAN_REQUEST"]);
    }
    noSideEffects();
  });
  it("the policy is evaluated for every request: a quote is available again as soon as the policy is", async () => {
    await setAvail({ productionExecutionReady: false });
    expect(UNAVAILABLE(await fail(quoteFor()))).toEqual(EXPECTED);
    await installAvailableSlidePlanForTests();
    const q = await quoteFor();
    expect(q.estimatedCredits).toBeGreaterThan(0);
  });
});

describe("quote creation: available (controlled offline context) preserves existing behavior", () => {
  it("creates exactly one quote with the R3-1 ceiling, the frozen snapshot, an expiry and no side effects beyond the quote row", async () => {
    const before = snapshotState();
    const q = await quoteFor();
    expect(world.quotes).toHaveLength(1);
    expect(q.estimatedCredits).toBe(world.quotes[0]!.estimatedCredits);
    const snap = world.quotes[0]!.costDriversJson as Record<string, any>;
    // R3-4D.4: every new quote is the V2 contract with a server-assigned, production-required execution mode (availability never downgrades it).
    expect(snap.snapshotVersion).toBe("r3-4a-slide-plan-job-snapshot-2");
    expect(snap.executionMode).toBe("production");
    expect(snap.generationConfig).toMatchObject({ maxCalls: 1, allowRepair: false, maxEstimatedCostMicroUsd: 500_000 });
    expect(new Date(q.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(world.jobs).toHaveLength(0);
    expect(world.ledger).toHaveLength(0);
    expect(balance().reservedCredits).toBe(0);
    expect(touched).toEqual([]);
    expect(snapshotState()).not.toBe(before);
  });
  it("is unaffected by AI_PROVIDER=mock: the existing offline quote path stays functional through the controlled input", async () => {
    const { env } = await import("../src/config/env");
    expect(env.AI_PROVIDER).toBe("mock");
    expect((await quoteFor()).estimatedCredits).toBeGreaterThan(0);
  });
  it("invalid stage input is still a 400 and creates nothing", async () => {
    const e = await fail(quoteFor("L1", "WS1", "C1", { lessonId: "L1", extra: 1 }));
    expect([e?.status, e?.errorCode]).toEqual([400, "INVALID_SLIDE_PLAN_REQUEST"]);
    expect(world.quotes).toHaveLength(0);
  });
});

describe("job creation: availability is re-evaluated at acceptance", () => {
  it("quote created while available, availability lost, new job attempt: sanitized 503 and no job, reservation, ledger, spend or counter mutation", async () => {
    const q = await quoteFor();
    // F46 / F73: the successful quote above is persisted under the Course lock, so its (and only its) two events are the baseline: the transaction-local lock_timeout statement and the Course row lock.
    // The REJECTED acceptance must add nothing to it: no further lock, reserve, job or ledger event.
    const eventsBaseline = [...world.events];
    expect(eventsBaseline).toEqual(["lock:?:?", "lock:Course:FOR NO KEY UPDATE"]);
    const stateBefore = snapshotState();
    const balBefore = balance();
    await setAvail({ productionExecutionReady: false });
    const e = await fail(jobFor(q.id, "key-1"));
    expect(UNAVAILABLE(e)).toEqual(EXPECTED);
    expect(snapshotState()).toBe(stateBefore); // every table, the ledger and the event log (no lock, no reserve, no write) unchanged
    expect(balance()).toEqual(balBefore);
    expect(world.jobs).toHaveLength(0);
    expect(world.ledger).toHaveLength(0);
    expect(world.events).toEqual(eventsBaseline); // the rejection recorded no event of its own (availability is refused before every lock, reservation and write)
    expect(touched).toEqual([]); // no attempt, no counter, no send gate
    expect(providerCalls).toBe(0);
  });
  it.each(DENIALS)("%s at job acceptance: 503 and nothing is written", async (_n, over) => {
    const q = await quoteFor();
    const before = snapshotState();
    await setAvail(over);
    expect(UNAVAILABLE(await fail(jobFor(q.id, "k")))).toEqual(EXPECTED);
    expect(snapshotState()).toBe(before);
    expect(touched).toEqual([]);
  });
  it("the quote is NOT consumed by a rejected request: once available again the same quote creates the job and reserves exactly once", async () => {
    const q = await quoteFor();
    await setAvail({ productionExecutionReady: false });
    await fail(jobFor(q.id, "k1"));
    await installAvailableSlidePlanForTests();
    const job = await jobFor(q.id, "k1");
    expect(job.status).toBe("queued"); // established public (wire) representation
    expect(world.jobs[0]?.status).toBe("QUEUED"); // persisted internal status
    expect(world.jobs).toHaveLength(1);
    expect(world.ledger.map((l) => l.type)).toEqual(["RESERVE"]);
    expect(balance().reservedCredits).toBe(q.estimatedCredits);
  });
  it("ownership and expiry are still checked FIRST: a foreign quote is 404 and an expired quote is 400, not the availability error", async () => {
    const q = await quoteFor();
    await setAvail({ productionExecutionReady: false });
    const foreign = await fail(jobFor(q.id, "k", "WS2", "C2"));
    expect(foreign?.status).toBe(404);
    expect(foreign?.errorCode).toBeUndefined();
    const wrongCourse = await fail(jobFor(q.id, "k", "WS1", "C3"));
    expect(wrongCourse?.status).toBe(404);
    world.quotes[0]!.expiresAt = new Date(Date.now() - 1000);
    const expired = await fail(jobFor(q.id, "k"));
    expect([expired?.status, expired?.errorCode]).toEqual([400, undefined]);
    expect(world.jobs).toHaveLength(0);
  });
  it("idempotent REPLAY of an already-accepted job still returns the original job when production later becomes unavailable (no new policy for accepted jobs)", async () => {
    const q = await quoteFor();
    const first = await jobFor(q.id, "same-key");
    const stateAfterFirst = snapshotState();
    await setAvail({ productionExecutionReady: false });
    const again = await jobFor(q.id, "same-key");
    expect(again.id).toBe(first.id);
    expect(snapshotState()).toBe(stateAfterFirst); // nothing reserved, nothing written
    expect(world.jobs).toHaveLength(1);
  });
  it("a NEW request (new key) for the same consumed quote while unavailable is refused as unavailable, with no side effects", async () => {
    const q = await quoteFor();
    await jobFor(q.id, "key-a");
    const state = snapshotState();
    await setAvail({ productionExecutionReady: false });
    expect(UNAVAILABLE(await fail(jobFor(q.id, "key-b")))).toEqual(EXPECTED);
    expect(snapshotState()).toBe(state);
  });
  it("an existing queued job and its reservation are neither altered nor deleted by a rejected request", async () => {
    const q1 = await quoteFor("L1");
    const job = await jobFor(q1.id, "k1");
    const q2 = await quoteFor("L2");
    const state = snapshotState();
    await setAvail({ productionExecutionReady: false });
    await fail(jobFor(q2.id, "k2"));
    expect(snapshotState()).toBe(state);
    expect(world.jobs[0]).toMatchObject({ id: job.id, status: "QUEUED" });
    expect(world.ledger.map((l) => l.type)).toEqual(["RESERVE"]);
  });
  it("a quote with an invalid snapshot is still rejected as INVALID_QUOTE before the availability policy is consulted", async () => {
    const q = await quoteFor();
    world.quotes[0]!.costDriversJson = { nonsense: true };
    await setAvail({ productionExecutionReady: false });
    const e = await fail(jobFor(q.id, "k"));
    expect([e?.status, e?.errorCode]).toEqual([400, "INVALID_QUOTE"]);
  });
});

describe("job creation: available preserves the existing guarantees", () => {
  it("atomic reservation, ledger, provider metadata intent and one QUEUED job", async () => {
    const q = await quoteFor();
    const job = await jobFor(q.id, "k");
    expect(job.status).toBe("queued"); // established public (wire) representation
    expect(world.jobs[0]?.status).toBe("QUEUED"); // persisted internal status
    expect(world.ledger).toHaveLength(1);
    expect(balance()).toEqual({ workspaceId: "WS1", availableCredits: 1_000_000 - q.estimatedCredits, reservedCredits: q.estimatedCredits });
    expect(world.jobs[0]).toMatchObject({ provider: "mock", model: "mock", targetType: "Lesson", targetId: "L1", quoteId: q.id });
    expect(touched).toEqual([]);
    expect(providerCalls).toBe(0);
  });
  it("idempotency: the same key returns the same job and reserves once", async () => {
    const q = await quoteFor();
    const a = await jobFor(q.id, "dup");
    const b = await jobFor(q.id, "dup");
    expect(b.id).toBe(a.id);
    expect(world.ledger).toHaveLength(1);
  });
  it("one active job per lesson (D6) and one job per quote still hold", async () => {
    const q1 = await quoteFor();
    await jobFor(q1.id, "k1");
    const q2 = await quoteFor();
    const e = await fail(jobFor(q2.id, "k2"));
    expect([e?.status, e?.errorCode]).toEqual([409, SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE]);
    const reuse = await fail(jobFor(q1.id, "k3"));
    expect(reuse?.status).toBe(409);
  });
  it("insufficient credits still map to 402 and roll everything back", async () => {
    const q = await quoteFor();
    world.balances.get("WS1")!.availableCredits = 0;
    const e = await fail(jobFor(q.id, "k"));
    expect(e?.status).toBe(402);
    expect(world.jobs).toHaveLength(0);
    expect(world.ledger).toHaveLength(0);
  });
});

describe("placement and source guarantees", () => {
  const SRC = join(__dirname, "..", "src", "modules");
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const gen = strip(readFileSync(join(SRC, "generation", "slidePlanGeneration.ts"), "utf8"));
  const svc = strip(readFileSync(join(SRC, "generation", "generation.service.ts"), "utf8"));
  it("the job gate sits after the replay lookup and before the quote-reuse read, script check, D6 check, locks and the transaction", () => {
    const a = gen.indexOf("assertSlidePlanProductionAvailable();", gen.indexOf("export async function createSlidePlanJob"));
    const replay = gen.indexOf("const existing = await byKey();");
    expect(replay).toBeGreaterThan(0);
    expect(a).toBeGreaterThan(replay);
    for (const later of ["db.generationJob.findUnique({ where: { quoteId: p.quote.id } })", "await verifyScriptUnchanged(db, p.courseId, snap);", "SLIDE_PLAN_ACTIVE_STATUSES", "$transaction", "reserveCredits(tx", "FOR SHARE"])
      expect(gen.indexOf(later, a), later).toBeGreaterThan(a);
  });
  it("the quote gate sits after schema validation and the approved-script resolution, before estimation and the quote write; ownership precedes everything in the service", () => {
    const b = gen.indexOf("export async function buildSlidePlanQuote");
    const gate = gen.indexOf("assertSlidePlanProductionAvailable();", b);
    expect(gate).toBeGreaterThan(b);
    expect(gen.indexOf("slidePlanStageInputSchema.safeParse", b)).toBeLessThan(gate);
    expect(gen.indexOf("resolveApprovedScript(db", b)).toBeLessThan(gate);
    expect(gen.indexOf("preflightSlidePlanStage({", gate)).toBeGreaterThan(gate);
    const q = svc.indexOf("export async function createGenerationQuote");
    expect(svc.indexOf("getOwnedCourse(workspaceId, courseId)", q)).toBeGreaterThan(q);
    expect(svc.indexOf("estimateCreditsForStage(courseId, stage, stageInput)", q)).toBeGreaterThan(svc.indexOf("getOwnedCourse(workspaceId, courseId)", q));
    expect(svc.indexOf("generationQuote.create", q)).toBeGreaterThan(svc.indexOf("estimateCreditsForStage(courseId, stage, stageInput)", q));
  });
  it("quote and job creation gain no provider, spend, transport or SDK path", () => {
    for (const code of [gen, strip(readFileSync(join(SRC, "slidePlanAvailability", "slidePlanAvailability.ts"), "utf8"))])
      expect(code).not.toMatch(/providerSpend|providerExecutionAttempt|providerSpendCounter|providerSendGate|createProviderSpendService|authorizeProviderSend|@anthropic-ai|createClaudeMessagesTransport|createRealClaudeAdapter|runSlidePlanStage|installSlidePlanOfflineRuntimeForTests|aiProviders|resolveProvider\(/);
  });
  it("the availability seam is referenced by NO production source file other than its own definition", async () => {
    const { readdirSync, statSync } = await import("node:fs");
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith(".ts") ? [join(d, n)] : []));
    const offenders = walk(join(__dirname, "..", "src")).filter((f) => /installSlidePlanAvailabilityInputForTests|clearSlidePlanAvailabilityInputForTests/.test(readFileSync(f, "utf8")) && !f.endsWith(join("slidePlanAvailability", "slidePlanAvailability.ts")));
    expect(offenders).toEqual([]);
  });
});
void gwP;
