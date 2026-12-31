import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { SCRIPT_SECTIONS, makeDb, makeWorld, resetWorld, seedWorld, type Row } from "./helpers/slidePlanGenerationDb";

/**
 * A4-R3-4A. Quote + job CREATION for the slide_plan stage, driven through the real generation service, billing and
 * worker code against an in-memory Prisma stand-in (see helpers/slidePlanGenerationDb.ts). These tests prove logic,
 * ordering, rollback and error mapping. They CANNOT prove PostgreSQL concurrency: that is the opt-in suite
 * slidePlanGeneration.postgres.integration.test.ts.
 */
const world = makeWorld();
(globalThis as { prisma?: unknown }).prisma = makeDb(world); // installed before lib/prisma is first imported
const svcP = import("../src/modules/generation/generation.service");
const gwP = import("../src/modules/generation/slidePlanGeneration");
const workerP = import("../src/modules/generation/generation.worker");
const registryP = import("../src/providers/ai/registry");
const ceilingP = import("../src/lib/slides/planner/quoteCeiling");
const pricingP = import("../src/providers/ai/pricing");
const preflightP = import("../src/lib/slides/planner/slidePlanStageAdapter");
const handlerP = import("../src/middleware/errorHandler");
const envP = import("../src/config/env");

const SRC = join(__dirname, "..", "src");
const src = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// Zero-provider-call spies: any generate() on any registered provider is a failure of the phase's safety contract.
let providerCalls = 0;
beforeEach(async () => {
  await installAvailableSlidePlanForTests(); // A4-R3-4C.3: real policy, controlled trusted input (see helpers/slidePlanAvailabilityFixture.ts)
  resetWorld(world);
  seedWorld(world);
  providerCalls = 0;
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
async function quoteFor(lessonId = "L1", ws = "WS1", course = "C1", input: unknown = { lessonId }) {
  const { createGenerationQuote } = await svcP;
  return createGenerationQuote(ws, course, "slide_plan", input as Record<string, unknown>);
}
async function jobFor(quoteId: string, key: string, ws = "WS1", course = "C1") {
  const { createGenerationJob } = await svcP;
  return createGenerationJob(ws, "U1", course, { quoteId, idempotencyKey: key });
}
const bal = () => world.balances.get("WS1")!;
const snapOf = (q: { costDriversJson: Record<string, any> }) => q.costDriversJson as Record<string, any>;

describe("strict stage-input contract", () => {
  it("accepts exactly { lessonId } and nothing else", async () => {
    const { slidePlanStageInputSchema } = await import("@ai-course-builder/shared");
    expect(slidePlanStageInputSchema.safeParse({ lessonId: "L1" }).success).toBe(true);
    for (const bad of [
      {},
      { lessonId: "" },
      { lessonId: 5 },
      { lessonId: "L1", provider: "anthropic" },
      { lessonId: "L1", model: "claude-opus-5-5" },
      { lessonId: "L1", apiKey: "sk-ant-x" },
      { lessonId: "L1", authorization: { kind: "x" } },
      { lessonId: "L1", scriptContent: "text" },
      { lessonId: "L1", pricing: { usdPerCredit: 0.0001 } },
      { lessonId: "L1", instructions: "make it short" },
    ])
      expect(slidePlanStageInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("the quote service rejects bad input with a generic, stable 400 and touches nothing", async () => {
    const { createGenerationQuote } = await svcP;
    const missing = await fail(createGenerationQuote("WS1", "C1", "slide_plan", undefined)); // no stageInput at all
    expect([missing?.status, missing?.errorCode]).toEqual([400, "INVALID_SLIDE_PLAN_REQUEST"]);
    for (const bad of [null, {}, { lessonId: "L1", provider: "anthropic" }, { lessonId: "L1", model: "x" }, { lessonId: "L1", price: 1 }]) {
      const e = await fail(quoteFor("L1", "WS1", "C1", bad));
      expect(e?.status).toBe(400);
      expect(e?.errorCode).toBe("INVALID_SLIDE_PLAN_REQUEST");
      expect(e?.message).not.toMatch(/anthropic|claude|price/i);
    }
    expect(world.quotes).toHaveLength(0);
    expect(providerCalls).toBe(0);
  });
});

describe("quote creation", () => {
  it("reserves the R3-1 integer ceiling (never the generic estimator) and is provider-free", async () => {
    const q = await quoteFor();
    const s = snapOf(q);
    const { QUOTE_PRICING_MODEL, microUsdToReservedCredits } = await ceilingP;
    const { usdCostToCredits } = await pricingP;
    const { env } = await envP;
    expect(Number.isInteger(q.estimatedCredits)).toBe(true);
    expect(q.estimatedCredits).toBeGreaterThan(0);
    expect(s.pricingModel).toBe(QUOTE_PRICING_MODEL);
    expect(s.model).not.toBe("flat-rate-v0");
    expect(s.reservedCredits).toBe(q.estimatedCredits);
    // pricing parity with R3-1: the reservation is max(exact integer conversion, float formula) of the SAME worst-case cost
    const c = s.ceiling;
    const exact = microUsdToReservedCredits(c.maxProviderCostMicroUsd, c.targetGrossMarginPpm, c.microUsdPerCredit)!;
    const float = usdCostToCredits(c.maxProviderCostMicroUsd / 1_000_000, env.TARGET_GROSS_MARGIN, env.USD_PER_CREDIT);
    expect(q.estimatedCredits).toBe(Math.max(exact, float));
    expect(q.estimatedCredits).toBeGreaterThanOrEqual(float);
    expect(c.reservedCredits).toBe(q.estimatedCredits);
    // independent recomputation through the same pure preflight
    const { preflightSlidePlanStage } = await preflightP;
    const { slidePlanGenerationConfig } = await gwP;
    const { fingerprintScript } = await import("../src/lib/slides/slidePlanFacade");
    const script = { scriptVersionId: "S1", sections: SCRIPT_SECTIONS };
    const pre = preflightSlidePlanStage({
      lessonId: "L1",
      script,
      scriptSnapshot: { scriptVersionId: "S1", scriptFingerprint: fingerprintScript(script) },
      config: slidePlanGenerationConfig(),
      quote: { targetGrossMargin: env.TARGET_GROSS_MARGIN, usdPerCredit: env.USD_PER_CREDIT },
    });
    expect(pre.ok && pre.preflight.ceiling.reservedCredits).toBe(q.estimatedCredits);
    expect(providerCalls).toBe(0);
  });

  it("captures the exact snapshot structure: ids, fingerprint, versions, config, ceiling - and the lesson at top level", async () => {
    const q = await quoteFor();
    const s = snapOf(q);
    const { SLIDE_PLAN_JOB_SNAPSHOT_VERSION } = await gwP;
    expect(s.snapshotVersion).toBe(SLIDE_PLAN_JOB_SNAPSHOT_VERSION);
    expect(s.lessonId).toBe("L1");
    expect(Object.keys(s.stageInput).sort()).toEqual(["lessonId", "scriptFingerprint", "scriptVersionId"]);
    expect(s.stageInput).toMatchObject({ lessonId: "L1", scriptVersionId: "S1" });
    expect(s.stageInput.scriptFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(s.versions.scriptFingerprint).toBe(s.stageInput.scriptFingerprint);
    expect(s.versions).toMatchObject({ modelId: s.generationConfig.modelId, scriptVersionId: "S1" });
    expect(s.versions.promptVersion).toBeTruthy();
    expect(s.generationConfig).toMatchObject({ maxCalls: 1, allowRepair: false });
    expect(s.quoteSettings.usdPerCredit).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(s))).toEqual(s); // plain JSON only
    expect(world.quotes).toHaveLength(1);
    expect(world.quotes[0]!.stage).toBe("slide_plan");
  });

  it("stores and returns no script text, sections, prompts, secrets or authorization anywhere in the quote", async () => {
    const q = await quoteFor();
    const text = JSON.stringify(q);
    let checked = 0;
    for (const sec of SCRIPT_SECTIONS) {
      const c = String(sec.content).slice(0, 24);
      if (c.length >= 8) {
        expect(text).not.toContain(c);
        checked++;
      }
      if (String(sec.heading).length >= 6) expect(text).not.toContain(String(sec.heading));
    }
    expect(checked).toBeGreaterThan(0); // the check is not vacuous
    const banned = new Set(["scriptcontent", "scriptsections", "sections", "content", "text", "rawtext", "system", "user", "prompt", "apikey", "authorization", "token", "secret", "canonicalbriefcontent", "instructions"]);
    const walk = (v: unknown, path: string): void => {
      if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === "object")
        for (const [k, x] of Object.entries(v)) {
          expect(banned.has(k.toLowerCase()), `${path}.${k}`).toBe(false);
          walk(x, `${path}.${k}`);
        }
    };
    walk(q, "quote");
  });

  it("does not change the generic estimator for other stages", async () => {
    const { createGenerationQuote } = await svcP;
    const q = await createGenerationQuote("WS1", "C1", "generic_infra_test_stage");
    expect(q.estimatedCredits).toBe(100);
    expect((q.costDriversJson as Row).model).toBe("flat-rate-v0");
  });
  it("a generic quote takes the owned Course lock (A.4B.3) before it is stored; a missing course or another workspace's course is a 404 and stores nothing", async () => {
    const { createGenerationQuote } = await svcP;
    world.events.length = 0;
    const q = await createGenerationQuote("WS1", "C1", "generic_infra_test_stage");
    expect(world.events.filter((e) => e.startsWith("lock:"))).toContain("lock:Course:FOR NO KEY UPDATE");
    expect(world.quotes.map((x) => x.id)).toEqual([q.id]);
    world.quotes.length = 0;
    expect((await fail(createGenerationQuote("WS1", "nope", "generic_infra_test_stage")))?.status).toBe(404);
    expect((await fail(createGenerationQuote("WS2", "C1", "generic_infra_test_stage")))?.status).toBe(404); // C1 belongs to WS1
    expect(world.quotes).toHaveLength(0);
  });
  it("F46: the slide_plan quote is persisted under the owned Course lock like every other stage (lock first, quote row written after it); no job, credit or ledger row is touched", async () => {
    world.events.length = 0;
    const q = await quoteFor();
    expect(world.events.filter((e) => e.startsWith("lock:")).filter((e) => e !== "lock:?:?")).toEqual(["lock:Course:FOR NO KEY UPDATE"]);
    expect(world.quotes.map((x) => x.id)).toEqual([q.id]);
    expect([world.jobs.length, world.ledger.length, bal().reservedCredits]).toEqual([0, 0, 0]);
    world.quotes.length = 0;
    expect((await fail(quoteFor("L1", "WS2", "C1")))?.status).toBe(404); // another workspace's course
    expect(world.quotes).toHaveLength(0);
  });
});

describe("authorization and script readiness", () => {
  it("404s for another workspace's course, another course's lesson, and unknown lessons", async () => {
    expect((await fail(quoteFor("L1", "WS2", "C1")))?.status).toBe(404); // course belongs to WS1
    expect((await fail(quoteFor("LX", "WS1", "C1")))?.status).toBe(404); // lesson belongs to course C3
    expect((await fail(quoteFor("nope", "WS1", "C1")))?.status).toBe(404);
    expect((await fail(quoteFor("L1", "WS1", "C2")))?.status).toBe(404); // C2 belongs to WS2
    expect(world.quotes).toHaveLength(0);
  });
  it("cannot create a job from another workspace's quote", async () => {
    const q = await quoteFor();
    expect((await fail(jobFor(q.id, "k", "WS2", "C1")))?.status).toBe(404);
    expect((await fail(jobFor(q.id, "k", "WS1", "C3")))?.status).toBe(404);
    expect(world.jobs).toHaveLength(0);
    expect(bal().reservedCredits).toBe(0);
  });
  it("requires an approved or waived, non-stale script", async () => {
    const none = await fail(quoteFor("LN"));
    expect([none?.status, none?.errorCode]).toEqual([400, "NO_APPROVED_SCRIPT"]);
    world.scripts.find((s) => s.id === "S1")!.status = "STALE";
    const stale = await fail(quoteFor("L1"));
    expect([stale?.status, stale?.errorCode]).toEqual([400, "SCRIPT_STALE"]);
    world.scripts.find((s) => s.id === "S1")!.status = "DRAFT";
    expect((await fail(quoteFor("L1")))?.errorCode).toBe("NO_APPROVED_SCRIPT");
    world.scripts.find((s) => s.id === "S1")!.status = "WAIVED";
    expect((await quoteFor("L1")).estimatedCredits).toBeGreaterThan(0);
  });
});

describe("job creation, D12 idempotency and D6 active-job uniqueness", () => {
  it("creates a QUEUED job bound to the lesson with a derived key and an immutable snapshot, reserving the ceiling once", async () => {
    const q = await quoteFor();
    const job = await jobFor(q.id, "client-1");
    const row = world.jobs[0]!;
    expect(job.status).toBe("queued");
    expect(job.stage).toBe("slide_plan");
    expect(row).toMatchObject({ status: "QUEUED", stage: "slide_plan", targetType: "Lesson", targetId: "L1", courseId: "C1" });
    expect(row.idempotencyKey).toMatch(/^sp1:[0-9a-f]{64}$/);
    expect(row.idempotencyKey).not.toContain("client-1");
    expect(row.inputSnapshot).toEqual(world.quotes[0]!.costDriversJson); // exact copy of the quote snapshot
    expect(bal()).toMatchObject({ availableCredits: 1_000_000 - q.estimatedCredits, reservedCredits: q.estimatedCredits });
    expect(world.ledger.map((l) => [l.type, l.amount, l.jobId])).toEqual([["RESERVE", q.estimatedCredits, row.id]]);
    // the response carries no snapshot or key material of the server's derivation
    expect(Object.keys(job)).not.toContain("inputSnapshot");
    const probe = SCRIPT_SECTIONS.map((s) => String(s.content).slice(0, 24)).find((c) => c.length >= 8)!;
    expect(probe).toBeTruthy();
    expect(JSON.stringify(job)).not.toContain(probe);
    expect(JSON.stringify(world.quotes[0]!.costDriversJson)).not.toContain(probe);
    expect(providerCalls).toBe(0);
  });

  it("uses a safe provider decision: mock unless the server is configured for anthropic with a key", async () => {
    const { resolveSlidePlanProvider } = await gwP;
    const { resolveProviderForStage } = await svcP;
    const { env } = await envP;
    const saved = { p: env.AI_PROVIDER, k: env.ANTHROPIC_API_KEY };
    try {
      (env as any).AI_PROVIDER = "mock";
      (env as any).ANTHROPIC_API_KEY = "sk-test";
      expect(resolveProviderForStage("slide_plan")).toEqual({ provider: "mock", model: "mock" });
      (env as any).AI_PROVIDER = "anthropic";
      (env as any).ANTHROPIC_API_KEY = undefined;
      expect(resolveSlidePlanProvider().provider).toBe("mock");
      (env as any).ANTHROPIC_API_KEY = "sk-test";
      expect(resolveSlidePlanProvider().provider).toBe("anthropic");
    } finally {
      (env as any).AI_PROVIDER = saved.p;
      (env as any).ANTHROPIC_API_KEY = saved.k;
    }
  });

  it("D12: the same key replays the original job and reserves nothing more", async () => {
    const q = await quoteFor();
    const a = await jobFor(q.id, "client-1");
    const b = await jobFor(q.id, "client-1");
    expect(b.id).toBe(a.id);
    expect(world.jobs).toHaveLength(1);
    expect(world.ledger).toHaveLength(1);
    expect(bal().reservedCredits).toBe(q.estimatedCredits);
  });

  it("D12: the effective key binds lesson, script fingerprint and client request id", async () => {
    const { slidePlanBoundIdempotencyKey: k } = await gwP;
    const fp = "a".repeat(64);
    const base = k("L1", fp, "c");
    expect(k("L1", fp, "c")).toBe(base);
    expect(k("L2", fp, "c")).not.toBe(base);
    expect(k("L1", "b".repeat(64), "c")).not.toBe(base);
    expect(k("L1", fp, "d")).not.toBe(base);
    expect(base.length).toBeLessThanOrEqual(128);
    // no delimiter ambiguity between fields
    expect(k("L1a", fp, "c")).not.toBe(k("L1", fp, "ac"));
  });

  it("D6: a different key for the same lesson is refused with ACTIVE_JOB_EXISTS and reserves nothing", async () => {
    const q1 = await quoteFor();
    await jobFor(q1.id, "client-1");
    const q2 = await quoteFor();
    const e = await fail(jobFor(q2.id, "client-2"));
    expect([e?.status, e?.errorCode]).toEqual([409, "ACTIVE_JOB_EXISTS"]);
    expect(world.jobs).toHaveLength(1);
    expect(bal().reservedCredits).toBe(q1.estimatedCredits);
    expect(world.ledger).toHaveLength(1);
  });

  it("D6: other lessons, and a terminal job, do not block", async () => {
    const q1 = await quoteFor("L1");
    const j1 = await jobFor(q1.id, "a");
    const q2 = await quoteFor("L2");
    await jobFor(q2.id, "b"); // other lesson: fine
    expect(world.jobs).toHaveLength(2);
    for (const status of ["FAILED", "FAILED_VALIDATION", "CANCELLED", "SUCCEEDED"]) {
      world.jobs.find((j) => j.id === j1.id)!.status = status;
      const q = await quoteFor("L1");
      const next = await jobFor(q.id, `again-${status}`);
      expect(next.id).not.toBe(j1.id);
      world.jobs.find((j) => j.id === next.id)!.status = status; // terminal again for the next round
    }
  });

  it("D6: every non-terminal status blocks (including the forward-compatible ones)", async () => {
    const q1 = await quoteFor();
    const j1 = await jobFor(q1.id, "a");
    for (const status of ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"]) {
      world.jobs.find((j) => j.id === j1.id)!.status = status;
      const q = await quoteFor();
      expect((await fail(jobFor(q.id, `x-${status}`)))?.errorCode, status).toBe("ACTIVE_JOB_EXISTS");
    }
  });

  it("D6: a non-slide_plan job on the same lesson, or a slide_plan row with no target, never counts as active", async () => {
    world.jobs.push({ id: "Jold", courseId: "C1", stage: "script", status: "RUNNING", targetType: "Lesson", targetId: "L1", idempotencyKey: "z", quoteId: "Qold" });
    world.jobs.push({ id: "Jnull", courseId: "C1", stage: "slide_plan", status: "QUEUED", targetType: null, targetId: null, idempotencyKey: "z2", quoteId: "Qold2" });
    const q = await quoteFor();
    expect((await jobFor(q.id, "a")).stage).toBe("slide_plan");
  });

  it("refuses to reuse one quote for a second job under a different key", async () => {
    const q = await quoteFor();
    await jobFor(q.id, "a");
    const e = await fail(jobFor(q.id, "b"));
    expect(e?.status).toBe(409);
    expect(e?.message).toMatch(/already been used/);
    expect(world.jobs).toHaveLength(1);
  });

  it("rejects an expired quote before touching credits", async () => {
    const q = await quoteFor();
    world.quotes[0]!.expiresAt = new Date(Date.now() - 1000);
    expect((await fail(jobFor(q.id, "a")))?.status).toBe(400);
    expect(world.jobs).toHaveLength(0);
    expect(bal().reservedCredits).toBe(0);
  });

  it("returns 402 for insufficient credits and leaves no job, ledger entry or reservation", async () => {
    const q = await quoteFor();
    bal().availableCredits = q.estimatedCredits - 1;
    const e = await fail(jobFor(q.id, "a"));
    expect(e?.status).toBe(402);
    expect(world.jobs).toHaveLength(0);
    expect(world.ledger).toHaveLength(0);
    expect(bal()).toMatchObject({ availableCredits: q.estimatedCredits - 1, reservedCredits: 0 });
  });

  it("rolls the reservation back if a later statement in the creation transaction fails", async () => {
    const q = await quoteFor();
    world.failLedgerCreate = true;
    const e = await fail(jobFor(q.id, "a"));
    expect(e?.message).toBe("ledger write failed");
    expect(world.jobs).toHaveLength(0);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
    expect(world.events).toContain("ROLLBACK");
  });

  it("F46: locks the owned Course FIRST, then ScriptVersion then Lesson (SHARE), before it reserves credits or inserts the job", async () => {
    const q = await quoteFor();
    world.events.length = 0;
    await jobFor(q.id, "a");
    expect(world.events.filter((e) => e !== "ROLLBACK")).toEqual([
      "lock:?:?", // the transaction-local lock_timeout (set_config) taken by lockCourseForWrite
      "lock:Course:FOR NO KEY UPDATE",
      "lock:ScriptVersion:FOR SHARE",
      "lock:Lesson:FOR SHARE",
      "reserve",
      "job.create",
      "ledger.RESERVE",
    ]);
  });
});

describe("script snapshot binding", () => {
  it("409 SCRIPT_CHANGED when the approved script moved after the quote - nothing reserved", async () => {
    const q = await quoteFor();
    world.scripts.push({ id: "S1b", lessonId: "L1", courseId: "C1", status: "APPROVED", contentJson: { sections: SCRIPT_SECTIONS } });
    world.lessons.find((l) => l.id === "L1")!.approvedScriptVersionId = "S1b";
    const e = await fail(jobFor(q.id, "a"));
    expect([e?.status, e?.errorCode]).toEqual([409, "SCRIPT_CHANGED"]);
    expect(world.jobs).toHaveLength(0);
    expect(bal().reservedCredits).toBe(0);
  });
  it("409 SCRIPT_CHANGED when the same version's content no longer matches the quoted fingerprint, or it went stale", async () => {
    const q = await quoteFor();
    const s = world.scripts.find((x) => x.id === "S1")!;
    s.contentJson = { sections: [{ ...SCRIPT_SECTIONS[0], content: "A different sentence now." }, ...SCRIPT_SECTIONS.slice(1)] };
    expect((await fail(jobFor(q.id, "a")))?.errorCode).toBe("SCRIPT_CHANGED");
    s.contentJson = { sections: SCRIPT_SECTIONS };
    s.status = "STALE";
    expect((await fail(jobFor(q.id, "b")))?.errorCode).toBe("SCRIPT_CHANGED");
    expect(world.jobs).toHaveLength(0);
  });
  it("re-verifies the script INSIDE the transaction, after the locks (a change that lands between pre-check and lock is caught)", async () => {
    const q = await quoteFor();
    const lesson = world.lessons.find((l) => l.id === "L1")!;
    const db = (globalThis as any).prisma;
    const original = db.$queryRaw;
    let moved = false;
    db.$queryRaw = async (...a: any[]) => {
      const r = await original(...a);
      if (!moved && world.events.at(-1) === "lock:Lesson:FOR SHARE") {
        moved = true;
        world.scripts.push({ id: "S1c", lessonId: "L1", courseId: "C1", status: "APPROVED", contentJson: { sections: SCRIPT_SECTIONS } });
        lesson.approvedScriptVersionId = "S1c";
      }
      return r;
    };
    try {
      const e = await fail(jobFor(q.id, "a"));
      expect(e?.errorCode).toBe("SCRIPT_CHANGED");
    } finally {
      db.$queryRaw = original;
    }
    expect(world.jobs).toHaveLength(0);
    expect(bal().reservedCredits).toBe(0);
  });
  it("a same-key repeat after the script changed still replays the original job (same logical request)", async () => {
    const q = await quoteFor();
    const a = await jobFor(q.id, "client-1");
    world.scripts.push({ id: "S1b", lessonId: "L1", courseId: "C1", status: "APPROVED", contentJson: { sections: SCRIPT_SECTIONS } });
    world.lessons.find((l) => l.id === "L1")!.approvedScriptVersionId = "S1b";
    const b = await jobFor(q.id, "client-1");
    expect(b.id).toBe(a.id);
    expect(world.jobs).toHaveLength(1);
    expect(bal().reservedCredits).toBe(q.estimatedCredits);
  });
  it("a new quote after the change with the same client key is a NEW request (different bound key)", async () => {
    const q1 = await quoteFor();
    const a = await jobFor(q1.id, "client-1");
    world.scripts.push({ id: "S1b", lessonId: "L1", courseId: "C1", status: "APPROVED", contentJson: { sections: SCRIPT_SECTIONS } });
    world.lessons.find((l) => l.id === "L1")!.approvedScriptVersionId = "S1b";
    const q2 = await quoteFor();
    expect(snapOf(q2).stageInput.scriptVersionId).toBe("S1b");
    expect((await fail(jobFor(q2.id, "client-1")))?.errorCode).toBe("ACTIVE_JOB_EXISTS"); // first job is still active (D6)
    world.jobs.find((j) => j.id === a.id)!.status = "FAILED";
    const b = await jobFor(q2.id, "client-1");
    expect(b.id).not.toBe(a.id);
    expect(world.jobs.map((j) => j.idempotencyKey)).toHaveLength(2);
    expect(new Set(world.jobs.map((j) => j.idempotencyKey)).size).toBe(2);
  });
});

describe("the D6 index is the authority under races, and unrelated unique errors are not reinterpreted", () => {
  it("a request that loses at the index gets ACTIVE_JOB_EXISTS and its reservation is rolled back", async () => {
    const q1 = await quoteFor();
    await jobFor(q1.id, "a");
    const q2 = await quoteFor();
    world.hideActiveFromPrecheck = true; // both passed the pre-check; only the index can stop the second
    const e = await fail(jobFor(q2.id, "b"));
    expect([e?.status, e?.errorCode]).toEqual([409, "ACTIVE_JOB_EXISTS"]);
    expect(world.jobs).toHaveLength(1);
    expect(world.ledger).toHaveLength(1);
    expect(bal().reservedCredits).toBe(q1.estimatedCredits); // q2's reservation did not survive
    expect(world.events).toContain("ROLLBACK");
  });
  it("a same-key racer that loses at the index is a replay, not a conflict", async () => {
    const q = await quoteFor();
    const { slidePlanBoundIdempotencyKey } = await gwP;
    const key = slidePlanBoundIdempotencyKey("L1", snapOf(q).stageInput.scriptFingerprint, "k");
    const db = (globalThis as any).prisma;
    const orig = db.generationJob.create;
    let calls = 0;
    // The winner (same quote, same effective key) commits between this request's checks and its insert; this request's
    // insert then violates the index. PostgreSQL may report either unique index; both must end as a replay.
    db.generationJob.create = async () => {
      calls++;
      world.jobs.push({ id: "Jwin", external: true, courseId: "C1", stage: "slide_plan", status: "QUEUED", quoteId: q.id, idempotencyKey: key, targetType: "Lesson", targetId: "L1", userId: "U1", createdAt: new Date(1), startedAt: null, completedAt: null, errorCode: null, errorMessage: null, actualCreditsUsed: null, attempt: 1 });
      throw Object.assign(new Error("unique"), { code: "P2002", meta: { target: ["targetId"] } });
    };
    try {
      const b = await jobFor(q.id, "k");
      expect(b.id).toBe("Jwin");
    } finally {
      db.generationJob.create = orig;
    }
    expect(calls).toBe(1);
    expect(world.jobs.filter((j) => j.stage === "slide_plan")).toHaveLength(1);
    expect(bal().reservedCredits).toBe(0); // this request's own reservation was rolled back (the winner's is the winner's)
  });
  it("only the named index maps to ACTIVE_JOB_EXISTS", async () => {
    const { isActiveSlidePlanConflict, ACTIVE_SLIDE_PLAN_JOB_INDEX } = await gwP;
    const p = (target: unknown, message = "x") => Object.assign(new Error(message), { code: "P2002", meta: { target } });
    expect(isActiveSlidePlanConflict(p(["targetId"]))).toBe(true);
    expect(isActiveSlidePlanConflict(p(ACTIVE_SLIDE_PLAN_JOB_INDEX))).toBe(true);
    expect(isActiveSlidePlanConflict(p(undefined, `Unique constraint failed on the constraint: \`${ACTIVE_SLIDE_PLAN_JOB_INDEX}\``))).toBe(true);
    expect(isActiveSlidePlanConflict(p(["quoteId"]))).toBe(false);
    expect(isActiveSlidePlanConflict(p(["courseId", "stage", "idempotencyKey"]))).toBe(false);
    expect(isActiveSlidePlanConflict(p(["email"]))).toBe(false);
    expect(isActiveSlidePlanConflict(Object.assign(new Error("x"), { code: "P2003", meta: { target: ["targetId"] } }))).toBe(false);
    expect(isActiveSlidePlanConflict(new Error("targetId"))).toBe(false);
    expect(isActiveSlidePlanConflict(null)).toBe(false);
  });
  it("an unrelated unique violation is surfaced as itself, never as ACTIVE_JOB_EXISTS", async () => {
    const q = await quoteFor();
    world.forceUnique = { target: ["somethingElse"] };
    const e = await fail(jobFor(q.id, "a"));
    expect(e?.code).toBe("P2002");
    expect(e?.errorCode).toBeUndefined();
    expect(world.jobs).toHaveLength(0);
    expect(bal().reservedCredits).toBe(0);
  });
  it("a quoteId violation is the existing 'quote already used' 409", async () => {
    const q = await quoteFor();
    world.forceUnique = { target: ["quoteId"] };
    const e = await fail(jobFor(q.id, "a"));
    expect(e?.status).toBe(409);
    expect(e?.message).toMatch(/already been used/);
    expect(e?.errorCode).toBeUndefined();
  });
});

describe("QUEUED cancellation (D10) and the fail-closed worker guard", () => {
  it("cancelling a QUEUED slide_plan job releases the reservation and frees the lesson", async () => {
    const { cancelGenerationJob } = await svcP;
    const q = await quoteFor();
    const j = await jobFor(q.id, "a");
    const out = await cancelGenerationJob("WS1", j.id);
    expect(out.status).toBe("cancelled");
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
    const q2 = await quoteFor();
    expect((await jobFor(q2.id, "b")).status).toBe("queued");
  });
  // R3-4D.5.C.3 (Q1, Q10): the pre-R3-4D.5 expectation "a RUNNING slide_plan job cannot be cancelled" is obsolete. A RUNNING slide-plan job IS cancellable
  // (immediate atomic CANCELLED with the full RELEASE). This fixture deliberately keeps the row ownerless (lockedBy and claimedAt null, as created and then
  // set RUNNING by hand): Q10 makes the cancellation fence use the EXACT observed values, null included, so the cancellation succeeds. Such a row is NOT a
  // normal claim-lifecycle state (claimNextJob writes both fields); provider authorization for it would still be denied (OWNERSHIP_MISSING).
  it("a RUNNING slide_plan job (here ownerless, Q10 exact-null fence) is cancelled: CANCELLED, completedAt, ONE full RELEASE, no CHARGE, balance restored, nothing published, no provider call", async () => {
    const { cancelGenerationJob } = await svcP;
    const q = await quoteFor();
    const j = await jobFor(q.id, "a");
    expect(bal()).toMatchObject({ reservedCredits: q.estimatedCredits });
    world.jobs[0]!.status = "RUNNING"; // lockedBy and claimedAt stay null
    expect([world.jobs[0]!.lockedBy, world.jobs[0]!.claimedAt]).toEqual([null, null]);
    const out = await cancelGenerationJob("WS1", j.id);
    expect(out.status).toBe("cancelled");
    expect(world.jobs[0]).toMatchObject({ status: "CANCELLED", lockedBy: null, claimedAt: null, actualCreditsUsed: null, errorCode: null });
    expect(world.jobs[0]!.completedAt).not.toBeNull();
    expect(world.ledger.map((l) => l.type)).toEqual(["RESERVE", "RELEASE"]);
    expect(world.ledger.filter((l) => l.type === "RELEASE")[0]).toMatchObject({ amount: q.estimatedCredits, jobId: j.id });
    expect(world.ledger.some((l) => l.type === "CHARGE")).toBe(false);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
    expect(world.plans).toHaveLength(0);
    expect(providerCalls).toBe(0);
    expect(world.txOptions.at(-1)).toEqual({ isolationLevel: "ReadCommitted" }); // the RUNNING path is the explicit READ COMMITTED transaction
  });
  it("a RUNNING slide_plan job that carries a complete claim identity is cancelled the same way, and its ownership fields are retained", async () => {
    const { cancelGenerationJob } = await svcP;
    const q = await quoteFor();
    const j = await jobFor(q.id, "a");
    const claimedAt = new Date(Date.now() - 5_000);
    Object.assign(world.jobs[0]!, { status: "RUNNING", lockedBy: "worker-x", claimedAt, startedAt: claimedAt });
    expect((await cancelGenerationJob("WS1", j.id)).status).toBe("cancelled");
    expect(world.jobs[0]).toMatchObject({ status: "CANCELLED", lockedBy: "worker-x" });
    expect(world.jobs[0]!.claimedAt!.getTime()).toBe(claimedAt.getTime());
    expect(world.ledger.map((l) => l.type)).toEqual(["RESERVE", "RELEASE"]);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
  });
  it("a queued slide_plan job reaching the worker WITHOUT an injected runtime fails closed: zero provider calls, full release, fixed message", async () => {
    const { claimNextJob, runClaimedJob } = await workerP;
    const q = await quoteFor();
    await jobFor(q.id, "a");
    expect(bal().reservedCredits).toBe(q.estimatedCredits);
    const claimed = await claimNextJob("w1");
    expect(claimed?.stage).toBe("slide_plan");
    await runClaimedJob(claimed!);
    const row = world.jobs[0]!;
    // R3-4B replaced the R3-4A "disabled" guard: with no test-injected offline runtime the job fails as an infrastructure
    // condition (FAILED, not a validation failure), still with zero provider calls and a full release.
    expect(row).toMatchObject({ status: "FAILED", errorCode: "SLIDE_PLAN_EXECUTION_UNAVAILABLE", errorMessage: "Slide plan generation is not available right now." });
    expect(providerCalls).toBe(0);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
    expect(world.ledger.map((l) => l.type)).toEqual(["RESERVE", "RELEASE"]);
    expect(world.ledger.some((l) => l.type === "CHARGE")).toBe(false);
    expect(row.resultPayloadJson).toBeNull();
    // the lesson is free again
    const q2 = await quoteFor();
    expect((await jobFor(q2.id, "b")).status).toBe("queued");
  });
  it("the slide_plan branch precedes any provider lookup in the worker source", () => {
    const w = stripComments(src("modules/generation/generation.worker.ts"));
    const guard = w.indexOf("job.stage === SLIDE_PLAN_GENERATION_STAGE");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(w.indexOf("getAiProvider(job.provider"));
    expect(guard).toBeLessThan(w.indexOf("runVoiceGeneration(job)"));
  });
});

describe("error wire format", () => {
  it("CodedHttpError adds a stable code; plain HttpError keeps its exact body", async () => {
    const { errorHandler, CodedHttpError, HttpError } = await handlerP;
    const call = (err: unknown) => {
      let out: any;
      const res: any = { status: (s: number) => ({ json: (b: unknown) => (out = { s, b }) }) };
      errorHandler(err, {} as any, res, (() => {}) as any);
      return out;
    };
    expect(call(new CodedHttpError(409, "ACTIVE_JOB_EXISTS", "m"))).toEqual({ s: 409, b: { error: { message: "m", code: "ACTIVE_JOB_EXISTS" } } });
    expect(call(new HttpError(409, "m"))).toEqual({ s: 409, b: { error: { message: "m" } } });
  });
});

describe("isolation and regression guarantees", () => {
  it("the slide_plan creation module imports no provider, transport, client SDK, worker or production adapter", () => {
    const code = stripComments(src("modules/generation/slidePlanGeneration.ts"));
    for (const banned of [/@anthropic-ai/, /claudeProvider/, /claudeMessagesTransport/, /realClaudeAdapter/, /providers\/ai\//, /generation\.worker/, /\bfetch\(/, /runSlidePlanStage/, /createExperimentalAuthorization/])
      expect(banned.test(code), String(banned)).toBe(false);
    expect(code).toMatch(/preflightSlidePlanStage/);
  });
  it("generation.service routes slide_plan to its own quote path before the generic estimator", () => {
    const s = stripComments(src("modules/generation/generation.service.ts"));
    const own = s.indexOf("buildSlidePlanQuote(prisma, courseId, stageInput)");
    expect(own).toBeGreaterThan(0);
    expect(own).toBeLessThan(s.indexOf("FLAT_RATE_ESTIMATED_CREDITS };"));
    expect(own).toBeLessThan(s.indexOf("switch (stage)"));
  });
  it("existing stages keep their provider decisions", async () => {
    const { resolveProviderForStage } = await svcP;
    expect(resolveProviderForStage("slides")).toEqual({ provider: "mock", model: "mock" });
    expect(resolveProviderForStage("video")).toEqual({ provider: "mock", model: "mock" });
    expect(resolveProviderForStage("script").provider).toBeTruthy();
  });
  it("billing success/reconcile code is unchanged by this phase", () => {
    const b = src("modules/billing/billing.service.ts");
    expect(b).not.toMatch(/slide_plan|SLIDE_PLAN/);
  });
});

/**
 * A4-R3-4C.3.7B (D-C3.16 to D-C3.20). Deterministic coverage of the concurrent same-key idempotency correction. Each test places
 * the winner's commit at an exact point of the loser's run by wrapping one method of the in-memory Prisma stand-in (a test-only
 * coordination; no production hook, no sleep, no scheduling luck). Rows flagged `external` survive the stand-in's rollback, as a
 * concurrently committed row does in PostgreSQL. The winner's own reservation is not simulated, so "no financial mutation" means
 * the balance, ledger, transaction count and job count do not move for the loser.
 */
describe("A4-R3-4C.3.7B: concurrent same-key requests resolve to the accepted job (pre-checks and post-rollback)", () => {
  const db = () => (globalThis as any).prisma;
  const effectiveKey = async (q: any, client: string, lesson = "L1") => {
    const { slidePlanBoundIdempotencyKey } = await gwP;
    return slidePlanBoundIdempotencyKey(lesson, snapOf(q).stageInput.scriptFingerprint, client);
  };
  const winnerRow = (q: any, key: string, over: Record<string, unknown> = {}) => ({
    id: "Jwin", external: true, courseId: "C1", stage: "slide_plan", status: "QUEUED", quoteId: q.id, idempotencyKey: key, targetType: "Lesson", targetId: "L1",
    userId: "U1", createdAt: new Date(1), startedAt: null, completedAt: null, errorCode: null, errorMessage: null, actualCreditsUsed: null, attempt: 1, ...over,
  });
  const isByKey = (a: any) => a?.where?.courseId_stage_idempotencyKey !== undefined;
  /** Wraps one delegate method; the wrapper runs once, before the original, and the original result is returned. */
  function wrap(target: any, name: string, hook: (args: any, orig: (a: any) => Promise<any>) => Promise<any>) {
    const orig = target[name];
    target[name] = (a: any) => hook(a, (x) => orig.call(target, x));
    return () => {
      target[name] = orig;
    };
  }
  let txCount = 0;
  const countTx = () => wrap(db(), "$transaction", (a, orig) => (txCount++, orig(a)));
  const snapshot = () => ({ jobs: world.jobs.length, ledger: world.ledger.length, bal: JSON.stringify(bal()), tx: txCount });
  const recoveryLookups = () => wrap(db().generationJob, "findUnique", async (a, orig) => {
    if (isByKey(a)) world.events.push("byKey");
    return orig(a);
  });
  const moveScript = () => {
    world.scripts.push({ id: "S1b", lessonId: "L1", courseId: "C1", status: "APPROVED", contentJson: { sections: SCRIPT_SECTIONS } });
    world.lessons.find((l) => l.id === "L1")!.approvedScriptVersionId = "S1b";
  };
  /**
   * F46. The Course lock now serialises every acceptance, so a winner can no longer "commit" between the pre-checks and the START of the transaction without being seen by the locked replay
   * re-check. This helper runs `fire` exactly once at the first lesson read INSIDE the transaction, i.e. AFTER the locked replay / consumed-quote / archive decisions and at the locked script
   * re-verification: the point where only a writer that bypasses the Course lock could still interleave.
   */
  const atLockedVerification = (fire: () => void) => {
    let armed = false;
    let done = false;
    const r1 = wrap(db(), "$transaction", (a, orig) =>
      orig(async (tx: any) => {
        armed = true;
        try {
          return await a(tx);
        } finally {
          armed = false;
        }
      }),
    );
    const r2 = wrap(db().lesson, "findUnique", async (a, orig) => {
      if (armed && !done) {
        done = true;
        fire();
      }
      return orig(a);
    });
    return () => {
      r2();
      r1();
    };
  };
  const clearAvailability = async () => (await import("../src/modules/slidePlanAvailability/slidePlanAvailability")).clearSlidePlanAvailabilityInputForTests();

  it("A. quote-consumption race: the winner becomes visible at the quote check, so the request is a replay; nothing else moves", async () => {
    const q = await quoteFor();
    const key = await effectiveKey(q, "k");
    const restore: (() => void)[] = [countTx()];
    let fired = false;
    restore.push(wrap(db().generationJob, "findUnique", async (a, orig) => {
      if (a.where.quoteId !== undefined && !fired) {
        fired = true;
        world.jobs.push(winnerRow(q, key));
      }
      return orig(a);
    }));
    txCount = 0;
    const before = snapshot();
    try {
      const j = await jobFor(q.id, "k");
      expect([j.id, j.status]).toEqual(["Jwin", "queued"]);
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect(fired).toBe(true);
    expect({ ...snapshot(), jobs: before.jobs + 1 }).toEqual({ ...before, jobs: before.jobs + 1 }); // only the winner's own row was added
    expect(world.events).not.toContain("job.create");
  });

  it("B. active-job race: the winner becomes visible at the D6 pre-check, so the request is a replay", async () => {
    const q = await quoteFor();
    const key = await effectiveKey(q, "k");
    let fired = false;
    const restore = [countTx(), wrap(db().generationJob, "findFirst", async (a, orig) => {
      if (a.where.stage === "slide_plan" && a.where.targetId !== undefined && !fired) {
        fired = true;
        world.jobs.push(winnerRow(q, key));
      }
      return orig(a);
    })];
    txCount = 0;
    const before = snapshot();
    try {
      expect((await jobFor(q.id, "k")).id).toBe("Jwin");
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect(fired).toBe(true);
    expect([world.ledger.length, bal().reservedCredits, txCount, world.events.includes("job.create")]).toEqual([before.ledger, 0, 0, false]);
  });

  it("C. a different effective key still gets ACTIVE_JOB_EXISTS (the scoped lookup finds nothing); no financial change", async () => {
    const q1 = await quoteFor();
    await jobFor(q1.id, "a");
    const q2 = await quoteFor();
    const restore = [countTx(), recoveryLookups()];
    txCount = 0;
    const before = snapshot();
    let e: any;
    try {
      e = await fail(jobFor(q2.id, "b"));
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect([e?.status, e?.errorCode]).toEqual([409, "ACTIVE_JOB_EXISTS"]);
    expect(world.events.filter((x) => x === "byKey")).toHaveLength(2); // initial lookup + one scoped recovery lookup
    expect(snapshot()).toEqual(before);
  });

  it("D. a quote consumed under a DIFFERENT key keeps the quote-reuse conflict and returns no job", async () => {
    const q = await quoteFor();
    const first = await jobFor(q.id, "a");
    const before = { jobs: world.jobs.length, ledger: world.ledger.length, bal: JSON.stringify(bal()) };
    const e = await fail(jobFor(q.id, "b"));
    expect([e?.status, e?.message]).toEqual([409, "This quote has already been used to create a job"]);
    expect(e?.id).toBeUndefined();
    expect(first.id).toBeTruthy();
    expect({ jobs: world.jobs.length, ledger: world.ledger.length, bal: JSON.stringify(bal()) }).toEqual(before);
  });

  it("E. preliminary SCRIPT_CHANGED: a same-key winner that appears is replayed; a genuinely new request still gets SCRIPT_CHANGED", async () => {
    const q = await quoteFor();
    const key = await effectiveKey(q, "k");
    const qNew = await quoteFor(); // a second, unconsumed quote issued before the script moves
    moveScript();
    let fired = false;
    const restore = [countTx(), wrap(db().scriptVersion, "findUnique", async (a, orig) => {
      if (!fired) {
        fired = true;
        world.jobs.push(winnerRow(q, key)); // committed after the initial replay lookup, before the script check completes
      }
      return orig(a);
    })];
    txCount = 0;
    const before = snapshot();
    try {
      expect((await jobFor(q.id, "k")).id).toBe("Jwin");
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect(fired).toBe(true);
    expect([world.ledger.length, txCount, world.events.includes("job.create")]).toEqual([before.ledger, 0, false]);
    // no winner for this key: unchanged contract
    const e = await fail(jobFor(qNew.id, "other-client-request"));
    expect([e?.status, e?.errorCode]).toEqual([409, "SCRIPT_CHANGED"]);
    expect(world.jobs).toHaveLength(1);
  });

  it("F. transactional SCRIPT_CHANGED: rollback FIRST, then the scoped lookup on the plain client; no winner keeps SCRIPT_CHANGED; unrelated errors propagate", async () => {
    const q = await quoteFor();
    const key = await effectiveKey(q, "k");
    // F1: a winner commits and the script moves after the preliminary check; the in-transaction re-verification fails.
    let restore = [recoveryLookups(), atLockedVerification(() => {
      world.jobs.push(winnerRow(q, key));
      moveScript();
    })];
    try {
      expect((await jobFor(q.id, "k")).id).toBe("Jwin");
    } finally {
      restore.reverse().forEach((r) => r());
    }
    const ev = world.events;
    expect(ev.indexOf("ROLLBACK")).toBeGreaterThan(-1);
    expect(ev.lastIndexOf("byKey")).toBeGreaterThan(ev.indexOf("ROLLBACK")); // the recovery lookup ran after the rollback
    expect(world.jobs.filter((j) => j.stage === "slide_plan")).toHaveLength(1);
    expect(bal().reservedCredits).toBe(0);
    // F2: no winner: the original SCRIPT_CHANGED is rethrown and everything rolled back
    resetWorld(world);
    seedWorld(world);
    const q2 = await quoteFor();
    restore = [wrap(db(), "$transaction", async (a, orig) => {
      moveScript();
      return orig(a);
    })];
    let e: any;
    try {
      e = await fail(jobFor(q2.id, "k2"));
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect([e?.status, e?.errorCode]).toEqual([409, "SCRIPT_CHANGED"]);
    expect(world.jobs).toHaveLength(0);
    expect(bal().reservedCredits).toBe(0);
    // F3: an unrelated failure is never converted into a replay, even with a committed winner present
    resetWorld(world);
    seedWorld(world);
    const q3 = await quoteFor();
    const key3 = await effectiveKey(q3, "k3");
    restore = [wrap(db(), "$transaction", async (_a, orig) => {
      world.jobs.push(winnerRow(q3, key3));
      return orig(async () => {
        throw new Error("unrelated failure");
      });
    })];
    try {
      e = await fail(jobFor(q3.id, "k3"));
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect(e?.message).toBe("unrelated failure");
  });

  it("G. availability race: availability lost after a same-key winner committed is a replay; no winner (or an unrelated active job) keeps the sanitized 503", async () => {
    const q = await quoteFor();
    const key = await effectiveKey(q, "k");
    let fired = false;
    const restore = [countTx(), wrap(db().generationJob, "findUnique", async (a, orig) => {
      const r = await orig(a);
      if (isByKey(a) && !fired) {
        fired = true; // the INITIAL lookup misses (r is null); then the winner commits and availability is lost
        world.jobs.push(winnerRow(q, key));
        await clearAvailability();
      }
      return r;
    })];
    txCount = 0;
    const before = snapshot();
    try {
      expect((await jobFor(q.id, "k")).id).toBe("Jwin");
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect(fired).toBe(true);
    expect([world.ledger.length, txCount, world.events.includes("job.create")]).toEqual([before.ledger, 0, false]);
    // genuinely new request while unavailable: sanitized 503, nothing created
    resetWorld(world);
    seedWorld(world);
    await installAvailableSlidePlanForTests();
    const q2 = await quoteFor();
    await clearAvailability();
    const e = await fail(jobFor(q2.id, "fresh"));
    expect([e?.status, e?.errorCode]).toEqual([503, "SLIDE_PLAN_UNAVAILABLE"]);
    expect(JSON.stringify(e?.message)).not.toMatch(/PRODUCTION|SLIDE_PLAN_SPEND|credential|sk-/);
    expect(world.jobs).toHaveLength(0);
    expect(world.ledger).toHaveLength(0);
    expect(bal().reservedCredits).toBe(0);
    // an unrelated ACTIVE job of the lesson (different effective key) is never returned for an unavailable request
    world.jobs.push(winnerRow(q2, await effectiveKey(q2, "someone-else"), { id: "Jother", quoteId: "Qother" }));
    const e2 = await fail(jobFor(q2.id, "fresh"));
    expect([e2?.status, e2?.errorCode]).toEqual([503, "SLIDE_PLAN_UNAVAILABLE"]);
  });

  it("G2. availability still gates NEW jobs: while unavailable no job, reservation or ledger entry is created", async () => {
    const q = await quoteFor();
    await clearAvailability();
    const e = await fail(jobFor(q.id, "new"));
    expect(e?.errorCode).toBe("SLIDE_PLAN_UNAVAILABLE");
    expect([world.jobs.length, world.ledger.length, bal().reservedCredits, world.events.includes("job.create")]).toEqual([0, 0, 0, false]);
  });

  it("H. recovery is scoped to (course, stage, effective key): another course, fingerprint, lesson or request id is never returned", async () => {
    const q = await quoteFor();
    const key = await effectiveKey(q, "k");
    const others: Record<string, unknown>[] = [
      { courseId: "C3", targetId: "L1" }, // same key string, other course
      { idempotencyKey: (await gwP).slidePlanBoundIdempotencyKey("L1", "another-fingerprint", "k") }, // other script fingerprint
      { idempotencyKey: (await gwP).slidePlanBoundIdempotencyKey("L2", snapOf(q).stageInput.scriptFingerprint, "k") }, // other lesson
      { idempotencyKey: await effectiveKey(q, "k-other-request-id") }, // other raw request id
      { stage: "script", idempotencyKey: key }, // other stage, same key (a non-slide_plan row; not active, so also prove it is not returned)
    ];
    for (const [i, over] of others.entries()) {
      resetWorld(world);
      seedWorld(world);
      const qq = await quoteFor();
      world.jobs.push(winnerRow(qq, over.idempotencyKey === undefined ? key : (over.idempotencyKey as string), { id: `Jx${i}`, quoteId: `Qx${i}`, ...over }));
      const e = await fail(jobFor(qq.id, "k"));
      const slide = (over as { stage?: string }).stage === undefined || (over as { stage?: string }).stage === "slide_plan";
      if (slide) expect([i, e?.errorCode]).toEqual([i, "ACTIVE_JOB_EXISTS"]);
      else expect(e).toBeNull(); // a different stage never blocks and is never replayed: the request creates its own job
      expect(e?.id).toBeUndefined();
    }
  });

  it("H2. the established replay contract holds: the same effective key with a DIFFERENT quote returns the original job, in sequence and at the race point", async () => {
    const q1 = await quoteFor();
    const a = await jobFor(q1.id, "k");
    const q2 = await quoteFor();
    expect((await jobFor(q2.id, "k")).id).toBe(a.id); // initial lookup (unchanged behaviour)
    resetWorld(world);
    seedWorld(world);
    const qa = await quoteFor();
    const qb = await quoteFor();
    const key = await effectiveKey(qa, "k"); // same lesson + fingerprint + request id => identical effective key for qb
    expect(await effectiveKey(qb, "k")).toBe(key);
    let fired = false;
    const restore = wrap(db().generationJob, "findFirst", async (a2, orig) => {
      if (a2.where.stage === "slide_plan" && a2.where.targetId !== undefined && !fired) {
        fired = true;
        world.jobs.push(winnerRow(qa, key));
      }
      return orig(a2);
    });
    try {
      expect((await jobFor(qb.id, "k")).id).toBe("Jwin");
    } finally {
      restore();
    }
  });

  it("J. same-key insufficient-credit race: the winner took the exact remaining credits; the loser's reservation fails, rolls back, and the replay lookup runs AFTER the rollback", async () => {
    const q = await quoteFor();
    const key = await effectiveKey(q, "k");
    bal().availableCredits = q.estimatedCredits; // exactly enough for ONE generation
    // the winner commits after this request's pre-checks and takes the credits (its reservation and ledger entry are modelled here)
    let tookCredits = false;
    const restore = [recoveryLookups(), countTx(), wrap(db().workspaceCreditBalance, "updateMany", async (a, orig) => {
      if (!tookCredits) {
        tookCredits = true; // F46: injected at the reservation statement (after the locked replay / archive decisions). Between COMPLIANT writers this interleaving can no longer happen (every acceptance
        // holds the Course lock from its first statement, so a winner is either committed before the lock and seen by the locked replay re-check, or waits); it is kept as the DEFENSIVE post-rollback
        // recovery path for a writer that bypasses the Course lock. The winner is ONE atomic committed transaction (job, RESERVE entry and balance) applied through commitExternal, so the loser's
        // rollback undoes only the loser's own writes and leaves the winner's committed balance (F74).
        world.commitExternal(() => {
          world.jobs.push(winnerRow(q, key));
          world.ledger.push({ id: "Lwin", external: true, workspaceId: "WS1", type: "RESERVE", amount: q.estimatedCredits, jobId: "Jwin", quoteId: q.id });
          bal().availableCredits = 0;
          bal().reservedCredits = q.estimatedCredits;
        });
      }
      return orig(a);
    })];
    txCount = 0;
    const { createSlidePlanJob } = await gwP;
    let res: any;
    try {
      res = await createSlidePlanJob(db(), { workspaceId: "WS1", userId: "U1", courseId: "C1", quote: q as any, clientRequestId: "k" });
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect([res.job.id, res.replayed]).toEqual(["Jwin", true]);
    const ev = world.events;
    expect(ev.indexOf("ROLLBACK")).toBeGreaterThan(-1); // the failed reservation rolled the transaction back
    expect(ev.lastIndexOf("byKey")).toBeGreaterThan(ev.indexOf("ROLLBACK")); // the scoped replay lookup ran after the rollback
    expect(ev).not.toContain("job.create"); // no job insert, hence no P2002 recovery either
    expect(txCount).toBe(1); // the transaction is not retried
    expect(world.jobs.filter((j) => j.stage === "slide_plan")).toHaveLength(1);
    expect(world.ledger).toHaveLength(1); // only the winner's entry
    expect([bal().availableCredits, bal().reservedCredits]).toEqual([0, q.estimatedCredits]); // nothing attributable to the loser
    expect(world.jobs.filter((j) => j.quoteId === q.id)).toHaveLength(1); // quote consumed once
  });

  it("K. genuine insufficient credits (no committed winner): the original 402 is preserved and nothing survives", async () => {
    const q = await quoteFor();
    bal().availableCredits = q.estimatedCredits - 1;
    const restore = [recoveryLookups(), countTx()];
    txCount = 0;
    let e: any;
    try {
      e = await fail(jobFor(q.id, "k"));
    } finally {
      restore.reverse().forEach((r) => r());
    }
    expect([e?.status, e?.errorCode]).toEqual([402, undefined]);
    expect(e?.message).toMatch(/^Insufficient credits: requested \d+, \d+ available$/);
    expect([world.jobs.length, world.ledger.length, bal().availableCredits, bal().reservedCredits]).toEqual([0, 0, q.estimatedCredits - 1, 0]);
    expect(world.jobs.some((j) => j.quoteId === q.id)).toBe(false); // the quote is not consumed
    expect(world.events).toContain("ROLLBACK");
    expect(world.events.lastIndexOf("byKey")).toBeGreaterThan(world.events.indexOf("ROLLBACK"));
    expect(txCount).toBe(1);
  });

  it("L. an unrelated committed job (other course, fingerprint, lesson, request id or stage) is never returned for an insufficient-credit failure", async () => {
    const variants = async (q: any): Promise<Record<string, unknown>[]> => {
      const { slidePlanBoundIdempotencyKey } = await gwP;
      return [
        { courseId: "C3" }, // same effective key, other course
        { idempotencyKey: slidePlanBoundIdempotencyKey("L1", "another-fingerprint", "k") },
        { idempotencyKey: slidePlanBoundIdempotencyKey("L2", snapOf(q).stageInput.scriptFingerprint, "k") },
        { idempotencyKey: await effectiveKey(q, "other-request-id") },
        { stage: "script" },
      ];
    };
    const first = await quoteFor();
    for (const [i, over] of (await variants(first)).entries()) {
      resetWorld(world);
      seedWorld(world);
      const q = await quoteFor();
      bal().availableCredits = q.estimatedCredits - 1;
      // terminal (not active), so the request reaches the reservation rather than failing at the active-job pre-check
      world.jobs.push(winnerRow(q, (over.idempotencyKey as string | undefined) ?? (await effectiveKey(q, "k")), { id: `Jx${i}`, quoteId: `Qx${i}`, status: "SUCCEEDED", ...over }));
      const e = await fail(jobFor(q.id, "k"));
      expect([i, e?.status, e?.id]).toEqual([i, 402, undefined]);
      expect(world.jobs).toHaveLength(1);
    }
  });

  it("M. an unrelated transaction failure is never recovered as a replay, even with a matching committed winner; a plain Error with a similar message is not the typed error", async () => {
    for (const make of [() => new Error("db exploded"), () => new Error("Insufficient credits: requested 1, 0 available")]) {
      resetWorld(world);
      seedWorld(world);
      const q = await quoteFor();
      const key = await effectiveKey(q, "k");
      const boom = make();
      const restore = wrap(db(), "$transaction", async (_a, orig) => {
        world.jobs.push(winnerRow(q, key));
        return orig(async () => {
          throw boom;
        });
      });
      let e: any;
      try {
        e = await fail(jobFor(q.id, "k"));
      } finally {
        restore();
      }
      expect(e).toBe(boom); // the original error object, not a 402 and not a replay
    }
  });

  it("I. the source keeps the unique-violation recovery, the named-index classifier and the post-rollback ordering", () => {
    const text = stripComments(src("modules/generation/slidePlanGeneration.ts"));
    const catchBlock = text.slice(text.lastIndexOf("} catch (err) {"));
    expect(catchBlock.indexOf("InsufficientCreditsError")).toBeLessThan(catchBlock.indexOf("SCRIPT_CHANGED_CODE"));
    expect(catchBlock.indexOf("uniqueTargets(err)")).toBeGreaterThan(-1);
    expect(catchBlock).toContain("isActiveSlidePlanConflict(err)");
    expect(catchBlock).not.toMatch(/\btx\b/); // every recovery lookup uses the non-transactional client, after the rollback
    const insufficient = catchBlock.slice(catchBlock.indexOf("InsufficientCreditsError"), catchBlock.indexOf("SCRIPT_CHANGED_CODE"));
    expect(insufficient).toContain("committedWinner()"); // D-C3.23
    expect(insufficient.indexOf("committedWinner()")).toBeLessThan(insufficient.indexOf("HttpError(402"));
    expect(text).not.toMatch(/setTimeout|sleep\(|for \(;;\)|while \(true\)/); // no waiting, polling or retry loop
    expect(text).not.toMatch(/\.message\.includes\("SCRIPT_CHANGED"\)|\/SCRIPT_CHANGED\//); // typed classification only
    expect((text.match(/committedWinner\(\)/g) ?? []).length).toBe(9); // R5.FIX3: 8 -> 9 because the English-only refusal (item 9) is one more rejection that re-checks for a committed same-key winner first. (1) R3-4D.4 step 1a legacy/ineligible quote, (2) availability, (3) quote consumption, (4) F46 archive refusal, (5) preliminary script, (6) active job, (7) post-rollback script, (8) post-rollback insufficient credits
    // R5.FIX3 (English only): the language refusal is a NEW-request rejection like the archive one. Structure, not a count: it comes after the replay lookups and the archive refusal and
    // before script verification, every lock and every reservation; its catch re-checks the committed same-key winner BEFORE rethrowing; the authoritative copy runs under the Course lock,
    // after the locked replay and consumed-quote checks and the archive guard, and before the reservation and the job insert. Nothing it can throw has touched credits or jobs yet.
    const early = text.indexOf("assertCourseLanguageSupported(early)");
    expect(early).toBeGreaterThan(text.indexOf("throw archivedCourseError()"));
    expect(early).toBeLessThan(text.indexOf("verifyScriptUnchanged(db, p.courseId, snap)"));
    expect(early).toBeLessThan(text.indexOf("(db as TxRunner).$transaction"));
    const earlyCatch = text.slice(early, text.indexOf("verifyScriptUnchanged(db, p.courseId, snap)"));
    expect(earlyCatch.indexOf("committedWinner()")).toBeGreaterThan(-1);
    expect(earlyCatch.indexOf("committedWinner()")).toBeLessThan(earlyCatch.indexOf("throw e"));
    const locked = text.indexOf("assertCourseLanguageSupported(course)");
    expect(locked).toBeGreaterThan(text.indexOf("if (replay) return"));
    expect(locked).toBeGreaterThan(text.indexOf("This quote has already been used to create a job", text.indexOf("(db as TxRunner).$transaction"))); // the LOCKED consumed-quote check
    expect(locked).toBeGreaterThan(text.indexOf("if (isCourseArchived(course)) throw archivedCourseError()"));
    expect(locked).toBeLessThan(text.indexOf("await reserveCredits(tx"));
    expect(locked).toBeLessThan(text.indexOf("tx.generationJob.create"));
    expect(text.indexOf("lockAndReadOwnedCourse(tx")).toBeLessThan(locked); // Course lock first, unchanged
    expect((text.match(/assertCourseLanguageSupported\(/g) ?? []).length).toBe(2); // exactly the early and the locked decision
  });
});

describe("R3-4D.4 V2 snapshot contract at quote and job creation (frozen execution mode, legacy quotes, legacy replay)", () => {
  const V1 = "r3-4a-slide-plan-job-snapshot-1";
  const V2 = "r3-4a-slide-plan-job-snapshot-2";
  const db = () => (globalThis as any).prisma;
  /** Test-only setup of a HISTORICAL V1 record (what R3-4A wrote): the V1 literal and no execution mode, edited in place. */
  const toV1InPlace = (o: Record<string, any>) => {
    o.snapshotVersion = V1;
    delete o.executionMode;
  };
  const state = () => JSON.stringify({ j: world.jobs, l: world.ledger, b: [...world.balances.entries()], ev: world.events });
  /** The baseline of an operation under test: the full state AND how many events already existed (fixture setup, for example the historical job's own `job.create`, is not part of the operation). */
  const baseline = () => ({ state: state(), events: world.events.length });
  const noNewWrites = (before: { state: string; events: number }) => {
    expect(state()).toBe(before.state);
    expect(world.events.slice(before.events)).toEqual([]); // the tested operation recorded no event at all (in particular no job.create)
    expect(world.events.slice(before.events)).not.toContain("job.create");
  };

  it("every ordinary quote is the V2 contract and production-required, whatever the process configuration says; the job copies the frozen snapshot", async () => {
    const { SLIDE_PLAN_JOB_SNAPSHOT_VERSION, SLIDE_PLAN_REQUIRED_EXECUTION_MODE } = await gwP;
    expect([SLIDE_PLAN_JOB_SNAPSHOT_VERSION, SLIDE_PLAN_REQUIRED_EXECUTION_MODE]).toEqual([V2, "production"]);
    const env = (await envP).env as unknown as Record<string, unknown>;
    const saved = env.AI_PROVIDER;
    try {
      for (const provider of ["mock", "anthropic", undefined]) {
        env.AI_PROVIDER = provider;
        resetWorld(world);
        seedWorld(world);
        const q = await quoteFor();
        expect(snapOf(world.quotes[0] as never), String(provider)).toMatchObject({ snapshotVersion: V2, executionMode: "production" });
        await jobFor(q.id, "k");
        expect(world.jobs[0]!.inputSnapshot).toEqual(world.quotes[0]!.costDriversJson);
      }
    } finally {
      env.AI_PROVIDER = saved;
    }
  });
  it("no request field can select a mode: the strict stage input rejects it and nothing is stored", async () => {
    for (const extra of [{ executionMode: "offline_test" }, { executionMode: "production" }, { snapshotVersion: V1 }, { mode: "offline_test" }]) {
      const e = await fail(quoteFor("L1", "WS1", "C1", { lessonId: "L1", ...extra }));
      expect([e?.status, e?.errorCode], JSON.stringify(extra)).toEqual([400, "INVALID_SLIDE_PLAN_REQUEST"]);
    }
    expect(world.quotes).toHaveLength(0);
  });
  it("a legacy V1 quote cannot create a new job: 400 INVALID_QUOTE, no job, no reservation, no ledger entry, no balance change", async () => {
    const q = await quoteFor();
    toV1InPlace(world.quotes[0]!.costDriversJson as Record<string, any>);
    const before = baseline();
    const e = await fail(jobFor(q.id, "k"));
    expect([e?.status, e?.errorCode]).toEqual([400, "INVALID_QUOTE"]);
    noNewWrites(before);
    expect(world.jobs).toHaveLength(0);
    expect(world.ledger).toHaveLength(0);
  });
  it("a V2 quote without a valid frozen mode, or with an unsupported version, cannot create a job either (same 400, zero writes)", async () => {
    const cases: [string, (s: Record<string, any>) => void][] = [
      ["missing mode", (s) => void delete s.executionMode],
      ["null mode", (s) => void (s.executionMode = null)],
      ["unknown mode", (s) => void (s.executionMode = "mock")],
      ["wrong-type mode", (s) => void (s.executionMode = 1)],
      ["unsupported version", (s) => void (s.snapshotVersion = "r3-4a-slide-plan-job-snapshot-3")],
    ];
    for (const [name, edit] of cases) {
      resetWorld(world);
      seedWorld(world);
      const q = await quoteFor();
      edit(world.quotes[0]!.costDriversJson as Record<string, any>);
      const before = baseline();
      const e = await fail(jobFor(q.id, "k"));
      expect([e?.status, e?.errorCode], name).toEqual([400, "INVALID_QUOTE"]);
      noNewWrites(before);
    }
  });
  it("legitimate legacy replay is preserved: the same request for a historical V1 job returns that job and writes nothing", async () => {
    const q = await quoteFor();
    const first = await jobFor(q.id, "client-1");
    toV1InPlace(world.quotes[0]!.costDriversJson as Record<string, any>); // the historical state of both persisted records
    toV1InPlace(world.jobs[0]!.inputSnapshot as Record<string, any>);
    const before = baseline();
    const again = await jobFor(q.id, "client-1");
    expect(again.id).toBe(first.id);
    noNewWrites(before);
    expect(world.jobs).toHaveLength(1);
    expect(world.ledger).toHaveLength(1);
  });
  it("replay eligibility is not broadened: a DIFFERENT client request id on a consumed V1 quote is refused as an invalid quote, never replayed or reserved", async () => {
    const q = await quoteFor();
    await jobFor(q.id, "client-1");
    toV1InPlace(world.quotes[0]!.costDriversJson as Record<string, any>);
    toV1InPlace(world.jobs[0]!.inputSnapshot as Record<string, any>);
    const before = baseline();
    const e = await fail(jobFor(q.id, "client-2"));
    expect([e?.status, e?.errorCode]).toEqual([400, "INVALID_QUOTE"]);
    noNewWrites(before);
  });
  it("expiry and ownership checks still precede everything for a V1 quote (unchanged semantics)", async () => {
    const q = await quoteFor();
    toV1InPlace(world.quotes[0]!.costDriversJson as Record<string, any>);
    world.quotes[0]!.expiresAt = new Date(Date.now() - 1000);
    const expired = await fail(jobFor(q.id, "k"));
    expect([expired?.status, expired?.errorCode ?? null]).toEqual([400, null]); // the established expiry rejection, not INVALID_QUOTE
    const other = await fail(jobFor(q.id, "k", "WS2"));
    expect(other?.status).toBe(404); // another workspace never reaches the snapshot check
  });
  it("committed-winner recovery is preserved for the legacy rejection: a same-effective-key job that commits after the first lookup is returned as a replay", async () => {
    const q = await quoteFor();
    toV1InPlace(world.quotes[0]!.costDriversJson as Record<string, any>);
    const { slidePlanBoundIdempotencyKey } = await gwP;
    const key = slidePlanBoundIdempotencyKey("L1", snapOf(world.quotes[0] as never).stageInput.scriptFingerprint, "k");
    const gj = db().generationJob;
    const orig = gj.findUnique;
    let byKeyCalls = 0;
    gj.findUnique = (a: any) => {
      if (a?.where?.courseId_stage_idempotencyKey !== undefined && ++byKeyCalls === 2)
        world.jobs.push({
          id: "Jwin", external: true, courseId: "C1", stage: "slide_plan", status: "QUEUED", quoteId: q.id, idempotencyKey: key, targetType: "Lesson", targetId: "L1",
          userId: "U1", createdAt: new Date(1), startedAt: null, completedAt: null, errorCode: null, errorMessage: null, actualCreditsUsed: null, attempt: 1,
        });
      return orig.call(gj, a);
    };
    try {
      const before = world.ledger.length;
      const j = await jobFor(q.id, "k");
      expect(j.id).toBe("Jwin"); // found by the scoped re-check, not created
      expect(byKeyCalls).toBe(2);
      expect(world.ledger.length).toBe(before);
      expect(world.events).not.toContain("job.create");
    } finally {
      gj.findUnique = orig;
    }
  });
  it("source: the eligibility check sits after the replay lookup and the committed-winner definition and before availability, locks and reservation", async () => {
    const code = stripComments(src("modules/generation/slidePlanGeneration.ts"));
    const at = (needle: string) => {
      const i = code.indexOf(needle);
      expect(i, needle).toBeGreaterThan(0);
      return i;
    };
    const lookup = at("if (existing) return { job: existing, replayed: true };");
    const winner = at("const committedWinner = async");
    const eligible = at("isSlidePlanQuoteEligibleForNewJob(p.quote.costDriversJson)");
    const avail = at("assertSlidePlanProductionAvailable();\n  } catch");
    const tx = at("(db as TxRunner).$transaction");
    expect(lookup).toBeLessThan(winner);
    expect(winner).toBeLessThan(eligible);
    expect(eligible).toBeLessThan(avail);
    expect(avail).toBeLessThan(tx);
    expect(code).toMatch(/SLIDE_PLAN_REQUIRED_EXECUTION_MODE: SlidePlanSnapshotExecutionMode = "production"/);
    expect(code).not.toMatch(/executionMode: (env|process|settings|input|p\.)/); // the mode is never derived from configuration or input
  });
});

describe("R5.FIX3 English-only guard on the slide_plan paths (behavioural, in-memory stand-in)", () => {
  beforeEach(() => {
    resetWorld(world);
    seedWorld(world);
  });
  const course = () => world.courses.find((c) => c.id === "C1")!;

  it("a course stored in another language: the quote is refused (409 COURSE_LANGUAGE_UNSUPPORTED) and no quote row is written", async () => {
    course().language = "es";
    const quotes = world.quotes.length;
    await expect(quoteFor()).rejects.toMatchObject({ status: 409, errorCode: "COURSE_LANGUAGE_UNSUPPORTED" });
    expect(world.quotes).toHaveLength(quotes);
  });

  it("a quote made while the course was English cannot start a NEW job after the stored language is another one: 409, and no job, reservation, ledger entry or balance change", async () => {
    const q = await quoteFor();
    const before = JSON.stringify({ j: world.jobs, l: world.ledger, b: [...world.balances.entries()] });
    course().language = "es";
    await expect(jobFor(q.id, "k-new")).rejects.toMatchObject({ status: 409, errorCode: "COURSE_LANGUAGE_UNSUPPORTED" });
    expect(JSON.stringify({ j: world.jobs, l: world.ledger, b: [...world.balances.entries()] })).toBe(before);
  });

  it("an already accepted same-key request still REPLAYS after the stored language changed: the original job, nothing written (existing accepted-job semantics unchanged)", async () => {
    const q = await quoteFor();
    const first = await jobFor(q.id, "k-replay");
    const before = JSON.stringify({ j: world.jobs, l: world.ledger, b: [...world.balances.entries()], ev: world.events });
    course().language = "es";
    const again = await jobFor(q.id, "k-replay");
    expect(again.id).toBe(first.id);
    expect(JSON.stringify({ j: world.jobs, l: world.ledger, b: [...world.balances.entries()], ev: world.events })).toBe(before);
  });

  it("English spellings and rows with no stored language are unaffected", async () => {
    for (const language of ["en", "English", undefined]) {
      resetWorld(world);
      seedWorld(world);
      if (language !== undefined) course().language = language;
      const q = await quoteFor();
      const job = await jobFor(q.id, "k-ok");
      expect(job.courseId).toBe("C1");
    }
  });
});
