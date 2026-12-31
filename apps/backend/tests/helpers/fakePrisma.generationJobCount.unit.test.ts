import { describe, expect, it, beforeEach, vi } from "vitest";

/**
 * UX-3C.5A.4B.5.6 R2-Fix1 (root cause RC1, test infrastructure). The F47 pre-provider preflight proves job ownership with
 * `tx.generationJob.count({ where: { id, status: "RUNNING", lockedBy, claimedAt } })`. The in-memory fake had no `count`, so the preflight
 * (correctly) classified the TypeError as an operational failure and deferred, leaving every dependent-stage job RUNNING. This pins the fake's
 * `count` to the same fence semantics as `updateMany`, so a regression of the fake cannot silently re-create that symptom.
 */
vi.mock("../../src/lib/prisma", async () => {
  const fake = await import("./fake-prisma");
  return { prisma: fake.prisma };
});

const { resetFakeDb, db, prisma } = await import("./fake-prisma");

const T = new Date("2026-01-01T00:00:00.000Z");

function seedJob(over: Record<string, unknown>) {
  db.generationJobs.push({
    id: "job-x",
    status: "RUNNING",
    lockedBy: "worker-1",
    claimedAt: T,
    ...over,
  } as never);
}

describe("fake Prisma generationJob.count (R2-Fix1 RC1)", () => {
  beforeEach(() => resetFakeDb());

  it("counts exactly the job that matches the full ownership fence", async () => {
    seedJob({ id: "job-a" });
    seedJob({ id: "job-b", lockedBy: "worker-2" });
    const where = { id: "job-a", status: "RUNNING", lockedBy: "worker-1", claimedAt: T };
    expect(await prisma.generationJob.count({ where } as never)).toBe(1);
  });

  it("returns 0 when any fence component differs (status, owner, claim time, id)", async () => {
    seedJob({ id: "job-a" });
    const base = { id: "job-a", status: "RUNNING", lockedBy: "worker-1", claimedAt: T };
    expect(await prisma.generationJob.count({ where: { ...base, status: "FAILED" } } as never)).toBe(0);
    expect(await prisma.generationJob.count({ where: { ...base, lockedBy: "worker-9" } } as never)).toBe(0);
    expect(await prisma.generationJob.count({ where: { ...base, claimedAt: new Date(T.getTime() + 1) } } as never)).toBe(0);
    expect(await prisma.generationJob.count({ where: { ...base, id: "other" } } as never)).toBe(0);
  });

  it("supports the AND form used by fenced predicates", async () => {
    seedJob({ id: "job-a" });
    expect(await prisma.generationJob.count({ where: { AND: [{ id: "job-a" }, { status: "RUNNING" }, { lockedBy: "worker-1" }] } } as never)).toBe(1);
    expect(await prisma.generationJob.count({ where: { AND: [{ id: "job-a" }, { status: "QUEUED" }] } } as never)).toBe(0);
  });
});
