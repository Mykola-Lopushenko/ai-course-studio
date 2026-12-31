import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma: fakePrisma, canonicalRevisionOf } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { createGenerationJob, createGenerationQuote } = await import("../src/modules/generation/generation.service");
const { confirmCanonicalBrief, decideRecommendation, answerClarificationQuestion } = await import("../src/modules/canonicalBrief/canonicalBrief.service");
const { adoptClaims } = await import("../src/modules/research/research.service");
const { approveOutlineVersion, waiveOutlineVersion, addOutlineModule, restoreOutlineVersion, getOutlineVersion } = await import("../src/modules/outline/outline.service");
const lifecycle = await import("../src/modules/canonicalBrief/canonicalBrief.lifecycle");
const provenance = await import("../src/modules/canonicalBrief/canonicalBrief.provenance");
const { ensureIntakeSnapshot, syncedSnapshotData } = await import("./helpers/intakeBasis");

/**
 * UX-3C.5A.4A.2b regression tests (fake in-memory database; PREPARED, NOT RUN by the implementer). The fake has no locks and no isolation: these tests prove the ORDER of calls (the Course
 * lock is the first statement of every protected transaction), re-reads AFTER the lock (a concurrent change is simulated by writing it at the moment the lock is granted), validation rules,
 * atomic rollback and the absence of financial/provider side effects. Real concurrency guarantees are in canonicalConsistency.a4a2b.postgres.integration.test.ts.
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
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "A4A2b" });
  return { app, auth, workspaceId, userId: user.id, courseId: res.body.course.id as string };
}

function seedCanonical(courseId: string, version: number, status: StageStatus = "APPROVED", basis: string | null | undefined = undefined, content: unknown = {}): string {
  const id = `cbv-${courseId}-v${version}`;
  db.canonicalBriefVersions.push({
    id, courseId, version, basisBriefVersionId: basis === undefined ? ensureIntakeSnapshot(courseId) : basis, contentJson: content, aiAnalysisJson: [], status,
    confirmedAt: status === "APPROVED" ? new Date() : null, createdAt: new Date(),
  } as never);
  return id;
}
function seedIntake(courseId: string, version: number): string {
  const id = `cbrv-${courseId}-v${version}`;
  if (db.courseBriefVersions.some((v) => v.id === id)) return id;
  db.courseBriefVersions.push({ id, courseId, version, dataJson: syncedSnapshotData(courseId), submittedAt: new Date() } as never);
  return id;
}
function seedDecision(versionId: string, action = "PENDING", key = "rec-1"): string {
  const id = `dec-${versionId}-${key}`;
  db.recommendationDecisions.push({ id, canonicalBriefVersionId: versionId, recommendationKey: key, action, editedValueJson: null, decidedAt: null, createdAt: new Date() } as never);
  return id;
}
function seedQuestion(versionId: string, status = "PENDING"): string {
  const id = `q-${versionId}`;
  db.clarificationQuestions.push({ id, canonicalBriefVersionId: versionId, question: "Q?", reasonContext: null, status, answerText: null, answeredAt: null, createdAt: new Date() } as never);
  return id;
}
function seedRun(courseId: string, canonicalId: string | null, status: StageStatus = "IN_REVIEW", version = 1): string {
  const id = `rr-${courseId}-v${version}`;
  db.researchRuns.push({ id, courseId, canonicalBriefVersionId: canonicalId, generationJobId: null, version, scopeJson: null, status, createdAt: new Date() } as never);
  return id;
}
function seedClaim(runId: string, text: string, reviewStatus = "pending"): string {
  const id = `cl-${runId}-${text}`;
  db.claims.push({ id, researchRunId: runId, text, type: "fact", confidence: null, reviewStatus } as never);
  return id;
}
function seedStrategy(courseId: string, canonicalId: string, o: { version?: number; status?: StageStatus } = {}): string {
  const version = o.version ?? 1;
  const id = `sv-${courseId}-v${version}`;
  db.strategyVersions.push({
    id, courseId, canonicalBriefVersionId: canonicalId, researchRunId: null, generationJobId: null, version, inputsJson: null, strategyJson: {},
    approvalStatus: o.status ?? "APPROVED", selectedOptionId: null, approvedAt: null, createdAt: new Date(),
  } as never);
  return id;
}
function seedOutline(courseId: string, canonicalId: string, o: { version: number; status: StageStatus; strategyVersionId?: string | null }): string {
  const id = `ov-${courseId}-v${o.version}`;
  db.outlineVersions.push({
    id, courseId, canonicalBriefVersionId: canonicalId, researchRunId: null, strategyVersionId: o.strategyVersionId ?? null, generationJobId: null,
    version: o.version, title: "T", summary: null, status: o.status, totalDuration: null, createdAt: new Date(),
  } as never);
  return id;
}
function seedJob(ctx: { courseId: string; userId: string }, o: { id: string; stage?: string; status?: string; targetType?: string | null; targetId?: string | null; snapshot?: unknown; courseId?: string }): void {
  db.generationJobs.push({
    id: o.id, courseId: o.courseId ?? ctx.courseId, userId: ctx.userId, stage: o.stage ?? "brief_analysis", targetType: o.targetType ?? null, targetId: o.targetId ?? null,
    inputSnapshot: o.snapshot ?? null, promptVersionId: null, provider: "mock", model: "m", status: o.status ?? "SUCCEEDED", attempt: 0, quoteId: `quote-${o.id}`, idempotencyKey: `idem-${o.id}`,
    errorCode: null, errorMessage: null, externalRef: null, claimedAt: null, lockedBy: null, actualCreditsUsed: null, startedAt: null, completedAt: null, createdAt: new Date(),
  } as never);
}

const course = (id: string) => db.courses.find((c) => c.id === id)!;
const archive = (id: string) => {
  course(id).archivedAt = new Date();
  course(id).status = "ARCHIVED";
};
const canonical = (id: string) => db.canonicalBriefVersions.find((v) => v.id === id)!;
const strategy = (id: string) => db.strategyVersions.find((v) => v.id === id)!;
const outline = (id: string) => db.outlineVersions.find((v) => v.id === id)!;
const run = (id: string) => db.researchRuns.find((r) => r.id === id)!;

function courseLockOrder(spy: { mock: { calls: unknown[][]; invocationCallOrder: number[] } }): number {
  const i = spy.mock.calls.findIndex((c) => Array.isArray(c[0]) && (c[0] as string[]).join("?").includes("FOR NO KEY UPDATE"));
  return i === -1 ? -1 : spy.mock.invocationCallOrder[i]!;
}
/** Simulates "a concurrent writer committed just before this transaction was granted the Course lock": `inject` runs the moment the Course lock statement completes. */
function injectAfterCourseLock(inject: () => void): { fired: () => boolean } {
  const original = fakePrisma.$queryRaw.bind(fakePrisma) as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>;
  let fired = false;
  vi.spyOn(fakePrisma, "$queryRaw").mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const r = await original(strings, ...values);
    if (!fired && strings.join("?").includes("FOR NO KEY UPDATE")) {
      fired = true;
      inject();
    }
    return r;
  }) as never);
  return { fired: () => fired };
}
/**
 * A competing writer that COMMITTED just before this transaction was granted the Course lock. Like injectAfterCourseLock the change is visible to the in-flight transaction, but the fake
 * $transaction restores its entry snapshot when the transaction THROWS - which would also erase a change that, in PostgreSQL, was committed by ANOTHER transaction and therefore survives
 * this one's rollback. This helper replays the committed change after a rollback so the fake reflects the durable state a real database would show. It only replays when the transaction
 * actually threw after the change was injected; `inject` must be a plain insert/update (it is replayed against the already rolled-back state, so it is applied exactly once).
 */
function injectCommittedAfterCourseLock(inject: () => void): void {
  let fired = false;
  injectAfterCourseLock(() => {
    fired = true;
    inject();
  });
  const originalTransaction = fakePrisma.$transaction.bind(fakePrisma) as (arg: unknown, ...rest: unknown[]) => Promise<unknown>;
  vi.spyOn(fakePrisma, "$transaction").mockImplementation((async (arg: unknown, ...rest: unknown[]) => {
    try {
      return await originalTransaction(arg, ...rest);
    } catch (err) {
      if (fired) inject();
      throw err;
    }
  }) as never);
}
const ledgerSnapshot = () => structuredClone(db.creditLedgerEntries);

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("A.4A.2b canonical confirmation (Course-first, currency, strict N1)", () => {
  beforeEach(() => resetFakeDb());

  it("confirms a current IN_REVIEW draft: APPROVED, contentJson folded, the previous canonical version staled, all in one transaction after the Course lock", async () => {
    const ctx = await setup("a4a2b-c1@example.com");
    const v1 = seedCanonical(ctx.courseId, 1);
    const v2 = seedCanonical(ctx.courseId, 2, "IN_REVIEW");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const read = vi.spyOn(fakePrisma.canonicalBriefVersion, "findUnique");
    const write = vi.spyOn(fakePrisma.canonicalBriefVersion, "update");
    const tx = vi.spyOn(fakePrisma, "$transaction");
    const wire = await confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v2, { expectedRevision: canonicalRevisionOf(v2) });
    expect(wire.status).toBe("approved");
    expect(canonical(v2).status).toBe("APPROVED");
    expect(canonical(v1).status).toBe("STALE");
    expect(courseLockOrder(raw)).toBeGreaterThan(0);
    expect(courseLockOrder(raw)).toBeLessThan(read.mock.invocationCallOrder[0]!);
    expect(read.mock.invocationCallOrder[0]!).toBeLessThan(write.mock.invocationCallOrder[0]!);
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it("rejects a STALE draft (409 CANONICAL_VERSION_STALE); an already confirmed one keeps its existing 409 message", async () => {
    const ctx = await setup("a4a2b-c2@example.com");
    const stale = seedCanonical(ctx.courseId, 1, "STALE");
    const approved = seedCanonical(ctx.courseId, 2, "APPROVED");
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, stale, { expectedRevision: canonicalRevisionOf(stale) })).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_VERSION_STALE" });
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, approved, { expectedRevision: canonicalRevisionOf(approved) })).rejects.toMatchObject({ status: 409, message: "This canonical brief version is already confirmed" });
    expect(canonical(stale).status).toBe("STALE");
  });

  it("refuses to confirm an OLDER draft while a newer canonical version exists (409 CANONICAL_VERSION_SUPERSEDED); nothing changes", async () => {
    const ctx = await setup("a4a2b-c3@example.com");
    const old = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    seedCanonical(ctx.courseId, 2, "IN_REVIEW");
    const before = structuredClone(db.canonicalBriefVersions);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, old, { expectedRevision: canonicalRevisionOf(old) })).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_VERSION_SUPERSEDED" });
    expect(db.canonicalBriefVersions).toEqual(before);
  });

  it("the supersession is checked even when the draft is otherwise complete (precedes the pending-decision 400)", async () => {
    const ctx = await setup("a4a2b-c3b@example.com");
    const old = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    seedDecision(old);
    seedCanonical(ctx.courseId, 2, "IN_REVIEW");
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, old, { expectedRevision: canonicalRevisionOf(old) })).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_VERSION_SUPERSEDED" });
  });

  it("keeps the existing 400s: a PENDING recommendation or question blocks confirmation of the current draft", async () => {
    const ctx = await setup("a4a2b-c4@example.com");
    const v = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    const d = seedDecision(v);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v, { expectedRevision: canonicalRevisionOf(v) })).rejects.toMatchObject({ status: 400 });
    await decideRecommendation(ctx.workspaceId, ctx.courseId, v, d, { expectedRevision: canonicalRevisionOf(v), action: "accepted" } as never);
    seedQuestion(v);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v, { expectedRevision: canonicalRevisionOf(v) })).rejects.toMatchObject({ status: 400 });
    expect(canonical(v).status).toBe("IN_REVIEW");
  });

  it("rejects an archived course and a foreign workspace (404)", async () => {
    const ctx = await setup("a4a2b-c5@example.com");
    const other = await setup("a4a2b-c5b@example.com");
    const v = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    await expect(confirmCanonicalBrief(other.workspaceId, ctx.courseId, v, { expectedRevision: canonicalRevisionOf(v) })).rejects.toMatchObject({ status: 404 });
    await expect(confirmCanonicalBrief(other.workspaceId, other.courseId, v, { expectedRevision: canonicalRevisionOf(v) })).rejects.toMatchObject({ status: 404 });
    archive(ctx.courseId);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v, { expectedRevision: canonicalRevisionOf(v) })).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    expect(canonical(v).status).toBe("IN_REVIEW");
  });

  it("rejects a draft analysed from an OUTDATED intake snapshot; accepts a matching one", async () => {
    const ctx = await setup("a4a2b-c6@example.com");
    const s1 = seedIntake(ctx.courseId, 1);
    const outdated = seedCanonical(ctx.courseId, 1, "IN_REVIEW", s1);
    seedIntake(ctx.courseId, 2); // the intake changed after the analysis
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, outdated, { expectedRevision: canonicalRevisionOf(outdated) })).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_BASIS_OUTDATED" });
    expect(canonical(outdated).status).toBe("IN_REVIEW");
    const s2 = `cbrv-${ctx.courseId}-v2`;
    const fresh = seedCanonical(ctx.courseId, 2, "IN_REVIEW", s2);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, fresh, { expectedRevision: canonicalRevisionOf(fresh) })).resolves.toMatchObject({ status: "approved" });
  });

  it("F30: a canonical version with a NULL recorded intake basis fails closed (CANONICAL_BASIS_MISSING); nothing is confirmed", async () => {
    const ctx = await setup("a4a2b-c6b@example.com");
    seedIntake(ctx.courseId, 1);
    const v = seedCanonical(ctx.courseId, 1, "IN_REVIEW", null);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v, { expectedRevision: canonicalRevisionOf(v) })).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_BASIS_MISSING" });
    expect(canonical(v).status).toBe("IN_REVIEW");
  });

  it("confirmation and the supersession cascade are atomic: a failing cascade write rolls the confirmation and the previous version's staling back", async () => {
    const ctx = await setup("a4a2b-c7@example.com");
    const v1 = seedCanonical(ctx.courseId, 1);
    const v2 = seedCanonical(ctx.courseId, 2, "IN_REVIEW");
    vi.spyOn(fakePrisma.strategyVersion, "updateMany").mockRejectedValueOnce(new Error("cascade failed"));
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v2, { expectedRevision: canonicalRevisionOf(v2) })).rejects.toThrow("cascade failed");
    expect(canonical(v2).status).toBe("IN_REVIEW");
    expect(canonical(v1).status).toBe("APPROVED");
  });

  it("concurrent supersession: a newer canonical version committed just before the lock was granted is seen (re-read after the lock) and the confirmation is refused", async () => {
    const ctx = await setup("a4a2b-c8@example.com");
    const v1 = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    const race = injectAfterCourseLock(() => void seedCanonical(ctx.courseId, 2, "IN_REVIEW"));
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v1, { expectedRevision: canonicalRevisionOf(v1) })).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_VERSION_SUPERSEDED" });
    expect(race.fired()).toBe(true);
    expect(canonical(v1).status).toBe("IN_REVIEW");
  });

  it("concurrent confirmation: a competing confirmation that committed before the lock makes this one fail (already confirmed), never a second APPROVED row", async () => {
    const ctx = await setup("a4a2b-c9@example.com");
    const v = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    injectAfterCourseLock(() => void (canonical(v).status = "APPROVED"));
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v, { expectedRevision: canonicalRevisionOf(v) })).rejects.toMatchObject({ status: 409, message: "This canonical brief version is already confirmed" });
  });

  it("strict N1: confirming v3 makes the older IN_REVIEW draft (v1) STALE together with the previous APPROVED v2; content stays readable and unchanged", async () => {
    const ctx = await setup("a4a2b-n1@example.com");
    const v1 = seedCanonical(ctx.courseId, 1, "IN_REVIEW", undefined, { keep: "v1" });
    const v2 = seedCanonical(ctx.courseId, 2, "APPROVED", undefined, { keep: "v2" });
    const v3 = seedCanonical(ctx.courseId, 3, "IN_REVIEW");
    await confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v3, { expectedRevision: canonicalRevisionOf(v3) });
    expect(canonical(v1).status).toBe("STALE");
    expect(canonical(v2).status).toBe("STALE");
    expect(canonical(v3).status).toBe("APPROVED");
    expect(canonical(v1).contentJson).toEqual({ keep: "v1" });
    const res = await request(ctx.app).get(`/api/courses/${ctx.courseId}/canonical-brief/current`).set("Cookie", ctx.auth.cookieHeader);
    expect(res.status).toBe(200);
    // the stale draft can never be confirmed afterwards (no silent revival)
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, v1, { expectedRevision: canonicalRevisionOf(v1) })).rejects.toMatchObject({ errorCode: "CANONICAL_VERSION_STALE" });
  });

  it("strict N1 does not stale an approved artifact merely because a replacement draft exists: editing the draft leaves the approved canonical, strategy and outline untouched; staleness arrives only at confirmation", async () => {
    const ctx = await setup("a4a2b-n1b@example.com");
    const v1 = seedCanonical(ctx.courseId, 1);
    const sv = seedStrategy(ctx.courseId, v1);
    const ov = seedOutline(ctx.courseId, v1, { version: 1, status: "APPROVED", strategyVersionId: sv });
    const draft = seedCanonical(ctx.courseId, 2, "IN_REVIEW");
    const d = seedDecision(draft);
    await decideRecommendation(ctx.workspaceId, ctx.courseId, draft, d, { expectedRevision: canonicalRevisionOf(draft), action: "accepted" } as never);
    expect(canonical(v1).status).toBe("APPROVED");
    expect(strategy(sv).approvalStatus).toBe("APPROVED");
    expect(outline(ov).status).toBe("APPROVED");
    await confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, draft, { expectedRevision: canonicalRevisionOf(draft) });
    expect(strategy(sv).approvalStatus).toBe("STALE"); // existing downstream cascade semantics preserved
    expect(outline(ov).status).toBe("STALE");
  });

  it("shared N1 helper: stales only IN_REVIEW versions OLDER than the new one (never newer, never APPROVED/WAIVED/STALE rows, never another course)", async () => {
    const ctx = await setup("a4a2b-n1c@example.com");
    const other = await setup("a4a2b-n1d@example.com");
    const olderDraft = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    const approved = seedCanonical(ctx.courseId, 2, "APPROVED");
    const newerDraft = seedCanonical(ctx.courseId, 4, "IN_REVIEW");
    const otherDraft = seedCanonical(other.courseId, 1, "IN_REVIEW");
    const n = await fakePrisma.$transaction((tx: never) => lifecycle.staleSupersededCanonicalDrafts(tx, ctx.courseId, { id: "new", version: 3 }));
    expect(n).toBe(1);
    expect(canonical(olderDraft).status).toBe("STALE");
    expect(canonical(approved).status).toBe("APPROVED");
    expect(canonical(newerDraft).status).toBe("IN_REVIEW");
    expect(canonical(otherDraft).status).toBe("IN_REVIEW");
  });

  it("shared version allocation: max(version) across ALL statuses + 1", async () => {
    const ctx = await setup("a4a2b-alloc@example.com");
    seedCanonical(ctx.courseId, 1, "APPROVED");
    seedCanonical(ctx.courseId, 5, "STALE");
    seedCanonical(ctx.courseId, 3, "IN_REVIEW");
    expect(await fakePrisma.$transaction((tx: never) => lifecycle.allocateNextCanonicalVersionNumber(tx, ctx.courseId))).toBe(6);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("A.4A.2b recommendation / clarification mutations", () => {
  beforeEach(() => resetFakeDb());

  async function draftFixture(email: string) {
    const ctx = await setup(email);
    const v = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    return { ctx, v, d: seedDecision(v), q: seedQuestion(v) };
  }
  const decide = (f: Awaited<ReturnType<typeof draftFixture>>, ws = f.ctx.workspaceId) => decideRecommendation(ws, f.ctx.courseId, f.v, f.d, { expectedRevision: canonicalRevisionOf(f.v), action: "accepted" } as never);
  const answer = (f: Awaited<ReturnType<typeof draftFixture>>, ws = f.ctx.workspaceId) => answerClarificationQuestion(ws, f.ctx.courseId, f.v, f.q, { expectedRevision: canonicalRevisionOf(f.v), status: "answered", answerText: "yes" } as never);
  const MUTATIONS: [string, (f: Awaited<ReturnType<typeof draftFixture>>) => Promise<unknown>][] = [
    ["decideRecommendation", (f) => decide(f)],
    ["answerClarificationQuestion", (f) => answer(f)],
  ];

  it("both mutations work on a current draft and run Course lock -> read -> write in ONE transaction", async () => {
    const f = await draftFixture("a4a2b-m1@example.com");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const read = vi.spyOn(fakePrisma.canonicalBriefVersion, "findUnique");
    const wDec = vi.spyOn(fakePrisma.recommendationDecision, "update");
    const tx = vi.spyOn(fakePrisma, "$transaction");
    await decide(f);
    expect(courseLockOrder(raw)).toBeLessThan(read.mock.invocationCallOrder[0]!);
    expect(read.mock.invocationCallOrder[0]!).toBeLessThan(wDec.mock.invocationCallOrder[0]!);
    expect(tx).toHaveBeenCalledTimes(1);
    await answer(f);
    expect(db.clarificationQuestions[0]!.status).toBe("ANSWERED");
    expect(db.recommendationDecisions[0]!.action).toBe("ACCEPTED");
  });

  it.each(MUTATIONS)("%s: refuses a STALE version (CANONICAL_VERSION_STALE) and changes nothing", async (_n, call) => {
    const f = await draftFixture(`a4a2b-m2-${_n}@example.com`);
    canonical(f.v).status = "STALE";
    const before = structuredClone({ d: db.recommendationDecisions, q: db.clarificationQuestions });
    await expect(call(f)).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_VERSION_STALE" });
    expect({ d: db.recommendationDecisions, q: db.clarificationQuestions }).toEqual(before);
  });

  it.each(MUTATIONS)("%s: refuses a version that is no longer the latest (CANONICAL_VERSION_SUPERSEDED) and changes nothing", async (_n, call) => {
    const f = await draftFixture(`a4a2b-m3-${_n}@example.com`);
    seedCanonical(f.ctx.courseId, 2, "IN_REVIEW");
    const before = structuredClone({ d: db.recommendationDecisions, q: db.clarificationQuestions });
    await expect(call(f)).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_VERSION_SUPERSEDED" });
    expect({ d: db.recommendationDecisions, q: db.clarificationQuestions }).toEqual(before);
  });

  it.each(MUTATIONS)("%s: concurrent confirmation/supersession that commits just before the lock is granted is seen after the lock and refused", async (_n, call) => {
    const f = await draftFixture(`a4a2b-m4-${_n}@example.com`);
    const race = injectAfterCourseLock(() => void seedCanonical(f.ctx.courseId, 2, "IN_REVIEW"));
    const before = structuredClone({ d: db.recommendationDecisions, q: db.clarificationQuestions });
    await expect(call(f)).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_VERSION_SUPERSEDED" });
    expect(race.fired()).toBe(true);
    expect({ d: db.recommendationDecisions, q: db.clarificationQuestions }).toEqual(before);
  });

  it.each(MUTATIONS)("%s: refuses an archived course (COURSE_ARCHIVED); ownership and unknown ids are 404", async (_n, call) => {
    const f = await draftFixture(`a4a2b-m5-${_n}@example.com`);
    const stranger = await setup(`a4a2b-m5b-${_n}@example.com`);
    if (_n === "decideRecommendation") await expect(decide(f, stranger.workspaceId)).rejects.toMatchObject({ status: 404 });
    else await expect(answer(f, stranger.workspaceId)).rejects.toMatchObject({ status: 404 });
    archive(f.ctx.courseId);
    await expect(call(f)).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
  });

  it("unknown decision / question ids and versions of another course are 404", async () => {
    const f = await draftFixture("a4a2b-m6@example.com");
    await expect(decideRecommendation(f.ctx.workspaceId, f.ctx.courseId, f.v, "nope", { expectedRevision: canonicalRevisionOf(f.v), action: "accepted" } as never)).rejects.toMatchObject({ status: 404 });
    await expect(answerClarificationQuestion(f.ctx.workspaceId, f.ctx.courseId, f.v, "nope", { expectedRevision: canonicalRevisionOf(f.v), status: "skipped" } as never)).rejects.toMatchObject({ status: 404 });
    await expect(decideRecommendation(f.ctx.workspaceId, f.ctx.courseId, "missing", f.d, { expectedRevision: canonicalRevisionOf("missing"), action: "accepted" } as never)).rejects.toMatchObject({ status: 404 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("A.4A.2b research adoption (one Course-locked transaction, no financial or provider side effects)", () => {
  beforeEach(() => resetFakeDb());

  async function adoptFixture(email: string) {
    const ctx = await setup(email);
    const c1 = seedCanonical(ctx.courseId, 1, "APPROVED", undefined, { base: true });
    const r = seedRun(ctx.courseId, c1);
    const claim = seedClaim(r, "fact A", "adopted");
    const claim2 = seedClaim(r, "fact B", "pending");
    return { ctx, c1, r, claim, claim2 };
  }

  it("adopts the claims into a NEW APPROVED canonical version; the previous version and the source run go STALE; Course lock first; one transaction", async () => {
    const f = await adoptFixture("a4a2b-a1@example.com");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const readRun = vi.spyOn(fakePrisma.researchRun, "findUnique");
    const create = vi.spyOn(fakePrisma.canonicalBriefVersion, "create");
    const tx = vi.spyOn(fakePrisma, "$transaction");
    const wire = await adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim]);
    expect(wire.status).toBe("stale");
    expect(courseLockOrder(raw)).toBeLessThan(readRun.mock.invocationCallOrder[0]!);
    expect(readRun.mock.invocationCallOrder[0]!).toBeLessThan(create.mock.invocationCallOrder[0]!);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(canonical(f.c1).status).toBe("STALE");
    expect(canonical(f.c1).contentJson).toEqual({ base: true });
    const created = db.canonicalBriefVersions.find((v) => v.id !== f.c1)!;
    expect(created).toMatchObject({ version: 2, status: "APPROVED" });
    expect((created.contentJson as { adoptedResearchClaims: string[] }).adoptedResearchClaims).toEqual(["fact A"]);
    expect(run(f.r).status).toBe("STALE");
    expect(db.claims.length).toBe(2);
  });

  it("allocates the next version from max(version) across ALL statuses (a STALE v4 and an IN_REVIEW row older than the current canonical do not collide) and applies strict N1", async () => {
    const f = await adoptFixture("a4a2b-a2@example.com");
    const ctx = f.ctx;
    // current canonical is the highest APPROVED (v1); a STALE v4 exists with a higher number, and an older-than-new IN_REVIEW row v3 exists
    seedCanonical(ctx.courseId, 3, "IN_REVIEW");
    seedCanonical(ctx.courseId, 4, "STALE");
    await expect(adoptClaims(ctx.workspaceId, ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ errorCode: "CANONICAL_DRAFT_PENDING" }); // v3 is a newer IN_REVIEW draft than current v1
    db.canonicalBriefVersions.find((v) => v.version === 3)!.status = "STALE";
    await adoptClaims(ctx.workspaceId, ctx.courseId, f.r, [f.claim]);
    expect(Math.max(...db.canonicalBriefVersions.map((v) => v.version))).toBe(5);
    expect(db.canonicalBriefVersions.find((v) => v.version === 5)!.status).toBe("APPROVED");
  });

  it("strict N1 on adoption: an older IN_REVIEW canonical draft becomes STALE when the adoption publishes a new canonical version", async () => {
    const ctx = await setup("a4a2b-a2b@example.com");
    const oldDraft = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    const cur = seedCanonical(ctx.courseId, 2, "APPROVED");
    const r = seedRun(ctx.courseId, cur);
    const c = seedClaim(r, "fact");
    await adoptClaims(ctx.workspaceId, ctx.courseId, r, [c]);
    expect(canonical(oldDraft).status).toBe("STALE");
    expect(canonical(cur).status).toBe("STALE");
  });

  it("creates no job, quote, reservation, charge or provider request: jobs, quotes, balance and the whole ledger are unchanged", async () => {
    const f = await adoptFixture("a4a2b-a3@example.com");
    const balance = await getBalance(f.ctx.workspaceId);
    const ledger = ledgerSnapshot();
    const jobs = db.generationJobs.length;
    const quotes = db.generationQuotes.length;
    await adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim]);
    expect(db.generationJobs).toHaveLength(jobs);
    expect(db.generationQuotes).toHaveLength(quotes);
    expect(await getBalance(f.ctx.workspaceId)).toEqual(balance);
    expect(db.creditLedgerEntries).toEqual(ledger);
  });

  it("repeated adoption: the second attempt is refused (the first staled the source run) and exactly one new canonical version exists", async () => {
    const f = await adoptFixture("a4a2b-a4@example.com");
    await adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim]);
    const count = db.canonicalBriefVersions.length;
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ status: 409, errorCode: "RESEARCH_RUN_STALE" });
    expect(db.canonicalBriefVersions).toHaveLength(count);
  });

  it("concurrent adoption: a competing adoption that committed just before the lock was granted makes this one fail on the re-read run status; one new version only", async () => {
    const f = await adoptFixture("a4a2b-a5@example.com");
    injectCommittedAfterCourseLock(() => {
      run(f.r).status = "STALE";
      seedCanonical(f.ctx.courseId, 2, "APPROVED");
      canonical(f.c1).status = "STALE";
    });
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ errorCode: "RESEARCH_RUN_STALE" });
    expect(db.canonicalBriefVersions).toHaveLength(2);
  });

  const ADOPT_REJECTIONS: [string, (f: { r: string }) => void, string][] = [
    ["a STALE run", (f) => void (run(f.r).status = "STALE"), "RESEARCH_RUN_STALE"],
    ["an unfinished run", (f) => void (run(f.r).status = "NOT_STARTED"), "RESEARCH_RUN_NOT_READY"],
    ["a run built on a different canonical version", (f) => void (run(f.r).canonicalBriefVersionId = "cbv-other"), "RESEARCH_RUN_BASIS_MISMATCH"],
    ["a run with no recorded canonical basis", (f) => void (run(f.r).canonicalBriefVersionId = null), "RESEARCH_RUN_BASIS_MISMATCH"],
  ];
  it.each(ADOPT_REJECTIONS)("rejects %s and creates nothing", async (_label, mutate, code) => {
    const f = await adoptFixture(`a4a2b-a6-${code}-${_label.length}@example.com`);
    mutate(f);
    const before = structuredClone({ c: db.canonicalBriefVersions, claims: db.claims });
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ status: 409, errorCode: code });
    expect({ c: db.canonicalBriefVersions, claims: db.claims }).toEqual(before);
  });

  it("rejects a run of another course / foreign workspace (404), unknown or duplicate claim ids (400) and an ignored claim (409)", async () => {
    const f = await adoptFixture("a4a2b-a7@example.com");
    const other = await setup("a4a2b-a7b@example.com");
    await expect(adoptClaims(other.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ status: 404 });
    await expect(adoptClaims(f.ctx.workspaceId, other.courseId, f.r, [f.claim])).rejects.toMatchObject({ status: 404 });
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, ["nope"])).rejects.toMatchObject({ status: 400 });
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim, f.claim])).rejects.toMatchObject({ status: 400 });
    db.claims.find((c) => c.id === f.claim2)!.reviewStatus = "ignored";
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim2])).rejects.toMatchObject({ status: 409, errorCode: "RESEARCH_CLAIM_IGNORED" });
  });

  it("rejects an archived course and a course without a confirmed canonical brief (existing 400)", async () => {
    const f = await adoptFixture("a4a2b-a8@example.com");
    archive(f.ctx.courseId);
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    const bare = await setup("a4a2b-a8b@example.com");
    const r = seedRun(bare.courseId, null);
    const c = seedClaim(r, "x");
    await expect(adoptClaims(bare.workspaceId, bare.courseId, r, [c])).rejects.toMatchObject({ status: 400 });
  });

  it("rejects while a newer IN_REVIEW canonical draft exists (CANONICAL_DRAFT_PENDING); a newer STALE row does not block", async () => {
    const f = await adoptFixture("a4a2b-a9@example.com");
    const draft = seedCanonical(f.ctx.courseId, 2, "IN_REVIEW");
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_DRAFT_PENDING" });
    canonical(draft).status = "STALE";
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).resolves.toBeDefined();
  });

  it("rejects when the current canonical was analysed from an outdated intake snapshot (CANONICAL_BASIS_OUTDATED)", async () => {
    const ctx = await setup("a4a2b-a10@example.com");
    const s1 = seedIntake(ctx.courseId, 1);
    const c1 = seedCanonical(ctx.courseId, 1, "APPROVED", s1);
    seedIntake(ctx.courseId, 2);
    const r = seedRun(ctx.courseId, c1);
    const c = seedClaim(r, "x");
    await expect(adoptClaims(ctx.workspaceId, ctx.courseId, r, [c])).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_BASIS_OUTDATED" });
  });

  it("rejects while a brief_analysis job is QUEUED or RUNNING (BRIEF_ANALYSIS_ACTIVE)", async () => {
    const f = await adoptFixture("a4a2b-a11@example.com");
    for (const status of ["QUEUED", "RUNNING"]) {
      seedJob(f.ctx, { id: `job-${status}`, status });
      await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ status: 409, errorCode: "BRIEF_ANALYSIS_ACTIVE" });
      db.generationJobs.length = 0;
    }
  });

  it("rejects while a result checkpoint of this course is PENDING_PUBLICATION (BRIEF_ANALYSIS_PUBLICATION_PENDING)", async () => {
    const f = await adoptFixture("a4a2b-a11c@example.com");
    seedJob(f.ctx, { id: "job-succeeded-pending", status: "SUCCEEDED" });
    db.briefAnalysisCheckpoints.push({ id: "cp-pending", jobId: "job-succeeded-pending", state: "PENDING_PUBLICATION" });
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ status: 409, errorCode: "BRIEF_ANALYSIS_PUBLICATION_PENDING" });
    expect(db.canonicalBriefVersions).toHaveLength(1);
  });

  it("finished work, other stages, other courses and PUBLISHED/ABANDONED checkpoints do not block adoption", async () => {
    const f = await adoptFixture("a4a2b-a11d@example.com");
    const other = await setup("a4a2b-a11b@example.com");
    seedJob(f.ctx, { id: "job-done", status: "SUCCEEDED" });
    seedJob(f.ctx, { id: "job-failed", status: "FAILED" });
    seedJob(f.ctx, { id: "job-research", stage: "research", status: "RUNNING" });
    seedJob(other, { id: "job-other-course", status: "RUNNING" });
    db.briefAnalysisCheckpoints.push(
      { id: "cp-published", jobId: "job-done", state: "PUBLISHED" },
      { id: "cp-abandoned", jobId: "job-failed", state: "ABANDONED" },
      { id: "cp-other-course", jobId: "job-other-course", state: "PENDING_PUBLICATION" },
    );
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).resolves.toBeDefined();
  });

  it("a brief_analysis job that appears just before the Course lock was granted (job creation committed first) is seen after the lock and blocks the adoption", async () => {
    const f = await adoptFixture("a4a2b-a12@example.com");
    injectAfterCourseLock(() => seedJob(f.ctx, { id: "job-late", status: "QUEUED" }));
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ errorCode: "BRIEF_ANALYSIS_ACTIVE" });
  });

  it("a newer canonical version / intake snapshot committed just before the lock is seen after the lock (adoption refused)", async () => {
    const f = await adoptFixture("a4a2b-a13@example.com");
    injectAfterCourseLock(() => void seedCanonical(f.ctx.courseId, 2, "IN_REVIEW"));
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toMatchObject({ errorCode: "CANONICAL_DRAFT_PENDING" });
  });

  it("is atomic: a failing cascade write rolls back the claim marking and the new canonical version", async () => {
    const f = await adoptFixture("a4a2b-a14@example.com");
    db.claims.find((c) => c.id === f.claim)!.reviewStatus = "pending";
    vi.spyOn(fakePrisma.strategyVersion, "updateMany").mockRejectedValueOnce(new Error("cascade failed"));
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.claim])).rejects.toThrow("cascade failed");
    expect(db.canonicalBriefVersions).toHaveLength(1);
    expect(db.claims.find((c) => c.id === f.claim)!.reviewStatus).toBe("pending");
    expect(run(f.r).status).toBe("IN_REVIEW");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("A.4A.2b (F29) Strategy currency for Outline", () => {
  beforeEach(() => resetFakeDb());

  async function fx(email: string, o: { strategyStatus?: StageStatus } = {}) {
    const ctx = await setup(email);
    const c1 = seedCanonical(ctx.courseId, 1);
    const sv = seedStrategy(ctx.courseId, c1, { status: o.strategyStatus ?? "APPROVED" });
    course(ctx.courseId).approvedStrategyVersionId = sv;
    return { ctx, c1, sv };
  }
  const CODE = "OUTLINE_STRATEGY_BASIS_INVALID";

  it("approve succeeds when the recorded Strategy is APPROVED/WAIVED, current-canonical and the approved pointer", async () => {
    const { ctx, c1, sv } = await fx("a4a2b-f1@example.com");
    const o = seedOutline(ctx.courseId, c1, { version: 1, status: "IN_REVIEW", strategyVersionId: sv });
    await expect(approveOutlineVersion(ctx.workspaceId, ctx.courseId, o, ctx.userId)).resolves.toMatchObject({ status: "approved" });
    strategy(sv).approvalStatus = "WAIVED";
    const o2 = seedOutline(ctx.courseId, c1, { version: 2, status: "IN_REVIEW", strategyVersionId: sv });
    await expect(approveOutlineVersion(ctx.workspaceId, ctx.courseId, o2, ctx.userId)).resolves.toMatchObject({ status: "approved" });
  });

  const STRATEGY_BREAKS: [string, (f: { ctx: Ctx; sv: string }) => void][] = [
    ["a STALE strategy", (f) => void (strategy(f.sv).approvalStatus = "STALE")],
    ["an unapproved (IN_REVIEW) strategy", (f) => void (strategy(f.sv).approvalStatus = "IN_REVIEW")],
    ["a strategy built on a superseded canonical brief", (f) => void (strategy(f.sv).canonicalBriefVersionId = "cbv-old")],
    [
      "a strategy replaced by a different approved one",
      (f) => {
        const other = seedStrategy(f.ctx.courseId, strategy(f.sv).canonicalBriefVersionId, { version: 2 });
        course(f.ctx.courseId).approvedStrategyVersionId = other;
      },
    ],
    ["a strategy that no longer exists", (f) => void db.strategyVersions.splice(db.strategyVersions.findIndex((v) => v.id === f.sv), 1)],
    ["a strategy of another course", (f) => void (strategy(f.sv).courseId = "other-course")],
  ];
  it.each(STRATEGY_BREAKS)("approve is refused for %s (OUTLINE_STRATEGY_BASIS_INVALID); status, pointer and Approval rows unchanged", async (_label, mutate) => {
    const f = await fx(`a4a2b-f2-${_label.length}-${_label.charCodeAt(3)}@example.com`);
    const o = seedOutline(f.ctx.courseId, f.c1, { version: 1, status: "IN_REVIEW", strategyVersionId: f.sv });
    mutate(f);
    await expect(approveOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, o, f.ctx.userId)).rejects.toMatchObject({ status: 409, errorCode: CODE });
    expect(outline(o).status).toBe("IN_REVIEW");
    expect(course(f.ctx.courseId).approvedOutlineVersionId).toBeNull();
    expect(db.approvals).toHaveLength(0);
  });

  it("waive cannot bypass a stale Strategy: a STALE outline whose strategy is STALE stays STALE and is not made the approved outline", async () => {
    const f = await fx("a4a2b-f3@example.com", { strategyStatus: "STALE" });
    const o = seedOutline(f.ctx.courseId, f.c1, { version: 1, status: "STALE", strategyVersionId: f.sv });
    await expect(waiveOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, o, f.ctx.userId)).rejects.toMatchObject({ status: 409, errorCode: CODE });
    expect(outline(o).status).toBe("STALE");
    expect(course(f.ctx.courseId).approvedOutlineVersionId).toBeNull();
    expect(db.approvals).toHaveLength(0);
  });

  it("waive of a STALE outline whose Strategy is valid (staled only by research) still works", async () => {
    const f = await fx("a4a2b-f3b@example.com");
    const o = seedOutline(f.ctx.courseId, f.c1, { version: 1, status: "STALE", strategyVersionId: f.sv });
    await expect(waiveOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, o, f.ctx.userId)).resolves.toMatchObject({ status: "waived" });
  });

  it("supported no-strategy shape: an outline with strategyVersionId NULL is not checked (approve, edit and restore keep working); no parent id is invented", async () => {
    const f = await fx("a4a2b-f4@example.com");
    const o = seedOutline(f.ctx.courseId, f.c1, { version: 1, status: "IN_REVIEW", strategyVersionId: null });
    strategy(f.sv).approvalStatus = "STALE"; // irrelevant to an outline that records no strategy
    await expect(approveOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, o, f.ctx.userId)).resolves.toMatchObject({ status: "approved" });
    await expect(addOutlineModule(f.ctx.workspaceId, f.ctx.courseId, { title: "x" })).resolves.toMatchObject({ status: "in_review" });
    await expect(restoreOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, o)).resolves.toBeDefined();
    expect(db.outlineVersions.every((v) => v.strategyVersionId === null)).toBe(true);
  });

  it("edit (in place and fork) and restore are refused while the recorded Strategy is invalid, create nothing, and historical versions stay readable", async () => {
    const f = await fx("a4a2b-f5@example.com");
    const approved = seedOutline(f.ctx.courseId, f.c1, { version: 1, status: "APPROVED", strategyVersionId: f.sv });
    strategy(f.sv).approvalStatus = "STALE";
    const count = db.outlineVersions.length;
    await expect(addOutlineModule(f.ctx.workspaceId, f.ctx.courseId, { title: "x" })).rejects.toMatchObject({ status: 409, errorCode: CODE });
    await expect(restoreOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, approved)).rejects.toMatchObject({ status: 409, errorCode: CODE });
    const draft = seedOutline(f.ctx.courseId, f.c1, { version: 2, status: "IN_REVIEW", strategyVersionId: f.sv });
    await expect(addOutlineModule(f.ctx.workspaceId, f.ctx.courseId, { title: "x" })).rejects.toMatchObject({ status: 409, errorCode: CODE });
    expect(db.outlineVersions).toHaveLength(count + 1);
    expect((await getOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, approved)).id).toBe(approved);
    expect((await getOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, draft)).id).toBe(draft);
  });

  it("a valid current draft is still edited in place when its Strategy is valid", async () => {
    const f = await fx("a4a2b-f6@example.com");
    seedOutline(f.ctx.courseId, f.c1, { version: 1, status: "IN_REVIEW", strategyVersionId: f.sv });
    await expect(addOutlineModule(f.ctx.workspaceId, f.ctx.courseId, { title: "ok" })).resolves.toMatchObject({ status: "in_review" });
    expect(db.outlineVersions).toHaveLength(1);
  });

  it("the Strategy is validated under the Course lock: a pointer change committed just before the lock was granted refuses the approval", async () => {
    const f = await fx("a4a2b-f7@example.com");
    const o = seedOutline(f.ctx.courseId, f.c1, { version: 1, status: "IN_REVIEW", strategyVersionId: f.sv });
    injectAfterCourseLock(() => void (course(f.ctx.courseId).approvedStrategyVersionId = seedStrategy(f.ctx.courseId, f.c1, { version: 2 })));
    await expect(approveOutlineVersion(f.ctx.workspaceId, f.ctx.courseId, o, f.ctx.userId)).rejects.toMatchObject({ errorCode: CODE });
    expect(outline(o).status).toBe("IN_REVIEW");
  });

  it("job creation: an outline quote whose Strategy was replaced after the quote is refused (409 OUTLINE_STRATEGY_BASIS_INVALID) with no job, no reservation and an unchanged ledger; a fresh quote works", async () => {
    const f = await fx("a4a2b-f8@example.com");
    const quote = await createGenerationQuote(f.ctx.workspaceId, f.ctx.courseId, "outline");
    const replacement = seedStrategy(f.ctx.courseId, f.c1, { version: 2 });
    course(f.ctx.courseId).approvedStrategyVersionId = replacement;
    const balance = await getBalance(f.ctx.workspaceId);
    const ledger = ledgerSnapshot();
    await expect(createGenerationJob(f.ctx.workspaceId, f.ctx.userId, f.ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" })).rejects.toMatchObject({ status: 409, errorCode: CODE });
    expect(db.generationJobs).toHaveLength(0);
    expect(await getBalance(f.ctx.workspaceId)).toEqual(balance);
    expect(db.creditLedgerEntries).toEqual(ledger);
    const fresh = await createGenerationQuote(f.ctx.workspaceId, f.ctx.courseId, "outline");
    const job = await createGenerationJob(f.ctx.workspaceId, f.ctx.userId, f.ctx.courseId, { quoteId: fresh.id, idempotencyKey: "k2" });
    expect(job.status).toBe("queued");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("A.4A.2b GenerationJob provenance resolver (read-only)", () => {
  beforeEach(() => resetFakeDb());

  async function pf(email: string) {
    const ctx = await setup(email);
    const snap = seedIntake(ctx.courseId, 1);
    const cv = seedCanonical(ctx.courseId, 1, "IN_REVIEW", snap);
    return { ctx, snap, cv };
  }
  const resolve = (courseId: string, cv: string) =>
    provenance.resolveCanonicalBriefProvenance(fakePrisma as never, { id: cv, courseId, basisBriefVersionId: canonical(cv).basisBriefVersionId });
  const goodJob = (f: { ctx: Ctx; snap: string; cv: string }, over: Record<string, unknown> = {}) =>
    seedJob(f.ctx, { id: "job-1", stage: "brief_analysis", status: "SUCCEEDED", targetType: "CanonicalBriefVersion", targetId: f.cv, snapshot: { stageInput: { basisBriefVersionId: f.snap } }, ...(over as object) });

  it("resolves a unique, consistent producing job as VERIFIED (internal job id + recorded basis)", async () => {
    const f = await pf("a4a2b-p1@example.com");
    goodJob(f);
    expect(await resolve(f.ctx.courseId, f.cv)).toEqual({ status: "VERIFIED", jobId: "job-1", basisBriefVersionId: f.snap });
  });

  it("a research-adopted version (no job targets it) is UNKNOWN / NO_PRODUCING_JOB - provenance is never fabricated, not even from a nearby job or from timestamps", async () => {
    const f = await pf("a4a2b-p2@example.com");
    seedJob(f.ctx, { id: "job-near", stage: "brief_analysis", status: "SUCCEEDED", targetType: null, targetId: null, snapshot: { stageInput: { basisBriefVersionId: f.snap } } });
    expect(await resolve(f.ctx.courseId, f.cv)).toEqual({ status: "UNKNOWN", reason: "NO_PRODUCING_JOB" });
  });

  it("two jobs targeting the same version are UNKNOWN / AMBIGUOUS_PRODUCING_JOBS (no evidence is merged)", async () => {
    const f = await pf("a4a2b-p3@example.com");
    goodJob(f);
    goodJob(f, { id: "job-2" });
    expect(await resolve(f.ctx.courseId, f.cv)).toEqual({ status: "UNKNOWN", reason: "AMBIGUOUS_PRODUCING_JOBS" });
  });

  const CONFLICTS: [string, Record<string, unknown>][] = [
    ["another course", { courseId: "some-other-course" }],
    ["another stage", { stage: "research" }],
    ["a non-successful status", { status: "FAILED" }],
    ["a recorded basis that differs from the version's basis", { snapshot: { stageInput: { basisBriefVersionId: "different" } } }],
  ];
  it.each(CONFLICTS)("a single job with %s is UNKNOWN / EVIDENCE_CONFLICT", async (_l, over) => {
    const f = await pf(`a4a2b-p4-${_l.length}@example.com`);
    goodJob(f, over);
    expect(await resolve(f.ctx.courseId, f.cv)).toEqual({ status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" });
  });

  const MALFORMED: [string, Record<string, unknown>][] = [
    ["no snapshot", { snapshot: null }],
    ["a snapshot without stageInput", { snapshot: {} }],
    ["a non-string basis", { snapshot: { stageInput: { basisBriefVersionId: 7 } } }],
    ["an array snapshot", { snapshot: [] }],
  ];
  it.each(MALFORMED)("a single job with %s is UNKNOWN / MALFORMED_EVIDENCE", async (_l, over) => {
    const f = await pf(`a4a2b-p5-${_l.length}@example.com`);
    goodJob(f, over);
    expect(await resolve(f.ctx.courseId, f.cv)).toEqual({ status: "UNKNOWN", reason: "MALFORMED_EVIDENCE" });
  });

  it("a version with no recorded basis cannot be verified (MALFORMED_EVIDENCE); a recorded basis that is not a snapshot of THIS course is a conflict", async () => {
    const f = await pf("a4a2b-p6@example.com");
    goodJob(f);
    canonical(f.cv).basisBriefVersionId = null;
    expect(await resolve(f.ctx.courseId, f.cv)).toEqual({ status: "UNKNOWN", reason: "MALFORMED_EVIDENCE" });
    canonical(f.cv).basisBriefVersionId = f.snap;
    db.courseBriefVersions.find((v) => v.id === f.snap)!.courseId = "foreign-course";
    expect(await resolve(f.ctx.courseId, f.cv)).toEqual({ status: "UNKNOWN", reason: "EVIDENCE_CONFLICT" });
  });

  it("the resolver is read-only: it writes nothing", async () => {
    const f = await pf("a4a2b-p7@example.com");
    goodJob(f);
    const before = structuredClone(db);
    await resolve(f.ctx.courseId, f.cv);
    expect(structuredClone(db)).toEqual(before);
  });

  it("observeCanonicalBasis reports the raw observations (current canonical, newer draft, active jobs, pending checkpoints, provenance) without public wording", async () => {
    const f = await pf("a4a2b-p8@example.com");
    canonical(f.cv).status = "APPROVED";
    seedCanonical(f.ctx.courseId, 2, "IN_REVIEW");
    goodJob(f);
    seedJob(f.ctx, { id: "job-run", status: "RUNNING" });
    db.briefAnalysisCheckpoints.push({ id: "cp", jobId: "job-1", state: "PENDING_PUBLICATION" });
    const obs = await fakePrisma.$transaction((tx: never) => provenance.observeCanonicalBasis(tx, f.ctx.courseId));
    expect(obs).toMatchObject({
      latestIntakeSnapshotId: f.snap,
      currentCanonical: { id: f.cv, version: 1 },
      newerCanonicalDraft: { version: 2 },
      activeAnalysisJobs: 1,
      pendingCheckpoints: 1,
      currentCanonicalProvenance: { status: "VERIFIED" },
    });
  });
});
