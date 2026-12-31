import { describe, expect, it, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import type { AuthedContext } from "./helpers/http";

// Task 3B's sources module writes real files through LocalFilesystemStorageAdapter
// (env.ts's UPLOAD_STORAGE_DIR is not mocked - only the Prisma layer is faked in
// this test suite). Point it at an isolated temp directory for this file's run so
// tests never touch or pollute the project's real storage/uploads folder, and
// clean that directory up afterwards.
const testStorageDir = path.join(os.tmpdir(), `ai-course-builder-sources-test-${Date.now()}`);
process.env.UPLOAD_STORAGE_DIR = testStorageDir;

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { storageAdapter } = await import("../src/lib/storage");
const { prisma } = await import("../src/lib/prisma");

afterAll(async () => {
  await rm(testStorageDir, { recursive: true, force: true });
});

async function createCourse(app: Express, auth: AuthedContext, title = "Sources Test Course") {
  const res = await request(app)
    .post("/api/courses")
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ title });
  return res.body.course.id as string;
}

// A minimal, valid PDF signature (%PDF) padded out - detectAllowedType only
// inspects the first bytes, so this is enough to pass content-based
// validation without needing a real, complete PDF file.
function pdfBytes(padding = "hello world"): Buffer {
  return Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(padding)]);
}

describe("Sources API (Task 3B)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("isolates sources between workspaces: a stranger cannot list, upload to, or delete from another course", async () => {
    const app = createApp();
    const ownerAuth = await signInAsMock(app, "src-owner@example.com");
    const courseId = await createCourse(app, ownerAuth);
    await request(app)
      .post(`/api/courses/${courseId}/sources/note`)
      .set("Cookie", ownerAuth.cookieHeader)
      .set("X-CSRF-Token", ownerAuth.csrfToken)
      .send({ noteText: "Owner's note" });

    const strangerAuth = await signInAsMock(app, "src-stranger@example.com");

    const listRes = await request(app)
      .get(`/api/courses/${courseId}/sources`)
      .set("Cookie", strangerAuth.cookieHeader);
    expect(listRes.status).toBe(404);

    const uploadRes = await request(app)
      .post(`/api/courses/${courseId}/sources/upload`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken)
      .send({ fileName: "x.pdf", mimeType: "application/pdf", dataBase64: pdfBytes().toString("base64") });
    expect(uploadRes.status).toBe(404);

    const sourceRow = db.sourceMaterials.find((s) => s.courseId === courseId)!;
    const deleteRes = await request(app)
      .delete(`/api/courses/${courseId}/sources/${sourceRow.id}`)
      .set("Cookie", strangerAuth.cookieHeader)
      .set("X-CSRF-Token", strangerAuth.csrfToken);
    expect(deleteRes.status).toBe(404);
  });

  it("persists a valid upload with correct Artifact metadata (size, mime type, checksum) and a display fileName", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "src-upload@example.com");
    const courseId = await createCourse(app, auth);

    const bytes = pdfBytes("some pdf content");
    const res = await request(app)
      .post(`/api/courses/${courseId}/sources/upload`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ fileName: "my-notes.pdf", mimeType: "application/pdf", dataBase64: bytes.toString("base64") });

    expect(res.status).toBe(201);
    expect(res.body.source.kind).toBe("upload");
    expect(res.body.source.status).toBe("ready");
    expect(res.body.source.fileName).toBe("my-notes.pdf");
    expect(res.body.source.fileSize).toBe(bytes.length);
    expect(res.body.source.mimeType).toBe("application/pdf");

    const artifact = db.artifacts.find((a) => a.id === res.body.source.artifactId);
    expect(artifact).toBeDefined();
    expect(artifact?.size).toBe(bytes.length);
    expect(artifact?.mimeType).toBe("application/pdf");
    expect(artifact?.checksum).toHaveLength(64); // sha256 hex digest
    // storageKey is opaque (random), never the original filename.
    expect(artifact?.storageKey).not.toContain("my-notes");
  });

  it("rejects a file whose content signature does not match any allowed type, regardless of the declared MIME type", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "src-badtype@example.com");
    const courseId = await createCourse(app, auth);

    // Declares itself as a PDF, but the bytes are plain text with no
    // recognized magic-byte signature - detection is content-based, not
    // trust-the-client-header based.
    const bytes = Buffer.from("just some plain text, not actually a pdf");
    const res = await request(app)
      .post(`/api/courses/${courseId}/sources/upload`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ fileName: "fake.pdf", mimeType: "application/pdf", dataBase64: bytes.toString("base64") });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/unsupported|unrecognized/i);
    expect(db.sourceMaterials).toHaveLength(0);
  });

  it("rejects an upload larger than MAX_UPLOAD_SIZE_BYTES", async () => {
    const { MAX_UPLOAD_SIZE_BYTES } = await import("@ai-course-builder/shared");
    const app = createApp();
    const auth = await signInAsMock(app, "src-toobig@example.com");
    const courseId = await createCourse(app, auth);

    const oversized = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(MAX_UPLOAD_SIZE_BYTES)]);
    const res = await request(app)
      .post(`/api/courses/${courseId}/sources/upload`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ fileName: "huge.pdf", mimeType: "application/pdf", dataBase64: oversized.toString("base64") });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/exceeds/i);
    expect(db.sourceMaterials).toHaveLength(0);
  });

  it("creates link and note sources directly, with no artifact involved", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "src-linknote@example.com");
    const courseId = await createCourse(app, auth);

    const linkRes = await request(app)
      .post(`/api/courses/${courseId}/sources/link`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ url: "https://example.com/article", title: "An article" });
    expect(linkRes.status).toBe(201);
    expect(linkRes.body.source.kind).toBe("link");
    expect(linkRes.body.source.url).toBe("https://example.com/article");
    expect(linkRes.body.source.artifactId).toBeNull();

    const noteRes = await request(app)
      .post(`/api/courses/${courseId}/sources/note`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ noteText: "Some free-form notes." });
    expect(noteRes.status).toBe(201);
    expect(noteRes.body.source.kind).toBe("note");
    expect(noteRes.body.source.noteText).toBe("Some free-form notes.");

    const listRes = await request(app).get(`/api/courses/${courseId}/sources`).set("Cookie", auth.cookieHeader);
    expect(listRes.body.sources).toHaveLength(2);
  });

  it("deletes a source and its underlying artifact/file for an upload", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "src-delete@example.com");
    const courseId = await createCourse(app, auth);

    const uploadRes = await request(app)
      .post(`/api/courses/${courseId}/sources/upload`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ fileName: "to-delete.pdf", mimeType: "application/pdf", dataBase64: pdfBytes().toString("base64") });
    const sourceId = uploadRes.body.source.id as string;
    const artifactId = uploadRes.body.source.artifactId as string;

    const deleteRes = await request(app)
      .delete(`/api/courses/${courseId}/sources/${sourceId}`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken);
    expect(deleteRes.status).toBe(204);

    expect(db.sourceMaterials.find((s) => s.id === sourceId)).toBeUndefined();
    expect(db.artifacts.find((a) => a.id === artifactId)).toBeUndefined();

    const listRes = await request(app).get(`/api/courses/${courseId}/sources`).set("Cookie", auth.cookieHeader);
    expect(listRes.body.sources).toHaveLength(0);
  });

  it("cleans up the just-stored file when the DB write fails after storage succeeds", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "src-dbfail@example.com");
    const courseId = await createCourse(app, auth);

    const deleteSpy = vi.spyOn(storageAdapter, "delete");
    // Simulate a DB failure on the second write of the upload transaction
    // (Artifact succeeds, SourceMaterial fails) - per the approved plan's
    // decision 10, the file is already durably stored by this point, so the
    // service must best-effort delete it rather than leave an orphaned file
    // with no DB row pointing at it.
    const originalCreate = prisma.sourceMaterial.create;
    prisma.sourceMaterial.create = vi.fn(async () => {
      throw new Error("simulated DB failure after storage succeeded");
    }) as typeof prisma.sourceMaterial.create;

    try {
      const res = await request(app)
        .post(`/api/courses/${courseId}/sources/upload`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ fileName: "will-fail.pdf", mimeType: "application/pdf", dataBase64: pdfBytes().toString("base64") });

      expect(res.status).toBe(500);
      expect(db.sourceMaterials).toHaveLength(0);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      // Note: this in-memory fake $transaction does not model real Postgres
      // rollback, so it cannot assert that the Artifact row itself was rolled
      // back (a real $transaction would roll it back atomically with the
      // failed SourceMaterial insert). What this test does verify - the
      // storage-layer cleanup in the catch block actually running - is the
      // Task 3B-specific behavior decision 10 added on top of that DB
      // transaction, and is unaffected by the fake's simplification.
    } finally {
      prisma.sourceMaterial.create = originalCreate;
    }
  });

  it("requires the CSRF header on every mutating sources route", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "src-csrf@example.com");
    const courseId = await createCourse(app, auth);

    const uploadRes = await request(app)
      .post(`/api/courses/${courseId}/sources/upload`)
      .set("Cookie", auth.cookieHeader)
      .send({ fileName: "x.pdf", mimeType: "application/pdf", dataBase64: pdfBytes().toString("base64") });
    expect(uploadRes.status).toBe(403);

    const linkRes = await request(app)
      .post(`/api/courses/${courseId}/sources/link`)
      .set("Cookie", auth.cookieHeader)
      .send({ url: "https://example.com" });
    expect(linkRes.status).toBe(403);

    const noteRes = await request(app)
      .post(`/api/courses/${courseId}/sources/note`)
      .set("Cookie", auth.cookieHeader)
      .send({ noteText: "no csrf token" });
    expect(noteRes.status).toBe(403);

    const noteWithCsrf = await request(app)
      .post(`/api/courses/${courseId}/sources/note`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ noteText: "has csrf token" });
    const deleteRes = await request(app)
      .delete(`/api/courses/${courseId}/sources/${noteWithCsrf.body.source.id}`)
      .set("Cookie", auth.cookieHeader);
    expect(deleteRes.status).toBe(403);
  });
});
