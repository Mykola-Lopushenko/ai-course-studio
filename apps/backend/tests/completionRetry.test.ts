import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const retryHook = vi.hoisted(() => ({ deps: undefined as undefined | Record<string, unknown> }));

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

// The worker's completion goes through runCourseFirstCompletion; this wrapper only injects deterministic sleep / randomness / fault injection (undefined = production defaults).
vi.mock("../src/modules/generation/completionConsistency", async () => {
  const actual = await vi.importActual<typeof import("../src/modules/generation/completionConsistency")>("../src/modules/generation/completionConsistency");
  return {
    ...actual,
    runCourseFirstCompletion: (workspaceId: string, courseId: string, body: never) => actual.runCourseFirstCompletion(workspaceId, courseId, body, retryHook.deps as never),
  };
});

const cc = await vi.importActual<typeof import("../src/modules/generation/completionConsistency")>("../src/modules/generation/completionConsistency");
const { CodedHttpError } = await import("../src/middleware/errorHandler");
const { withCourseLockedTransaction } = await import("../src/modules/courses/courses.canonicalLock");
const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { pollOnce } = await import("../src/modules/generation/generation.worker");
const { createGenerationJob, createGenerationQuote } = await import("../src/modules/generation/generation.service");
const { mockAiProvider } = await import("../src/providers/ai/mockProvider");

/**
 * UX-3C.5A.4A.P2.2-Fix2 / D11: bounded completion retries for research, strategy, outline, outline_module and outline_lesson. PREPARED, NOT RUN by the implementer.
 * Deterministic: sleeps are recorded (never waited for), randomness is fixed, contention / lost acknowledgements are injected through the retry dependencies. Real lock
 * contention against PostgreSQL is covered in briefAnalysisP22.postgres.integration.test.ts.
 */

const busy = () => new CodedHttpError(503, "INTAKE_BUSY", "The course is busy.");

describe("D11 backoff schedule (pure)", () => {
  it("one initial attempt plus five retries with the exact base delays 500 ms, 1 s, 2 s, 4 s, 8 s", () => {
    expect([...cc.COMPLETION_RETRY_BASE_DELAYS_MS]).toEqual([500, 1_000, 2_000, 4_000, 8_000]);
    expect(cc.COMPLETION_MAX_RETRIES).toBe(5);
  });
  it("jitter is exactly +/-20 %: random 0 -> 80 %, 0.5 -> base, 1 -> 120 %", () => {
    cc.COMPLETION_RETRY_BASE_DELAYS_MS.forEach((base, i) => {
      expect(cc.completionRetryDelayMs(i, () => 0)).toBe(Math.round(base * 0.8));
      expect(cc.completionRetryDelayMs(i, () => 0.5)).toBe(base);
      expect(cc.completionRetryDelayMs(i, () => 1)).toBe(Math.round(base * 1.2));
    });
  });
  it("every delay over many deterministic samples stays within [0.8, 1.2] x base; an out-of-range retry index is rejected", () => {
    let seed = 12345;
    const lcg = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let n = 0; n < 500; n += 1) {
      const i = n % 5;
      const base = cc.COMPLETION_RETRY_BASE_DELAYS_MS[i]!;
      const d = cc.completionRetryDelayMs(i, lcg);
      expect(d).toBeGreaterThanOrEqual(Math.round(base * 0.8));
      expect(d).toBeLessThanOrEqual(Math.round(base * 1.2));
    }
    expect(() => cc.completionRetryDelayMs(5)).toThrow();
  });
});

describe("D11 retry loop (stubbed transaction runner)", () => {
  function runner(plan: (call: number) => "BUSY" | "OK" | "COMMIT_THEN_FAIL" | "BODY_ERROR" | "OTHER_ERROR") {
    const state = { calls: 0, bodies: 0, sleeps: [] as number[] };
    const lockedTransaction = (async (_db: unknown, _w: string, _c: string, fn: (tx: unknown, course: unknown) => Promise<unknown>) => {
      const step = plan(state.calls);
      state.calls += 1;
      if (step === "BUSY") throw busy(); // the Course lock could not be taken: the body is never entered
      if (step === "OTHER_ERROR") throw new Error("not a lock timeout");
      if (step === "BODY_ERROR") {
        return fn({}, {}).then(() => {
          throw new Error("unreachable");
        });
      }
      const value = await fn({}, {});
      if (step === "COMMIT_THEN_FAIL") throw new Error("connection lost after commit");
      return value;
    }) as never;
    const body = async () => {
      state.bodies += 1;
      if (plan(state.calls - 1) === "BODY_ERROR") throw new Error("failure inside the transaction");
      return "done";
    };
    const deps = { lockedTransaction, sleep: async (ms: number) => void state.sleeps.push(ms), random: () => 0.5 };
    return { state, body, deps };
  }

  it("1. succeeds after transient Course-lock contention (sleeps outside any transaction, base delays at random 0.5)", async () => {
    const r = runner((n) => (n < 2 ? "BUSY" : "OK"));
    expect(await cc.runCourseFirstCompletion("w", "c", r.body as never, r.deps)).toBe("done");
    expect(r.state).toMatchObject({ calls: 3, bodies: 1, sleeps: [500, 1_000] });
  });
  it("2. succeeds on the FIFTH additional retry (the sixth and last attempt)", async () => {
    const r = runner((n) => (n < 5 ? "BUSY" : "OK"));
    expect(await cc.runCourseFirstCompletion("w", "c", r.body as never, r.deps)).toBe("done");
    expect(r.state).toMatchObject({ calls: 6, bodies: 1, sleeps: [500, 1_000, 2_000, 4_000, 8_000] });
  });
  it("3. exhaustion respects the exact limit: six attempts, five sleeps, then the INTAKE_BUSY error surfaces (no further attempt, no reset)", async () => {
    const r = runner(() => "BUSY");
    await expect(cc.runCourseFirstCompletion("w", "c", r.body as never, r.deps)).rejects.toMatchObject({ errorCode: "INTAKE_BUSY" });
    expect(r.state).toMatchObject({ calls: 6, bodies: 0, sleeps: [500, 1_000, 2_000, 4_000, 8_000] });
  });
  it("6. a non-transient failure (not INTAKE_BUSY) is not retried", async () => {
    const r = runner(() => "OTHER_ERROR");
    await expect(cc.runCourseFirstCompletion("w", "c", r.body as never, r.deps)).rejects.toThrow("not a lock timeout");
    expect(r.state).toMatchObject({ calls: 1, sleeps: [] });
  });
  it("6b. a failure INSIDE the transaction body is not retried either (it is not a confirmed Course-lock failure)", async () => {
    const r = runner(() => "BODY_ERROR");
    await expect(cc.runCourseFirstCompletion("w", "c", r.body as never, r.deps)).rejects.toThrow();
    expect(r.state).toMatchObject({ calls: 1, bodies: 1, sleeps: [] });
  });
  it("7. an ambiguous commit (acknowledgement lost AFTER the body ran) is NOT a confirmed rollback: never repeated", async () => {
    const r = runner(() => "COMMIT_THEN_FAIL");
    await expect(cc.runCourseFirstCompletion("w", "c", r.body as never, r.deps)).rejects.toThrow("connection lost after commit");
    expect(r.state).toMatchObject({ calls: 1, bodies: 1, sleeps: [] });
  });
  it("9. every recorded sleep stays within the approved jitter bounds with production-style randomness", async () => {
    const r = runner(() => "BUSY");
    let x = 0.13;
    const deps = { ...r.deps, random: () => (x = (x * 7.3) % 1) };
    await expect(cc.runCourseFirstCompletion("w", "c", r.body as never, deps)).rejects.toBeDefined();
    r.state.sleeps.forEach((ms, i) => {
      const base = cc.COMPLETION_RETRY_BASE_DELAYS_MS[i]!;
      expect(ms).toBeGreaterThanOrEqual(Math.round(base * 0.8));
      expect(ms).toBeLessThanOrEqual(Math.round(base * 1.2));
    });
    expect(r.state.sleeps).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Worker level (fake database): provider-once and financial invariants
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

async function strategyJob(email: string) {
  const app = createApp();
  const auth = await signInAsMock(app, email);
  const user = db.users.find((u) => u.email === email)!;
  const workspaceId = db.workspaces.find((w) => w.ownerId === user.id)!.id;
  await grantCredits(workspaceId, 1000);
  const { default: request } = await import("supertest");
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "D11" });
  const courseId = res.body.course.id as string;
  db.canonicalBriefVersions.push({
    id: `cbv-${courseId}`, courseId, version: 1, basisBriefVersionId: null, contentJson: {}, aiAnalysisJson: null, status: "APPROVED", confirmedAt: new Date(), createdAt: new Date(),
  } as never);
  const quote = await createGenerationQuote(workspaceId, courseId, "strategy");
  const job = await createGenerationJob(workspaceId, user.id, courseId, { quoteId: quote.id, idempotencyKey: "k1" });
  return { workspaceId, courseId, jobId: job.id };
}
const ledger = (type: string) => db.creditLedgerEntries.filter((e) => e.type === type).length;
/**
 * Success settlement contract (billing.reconcileJobSuccess), asserted with the exact amounts: reserved R = the quote's estimate; the mock provider reports
 * actual = round(0.8 * R); CHARGE = min(actual, R) exactly once; the unused part R - CHARGE comes back through ONE partial RELEASE (only when positive; never the whole
 * reservation); final balance = start - CHARGE, reserved 0. Nothing is settled twice.
 */
async function expectSettledOnce(f: { workspaceId: string; jobId: string }, startingCredits = 1000) {
  const mine = db.creditLedgerEntries.filter((e) => e.jobId === f.jobId);
  const reserve = mine.filter((e) => e.type === "RESERVE");
  expect(reserve).toHaveLength(1);
  const reserved = reserve[0]!.amount;
  const charged = Math.min(Math.round(reserved * 0.8), reserved);
  const released = reserved - charged;
  expect(mine.filter((e) => e.type === "CHARGE").map((e) => e.amount)).toEqual([charged]);
  expect(mine.filter((e) => e.type === "RELEASE").map((e) => e.amount)).toEqual(released > 0 ? [released] : []);
  if (charged > 0) expect(released).toBeLessThan(reserved);
  const balance = await getBalance(f.workspaceId);
  expect(balance).toMatchObject({ availableCredits: startingCredits - charged, reservedCredits: 0 });
}
const jobOf = (id: string) => db.generationJobs.find((j) => j.id === id)!;

describe("D11 at the worker: provider once, settlement once", () => {
  beforeEach(() => resetFakeDb());
  afterEach(() => {
    retryHook.deps = undefined;
    vi.restoreAllMocks();
  });

  /** Contention for the first `failures` attempts, then the REAL locked transaction. */
  function contention(failures: number, hooks: { beforeAttempt?: (n: number) => void; afterSuccess?: () => never } = {}) {
    const state = { calls: 0, sleeps: [] as number[] };
    retryHook.deps = {
      sleep: async (ms: number) => void state.sleeps.push(ms),
      random: () => 0.5,
      lockedTransaction: async (...a: Parameters<typeof withCourseLockedTransaction>) => {
        const n = state.calls;
        state.calls += 1;
        hooks.beforeAttempt?.(n);
        if (n < failures) throw busy();
        const value = await withCourseLockedTransaction(...a);
        hooks.afterSuccess?.();
        return value;
      },
    };
    return state;
  }

  it("4/8. five retries then success: the provider ran once, one strategy version, one CHARGE of the exact amount and only the contractual partial RELEASE", async () => {
    const f = await strategyJob("d11-a@example.com");
    const generate = vi.spyOn(mockAiProvider, "generate");
    const state = contention(5);
    expect(await pollOnce("worker-1")).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(state).toMatchObject({ calls: 6, sleeps: [500, 1_000, 2_000, 4_000, 8_000] });
    expect(jobOf(f.jobId).status).toBe("SUCCEEDED");
    expect(db.strategyVersions.filter((v) => v.courseId === f.courseId)).toHaveLength(1);
    await expectSettledOnce(f);
  });

  it("3/4/8. confirmed exhaustion: six attempts only, the provider ran once, the job FAILS, the reservation is released exactly once, nothing is charged or created", async () => {
    const f = await strategyJob("d11-b@example.com");
    const generate = vi.spyOn(mockAiProvider, "generate");
    const state = contention(99);
    expect(await pollOnce("worker-1")).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(state.calls).toBe(6);
    expect(state.sleeps).toHaveLength(5);
    expect(jobOf(f.jobId).status).toBe("FAILED");
    expect(db.strategyVersions.filter((v) => v.courseId === f.courseId)).toHaveLength(0);
    expect(ledger("CHARGE")).toBe(0);
    expect(ledger("RELEASE")).toBe(1);
  });

  it("5. ownership loss stops further attempts: a job recovered between attempts is not completed, charged or released again by the worker", async () => {
    const f = await strategyJob("d11-c@example.com");
    const state = contention(1, {
      beforeAttempt: (n) => {
        if (n === 1) jobOf(f.jobId).status = "FAILED"; // another actor (stale recovery) took the job after attempt 1 hit contention
      },
    });
    await pollOnce("worker-1");
    expect(state.calls).toBe(2); // attempt 2 ran the REAL transaction, found the ownership fence closed and ended the completion: no attempt 3
    expect(state.sleeps).toHaveLength(1);
    expect(db.strategyVersions).toHaveLength(0);
    expect(ledger("CHARGE")).toBe(0);
    expect(ledger("RELEASE")).toBe(0);
  });

  it("7/8. an ambiguous commit is never repeated: one attempt, one strategy version, one CHARGE and only the contractual partial RELEASE, the provider ran once", async () => {
    const f = await strategyJob("d11-d@example.com");
    const generate = vi.spyOn(mockAiProvider, "generate");
    const state = contention(0, {
      afterSuccess: () => {
        throw new Error("connection lost after commit");
      },
    });
    await pollOnce("worker-1");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(state.calls).toBe(1);
    expect(state.sleeps).toEqual([]);
    expect(jobOf(f.jobId).status).toBe("SUCCEEDED"); // the ownership-fenced failure path could not act on the committed job
    expect(db.strategyVersions.filter((v) => v.courseId === f.courseId)).toHaveLength(1);
    await expectSettledOnce(f); // settled exactly once: a lost acknowledgement never repeats the CHARGE or adds a failure RELEASE
  });

  it("6. a non-transient failure before the body is not retried: one attempt, the legacy failure path releases once", async () => {
    const f = await strategyJob("d11-e@example.com");
    const state = { calls: 0 };
    retryHook.deps = {
      sleep: async () => undefined,
      random: () => 0.5,
      lockedTransaction: async () => {
        state.calls += 1;
        throw new Error("unexpected database failure");
      },
    };
    await pollOnce("worker-1");
    expect(state.calls).toBe(1);
    expect(jobOf(f.jobId).status).toBe("FAILED");
    expect(ledger("RELEASE")).toBe(1);
    expect(ledger("CHARGE")).toBe(0);
  });
});
