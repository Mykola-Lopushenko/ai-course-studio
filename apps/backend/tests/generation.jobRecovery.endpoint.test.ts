import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

/**
 * UX-3C.5CD.FIX1 (F5). GET /api/generation/courses/:courseId/jobs?stage=&limit=&quoteId= - the bounded, owner-scoped recovery read used to find the job a pending paid acceptance created.
 * Covers: the response schema, privacy (other workspace / other course), the stage requirement, `quoteId` exactness (never "the latest job"), the limit clamp, and a historical
 * learning-outcomes proposal read. Authored without execution (Vitest unavailable).
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { generationJobSchema } = await import("@ai-course-builder/shared");

async function createCourse(app: Express, auth: AuthedContext, title: string) {
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title });
  return res.body.course.id as string;
}
function seedJob(courseId: string, userId: string, n: number, stage = "learning_outcomes_edit", extra: Record<string, unknown> = {}) {
  db.generationJobs.push({
    id: `job-${courseId}-${n}`,
    courseId,
    userId,
    stage,
    status: "SUCCEEDED",
    attempt: 1,
    quoteId: `quote-${courseId}-${n}`,
    idempotencyKey: `key-${n}`,
    errorCode: null,
    errorMessage: null,
    externalRef: null,
    claimedAt: null,
    lockedBy: null,
    actualCreditsUsed: 1,
    startedAt: null,
    completedAt: new Date(2026, 0, n),
    createdAt: new Date(2026, 0, n),
    inputSnapshot: null,
    provider: "mock",
    ...extra,
  } as never);
}
const get = (app: Express, auth: AuthedContext, url: string) => request(app).get(url).set("Cookie", auth.cookieHeader);

describe("recovery read: GET /api/generation/courses/:courseId/jobs", () => {
  let app: Express;
  let auth: AuthedContext;
  let courseId: string;
  let userId: string;

  beforeEach(async () => {
    resetFakeDb();
    app = createApp();
    auth = await signInAsMock(app, "recovery-read@example.com");
    courseId = await createCourse(app, auth, "Recovery");
    userId = db.users.find((u) => u.email === "recovery-read@example.com")!.id;
  });

  it("requires a stage", async () => {
    expect((await get(app, auth, `/api/generation/courses/${courseId}/jobs`)).status).toBe(400);
  });

  it("returns schema-valid jobs, newest first, scoped to the stage", async () => {
    for (const n of [1, 2, 3]) seedJob(courseId, userId, n);
    seedJob(courseId, userId, 4, "script");
    const res = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit`);
    expect(res.status).toBe(200);
    expect(res.body.jobs.map((j: { id: string }) => j.id)).toEqual([`job-${courseId}-3`, `job-${courseId}-2`, `job-${courseId}-1`]);
    for (const j of res.body.jobs) expect(generationJobSchema.safeParse(j).success).toBe(true);
  });

  it("exposes no internal evidence (no inputSnapshot, owner lock or provider fields)", async () => {
    seedJob(courseId, userId, 1);
    const res = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit`);
    const keys = Object.keys(res.body.jobs[0]);
    for (const forbidden of ["inputSnapshot", "lockedBy", "claimedAt", "externalRef", "provider", "resultPayloadJson", "usageMetadataJson"]) expect(keys).not.toContain(forbidden);
  });

  it("quoteId selects exactly the job accepted from that quote, never the latest", async () => {
    for (const n of [1, 2, 3]) seedJob(courseId, userId, n);
    const res = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit&quoteId=quote-${courseId}-1`);
    expect(res.status).toBe(200);
    expect(res.body.jobs).toHaveLength(1);
    expect(res.body.jobs[0].id).toBe(`job-${courseId}-1`);
    expect(res.body.jobs[0].quoteId).toBe(`quote-${courseId}-1`);
    const none = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit&quoteId=unknown-quote`);
    expect(none.body.jobs).toEqual([]);
  });

  it("a quote of another stage never matches (stage scoped)", async () => {
    seedJob(courseId, userId, 1, "script");
    const res = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit&quoteId=quote-${courseId}-1`);
    expect(res.body.jobs).toEqual([]);
  });

  it("clamps the page size to 20 and treats a bad limit as the default", async () => {
    for (let n = 1; n <= 25; n += 1) seedJob(courseId, userId, n);
    expect((await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit&limit=500`)).body.jobs).toHaveLength(20);
    expect((await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit&limit=abc`)).body.jobs).toHaveLength(10);
    expect((await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit&limit=0`)).body.jobs.length).toBeLessThanOrEqual(10);
  });

  it("another workspace cannot read this course's jobs (404, nothing leaked)", async () => {
    seedJob(courseId, userId, 1);
    const other = await signInAsMock(app, "recovery-other@example.com");
    const res = await get(app, other, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(`job-${courseId}-1`);
  });

  it("another USER's job (even in the same course and by the same quote id) is never returned", async () => {
    seedJob(courseId, "someone-else", 1);
    const byQuote = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit&quoteId=quote-${courseId}-1`);
    expect(byQuote.body.jobs).toEqual([]);
    const all = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit`);
    expect(all.body.jobs).toEqual([]);
  });

  it("another course of the same user never leaks into this course's list", async () => {
    const second = await createCourse(app, auth, "Second");
    seedJob(second, userId, 1);
    const res = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit`);
    expect(res.body.jobs).toEqual([]);
  });

  it("an archived course stays readable (history)", async () => {
    seedJob(courseId, userId, 1);
    const course = db.courses.find((c) => c.id === courseId)!;
    Object.assign(course, { archivedAt: new Date(), status: "ARCHIVED" });
    expect((await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit`)).status).toBe(200);
  });

  it("an unauthenticated request is refused", async () => {
    expect((await request(app).get(`/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit`)).status).toBe(401);
  });

  it("a historical job without a stored proposal reads as no proposal (never a fabricated one)", async () => {
    seedJob(courseId, userId, 1);
    const res = await get(app, auth, `/api/generation/courses/${courseId}/jobs?stage=learning_outcomes_edit`);
    expect(res.body.jobs[0].learningOutcomesProposal ?? null).toBeNull();
  });
});
