import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { makeDb, makeWorld, resetWorld, seedWorld } from "./helpers/slidePlanGenerationDb";
import { freezeQuoteExecutionModeForTests, worldQuoteStore } from "./helpers/slidePlanOfflineFixture";
import { FIX, okResponse } from "./slideRealPlannerHelpers";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import {
  AUTHORIZATION_PHRASE,
  createExperimentalAuthorization,
} from "../src/lib/slides/planner/realPlannerConfig";
import type {
  PlannerTransport,
  TransportRequest,
} from "../src/lib/slides/planner/realClaudeAdapter";
import {
  faithfulSummaryDraft,
  invalidSourceDraft,
  unsupportedClaimDraft,
  validExactQuoteDraft,
} from "../src/lib/slides/experiments/mockClaudeResponses";

/**
 * A4-R3-4B. The slide_plan worker path (claim -> OFFLINE execution -> R3-3 persistence -> billing reconciliation) driven
 * through the real generation service, worker, billing and R3-3 persistence code against an in-memory Prisma stand-in.
 * These prove logic, ordering, rollback and classification. They are NOT PostgreSQL: row locks, the xmin probe and real
 * transactions are covered only by slidePlanExecution.postgres.integration.test.ts (opt-in).
 */
const world = makeWorld();
(globalThis as { prisma?: unknown }).prisma = makeDb(world);
const svcP = import("../src/modules/generation/generation.service");
const workerP = import("../src/modules/generation/generation.worker");
const execP = import("../src/modules/generation/slidePlanExecution");
const registryP = import("../src/providers/ai/registry");
const envP = import("../src/config/env");
const typesP = import("../src/providers/ai/types");

const SRC = join(__dirname, "..", "src");
const src = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
// slidePlans.write.service imports lib/prisma, so it MUST be imported dynamically, after globalThis.prisma is installed above.
// (A static import is hoisted above that assignment by real Vitest/ESM and would bind the real PrismaClient singleton.)
const writeP = import("../src/modules/lessonPlans/slidePlans.write.service");
let buildApprovedScriptInput: (typeof import("../src/modules/lessonPlans/slidePlans.write.service"))["buildApprovedScriptInput"];
/** Sentence ids are bound to the script VERSION id, so drafts are built from the approved script as the server resolves it. */
let curLesson = "L1";
function idx(lessonId = curLesson) {
  const lesson = world.lessons.find((l) => l.id === lessonId)!;
  const sc = world.scripts.find((x) => x.id === lesson.approvedScriptVersionId)!;
  return buildSentenceIndex(buildApprovedScriptInput(sc.id, sc.contentJson) as never);
}

let providerCalls = 0;
let networkCalls = 0;
const realFetch = (globalThis as { fetch?: unknown }).fetch;

beforeEach(async () => {
  await installAvailableSlidePlanForTests(); // A4-R3-4C.3: real policy, controlled trusted input
  buildApprovedScriptInput = (await writeP).buildApprovedScriptInput;
  curLesson = "L1";
  resetWorld(world);
  seedWorld(world);
  for (const sc of world.scripts) sc.contentJson = { sections: clone(FIX.script.sections) };
  (await execP).clearSlidePlanOfflineRuntimeForTests();
  providerCalls = 0;
  networkCalls = 0;
  (globalThis as { fetch?: unknown }).fetch = () => {
    networkCalls++;
    throw new Error("network attempted");
  };
  for (const p of Object.values((await registryP).aiProviders)) {
    (p as { generate: unknown }).generate = async () => {
      providerCalls++;
      throw new Error("a provider was called");
    };
  }
});
// restore fetch for any later file in the same worker
import { afterAll } from "vitest";
import { acquirePublicationCourseLock } from "../src/modules/generation/slidePlanPublicationLock";
afterAll(() => {
  (globalThis as { fetch?: unknown }).fetch = realFetch;
});

interface RuntimeOpts {
  raw?: (req: TransportRequest) => string;
  fail?: Error;
  stopReason?: string;
  onSend?: () => void;
  authorize?: "default" | "wrong-prompt" | "none";
}
async function install(
  mk: ((i: ReturnType<typeof idx>) => unknown) | null = validExactQuoteDraft,
  o: RuntimeOpts = {},
) {
  const requests: TransportRequest[] = [];
  const transport: PlannerTransport = {
    async send(req) {
      requests.push(req);
      const body = o.raw ? o.raw(req) : JSON.stringify(mk ? mk(idx()) : null); // built from the script as planned, BEFORE any mid-flight edit
      o.onSend?.();
      if (o.fail) throw o.fail;
      return okResponse(body, {
        model: req.model,
        ...(o.stopReason ? { stopReason: o.stopReason } : {}),
      });
    },
  };
  (await execP).installSlidePlanOfflineRuntimeForTests({
    transport,
    authorizationFor: (b) => {
      if (o.authorize === "none") return null as never;
      return createExperimentalAuthorization({
        confirmation: AUTHORIZATION_PHRASE,
        authorizedBy: "unit-test",
        scope: o.authorize === "wrong-prompt" ? { ...b, promptFingerprint: "0".repeat(64) } : b,
      });
    },
  });
  return requests;
}

const bal = () => world.balances.get("WS1")!;
/**
 * R3-4D.4 (Q2.5, approved fixture option A). Every ORDINARY quote is production-required, so the offline suites freeze the freshly created, still
 * unconsumed quote as `offline_test` through the explicit test-only helper BEFORE the real `createGenerationJob` copies it. Quote creation, the job
 * copy, the reservation, the worker and settlement all stay real; only the intended mode field differs. `mode: "production"` keeps the ordinary job
 * (used by the regressions proving a production-required job never runs offline).
 */
async function makeJob(lessonId = "L1", key = "k1", ws = "WS1", course = "C1", mode: "offline_test" | "production" = "offline_test") {
  const { createGenerationQuote, createGenerationJob } = await svcP;
  const q = await createGenerationQuote(ws, course, "slide_plan", { lessonId });
  if (mode === "offline_test") await freezeQuoteExecutionModeForTests(worldQuoteStore(world), q.id);
  const j = await createGenerationJob(ws, "U1", course, { quoteId: q.id, idempotencyKey: key });
  return { q, j };
}
async function runOne(lessonId = "L1", key = "k1") {
  curLesson = lessonId;
  const { claimNextJob, runClaimedJob } = await workerP;
  const made = await makeJob(lessonId, key);
  const claimed = await claimNextJob("w-" + key);
  expect(claimed?.id).toBe(made.j.id);
  await runClaimedJob(claimed!);
  return { ...made, claimed: claimed!, row: world.jobs.find((x) => x.id === made.j.id)! };
}
const types = () => world.ledger.map((l) => l.type);
const noPlan = () => expect(world.plans).toHaveLength(0);
const fullyReleased = (q: { estimatedCredits: number }) => {
  expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
  expect(types()).toEqual(["RESERVE", "RELEASE"]);
  expect(world.ledger[1]!.amount).toBe(q.estimatedCredits);
};
const FIXED = async () => (await execP).SLIDE_PLAN_EXECUTION_MESSAGES;

/** Temporarily overrides env fields (also to undefined) and ALWAYS restores them, even when an assertion inside fails. */
async function withEnv<T>(patch: Record<string, unknown>, fn: () => Promise<T> | T): Promise<T> {
  const target = (await envP).env as unknown as Record<string, unknown>;
  const saved = Object.fromEntries(Object.keys(patch).map((k) => [k, target[k]]));
  try {
    Object.assign(target, patch);
    return await fn();
  } finally {
    Object.assign(target, saved);
  }
}

describe("success: PASS and NEEDS_HUMAN_REVIEW persist as PENDING_REVIEW, billed zero", () => {
  it("PASS: job SUCCEEDED with completedAt, plan PENDING_REVIEW, lesson target kept, zero charge, full release", async () => {
    const requests = await install();
    const { q, row } = await runOne();
    expect(requests).toHaveLength(1);
    expect(row).toMatchObject({
      status: "SUCCEEDED",
      targetType: "Lesson",
      targetId: "L1",
      actualCreditsUsed: 0,
      errorCode: null,
    });
    expect(row.completedAt instanceof Date).toBe(true);
    expect(world.plans).toHaveLength(1);
    expect(world.plans[0]).toMatchObject({
      lessonId: "L1",
      courseId: "C1",
      generationJobId: row.id,
      approvalStatus: "PENDING_REVIEW",
      validationState: "PASS",
      sourceType: "AI_GENERATED",
    });
    expect(world.lessons.find((l) => l.id === "L1")!.approvedSlidePlanVersionId ?? null).toBeNull(); // never auto-approved
    expect(world.ledger.map((l) => [l.type, l.amount])).toEqual([
      ["RESERVE", q.estimatedCredits],
      ["CHARGE", 0],
      ["RELEASE", q.estimatedCredits],
    ]);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
    expect(world.events.indexOf("plan.create")).toBeGreaterThan(-1);
    expect(providerCalls).toBe(0);
    expect(networkCalls).toBe(0);
  });
  it("NEEDS_HUMAN_REVIEW: also PENDING_REVIEW, with open review items and no approval", async () => {
    await install(faithfulSummaryDraft);
    const { row } = await runOne();
    expect(row.status).toBe("SUCCEEDED");
    expect(world.plans[0]).toMatchObject({
      approvalStatus: "PENDING_REVIEW",
      validationState: "NEEDS_HUMAN_REVIEW",
    });
    expect((world.plans[0]!.reviewItemsJson as unknown[]).length).toBeGreaterThan(0);
    expect(world.lessons.find((l) => l.id === "L1")!.approvedSlidePlanVersionId ?? null).toBeNull();
  });
  it("the success handler runs after the SUCCEEDED write and before completedAt (R3-3's xmin position)", async () => {
    await install();
    const { row } = await runOne();
    expect(world.events.filter((e) => e.startsWith("lock:")).slice(-3)).toEqual([
      "lock:GenerationJob:FOR UPDATE",
      "lock:ScriptVersion:FOR SHARE",
      "lock:Lesson:FOR UPDATE",
    ]);
    expect(row.status).toBe("SUCCEEDED");
    const w = stripComments(src("modules/generation/generation.worker.ts"));
    const claim = w.indexOf('data: { status: "SUCCEEDED" }');
    const handler = w.indexOf("stageSuccessHandlers[job.stage]");
    const reconcile = w.indexOf("await reconcileJobSuccess(tx");
    const done = w.indexOf("completedAt: new Date(),", reconcile);
    expect(claim).toBeGreaterThan(0);
    expect(claim).toBeLessThan(handler);
    expect(handler).toBeLessThan(reconcile);
    expect(reconcile).toBeLessThan(done);
  });
  it("usage metadata and errors hold no script text, prompt or model output", async () => {
    await install();
    const { row } = await runOne();
    const dump = JSON.stringify([row, world.ledger]);
    for (const sec of FIX.script.sections) {
      const sample = sec.content.slice(0, 40);
      if (sample.length > 10) expect(dump).not.toContain(sample);
    }
    expect(dump).not.toMatch(/draftVersion|sentenceIds|provenance/);
    expect(row.usageMetadataJson.slidePlanExecution).toMatchObject({
      executionMode: "offline_test",
      syntheticUsage: true,
      billedCredits: 0,
      plannerRequestCount: 1,
    });
  });
});

describe("non-success stage outcomes never persist and release the full reservation", () => {
  it("FAIL (a draft citing invalid sources) -> FAILED_VALIDATION / SLIDE_PLAN_INVALID_PLAN", async () => {
    const requests = await install(invalidSourceDraft);
    const { q, row } = await runOne();
    expect(requests).toHaveLength(1);
    expect(row).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_INVALID_PLAN",
      errorMessage: (await FIXED()).SLIDE_PLAN_INVALID_PLAN,
    });
    noPlan();
    fullyReleased(q);
  });
  it("FAIL/INCONCLUSIVE class (unsupported claim, unparseable and forged responses) -> FAILED_VALIDATION, no plan, no repair", async () => {
    for (const [i, raw] of [
      JSON.stringify(unsupportedClaimDraft(idx())),
      "not json at all",
      '{"draftVersion":"x"}',
    ].entries()) {
      resetWorld(world);
      seedWorld(world);
      for (const sc of world.scripts) sc.contentJson = { sections: clone(FIX.script.sections) };
      const requests = await install(null, { raw: () => raw });
      const { q, row } = await runOne("L1", "m" + i);
      expect(requests).toHaveLength(1); // one call: repair is never requested
      expect(row.status).toBe("FAILED_VALIDATION");
      expect(["SLIDE_PLAN_INVALID_PLAN", "SLIDE_PLAN_RESPONSE_REJECTED"]).toContain(row.errorCode);
      noPlan();
      fullyReleased(q);
    }
  });
  it("a response that stops early (max_tokens) is rejected: FAILED_VALIDATION / SLIDE_PLAN_RESPONSE_REJECTED", async () => {
    await install(validExactQuoteDraft, { stopReason: "max_tokens" });
    const { q, row } = await runOne();
    expect(row).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_RESPONSE_REJECTED",
    });
    noPlan();
    fullyReleased(q);
  });
  it("a transport failure is FAILED / SLIDE_PLAN_TRANSPORT_ERROR and the raw error text is never stored", async () => {
    await install(null, {
      fail: new Error("SECRET-TOKEN-xyz connection reset to 10.0.0.1 /srv/keys"),
    });
    const { q, row } = await runOne();
    expect(row).toMatchObject({
      status: "FAILED",
      errorCode: "SLIDE_PLAN_TRANSPORT_ERROR",
      errorMessage: (await FIXED()).SLIDE_PLAN_TRANSPORT_ERROR,
    });
    expect(JSON.stringify(row)).not.toMatch(/SECRET-TOKEN|10\.0\.0\.1|\/srv\/keys/);
    noPlan();
    fullyReleased(q);
  });
  it("BLOCKED: no authorization -> FAILED / UNAVAILABLE; a mismatched authorization -> FAILED_VALIDATION / VERSION_MISMATCH; zero requests", async () => {
    let requests = await install(null, { authorize: "none" });
    let r = await runOne("L1", "b1");
    expect(requests).toHaveLength(0);
    expect(r.row).toMatchObject({
      status: "FAILED",
      errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE",
    });
    noPlan();
    fullyReleased(r.q);
    resetWorld(world);
    seedWorld(world);
    for (const sc of world.scripts) sc.contentJson = { sections: clone(FIX.script.sections) };
    requests = await install(validExactQuoteDraft, { authorize: "wrong-prompt" });
    r = await runOne("L1", "b2");
    expect(requests).toHaveLength(0);
    expect(r.row).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_VERSION_MISMATCH",
    });
    noPlan();
    fullyReleased(r.q);
  });
});

describe("fail closed without an injected runtime", () => {
  it("no runtime -> FAILED / SLIDE_PLAN_EXECUTION_UNAVAILABLE, full release, no provider, no network", async () => {
    const { q, row } = await runOne();
    expect(row).toMatchObject({
      status: "FAILED",
      errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE",
      errorMessage: (await FIXED()).SLIDE_PLAN_EXECUTION_UNAVAILABLE,
    });
    noPlan();
    fullyReleased(q);
    expect(providerCalls).toBe(0);
    expect(networkCalls).toBe(0);
    expect(row.resultPayloadJson).toBeNull();
  });
  it("AI_PROVIDER=anthropic with a key does NOT enable execution and never reaches a provider", async () => {
    await withEnv({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-test-not-real" }, async () => {
      const { q, row } = await runOne();
      expect(row.provider).toBe("anthropic"); // R3-4A metadata, documented limitation: it is ignored by execution
      expect(row).toMatchObject({
        status: "FAILED",
        errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE",
      });
      fullyReleased(q);
      expect(providerCalls).toBe(0);
      expect(networkCalls).toBe(0);
    });
  });
  it("with a runtime installed and AI_PROVIDER=anthropic the job still runs OFFLINE: no provider, no network", async () => {
    await withEnv({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-test-not-real" }, async () => {
      const requests = await install();
      const { row } = await runOne();
      expect(row.status).toBe("SUCCEEDED");
      expect(requests).toHaveLength(1);
      expect(providerCalls).toBe(0);
      expect(networkCalls).toBe(0);
    });
  });
  const validRuntime = () => ({
    transport: { send: async () => okResponse("{}") },
    authorizationFor: () => null as never,
  });
  it("the runtime installs ONLY when NODE_ENV is exactly test (production, development, undefined and other values are refused)", async () => {
    const x = await execP;
    for (const value of ["production", "development", undefined, "", "staging", "TEST"])
      await withEnv({ NODE_ENV: value }, () => {
        expect(
          () => x.installSlidePlanOfflineRuntimeForTests(validRuntime()),
          String(value),
        ).toThrow(/NODE_ENV is test/);
      });
    await withEnv({ NODE_ENV: "test" }, () => {
      expect(() => x.installSlidePlanOfflineRuntimeForTests(validRuntime())).not.toThrow();
    });
    // a refused install must not leave a runtime behind: with none installed the job fails closed
    x.clearSlidePlanOfflineRuntimeForTests();
    await withEnv({ NODE_ENV: "production" }, () => {
      expect(() => x.installSlidePlanOfflineRuntimeForTests(validRuntime())).toThrow();
    });
    const { row } = await runOne();
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
  });
  it("a malformed runtime is refused (under the permitted environment)", async () => {
    const x = await execP;
    expect(() =>
      x.installSlidePlanOfflineRuntimeForTests({
        transport: {} as never,
        authorizationFor: () => null as never,
      }),
    ).toThrow();
    expect(() =>
      x.installSlidePlanOfflineRuntimeForTests({
        transport: { send: async () => okResponse("{}") },
      } as never),
    ).toThrow();
  });
});

describe("strict snapshot, script re-resolution and version drift: nothing reaches the transport", () => {
  type Obj = { [key: string]: unknown };
  const sub = (o: Obj, key: string): Obj => o[key] as Obj;
  const mutate = (fn: (snap: Obj) => void) => {
    const row = world.jobs[0]!;
    const snap = clone(row.inputSnapshot) as Obj;
    fn(snap);
    row.inputSnapshot = snap;
  };
  async function runMutated(fn: (snap: Obj) => void, key = "mut") {
    const { claimNextJob, runClaimedJob } = await workerP;
    const made = await makeJob("L1", key);
    mutate(fn);
    const claimed = await claimNextJob("w");
    await runClaimedJob(claimed!);
    return { ...made, row: world.jobs[0]! };
  }
  const cases: [string, (s: Obj) => void, string][] = [
    ["a missing generationConfig", (s) => delete s.generationConfig, "SLIDE_PLAN_SNAPSHOT_INVALID"],
    [
      "repair switched on in the snapshot",
      (s) => (sub(s, "generationConfig").allowRepair = true),
      "SLIDE_PLAN_SNAPSHOT_INVALID",
    ],
    [
      "more than one planner call in the snapshot",
      (s) => (sub(s, "generationConfig").maxCalls = 2),
      "SLIDE_PLAN_SNAPSHOT_INVALID",
    ],
    [
      "an unexpected key inside stageInput",
      (s) => (sub(s, "stageInput").prompt = "x"),
      "SLIDE_PLAN_SNAPSHOT_INVALID",
    ],
    [
      "a malformed fingerprint",
      (s) => (sub(s, "stageInput").scriptFingerprint = "nope"),
      "SLIDE_PLAN_SNAPSHOT_INVALID",
    ],
    [
      "a lesson id that disagrees with stageInput",
      (s) => (s.lessonId = "L2"),
      "SLIDE_PLAN_SNAPSHOT_INVALID",
    ],
    [
      "a reservation that disagrees with the ceiling",
      (s) => (s.reservedCredits = (s.reservedCredits as number) + 1),
      "SLIDE_PLAN_SNAPSHOT_INVALID",
    ],
    [
      "a different spend cap than the frozen policy",
      (s) => (sub(s, "generationConfig").maxEstimatedCostMicroUsd = 9_999_999),
      "SLIDE_PLAN_SNAPSHOT_INVALID",
    ],
    [
      "a drifted prompt fingerprint",
      (s) => (sub(s, "versions").promptFingerprint = "a".repeat(64)),
      "SLIDE_PLAN_VERSION_MISMATCH",
    ],
    [
      "a drifted wire-schema fingerprint",
      (s) => (sub(s, "versions").wireSchemaFingerprint = "b".repeat(64)),
      "SLIDE_PLAN_VERSION_MISMATCH",
    ],
    [
      "a drifted prompt version",
      (s) => (sub(s, "versions").promptVersion = "old-prompt"),
      "SLIDE_PLAN_VERSION_MISMATCH",
    ],
    [
      "a recomputed ceiling that no longer matches",
      (s) =>
        (sub(s, "ceiling").maxProviderCostMicroUsd =
          (sub(s, "ceiling").maxProviderCostMicroUsd as number) + 1),
      "SLIDE_PLAN_VERSION_MISMATCH",
    ],
    [
      "different quote pricing settings",
      (s) => (sub(s, "quoteSettings").usdPerCredit = 0.5),
      "SLIDE_PLAN_VERSION_MISMATCH",
    ],
  ];
  for (const [name, fn, code] of cases)
    it(`${name} -> ${code}, zero transport calls, full release`, async () => {
      const requests = await install();
      const { q, row } = await runMutated(fn);
      expect(requests).toHaveLength(0);
      expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: code });
      noPlan();
      fullyReleased(q);
    });
  it("an unverified model in the snapshot is refused before the transport", async () => {
    const requests = await install();
    const { q, row } = await runMutated((s) => {
      sub(s, "generationConfig").modelId = "some-unverified-model";
      sub(s, "versions").modelId = "some-unverified-model";
    });
    expect(requests).toHaveLength(0);
    expect(row.status).toBe("FAILED_VALIDATION");
    expect(["SLIDE_PLAN_VERSION_MISMATCH", "SLIDE_PLAN_NOT_PLANNABLE"]).toContain(row.errorCode);
    fullyReleased(q);
  });
  it("a job whose target or quote no longer matches the snapshot is refused", async () => {
    const requests = await install();
    const { claimNextJob, runClaimedJob } = await workerP;
    const { q } = await makeJob();
    world.jobs[0]!.targetId = "L2";
    await runClaimedJob((await claimNextJob("w"))!);
    expect(requests).toHaveLength(0);
    expect(world.jobs[0]).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID",
    });
    fullyReleased(q);
  });
  it("script changed BEFORE execution (content, stale status, moved approval pointer) -> SCRIPT_CHANGED, zero transport calls", async () => {
    const edits: [string, () => void][] = [
      [
        "content",
        () => (world.scripts[0]!.contentJson.sections[1].content += " One extra sentence."),
      ],
      ["stale", () => (world.scripts[0]!.status = "STALE")],
      ["pointer", () => (world.lessons.find((l) => l.id === "L1")!.approvedScriptVersionId = "S2")],
    ];
    for (const [i, [, edit]] of edits.entries()) {
      resetWorld(world);
      seedWorld(world);
      for (const sc of world.scripts) sc.contentJson = { sections: clone(FIX.script.sections) };
      const requests = await install();
      const { claimNextJob, runClaimedJob } = await workerP;
      const { q } = await makeJob("L1", "sc" + i);
      edit();
      await runClaimedJob((await claimNextJob("w"))!);
      expect(requests).toHaveLength(0);
      expect(world.jobs[0]).toMatchObject({
        status: "FAILED_VALIDATION",
        errorCode: "SLIDE_PLAN_SCRIPT_CHANGED",
      });
      noPlan();
      fullyReleased(q);
    }
  });
  it("script changed DURING planning is rejected by R3-3 under its locks: nothing persisted, nothing charged", async () => {
    const requests = await install(validExactQuoteDraft, {
      onSend: () =>
        (world.scripts[0]!.contentJson.sections[1].content +=
          " Changed while the planner was running."),
    });
    const { q, row } = await runOne();
    expect(requests).toHaveLength(1);
    expect(row).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_SCRIPT_CHANGED",
    });
    noPlan();
    expect(types()).toEqual(["RESERVE", "RELEASE"]); // no CHARGE survived the rollback
    fullyReleased(q);
    expect(world.events).toContain("ROLLBACK");
  });
});

describe("tenant isolation and quote integrity", () => {
  it("a quote from another workspace is refused before the transport", async () => {
    const requests = await install();
    const { claimNextJob, runClaimedJob } = await workerP;
    const { q } = await makeJob();
    world.quotes[0]!.workspaceId = "WS2";
    await runClaimedJob((await claimNextJob("w"))!);
    expect(requests).toHaveLength(0);
    expect(world.jobs[0]).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID",
    });
    expect(q.estimatedCredits).toBeGreaterThan(0);
    noPlan();
  });
  it("a job and quote bound to a course that does not own the lesson are refused before the transport", async () => {
    const requests = await install();
    const { claimNextJob, runClaimedJob } = await workerP;
    await makeJob();
    // the quote and the job agree with each other (so the quote-integrity check passes) but lesson L1 belongs to C1
    world.jobs[0]!.courseId = "C3";
    world.quotes[0]!.courseId = "C3";
    await runClaimedJob((await claimNextJob("w"))!);
    expect(requests).toHaveLength(0);
    expect(world.jobs[0]).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID",
    });
    noPlan();
  });
  /** Runs the worker on a job whose quote row was tampered with after creation and checks the fail-closed outcome. */
  async function tamperedQuote(tamper: (quote: { courseId: string; stage: string }) => void) {
    const requests = await install();
    const { claimNextJob, runClaimedJob } = await workerP;
    const { q } = await makeJob();
    const locksBefore = world.events.filter((e) => e.startsWith("lock:")).length;
    tamper(world.quotes[0] as { courseId: string; stage: string });
    await runClaimedJob((await claimNextJob("w"))!);
    expect(requests).toHaveLength(0); // zero transport calls
    expect(world.jobs[0]).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID",
      errorMessage: (await FIXED()).SLIDE_PLAN_SNAPSHOT_INVALID,
    });
    noPlan();
    expect(types()).not.toContain("CHARGE");
    fullyReleased(q); // reservation fully released: RESERVE then RELEASE, balance restored
    expect(world.events.filter((e) => e.startsWith("lock:")).length).toBe(locksBefore); // no persistence locks were taken
    expect(world.lessons.find((l) => l.id === "L1")!.approvedSlidePlanVersionId ?? null).toBeNull();
  }
  it("a slide_plan quote that belongs to ANOTHER COURSE of the same workspace is refused", async () => {
    await tamperedQuote((quote) => (quote.courseId = "C2"));
  });
  it("a quote that belongs to the WRONG STAGE is refused", async () => {
    await tamperedQuote((quote) => (quote.stage = "slides"));
  });
  it("a valid quote (same course, slide_plan stage) still executes successfully", async () => {
    const requests = await install();
    const { q, row } = await runOne();
    expect(requests).toHaveLength(1);
    expect(row).toMatchObject({ status: "SUCCEEDED", actualCreditsUsed: 0 });
    expect(world.plans).toHaveLength(1);
    expect(types()).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
    expect(q.estimatedCredits).toBeGreaterThan(0);
  });
});

describe("billing", () => {
  it("a persistence-side database failure rolls the whole success transaction back: no plan, no charge, one release, fixed message", async () => {
    await install();
    const { claimNextJob, runClaimedJob } = await workerP;
    const { q } = await makeJob();
    world.failLedgerCreate = true; // the CHARGE write inside the success transaction fails ...
    world.failLedgerOnce = true; // ... and the failure path's RELEASE then succeeds
    await runClaimedJob((await claimNextJob("w"))!);
    const row = world.jobs[0]!;
    expect(row).toMatchObject({
      status: "FAILED",
      errorCode: "SLIDE_PLAN_INTERNAL_ERROR",
      errorMessage: (await FIXED()).SLIDE_PLAN_INTERNAL_ERROR,
    });
    expect(JSON.stringify(row)).not.toContain("ledger write failed");
    noPlan();
    fullyReleased(q);
  });
  it("usageCostToCredits: synthetic nonzero usage maps to whole credits, never above the reservation", async () => {
    const { usageCostToCredits } = await execP;
    const pricing = { targetGrossMarginPpm: 400_000, microUsdPerCredit: 10_000 };
    expect(usageCostToCredits(0, pricing, 50)).toEqual({ credits: 0, capped: false });
    // 60_000 micro-USD / (1 - 0.4) / 10_000 micro-USD per credit = 10 credits exactly
    expect(usageCostToCredits(60_000, pricing, 50)).toEqual({ credits: 10, capped: false });
    expect(usageCostToCredits(60_001, pricing, 50)).toEqual({ credits: 11, capped: false }); // rounds up
    expect(usageCostToCredits(9_000_000, pricing, 50)).toEqual({ credits: 50, capped: true });
  });
  it("usageCostToCredits rejects negative, fractional, non-finite and unsafe values", async () => {
    const { usageCostToCredits } = await execP;
    const pricing = { targetGrossMarginPpm: 400_000, microUsdPerCredit: 10_000 };
    for (const bad of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2])
      expect(() => usageCostToCredits(bad, pricing, 50)).toThrow(RangeError);
    expect(() => usageCostToCredits(100, pricing, 0)).toThrow(RangeError);
    expect(() =>
      usageCostToCredits(100, { targetGrossMarginPpm: 1_000_000, microUsdPerCredit: 10_000 }, 5),
    ).toThrow(RangeError);
    expect(() =>
      usageCostToCredits(100, { targetGrossMarginPpm: 400_000, microUsdPerCredit: 0 }, 5),
    ).toThrow(RangeError);
  });
});

describe("R3-4C.6B usageCostToCredits: exact integer boundaries against an independent reference", () => {
  // Independent reference: floor-then-adjust division on BigInt (deliberately NOT the helper's (n + d - 1) / d formulation).
  const M = 1_000_000n;
  const ref = (cost: bigint, ppm: bigint, per: bigint, cap: bigint): { credits: bigint; capped: boolean } => {
    if (cost === 0n) return { credits: 0n, capped: false };
    const num = cost * M; const den = (M - ppm) * per;
    let c = num / den; if (c * den < num) c += 1n;
    return c > cap ? { credits: cap, capped: true } : { credits: c, capped: false };
  };
  const run = async (cost: number, ppm: number, per: number, cap: number) => {
    const { usageCostToCredits } = await execP;
    return usageCostToCredits(cost, { targetGrossMarginPpm: ppm, microUsdPerCredit: per }, cap);
  };
  it("zero cost is zero credits; the smallest positive cost rounds up to one credit", async () => {
    expect(await run(0, 400_000, 10_000, 50)).toEqual({ credits: 0, capped: false });
    expect(await run(1, 400_000, 10_000, 50)).toEqual({ credits: 1, capped: false });
  });
  it("exact rounding boundaries (a whole number of credits stays; one micro-USD more rounds up) for several margins and credit values", async () => {
    for (const [ppm, per] of [[400_000, 10_000], [0, 1], [500_000, 7], [999_999, 3], [250_000, 123_457]] as const) {
      const den = (1_000_000n - BigInt(ppm)) * BigInt(per);
      for (const k of [1n, 2n, 9n, 100n]) {
        const exact = (k * den + M - 1n) / M; // the smallest cost (micro-USD) whose credits reach k, by construction of the reference below
        for (const cost of [exact - 1n, exact, exact + 1n]) {
          if (cost < 0n || cost > BigInt(Number.MAX_SAFE_INTEGER)) continue;
          const r = ref(cost, BigInt(ppm), BigInt(per), 1_000_000_000n);
          expect(await run(Number(cost), ppm, per, 1_000_000_000)).toEqual({ credits: Number(r.credits), capped: false });
        }
      }
    }
  });
  it("below, equal to and above the reservation (above is capped and reported as capped)", async () => {
    expect(await run(60_000, 400_000, 10_000, 50)).toEqual({ credits: 10, capped: false });
    expect(await run(300_000, 400_000, 10_000, 50)).toEqual({ credits: 50, capped: false }); // exactly the reservation: not "capped"
    expect(await run(300_001, 400_000, 10_000, 50)).toEqual({ credits: 50, capped: true });
    expect(await run(9_000_000, 400_000, 10_000, 1)).toEqual({ credits: 1, capped: true });
  });
  it("intermediate precision: the product with 1,000,000 beyond 2^53 is exact (BigInt), up to the largest safe cost", async () => {
    const cost = Number.MAX_SAFE_INTEGER;
    const r = ref(BigInt(cost), 400_000n, 10_000n, BigInt(Number.MAX_SAFE_INTEGER));
    expect(BigInt(cost) * M > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(await run(cost, 400_000, 10_000, Number.MAX_SAFE_INTEGER)).toEqual({ credits: Number(r.credits), capped: false });
  });
  it("frozen margin and credit value are inputs, never read from configuration: different frozen values give different, exact results", async () => {
    const a = await run(90_000, 400_000, 10_000, 1_000);
    const b = await run(90_000, 500_000, 10_000, 1_000);
    expect(a.credits).toBe(Number(ref(90_000n, 400_000n, 10_000n, 1_000n).credits));
    expect(b.credits).toBe(Number(ref(90_000n, 500_000n, 10_000n, 1_000n).credits));
    expect(a.credits).not.toBe(b.credits);
  });
  it("deterministic over repeated calls and over a pseudo-random sweep against the reference", async () => {
    let x = 987654321n;
    for (let n = 0; n < 200; n++) {
      x = (x * 6364136223846793005n + 1442695040888963407n) % (1n << 62n);
      const cost = x % 5_000_000n; const ppm = [0, 300_000, 400_000, 999_999][n % 4]!; const per = [1, 99, 10_000, 250_000][(n >> 1) % 4]!; const cap = [1, 10, 500, 100_000][(n >> 2) % 4]!;
      const want = ref(cost, BigInt(ppm), BigInt(per), BigInt(cap));
      const got = await run(Number(cost), ppm, per, cap);
      expect(got).toEqual({ credits: Number(want.credits), capped: want.capped });
      expect(await run(Number(cost), ppm, per, cap)).toEqual(got);
    }
  });
  it("invalid cost (negative, fractional, non-finite, beyond the safe range) and invalid pricing or reservation throw RangeError (nothing is truncated, saturated or coerced)", async () => {
    for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 2 ** 60]) await expect(run(bad, 400_000, 10_000, 50)).rejects.toBeInstanceOf(RangeError);
    for (const [ppm, per] of [[-1, 10_000], [1_000_000, 10_000], [0.5, 10_000], [400_000, 0], [400_000, -5], [400_000, 2.5], [Number.NaN, 10_000]] as const)
      await expect(run(100, ppm, per, 50)).rejects.toBeInstanceOf(RangeError);
    for (const cap of [0, -1, 1.5, Number.NaN]) await expect(run(100, 400_000, 10_000, cap)).rejects.toBeInstanceOf(RangeError);
  });
});

describe("duplicate execution, stale recovery, independent lessons, D6 slot", () => {
  it("a second runClaimedJob for the same job cannot create a second plan or a second charge", async () => {
    await install();
    const { runClaimedJob } = await workerP;
    const { q, claimed, row } = await runOne();
    expect(row.status).toBe("SUCCEEDED");
    const ledgerBefore = world.ledger.length;
    await runClaimedJob(claimed); // stale object, as a duplicate worker would hold
    expect(world.plans).toHaveLength(1);
    expect(world.ledger).toHaveLength(ledgerBefore);
    expect(types()).toEqual(["RESERVE", "CHARGE", "RELEASE"]);
    expect(q.estimatedCredits).toBeGreaterThan(0);
  });
  it("a worker that lost ownership to stale recovery persists nothing and charges nothing", async () => {
    await install();
    const { claimNextJob, runClaimedJob, recoverStaleRunningJobs } = await workerP;
    const { q } = await makeJob();
    const claimed = (await claimNextJob("w"))!;
    world.jobs[0]!.claimedAt = new Date(0); // the worker looks abandoned
    expect(await recoverStaleRunningJobs()).toBe(1);
    expect(world.jobs[0]).toMatchObject({ status: "FAILED", errorCode: "WORKER_ABANDONED" });
    await runClaimedJob(claimed); // the late worker finishes: its conditional write finds the job no longer RUNNING
    expect(world.jobs[0]).toMatchObject({ status: "FAILED", errorCode: "WORKER_ABANDONED" });
    noPlan();
    expect(types()).toEqual(["RESERVE", "RELEASE"]);
    fullyReleased(q);
  });
  it("two lessons run independently, each gets version 1, and a terminal job frees the D6 slot", async () => {
    await install();
    const a = await runOne("L1", "a");
    const b = await runOne("L2", "b");
    expect([a.row.status, b.row.status]).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(world.plans.map((p) => [p.lessonId, p.version]).sort()).toEqual([
      ["L1", 1],
      ["L2", 1],
    ]);
    const again = await runOne("L1", "c"); // L1's earlier job is terminal: a new one is allowed and gets version 2
    expect(again.row.status).toBe("SUCCEEDED");
    expect(
      world.plans
        .filter((p) => p.lessonId === "L1")
        .map((p) => p.version)
        .sort(),
    ).toEqual([1, 2]);
  });
});

describe("existing stages keep their behavior", () => {
  async function legacyJob(stage: string) {
    const { runClaimedJob } = await workerP;
    world.quotes.push({
      id: "QX",
      workspaceId: "WS1",
      courseId: "C1",
      stage,
      estimatedCredits: 5,
      costDriversJson: {},
      expiresAt: new Date(Date.now() + 1e6),
    });
    world.balances.get("WS1")!.availableCredits -= 5;
    world.balances.get("WS1")!.reservedCredits += 5;
    world.jobs.push({
      id: "JX",
      courseId: "C1",
      userId: "U1",
      stage,
      quoteId: "QX",
      idempotencyKey: "x",
      provider: "mock",
      model: "mock",
      status: "RUNNING",
      attempt: 1,
      inputSnapshot: null,
      targetType: null,
      targetId: null,
      completedAt: null,
      claimedAt: new Date(),
      createdAt: new Date(0),
    });
    await runClaimedJob(world.jobs[0]! as never);
    return world.jobs[0]!;
  }
  it("a plain provider error is still FAILED / PROVIDER_FAILURE with its own message (the legacy path)", async () => {
    const row = await legacyJob("placeholder_stage");
    expect(row).toMatchObject({
      status: "FAILED",
      errorCode: "PROVIDER_FAILURE",
      errorMessage: "a provider was called",
    });
    expect(providerCalls).toBe(1);
  });
  it("a GenerationValidationError is still FAILED_VALIDATION / VALIDATION_FAILED", async () => {
    const { GenerationValidationError } = await typesP;
    for (const p of Object.values((await registryP).aiProviders))
      (p as { generate: unknown }).generate = async () => {
        throw new GenerationValidationError("bad output");
      };
    const row = await legacyJob("placeholder_stage");
    expect(row).toMatchObject({
      status: "FAILED_VALIDATION",
      errorCode: "VALIDATION_FAILED",
      errorMessage: "bad output",
    });
  });
});

describe("R3-4D.4 frozen execution mode: admission precedes every path; a production-required job never runs offline", () => {
  type Obj = { [key: string]: unknown };
  const V1 = "r3-4a-slide-plan-job-snapshot-1";
  const V2 = "r3-4a-slide-plan-job-snapshot-2";
  const dbOf = () => (globalThis as { prisma?: unknown }).prisma as never;
  /** Test-only setup of a HISTORICAL V1 record: the V1 literal and no execution mode (what an R3-4A job and quote looked like). */
  const toV1 = (s: Obj): Obj => {
    const c = clone(s);
    c.snapshotVersion = V1;
    delete c.executionMode;
    return c;
  };
  const edit = (which: "job" | "quote", fn: (snap: Obj) => void) => {
    const row = which === "job" ? world.jobs[0]! : world.quotes[0]!;
    const key = which === "job" ? "inputSnapshot" : "costDriversJson";
    const snap = clone((row as Record<string, unknown>)[key]) as Obj;
    fn(snap);
    (row as Record<string, unknown>)[key] = snap;
  };
  async function runPair(mode: "offline_test" | "production", fixture: () => void = () => {}) {
    const requests = await install(); // a LEGITIMATE offline runtime is installed in every case below
    const { claimNextJob, runClaimedJob } = await workerP;
    const { q } = await makeJob("L1", "mode", "WS1", "C1", mode);
    fixture();
    await runClaimedJob((await claimNextJob("w-mode"))!);
    return { requests, q, row: world.jobs[0]! };
  }
  const refused = (row: unknown, status: string, code: string) =>
    expect(row).toMatchObject({ status, errorCode: code, errorMessage: expect.any(String), completedAt: expect.any(Date) });

  it("an ordinary quote is production-required (V2) whatever is installed; the job copies the matching frozen snapshot", async () => {
    await install();
    const { createGenerationQuote, createGenerationJob } = await svcP;
    const q = await createGenerationQuote("WS1", "C1", "slide_plan", { lessonId: "L1" });
    const snap = world.quotes[0]!.costDriversJson as Obj;
    expect(snap).toMatchObject({ snapshotVersion: V2, executionMode: "production" });
    await createGenerationJob("WS1", "U1", "C1", { quoteId: q.id, idempotencyKey: "ord" });
    expect(world.jobs[0]!.inputSnapshot).toEqual(snap);
  });
  it("no public request field selects or injects an execution mode (the strict stage input rejects it)", async () => {
    const { createGenerationQuote } = await svcP;
    for (const extra of [{ executionMode: "offline_test" }, { executionMode: "production" }, { mode: "offline_test" }, { snapshotVersion: V1 }])
      await expect(createGenerationQuote("WS1", "C1", "slide_plan", { lessonId: "L1", ...extra } as never), JSON.stringify(extra)).rejects.toMatchObject({
        errorCode: "INVALID_SLIDE_PLAN_REQUEST",
      });
    expect(world.quotes).toHaveLength(0);
  });
  it("a production-required job with a legitimate offline runtime installed is NOT executed offline: FAILED, unavailable, full release, zero transport calls", async () => {
    const { requests, q, row } = await runPair("production");
    expect(requests).toHaveLength(0);
    refused(row, "FAILED", "SLIDE_PLAN_EXECUTION_UNAVAILABLE");
    expect(row.actualCreditsUsed ?? 0).toBe(0);
    noPlan();
    fullyReleased(q); // exactly RESERVE then RELEASE of the whole reservation: no CHARGE entry at all
    expect(world.jobs).toHaveLength(1); // not requeued, not duplicated
    expect(providerCalls).toBe(0);
    expect(networkCalls).toBe(0);
  });
  it("the same explicit offline fixture DOES run offline once the runtime is installed (the legitimate test mechanism still works)", async () => {
    const { requests, row } = await runPair("offline_test");
    expect(requests).toHaveLength(1);
    expect(row).toMatchObject({ status: "SUCCEEDED" });
  });
  it("an offline_test job without the explicitly installed runtime stays unavailable (the persisted mode alone grants nothing)", async () => {
    const { claimNextJob, runClaimedJob } = await workerP;
    const { q } = await makeJob("L1", "norun");
    (await execP).clearSlidePlanOfflineRuntimeForTests();
    await runClaimedJob((await claimNextJob("w-norun"))!);
    refused(world.jobs[0], "FAILED", "SLIDE_PLAN_EXECUTION_UNAVAILABLE");
    noPlan();
    fullyReleased(q);
  });
  it("a valid legacy V1 job/quote pair never starts new execution: FAILED, unavailable, full release, zero transport calls", async () => {
    const { requests, q, row } = await runPair("offline_test", () => {
      edit("job", (s) => Object.assign(s, toV1(s)));
      edit("quote", (s) => Object.assign(s, toV1(s)));
      delete (world.jobs[0]!.inputSnapshot as Obj).executionMode;
      delete (world.quotes[0]!.costDriversJson as Obj).executionMode;
    });
    expect(requests).toHaveLength(0);
    refused(row, "FAILED", "SLIDE_PLAN_EXECUTION_UNAVAILABLE");
    noPlan();
    fullyReleased(q);
  });
  it("a V1 pair that merely carries an executionMode field is still legacy: it never gains eligibility", async () => {
    for (const mode of ["offline_test", "production"]) {
      resetWorld(world);
      seedWorld(world);
      for (const sc of world.scripts) sc.contentJson = { sections: clone(FIX.script.sections) };
      const { requests, q, row } = await runPair("offline_test", () => {
        for (const which of ["job", "quote"] as const) edit(which, (s) => Object.assign(s, { snapshotVersion: V1, executionMode: mode }));
      });
      expect(requests, mode).toHaveLength(0);
      refused(row, "FAILED", "SLIDE_PLAN_EXECUTION_UNAVAILABLE");
      fullyReleased(q);
    }
  });
  const invalidPairs: [string, "job" | "quote" | "both", (s: Obj) => void][] = [
    ["V1 job with a V2 quote (job downgraded)", "job", (s) => Object.assign(s, toV1(s))],
    ["V2 job with a V1 quote (quote downgraded)", "quote", (s) => Object.assign(s, toV1(s))],
    ["V2 job missing its mode", "job", (s) => void delete s.executionMode],
    ["V2 quote missing its mode", "quote", (s) => void delete s.executionMode],
    ["V2 job with a null mode", "job", (s) => void (s.executionMode = null)],
    ["V2 quote with a null mode", "quote", (s) => void (s.executionMode = null)],
    ["V2 job with an unknown mode", "job", (s) => void (s.executionMode = "mock")],
    ["V2 quote with an unknown mode", "quote", (s) => void (s.executionMode = "mock")],
    ["V2 job with a wrong-type mode", "job", (s) => void (s.executionMode = 1)],
    ["V2 quote with a wrong-type mode", "quote", (s) => void (s.executionMode = ["production"])],
    ["job with an unsupported version", "job", (s) => void (s.snapshotVersion = "r3-4a-slide-plan-job-snapshot-3")],
    ["quote with an unsupported version", "quote", (s) => void (s.snapshotVersion = "r3-4a-slide-plan-job-snapshot-3")],
    ["job without any version", "job", (s) => void delete s.snapshotVersion],
    ["malformed V1 job paired with a V1 quote", "both", (s) => Object.assign(s, toV1(s))],
  ];
  for (const [name, side, fn] of invalidPairs)
    it(`${name} -> SLIDE_PLAN_SNAPSHOT_INVALID (FAILED_VALIDATION), zero transport calls, full release`, async () => {
      const { requests, q, row } = await runPair("offline_test", () => {
        if (side === "both") {
          edit("job", (s) => {
            Object.assign(s, toV1(s));
            delete s.ceiling; // a malformed historical V1 record
          });
          edit("quote", (s) => Object.assign(s, toV1(s)));
        } else edit(side, fn);
      });
      expect(requests).toHaveLength(0);
      refused(row, "FAILED_VALIDATION", "SLIDE_PLAN_SNAPSHOT_INVALID");
      noPlan();
      fullyReleased(q);
    });
  for (const [name, jobMode, quoteMode] of [
    ["job production / quote offline_test", "production", "offline_test"],
    ["job offline_test / quote production", "offline_test", "production"],
  ] as const)
    it(`execution-mode mismatch (${name}) -> SLIDE_PLAN_SNAPSHOT_INVALID before any path`, async () => {
      const { requests, q, row } = await runPair("offline_test", () => {
        edit("job", (s) => void (s.executionMode = jobMode));
        edit("quote", (s) => void (s.executionMode = quoteMode));
      });
      expect(requests).toHaveLength(0);
      refused(row, "FAILED_VALIDATION", "SLIDE_PLAN_SNAPSHOT_INVALID");
      fullyReleased(q);
    });
  it("a mislinked quote is never treated as a legacy pair (snapshot invalid, not unavailable)", async () => {
    const x = await execP;
    await install();
    const { claimNextJob } = await workerP;
    await makeJob("L1", "link");
    const claimed = (await claimNextJob("w-link"))!;
    for (const which of ["job", "quote"] as const) edit(which, (s) => Object.assign(s, toV1(s)));
    const other = { ...world.quotes[0]!, id: "some-other-quote" };
    await expect(x.runSlidePlanExecution(dbOf(), claimed as never, other as never)).rejects.toMatchObject({ code: "SLIDE_PLAN_SNAPSHOT_INVALID" });
  });
  it("direct path-local calls cannot bypass the mode contract (the offline path refuses a production-required pair; V1 and mixed pairs are refused too)", async () => {
    const x = await execP;
    const requests = await install();
    const { claimNextJob } = await workerP;
    await makeJob("L1", "direct", "WS1", "C1", "production");
    const claimed = (await claimNextJob("w-direct"))!;
    const quote = world.quotes[0]!;
    await expect(x.runSlidePlanExecution(dbOf(), claimed as never, quote as never)).rejects.toMatchObject({ code: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    await expect(x.verifyJobInputs(dbOf(), claimed as never, quote as never, "offline_test")).rejects.toMatchObject({ code: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    await expect(x.verifyJobInputs(dbOf(), { ...claimed, inputSnapshot: toV1(claimed.inputSnapshot as Obj) } as never, { ...quote, costDriversJson: toV1(quote.costDriversJson as Obj) } as never, "production")).rejects.toMatchObject({ code: "SLIDE_PLAN_EXECUTION_UNAVAILABLE" });
    await expect(x.verifyJobInputs(dbOf(), { ...claimed, inputSnapshot: toV1(claimed.inputSnapshot as Obj) } as never, quote as never, "production")).rejects.toMatchObject({ code: "SLIDE_PLAN_SNAPSHOT_INVALID" });
    expect(requests).toHaveLength(0);
  });
});

// R3-4D.4.C.2 scope note: this block proves parser compatibility, PUBLICATION and CUSTOMER-credit settlement of a V1 job only (offline execution; no provider attempt). It is NOT complete AC17 evidence:
// historical PROVIDER settlement, known failed cost and UNKNOWN_COST are covered by H-V1-01..03 in slidePlanProductionExecution.test.ts and by the V1 recovery cases in generation.worker.atomicStaleRecovery.test.ts.
describe("R3-4D.4 historical V1 settlement: legitimately authorized historical work is still published and settled", () => {
  type Obj = { [key: string]: unknown };
  const V1 = "r3-4a-slide-plan-job-snapshot-1";
  const toV1 = (s: Obj): Obj => {
    const c = clone(s);
    c.snapshotVersion = V1;
    delete c.executionMode;
    return c;
  };
  /**
   * The new admission can no longer START a V1 job, so an authorized-before-this-change job can only still be PUBLISHED and SETTLED. This drives the REAL
   * publication handler (`handleSlidePlanSuccess`) and the REAL customer settlement (`reconcileJobSuccess`) in ONE transaction, in the worker's own order
   * (fenced status write, handler, settlement), for a job whose persisted records are historical V1. The result comes from a genuine offline execution of the
   * same job before the records are downgraded (test-only setup of the historical state). No V1 authorization is created or replayed.
   */
  async function historicalSuccess() {
    await install();
    const x = await execP;
    const { claimNextJob } = await workerP;
    const { q } = await makeJob("L1", "hist");
    const claimed = (await claimNextJob("w-hist"))!;
    const result = await x.runSlidePlanExecution((globalThis as { prisma?: unknown }).prisma as never, claimed as never, world.quotes[0] as never);
    for (const which of ["job", "quote"] as const) {
      const row = (which === "job" ? world.jobs[0]! : world.quotes[0]!) as Record<string, unknown>;
      const key = which === "job" ? "inputSnapshot" : "costDriversJson";
      row[key] = toV1(row[key] as Obj);
    }
    return { q, x, claimed, result };
  }
  it("a V1 job publishes its plan and settles the customer reservation exactly as before (plan pending review, lesson target, CHARGE 0 then full RELEASE)", async () => {
    const { q, x, claimed, result } = await historicalSuccess();
    const billing = await import("../src/modules/billing/billing.service");
    const db = (globalThis as { prisma?: unknown }).prisma as { $transaction: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> };
    const historical = { ...claimed, inputSnapshot: world.jobs[0]!.inputSnapshot } as never;
    let target: unknown;
    await db.$transaction(async (tx) => {
      // F70 / D57: Course FOR KEY SHARE is taken BEFORE the ownership fence, exactly as the worker's publication transaction does.
      await acquirePublicationCourseLock(tx as never, { courseId: claimed.courseId, workspaceId: "WS1", lockTimeoutMs: 1000 });
      const fenced = await (tx as never as { generationJob: { updateMany: (a: unknown) => Promise<{ count: number }> } }).generationJob.updateMany({
        where: { id: claimed.id, status: "RUNNING" },
        data: { status: "SUCCEEDED" },
      });
      expect(fenced.count).toBe(1);
      target = await x.handleSlidePlanSuccess(tx as never, historical, result);
      await billing.reconcileJobSuccess(tx as never, { workspaceId: "WS1", jobId: claimed.id, quoteId: q.id, reservedAmount: q.estimatedCredits, actualCost: result.actualCreditsUsed });
    });
    expect(target).toEqual({ targetType: "Lesson", targetId: "L1" });
    expect(world.plans).toHaveLength(1);
    expect(world.plans[0]).toMatchObject({ lessonId: "L1", generationJobId: claimed.id, approvalStatus: "PENDING_REVIEW", validationState: "PASS" });
    expect(world.ledger.map((l) => [l.type, l.amount])).toEqual([
      ["RESERVE", q.estimatedCredits],
      ["CHARGE", 0],
      ["RELEASE", q.estimatedCredits],
    ]);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
    expect(world.jobs[0]).toMatchObject({ status: "SUCCEEDED" });
  });
  it("publication still refuses a corrupted or unsupported snapshot (settlement compatibility is not a blanket exemption)", async () => {
    const { x, claimed, result } = await historicalSuccess();
    const db = (globalThis as { prisma?: unknown }).prisma as { $transaction: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> };
    const base = world.jobs[0]!.inputSnapshot as Obj;
    for (const bad of [
      { ...clone(base), snapshotVersion: "r3-4a-slide-plan-job-snapshot-3" },
      { ...clone(base), snapshotVersion: "r3-4a-slide-plan-job-snapshot-2", executionMode: "mock" },
      { ...clone(base), ceiling: undefined },
    ])
      await expect(
        db.$transaction((tx) => x.handleSlidePlanSuccess(tx as never, { ...claimed, inputSnapshot: bad } as never, result)),
      ).rejects.toMatchObject({ code: "SLIDE_PLAN_INTERNAL_ERROR" });
    expect(world.plans).toHaveLength(0);
  });
});

describe("architecture isolation of the execution path", () => {
  const execSrc = () => stripComments(src("modules/generation/slidePlanExecution.ts"));
  it("the execution module imports no SDK, provider, registry, real transport, process.env or paid-call phrase", () => {
    const code = execSrc();
    for (const banned of [
      /@anthropic-ai/,
      /claudeProvider/,
      /claudeMessagesTransport/,
      /anthropicLiveClient/,
      /providers\/ai\/registry/,
      /getAiProvider/,
      /\.generate\(/,
      /process\.env/,
      /\bfetch\s*\(/,
      /AUTHORIZATION_PHRASE/,
      /createExperimentalAuthorization/,
      /I AUTHORIZE/,
      /createRealClaudeAdapter/,
    ])
      expect(banned.test(code), String(banned)).toBe(false);
    expect(code).toMatch(/const EXECUTION_MODE = "offline_test"/);
    expect(code).not.toMatch(/executionMode:\s*(job|quote|snap|env|process)/);
    expect(code).not.toMatch(/job\.provider|AI_PROVIDER|ANTHROPIC_API_KEY/);
  });
  it("no production source references the test-only installer (nothing can install a runtime at startup)", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : e.name.endsWith(".ts")
            ? [join(dir, e.name)]
            : [],
      );
    const users = walk(SRC)
      .filter((f) => /installSlidePlanOfflineRuntimeForTests/.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(SRC.length + 1).replace(/\\/g, "/"));
    expect(users).toEqual(["modules/generation/slidePlanExecution.ts"]);
    expect(stripComments(src("index.ts"))).not.toMatch(/slidePlanExecution|OfflineRuntime/);
  });
  it("the worker reaches slide_plan only through the execution module and before the generic provider call", () => {
    const w = stripComments(src("modules/generation/generation.worker.ts"));
    expect(w).not.toMatch(
      /slidePlanStageAdapter|claudeMessagesTransport|realClaudeAdapter|planner\/|runSlidePlanStage|preflightSlidePlanStage/,
    );
    expect(w).toMatch(/from "\.\/slidePlanExecution"/);
    const branch = w.indexOf("job.stage === SLIDE_PLAN_GENERATION_STAGE");
    expect(branch).toBeGreaterThan(0);
    expect(branch).toBeLessThan(w.indexOf("getAiProvider(job.provider"));
    expect(branch).toBeLessThan(w.indexOf("runVoiceGeneration(job)"));
  });
  it("the provider registry and the quote builder stay isolated", () => {
    expect(stripComments(src("providers/ai/registry.ts"))).not.toMatch(/slidePlan|slide_plan/i);
    const q = stripComments(src("modules/generation/slidePlanGeneration.ts"));
    expect(q).not.toMatch(/runSlidePlanStage|slidePlanExecution|persistSlidePlanStageResult/);
    expect(q).toMatch(/preflightSlidePlanStage/);
  });
  it("the success handler is registered for slide_plan and returns the lesson as the job target", () => {
    const h = stripComments(src("modules/generation/generation.stageHandlers.ts"));
    expect(h).toMatch(/\[SLIDE_PLAN_GENERATION_STAGE\]:\s*handleSlidePlanSuccess/);
    expect(execSrc()).toMatch(
      /return \{ targetType: SLIDE_PLAN_TARGET_TYPE, targetId: snap\.lessonId \}/,
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.4B.5.5-Fix3 (F70 / D57-D60). The Course-first PUBLICATION transaction through the REAL worker, billing, R3-3 persistence and the real lock helper, against the stand-in.
// Sequential statements: they prove ORDER, classification, retry rules and financial exactly-once behaviour, never PostgreSQL concurrency (that is the prepared PostgreSQL suites).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F70: Course-first publication through the real worker (offline / mock execution)", () => {
  const lockTimeoutErr = () => {
    const e = new Error("Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`") as Error & { code: string; meta: { code: string }; clientVersion: string };
    Object.defineProperty(e, "name", { value: "PrismaClientKnownRequestError" });
    e.code = "P2010";
    e.meta = { code: "55P03" };
    e.clientVersion = "test";
    return e;
  };
  const deadlockErr = () => {
    const e = lockTimeoutErr();
    e.message = "Raw query failed. Code: `40P01`. Message: `deadlock detected`";
    e.meta = { code: "40P01" };
    return e;
  };
  /** Creates and claims a job, clears the event log, optionally prepares the world, then runs the worker (provider already invoked once inside). */
  async function publish(prepare?: (claimed: { id: string }) => void) {
    const requests = await install();
    const { claimNextJob, runClaimedJob } = await workerP;
    const made = await makeJob();
    const claimed = (await claimNextJob("w-f70"))!;
    world.events.length = 0;
    world.lockTimeoutSets.length = 0;
    prepare?.(claimed);
    await runClaimedJob(claimed);
    return { requests, ...made, claimed, row: world.jobs.find((x) => x.id === made.j.id)! };
  }
  const courseLocks = () => world.events.filter((e) => e === "lock:Course:FOR KEY SHARE").length;
  const exactlyOnceSuccessLedger = (q: { estimatedCredits: number }) => {
    expect(world.ledger.map((l) => [l.type, l.amount])).toEqual([
      ["RESERVE", q.estimatedCredits],
      ["CHARGE", 0],
      ["RELEASE", q.estimatedCredits],
    ]);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
  };

  it("Course FOR KEY SHARE precedes the ownership fence and every later lock (job row, ScriptVersion, Lesson) in the mock publication", async () => {
    const { row } = await publish();
    expect(row.status).toBe("SUCCEEDED");
    const e = world.events;
    const at = (name: string) => e.indexOf(name);
    expect(courseLocks()).toBe(1);
    expect(at("lock:Course:FOR KEY SHARE")).toBeGreaterThan(-1);
    expect(at("lock:Course:FOR KEY SHARE")).toBeLessThan(at("job.fence"));
    expect(at("job.fence")).toBeLessThan(at("lock:GenerationJob:FOR UPDATE"));
    expect(at("lock:GenerationJob:FOR UPDATE")).toBeLessThan(at("lock:ScriptVersion:FOR SHARE"));
    expect(at("lock:ScriptVersion:FOR SHARE")).toBeLessThan(at("lock:Lesson:FOR UPDATE"));
    expect(at("lock:Lesson:FOR UPDATE")).toBeLessThan(at("plan.create"));
    expect(e).not.toContain("lock:Course:FOR NO KEY UPDATE"); // KEY SHARE is the contract; the stronger NO KEY UPDATE is NOT taken by publication
  });

  it("the previous lock_timeout is restored EXACTLY immediately after the Course lock, before the fence (and the bounded timeout applied only to the Course statement)", async () => {
    world.previousLockTimeout = "2500ms";
    await install();
    const { claimNextJob, runClaimedJob } = await workerP;
    await makeJob();
    const claimed = (await claimNextJob("w-f70"))!;
    world.events.length = 0;
    world.lockTimeoutSets.length = 0;
    await runClaimedJob(claimed);
    expect(world.lockTimeoutSets).toEqual(["1000ms", "2500ms"]);
    const e = world.events;
    // read -> (set 1000ms) -> Course lock -> (restore) -> fence: the restore is the last lock_timeout event before the fence, the Course statement the first lock
    expect(e.indexOf("lock_timeout.read")).toBeLessThan(e.indexOf("lock:Course:FOR KEY SHARE"));
    expect(e.indexOf("lock:Course:FOR KEY SHARE")).toBeLessThan(e.indexOf("job.fence"));
  });

  it("a successful mock publication keeps the existing financial outcome exactly once: one plan, RESERVE + CHARGE 0 + RELEASE, zero provider calls beyond the one offline invocation", async () => {
    const { requests, q, row } = await publish();
    expect(row).toMatchObject({ status: "SUCCEEDED", targetType: "Lesson", targetId: "L1", actualCreditsUsed: 0 });
    expect(world.plans).toHaveLength(1);
    exactlyOnceSuccessLedger(q);
    expect(requests).toHaveLength(1);
    expect(providerCalls).toBe(0);
  });

  it("an ACCEPTED job still completes after the course was archived (the Course lock is not an archive check)", async () => {
    const { q, row } = await publish(() => {
      world.courses.find((c) => c.id === "C1")!.archivedAt = new Date();
    });
    expect(row.status).toBe("SUCCEEDED");
    expect(world.plans).toHaveLength(1);
    exactlyOnceSuccessLedger(q);
  });

  it("an unrelated Course pointer change while waiting for the Course lock does not invalidate an unchanged eligible script: the plan is still published (D60)", async () => {
    const { q, row } = await publish(() => {
      world.onCourseLock = () => {
        world.courses.find((c) => c.id === "C1")!.approvedOutlineVersionId = "O-replaced";
      };
    });
    expect(row.status).toBe("SUCCEEDED");
    expect(world.plans).toHaveLength(1);
    exactlyOnceSuccessLedger(q);
  });

  it("D60: when the approved script moved while waiting for the Course lock, publication is REFUSED through SNAPSHOT_CHANGED -> SLIDE_PLAN_SCRIPT_CHANGED: no plan, the reservation released exactly once, no repeated provider call", async () => {
    const { requests, q, row } = await publish(() => {
      world.onCourseLock = () => {
        const lesson = world.lessons.find((l) => l.id === "L1")!;
        const old = world.scripts.find((s) => s.id === lesson.approvedScriptVersionId)!;
        world.scripts.push({ ...clone(old), id: "S1-moved" });
        lesson.approvedScriptVersionId = "S1-moved";
      };
    });
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SCRIPT_CHANGED", errorMessage: (await FIXED()).SLIDE_PLAN_SCRIPT_CHANGED });
    noPlan();
    fullyReleased(q);
    expect(requests).toHaveLength(1);
    expect(courseLocks()).toBe(1); // a refusal is deterministic: no retry
  });

  it("ownership lost while waiting for the Course lock: the fence misses, NOTHING is published, charged or released by this execution", async () => {
    const { row } = await publish((claimed) => {
      world.onCourseLock = () => {
        const j = world.jobs.find((x) => x.id === claimed.id)!;
        j.status = "CANCELLED"; // another path finalized the job while this transaction waited
      };
    });
    expect(row.status).toBe("CANCELLED");
    noPlan();
    expect(types()).toEqual(["RESERVE"]); // no CHARGE, no RELEASE from this execution
    expect(courseLocks()).toBe(1);
  });

  it("D58: ONE Course-lock timeout, then success: published exactly once, the reservation settled exactly once, the provider invoked exactly once", async () => {
    const { requests, q, row } = await publish(() => {
      world.courseLockFailure = { times: 1, error: lockTimeoutErr };
    });
    expect(row.status).toBe("SUCCEEDED");
    expect(courseLocks()).toBe(2); // exactly two acquisition attempts
    expect(world.events.filter((e) => e === "job.fence")).toHaveLength(1); // the failed attempt never reached the fence
    expect(world.events.indexOf("job.fence")).toBeGreaterThan(world.events.lastIndexOf("lock:Course:FOR KEY SHARE"));
    expect(world.plans).toHaveLength(1);
    exactlyOnceSuccessLedger(q);
    expect(requests).toHaveLength(1);
    // attempt 1: the bounded set and NO restore (its transaction was aborted and accepts nothing); attempt 2: the bounded set and the one exact restoration
    expect(world.lockTimeoutSets).toEqual(["1000ms", "1000ms", "0"]);
  });

  it("D58: TWO Course-lock timeouts: the existing failure finalization runs once (no plan, one full RELEASE, no CHARGE), no third attempt, no repeated provider call", async () => {
    const { requests, q, row } = await publish(() => {
      world.courseLockFailure = { times: 2, error: lockTimeoutErr };
    });
    expect(courseLocks()).toBe(2);
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_PERSISTENCE_FAILED", errorMessage: (await FIXED()).SLIDE_PLAN_PERSISTENCE_FAILED });
    noPlan();
    fullyReleased(q);
    expect(requests).toHaveLength(1);
    expect(world.events).not.toContain("job.fence");
  });

  it("D58: a non-timeout error at the Course statement (a deadlock, 40P01) is NOT retried: one attempt, the existing failure finalization", async () => {
    const { requests, q, row } = await publish(() => {
      world.courseLockFailure = { times: 5, error: deadlockErr };
    });
    expect(courseLocks()).toBe(1);
    expect(row.status).toBe("FAILED");
    expect(row.errorCode).toBe("SLIDE_PLAN_INTERNAL_ERROR");
    noPlan();
    fullyReleased(q);
    expect(requests).toHaveLength(1);
  });

  it("F76 (a): a Course that is already missing is refused by the PRE-PROVIDER snapshot validation (legitimate earlier refusal): no provider call, no lock of any kind, nothing published, the reservation released once", async () => {
    const { q, row, requests } = await publish(() => {
      world.courses.splice(0, world.courses.length);
    });
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID" });
    expect(requests).toHaveLength(0); // refused BEFORE the provider (slidePlanExecution step 3: the Course in the quoting workspace)
    expect(courseLocks()).toBe(0); // the publication Course lock was never reached ...
    expect(world.lockTimeoutSets).toEqual([]); // ... so no lock_timeout was set or restored (the earlier refusal holds no locks)
    expect(world.events).not.toContain("job.fence");
    noPlan();
    fullyReleased(q);
  });

  it("F76 (b): the Course becomes unavailable SPECIFICALLY at the publication Course-lock statement (after the provider ran): lock_timeout is restored first, the refusal is SNAPSHOT_INVALID, no fence, nothing published, the reservation released once", async () => {
    const { q, row, requests } = await publish(() => {
      // The Course exists for the pre-provider validation and disappears only when the KEY SHARE statement runs (deleted / moved between validation and publication).
      world.onCourseLock = () => {
        world.courses.splice(0, world.courses.length);
      };
    });
    expect(requests).toHaveLength(1); // the provider WAS invoked: the refusal is the publication-lock one, not the earlier validation
    expect(courseLocks()).toBe(1);
    expect(row).toMatchObject({ status: "FAILED_VALIDATION", errorCode: "SLIDE_PLAN_SNAPSHOT_INVALID" });
    expect(world.lockTimeoutSets).toEqual(["1000ms", "0"]); // the bounded value for the Course statement, then the EXACT previous value restored before the refusal
    expect(world.events).not.toContain("job.fence"); // the ownership fence (and every later lock) was never reached
    expect(world.events).not.toContain("lock:GenerationJob:FOR UPDATE");
    noPlan();
    fullyReleased(q);
  });

  // -----------------------------------------------------------------------------------------------------------------------------------------------------
  // F77 (Fix5). The caller-lock contract is enforced PER TRANSACTION IDENTITY. ROOT CAUSE of the original failure: a TEST-DOUBLE defect. The in-memory transaction stand-in passed the SAME
  // client object to every transaction, so a marker recorded (in a WeakMap keyed by the transaction client) by any earlier gated publication in the file authorised every later transaction.
  // Production uses Prisma's per-transaction client (a new object per interactive transaction), so a marker cannot outlive its transaction there. The stand-in now hands each
  // transaction its own identity, and the tests below prove the contract (no guard bypass, nothing relaxed under NODE_ENV=test).
  // -----------------------------------------------------------------------------------------------------------------------------------------------------
  describe("F77: the caller-lock contract is per transaction identity", () => {
    type Tx = { $transaction?: unknown };
    type Db = { $transaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    async function direct() {
      await install();
      const x = await execP;
      const { claimNextJob } = await workerP;
      const { q } = await makeJob("L1", "f77");
      const claimed = (await claimNextJob("w-f77"))!;
      const result = await x.runSlidePlanExecution((globalThis as { prisma?: unknown }).prisma as never, claimed as never, world.quotes[0] as never);
      const db = (globalThis as { prisma?: unknown }).prisma as Db;
      const lock = (tx: Tx) => acquirePublicationCourseLock(tx as never, { courseId: claimed.courseId, workspaceId: "WS1", lockTimeoutMs: 1000 });
      const fence = (tx: Tx) =>
        (tx as never as { generationJob: { updateMany: (a: unknown) => Promise<{ count: number }> } }).generationJob.updateMany({ where: { id: claimed.id, status: "RUNNING" }, data: { status: "SUCCEEDED" } });
      const publishIn = (tx: Tx) => x.handleSlidePlanSuccess(tx as never, claimed as never, result);
      const state = () => JSON.stringify({ plans: world.plans, ledger: world.ledger, jobs: world.jobs, balances: [...world.balances.entries()] });
      return { q, claimed, db, lock, fence, publishIn, state };
    }
    /** A rejected publication leaves no plan, no domain write, no ledger / balance change and never reaches the job row. */
    const expectRefusedUntouched = async (before: string, state: () => string, eventsBefore: number) => {
      expect(state()).toBe(before);
      noPlan();
      expect(world.events.slice(eventsBefore)).not.toContain("lock:GenerationJob:FOR UPDATE");
      expect(world.events.slice(eventsBefore)).not.toContain("plan.create");
    };

    it("the transaction stand-in models INDEPENDENT transaction identities (a marker keyed by one transaction object can never name another)", async () => {
      const { db } = await direct();
      const seen: Tx[] = [];
      await db.$transaction(async (tx) => void seen.push(tx));
      await db.$transaction(async (tx) => void seen.push(tx));
      await db.$transaction(async (tx) => void seen.push(tx));
      expect(new Set(seen).size).toBe(3);
    });

    it("1. an UNGATED transaction cannot publish: PERSISTENCE_FAILED, no plan, no domain write, no financial side effect, the job row is never touched", async () => {
      const { db, publishIn, state } = await direct();
      const before = state();
      const ev = world.events.length;
      await expect(db.$transaction((tx) => publishIn(tx))).rejects.toMatchObject({ code: "SLIDE_PLAN_PERSISTENCE_FAILED" });
      await expectRefusedUntouched(before, state, ev);
    });

    it("2. a correctly GATED transaction can publish (Course lock, then the fence, then the publication): one plan, target Lesson", async () => {
      const { db, lock, fence, publishIn, claimed } = await direct();
      let target: unknown;
      await db.$transaction(async (tx) => {
        await lock(tx);
        expect((await fence(tx)).count).toBe(1);
        target = await publishIn(tx);
      });
      expect(target).toEqual({ targetType: "Lesson", targetId: "L1" });
      expect(world.plans).toHaveLength(1);
      expect(world.plans[0]).toMatchObject({ lessonId: "L1", generationJobId: claimed.id });
    });

    it("3. a LATER ungated transaction cannot reuse a previous (committed) transaction's lock marker: still refused, still exactly the one earlier plan", async () => {
      const { db, lock, fence, publishIn, state } = await direct();
      await db.$transaction(async (tx) => {
        await lock(tx);
        await fence(tx);
        await publishIn(tx);
      });
      expect(world.plans).toHaveLength(1);
      const before = state();
      const ev = world.events.length;
      await expect(db.$transaction((tx) => publishIn(tx))).rejects.toMatchObject({ code: "SLIDE_PLAN_PERSISTENCE_FAILED" });
      expect(state()).toBe(before); // no second plan, no ledger or job change
      expect(world.plans).toHaveLength(1);
      expect(world.events.slice(ev)).not.toContain("plan.create");
    });

    it("4. a ROLLED-BACK transaction cannot authorise a later publication: the later ungated transaction is refused and nothing is published", async () => {
      const { db, lock, publishIn, state } = await direct();
      const before = state();
      await expect(
        db.$transaction(async (tx) => {
          await lock(tx); // the marker is recorded ...
          throw new Error("boom"); // ... and the transaction rolls back
        }),
      ).rejects.toThrow("boom");
      expect(state()).toBe(before);
      const ev = world.events.length;
      await expect(db.$transaction((tx) => publishIn(tx))).rejects.toMatchObject({ code: "SLIDE_PLAN_PERSISTENCE_FAILED" });
      await expectRefusedUntouched(before, state, ev);
    });

    it("5. a marker for ANOTHER Course (or another workspace) cannot authorise publication", async () => {
      const { db, claimed, publishIn, state } = await direct();
      const { registerPublicationCourseLockForTests } = await import("../src/modules/generation/slidePlanPublicationLock");
      for (const [courseId, workspaceId] of [["C-OTHER", "WS1"], [claimed.courseId, "WS-OTHER"]] as const) {
        const before = state();
        const ev = world.events.length;
        await expect(
          db.$transaction(async (tx) => {
            registerPublicationCourseLockForTests(tx, courseId, workspaceId); // NODE_ENV=test seam: still bound to the exact course AND workspace
            return publishIn(tx);
          }),
        ).rejects.toMatchObject({ code: "SLIDE_PLAN_PERSISTENCE_FAILED" });
        await expectRefusedUntouched(before, state, ev);
      }
    });
  });
});
