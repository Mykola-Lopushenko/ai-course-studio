import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, canonicalRevisionOf } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { ensureIntakeSnapshot } = await import("./helpers/intakeBasis");

async function createCourse(app: Express, auth: AuthedContext, title = "Canonical Brief Test Course") {
  const res = await request(app)
    .post("/api/courses")
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ title });
  return res.body.course.id as string;
}

/**
 * Seeds an IN_REVIEW CanonicalBriefVersion with one PENDING
 * RecommendationDecision and one PENDING ClarificationQuestion directly into
 * the fake DB - equivalent to what handleBriefAnalysisSuccess would have
 * produced, without needing to run a full generation job through the mock
 * provider for every test.
 */
function seedCanonicalBriefVersion(courseId: string) {
  const versionId = `cbv-${courseId}`;
  db.canonicalBriefVersions.push({
    id: versionId,
    courseId,
    version: 1,
    basisBriefVersionId: ensureIntakeSnapshot(courseId),
    contentJson: { audience: "beginners" },
    aiAnalysisJson: [
      { key: "rec-1", kind: "recommendation", summary: "Narrow the audience.", suggestedValueJson: { audience: "narrow" } },
    ],
    status: "IN_REVIEW",
    confirmedAt: null,
    createdAt: new Date(),
  });
  const decisionId = `dec-${courseId}`;
  db.recommendationDecisions.push({
    id: decisionId,
    canonicalBriefVersionId: versionId,
    recommendationKey: "rec-1",
    action: "PENDING",
    editedValueJson: null,
    decidedAt: null,
    createdAt: new Date(),
  });
  const questionId = `q-${courseId}`;
  db.clarificationQuestions.push({
    id: questionId,
    canonicalBriefVersionId: versionId,
    question: "Any prior experience assumed?",
    reasonContext: null,
    answerText: null,
    status: "PENDING",
    answeredAt: null,
    createdAt: new Date(),
  });
  return { versionId, decisionId, questionId };
}

describe("Canonical Brief confirmation (Task 3B)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("blocks confirmation while any recommendation decision is PENDING, even if the only question is answered", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "cb-pending-rec@example.com");
    const courseId = await createCourse(app, auth);
    const { versionId, questionId } = seedCanonicalBriefVersion(courseId);

    // Answer the question, but leave the one recommendation decision PENDING.
    const answerRes = await request(app)
      .patch(`/api/courses/${courseId}/canonical-brief/${versionId}/questions/${questionId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`), status: "answered", answerText: "No prior experience assumed." });
    expect(answerRes.status).toBe(200);

    const confirmRes = await request(app)
      .post(`/api/courses/${courseId}/canonical-brief/${versionId}/confirm`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`) });

    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toMatch(/recommendation/i);

    const version = db.canonicalBriefVersions.find((v) => v.id === versionId);
    expect(version?.status).toBe("IN_REVIEW");
  });

  it("blocks confirmation while any clarification question is PENDING, even if every recommendation is decided", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "cb-pending-question@example.com");
    const courseId = await createCourse(app, auth);
    const { versionId, decisionId } = seedCanonicalBriefVersion(courseId);

    const decideRes = await request(app)
      .patch(`/api/courses/${courseId}/canonical-brief/${versionId}/recommendations/${decisionId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`), action: "accepted" });
    expect(decideRes.status).toBe(200);

    const confirmRes = await request(app)
      .post(`/api/courses/${courseId}/canonical-brief/${versionId}/confirm`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`) });

    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toMatch(/question/i);
  });

  it("an IGNORED recommendation does not block confirmation, and is not folded into contentJson", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "cb-ignored@example.com");
    const courseId = await createCourse(app, auth);
    const { versionId, decisionId, questionId } = seedCanonicalBriefVersion(courseId);

    await request(app)
      .patch(`/api/courses/${courseId}/canonical-brief/${versionId}/recommendations/${decisionId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`), action: "ignored" });
    await request(app)
      .patch(`/api/courses/${courseId}/canonical-brief/${versionId}/questions/${questionId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`), status: "skipped" });

    const confirmRes = await request(app)
      .post(`/api/courses/${courseId}/canonical-brief/${versionId}/confirm`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`) });

    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.canonicalBrief.status).toBe("approved");
    const contentJson = confirmRes.body.canonicalBrief.contentJson as { adoptedRecommendations: Record<string, unknown> };
    expect(contentJson.adoptedRecommendations["rec-1"]).toBeUndefined();
  });

  it("confirms once every recommendation is Accepted/Edited/Ignored and every question is answered/skipped", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "cb-confirm-ok@example.com");
    const courseId = await createCourse(app, auth);
    const { versionId, decisionId, questionId } = seedCanonicalBriefVersion(courseId);

    await request(app)
      .patch(`/api/courses/${courseId}/canonical-brief/${versionId}/recommendations/${decisionId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`), action: "accepted" });
    await request(app)
      .patch(`/api/courses/${courseId}/canonical-brief/${versionId}/questions/${questionId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`), status: "answered", answerText: "No prior experience." });

    const confirmRes = await request(app)
      .post(`/api/courses/${courseId}/canonical-brief/${versionId}/confirm`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ expectedRevision: canonicalRevisionOf(`${versionId}`) });

    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.canonicalBrief.status).toBe("approved");
    const contentJson = confirmRes.body.canonicalBrief.contentJson as { adoptedRecommendations: Record<string, unknown> };
    expect(contentJson.adoptedRecommendations["rec-1"]).toEqual({ audience: "narrow" });
  });
});
