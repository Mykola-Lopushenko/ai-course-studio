import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");

describe("Courses API", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("rejects unauthenticated requests", async () => {
    const app = createApp();
    const res = await request(app).get("/api/courses");
    expect(res.status).toBe(401);
  });

  it("quick-creates a course and returns it in the list", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "owner@example.com");

    const createRes = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "My First Course" });

    expect(createRes.status).toBe(201);
    expect(createRes.body.course.title).toBe("My First Course");
    expect(createRes.body.course.status).toBe("draft");

    const listRes = await request(app).get("/api/courses").set("Cookie", auth.cookieHeader);
    expect(listRes.status).toBe(200);
    expect(listRes.body.courses).toHaveLength(1);
  });

  it("rejects a mutating request missing the CSRF header", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "csrf@example.com");

    const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).send({
      title: "No CSRF",
    });

    expect(res.status).toBe(403);
  });

  it("rejects an invalid quick-create body", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "validate@example.com");

    const res = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "" });

    expect(res.status).toBe(400);
  });

  it("does not let one user access another user's course", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "owner2@example.com");
    const created = await request(app)
      .post("/api/courses")
      .set("Cookie", ownerAuth.cookieHeader)
      .set("X-CSRF-Token", ownerAuth.csrfToken)
      .send({ title: "Private Course" });
    const courseId = created.body.course.id;

    const strangerAuth = await signInAsMock(app, "stranger@example.com");
    const res = await request(app).get(`/api/courses/${courseId}`).set("Cookie", strangerAuth.cookieHeader);
    expect(res.status).toBe(404);
  });

  it("autosaves an incomplete intake draft without requiring any field", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "draft@example.com");
    const created = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Draft Course" });
    const courseId = created.body.course.id;

    // Only a single optional field, nothing else - "Save & continue later"
    // must never be blocked by incomplete data.
    const patchRes = await request(app)
      .patch(`/api/courses/${courseId}/intake`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ intakeDraft: { styleAndConstraints: { teachingStyle: "Conversational" } } });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.course.intakeDraft.styleAndConstraints.teachingStyle).toBe("Conversational");
    expect(patchRes.body.course.status).toBe("draft");

    // Returning to the draft restores what was previously saved.
    const getRes = await request(app).get(`/api/courses/${courseId}`).set("Cookie", auth.cookieHeader);
    expect(getRes.status).toBe(200);
    expect(getRes.body.course.intakeDraft.styleAndConstraints.teachingStyle).toBe("Conversational");
  });

  it("merges intakeDraft sections across separate autosaves instead of overwriting the whole draft", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "merge@example.com");
    const created = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Merge Course" });
    const courseId = created.body.course.id;

    await request(app)
      .patch(`/api/courses/${courseId}/intake`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ intakeDraft: { researchAndSources: { sourceNotes: "Some notes" } } });

    const secondPatch = await request(app)
      .patch(`/api/courses/${courseId}/intake`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ intakeDraft: { styleAndConstraints: { teachingStyle: "Hands-on" } } });

    expect(secondPatch.status).toBe(200);
    expect(secondPatch.body.course.intakeDraft.researchAndSources.sourceNotes).toBe("Some notes");
    expect(secondPatch.body.course.intakeDraft.styleAndConstraints.teachingStyle).toBe("Hands-on");
  });

  it("rejects completing an incomplete intake and does not create a CourseBriefVersion", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "incomplete@example.com");
    const created = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Incomplete Course" });
    const courseId = created.body.course.id;

    const completeRes = await request(app)
      .post(`/api/courses/${courseId}/intake/complete`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});

    expect(completeRes.status).toBe(400);
    expect(db.courseBriefVersions).toHaveLength(0);

    const afterRes = await request(app).get(`/api/courses/${courseId}`).set("Cookie", auth.cookieHeader);
    expect(afterRes.body.course.status).toBe("draft");
    expect(afterRes.body.course.intakeCompletedAt).toBeNull();
  });

  it("autosaves intake, then completes a fully valid intake and records a CourseBriefVersion", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "intake@example.com");
    const created = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Intake Course" });
    const courseId = created.body.course.id;

    const patchRes = await request(app)
      .patch(`/api/courses/${courseId}/intake`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({
        estimatedLengthHours: 10,
        destinationPlatform: "udemy",
        targetAudience: "Beginner developers learning to code",
        description: "A friendly introduction to programming fundamentals.",
        intakeDraft: {
          audienceAndGoals: {
            audienceExpertiseLevel: "beginner",
            learningOutcomes: ["Understand the basics of the language"],
          },
          styleAndConstraints: { teachingStyle: "Conversational and hands-on" },
        },
      });
    expect(patchRes.status).toBe(200);

    const completeRes = await request(app)
      .post(`/api/courses/${courseId}/intake/complete`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.course.status).toBe("in_progress");
    expect(completeRes.body.course.intakeCompletedAt).not.toBeNull();
    expect(db.courseBriefVersions).toHaveLength(1);
  });

  it("requires destinationPlatformOther when destinationPlatform is 'other'", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "otherplatform@example.com");
    const created = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Other Platform Course" });
    const courseId = created.body.course.id;

    await request(app)
      .patch(`/api/courses/${courseId}/intake`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({
        estimatedLengthHours: 5,
        destinationPlatform: "other",
        targetAudience: "Product managers",
        description: "A crash course in shipping software as a PM.",
        intakeDraft: {
          audienceAndGoals: { audienceExpertiseLevel: "mixed", learningOutcomes: ["Ship a roadmap"] },
          styleAndConstraints: { teachingStyle: "Case-study driven" },
        },
      });

    const completeRes = await request(app)
      .post(`/api/courses/${courseId}/intake/complete`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(completeRes.status).toBe(400);
    expect(db.courseBriefVersions).toHaveLength(0);
  });

  it("rejects completing intake when description is missing, but still allows saving that draft", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "nodescription@example.com");
    const created = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "No Description Course" });
    const courseId = created.body.course.id;

    // Every other required field is present; description is intentionally
    // left out. Autosave (Save & continue later) must still succeed.
    const patchRes = await request(app)
      .patch(`/api/courses/${courseId}/intake`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({
        estimatedLengthHours: 8,
        destinationPlatform: "teachable",
        targetAudience: "Aspiring product designers",
        intakeDraft: {
          audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["Design a first prototype"] },
          styleAndConstraints: { teachingStyle: "Project-based" },
        },
      });
    expect(patchRes.status).toBe(200);

    const completeRes = await request(app)
      .post(`/api/courses/${courseId}/intake/complete`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({});
    expect(completeRes.status).toBe(400);
    expect(db.courseBriefVersions).toHaveLength(0);

    const afterRes = await request(app).get(`/api/courses/${courseId}`).set("Cookie", auth.cookieHeader);
    expect(afterRes.body.course.status).toBe("draft");
  });

  it("archives and restores a course", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "archive@example.com");
    const created = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Archive Me" });
    const courseId = created.body.course.id;

    const archiveRes = await request(app)
      .post(`/api/courses/${courseId}/archive`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.course.status).toBe("archived");

    const restoreRes = await request(app)
      .post(`/api/courses/${courseId}/restore`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.course.status).toBe("draft");
  });
});
