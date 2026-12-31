import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma: fakePrisma } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { pollOnce } = await import("../src/modules/generation/generation.worker");
const { createGenerationJob, createGenerationQuote } = await import("../src/modules/generation/generation.service");
const { approveStrategyVersion, waiveStrategyVersion, isOutlineReady } = await import("../src/modules/strategy/strategy.service");
const {
  addOutlineLesson,
  addOutlineModule,
  addOutlineTopic,
  approveOutlineVersion,
  deleteOutlineLesson,
  deleteOutlineModule,
  deleteOutlineTopic,
  editOutlineLesson,
  editOutlineModule,
  editOutlineTopic,
  reorderOutlineLessons,
  reorderOutlineModules,
  reorderOutlineTopics,
  setLessonReviewStatus,
  setModuleReviewStatus,
  getOutlineVersion,
  listOutlineVersions,
  restoreOutlineVersion,
  waiveOutlineVersion,
} = await import("../src/modules/outline/outline.service");

/**
 * UX-3C.5A.4A.2a regression tests (fake in-memory database; PREPARED, NOT RUN by the implementer). The fake has NO locks and NO isolation: these tests prove ORDERING of calls
 * (the Course lock is the first statement of every protected transaction), re-read-inside-the-transaction behavior, compare-and-set misses, rollback of a failed multi-write unit and
 * the validation rules. Real concurrency guarantees are in canonicalConsistency.a4a2a.postgres.integration.test.ts.
 */

type StageStatus = "NOT_STARTED" | "IN_REVIEW" | "APPROVED" | "WAIVED" | "STALE";

interface Ctx {
  app: Express;
  auth: AuthedContext;
  workspaceId: string;
  userId: string;
  courseId: string;
}

async function setup(email: string): Promise<Ctx> {
  const app = createApp();
  const auth = await signInAsMock(app, email);
  const user = db.users.find((u) => u.email === email)!;
  const workspaceId = db.workspaces.find((w) => w.ownerId === user.id)!.id;
  await grantCredits(workspaceId, 1000);
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "A4A2a" });
  return { app, auth, workspaceId, userId: user.id, courseId: res.body.course.id as string };
}

function seedCanonical(courseId: string, version: number, status: StageStatus = "APPROVED"): string {
  const id = `cbv-${courseId}-v${version}`;
  db.canonicalBriefVersions.push({
    id, courseId, version, basisBriefVersionId: null, contentJson: {}, aiAnalysisJson: null, status,
    confirmedAt: status === "APPROVED" ? new Date() : null, createdAt: new Date(),
  } as never);
  return id;
}

function seedStrategy(courseId: string, canonicalId: string, o: { version?: number; status?: StageStatus; selected?: boolean } = {}): string {
  const version = o.version ?? 1;
  const id = `sv-${courseId}-v${version}`;
  db.strategyOptions.push({ id: `so-${id}`, strategyVersionId: id, label: "A", generatedContentJson: {}, editedContentJson: null, createdAt: new Date() } as never);
  db.strategyVersions.push({
    id, courseId, canonicalBriefVersionId: canonicalId, researchRunId: null, generationJobId: null, version, inputsJson: null, strategyJson: {},
    approvalStatus: o.status ?? "IN_REVIEW", selectedOptionId: o.selected === false ? null : `so-${id}`, approvedAt: null, createdAt: new Date(),
  } as never);
  return id;
}

function seedOutlineRow(courseId: string, canonicalId: string, o: { version: number; status: StageStatus; strategyVersionId?: string | null }): string {
  const id = `ov-${courseId}-v${o.version}`;
  db.outlineVersions.push({
    id, courseId, canonicalBriefVersionId: canonicalId, researchRunId: null, strategyVersionId: o.strategyVersionId ?? null, generationJobId: null,
    version: o.version, title: "T", summary: null, status: o.status, totalDuration: null, createdAt: new Date(),
  } as never);
  return id;
}

const course = (id: string) => db.courses.find((c) => c.id === id)!;
const archive = (id: string) => {
  course(id).archivedAt = new Date();
  course(id).status = "ARCHIVED";
};
const strategy = (id: string) => db.strategyVersions.find((v) => v.id === id)!;
const outline = (id: string) => db.outlineVersions.find((v) => v.id === id)!;

/** Index of the Course row lock among the recorded raw queries (its own invocation order), or -1. */
function courseLockOrder(spy: { mock: { calls: unknown[][]; invocationCallOrder: number[] } }): number {
  const i = spy.mock.calls.findIndex((c) => Array.isArray(c[0]) && (c[0] as string[]).join("?").includes("FOR NO KEY UPDATE"));
  return i === -1 ? -1 : spy.mock.invocationCallOrder[i]!;
}

/** quote -> job -> worker for an outline (needs an approved strategy and a current canonical brief); returns the outline version id. */
async function runOutline(ctx: Ctx, key = "k1"): Promise<string> {
  const q = await createGenerationQuote(ctx.workspaceId, ctx.courseId, "outline");
  const job = await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: q.id, idempotencyKey: key });
  expect(await pollOnce("worker-1")).toBe(true);
  return db.generationJobs.find((j) => j.id === job.id)!.targetId as string;
}

/** A course with a current canonical brief, an approved strategy and one generated + approved outline. */
async function approvedOutlineFixture(email: string) {
  const ctx = await setup(email);
  const canonicalId = seedCanonical(ctx.courseId, 1);
  const strategyId = seedStrategy(ctx.courseId, canonicalId, { status: "APPROVED" });
  course(ctx.courseId).approvedStrategyVersionId = strategyId;
  const outlineId = await runOutline(ctx);
  await approveOutlineVersion(ctx.workspaceId, ctx.courseId, outlineId, ctx.userId);
  return { ctx, canonicalId, strategyId, outlineId };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("A.4A.2a (A) Strategy approve / waive under the Course-first protocol", () => {
  beforeEach(() => resetFakeDb());

  it("approves a current, selected version: the status and the approved pointer change together", async () => {
    const ctx = await setup("a4a2a-s1@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1));
    const wire = await approveStrategyVersion(ctx.workspaceId, ctx.courseId, v);
    expect(wire.approvalStatus).toBe("approved");
    expect(strategy(v).approvalStatus).toBe("APPROVED");
    expect(strategy(v).approvedAt).toBeInstanceOf(Date);
    expect(course(ctx.courseId).approvedStrategyVersionId).toBe(v);
  });

  it("takes the Course lock BEFORE any strategy read or write, and writes the version before the pointer (Course -> version order, no reverse acquisition)", async () => {
    const ctx = await setup("a4a2a-s2@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1));
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const read = vi.spyOn(fakePrisma.strategyVersion, "findUnique");
    const cas = vi.spyOn(fakePrisma.strategyVersion, "updateMany");
    const pointer = vi.spyOn(fakePrisma.course, "update");
    await approveStrategyVersion(ctx.workspaceId, ctx.courseId, v);
    const lock = courseLockOrder(raw);
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(read.mock.invocationCallOrder[0]!);
    expect(read.mock.invocationCallOrder[0]!).toBeLessThan(cas.mock.invocationCallOrder[0]!);
    expect(cas.mock.invocationCallOrder[0]!).toBeLessThan(pointer.mock.invocationCallOrder[0]!);
  });

  it("rejects a STALE version with the existing message and changes nothing", async () => {
    const ctx = await setup("a4a2a-s3@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1), { status: "STALE" });
    await expect(approveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toMatchObject({ status: 409, message: "This strategy version is stale and cannot be approved" });
    expect(strategy(v).approvalStatus).toBe("STALE");
    expect(course(ctx.courseId).approvedStrategyVersionId).toBeNull();
  });

  it("rejects a live version whose canonical basis is no longer the current canonical brief (STRATEGY_BASIS_SUPERSEDED) and changes nothing", async () => {
    const ctx = await setup("a4a2a-s4@example.com");
    const oldCanonical = seedCanonical(ctx.courseId, 1);
    const v = seedStrategy(ctx.courseId, oldCanonical);
    seedCanonical(ctx.courseId, 2); // a newer current canonical brief; the cascade has NOT run (its status is still IN_REVIEW)
    await expect(approveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toMatchObject({ status: 409, errorCode: "STRATEGY_BASIS_SUPERSEDED" });
    expect(strategy(v).approvalStatus).toBe("IN_REVIEW");
    expect(course(ctx.courseId).approvedStrategyVersionId).toBeNull();
  });

  it("rejects a course with no current canonical brief at all", async () => {
    const ctx = await setup("a4a2a-s5@example.com");
    const v = seedStrategy(ctx.courseId, "cbv-missing");
    await expect(approveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toMatchObject({ status: 409, errorCode: "STRATEGY_BASIS_SUPERSEDED" });
  });

  it("an already approved version stays a 409 (existing semantics) and the pointer is untouched", async () => {
    const ctx = await setup("a4a2a-s6@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1));
    await approveStrategyVersion(ctx.workspaceId, ctx.courseId, v);
    course(ctx.courseId).approvedStrategyVersionId = "sentinel";
    await expect(approveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toMatchObject({ status: 409, message: "This strategy version is already approved" });
    expect(course(ctx.courseId).approvedStrategyVersionId).toBe("sentinel");
  });

  it("requires a selected option (existing 400)", async () => {
    const ctx = await setup("a4a2a-s7@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1), { selected: false });
    await expect(approveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toMatchObject({ status: 400 });
  });

  it("refuses an archived course for approve and for waive (COURSE_ARCHIVED) and changes nothing", async () => {
    const ctx = await setup("a4a2a-s8@example.com");
    const c1 = seedCanonical(ctx.courseId, 1);
    const live = seedStrategy(ctx.courseId, c1, { version: 1 });
    const stale = seedStrategy(ctx.courseId, c1, { version: 2, status: "STALE" });
    archive(ctx.courseId);
    await expect(approveStrategyVersion(ctx.workspaceId, ctx.courseId, live)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    await expect(waiveStrategyVersion(ctx.workspaceId, ctx.courseId, stale)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    expect(strategy(live).approvalStatus).toBe("IN_REVIEW");
    expect(strategy(stale).approvalStatus).toBe("STALE");
    expect(course(ctx.courseId).approvedStrategyVersionId).toBeNull();
  });

  it("ownership: another workspace and a version of another course are both 404", async () => {
    const owner = await setup("a4a2a-s9a@example.com");
    const stranger = await setup("a4a2a-s9b@example.com");
    const v = seedStrategy(owner.courseId, seedCanonical(owner.courseId, 1));
    await expect(approveStrategyVersion(stranger.workspaceId, owner.courseId, v)).rejects.toMatchObject({ status: 404 });
    await expect(approveStrategyVersion(stranger.workspaceId, stranger.courseId, v)).rejects.toMatchObject({ status: 404 });
    await expect(approveStrategyVersion(owner.workspaceId, owner.courseId, "nope")).rejects.toMatchObject({ status: 404 });
    expect(strategy(v).approvalStatus).toBe("IN_REVIEW");
  });

  it("a compare-and-set miss (the row changed after the re-read) is a 409 STRATEGY_VERSION_CHANGED and writes no pointer", async () => {
    const ctx = await setup("a4a2a-s10@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1));
    vi.spyOn(fakePrisma.strategyVersion, "updateMany").mockResolvedValueOnce({ count: 0 });
    const pointer = vi.spyOn(fakePrisma.course, "update");
    await expect(approveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toMatchObject({ status: 409, errorCode: "STRATEGY_VERSION_CHANGED" });
    expect(pointer).not.toHaveBeenCalled();
    expect(strategy(v).approvalStatus).toBe("IN_REVIEW");
  });

  it("the version write and the pointer write are atomic: a failing pointer write rolls the version status back", async () => {
    const ctx = await setup("a4a2a-s11@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1));
    vi.spyOn(fakePrisma.course, "update").mockRejectedValueOnce(new Error("pointer write failed"));
    await expect(approveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toThrow("pointer write failed");
    expect(strategy(v).approvalStatus).toBe("IN_REVIEW");
    expect(strategy(v).approvedAt).toBeNull();
    expect(course(ctx.courseId).approvedStrategyVersionId).toBeNull();
  });

  it("F26: a STALE strategy whose canonical basis is no longer current can NOT be waived into currency: 409 STRATEGY_BASIS_SUPERSEDED, row stays STALE, pointer untouched, course stays not outline-ready", async () => {
    const ctx = await setup("a4a2a-s12@example.com");
    const oldCanonical = seedCanonical(ctx.courseId, 1, "STALE");
    seedCanonical(ctx.courseId, 2);
    const v = seedStrategy(ctx.courseId, oldCanonical, { status: "STALE" });
    course(ctx.courseId).approvedStrategyVersionId = "sentinel-pointer";
    await expect(waiveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toMatchObject({ status: 409, errorCode: "STRATEGY_BASIS_SUPERSEDED" });
    expect(strategy(v).approvalStatus).toBe("STALE");
    expect(course(ctx.courseId).approvedStrategyVersionId).toBe("sentinel-pointer");
    course(ctx.courseId).approvedStrategyVersionId = v;
    expect(await isOutlineReady(ctx.courseId)).toBe(false);
  });

  it("F26: a STALE strategy whose basis IS the current canonical brief can still be waived (WAIVED + pointer) under the Course lock", async () => {
    const ctx = await setup("a4a2a-s12b@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1), { status: "STALE" });
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const wire = await waiveStrategyVersion(ctx.workspaceId, ctx.courseId, v);
    expect(wire.approvalStatus).toBe("waived");
    expect(strategy(v).approvalStatus).toBe("WAIVED");
    expect(course(ctx.courseId).approvedStrategyVersionId).toBe(v);
    expect(courseLockOrder(raw)).toBeGreaterThan(0);
  });

  it("refuses to waive a version that is not STALE (existing 409) and one without a selected option (existing 400)", async () => {
    const ctx = await setup("a4a2a-s13@example.com");
    const c1 = seedCanonical(ctx.courseId, 1);
    const live = seedStrategy(ctx.courseId, c1, { version: 1 });
    const unselected = seedStrategy(ctx.courseId, c1, { version: 2, status: "STALE", selected: false });
    await expect(waiveStrategyVersion(ctx.workspaceId, ctx.courseId, live)).rejects.toMatchObject({ status: 409, message: "Only a stale strategy version can be waived" });
    await expect(waiveStrategyVersion(ctx.workspaceId, ctx.courseId, unselected)).rejects.toMatchObject({ status: 400 });
    expect(course(ctx.courseId).approvedStrategyVersionId).toBeNull();
  });

  it("waive: a compare-and-set miss is a 409 STRATEGY_VERSION_CHANGED and writes no pointer", async () => {
    const ctx = await setup("a4a2a-s14@example.com");
    const v = seedStrategy(ctx.courseId, seedCanonical(ctx.courseId, 1), { status: "STALE" });
    vi.spyOn(fakePrisma.strategyVersion, "updateMany").mockResolvedValueOnce({ count: 0 });
    await expect(waiveStrategyVersion(ctx.workspaceId, ctx.courseId, v)).rejects.toMatchObject({ status: 409, errorCode: "STRATEGY_VERSION_CHANGED" });
    expect(course(ctx.courseId).approvedStrategyVersionId).toBeNull();
  });
});

describe("A.4A.2a (A) Outline approve / waive under the Course-first protocol", () => {
  beforeEach(() => resetFakeDb());

  it("approves a current version: status, approved pointer and Approval record are written together", async () => {
    const ctx = await setup("a4a2a-o1@example.com");
    const o = seedOutlineRow(ctx.courseId, seedCanonical(ctx.courseId, 1), { version: 1, status: "IN_REVIEW" });
    const wire = await approveOutlineVersion(ctx.workspaceId, ctx.courseId, o, ctx.userId, "ok");
    expect(wire.status).toBe("approved");
    expect(outline(o).status).toBe("APPROVED");
    expect(course(ctx.courseId).approvedOutlineVersionId).toBe(o);
    const approvals = db.approvals.filter((a) => a.entityId === o);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ decision: "approved", comment: "ok", entityType: "OutlineVersion" });
  });

  it("takes the Course lock before every outline read and write", async () => {
    const ctx = await setup("a4a2a-o2@example.com");
    const o = seedOutlineRow(ctx.courseId, seedCanonical(ctx.courseId, 1), { version: 1, status: "IN_REVIEW" });
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const read = vi.spyOn(fakePrisma.outlineVersion, "findUnique");
    const cas = vi.spyOn(fakePrisma.outlineVersion, "updateMany");
    const pointer = vi.spyOn(fakePrisma.course, "update");
    await approveOutlineVersion(ctx.workspaceId, ctx.courseId, o, ctx.userId);
    const lock = courseLockOrder(raw);
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(read.mock.invocationCallOrder[0]!);
    expect(read.mock.invocationCallOrder[0]!).toBeLessThan(cas.mock.invocationCallOrder[0]!);
    expect(cas.mock.invocationCallOrder[0]!).toBeLessThan(pointer.mock.invocationCallOrder[0]!);
  });

  it("rejects STALE (existing message), already-approved (existing message) and a superseded canonical basis (OUTLINE_BASIS_SUPERSEDED); nothing changes", async () => {
    const ctx = await setup("a4a2a-o3@example.com");
    const c1 = seedCanonical(ctx.courseId, 1);
    const stale = seedOutlineRow(ctx.courseId, c1, { version: 1, status: "STALE" });
    const approved = seedOutlineRow(ctx.courseId, c1, { version: 2, status: "APPROVED" });
    const superseded = seedOutlineRow(ctx.courseId, "cbv-old", { version: 3, status: "IN_REVIEW" });
    await expect(approveOutlineVersion(ctx.workspaceId, ctx.courseId, stale, ctx.userId)).rejects.toMatchObject({ status: 409, message: "This outline version is stale and cannot be approved" });
    await expect(approveOutlineVersion(ctx.workspaceId, ctx.courseId, approved, ctx.userId)).rejects.toMatchObject({ status: 409, message: "This outline version is already approved" });
    await expect(approveOutlineVersion(ctx.workspaceId, ctx.courseId, superseded, ctx.userId)).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_BASIS_SUPERSEDED" });
    expect(outline(superseded).status).toBe("IN_REVIEW");
    expect(course(ctx.courseId).approvedOutlineVersionId).toBeNull();
    expect(db.approvals).toHaveLength(0);
  });

  it("refuses an archived course for approve and waive; ownership is 404", async () => {
    const owner = await setup("a4a2a-o4a@example.com");
    const stranger = await setup("a4a2a-o4b@example.com");
    const c1 = seedCanonical(owner.courseId, 1);
    const live = seedOutlineRow(owner.courseId, c1, { version: 1, status: "IN_REVIEW" });
    const stale = seedOutlineRow(owner.courseId, c1, { version: 2, status: "STALE" });
    await expect(approveOutlineVersion(stranger.workspaceId, owner.courseId, live, stranger.userId)).rejects.toMatchObject({ status: 404 });
    await expect(approveOutlineVersion(stranger.workspaceId, stranger.courseId, live, stranger.userId)).rejects.toMatchObject({ status: 404 });
    archive(owner.courseId);
    await expect(approveOutlineVersion(owner.workspaceId, owner.courseId, live, owner.userId)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    await expect(waiveOutlineVersion(owner.workspaceId, owner.courseId, stale, owner.userId)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    expect(outline(live).status).toBe("IN_REVIEW");
    expect(outline(stale).status).toBe("STALE");
  });

  it("a compare-and-set miss is a 409 OUTLINE_VERSION_CHANGED with no pointer and no Approval row", async () => {
    const ctx = await setup("a4a2a-o5@example.com");
    const o = seedOutlineRow(ctx.courseId, seedCanonical(ctx.courseId, 1), { version: 1, status: "IN_REVIEW" });
    vi.spyOn(fakePrisma.outlineVersion, "updateMany").mockResolvedValueOnce({ count: 0 });
    await expect(approveOutlineVersion(ctx.workspaceId, ctx.courseId, o, ctx.userId)).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_VERSION_CHANGED" });
    expect(course(ctx.courseId).approvedOutlineVersionId).toBeNull();
    expect(db.approvals).toHaveLength(0);
    expect(outline(o).status).toBe("IN_REVIEW");
  });

  it("the version, the pointer and the Approval record are atomic: a failing Approval write rolls everything back", async () => {
    const ctx = await setup("a4a2a-o6@example.com");
    const o = seedOutlineRow(ctx.courseId, seedCanonical(ctx.courseId, 1), { version: 1, status: "IN_REVIEW" });
    vi.spyOn(fakePrisma.approval, "create").mockRejectedValueOnce(new Error("approval write failed"));
    await expect(approveOutlineVersion(ctx.workspaceId, ctx.courseId, o, ctx.userId)).rejects.toThrow("approval write failed");
    expect(outline(o).status).toBe("IN_REVIEW");
    expect(course(ctx.courseId).approvedOutlineVersionId).toBeNull();
    expect(db.approvals).toHaveLength(0);
  });

  it("waives a STALE version whose canonical basis is still current (status, pointer and Approval record); refuses a non-STALE one (existing message)", async () => {
    const ctx = await setup("a4a2a-o7@example.com");
    const c1 = seedCanonical(ctx.courseId, 1);
    const stale = seedOutlineRow(ctx.courseId, c1, { version: 1, status: "STALE" });
    const live = seedOutlineRow(ctx.courseId, c1, { version: 2, status: "IN_REVIEW" });
    await expect(waiveOutlineVersion(ctx.workspaceId, ctx.courseId, live, ctx.userId)).rejects.toMatchObject({ status: 409, message: "Only a stale outline version can be waived" });
    const wire = await waiveOutlineVersion(ctx.workspaceId, ctx.courseId, stale, ctx.userId, "keep");
    expect(wire.status).toBe("waived");
    expect(outline(stale).status).toBe("WAIVED");
    expect(course(ctx.courseId).approvedOutlineVersionId).toBe(stale);
    expect(db.approvals.filter((a) => a.entityId === stale)[0]).toMatchObject({ decision: "waived", comment: "keep" });
  });

  it("F26: a STALE outline whose canonical basis is superseded can NOT be waived: 409 OUTLINE_BASIS_SUPERSEDED, row stays STALE, pointer untouched, no Approval row, course not script-ready", async () => {
    const ctx = await setup("a4a2a-o8@example.com");
    const stale = seedOutlineRow(ctx.courseId, seedCanonical(ctx.courseId, 1, "STALE"), { version: 1, status: "STALE" });
    seedCanonical(ctx.courseId, 2);
    course(ctx.courseId).approvedOutlineVersionId = "sentinel-pointer";
    await expect(waiveOutlineVersion(ctx.workspaceId, ctx.courseId, stale, ctx.userId)).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_BASIS_SUPERSEDED" });
    expect(outline(stale).status).toBe("STALE");
    expect(course(ctx.courseId).approvedOutlineVersionId).toBe("sentinel-pointer");
    expect(db.approvals).toHaveLength(0);
  });
});

describe("A.4A.2a (B) Outline draft creation (edit fork / restore)", () => {
  beforeEach(() => resetFakeDb());

  it("editing an approved outline forks ONE new draft whose number is the maximum across ALL statuses plus one, preserving the historical version", async () => {
    const { ctx, canonicalId, outlineId } = await approvedOutlineFixture("a4a2a-d1@example.com");
    seedOutlineRow(ctx.courseId, canonicalId, { version: 5, status: "STALE" }); // a historical stale version with a higher number
    const before = db.outlineVersions.length;
    const wire = await addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "New module" });
    expect(wire.version).toBe(6);
    expect(wire.status).toBe("in_review");
    expect(db.outlineVersions).toHaveLength(before + 1);
    expect(outline(outlineId).status).toBe("APPROVED");
  });

  it("a second edit reuses the existing IN_REVIEW draft in place and creates no second draft", async () => {
    const { ctx } = await approvedOutlineFixture("a4a2a-d2@example.com");
    const first = await addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "M1" });
    const count = db.outlineVersions.length;
    const second = await addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "M2" });
    expect(second.id).toBe(first.id);
    expect(db.outlineVersions).toHaveLength(count);
  });

  it("refuses to create a draft from a superseded canonical basis (OUTLINE_BASIS_SUPERSEDED): no version is created and history stays readable", async () => {
    const { ctx, outlineId } = await approvedOutlineFixture("a4a2a-d3@example.com");
    seedCanonical(ctx.courseId, 2); // a newer current canonical brief (cascade not run)
    const before = structuredClone(db.outlineVersions);
    await expect(addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "x" })).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_BASIS_SUPERSEDED" });
    const moduleId = db.modules.find((m) => m.outlineVersionId === outlineId)!.id;
    await expect(editOutlineModule(ctx.workspaceId, ctx.courseId, moduleId, { title: "x" })).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_BASIS_SUPERSEDED" });
    expect(db.outlineVersions).toEqual(before);
    expect((await getOutlineVersion(ctx.workspaceId, ctx.courseId, outlineId)).id).toBe(outlineId);
    expect(await listOutlineVersions(ctx.workspaceId, ctx.courseId)).toHaveLength(before.length);
  });

  it("a STALE latest outline on a canonical basis that is still current may still be forked (stale only because of a strategy change)", async () => {
    const { ctx, outlineId } = await approvedOutlineFixture("a4a2a-d4@example.com");
    outline(outlineId).status = "STALE";
    const wire = await addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "x" });
    expect(wire.version).toBe(2);
  });

  it("restore: a historical version on the CURRENT canonical basis restores into a new draft; one on a superseded basis is refused and creates nothing", async () => {
    const { ctx, canonicalId, outlineId } = await approvedOutlineFixture("a4a2a-d5@example.com");
    const draft = await restoreOutlineVersion(ctx.workspaceId, ctx.courseId, outlineId);
    expect(draft.version).toBe(2);
    expect(draft.status).toBe("in_review");
    const old = seedOutlineRow(ctx.courseId, "cbv-superseded", { version: 3, status: "STALE" });
    const count = db.outlineVersions.length;
    await expect(restoreOutlineVersion(ctx.workspaceId, ctx.courseId, old)).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_BASIS_SUPERSEDED" });
    expect(db.outlineVersions).toHaveLength(count);
    expect(outline(old).canonicalBriefVersionId).toBe("cbv-superseded"); // never rebased onto another canonical brief
    expect(outline(outlineId).canonicalBriefVersionId).toBe(canonicalId);
  });

  it("restore: an unknown version or another course's version is 404", async () => {
    const { ctx } = await approvedOutlineFixture("a4a2a-d6@example.com");
    const other = await setup("a4a2a-d6b@example.com");
    const foreign = seedOutlineRow(other.courseId, seedCanonical(other.courseId, 1), { version: 1, status: "APPROVED" });
    await expect(restoreOutlineVersion(ctx.workspaceId, ctx.courseId, "nope")).rejects.toMatchObject({ status: 404 });
    await expect(restoreOutlineVersion(ctx.workspaceId, ctx.courseId, foreign)).rejects.toMatchObject({ status: 404 });
  });

  it("an archived course refuses a new draft (COURSE_ARCHIVED) for edit-fork and restore", async () => {
    const { ctx, outlineId } = await approvedOutlineFixture("a4a2a-d7@example.com");
    archive(ctx.courseId);
    const count = db.outlineVersions.length;
    await expect(addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "x" })).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    await expect(restoreOutlineVersion(ctx.workspaceId, ctx.courseId, outlineId)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    expect(db.outlineVersions).toHaveLength(count);
  });

  it("the fork runs after the Course lock (Course -> OutlineVersion create)", async () => {
    const { ctx } = await approvedOutlineFixture("a4a2a-d8@example.com");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const create = vi.spyOn(fakePrisma.outlineVersion, "create");
    await addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "x" });
    expect(courseLockOrder(raw)).toBeGreaterThan(0);
    expect(courseLockOrder(raw)).toBeLessThan(create.mock.invocationCallOrder[0]!);
  });

  it("an empty course still reports the existing 404 for an edit", async () => {
    const ctx = await setup("a4a2a-d9@example.com");
    await expect(addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "x" })).rejects.toMatchObject({ status: 404, message: "This course has no outline yet to edit" });
  });
});

function seedResearchRun(courseId: string, canonicalId: string | null, status: StageStatus, version = 1): string {
  const id = `rr-${courseId}-v${version}`;
  db.researchRuns.push({ id, courseId, canonicalBriefVersionId: canonicalId, generationJobId: null, version, scopeJson: null, status, createdAt: new Date() } as never);
  return id;
}

describe("A.4A.2a (D) research basis validation for a new Strategy job", () => {
  beforeEach(() => resetFakeDb());

  it("accepts a live run built on the current canonical brief and records it in the quote's stage input", async () => {
    const ctx = await setup("a4a2a-r1@example.com");
    const c1 = seedCanonical(ctx.courseId, 1);
    const run = seedResearchRun(ctx.courseId, c1, "IN_REVIEW");
    const quote = await createGenerationQuote(ctx.workspaceId, ctx.courseId, "strategy", { researchRunId: run });
    const stored = db.generationQuotes.find((q) => q.id === quote.id)!;
    expect((stored.costDriversJson as { stageInput: { researchRunId: string } }).stageInput.researchRunId).toBe(run);
  });

  it("the no-research mode is unchanged", async () => {
    const ctx = await setup("a4a2a-r2@example.com");
    seedCanonical(ctx.courseId, 1);
    const quote = await createGenerationQuote(ctx.workspaceId, ctx.courseId, "strategy");
    const stored = db.generationQuotes.find((q) => q.id === quote.id)!;
    expect((stored.costDriversJson as { stageInput: { researchRunId: string | null } }).stageInput.researchRunId).toBeNull();
  });

  it.each([
    ["a STALE run", "STALE" as StageStatus, "current", "RESEARCH_RUN_STALE"],
    ["an unfinished run", "NOT_STARTED" as StageStatus, "current", "RESEARCH_RUN_NOT_READY"],
    ["a run built on a different canonical brief", "IN_REVIEW" as StageStatus, "other", "RESEARCH_RUN_BASIS_MISMATCH"],
    ["a run with no recorded canonical basis", "IN_REVIEW" as StageStatus, "none", "RESEARCH_RUN_BASIS_MISMATCH"],
  ])("rejects %s", async (_label, status, basis, code) => {
    const ctx = await setup(`a4a2a-r3-${code}-${basis}@example.com`);
    const c1 = seedCanonical(ctx.courseId, 1);
    const run = seedResearchRun(ctx.courseId, basis === "current" ? c1 : basis === "other" ? "cbv-other" : null, status);
    await expect(createGenerationQuote(ctx.workspaceId, ctx.courseId, "strategy", { researchRunId: run })).rejects.toMatchObject({ status: 409, errorCode: code });
    expect(db.generationQuotes).toHaveLength(0);
  });

  it("a run of another course is 404 (ownership) and checked before status or basis", async () => {
    const ctx = await setup("a4a2a-r4@example.com");
    const other = await setup("a4a2a-r4b@example.com");
    seedCanonical(ctx.courseId, 1);
    const foreign = seedResearchRun(other.courseId, seedCanonical(other.courseId, 1), "STALE");
    await expect(createGenerationQuote(ctx.workspaceId, ctx.courseId, "strategy", { researchRunId: foreign })).rejects.toMatchObject({ status: 404 });
  });
});

describe("A.4A.2a (C) job creation for the canonical-bearing stages", () => {
  beforeEach(() => resetFakeDb());

  async function strategyQuote(ctx: Ctx, researchRunId?: string) {
    return createGenerationQuote(ctx.workspaceId, ctx.courseId, "strategy", researchRunId ? { researchRunId } : undefined);
  }

  it("creates the job normally when the quote's basis is still current (reservation and job unchanged)", async () => {
    const ctx = await setup("a4a2a-j1@example.com");
    seedCanonical(ctx.courseId, 1);
    const quote = await strategyQuote(ctx);
    const before = await getBalance(ctx.workspaceId);
    const job = await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" });
    expect(job.status).toBe("queued");
    const after = await getBalance(ctx.workspaceId);
    expect(after.reservedCredits).toBe(before.reservedCredits + quote.estimatedCredits);
  });

  it("takes the Course lock BEFORE the credit reservation (Course -> balance -> job)", async () => {
    const ctx = await setup("a4a2a-j2@example.com");
    seedCanonical(ctx.courseId, 1);
    const quote = await strategyQuote(ctx);
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const reserve = vi.spyOn(fakePrisma.workspaceCreditBalance, "updateMany");
    const insert = vi.spyOn(fakePrisma.generationJob, "create");
    await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" });
    const lock = courseLockOrder(raw);
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(reserve.mock.invocationCallOrder[0]!);
    expect(reserve.mock.invocationCallOrder[0]!).toBeLessThan(insert.mock.invocationCallOrder[0]!);
  });

  it("refuses a quote whose canonical basis was superseded after it was issued: no job, no reservation, the quote stays unconsumed", async () => {
    const ctx = await setup("a4a2a-j3@example.com");
    seedCanonical(ctx.courseId, 1);
    const quote = await strategyQuote(ctx);
    seedCanonical(ctx.courseId, 2);
    const before = await getBalance(ctx.workspaceId);
    // The ledger is NOT empty here: setup() granted the workspace 1000 credits, which wrote exactly one GRANT entry. Capture that baseline and require the rejection to leave it untouched.
    const ledgerBefore = structuredClone(db.creditLedgerEntries);
    expect(ledgerBefore).toHaveLength(1);
    expect(ledgerBefore[0]).toMatchObject({ workspaceId: ctx.workspaceId, type: "GRANT", amount: 1000, jobId: null, quoteId: null });
    await expect(createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_BASIS_SUPERSEDED" });
    expect(db.generationJobs).toHaveLength(0);
    expect(await getBalance(ctx.workspaceId)).toEqual(before);
    expect(db.creditLedgerEntries).toEqual(ledgerBefore); // the complete ledger is unchanged
    for (const type of ["RESERVE", "CHARGE", "RELEASE"]) expect(db.creditLedgerEntries.filter((e) => e.type === type)).toHaveLength(0);
    // The rejected quote is unconsumed: it still exists unchanged and no job references it.
    expect(db.generationQuotes.some((q) => q.id === quote.id)).toBe(true);
    expect(db.generationJobs.some((j) => j.quoteId === quote.id)).toBe(false);
    const fresh = await strategyQuote(ctx);
    expect(fresh.id).not.toBe(quote.id);
    const job = await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: fresh.id, idempotencyKey: "k2" });
    expect(job.status).toBe("queued");
  });

  it("idempotency is preserved: a replay with the same key returns the original job even after the basis changed", async () => {
    const ctx = await setup("a4a2a-j4@example.com");
    seedCanonical(ctx.courseId, 1);
    const quote = await strategyQuote(ctx);
    const first = await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" });
    seedCanonical(ctx.courseId, 2);
    const replay = await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" });
    expect(replay.id).toBe(first.id);
    expect(db.generationJobs).toHaveLength(1);
  });

  it("brief_analysis: a newer intake snapshot after the quote is refused (the basis is the latest CourseBriefVersion)", async () => {
    const ctx = await setup("a4a2a-j5@example.com");
    db.courseBriefVersions.push({ id: "cbrv-1", courseId: ctx.courseId, version: 1, dataJson: { basics: {} }, submittedAt: new Date() } as never);
    const quote = await createGenerationQuote(ctx.workspaceId, ctx.courseId, "brief_analysis");
    db.courseBriefVersions.push({ id: "cbrv-2", courseId: ctx.courseId, version: 2, dataJson: { basics: {} }, submittedAt: new Date() } as never);
    await expect(createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_BASIS_SUPERSEDED" });
    expect(db.generationJobs).toHaveLength(0);
  });

  it("brief_analysis: an unchanged intake snapshot passes", async () => {
    const ctx = await setup("a4a2a-j6@example.com");
    db.courseBriefVersions.push({ id: "cbrv-1", courseId: ctx.courseId, version: 1, dataJson: { basics: {} }, submittedAt: new Date() } as never);
    const quote = await createGenerationQuote(ctx.workspaceId, ctx.courseId, "brief_analysis");
    const job = await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" });
    expect(job.status).toBe("queued");
  });

  it("strategy with research: a run that became STALE after the quote is refused under the lock", async () => {
    const ctx = await setup("a4a2a-j7@example.com");
    const c1 = seedCanonical(ctx.courseId, 1);
    const run = seedResearchRun(ctx.courseId, c1, "IN_REVIEW");
    const quote = await strategyQuote(ctx, run);
    db.researchRuns.find((r) => r.id === run)!.status = "STALE";
    await expect(createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 409, errorCode: "RESEARCH_RUN_STALE" });
    expect(db.generationJobs).toHaveLength(0);
  });

  it("outline: a superseded canonical basis is refused", async () => {
    const ctx = await setup("a4a2a-j8@example.com");
    const c1 = seedCanonical(ctx.courseId, 1);
    const strategyId = seedStrategy(ctx.courseId, c1, { status: "APPROVED" });
    course(ctx.courseId).approvedStrategyVersionId = strategyId;
    const quote = await createGenerationQuote(ctx.workspaceId, ctx.courseId, "outline");
    seedCanonical(ctx.courseId, 2);
    await expect(createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_BASIS_SUPERSEDED" });
  });

  it("fails closed: a canonical-bearing quote without a readable recorded basis is refused", async () => {
    const ctx = await setup("a4a2a-j9@example.com");
    seedCanonical(ctx.courseId, 1);
    for (const stage of ["brief_analysis", "research", "strategy", "outline"]) {
      db.generationQuotes.push({ id: `q-${stage}`, workspaceId: ctx.workspaceId, courseId: ctx.courseId, stage, estimatedCredits: 5, costDriversJson: {}, expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date() } as never);
      await expect(createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: `q-${stage}`, idempotencyKey: `k-${stage}` })).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_BASIS_SUPERSEDED" });
    }
    expect(db.generationJobs).toHaveLength(0);
  });

  it("a stage outside the canonical-bearing set now takes the Course lock FIRST in job creation (A.4B.3 approved contract: every generic stage is Course-locked): the lock precedes the reservation, exactly one job and one RESERVE are created, and the financial invariants hold", async () => {
    const ctx = await setup("a4a2a-j10@example.com");
    db.generationQuotes.push({ id: "q-other", workspaceId: ctx.workspaceId, courseId: ctx.courseId, stage: "placeholder_stage", estimatedCredits: 5, costDriversJson: {}, expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date() } as never);
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const reserve = vi.spyOn(fakePrisma.workspaceCreditBalance, "updateMany");
    const job = await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: "q-other", idempotencyKey: "k1" });
    expect(job.status).toBe("queued");
    const lockAt = courseLockOrder(raw);
    expect(lockAt).toBeGreaterThan(-1); // the historical expectation (-1: no lock) is superseded; the production lock is intentional
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(lockAt).toBeLessThan(reserve.mock.invocationCallOrder[0]!); // Course lock precedes the reservation
    expect(db.generationJobs).toHaveLength(1);
    expect(db.generationJobs[0]).toMatchObject({ id: job.id, quoteId: "q-other", status: "QUEUED", stage: "placeholder_stage" });
    const reserves = db.creditLedgerEntries.filter((e) => e.type === "RESERVE");
    expect(reserves).toHaveLength(1);
    expect(reserves[0]).toMatchObject({ workspaceId: ctx.workspaceId, jobId: job.id, amount: 5 });
    expect(db.creditLedgerEntries.filter((e) => e.type === "GRANT")).toHaveLength(1); // the 1000-credit funding from setup()
    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === ctx.workspaceId)!;
    expect([balance.availableCredits, balance.reservedCredits]).toEqual([995, 5]); // available + reserved still equals the funded 1000
  });
});

describe("A.4A.2a (E) -> A.4A.2c/B2: completion of a canonical-dependent stage against a superseded basis", () => {
  beforeEach(() => resetFakeDb());

  it("a strategy job completing against an already superseded canonical basis now arrives STALE (approved P2.2 behavior change: STALE on arrival); it is still settled and never becomes the approved strategy", async () => {
    const ctx = await setup("a4a2a-e1@example.com");
    seedCanonical(ctx.courseId, 1);
    const quote = await strategyQuote(ctx);
    const job = await createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" });
    seedCanonical(ctx.courseId, 2); // supersede AFTER the job exists
    expect(await pollOnce("worker-1")).toBe(true);
    const finished = db.generationJobs.find((j) => j.id === job.id)!;
    expect(finished.status).toBe("SUCCEEDED");
    const row = db.strategyVersions.find((v) => v.id === finished.targetId)!;
    expect(row.approvalStatus).toBe("STALE");
    expect(course(ctx.courseId).approvedStrategyVersionId).toBeNull();
  });

  async function strategyQuote(ctx: Ctx) {
    return createGenerationQuote(ctx.workspaceId, ctx.courseId, "strategy");
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A.4A.2a-Fix1 (F27): EVERY outline mutation - including in-place editing of an existing IN_REVIEW draft - validates and mutates inside ONE Course-locked transaction.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

interface DraftFx {
  ctx: Ctx;
  canonicalId: string;
  outlineId: string;
  moduleId: string;
  lessonId: string;
  topicId: string;
}

/** A course with a current canonical brief and ONE IN_REVIEW outline (1 module, 1 lesson, 1 topic) - the in-place edit fast path's starting point. */
async function inReviewDraftFixture(email: string): Promise<DraftFx> {
  const ctx = await setup(email);
  const canonicalId = seedCanonical(ctx.courseId, 1);
  const outlineId = seedOutlineRow(ctx.courseId, canonicalId, { version: 1, status: "IN_REVIEW" });
  const moduleId = `mod-${ctx.courseId}`;
  const lessonId = `les-${ctx.courseId}`;
  const topicId = `top-${ctx.courseId}`;
  db.modules.push({ id: moduleId, courseId: ctx.courseId, outlineVersionId: outlineId, order: 1, title: "M", objective: null, duration: null, reviewStatus: "PENDING", forkedFromId: null } as never);
  db.lessons.push({ id: lessonId, courseId: ctx.courseId, moduleId, order: 1, title: "L", objective: null, duration: null, metadataJson: null, reviewStatus: "PENDING", forkedFromId: null, approvedScriptVersionId: null } as never);
  db.topics.push({ id: topicId, lessonId, order: 1, title: "T" } as never);
  return { ctx, canonicalId, outlineId, moduleId, lessonId, topicId };
}

const tree = () => structuredClone({ versions: db.outlineVersions, modules: db.modules, lessons: db.lessons, topics: db.topics });

/** Every outline mutation entry point that resolves a draft for editing. */
const MUTATORS: [string, (f: DraftFx) => Promise<unknown>][] = [
  ["editOutlineModule", (f) => editOutlineModule(f.ctx.workspaceId, f.ctx.courseId, f.moduleId, { title: "M2" })],
  ["addOutlineModule", (f) => addOutlineModule(f.ctx.workspaceId, f.ctx.courseId, { title: "M3" })],
  ["deleteOutlineModule", (f) => deleteOutlineModule(f.ctx.workspaceId, f.ctx.courseId, f.moduleId)],
  ["reorderOutlineModules", (f) => reorderOutlineModules(f.ctx.workspaceId, f.ctx.courseId, [f.moduleId])],
  ["editOutlineLesson", (f) => editOutlineLesson(f.ctx.workspaceId, f.ctx.courseId, f.lessonId, { title: "L2" })],
  ["addOutlineLesson", (f) => addOutlineLesson(f.ctx.workspaceId, f.ctx.courseId, f.moduleId, { title: "L3" })],
  ["deleteOutlineLesson", (f) => deleteOutlineLesson(f.ctx.workspaceId, f.ctx.courseId, f.lessonId)],
  ["reorderOutlineLessons", (f) => reorderOutlineLessons(f.ctx.workspaceId, f.ctx.courseId, f.moduleId, [f.lessonId])],
  ["editOutlineTopic", (f) => editOutlineTopic(f.ctx.workspaceId, f.ctx.courseId, f.topicId, { title: "T2" })],
  ["addOutlineTopic", (f) => addOutlineTopic(f.ctx.workspaceId, f.ctx.courseId, f.lessonId, { title: "T3" })],
  ["deleteOutlineTopic", (f) => deleteOutlineTopic(f.ctx.workspaceId, f.ctx.courseId, f.topicId)],
  ["reorderOutlineTopics", (f) => reorderOutlineTopics(f.ctx.workspaceId, f.ctx.courseId, f.lessonId, [f.topicId])],
  ["setModuleReviewStatus", (f) => setModuleReviewStatus(f.ctx.workspaceId, f.ctx.courseId, f.moduleId, true)],
  ["setLessonReviewStatus", (f) => setLessonReviewStatus(f.ctx.workspaceId, f.ctx.courseId, f.lessonId, true)],
];

describe("A.4A.2a-Fix1 (F27) in-place outline editing runs under the Course lock", () => {
  beforeEach(() => resetFakeDb());

  it.each(MUTATORS)("%s: a valid, current IN_REVIEW draft is still edited in place (no new version is created)", async (name, call) => {
    const f = await inReviewDraftFixture(`a4a2a-f27-ok-${name}@example.com`);
    await call(f);
    expect(db.outlineVersions).toHaveLength(1);
    expect(outline(f.outlineId).status).toBe("IN_REVIEW");
  });

  it.each(MUTATORS)("%s: an archived course cannot be mutated through the in-place path (409 COURSE_ARCHIVED) and nothing changes", async (name, call) => {
    const f = await inReviewDraftFixture(`a4a2a-f27-arch-${name}@example.com`);
    archive(f.ctx.courseId);
    const before = tree();
    await expect(call(f)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    expect(tree()).toEqual(before);
  });

  it.each(MUTATORS)("%s: an IN_REVIEW draft whose canonical basis is superseded cannot be mutated (409 OUTLINE_BASIS_SUPERSEDED) and nothing changes", async (name, call) => {
    const f = await inReviewDraftFixture(`a4a2a-f27-sup-${name}@example.com`);
    seedCanonical(f.ctx.courseId, 2); // newer current canonical brief; the staleness cascade has not run
    const before = tree();
    await expect(call(f)).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_BASIS_SUPERSEDED" });
    expect(tree()).toEqual(before);
  });

  it("concurrent supersession: a canonical brief that becomes current while the request waits for the Course lock is seen (re-read AFTER the lock) and the in-place edit is refused", async () => {
    const f = await inReviewDraftFixture("a4a2a-f27-race@example.com");
    const original = fakePrisma.$queryRaw.bind(fakePrisma) as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>;
    let injected = false;
    vi.spyOn(fakePrisma, "$queryRaw").mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const r = await original(strings, ...values);
      if (!injected && strings.join("?").includes("FOR NO KEY UPDATE")) {
        injected = true; // the lock is granted; a concurrent confirm committed just before it
        seedCanonical(f.ctx.courseId, 2);
      }
      return r;
    }) as never);
    const before = structuredClone(db.modules);
    await expect(editOutlineModule(f.ctx.workspaceId, f.ctx.courseId, f.moduleId, { title: "late" })).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_BASIS_SUPERSEDED" });
    expect(injected).toBe(true);
    expect(db.modules).toEqual(before);
  });

  it("concurrent supersession on the FORK path: the same re-read refuses to fork and no draft is created", async () => {
    const { ctx } = await approvedOutlineFixture("a4a2a-f27-race2@example.com");
    const original = fakePrisma.$queryRaw.bind(fakePrisma) as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>;
    let injected = false;
    vi.spyOn(fakePrisma, "$queryRaw").mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const r = await original(strings, ...values);
      if (!injected && strings.join("?").includes("FOR NO KEY UPDATE")) {
        injected = true;
        seedCanonical(ctx.courseId, 2);
      }
      return r;
    }) as never);
    const count = db.outlineVersions.length;
    await expect(addOutlineModule(ctx.workspaceId, ctx.courseId, { title: "x" })).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_BASIS_SUPERSEDED" });
    expect(db.outlineVersions).toHaveLength(count);
  });

  it("validation and mutation share ONE transaction: the Course lock precedes every read and write, and a delete (formerly a second, nested-style transaction) opens no extra transaction", async () => {
    const f = await inReviewDraftFixture("a4a2a-f27-order@example.com");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const latest = vi.spyOn(fakePrisma.outlineVersion, "findFirst");
    const del = vi.spyOn(fakePrisma.module, "delete");
    const tx = vi.spyOn(fakePrisma, "$transaction");
    await deleteOutlineModule(f.ctx.workspaceId, f.ctx.courseId, f.moduleId);
    const lock = courseLockOrder(raw);
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(latest.mock.invocationCallOrder[0]!);
    expect(latest.mock.invocationCallOrder[0]!).toBeLessThan(del.mock.invocationCallOrder[0]!);
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it("a failing mutation rolls back the fork created in the same request (no stray draft left behind)", async () => {
    const { ctx } = await approvedOutlineFixture("a4a2a-f27-rollback@example.com");
    const count = db.outlineVersions.length;
    await expect(editOutlineModule(ctx.workspaceId, ctx.courseId, "no-such-module", { title: "x" })).rejects.toMatchObject({ status: 404 });
    expect(db.outlineVersions).toHaveLength(count);
  });

  it("historical access is preserved: a draft on a superseded basis stays readable (get and list) even though it can no longer be edited", async () => {
    const f = await inReviewDraftFixture("a4a2a-f27-read@example.com");
    seedCanonical(f.ctx.courseId, 2);
    await expect(editOutlineModule(f.ctx.workspaceId, f.ctx.courseId, f.moduleId, { title: "x" })).rejects.toMatchObject({ status: 409 });
    expect((await getOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, f.outlineId)).id).toBe(f.outlineId);
    expect(await listOutlineVersions(f.ctx.workspaceId, f.ctx.courseId)).toHaveLength(1);
  });

  it("ownership: another workspace gets 404 on the in-place path and nothing changes", async () => {
    const f = await inReviewDraftFixture("a4a2a-f27-own@example.com");
    const stranger = await setup("a4a2a-f27-own2@example.com");
    const before = tree();
    await expect(editOutlineModule(stranger.workspaceId, f.ctx.courseId, f.moduleId, { title: "x" })).rejects.toMatchObject({ status: 404 });
    expect(tree()).toEqual(before);
  });
});
