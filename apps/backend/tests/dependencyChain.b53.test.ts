import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Video Test Course") {
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title });
  return res.body.course.id as string;
}

// --- Fixture-seeding helpers, duplicated from voice.test.ts's own shape
// (not exported from that file) rather than imported, mirroring this
// repo's existing convention of each test file owning its own fixture
// seeding. ---

function seedApprovedCanonicalBrief(courseId: string, version = 1) {
  const briefId = `cbv-${courseId}-v${version}`;
  db.canonicalBriefVersions.push({
    id: briefId,
    courseId,
    version,
    basisBriefVersionId: null,
    contentJson: {},
    aiAnalysisJson: null,
    status: "APPROVED",
    confirmedAt: new Date(),
    createdAt: new Date(),
  });
  return briefId;
}

function seedApprovedOutline(courseId: string, canonicalBriefVersionId: string, version = 1) {
  const outlineVersionId = `ov-${courseId}-v${version}`;
  db.outlineVersions.push({
    id: outlineVersionId,
    courseId,
    canonicalBriefVersionId,
    researchRunId: null,
    strategyVersionId: null,
    generationJobId: null,
    version,
    title: `Outline v${version}`,
    summary: null,
    status: "APPROVED",
    totalDuration: 30,
    createdAt: new Date(),
  });
  const moduleId = `mod-${courseId}-v${version}`;
  db.modules.push({
    id: moduleId,
    courseId,
    outlineVersionId,
    order: 1,
    title: "Module 1",
    objective: "Module objective",
    duration: 30,
  });
  const lessonId = `lesson-${courseId}-v${version}`;
  db.lessons.push({
    id: lessonId,
    courseId,
    moduleId,
    order: 1,
    title: "Lesson 1.1",
    objective: "Lesson objective",
    duration: 15,
    metadataJson: null,
    approvedScriptVersionId: null,
    approvedSlideDeckVersionId: null,
    approvedAudioVersionId: null,
    approvedVideoVersionId: null,
  } as never);
  const course = db.courses.find((c) => c.id === courseId)!;
  course.approvedOutlineVersionId = outlineVersionId;
  return { outlineVersionId, moduleId, lessonId };
}

function seedScriptVersion(
  courseId: string,
  lessonId: string,
  outlineVersionId: string,
  version: number,
  content: string,
) {
  const scriptId = `scv-${lessonId}-v${version}`;
  db.scriptVersions.push({
    id: scriptId,
    lessonId,
    courseId,
    outlineVersionId,
    generationJobId: null,
    version,
    contentJson: { lessonTitle: `Lesson Title v${version}`, content, sections: [], sourceReferences: [] },
    instructions: null,
    status: "APPROVED",
    wordCount: content.split(/\s+/).length,
    durationSeconds: 17,
    approvedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const lesson = db.lessons.find((l) => l.id === lessonId)!;
  lesson.approvedScriptVersionId = scriptId;
  return scriptId;
}

// BUGFIX (Task 15A targeted correction): accepts an optional `version` so a
// test can seed a SECOND, genuinely distinct lesson within the SAME course.
// Every id this function (and its callees) derives - outlineVersionId,
// moduleId, lessonId, scriptVersionId - is a pure function of
// `courseId` + `version` alone (never of `content`), so two calls for the
// same courseId that both omit `version` collide on every one of those
// ids. Defaulting to 1 keeps every existing single-lesson-per-course call
// site byte-for-byte unchanged.
async function seedLessonWithApprovedScript(
  courseId: string,
  content = "This is the lesson's narration text.",
  version = 1,
) {
  const briefId = seedApprovedCanonicalBrief(courseId, version);
  const { outlineVersionId, lessonId } = seedApprovedOutline(courseId, briefId, version);
  const scriptVersionId = seedScriptVersion(courseId, lessonId, outlineVersionId, version, content);
  return { briefId, outlineVersionId, lessonId, scriptVersionId };
}

function seedApprovedSlideDeck(
  courseId: string,
  lessonId: string,
  scriptVersionId: string,
  version = 1,
  status: "APPROVED" | "IN_REVIEW" | "WAIVED" | "STALE" = "APPROVED",
) {
  const deckId = `sdv-${lessonId}-v${version}`;
  db.slideDeckVersions.push({
    id: deckId,
    lessonId,
    courseId,
    scriptVersionId,
    generationJobId: null,
    version,
    slideJson: { slides: [{ id: "s1", order: 1, mapping: { scriptVersionId, scriptSectionId: "sec-1" } }] },
    instructions: null,
    status,
    pptxArtifactId: null,
    pptxMimeType: null,
    pptxFileSize: null,
    pptxRenderedAt: null,
    approvedAt: status === "APPROVED" || status === "WAIVED" ? new Date() : null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  if (status === "APPROVED" || status === "WAIVED") {
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    lesson.approvedSlideDeckVersionId = deckId;
  }
  return deckId;
}

function seedApprovedAudio(
  courseId: string,
  lessonId: string,
  scriptVersionId: string,
  version = 1,
  status: "APPROVED" | "IN_REVIEW" | "WAIVED" | "STALE" = "APPROVED",
  durationSeconds = 120,
) {
  const audioId = `av-${lessonId}-v${version}`;
  db.audioVersions.push({
    id: audioId,
    lessonId,
    courseId,
    scriptVersionId,
    generationJobId: null,
    version,
    voiceId: "mock-voice-alex",
    voiceSettingsJson: null,
    instructions: null,
    durationSeconds,
    audioArtifactId: null,
    audioMimeType: null,
    audioFileSize: null,
    audioGeneratedAt: null,
    status,
    approvedAt: status === "APPROVED" || status === "WAIVED" ? new Date() : null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  if (status === "APPROVED" || status === "WAIVED") {
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    lesson.approvedAudioVersionId = audioId;
  }
  return audioId;
}

/** A lesson with an approved ScriptVersion, approved SlideDeckVersion, and
 * approved AudioVersion - i.e. ready for video generation.
 *
 * BUGFIX (Task 15A targeted correction): `version` is threaded through to
 * seedLessonWithApprovedScript so a test seeding a second, unrelated lesson
 * in the SAME course (e.g. to prove staleness is targeted rather than
 * course-wide) passes a different `version` and gets a genuinely distinct
 * lessonId/scriptVersionId/deckVersionId/audioVersionId - not merely a
 * different `content` string, which no id in this chain is derived from.
 * Defaulting to 1 keeps every existing call site unchanged. */
async function seedReadyLesson(
  courseId: string,
  content = "Narration text for the video foundation tests.",
  version = 1,
) {
  const { lessonId, scriptVersionId } = await seedLessonWithApprovedScript(courseId, content, version);
  const deckVersionId = seedApprovedSlideDeck(courseId, lessonId, scriptVersionId);
  const audioVersionId = seedApprovedAudio(courseId, lessonId, scriptVersionId);
  return { lessonId, scriptVersionId, deckVersionId, audioVersionId };
}

async function createVideoQuote(app: Express, auth: AuthedContext, courseId: string, lessonId: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "video", stageInput: { lessonId } });
}

async function createJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, idempotencyKey: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey });
}

async function runVideoToCompletion(app: Express, auth: AuthedContext, courseId: string, lessonId: string, key: string) {
  const quoteRes = await createVideoQuote(app, auth, courseId, lessonId);
  expect(quoteRes.status).toBe(201);
  const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, key);
  expect(jobRes.status).toBe(201);
  const didWork = await pollOnce("worker-1");
  expect(didWork).toBe(true);
  const finishedJob = db.generationJobs.find((j) => j.id === jobRes.body.job.id)!;
  return { quote: quoteRes.body.quote, job: finishedJob };
}

async function approveSlideDeck(app: Express, auth: AuthedContext, courseId: string, lessonId: string, versionId: string) {
  return request(app)
    .post(`/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}/approve`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({});
}

async function approveAudio(app: Express, auth: AuthedContext, courseId: string, lessonId: string, versionId: string) {
  return request(app)
    .post(`/api/courses/${courseId}/lessons/${lessonId}/audio/${versionId}/approve`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({});
}


// ---------------------------------------------------------------------------
// UX-3C.5A.4B.5.3. PREPARED, NOT RUN. In-memory fake Prisma (no database). Acceptance revalidation and approval parent validation through the real HTTP routes.
// ---------------------------------------------------------------------------

async function createStageQuote(app: Express, auth: AuthedContext, courseId: string, stage: "voice" | "slides", lessonId: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage, stageInput: stage === "voice" ? { lessonId, voiceId: "mock-voice-alex" } : { lessonId } });
}

describe("B5.3 frozen dependency chains at paid job acceptance", () => {
  let app: Express;
  let auth: AuthedContext;
  let workspaceId: string;
  let courseId: string;
  let ids: { lessonId: string; scriptVersionId: string; deckVersionId: string; audioVersionId: string };

  beforeEach(async () => {
    resetFakeDb();
    app = createApp();
    auth = await signInAsMock(app, "b53@example.com");
    workspaceId = workspaceIdFor("b53@example.com");
    await grantCredits(workspaceId, 1000);
    courseId = await createCourse(app, auth);
    ids = await seedReadyLesson(courseId);
  });

  const financial = async () => ({
    jobs: db.generationJobs.length,
    ledger: db.creditLedgerEntries.map((e) => `${e.type}:${e.amount}:${e.jobId}`).sort(),
    balance: await getBalance(workspaceId),
  });
  /** Supersedes the lesson's approved script exactly as an approval would: a new approved script, the pointer moved, the old one's dependants stale. */
  const supersedeScript = () => {
    const lesson = db.lessons.find((l) => l.id === ids.lessonId)!;
    const old = db.scriptVersions.find((s) => s.id === ids.scriptVersionId)!;
    old.status = "STALE";
    const outlineVersionId = old.outlineVersionId;
    const newId = seedScriptVersion(courseId, ids.lessonId, outlineVersionId, 2, "A newer approved narration.");
    lesson.approvedScriptVersionId = newId;
    return newId;
  };

  it("accepts a valid current chain for voice and creates exactly one job and reservation", async () => {
    const quote = await createStageQuote(app, auth, courseId, "voice", ids.lessonId);
    expect(quote.status).toBe(201);
    const job = await createJob(app, auth, courseId, quote.body.quote.id, "b53-ok");
    expect(job.status).toBe(201);
    const f = await financial();
    expect(f.jobs).toBe(1);
    expect(f.ledger.filter((l) => l.startsWith("reserve") || l.startsWith("RESERVE"))).toHaveLength(1);
  });

  it("refuses voice acceptance after the approved script was superseded: no job, no reservation, quote not consumed, financial state identical", async () => {
    const quote = await createStageQuote(app, auth, courseId, "voice", ids.lessonId);
    const before = await financial();
    supersedeScript();
    const res = await createJob(app, auth, courseId, quote.body.quote.id, "b53-voice-sup");
    expect([res.status, res.body.error?.code]).toEqual([409, "QUOTE_BASIS_SUPERSEDED"]);
    expect(await financial()).toEqual(before);
    expect(db.generationJobs.filter((j) => j.quoteId === quote.body.quote.id)).toHaveLength(0);
    // the same workspace can immediately obtain a fresh quote and accept it
    const fresh = await createStageQuote(app, auth, courseId, "voice", ids.lessonId);
    expect(fresh.status).toBe(201);
    expect((await createJob(app, auth, courseId, fresh.body.quote.id, "b53-voice-fresh")).status).toBe(201);
  });

  it("refuses slides acceptance when the frozen parent script has become STALE", async () => {
    const quote = await createStageQuote(app, auth, courseId, "slides", ids.lessonId);
    const before = await financial();
    db.scriptVersions.find((s) => s.id === ids.scriptVersionId)!.status = "STALE";
    const res = await createJob(app, auth, courseId, quote.body.quote.id, "b53-slides-stale");
    expect([res.status, res.body.error?.code]).toEqual([409, "QUOTE_BASIS_SUPERSEDED"]);
    expect(await financial()).toEqual(before);
  });

  it("refuses video acceptance when the approved deck pointer moved after the quote (mixed chain)", async () => {
    const quote = await createVideoQuote(app, auth, courseId, ids.lessonId);
    expect(quote.status).toBe(201);
    const before = await financial();
    const lesson = db.lessons.find((l) => l.id === ids.lessonId)!;
    const newDeck = seedApprovedSlideDeck(courseId, ids.lessonId, ids.scriptVersionId, 2);
    lesson.approvedSlideDeckVersionId = newDeck;
    const res = await createJob(app, auth, courseId, quote.body.quote.id, "b53-video-mixed");
    expect([res.status, res.body.error?.code]).toEqual([409, "QUOTE_BASIS_SUPERSEDED"]);
    expect(await financial()).toEqual(before);
  });

  it("refuses a video QUOTE whose deck and audio are built on different scripts", async () => {
    db.audioVersions.find((a) => a.id === ids.audioVersionId)!.scriptVersionId = "some-other-script";
    const res = await createVideoQuote(app, auth, courseId, ids.lessonId);
    expect([res.status, res.body.error?.code]).toEqual([409, "QUOTE_BASIS_SUPERSEDED"]);
    expect(db.generationQuotes.filter((q) => q.stage === "video")).toHaveLength(0);
  });

  it("replay-first idempotency: the same key still returns the accepted job after the chain was superseded", async () => {
    const quote = await createStageQuote(app, auth, courseId, "voice", ids.lessonId);
    const first = await createJob(app, auth, courseId, quote.body.quote.id, "b53-replay");
    expect(first.status).toBe(201);
    supersedeScript();
    const second = await createJob(app, auth, courseId, quote.body.quote.id, "b53-replay");
    expect(second.status).toBeLessThan(300);
    expect(second.body.job.id).toBe(first.body.job.id);
    expect(db.generationJobs).toHaveLength(1);
  });
});

describe("B5.3 approval parent validation and Course-first approvals", () => {
  beforeEach(() => resetFakeDb());

  it("refuses to approve a deck or audio built on a script that is no longer the approved script, and moves no pointer", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "b53-approve@example.com");
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedReadyLesson(courseId);
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    const oldDeck = seedApprovedSlideDeck(courseId, lessonId, scriptVersionId, 2, "IN_REVIEW");
    const oldAudio = seedApprovedAudio(courseId, lessonId, scriptVersionId, 2, "IN_REVIEW");
    const outlineVersionId = db.scriptVersions.find((s) => s.id === scriptVersionId)!.outlineVersionId;
    lesson.approvedScriptVersionId = seedScriptVersion(courseId, lessonId, outlineVersionId, 2, "newer");
    const before = { deck: lesson.approvedSlideDeckVersionId, audio: lesson.approvedAudioVersionId };
    const d = await approveSlideDeck(app, auth, courseId, lessonId, oldDeck);
    const a = await approveAudio(app, auth, courseId, lessonId, oldAudio);
    expect([d.status, d.body.error?.code]).toEqual([409, "APPROVAL_PARENT_SUPERSEDED"]);
    expect([a.status, a.body.error?.code]).toEqual([409, "APPROVAL_PARENT_SUPERSEDED"]);
    expect({ deck: lesson.approvedSlideDeckVersionId, audio: lesson.approvedAudioVersionId }).toEqual(before);
  });

  it("still approves a deck and audio built on the current approved script (existing behavior preserved)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "b53-approve-ok@example.com");
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedReadyLesson(courseId);
    const newDeck = seedApprovedSlideDeck(courseId, lessonId, scriptVersionId, 2, "IN_REVIEW");
    const newAudio = seedApprovedAudio(courseId, lessonId, scriptVersionId, 2, "IN_REVIEW");
    expect((await approveSlideDeck(app, auth, courseId, lessonId, newDeck)).status).toBe(200);
    expect((await approveAudio(app, auth, courseId, lessonId, newAudio)).status).toBe(200);
    const lesson = db.lessons.find((l) => l.id === lessonId)!;
    expect([lesson.approvedSlideDeckVersionId, lesson.approvedAudioVersionId]).toEqual([newDeck, newAudio]);
  });

  it("a STALE deck keeps its existing 409 stale message (the parent check does not shadow the status fence)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "b53-approve-stale@example.com");
    const courseId = await createCourse(app, auth);
    const { lessonId, scriptVersionId } = await seedReadyLesson(courseId);
    const stale = seedApprovedSlideDeck(courseId, lessonId, scriptVersionId, 2, "STALE");
    const res = await approveSlideDeck(app, auth, courseId, lessonId, stale);
    expect(res.status).toBe(409);
    expect(res.body.error?.message).toMatch(/stale/i);
  });
});

// UX-3C.5A.4B.5.3-Fix1 (D22). PREPARED, NOT RUN. Strategy replacement at paid acceptance, through the real routes (fake Prisma).
describe("B5.3-Fix1 strategy replacement at paid job acceptance", () => {
  beforeEach(() => resetFakeDb());
  const setStrategyPointer = (courseId: string, id: string | null) => {
    (db.courses.find((c) => c.id === courseId) as unknown as { approvedStrategyVersionId: string | null }).approvedStrategyVersionId = id;
  };

  it("slides: a quote frozen under strategy A is refused once strategy B replaced it; no job, quote unconsumed, financial state identical; a fresh quote is accepted", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "d22-slides@example.com");
    const workspaceId = workspaceIdFor("d22-slides@example.com");
    await grantCredits(workspaceId, 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedReadyLesson(courseId);
    setStrategyPointer(courseId, "ST-A");
    const quote = await createStageQuote(app, auth, courseId, "slides", lessonId);
    expect(quote.status).toBe(201);
    const before = { jobs: db.generationJobs.length, ledger: db.creditLedgerEntries.length, balance: await getBalance(workspaceId) };
    setStrategyPointer(courseId, "ST-B");
    const res = await createJob(app, auth, courseId, quote.body.quote.id, "d22-slides-sup");
    expect([res.status, res.body.error?.code]).toEqual([409, "QUOTE_BASIS_SUPERSEDED"]);
    expect({ jobs: db.generationJobs.length, ledger: db.creditLedgerEntries.length, balance: await getBalance(workspaceId) }).toEqual(before);
    expect(db.generationJobs.filter((j) => j.quoteId === quote.body.quote.id)).toHaveLength(0);
    const fresh = await createStageQuote(app, auth, courseId, "slides", lessonId);
    expect((await createJob(app, auth, courseId, fresh.body.quote.id, "d22-slides-fresh")).status).toBe(201);
  });

  it("null -> non-null: a quote that explicitly froze NO strategy stays valid when a strategy is approved afterwards (supported null-strategy case)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "d22-null@example.com");
    await grantCredits(workspaceIdFor("d22-null@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedReadyLesson(courseId);
    setStrategyPointer(courseId, null);
    const quote = await createStageQuote(app, auth, courseId, "slides", lessonId);
    expect(quote.status).toBe(201);
    setStrategyPointer(courseId, "ST-B");
    expect((await createJob(app, auth, courseId, quote.body.quote.id, "d22-null-ok")).status).toBe(201);
  });

  it("replay-first idempotency survives strategy replacement: the same key returns the accepted job", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "d22-replay@example.com");
    await grantCredits(workspaceIdFor("d22-replay@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const { lessonId } = await seedReadyLesson(courseId);
    setStrategyPointer(courseId, "ST-A");
    const quote = await createStageQuote(app, auth, courseId, "slides", lessonId);
    const first = await createJob(app, auth, courseId, quote.body.quote.id, "d22-replay");
    expect(first.status).toBe(201);
    setStrategyPointer(courseId, "ST-B");
    const again = await createJob(app, auth, courseId, quote.body.quote.id, "d22-replay");
    expect(again.body.job.id).toBe(first.body.job.id);
    expect(db.generationJobs).toHaveLength(1);
  });
});
