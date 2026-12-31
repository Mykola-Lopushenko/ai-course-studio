import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import os from "node:os";
import path from "node:path";
import { rm, stat } from "node:fs/promises";

// Real files go to an isolated temp dir (same technique as sources.test.ts); only the Prisma layer is faked.
const testStorageDir = path.join(os.tmpdir(), `ai-course-builder-sources-lock-test-${Date.now()}`);
process.env.UPLOAD_STORAGE_DIR = testStorageDir;

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db: fakeDb } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { storageAdapter } = await import("../src/lib/storage");
const { lockSpy, knownRequestError } = await import("./helpers/lockSpy");
const sources = await import("../src/modules/sources/sources.service");

afterAll(async () => {
  await rm(testStorageDir, { recursive: true, force: true });
});

const pdf = (pad = "x"): Buffer => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(pad)]);

async function seedCourse(): Promise<{ workspaceId: string; courseId: string }> {
  const app = createApp();
  const auth = await signInAsMock(app, `a4b2-${Math.random().toString(36).slice(2)}@example.com`);
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "A.4B.2 sources" });
  const courseId = res.body.course.id as string;
  return { workspaceId: fakeDb.courses.find((c) => c.id === courseId)!.workspaceId, courseId };
}

/**
 * Presence is read from the file system itself. `storageAdapter.get()` is NOT a presence probe: it returns a LAZY ReadStream (fs.createReadStream) that opens the file on a later
 * tick, so it resolves for a missing key too (a false "exists"), and the ENOENT then surfaces as an 'error' event on a stream nobody listens to (an unhandled error that
 * Vitest reports). A stat of the real path has neither problem: it opens no stream and only ENOENT means "absent" (any other error is rethrown, never swallowed).
 */
async function fileExists(key: string): Promise<boolean> {
  try {
    return (await stat(path.join(testStorageDir, key))).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

describe("A.4B.2 SourceMaterial writers: Course-first synchronization (fake-backed: proves call order and error mapping, NOT PostgreSQL locking)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  it("note: takes the Course lock (set_config, then FOR NO KEY UPDATE) BEFORE the SourceMaterial insert", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const spy = lockSpy();
    await sources.addNoteSourceMaterial(workspaceId, courseId, { noteText: "n", title: "t" }, spy.db);
    const tx = spy.events.filter((e) => !e.startsWith("db:"));
    expect(tx.slice(0, 3)).toEqual(["lock_timeout", "course.lock", "tx:course.findFirst"]);
    expect(tx.indexOf("course.lock")).toBeLessThan(tx.indexOf("tx:sourceMaterial.create"));
    expect(fakeDb.sourceMaterials).toHaveLength(1);
  });

  it("link: takes the Course lock BEFORE the insert", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const spy = lockSpy();
    await sources.addLinkSourceMaterial(workspaceId, courseId, { url: "https://example.com/a" } as never, spy.db);
    expect(spy.events.indexOf("course.lock")).toBeLessThan(spy.events.indexOf("tx:sourceMaterial.create"));
    expect(fakeDb.sourceMaterials).toHaveLength(1);
  });

  it("upload: stores the file with NO transaction open, then locks the Course BEFORE the Artifact and SourceMaterial inserts", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const spy = lockSpy();
    const realPut = storageAdapter.put.bind(storageAdapter);
    vi.spyOn(storageAdapter, "put").mockImplementation(async (...args: Parameters<typeof realPut>) => {
      spy.events.push("storage.put");
      return realPut(...args);
    });
    const del = vi.spyOn(storageAdapter, "delete");
    const wire = await sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, spy.db);
    // The file store happened strictly before the transaction's first statement: no database lock is held across storage I/O.
    expect(spy.events.indexOf("storage.put")).toBeLessThan(spy.events.indexOf("lock_timeout"));
    expect(spy.events.indexOf("course.lock")).toBeLessThan(spy.events.indexOf("tx:artifact.create"));
    expect(spy.events.indexOf("tx:artifact.create")).toBeLessThan(spy.events.indexOf("tx:sourceMaterial.create"));
    expect(del).not.toHaveBeenCalled();
    expect(wire.kind).toBe("upload");
    expect(fakeDb.artifacts).toHaveLength(1);
  });

  it("delete: locks the Course BEFORE reading or deleting the source", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const note = await sources.addNoteSourceMaterial(workspaceId, courseId, { noteText: "n" }, lockSpy().db);
    const spy = lockSpy();
    await sources.deleteSourceMaterial(workspaceId, courseId, note.id, spy.db);
    expect(spy.events.indexOf("course.lock")).toBeLessThan(spy.events.indexOf("tx:sourceMaterial.findFirst"));
    expect(spy.events.indexOf("tx:sourceMaterial.findFirst")).toBeLessThan(spy.events.indexOf("tx:sourceMaterial.delete"));
    expect(fakeDb.sourceMaterials).toHaveLength(0);
  });

  it("ownership is re-read AFTER the lock: a course that is no longer owned yields 404 and nothing is written (note, link, delete)", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const seeded = await sources.addNoteSourceMaterial(workspaceId, courseId, { noteText: "keep" }, lockSpy().db);
    await expect(sources.addNoteSourceMaterial(workspaceId, courseId, { noteText: "n" }, lockSpy({ ownershipLost: true }).db)).rejects.toMatchObject({ status: 404 });
    await expect(sources.addLinkSourceMaterial(workspaceId, courseId, { url: "https://example.com" } as never, lockSpy({ ownershipLost: true }).db)).rejects.toMatchObject({ status: 404 });
    await expect(sources.deleteSourceMaterial(workspaceId, courseId, seeded.id, lockSpy({ ownershipLost: true }).db)).rejects.toMatchObject({ status: 404 });
    expect(fakeDb.sourceMaterials.map((s) => s.id)).toEqual([seeded.id]);
  });

  it("a foreign workspace is refused before any lock (pre-transaction ownership check unchanged)", async () => {
    const { courseId } = await seedCourse();
    const spy = lockSpy();
    await expect(sources.addNoteSourceMaterial("someone-else", courseId, { noteText: "n" }, spy.db)).rejects.toMatchObject({ status: 404 });
    expect(spy.events).not.toContain("course.lock");
  });

  it("Course-lock contention maps to the existing 503 INTAKE_BUSY for every writer, and nothing is written", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const seeded = await sources.addNoteSourceMaterial(workspaceId, courseId, { noteText: "keep" }, lockSpy().db);
    const busy = { status: 503, errorCode: "INTAKE_BUSY" };
    await expect(sources.addNoteSourceMaterial(workspaceId, courseId, { noteText: "n" }, lockSpy({ lockTimeout: true }).db)).rejects.toMatchObject(busy);
    await expect(sources.addLinkSourceMaterial(workspaceId, courseId, { url: "https://example.com" } as never, lockSpy({ lockTimeout: true }).db)).rejects.toMatchObject(busy);
    await expect(sources.deleteSourceMaterial(workspaceId, courseId, seeded.id, lockSpy({ lockTimeout: true }).db)).rejects.toMatchObject(busy);
    await expect(sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ lockTimeout: true }).db)).rejects.toMatchObject(busy);
    expect(fakeDb.sourceMaterials.map((s) => s.id)).toEqual([seeded.id]);
    expect(fakeDb.artifacts).toHaveLength(0);
  });

  it("test helper guard (F17/F18): fileExists reports real presence and real absence, opens no stream, and does not hide non-ENOENT errors", async () => {
    const key = await storageAdapter.put(Buffer.from("probe"), "probe.txt");
    expect(await fileExists(key)).toBe(true);
    await storageAdapter.delete(key);
    expect(await fileExists(key)).toBe(false); // the old get()-based probe returned true here
    expect(await fileExists(`${key}.never-stored`)).toBe(false);
    await expect(fileExists("\u0000bad")).rejects.toBeDefined(); // not ENOENT: surfaced, not swallowed
  });

  it("upload, definite rollback (lock timeout): deletes ONLY this request's file; an unrelated stored file is untouched", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const unrelatedKey = await storageAdapter.put(Buffer.from("unrelated"), "other.txt");
    const put = vi.spyOn(storageAdapter, "put");
    const del = vi.spyOn(storageAdapter, "delete");
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ lockTimeout: true }).db),
    ).rejects.toMatchObject({ errorCode: "INTAKE_BUSY" });
    const ownKey = await put.mock.results[0]!.value;
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(ownKey);
    expect(await fileExists(ownKey)).toBe(false);
    expect(await fileExists(unrelatedKey)).toBe(true);
    expect(fakeDb.artifacts).toHaveLength(0);
    expect(fakeDb.sourceMaterials).toHaveLength(0);
  });

  it("upload, definite rollback (ownership lost at lock time): 404, own file removed, nothing persisted", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const del = vi.spyOn(storageAdapter, "delete");
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ ownershipLost: true }).db),
    ).rejects.toMatchObject({ status: 404 });
    expect(del).toHaveBeenCalledTimes(1);
    expect(fakeDb.artifacts).toHaveLength(0);
  });

  it("upload, database insert failure after the Artifact insert: the whole transaction rolls back (no Artifact row) and only this file is cleaned", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const del = vi.spyOn(storageAdapter, "delete");
    const spy = lockSpy({ failOn: "tx:sourceMaterial.create", failWith: knownRequestError("P2003") });
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, spy.db),
    ).rejects.toMatchObject({ code: "P2003" });
    expect(fakeDb.artifacts).toHaveLength(0);
    expect(fakeDb.sourceMaterials).toHaveLength(0);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it("upload, cleanup failure after a definite rollback: the ORIGINAL error is rethrown and the failure is logged as FAILED, never as success", async () => {
    const { workspaceId, courseId } = await seedCourse();
    vi.spyOn(storageAdapter, "delete").mockRejectedValue(new Error("disk error"));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ lockTimeout: true }).db),
    ).rejects.toMatchObject({ errorCode: "INTAKE_BUSY" });
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes("cleanup FAILED; orphaned upload remains"))).toBe(true);
    expect(lines.some((l) => /cleaned up|cleanup succeeded/i.test(l))).toBe(false);
  });

  it("upload, cleanup is skipped when an Artifact row already references the key (never deletes a referenced file)", async () => {
    const { workspaceId, courseId } = await seedCourse();
    vi.spyOn(storageAdapter, "put").mockResolvedValue("shared-key");
    const del = vi.spyOn(storageAdapter, "delete");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fakeDb.artifacts.push({ id: "ref", workspaceId, type: "source_upload", storageKey: "shared-key", size: 1, mimeType: "application/pdf", checksum: "c", status: "active", createdAt: new Date() } as never);
    const spy = lockSpy({ failOn: "tx:sourceMaterial.create", failWith: knownRequestError("P2002") });
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, spy.db),
    ).rejects.toMatchObject({ code: "P2002" });
    expect(del).not.toHaveBeenCalled();
    expect(fakeDb.artifacts.map((a) => a.id)).toEqual(["ref"]);
  });

  it("upload, AMBIGUOUS commit that DID commit: returns the committed source as a success and NEVER deletes the file", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const del = vi.spyOn(storageAdapter, "delete");
    const wire = await sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ commit: "ambiguous-after-commit" }).db);
    expect(wire.kind).toBe("upload");
    expect(del).not.toHaveBeenCalled();
    expect(fakeDb.sourceMaterials).toHaveLength(1);
  });

  it("upload, AMBIGUOUS commit with no committed row: outcome NOT proven, the file is KEPT (no destructive cleanup) and the original error is rethrown", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const del = vi.spyOn(storageAdapter, "delete");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ commit: "lost-commit" }).db),
    ).rejects.toThrow(/Connection terminated/);
    expect(del).not.toHaveBeenCalled();
    expect(log.mock.calls.some((c) => String(c[0]).includes("NOT PROVEN"))).toBe(true);
  });

  it("upload, AMBIGUOUS commit and the outcome lookup itself fails: file kept, original error rethrown", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const del = vi.spyOn(storageAdapter, "delete");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      sources.addUploadSourceMaterial(
        workspaceId,
        courseId,
        { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() },
        lockSpy({ commit: "lost-commit", failTopLevel: "db:artifact.findFirst", failWith: new Error("lookup down") }).db,
      ),
    ).rejects.toThrow(/Connection terminated/);
    expect(del).not.toHaveBeenCalled();
  });

  it("F13: classification is by PHASE - an error thrown INSIDE the body (any class, even a plain connection-style Error) is a definite rollback and the file is cleaned", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const del = vi.spyOn(storageAdapter, "delete");
    const spy = lockSpy({ failOn: "tx:sourceMaterial.create", failWith: new Error("Connection terminated unexpectedly") });
    await expect(sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, spy.db)).rejects.toThrow(/Connection terminated/);
    expect(del).toHaveBeenCalledTimes(1);
    expect(fakeDb.artifacts).toHaveLength(0);
  });

  it("F13: classification is by PHASE - a database-looking error code raised AFTER the body completed (P2003 at commit) is AMBIGUOUS: the file is kept, never cleaned", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const del = vi.spyOn(storageAdapter, "delete");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ commit: "lost-commit", commitError: knownRequestError("P2003") }).db),
    ).rejects.toMatchObject({ code: "P2003" });
    expect(del).not.toHaveBeenCalled();
  });

  it("F13: a transaction that NEVER STARTED (body not entered) cannot have committed, so the file of that request is cleaned (only its own key)", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const unrelated = await storageAdapter.put(Buffer.from("unrelated"), "o.txt");
    const put = vi.spyOn(storageAdapter, "put");
    const del = vi.spyOn(storageAdapter, "delete");
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ commit: "ambiguous-before-run" }).db),
    ).rejects.toThrow(/Connection terminated/);
    const ownKey = await put.mock.results[0]!.value;
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(ownKey);
    expect(await fileExists(unrelated)).toBe(true);
  });

  it("F13: a COMMITTED upload whose acknowledgement was lost keeps its database rows AND its file, and is returned as a success", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const del = vi.spyOn(storageAdapter, "delete");
    const wire = await sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy({ commit: "ambiguous-after-commit" }).db);
    expect(del).not.toHaveBeenCalled();
    expect(fakeDb.artifacts).toHaveLength(1);
    expect(fakeDb.sourceMaterials.map((s) => s.id)).toEqual([wire.id]);
    expect(await fileExists(fakeDb.artifacts[0]!.storageKey)).toBe(true);
  });

  it("F13: diagnostic logs never contain the raw storage key, the file name, file content or driver error text", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const put = vi.spyOn(storageAdapter, "put");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(storageAdapter, "delete").mockRejectedValue(new Error("EACCES /secret/path"));
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "secret-name.pdf", declaredMimeType: "application/pdf", buffer: pdf("SECRET-CONTENT") }, lockSpy({ lockTimeout: true }).db),
    ).rejects.toMatchObject({ errorCode: "INTAKE_BUSY" });
    await expect(
      sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "secret-name.pdf", declaredMimeType: "application/pdf", buffer: pdf("SECRET-CONTENT") }, lockSpy({ commit: "lost-commit" }).db),
    ).rejects.toThrow();
    const keys = await Promise.all(put.mock.results.map((r) => r.value as Promise<string>));
    const text = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text.length).toBeGreaterThan(0);
    for (const forbidden of [...keys, "secret-name", "SECRET-CONTENT", "/secret/path", "Connection terminated"]) expect(text).not.toContain(forbidden);
    expect(text).toMatch(/sha256:[0-9a-f]{12}/);
  });

  it("delete: removes the Artifact row and its file only AFTER the transaction; accepted-job inputs and unrelated sources are unchanged", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const up = await sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf("one") }, lockSpy().db);
    const other = await sources.addNoteSourceMaterial(workspaceId, courseId, { noteText: "other" }, lockSpy().db);
    const artifact = fakeDb.artifacts[0]!;
    const frozen = { stageInput: { sourceMaterialIds: [up.id, other.id], sourceMaterials: [{ kind: "UPLOAD", title: "a.pdf" }] } };
    fakeDb.generationJobs.push({ id: "accepted-job", courseId, stage: "brief_analysis", status: "QUEUED", inputSnapshot: structuredClone(frozen) } as never);
    const before = structuredClone(fakeDb.generationJobs);
    const del = vi.spyOn(storageAdapter, "delete");
    await sources.deleteSourceMaterial(workspaceId, courseId, up.id, lockSpy().db);
    expect(del).toHaveBeenCalledWith(artifact.storageKey);
    expect(fakeDb.artifacts).toHaveLength(0);
    expect(fakeDb.sourceMaterials.map((s) => s.id)).toEqual([other.id]);
    expect(fakeDb.generationJobs).toEqual(before);
  });

  it("delete, ambiguous or failed transaction: NOTHING is deleted from storage", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const up = await sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy().db);
    const del = vi.spyOn(storageAdapter, "delete");
    await expect(sources.deleteSourceMaterial(workspaceId, courseId, up.id, lockSpy({ commit: "ambiguous-before-run" }).db)).rejects.toThrow(/Connection terminated/);
    await expect(sources.deleteSourceMaterial(workspaceId, courseId, up.id, lockSpy({ lockTimeout: true }).db)).rejects.toMatchObject({ errorCode: "INTAKE_BUSY" });
    expect(del).not.toHaveBeenCalled();
    expect(fakeDb.artifacts).toHaveLength(1);
    expect(fakeDb.sourceMaterials).toHaveLength(1);
  });

  it("delete: if the Artifact row cannot be deleted the stored file is KEPT, so no remaining row points at a deleted file", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const up = await sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy().db);
    const del = vi.spyOn(storageAdapter, "delete");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await sources.deleteSourceMaterial(workspaceId, courseId, up.id, lockSpy({ failTopLevel: "db:artifact.delete", failWith: new Error("fk") }).db);
    expect(del).not.toHaveBeenCalled();
    expect(fakeDb.sourceMaterials).toHaveLength(0);
  });

  it("F13: delete keeps the stored file when ANOTHER committed Artifact row references the same key (never deletes a still-referenced file)", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const up = await sources.addUploadSourceMaterial(workspaceId, courseId, { fileName: "a.pdf", declaredMimeType: "application/pdf", buffer: pdf() }, lockSpy().db);
    const key = fakeDb.artifacts[0]!.storageKey;
    fakeDb.artifacts.push({ id: "other-ref", workspaceId, type: "other", storageKey: key, size: 1, mimeType: "x", checksum: "c", status: "active", createdAt: new Date() } as never);
    const del = vi.spyOn(storageAdapter, "delete");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await sources.deleteSourceMaterial(workspaceId, courseId, up.id, lockSpy().db);
    expect(del).not.toHaveBeenCalled();
    expect(await fileExists(key)).toBe(true);
    expect(fakeDb.artifacts.map((a) => a.id)).toEqual(["other-ref"]);
  });

  it("delete: an unknown source id is still 404 (existing contract)", async () => {
    const { workspaceId, courseId } = await seedCourse();
    await expect(sources.deleteSourceMaterial(workspaceId, courseId, "nope", lockSpy().db)).rejects.toMatchObject({ status: 404, message: "Source not found" });
  });

  it("archived courses keep the EXISTING behaviour: source writers are not newly rejected (the D7 guard is A.4B.3)", async () => {
    const { workspaceId, courseId } = await seedCourse();
    const course = fakeDb.courses.find((c) => c.id === courseId)!;
    course.status = "ARCHIVED" as never;
    course.archivedAt = new Date();
    const wire = await sources.addNoteSourceMaterial(workspaceId, courseId, { noteText: "still allowed" }, lockSpy().db);
    expect(wire.kind).toBe("note");
  });
});
