import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db: fakeDb } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { lockSpy } = await import("./helpers/lockSpy");
const courses = await import("../src/modules/courses/courses.service");

async function seed(): Promise<{ workspaceId: string; courseId: string; cookie: string; csrf: string }> {
  const app = createApp();
  const auth = await signInAsMock(app, `a4b2-arch-${Math.random().toString(36).slice(2)}@example.com`);
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "A.4B.2 archive" });
  const courseId = res.body.course.id as string;
  return { workspaceId: fakeDb.courses.find((c) => c.id === courseId)!.workspaceId, courseId, cookie: auth.cookieHeader, csrf: auth.csrfToken };
}

describe("A.4B.2 archiveCourse: Course-first synchronization (fake-backed: proves call order, error mapping and contracts, NOT PostgreSQL locking)", () => {
  beforeEach(() => resetFakeDb());

  it("takes the Course lock (set_config, then FOR NO KEY UPDATE) and re-reads the owned course BEFORE the archive UPDATE", async () => {
    const { workspaceId, courseId } = await seed();
    const spy = lockSpy();
    const archived = await courses.archiveCourse(workspaceId, courseId, spy.db);
    const tx = spy.events;
    expect(tx.slice(0, 3)).toEqual(["lock_timeout", "course.lock", "tx:course.findFirst"]);
    expect(tx.indexOf("tx:course.findFirst")).toBeLessThan(tx.indexOf("tx:course.update"));
    expect(archived.status).toBe("ARCHIVED");
    expect(archived.archivedAt).toBeInstanceOf(Date);
  });

  it("revalidates ownership inside the transaction: a lost or foreign course is 404 and nothing is written", async () => {
    const { workspaceId, courseId } = await seed();
    await expect(courses.archiveCourse(workspaceId, courseId, lockSpy({ ownershipLost: true }).db)).rejects.toMatchObject({ status: 404 });
    await expect(courses.archiveCourse("another-workspace", courseId, lockSpy().db)).rejects.toMatchObject({ status: 404 });
    expect(fakeDb.courses.find((c) => c.id === courseId)!.status).not.toBe("ARCHIVED");
  });

  it("lock contention maps to the existing 503 INTAKE_BUSY and the course is not archived", async () => {
    const { workspaceId, courseId } = await seed();
    await expect(courses.archiveCourse(workspaceId, courseId, lockSpy({ lockTimeout: true }).db)).rejects.toMatchObject({ status: 503, errorCode: "INTAKE_BUSY" });
    expect(fakeDb.courses.find((c) => c.id === courseId)!.archivedAt).toBeNull();
  });

  it("archive -> restore -> archive keeps the existing semantics (restore decides IN_PROGRESS/DRAFT from intakeCompletedAt; archive is idempotent)", async () => {
    const { workspaceId, courseId } = await seed();
    await courses.archiveCourse(workspaceId, courseId, lockSpy().db);
    const second = await courses.archiveCourse(workspaceId, courseId, lockSpy().db);
    expect(second.status).toBe("ARCHIVED");
    const restored = await courses.restoreCourse(workspaceId, courseId, lockSpy().db);
    expect(restored.archivedAt).toBeNull();
    expect(["DRAFT", "IN_PROGRESS"]).toContain(restored.status);
    const again = await courses.archiveCourse(workspaceId, courseId, lockSpy().db);
    expect(again.status).toBe("ARCHIVED");
  });

  it("archive and restore use the SAME lock statements in the same order (what lets them serialize on PostgreSQL)", async () => {
    const { workspaceId, courseId } = await seed();
    const a = lockSpy();
    const r = lockSpy();
    await courses.archiveCourse(workspaceId, courseId, a.db);
    await courses.restoreCourse(workspaceId, courseId, r.db);
    expect(a.events.slice(0, 3)).toEqual(r.events.slice(0, 3));
  });

  it("changes no job, ledger or balance row and cancels/settles/refunds nothing (accepted jobs keep their financial contracts)", async () => {
    const { workspaceId, courseId } = await seed();
    fakeDb.generationJobs.push({ id: "j1", courseId, stage: "brief_analysis", status: "QUEUED", inputSnapshot: { a: 1 } } as never);
    fakeDb.creditLedgerEntries.push({ id: "l1", workspaceId, type: "RESERVE", amount: 5, jobId: "j1" } as never);
    fakeDb.workspaceCreditBalances.push({ workspaceId, balance: 10, reserved: 5 } as never);
    const before = structuredClone({ j: fakeDb.generationJobs, l: fakeDb.creditLedgerEntries, b: fakeDb.workspaceCreditBalances });
    await courses.archiveCourse(workspaceId, courseId, lockSpy().db);
    expect(structuredClone({ j: fakeDb.generationJobs, l: fakeDb.creditLedgerEntries, b: fakeDb.workspaceCreditBalances })).toEqual(before);
  });

  it("the HTTP archive and restore response contracts are unchanged", async () => {
    const { courseId, cookie, csrf } = await seed();
    const app = createApp();
    const archiveRes = await request(app).post(`/api/courses/${courseId}/archive`).set("Cookie", cookie).set("X-CSRF-Token", csrf);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.course.status).toBe("archived");
    const restoreRes = await request(app).post(`/api/courses/${courseId}/restore`).set("Cookie", cookie).set("X-CSRF-Token", csrf);
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.course.status).not.toBe("archived");
    const missing = await request(app).post(`/api/courses/does-not-exist/archive`).set("Cookie", cookie).set("X-CSRF-Token", csrf);
    expect(missing.status).toBe(404);
  });
});
