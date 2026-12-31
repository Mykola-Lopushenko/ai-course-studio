import { describe, expect, it, beforeEach, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import { access } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

// Isolated storage directory, set BEFORE the env module is first imported (same pattern as sources.courseLock.test.ts).
process.env.UPLOAD_STORAGE_DIR = mkdtempSync(path.join(os.tmpdir(), "f45-storage-"));

const { env } = await import("../src/config/env");
const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { pollOnce } = await import("../src/modules/generation/generation.worker");
const { storageAdapter } = await import("../src/lib/storage");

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

// ---------------------------------------------------------------------------
// UX-3C.5A.4B.5.2 (F45) - STATIC TEST PREPARATION: authored without execution.
// Both fake-backed (in-memory fake Prisma, real LocalFilesystemStorageAdapter on an isolated temp dir).
//
// "Commit then throw": the wrapper below lets the REAL (fake-DB) publication transaction commit and then throws, which deterministically simulates a LOST
// ACKNOWLEDGEMENT. It is a SIMULATION, not a real network disconnection; the PostgreSQL file does the same against a real database.
// ---------------------------------------------------------------------------

async function createVoiceQuote(app: Express, auth: AuthedContext, courseId: string, lessonId: string) {
  return request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage: "voice", stageInput: { lessonId, voiceId: "mock-voice-alex" } });
}

async function fileExists(storageKey: string): Promise<boolean> {
  try {
    await access(path.resolve(env.UPLOAD_STORAGE_DIR, storageKey));
    return true;
  } catch {
    return false;
  }
}

/** Everything that must NOT change because of storage cleanup: job terminal state, balance, reservation and the job's ledger entries. */
async function financialState(workspaceId: string, jobId: string) {
  const job = db.generationJobs.find((j) => j.id === jobId)!;
  const balance = await getBalance(workspaceId);
  return {
    status: job.status,
    errorCode: job.errorCode ?? null,
    availableCredits: balance.availableCredits,
    reservedCredits: balance.reservedCredits,
    ledger: db.creditLedgerEntries
      .filter((e) => e.jobId === jobId)
      .map((e) => `${e.type}:${e.amount}`)
      .sort(),
  };
}

type Kind = {
  name: "voice" | "video";
  fileName: string;
  seed: (courseId: string) => Promise<string>;
  quote: (app: Express, auth: AuthedContext, courseId: string, lessonId: string) => ReturnType<typeof createVoiceQuote>;
  versionRows: () => number;
};

const KINDS: Kind[] = [
  {
    name: "voice",
    fileName: "narration.mp3",
    seed: async (courseId) => (await seedLessonWithApprovedScript(courseId)).lessonId,
    quote: createVoiceQuote,
    versionRows: () => db.audioVersions.length,
  },
  {
    name: "video",
    fileName: "video.mp4",
    seed: async (courseId) => (await seedReadyLesson(courseId)).lessonId,
    quote: createVideoQuote,
    versionRows: () => db.videoVersions.length,
  },
];

describe.each(KINDS)("F45 storage cleanup after the $name publication transaction", (kind) => {
  let app: Express;
  let workspaceId: string;
  let courseId: string;
  let jobId: string;
  let stagedKeys: string[];
  // D75 (B5.6-Fix2): the intended failure boundary is AFTER the provider / renderer staged its file, i.e. AFTER the production preflight transaction succeeded. `onStaged` runs right after the
  // staged file is written; `afterStaging` identifies the publication-phase transactions (the preflight is the only transaction that precedes staging). The preflight itself is NOT bypassed.
  let onStaged: (() => void) | null = null;
  const afterStaging = () => stagedKeys.length > 0;
  /** Removes the Course exactly when the file has been staged (so the preflight succeeded and the publication transaction then fails on the missing Course). Returns the restore. */
  function removeCourseOnceStaged(): () => void {
    let removed: (typeof db.courses)[number] | undefined;
    onStaged = () => {
      const i = db.courses.findIndex((c) => c.id === courseId);
      removed = db.courses.splice(i, 1)[0];
    };
    return () => {
      if (removed) db.courses.push(removed);
    };
  }

  beforeEach(async () => {
    resetFakeDb();
    vi.restoreAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    stagedKeys = [];
    onStaged = null;
    const realPut = storageAdapter.put.bind(storageAdapter);
    vi.spyOn(storageAdapter, "put").mockImplementation(async (...args: Parameters<typeof storageAdapter.put>) => {
      const key = await realPut(...args);
      if (String(args[1]) === kind.fileName) {
        stagedKeys.push(key);
        onStaged?.();
      }
      return key;
    });
    app = createApp();
    const email = `f45-${kind.name}@example.com`;
    const auth = await signInAsMock(app, email);
    workspaceId = workspaceIdFor(email);
    await grantCredits(workspaceId, 1000);
    courseId = await createCourse(app, auth);
    const lessonId = await kind.seed(courseId);
    const quoteRes = await kind.quote(app, auth, courseId, lessonId);
    expect(quoteRes.status).toBe(201);
    const jobRes = await createJob(app, auth, courseId, quoteRes.body.quote.id, `f45-${kind.name}`);
    expect(jobRes.status).toBe(201);
    jobId = jobRes.body.job.id;
  });

  /** Wraps prisma.$transaction: the FIRST transaction that wrote a SUCCEEDED job commits for real, then the acknowledgement is "lost". */
  function loseAcknowledgementOfPublication() {
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    let thrown = false;
    vi.spyOn(prisma, "$transaction").mockImplementation((async (...a: unknown[]) => {
      const result = await real(...a);
      if (!thrown && db.generationJobs.find((j) => j.id === jobId)?.status === "SUCCEEDED") {
        thrown = true;
        throw new Error("simulated: connection lost after COMMIT (acknowledgement never received)");
      }
      return result;
    }) as never);
  }

  // 1
  it("a successful publication retains the file and its committed references", async () => {
    const deleteSpy = vi.spyOn(storageAdapter, "delete");
    await pollOnce("worker-1");
    expect(stagedKeys).toHaveLength(1);
    expect((await financialState(workspaceId, jobId)).status).toBe("SUCCEEDED");
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await fileExists(stagedKeys[0])).toBe(true);
    expect(db.artifacts.filter((a) => a.storageKey === stagedKeys[0])).toHaveLength(1);
    expect(kind.versionRows()).toBeGreaterThan(0);
  });

  // 2 + 10 (failure inside the publication): confirmed rollback AND a claimed failure fence permit cleanup.
  it("a rolled-back publication followed by a successful fenced failure deletes the unreferenced file", async () => {
    const restoreCourse = removeCourseOnceStaged();
    await pollOnce("worker-1");
    restoreCourse();
    expect(stagedKeys).toHaveLength(1);
    const state = await financialState(workspaceId, jobId);
    expect(state.status).toBe("FAILED");
    expect(state.reservedCredits).toBe(0);
    expect(state.availableCredits).toBe(1000);
    expect(state.ledger.some((l) => l.startsWith("RESERVE") || l.startsWith("reserve"))).toBe(true);
    expect(db.artifacts.filter((a) => a.storageKey === stagedKeys[0])).toHaveLength(0);
    expect(kind.versionRows()).toBe(0);
    expect(await fileExists(stagedKeys[0])).toBe(false);
  });

  // 3 + 4: the commit succeeded, the acknowledgement was lost, the fence then finds the job no longer RUNNING (ownership "lost" to the committed publication).
  it("a committed publication with a lost acknowledgement preserves the file and every committed reference, and keeps the job SUCCEEDED", async () => {
    const deleteSpy = vi.spyOn(storageAdapter, "delete");
    loseAcknowledgementOfPublication();
    await pollOnce("worker-1");
    const state = await financialState(workspaceId, jobId);
    expect(state.status).toBe("SUCCEEDED");
    expect(state.reservedCredits).toBe(0);
    expect(state.ledger.filter((l) => l.startsWith("charge") || l.startsWith("CHARGE"))).toHaveLength(1);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await fileExists(stagedKeys[0])).toBe(true);
    expect(db.artifacts.filter((a) => a.storageKey === stagedKeys[0])).toHaveLength(1);
    expect(kind.versionRows()).toBeGreaterThan(0);
  });

  // The same lost acknowledgement must not repeat settlement or the provider call.
  it("a lost acknowledgement does not repeat settlement or the provider spend", async () => {
    loseAcknowledgementOfPublication();
    await pollOnce("worker-1");
    const first = await financialState(workspaceId, jobId);
    await pollOnce("worker-1");
    const second = await financialState(workspaceId, jobId);
    expect(second).toEqual(first);
    expect(stagedKeys).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // B5.6-Fix3 (H15): the PREFLIGHT boundary for voice / video through the real `pollOnce` -> `runClaimedJob`. Nothing may be staged (no provider / renderer call) and the financial outcome is exact.
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  describe("preflight boundary (nothing is staged before the preflight succeeds)", () => {
    const supersedeBasis = () => {
      const job = db.generationJobs.find((j) => j.id === jobId)!;
      const lesson = db.lessons.find((l) => l.courseId === courseId)!;
      if (kind.name === "voice") lesson.approvedScriptVersionId = "a-newer-approved-script"; // the frozen script is no longer the approved pointer
      else lesson.approvedAudioVersionId = null; // the frozen audio is no longer the approved pointer
      return job;
    };

    it("SUPERSEDED basis: FAILED_VALIDATION / PREFLIGHT_BASIS_SUPERSEDED, nothing staged, no Artifact / version, exactly one full RELEASE", async () => {
      supersedeBasis();
      await pollOnce("worker-1");
      expect(stagedKeys).toHaveLength(0);
      const state = await financialState(workspaceId, jobId);
      expect([state.status, state.errorCode]).toEqual(["FAILED_VALIDATION", "PREFLIGHT_BASIS_SUPERSEDED"]);
      expect([state.availableCredits, state.reservedCredits]).toEqual([1000, 0]);
      expect(state.ledger.filter((l) => l.startsWith("RELEASE") || l.startsWith("release"))).toHaveLength(1);
      expect(state.ledger.filter((l) => l.startsWith("CHARGE") || l.startsWith("charge"))).toHaveLength(0);
      expect(db.artifacts).toHaveLength(0);
      expect(kind.versionRows()).toBe(0);
    });

    it("CORRUPT snapshot: OPERATOR_HOLD, nothing staged, the reservation is preserved (no release, no charge)", async () => {
      const reservedBefore = (await financialState(workspaceId, jobId)).reservedCredits;
      expect(reservedBefore).toBeGreaterThan(0);
      db.generationJobs.find((j) => j.id === jobId)!.inputSnapshot = {} as never;
      await pollOnce("worker-1");
      expect(stagedKeys).toHaveLength(0);
      const state = await financialState(workspaceId, jobId);
      expect([state.status, state.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_SNAPSHOT_INVALID"]);
      expect(state.reservedCredits).toBe(reservedBefore);
      expect(state.ledger).toHaveLength(1);
      expect(db.artifacts).toHaveLength(0);
    });

    it("UNCONFIRMED evidence: OPERATOR_HOLD / COMPLETION_EVIDENCE_UNCONFIRMED, nothing staged, reservation preserved", async () => {
      db.creditLedgerEntries.find((e) => e.jobId === jobId && String(e.type).toUpperCase() === "RESERVE")!.amount = 7;
      await pollOnce("worker-1");
      expect(stagedKeys).toHaveLength(0);
      const state = await financialState(workspaceId, jobId);
      expect([state.status, state.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_EVIDENCE_UNCONFIRMED"]);
      expect(state.ledger).toHaveLength(1);
      expect(state.ledger[0]).toMatch(/:7$/);
    });

    it("TRANSIENT preflight failure: nothing staged, the job stays RUNNING, the reservation is untouched", async () => {
      const before = await financialState(workspaceId, jobId);
      vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("57P01 terminating connection due to administrator command"));
      await pollOnce("worker-1");
      expect(stagedKeys).toHaveLength(0);
      const state = await financialState(workspaceId, jobId);
      expect(state.status).toBe("RUNNING");
      expect(state).toEqual({ ...before, status: "RUNNING" });
    });
  });

  // 5 + 6: the success-path ownership-lost branch (body wrote nothing) must still not delete a key some committed Artifact references (shared / reused key).
  it("never deletes a key that a committed Artifact references (reused or shared key), even on the ownership-lost path", async () => {
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    let first = true;
    vi.spyOn(prisma, "$transaction").mockImplementation((async (...a: unknown[]) => {
      if (first && afterStaging()) {
        first = false;
        // Another execution/stage already holds a committed reference to the key, and the job is no longer RUNNING.
        db.artifacts.push({ id: "shared-artifact", workspaceId, type: "other", storageKey: stagedKeys[0], size: 1, mimeType: "application/octet-stream", checksum: "x", status: "active", createdAt: new Date() });
        db.generationJobs.find((j) => j.id === jobId)!.status = "CANCELLED";
      }
      return real(...a);
    }) as never);
    const deleteSpy = vi.spyOn(storageAdapter, "delete");
    await pollOnce("worker-1");
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await fileExists(stagedKeys[0])).toBe(true);
    expect(db.artifacts.filter((a) => a.storageKey === stagedKeys[0])).toHaveLength(1);
    expect(db.generationJobs.find((j) => j.id === jobId)!.status).toBe("CANCELLED");
  });

  // 4 (ownership loss without any reference): body wrote nothing -> nothing references the file -> deletion is verified safe.
  it("ownership lost before the body wrote anything deletes only the unreferenced file and leaves the job untouched", async () => {
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    let first = true;
    vi.spyOn(prisma, "$transaction").mockImplementation((async (...a: unknown[]) => {
      if (first && afterStaging()) {
        first = false;
        db.generationJobs.find((j) => j.id === jobId)!.status = "CANCELLED";
      }
      return real(...a);
    }) as never);
    await pollOnce("worker-1");
    expect(db.generationJobs.find((j) => j.id === jobId)!.status).toBe("CANCELLED");
    expect(db.artifacts.filter((a) => a.storageKey === stagedKeys[0])).toHaveLength(0);
    expect(await fileExists(stagedKeys[0])).toBe(false);
  });

  // 7: a verification-read failure preserves the file.
  it("preserves the file when the Artifact verification read fails", async () => {
    const restoreCourse = removeCourseOnceStaged();
    vi.spyOn(prisma.artifact, "findFirst").mockRejectedValue(new Error("verification read unavailable"));
    await pollOnce("worker-1");
    restoreCourse();
    expect(db.generationJobs.find((j) => j.id === jobId)!.status).toBe("FAILED");
    expect(await fileExists(stagedKeys[0])).toBe(true);
  });

  // 8: the fenced failure transaction itself errors -> job state unknown -> preserve and propagate the error.
  it("preserves the file when the fenced failure transaction itself throws", async () => {
    const restoreCourse = removeCourseOnceStaged();
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    let calls = 0;
    vi.spyOn(prisma, "$transaction").mockImplementation((async (...a: unknown[]) => {
      if (!afterStaging()) return real(...a); // the production preflight transaction (before any file is staged) runs for real and is not counted
      calls += 1;
      if (calls >= 2) throw new Error("failure transaction unavailable");
      return real(...a);
    }) as never);
    await expect(pollOnce("worker-1")).rejects.toThrow(/failure transaction unavailable/);
    restoreCourse();
    expect(await fileExists(stagedKeys[0])).toBe(true);
    expect(db.generationJobs.find((j) => j.id === jobId)!.status).toBe("RUNNING");
  });

  // 9: a storage deletion failure changes no job / balance / ledger outcome and never repeats settlement.
  it("a storage deletion failure does not change the terminal job outcome, the balance or the ledger", async () => {
    const restoreCourse = removeCourseOnceStaged();
    vi.spyOn(storageAdapter, "delete").mockRejectedValue(new Error("disk error"));
    await pollOnce("worker-1");
    restoreCourse();
    const state = await financialState(workspaceId, jobId);
    expect(state.status).toBe("FAILED");
    expect(state.reservedCredits).toBe(0);
    expect(state.availableCredits).toBe(1000);
    expect(state.ledger.filter((l) => /release/i.test(l))).toHaveLength(1);
    expect(await fileExists(stagedKeys[0])).toBe(true);
  });
});
