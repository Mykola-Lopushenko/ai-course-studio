import { describe, expect, it, vi } from "vitest";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { createSlidePlanProviderSpendService, deriveSlidePlanSendBindings } from "../src/modules/providerSpend/slidePlanSpendBindings";
import { SLIDE_PLAN_GENERATION_SETTINGS } from "../src/modules/generation/slidePlanGeneration";
import type { ProviderSpendAnomaly } from "../src/modules/providerSpend/providerSpend.service";

/**
 * A4-R3-4C.2.2 (F-D). OFFLINE tests of the anomaly observer contract: synchronous return, synchronous throw, resolving and
 * rejecting promises. The observer can never change the accounting outcome, and a rejected promise never becomes an unhandled
 * rejection. The early per-job-ceiling denial is used because it emits BEFORE any database access, so a database stub that
 * fails if touched proves that no database work is involved. (The post-commit emission points are exercised against real
 * PostgreSQL in the multi-session suite.)
 */
const hex = (c: string) => c.repeat(64);
const snapshot = () => ({
  snapshotVersion: "r3-4a-slide-plan-job-snapshot-2",
  executionMode: "production",
  stage: SLIDE_PLAN_GENERATION_STAGE,
  lessonId: "lesson-1",
  reservedCredits: 3,
  stageInput: { lessonId: "lesson-1", scriptVersionId: "sv-1", scriptFingerprint: hex("c") },
  generationConfig: { modelId: "claude-sonnet-5-5", ...SLIDE_PLAN_GENERATION_SETTINGS },
  quoteSettings: { targetGrossMargin: 0.5, usdPerCredit: 0.1 },
  versions: { adapterVersion: "a1", promptVersion: "p1", promptFingerprint: hex("a"), draftSchemaVersion: "d1", wireSchemaFingerprint: hex("b"), sentenceIndexVersion: "s1", modelId: "claude-sonnet-5-5", scriptVersionId: "sv-1", scriptFingerprint: hex("c") },
  ceiling: { reservedCredits: 3, maxProviderCostMicroUsd: 410_000, targetGrossMarginPpm: 500_000, microUsdPerCredit: 100_000 },
});
const auth = () =>
  deriveSlidePlanSendBindings({
    job: { id: "job-1", userId: "u1", courseId: "c1", stage: SLIDE_PLAN_GENERATION_STAGE, quoteId: "q1", targetType: "Lesson", targetId: "lesson-1", inputSnapshot: snapshot() },
    quote: { id: "q1", workspaceId: "w1", courseId: "c1", stage: SLIDE_PLAN_GENERATION_STAGE, estimatedCredits: 3, costDriversJson: snapshot() },
  })!;
const config = () => ({
  limits: { perJobCeilingMicroUsd: 100_000n, globalDailyMicroUsd: 10_000_000n, userDailyMicroUsd: 2_000_000n, userMonthlyMicroUsd: 20_000_000n, globalDailyFailedCostMicroUsd: 2_000_000n, maxConcurrentSends: 2 },
  timings: { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000, preflightBudgetMs: 30_000, staleJobTimeoutMs: 600_000, lockTimeoutMs: 1_000 },
});
const forbiddenDb = new Proxy({}, { get() { throw new Error("the database must not be touched on this path"); } }) as never;
const input = () => ({ jobId: "job-1", ownership: { workerId: "w", claimedAt: new Date(0) }, authorization: auth() });

const expectedDenial = { status: "DENIED", code: "PER_JOB_CEILING_EXCEEDED", retryable: false };

describe("anomaly observer contract (F-D)", () => {
  it("a synchronous observer receives the event and the result is unchanged", async () => {
    const seen: ProviderSpendAnomaly[] = [];
    const svc = createSlidePlanProviderSpendService({ db: forbiddenDb, config: config(), onAnomaly: (e) => { seen.push(e); } });
    expect(await svc.acquireSend(input())).toMatchObject(expectedDenial);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "LIMIT_DENIED", code: "PER_JOB_CEILING_EXCEEDED", jobId: "job-1" });
  });
  it("a synchronous throw is swallowed and does not alter the result", async () => {
    const obs = vi.fn(() => { throw new Error("observer exploded"); });
    const svc = createSlidePlanProviderSpendService({ db: forbiddenDb, config: config(), onAnomaly: obs });
    expect(await svc.acquireSend(input())).toMatchObject(expectedDenial);
    expect(obs).toHaveBeenCalledTimes(1);
  });
  it("an asynchronous observer that resolves does not alter the result", async () => {
    const obs = vi.fn(async () => { await Promise.resolve(); });
    const svc = createSlidePlanProviderSpendService({ db: forbiddenDb, config: config(), onAnomaly: obs });
    expect(await svc.acquireSend(input())).toMatchObject(expectedDenial);
    expect(obs).toHaveBeenCalledTimes(1);
  });
  it("a rejected promise is handled: no unhandled rejection, result unchanged", async () => {
    const unhandled: unknown[] = [];
    const on = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", on);
    try {
      const obs = vi.fn(() => Promise.reject(new Error("async observer failed")));
      const svc = createSlidePlanProviderSpendService({ db: forbiddenDb, config: config(), onAnomaly: obs });
      expect(await svc.acquireSend(input())).toMatchObject(expectedDenial);
      await new Promise((r) => setTimeout(r, 25)); // let any would-be unhandled rejection surface
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
      expect(obs).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", on);
    }
  });
  it("a slow asynchronous observer never delays or blocks the accounting result", async () => {
    let finished = false;
    const svc = createSlidePlanProviderSpendService({ db: forbiddenDb, config: config(), onAnomaly: () => new Promise<void>((r) => setTimeout(() => { finished = true; r(); }, 200)) });
    expect(await svc.acquireSend(input())).toMatchObject(expectedDenial);
    expect(finished).toBe(false); // the service did not wait for the observer
    await new Promise((r) => setTimeout(r, 250));
  });
  it("no observer configured is fine", async () => {
    const svc = createSlidePlanProviderSpendService({ db: forbiddenDb, config: config() });
    expect(await svc.acquireSend(input())).toMatchObject(expectedDenial);
  });
  it("the production composition exposes no way to supply bindings, a gate or a clock", () => {
    const svc = createSlidePlanProviderSpendService({ db: forbiddenDb, config: config(), bindings: {}, gateKey: "x", clock: { kind: "fixed_for_tests", utcIso: () => "2000-01-01T00:00:00.000" } } as never);
    expect(typeof svc.acquireSend).toBe("function"); // extra properties are structurally ignored; the source-scan test pins the construction
  });
});
