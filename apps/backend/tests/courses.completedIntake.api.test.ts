import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma: fakePrisma } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { completedIntakeResponseSchema, courseDetailSchema } = await import("@ai-course-builder/shared");

/**
 * UX-3C.5A.3 API tests (supertest + fake-prisma). PREPARED, NOT RUN by the implementer.
 * Covers PUT /api/courses/:id/intake/completed, the additive GET metadata and the compatibility of the legacy writers that now take the Course lock.
 */

type Auth = Awaited<ReturnType<typeof signInAsMock>>;
const authed = (r: request.Test, a: Auth) => r.set("Cookie", a.cookieHeader).set("X-CSRF-Token", a.csrfToken);

async function createCompletedCourse(app: Express, auth: Auth, title = "API Course"): Promise<string> {
  const created = await authed(request(app).post("/api/courses"), auth).send({ title });
  const courseId = created.body.course.id as string;
  const patch = await authed(request(app).patch(`/api/courses/${courseId}/intake`), auth).send({
    estimatedLengthHours: 10,
    destinationPlatform: "udemy",
    targetAudience: "Beginner developers",
    description: "A friendly introduction.",
    intakeDraft: {
      audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["Understand the basics"] },
      styleAndConstraints: { teachingStyle: "Conversational" },
    },
  });
  expect(patch.status).toBe(200);
  const complete = await authed(request(app).post(`/api/courses/${courseId}/intake/complete`), auth).send({});
  expect(complete.status).toBe(200);
  return courseId;
}

interface DetailLike {
  title: string;
  language: string;
  format: string | null;
  description: string | null;
  targetAudience: string | null;
  estimatedLengthHours: number;
  destinationPlatform: string;
  intakeDraft: { audienceAndGoals: { audienceExpertiseLevel: string; learningOutcomes: string[] }; styleAndConstraints: { teachingStyle: string } };
  intake: { syncState: string; revision: string | null; snapshot: { version: number; createdAt: string } | null } | null;
}
async function getDetail(app: Express, auth: Auth, courseId: string): Promise<DetailLike> {
  const res = await request(app).get(`/api/courses/${courseId}`).set("Cookie", auth.cookieHeader);
  expect(res.status).toBe(200);
  return res.body.course as DetailLike;
}
function stateFrom(c: DetailLike, mutate?: (s: Record<string, Record<string, unknown>>) => void) {
  const s: Record<string, Record<string, unknown>> = {
    basics: {
      title: c.title,
      language: c.language,
      estimatedLengthHours: c.estimatedLengthHours,
      destinationPlatform: c.destinationPlatform,
      destinationPlatformOther: null,
      format: c.format,
      description: c.description,
    },
    audienceAndGoals: {
      targetAudience: c.targetAudience,
      audienceExpertiseLevel: c.intakeDraft.audienceAndGoals.audienceExpertiseLevel,
      learningOutcomes: c.intakeDraft.audienceAndGoals.learningOutcomes,
      commercialGoal: null,
    },
    styleAndConstraints: { teachingStyle: c.intakeDraft.styleAndConstraints.teachingStyle, constraints: null, prohibitedContent: null, knownCompetitors: [], userInstructions: null },
    researchAndSources: { includeMarketResearch: null, sourceLinks: [], sourceNotes: null },
  };
  mutate?.(s);
  return s;
}
const put = (app: Express, auth: Auth, courseId: string, body: unknown) => authed(request(app).put(`/api/courses/${courseId}/intake/completed`), auth).send(body as object);

describe("PUT /api/courses/:id/intake/completed", () => {
  let app: Express;
  let auth: Auth;
  let courseId: string;
  beforeEach(async () => {
    resetFakeDb();
    app = createApp();
    auth = await signInAsMock(app, "owner@example.com");
    courseId = await createCompletedCourse(app, auth);
  });
  afterEach(() => vi.restoreAllMocks());

  it("requires authentication and CSRF", async () => {
    const detail = await getDetail(app, auth, courseId);
    const body = { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail) };
    const anon = await request(app).put(`/api/courses/${courseId}/intake/completed`).send(body);
    expect(anon.status).toBe(401);
    const noCsrf = await request(app).put(`/api/courses/${courseId}/intake/completed`).set("Cookie", auth.cookieHeader).send(body);
    expect(noCsrf.status).toBe(403);
    expect(db.courseBriefVersions).toHaveLength(1);
  });

  it("does not expose another user's course (404) and 404s for a missing course", async () => {
    const detail = await getDetail(app, auth, courseId);
    const stranger = await signInAsMock(app, "stranger@example.com");
    const body = { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail) };
    expect((await put(app, stranger, courseId, body)).status).toBe(404);
    expect((await put(app, auth, "does-not-exist", body)).status).toBe(404);
    expect(db.courseBriefVersions).toHaveLength(1);
  });

  it.each([
    ["an empty body", {}],
    ["a missing state", { baseRevision: `v1.-.${"a".repeat(64)}`, mode: "save" }],
    ["a malformed revision", { baseRevision: "nope", mode: "save", state: {} }],
    ["an unknown mode", { baseRevision: `v1.-.${"a".repeat(64)}`, mode: "merge", state: {} }],
  ])("returns 400 for %s and writes nothing", async (_name, body) => {
    const res = await put(app, auth, courseId, body);
    expect(res.status).toBe(400);
    expect(db.courseBriefVersions).toHaveLength(1);
  });

  it("returns 400 for an invalid state, an unknown key and an over-long revision", async () => {
    const detail = await getDetail(app, auth, courseId);
    const revision = detail.intake!.revision;
    const emptyTitle = await put(app, auth, courseId, { baseRevision: revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "  ")) });
    expect(emptyTitle.status).toBe(400);
    const unknownKey = await put(app, auth, courseId, { baseRevision: revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.surprise = 1)) });
    expect(unknownKey.status).toBe(400);
    const tooLong = await put(app, auth, courseId, { baseRevision: `v1.${"s".repeat(64)}.${"a".repeat(64)}${"0".repeat(40)}`, mode: "save", state: stateFrom(detail) });
    expect(tooLong.status).toBe(400);
    const extra = await put(app, auth, courseId, { baseRevision: revision, mode: "save", state: stateFrom(detail), extra: true });
    expect(extra.status).toBe(400);
  });

  it("saves a meaningful change: 200 saved, a response schema-valid body, and a GET that agrees with it", async () => {
    const detail = await getDetail(app, auth, courseId);
    const res = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "Renamed")) });
    expect(res.status).toBe(200);
    expect(completedIntakeResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.outcome).toBe("saved");
    expect(res.body.course.title).toBe("Renamed");
    expect(res.body.intake.snapshot.version).toBe(2);
    expect(db.courseBriefVersions).toHaveLength(2);
    const after = await getDetail(app, auth, courseId);
    expect(after.title).toBe("Renamed");
    expect(after.intake).toEqual(res.body.intake);
  });

  it("returns unchanged (and writes nothing) for an identical state", async () => {
    const detail = await getDetail(app, auth, courseId);
    const res = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail) });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("unchanged");
    expect(res.body.intake.revision).toBe(detail.intake!.revision);
    expect(db.courseBriefVersions).toHaveLength(1);
  });

  it("maps a stale revision and an unsupported revision to 409 INTAKE_REVISION_CONFLICT with the standard error body", async () => {
    const detail = await getDetail(app, auth, courseId);
    const ok = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "First")) });
    expect(ok.status).toBe(200);
    const stale = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "Second")) });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: { message: expect.any(String), code: "INTAKE_REVISION_CONFLICT" } });
    const unsupported = await put(app, auth, courseId, { baseRevision: `v2.snap.${"a".repeat(64)}`, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "First")) });
    expect(unsupported.status).toBe(409);
    expect(unsupported.body.error.code).toBe("INTAKE_REVISION_CONFLICT");
    expect(db.courseBriefVersions).toHaveLength(2);
  });

  it("ambiguous-acknowledgement retry: the same request after it committed returns 200 unchanged", async () => {
    const detail = await getDetail(app, auth, courseId);
    const body = { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "Once")) };
    expect((await put(app, auth, courseId, body)).body.outcome).toBe("saved");
    const retry = await put(app, auth, courseId, body);
    expect(retry.status).toBe(200);
    expect(retry.body.outcome).toBe("unchanged");
    expect(db.courseBriefVersions).toHaveLength(2);
  });

  it("reconcile while in sync -> 409 INTAKE_NOT_DIVERGED", async () => {
    const detail = await getDetail(app, auth, courseId);
    const res = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "reconcile", state: stateFrom(detail) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("INTAKE_NOT_DIVERGED");
  });

  it("historical divergence: GET reports diverged, an ordinary save needs reconciliation, an explicit reconcile succeeds", async () => {
    // A6: the legacy PATCH can no longer create divergence on a completed course, so the historical inconsistent record is seeded directly.
    db.courses.find((c) => c.id === courseId)!.title = "Changed by historical data";
    const detail = await getDetail(app, auth, courseId);
    expect(detail.intake!.syncState).toBe("diverged");

    const ordinary = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "X")) });
    expect(ordinary.status).toBe(409);
    expect(ordinary.body.error.code).toBe("INTAKE_RECONCILIATION_REQUIRED");

    const reconciled = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "reconcile", state: stateFrom(detail) });
    expect(reconciled.status).toBe(200);
    expect(reconciled.body.outcome).toBe("reconciled");
    expect(reconciled.body.course.title).toBe("Changed by historical data");
    expect(db.courseBriefVersions).toHaveLength(2);
    expect((await getDetail(app, auth, courseId)).intake!.syncState).toBe("in_sync");
  });

  it("an archived course must be restored first (409 COURSE_ARCHIVED); after restore the save works", async () => {
    const detail = await getDetail(app, auth, courseId);
    await authed(request(app).post(`/api/courses/${courseId}/archive`), auth);
    const blocked = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "Y")) });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("COURSE_ARCHIVED");
    const restored = await authed(request(app).post(`/api/courses/${courseId}/restore`), auth);
    expect(restored.body.course.status).toBe("in_progress");
    const detail2 = await getDetail(app, auth, courseId);
    expect(detail2.intake!.syncState).toBe("in_sync");
    const ok = await put(app, auth, courseId, { baseRevision: detail2.intake!.revision, mode: "save", state: stateFrom(detail2, (s) => void (s.basics!.title = "Y")) });
    expect(ok.status).toBe(200);
  });

  it("an incomplete course -> 409 INTAKE_NOT_COMPLETED, and its GET metadata is null", async () => {
    const created = await authed(request(app).post("/api/courses"), auth).send({ title: "Draft only" });
    const draftId = created.body.course.id as string;
    const detail = await getDetail(app, auth, courseId);
    const res = await put(app, auth, draftId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("INTAKE_NOT_COMPLETED");
    const get = await request(app).get(`/api/courses/${draftId}`).set("Cookie", auth.cookieHeader);
    expect(get.body.course.intake).toBeNull();
  });

  it("unreadable live data: GET reports live_unreadable with a null revision, readable fields are preserved, and PUT is rejected without repair", async () => {
    const detailBefore = await getDetail(app, auth, courseId);
    db.courses.find((c) => c.id === courseId)!.intakeDraft = { audienceAndGoals: { learningOutcomes: "oops" } };
    const detail = await getDetail(app, auth, courseId);
    expect(detail.intake).toMatchObject({ syncState: "live_unreadable", revision: null });
    expect(detail.title).toBe(detailBefore.title);
    const image = JSON.stringify(db.courses);
    for (const mode of ["save", "reconcile"]) {
      const res = await put(app, auth, courseId, { baseRevision: detailBefore.intake!.revision, mode, state: stateFrom(detailBefore) });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("INTAKE_LIVE_DATA_MALFORMED");
    }
    expect(JSON.stringify(db.courses)).toBe(image);
  });

  it("accepts a large (~1 MB) completed intake payload: the global 35 MB JSON limit is not a constraint and no list cap is introduced", async () => {
    const detail = await getDetail(app, auth, courseId);
    const outcomes = Array.from({ length: 500 }, (_, i) => `${i}-${"x".repeat(2000)}`);
    const res = await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.audienceAndGoals!.learningOutcomes = outcomes)) });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("saved");
  });

  it("issues no generation, quote, credit or provider side effect", async () => {
    const detail = await getDetail(app, auth, courseId);
    const before = JSON.stringify({ q: db.generationQuotes, j: db.generationJobs });
    await put(app, auth, courseId, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.title = "No side effects")) });
    expect(JSON.stringify({ q: db.generationQuotes, j: db.generationJobs })).toBe(before);
  });
});

describe("GET /api/courses/:id intake metadata and existing consumers", () => {
  beforeEach(() => resetFakeDb());
  afterEach(() => vi.restoreAllMocks());

  it("completed course: additive intake metadata, every existing field preserved, existing response schema still valid", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "meta@example.com");
    const courseId = await createCompletedCourse(app, auth);
    const res = await request(app).get(`/api/courses/${courseId}`).set("Cookie", auth.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.body.course.intake).toMatchObject({ syncState: "in_sync", snapshot: { version: 1 } });
    expect(res.body.course.intake.revision).toMatch(/^v1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    expect(courseDetailSchema.safeParse(res.body.course).success).toBe(true);
    for (const key of ["id", "workspaceId", "title", "status", "language", "format", "currentStage", "description", "targetAudience", "estimatedLengthHours", "destinationPlatform", "intakeDraft", "intakeCompletedAt", "archivedAt", "createdAt", "updatedAt"]) {
      expect(res.body.course).toHaveProperty(key);
    }
  });

  it("incomplete course: intake is null; the list response is unchanged (no intake field)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "incomplete@example.com");
    const created = await authed(request(app).post("/api/courses"), auth).send({ title: "Only a title" });
    const id = created.body.course.id as string;
    const res = await request(app).get(`/api/courses/${id}`).set("Cookie", auth.cookieHeader);
    expect(res.body.course.intake).toBeNull();
    const list = await request(app).get("/api/courses").set("Cookie", auth.cookieHeader);
    expect(list.body.courses[0]).not.toHaveProperty("intake");
    expect(list.body.courses[0]).not.toHaveProperty("intakeDraft");
  });

  it("another user's course is still 404", async () => {
    const app = createApp();
    const owner = await signInAsMock(app, "o@example.com");
    const stranger = await signInAsMock(app, "s@example.com");
    const id = await createCompletedCourse(app, owner);
    expect((await request(app).get(`/api/courses/${id}`).set("Cookie", stranger.cookieHeader)).status).toBe(404);
  });
});

describe("legacy writers: compatibility and the Course lock", () => {
  beforeEach(() => resetFakeDb());
  afterEach(() => vi.restoreAllMocks());

  it("legacy responses keep their shape (no intake field); PATCH is refused for a COMPLETED course and an equivalent completion is a no-op replay", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "legacy@example.com");
    const courseId = await createCompletedCourse(app, auth);
    const patch = await authed(request(app).patch(`/api/courses/${courseId}/intake`), auth).send({ description: "Edited through the legacy endpoint" });
    expect(patch.status).toBe(409);
    expect(patch.body.error.code).toBe("INTAKE_ALREADY_COMPLETED");
    const again = await authed(request(app).post(`/api/courses/${courseId}/intake/complete`), auth).send({});
    expect(again.status).toBe(200);
    expect(again.body.course).not.toHaveProperty("intake");
    expect(db.courseBriefVersions.map((v) => v.version).sort()).toEqual([1]);
    expect(again.body.course.status).toBe("in_progress");
  });

  it("legacy PATCH keeps its per-section merge semantics", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "merge2@example.com");
    const created = await authed(request(app).post("/api/courses"), auth).send({ title: "Merge" });
    const id = created.body.course.id as string;
    await authed(request(app).patch(`/api/courses/${id}/intake`), auth).send({ intakeDraft: { researchAndSources: { sourceNotes: "N" } } });
    const second = await authed(request(app).patch(`/api/courses/${id}/intake`), auth).send({ intakeDraft: { styleAndConstraints: { teachingStyle: "S" } } });
    expect(second.body.course.intakeDraft.researchAndSources.sourceNotes).toBe("N");
    expect(second.body.course.intakeDraft.styleAndConstraints.teachingStyle).toBe("S");
  });

  it("an invalid legacy completion still creates no CourseBriefVersion and still returns 400 (the transaction rolls back)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "invalid@example.com");
    const created = await authed(request(app).post("/api/courses"), auth).send({ title: "Incomplete" });
    const id = created.body.course.id as string;
    const res = await authed(request(app).post(`/api/courses/${id}/intake/complete`), auth).send({});
    expect(res.status).toBe(400);
    expect(db.courseBriefVersions).toHaveLength(0);
    expect(db.courses.find((c) => c.id === id)!.intakeCompletedAt).toBeNull();
  });

  it("legacy PATCH, legacy complete and restore each take the Course lock before reading the Course", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "locks@example.com");
    const courseId = await createCompletedCourse(app, auth);
    const incomplete = ((await authed(request(app).post("/api/courses"), auth).send({ title: "Draft" })).body.course.id) as string;
    // The Course lock is taken before the Course is read even when the guard then refuses the request (PATCH on a completed course -> 409).
    const cases: Array<[string, () => request.Test, number]> = [
      ["PATCH completed (guard)", () => authed(request(app).patch(`/api/courses/${courseId}/intake`), auth).send({ description: "d" }), 409],
      ["PATCH incomplete", () => authed(request(app).patch(`/api/courses/${incomplete}/intake`), auth).send({ description: "d" }), 200],
      ["complete replay", () => authed(request(app).post(`/api/courses/${courseId}/intake/complete`), auth).send({}), 200],
      ["restore", () => authed(request(app).post(`/api/courses/${courseId}/restore`), auth), 200],
    ];
    for (const [name, call, expected] of cases) {
      const raw = vi.spyOn(fakePrisma, "$queryRaw");
      const read = vi.spyOn(fakePrisma.course, "findFirst");
      const res = await call();
      expect(res.status, name).toBe(expected);
      const texts = raw.mock.calls.map((c) => (c[0] as unknown as TemplateStringsArray).join("?"));
      expect(texts.some((t) => /FOR NO KEY UPDATE/.test(t)), name).toBe(true);
      expect(raw.mock.invocationCallOrder[raw.mock.calls.length - 1]!, name).toBeLessThan(read.mock.invocationCallOrder[0]!);
      raw.mockRestore();
      read.mockRestore();
    }
  });

  it("legacy complete allocates the first snapshot version after the lock; equivalent replays allocate no further versions", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "versions@example.com");
    const courseId = await createCompletedCourse(app, auth);
    await authed(request(app).post(`/api/courses/${courseId}/intake/complete`), auth).send({});
    await authed(request(app).post(`/api/courses/${courseId}/intake/complete`), auth).send({});
    expect(db.courseBriefVersions.map((v) => v.version).sort()).toEqual([1]);
  });

  it("restore keeps its product behavior: completed -> in_progress, never completed -> draft, and a lock timeout is 503", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "restore@example.com");
    const completedId = await createCompletedCourse(app, auth);
    const draft = await authed(request(app).post("/api/courses"), auth).send({ title: "Draft" });
    const draftId = draft.body.course.id as string;
    for (const id of [completedId, draftId]) await authed(request(app).post(`/api/courses/${id}/archive`), auth);
    expect((await authed(request(app).post(`/api/courses/${completedId}/restore`), auth)).body.course.status).toBe("in_progress");
    expect((await authed(request(app).post(`/api/courses/${draftId}/restore`), auth)).body.course.status).toBe("draft");

    const timeout = Object.assign(new Error("Raw query failed. Code: `55P03`"), { name: "PrismaClientKnownRequestError", code: "P2010", meta: { code: "55P03" } });
    vi.spyOn(fakePrisma, "$queryRaw").mockRejectedValueOnce(timeout);
    const busy = await authed(request(app).post(`/api/courses/${completedId}/restore`), auth);
    expect(busy.status).toBe(503);
    expect(busy.body.error.code).toBe("INTAKE_BUSY");
    expect(JSON.stringify(busy.body)).not.toMatch(/55P03|SELECT/);
  });

  it("archive and delete keep their single-statement behavior", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "ad@example.com");
    const created = await authed(request(app).post("/api/courses"), auth).send({ title: "Gone" });
    const id = created.body.course.id as string;
    expect((await authed(request(app).post(`/api/courses/${id}/archive`), auth)).body.course.status).toBe("archived");
    expect((await authed(request(app).delete(`/api/courses/${id}`), auth)).status).toBe(204);
  });
});

describe("A6 legacy intake hardening (UX-3C.5A.6)", () => {
  let app: Express;
  let auth: Auth;
  beforeEach(async () => {
    resetFakeDb();
    app = createApp();
    auth = await signInAsMock(app, "a6@example.com");
  });
  afterEach(() => vi.restoreAllMocks());

  const patchIntake = (id: string, body: object = { description: "Changed" }) => authed(request(app).patch(`/api/courses/${id}/intake`), auth).send(body);
  const complete = (id: string, body: object = {}) => authed(request(app).post(`/api/courses/${id}/intake/complete`), auth).send(body);
  const archive = (id: string) => authed(request(app).post(`/api/courses/${id}/archive`), auth);
  const restore = (id: string) => authed(request(app).post(`/api/courses/${id}/restore`), auth);
  const createIncomplete = async () => ((await authed(request(app).post("/api/courses"), auth).send({ title: "Incomplete" })).body.course.id as string);
  /** Everything a refused legacy request must leave untouched. */
  const world = () => JSON.stringify({ courses: db.courses, snapshots: db.courseBriefVersions });
  const row = (id: string) => db.courses.find((c) => c.id === id)!;

  describe("D-A6-1 archived courses", () => {
    it("rejects PATCH and complete for an archived INCOMPLETE course with 409 COURSE_ARCHIVED and writes nothing", async () => {
      const id = await createIncomplete();
      await patchIntake(id, { description: "Draft text" });
      await archive(id);
      const before = world();
      for (const res of [await patchIntake(id), await complete(id)]) {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe("COURSE_ARCHIVED");
      }
      expect(world()).toBe(before);
    });

    it("rejects PATCH and complete (even an equivalent replay) for an archived COMPLETED course and writes nothing", async () => {
      const id = await createCompletedCourse(app, auth);
      await archive(id);
      const before = world();
      for (const res of [await patchIntake(id), await complete(id), await complete(id, { description: "A different description" })]) {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe("COURSE_ARCHIVED");
      }
      expect(world()).toBe(before);
      expect(row(id).status).toBe("ARCHIVED");
    });

    it("works again after restore (the replay is a no-op) and an archived incomplete course can finish onboarding after restore", async () => {
      const done = await createCompletedCourse(app, auth);
      await archive(done);
      await restore(done);
      expect((await complete(done)).status).toBe(200);
      expect(db.courseBriefVersions).toHaveLength(1);
      const draft = await createIncomplete();
      await archive(draft);
      await restore(draft);
      expect((await patchIntake(draft)).status).toBe(200);
    });

    it("keeps ownership and privacy: a stranger gets 404, never a 409 that would reveal the course", async () => {
      const id = await createCompletedCourse(app, auth);
      const stranger = await signInAsMock(app, "stranger-a6@example.com");
      for (const call of [authed(request(app).patch(`/api/courses/${id}/intake`), stranger).send({ description: "x" }), authed(request(app).post(`/api/courses/${id}/intake/complete`), stranger).send({})]) {
        expect((await call).status).toBe(404);
      }
    });
  });

  describe("D-A6-2 completed PATCH", () => {
    it("rejects every PATCH of a completed course, even an equivalent one, without touching live data or snapshots", async () => {
      const id = await createCompletedCourse(app, auth);
      const before = world();
      for (const body of [{ description: "Something else" }, { description: "A friendly introduction." }, {}]) {
        const res = await patchIntake(id, body);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe("INTAKE_ALREADY_COMPLETED");
      }
      expect(world()).toBe(before);
    });

    it("does not reconcile or alter an already diverged record", async () => {
      const id = await createCompletedCourse(app, auth);
      row(id).title = "Historical drift";
      const before = world();
      expect((await patchIntake(id, { title: "Back" })).status).toBe(409);
      expect(world()).toBe(before);
    });

    it("keeps initial onboarding: an incomplete course still autosaves", async () => {
      const id = await createIncomplete();
      const res = await patchIntake(id, { description: "Typing...", intakeDraft: { styleAndConstraints: { teachingStyle: "Practical" } } });
      expect(res.status).toBe(200);
      expect(res.body.course.description).toBe("Typing...");
      expect(db.courseBriefVersions).toHaveLength(0);
    });
  });

  describe("D-A6-3 / H1 completion replay", () => {
    it("completes an incomplete course once (the initial snapshot is version 1)", async () => {
      const id = await createCompletedCourse(app, auth);
      expect(db.courseBriefVersions.map((v) => v.version)).toEqual([1]);
      expect(row(id).intakeCompletedAt).not.toBeNull();
    });

    it("an equivalent replay after a lost response returns 200 with the existing course and writes nothing", async () => {
      const id = await createCompletedCourse(app, auth);
      const before = world();
      const completedAt = row(id).intakeCompletedAt;
      const updatedAt = row(id).updatedAt;
      const res = await complete(id);
      expect(res.status).toBe(200);
      expect(res.body.course.id).toBe(id);
      expect(res.body.course).not.toHaveProperty("intake");
      expect(world()).toBe(before);
      expect(row(id).intakeCompletedAt).toBe(completedAt);
      expect(row(id).updatedAt).toBe(updatedAt);
    });

    it("an equivalent replay that restates the persisted values explicitly is also a no-op", async () => {
      const id = await createCompletedCourse(app, auth);
      const before = world();
      const res = await complete(id, { title: row(id).title, description: "A friendly introduction.", estimatedLengthHours: 10 });
      expect(res.status).toBe(200);
      expect(world()).toBe(before);
    });

    it("rejects a replay whose normalized candidate differs, writing nothing", async () => {
      const id = await createCompletedCourse(app, auth);
      const before = world();
      const res = await complete(id, { description: "A different description" });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("INTAKE_ALREADY_COMPLETED");
      expect(world()).toBe(before);
    });

    it("after a completed-intake edit, the ORIGINAL completion payload cannot restore the earlier state", async () => {
      const id = await createCompletedCourse(app, auth);
      const detail = await getDetail(app, auth, id);
      const edited = await put(app, auth, id, { baseRevision: detail.intake!.revision, mode: "save", state: stateFrom(detail, (s) => void (s.basics!.description = "Edited later")) });
      expect(edited.body.outcome).toBe("saved");
      const before = world();
      const stale = await complete(id, { description: "A friendly introduction." });
      expect(stale.status).toBe(409);
      expect(stale.body.error.code).toBe("INTAKE_ALREADY_COMPLETED");
      expect(world()).toBe(before);
      expect(row(id).description).toBe("Edited later");
      // The current state replays fine.
      expect((await complete(id, { description: "Edited later" })).status).toBe(200);
      expect(world()).toBe(before);
    });

    it("rejects a replay while the intake is diverged, missing a snapshot, or has an unreadable snapshot (nothing is repaired)", async () => {
      const diverged = await createCompletedCourse(app, auth, "Diverged");
      row(diverged).title = "Drift";
      const noSnapshot = await createCompletedCourse(app, auth, "No snapshot");
      db.courseBriefVersions.splice(db.courseBriefVersions.findIndex((v) => v.courseId === noSnapshot), 1);
      const unreadable = await createCompletedCourse(app, auth, "Unreadable snapshot");
      db.courseBriefVersions.find((v) => v.courseId === unreadable)!.dataJson = "garbage" as never;
      for (const id of [diverged, noSnapshot, unreadable]) {
        const before = world();
        const res = await complete(id, { title: row(id).title });
        expect(res.status, id).toBe(409);
        expect(res.body.error.code).toBe("INTAKE_ALREADY_COMPLETED");
        expect(world()).toBe(before);
      }
    });

    it("never succeeds on unreadable live intake (the existing validation or the replay guard refuses, nothing is written)", async () => {
      const id = await createCompletedCourse(app, auth);
      row(id).intakeDraft = { audienceAndGoals: { learningOutcomes: "not-a-list" } } as never;
      const before = world();
      const res = await complete(id);
      expect([400, 409]).toContain(res.status);
      expect(world()).toBe(before);
    });

    it("keeps the existing validation behavior: an invalid completion is still 400 and creates no snapshot", async () => {
      const id = await createIncomplete();
      const res = await complete(id);
      expect(res.status).toBe(400);
      expect(db.courseBriefVersions).toHaveLength(0);
      expect(row(id).intakeCompletedAt).toBeNull();
    });
  });
});
