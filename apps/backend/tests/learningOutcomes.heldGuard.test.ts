import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { HELD_JOB_CONFLICT_CODE, LEARNING_OUTCOMES_ACTIVE_STATUSES, assertNoLearningOutcomesHoldOrActive } from "../src/modules/generation/heldJobGuard";
import { aiProviders } from "../src/providers/ai/registry";

// UX-3C.5CD.R3.FIX1: the service-level cases below run the REAL createGenerationQuote / createGenerationJob (and so the real guard) on the in-memory fake database. Only the two Learning
// Outcomes checks that are NOT under test here (the frozen-base freshness check and the saved-draft snapshot builder) are replaced; the guard, replay, reservation and ledger code is real.
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});
vi.mock("../src/modules/canonicalBrief/learningOutcomes.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/modules/canonicalBrief/learningOutcomes.service")>()),
  buildLearningOutcomesInputSnapshot: async () => ({ baseVersionId: "V1", baseRevision: 1, analysedBasisId: "S1", inputSha256: "0".repeat(64), operation: "improve_clarity", scope: { kind: "all" }, outcomes: ["A", "B"] }),
  assertLearningOutcomesBaseCurrent: async () => undefined,
}));

/**
 * UX-3C.5CD.FIX2 (item 3). A new learning_outcomes_edit quote / acceptance is refused while a job of this stage is held (unreconciled reservation) or active. Pure stub transaction; no
 * database. Authored without execution (Vitest unavailable).
 */
const tx = (jobs: Array<{ courseId: string; stage: string; status: string }>) =>
  ({
    generationJob: {
      findFirst: async ({ where }: { where: { courseId: string; stage: string; status: string | { in: string[] } } }) =>
        jobs.find((j) => j.courseId === where.courseId && j.stage === where.stage && (typeof where.status === "string" ? j.status === where.status : where.status.in.includes(j.status))) ?? null,
    },
  }) as never;
const S = "learning_outcomes_edit";

describe("learning_outcomes_edit hold / active guard", () => {
  it("refuses a new request while a job of this course is in OPERATOR_HOLD (course-wide)", async () => {
    await expect(assertNoLearningOutcomesHoldOrActive(tx([{ courseId: "C1", stage: S, status: "OPERATOR_HOLD" }]), "C1", S)).rejects.toMatchObject({ status: 409, errorCode: HELD_JOB_CONFLICT_CODE });
  });
  it("refuses while a QUEUED or RUNNING job exists (no concurrent paid executions)", async () => {
    for (const status of ["QUEUED", "RUNNING"]) {
      await expect(assertNoLearningOutcomesHoldOrActive(tx([{ courseId: "C1", stage: S, status }]), "C1", S)).rejects.toMatchObject({ status: 409, errorCode: "ACTIVE_JOB_EXISTS" });
    }
  });
  it("allows a request when nothing is held or active, and never affects another course, another stage or terminal jobs", async () => {
    const jobs = [
      { courseId: "C2", stage: S, status: "OPERATOR_HOLD" },
      { courseId: "C1", stage: "script", status: "OPERATOR_HOLD" },
      { courseId: "C1", stage: S, status: "SUCCEEDED" },
      { courseId: "C1", stage: S, status: "FAILED" },
      { courseId: "C1", stage: S, status: "CANCELLED" },
    ];
    await expect(assertNoLearningOutcomesHoldOrActive(tx(jobs), "C1", S)).resolves.toBeUndefined();
  });
  it("is a no-op for every other stage", async () => {
    await expect(assertNoLearningOutcomesHoldOrActive(tx([{ courseId: "C1", stage: "script", status: "OPERATOR_HOLD" }]), "C1", "script")).resolves.toBeUndefined();
  });
});

describe("learning_outcomes_edit hold / active guard: every unresolved status (UX-3C.5CD.R3.FIX1)", () => {
  it("declares exactly the four active statuses and keeps OPERATOR_HOLD out of that set (it has its own code)", () => {
    expect([...LEARNING_OUTCOMES_ACTIVE_STATUSES]).toEqual(["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"]);
    expect(LEARNING_OUTCOMES_ACTIVE_STATUSES as readonly string[]).not.toContain("OPERATOR_HOLD");
  });
  it("refuses while a CANCEL_REQUESTED or PAUSED_FOR_CREDITS job exists, with the ACTIVE_JOB_EXISTS classification (not the held code)", async () => {
    for (const status of ["CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"]) {
      const err = await assertNoLearningOutcomesHoldOrActive(tx([{ courseId: "C1", stage: S, status }]), "C1", S).then(
        () => null,
        (e: unknown) => e as { status: number; errorCode: string },
      );
      expect(err, status).toMatchObject({ status: 409, errorCode: "ACTIVE_JOB_EXISTS" });
      expect(err?.errorCode).not.toBe(HELD_JOB_CONFLICT_CODE);
    }
  });
  it("OPERATOR_HOLD keeps precedence over an active job of the same course", async () => {
    const jobs = [
      { courseId: "C1", stage: S, status: "PAUSED_FOR_CREDITS" },
      { courseId: "C1", stage: S, status: "OPERATOR_HOLD" },
    ];
    await expect(assertNoLearningOutcomesHoldOrActive(tx(jobs), "C1", S)).rejects.toMatchObject({ status: 409, errorCode: HELD_JOB_CONFLICT_CODE });
  });
  it("the new statuses never affect another course, another stage or other stages' own guards", async () => {
    const jobs = [
      { courseId: "C2", stage: S, status: "CANCEL_REQUESTED" },
      { courseId: "C1", stage: "script", status: "PAUSED_FOR_CREDITS" },
    ];
    await expect(assertNoLearningOutcomesHoldOrActive(tx(jobs), "C1", S)).resolves.toBeUndefined();
    await expect(assertNoLearningOutcomesHoldOrActive(tx([{ courseId: "C1", stage: "script", status: "CANCEL_REQUESTED" }]), "C1", "script")).resolves.toBeUndefined();
  });
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { createGenerationJob, createGenerationQuote } = await import("../src/modules/generation/generation.service");

let seq = 0;
async function seedCourse() {
  const app = createApp();
  const email = `lo-active-${(seq += 1)}-${Math.random().toString(36).slice(2)}@example.com`;
  const auth = await signInAsMock(app, email);
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "LO active job" });
  const courseId = res.body.course.id as string;
  const workspaceId = db.courses.find((c) => c.id === courseId)!.workspaceId;
  const userId = db.users.find((u) => u.email === email)!.id;
  await grantCredits(workspaceId, 1000);
  return { workspaceId, userId, courseId };
}
const LO_INPUT = { baseVersionId: "V1", baseRevision: 1, operation: "improve_clarity", scope: { kind: "all" } };

describe.each(["CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"] as const)("service level: an earlier learning_outcomes_edit job in %s (fake-backed; PostgreSQL locking is covered by the opt-in suite)", (status) => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  it("refuses a new quote and a new acceptance, replays the original job, and creates no extra job, quote, reservation, ledger entry or provider call", async () => {
    const generate = Object.values(aiProviders).map((p) => vi.spyOn(p, "generate"));
    const w = await seedCourse();
    const q1 = await createGenerationQuote(w.workspaceId, w.courseId, S, LO_INPUT);
    const q2 = await createGenerationQuote(w.workspaceId, w.courseId, S, LO_INPUT); // a second quote taken BEFORE any job exists
    const job = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q1.id, idempotencyKey: "k1" });
    db.generationJobs.find((j) => j.id === job.id)!.status = status; // the earlier job is now in the unresolved status under test

    const snapshot = async () => JSON.stringify({ jobs: db.generationJobs, quotes: db.generationQuotes.length, ledger: db.creditLedgerEntries, balance: await getBalance(w.workspaceId) });
    const before = await snapshot();

    // 1. NEW quote: refused before anything is written.
    await expect(createGenerationQuote(w.workspaceId, w.courseId, S, LO_INPUT)).rejects.toMatchObject({ status: 409, errorCode: "ACTIVE_JOB_EXISTS" });
    // 2. ACCEPTANCE of an existing, unconsumed quote under a new key: refused before any reservation.
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q2.id, idempotencyKey: "k2" })).rejects.toMatchObject({ status: 409, errorCode: "ACTIVE_JOB_EXISTS" });
    // 3. Same key + same quote: the original job is replayed, nothing is reserved again.
    const replay = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q1.id, idempotencyKey: "k1" });
    expect(replay.id).toBe(job.id);

    expect(await snapshot()).toBe(before); // no new job, quote, RESERVE/ledger row or balance movement
    expect(db.generationJobs).toHaveLength(1);
    expect(db.creditLedgerEntries.filter((e) => e.type === "RESERVE")).toHaveLength(1);
    for (const spy of generate) expect(spy).not.toHaveBeenCalled(); // nothing here can reach a provider
  });

  it("the same key with a DIFFERENT quote is still the idempotency conflict, not the active-job refusal (replay precedence is unchanged)", async () => {
    const w = await seedCourse();
    const q1 = await createGenerationQuote(w.workspaceId, w.courseId, S, LO_INPUT);
    const q2 = await createGenerationQuote(w.workspaceId, w.courseId, S, LO_INPUT);
    const job = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q1.id, idempotencyKey: "k1" });
    db.generationJobs.find((j) => j.id === job.id)!.status = status;
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q2.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 409, errorCode: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(db.generationJobs).toHaveLength(1);
  });
});
