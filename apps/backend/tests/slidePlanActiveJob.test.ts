import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

/**
 * A4-M1-D2. HTTP tests for the read-only `GET /api/courses/:courseId/lessons/:lessonId/slide-plans/active-job` recovery endpoint.
 * The REAL app (createApp) runs with the REAL session, cookie, auth and error-handler middleware and the REAL controller/service;
 * only the database is the project's shared fake Prisma, with a `generationJob.findMany` that honours the exact filter the service
 * sends (course, stage, target, status set, newest first, take) and counts every write attempt. The D6 partial unique index itself is
 * a PostgreSQL feature and is covered by the opt-in PostgreSQL suites, not here. Synthetic fixtures only.
 */
const spy = vi.hoisted(() => ({
  findManyArgs: [] as Record<string, unknown>[],
  writes: 0,
}));

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  const f = fake.prisma as unknown as Record<string, Record<string, unknown>>;
  const countWrites = (table: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(table).map(([name, fn]) => [
        name,
        typeof fn === "function" && /^(create|update|updateMany|delete|deleteMany|upsert)$/.test(name)
          ? (...a: unknown[]) => {
              spy.writes += 1;
              return (fn as (...x: unknown[]) => unknown)(...a);
            }
          : fn,
      ]),
    );
  const composite: Record<string, unknown> = {
    ...f,
    generationJob: {
      ...countWrites(f.generationJob),
      findMany: async (a: {
        where: Record<string, unknown> & { status: { in: string[] } };
        orderBy?: { createdAt?: "asc" | "desc" };
        take?: number;
      }) => {
        spy.findManyArgs.push(a as never);
        const rows = fake.db.generationJobs.filter((j) => {
          const r = j as unknown as Record<string, unknown>;
          return (
            r.courseId === a.where.courseId &&
            r.stage === a.where.stage &&
            r.targetType === a.where.targetType &&
            r.targetId === a.where.targetId &&
            a.where.status.in.includes(r.status as string)
          );
        });
        rows.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
        return a.take ? rows.slice(0, a.take) : rows;
      },
    },
    creditLedgerEntry: f.creditLedgerEntry ? countWrites(f.creditLedgerEntry) : undefined,
  };
  return { prisma: composite };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");

interface World {
  app: Express;
  alice: AuthedContext;
  bob: AuthedContext;
  courseId: string;
  otherCourseId: string;
  lessonId: string;
  otherLessonId: string;
  base: (course?: string, lesson?: string) => string;
}

async function world(): Promise<World> {
  resetFakeDb();
  spy.findManyArgs.length = 0;
  spy.writes = 0;
  const app = createApp();
  const alice = await signInAsMock(app, "alice@example.test", "Alice");
  const bob = await signInAsMock(app, "bob@example.test", "Bob");
  const mk = async (title: string) =>
    (
      await request(app)
        .post("/api/courses")
        .set("Cookie", alice.cookieHeader)
        .set("X-CSRF-Token", alice.csrfToken)
        .send({ title })
    ).body.course.id as string;
  const courseId = await mk("Active job A");
  const otherCourseId = await mk("Active job B");
  const lesson = (id: string, course: string) =>
    db.lessons.push({
      id,
      courseId: course,
      moduleId: "m1",
      order: 1,
      title: id,
      approvedScriptVersionId: null,
      approvedSlidePlanVersionId: null,
      lastSlidePlanVersionNumber: 0,
    } as never);
  lesson("lesson-1", courseId);
  lesson("lesson-2", courseId);
  lesson("lesson-b1", otherCourseId);
  return {
    app,
    alice,
    bob,
    courseId,
    otherCourseId,
    lessonId: "lesson-1",
    otherLessonId: "lesson-2",
    base: (course = courseId, lesson = "lesson-1") =>
      `/api/courses/${course}/lessons/${lesson}/slide-plans/active-job`,
  };
}

let seq = 0;
function job(w: World, over: Record<string, unknown> = {}) {
  seq += 1;
  const row = {
    id: `job-${seq}`,
    courseId: w.courseId,
    userId: "u1",
    stage: "slide_plan",
    targetType: "Lesson",
    targetId: w.lessonId,
    inputSnapshot: { secret: "SNAPSHOT-MUST-NOT-LEAK", ceilingMicroUsd: 123 },
    promptVersionId: "prompt-internal",
    provider: "anthropic-internal",
    model: "model-internal",
    status: "QUEUED",
    attempt: 1,
    quoteId: `quote-${seq}`,
    idempotencyKey: `idem-${seq}`,
    errorCode: null,
    errorMessage: null,
    externalRef: "ext-internal",
    claimedAt: null,
    lockedBy: "worker-internal",
    actualCreditsUsed: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1) + seq * 1000),
    ...over,
  };
  db.generationJobs.push(row as never);
  return row;
}
const get = (w: World, path: string, as: AuthedContext | null = w.alice) => {
  const r = request(w.app).get(path);
  return as ? r.set("Cookie", as.cookieHeader) : r;
};
const snapshot = () =>
  JSON.stringify([db.generationJobs, db.workspaces, db.creditLedgerEntries, db.workspaceCreditBalances]);

let w: World;
beforeEach(async () => {
  w = await world();
});

describe("GET .../slide-plans/active-job (A4-M1-D2)", () => {
  it("returns the lesson's active job for QUEUED, RUNNING and CANCEL_REQUESTED, and nothing for terminal jobs", async () => {
    for (const [status, wire] of [
      ["QUEUED", "queued"],
      ["RUNNING", "running"],
      ["CANCEL_REQUESTED", "cancel_requested"],
    ] as const) {
      db.generationJobs.length = 0;
      const row = job(w, { status });
      const res = await get(w, w.base());
      expect(res.status).toBe(200);
      expect(res.body.job).toMatchObject({ id: row.id, courseId: w.courseId, stage: "slide_plan", status: wire });
    }
    for (const status of ["SUCCEEDED", "FAILED", "FAILED_VALIDATION", "CANCELLED"]) {
      db.generationJobs.length = 0;
      job(w, { status });
      const res = await get(w, w.base());
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ job: null });
    }
  });

  it("answers an explicit null when the lesson has no job at all, and never confuses the literal segment with a plan id", async () => {
    const res = await get(w, w.base());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ job: null });
  });

  it("excludes jobs of other lessons, other courses and other stages", async () => {
    job(w, { targetId: w.otherLessonId }); // other lesson, same course
    job(w, { courseId: w.otherCourseId, targetId: "lesson-b1" }); // other course
    job(w, { stage: "script" }); // other stage, same lesson
    job(w, { targetType: "Other" }); // other target type
    const none = await get(w, w.base());
    expect(none.body).toEqual({ job: null });

    const mine = job(w);
    const res = await get(w, w.base());
    expect(res.body.job.id).toBe(mine.id);
    // The other lesson's own lookup sees only its own job.
    const other = await get(w, w.base(w.courseId, w.otherLessonId));
    expect(other.body.job.targetId).toBeUndefined();
    expect(other.body.job.id).not.toBe(mine.id);
  });

  it("returns only the sanitized wire job: no snapshot, provider, model, worker or external reference", async () => {
    job(w, { status: "RUNNING" });
    const res = await get(w, w.base());
    expect(Object.keys(res.body)).toEqual(["job"]);
    const text = JSON.stringify(res.body);
    for (const leak of [
      "SNAPSHOT-MUST-NOT-LEAK",
      "inputSnapshot",
      "ceilingMicroUsd",
      "provider",
      "model-internal",
      "worker-internal",
      "ext-internal",
      "prompt-internal",
      "targetId",
      "targetType",
    ])
      expect(text).not.toContain(leak);
    expect(res.body.job).toMatchObject({ status: "running", attempt: 1, errorCode: null, actualCreditsUsed: null });
  });

  it("scopes the database query to the course, stage, lesson target and active statuses, reading at most two rows", async () => {
    await get(w, w.base());
    expect(spy.findManyArgs).toHaveLength(1);
    const a = spy.findManyArgs[0] as { where: Record<string, unknown>; take: number };
    expect(a.where).toMatchObject({
      courseId: w.courseId,
      stage: "slide_plan",
      targetType: "Lesson",
      targetId: w.lessonId,
    });
    expect((a.where.status as { in: string[] }).in.sort()).toEqual(
      ["CANCEL_REQUESTED", "PAUSED_FOR_CREDITS", "QUEUED", "RUNNING"].sort(),
    );
    expect(a.take).toBe(2);
  });

  it("refuses to pick arbitrarily if the one-active-job invariant is ever broken", async () => {
    job(w, { status: "QUEUED" });
    job(w, { status: "RUNNING" });
    const res = await get(w, w.base());
    expect(res.status).toBe(500);
    expect(res.body.job).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/job-\d|quote-\d|SNAPSHOT/);
  });

  it("rejects unauthenticated access, another user's course, an unknown course and a mismatched course/lesson pair", async () => {
    job(w, { status: "RUNNING" });
    expect((await get(w, w.base(), null)).status).toBe(401);
    for (const res of [
      await get(w, w.base(), w.bob), // someone else's course
      await get(w, w.base("no-such-course")),
      await get(w, w.base(w.courseId, "no-such-lesson")),
      await get(w, w.base(w.otherCourseId, w.lessonId)), // lesson belongs to a different course
      await get(w, w.base(w.courseId, "lesson-b1")), // other course's lesson under this course
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.job).toBeUndefined();
    }
    // Existence of the job is never confirmed to a non-owner.
    expect(JSON.stringify((await get(w, w.base(), w.bob)).body)).not.toContain("job-");
  });

  it("is strictly read-only: no job, credit, ledger or database write, and repeated reads change nothing", async () => {
    job(w, { status: "RUNNING" });
    const before = snapshot();
    for (let i = 0; i < 3; i += 1) expect((await get(w, w.base())).status).toBe(200);
    expect(snapshot()).toBe(before);
    expect(spy.writes).toBe(0);
    // A terminal-looking, stale-looking job is not recovered, expired or cancelled by being read.
    db.generationJobs.length = 0;
    job(w, { status: "RUNNING", claimedAt: new Date(0), lockedBy: "dead-worker" });
    const stale = snapshot();
    await get(w, w.base());
    expect(snapshot()).toBe(stale);
    expect(spy.writes).toBe(0);
  });

  it("does not accept writes on the route (no POST/PUT/DELETE handler)", async () => {
    const res = await request(w.app)
      .post(w.base())
      .set("Cookie", w.alice.cookieHeader)
      .set("X-CSRF-Token", w.alice.csrfToken)
      .send({});
    // The development fixture creation route is mounted at the lesson base only; this path is not a creation or mutation route.
    expect([404, 405]).toContain(res.status);
    expect(spy.writes).toBe(0);
  });
});
