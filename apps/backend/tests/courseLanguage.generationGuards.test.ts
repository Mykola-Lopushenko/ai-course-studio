import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { createGenerationJob, createGenerationQuote } = await import("../src/modules/generation/generation.service");
const { assertCourseLanguageSupported } = await import("../src/modules/generation/creationGuards");

/**
 * UX-3C.5CD.R5.FIX2 (English only). A course STORED in another language cannot start NEW paid generation: the quote and the acceptance are refused with 409
 * COURSE_LANGUAGE_UNSUPPORTED BEFORE any quote row, job, reservation or ledger entry is written, while an already accepted job still replays (existing queued-job compatibility).
 * Fake-backed: proves order, error contract and financial non-interference, not PostgreSQL locking. PREPARED, NOT RUN by the implementer.
 */
const STAGE = "generic_infra_test_stage";
let seq = 0;

async function seed(language: string) {
  const app = createApp();
  const email = `lang-${(seq += 1)}-${Math.random().toString(36).slice(2)}@example.com`;
  const auth = await signInAsMock(app, email);
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "Language guard" });
  const courseId = res.body.course.id as string;
  const course = db.courses.find((c) => c.id === courseId)!;
  expect(course.language).toBe("en"); // a new course is English by default
  course.language = language; // historical data: stored directly, as legacy rows are
  const workspaceId = course.workspaceId;
  const userId = db.users.find((u) => u.email === email)!.id;
  await grantCredits(workspaceId, 1000);
  return { workspaceId, userId, courseId };
}
function quoteRow(w: { workspaceId: string; courseId: string }) {
  return prisma.generationQuote.create({
    data: { workspaceId: w.workspaceId, courseId: w.courseId, stage: STAGE, estimatedCredits: 100, costDriversJson: { model: "flat-rate-v0", baseCredits: 100 }, expiresAt: new Date(Date.now() + 3_600_000) },
  });
}
const financial = async (workspaceId: string) => JSON.stringify({ jobs: db.generationJobs, ledger: db.creditLedgerEntries, balance: await getBalance(workspaceId) });

beforeEach(() => {
  resetFakeDb();
  vi.restoreAllMocks();
});

describe("non-English courses are refused before any financial side effect", () => {
  it.each(["es", "Spanish", "fr"])("job acceptance for a %s course: 409, no job, no reservation, no ledger row, balance unchanged", async (language) => {
    const w = await seed(language);
    const q = await quoteRow(w);
    const before = await financial(w.workspaceId);
    await expect(createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 409, errorCode: "COURSE_LANGUAGE_UNSUPPORTED" });
    expect(await financial(w.workspaceId)).toBe(before);
    expect(db.generationJobs).toHaveLength(0);
  });

  it("quote creation for a non-English course: 409 and no quote row is written", async () => {
    const w = await seed("es");
    const quotes = db.generationQuotes.length;
    await expect(createGenerationQuote(w.workspaceId, w.courseId, STAGE)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_LANGUAGE_UNSUPPORTED" });
    expect(db.generationQuotes).toHaveLength(quotes);
  });

  it("English spellings still work end to end (en, English)", async () => {
    for (const language of ["en", "English"]) {
      resetFakeDb();
      const w = await seed(language);
      const q = await quoteRow(w);
      const job = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" });
      expect(job.courseId).toBe(w.courseId);
      expect(db.generationJobs).toHaveLength(1);
    }
  });
});

describe("existing accepted jobs are not touched", () => {
  it("a same-key replay of a job accepted while the course was English still returns it after the stored language is another one; nothing new is written", async () => {
    const w = await seed("en");
    const q = await quoteRow(w);
    const first = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" });
    db.courses.find((c) => c.id === w.courseId)!.language = "es";
    const before = await financial(w.workspaceId);
    const again = await createGenerationJob(w.workspaceId, w.userId, w.courseId, { quoteId: q.id, idempotencyKey: "k1" });
    expect(again.id).toBe(first.id);
    expect(await financial(w.workspaceId)).toBe(before);
  });
});

describe("assertCourseLanguageSupported lives in the shared creation guards (used by the generic AND the slide_plan paths)", () => {
  it("blocks only an explicit non-English string", () => {
    expect(() => assertCourseLanguageSupported({ language: "es" })).toThrow();
    for (const language of ["en", "English", undefined, null]) expect(() => assertCourseLanguageSupported({ language })).not.toThrow();
  });
});
