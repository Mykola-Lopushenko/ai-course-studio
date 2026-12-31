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
const { adoptClaims, decideClaim } = await import("../src/modules/research/research.service");
const freshnessModule = await import("../src/modules/canonicalBrief/canonicalBrief.freshness");
const { ensureIntakeSnapshot, syncedSnapshotData } = await import("./helpers/intakeBasis");
const shared = await import("@ai-course-builder/shared");
const { Prisma } = await import("@prisma/client");

/**
 * UX-3C.5A.4A.2b-Fix1 regression tests (fake in-memory database; PREPARED, NOT RUN by the implementer). Covers F30 (fail-closed intake basis), F31 (recommendation / clarification currency),
 * F32 (outline_module / outline_lesson dependency revalidation), F33 (claim decision vs adoption) and the public Freshness endpoint (HTTP + pure evaluator). The fake has no locks and no
 * snapshot isolation: concurrency is simulated by writing a change at the moment the Course lock is granted; the real REPEATABLE READ / lock behavior is in
 * canonicalConsistency.a4a2bFix1.postgres.integration.test.ts.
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
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "Fix1" });
  return { app, auth, workspaceId, userId: user.id, courseId: res.body.course.id as string };
}

const course = (id: string) => db.courses.find((c) => c.id === id)!;
const canonical = (id: string) => db.canonicalBriefVersions.find((v) => v.id === id)!;
const claim = (id: string) => db.claims.find((c) => c.id === id)!;
const run = (id: string) => db.researchRuns.find((r) => r.id === id)!;

function seedCanonical(courseId: string, version: number, status: StageStatus = "APPROVED", basis: string | null | undefined = undefined): string {
  const id = `cbv-${courseId}-v${version}`;
  db.canonicalBriefVersions.push({
    id, courseId, version, basisBriefVersionId: basis === undefined ? ensureIntakeSnapshot(courseId) : basis, contentJson: {}, aiAnalysisJson: [], status,
    confirmedAt: status === "APPROVED" ? new Date("2026-01-02T03:04:05.000Z") : null, createdAt: new Date(),
  } as never);
  return id;
}
function seedSnapshot(courseId: string, version: number, dataJson: unknown = syncedSnapshotData(courseId)): string {
  const id = `cbrv-${courseId}-v${version}`;
  db.courseBriefVersions.push({ id, courseId, version, dataJson, submittedAt: new Date() } as never);
  return id;
}
/** A snapshot that is IN SYNC with the course's live intake (its dataJson is the live projection itself). */
function seedSyncedSnapshot(courseId: string, version: number): string {
  const live = shared.projectLiveIntake(course(courseId) as never);
  if (!live.ok) throw new Error("fixture: live intake unreadable");
  return seedSnapshot(courseId, version, live.value);
}
function seedDecision(versionId: string, action = "PENDING"): string {
  const id = `dec-${versionId}`;
  db.recommendationDecisions.push({ id, canonicalBriefVersionId: versionId, recommendationKey: "rec-1", action, editedValueJson: null, decidedAt: null, createdAt: new Date() } as never);
  return id;
}
function seedQuestion(versionId: string): string {
  const id = `q-${versionId}`;
  db.clarificationQuestions.push({ id, canonicalBriefVersionId: versionId, question: "Q?", reasonContext: null, status: "PENDING", answerText: null, answeredAt: null, createdAt: new Date() } as never);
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
function seedStrategy(courseId: string, canonicalId: string, version = 1): string {
  const id = `sv-${courseId}-v${version}`;
  db.strategyVersions.push({
    id, courseId, canonicalBriefVersionId: canonicalId, researchRunId: null, generationJobId: null, version, inputsJson: null, strategyJson: {},
    approvalStatus: "APPROVED", selectedOptionId: null, approvedAt: null, createdAt: new Date(),
  } as never);
  return id;
}
function seedOutlineTree(courseId: string, canonicalId: string, strategyId: string): { outlineId: string; moduleId: string; lessonId: string } {
  const outlineId = `ov-${courseId}-v1`;
  db.outlineVersions.push({
    id: outlineId, courseId, canonicalBriefVersionId: canonicalId, researchRunId: null, strategyVersionId: strategyId, generationJobId: null,
    version: 1, title: "T", summary: null, status: "IN_REVIEW", totalDuration: null, createdAt: new Date(),
  } as never);
  const moduleId = `mod-${courseId}`;
  db.modules.push({ id: moduleId, courseId, outlineVersionId: outlineId, order: 1, title: "M", objective: null, duration: null, reviewStatus: "PENDING", forkedFromId: null } as never);
  const lessonId = `les-${courseId}`;
  db.lessons.push({
    id: lessonId, courseId, moduleId, order: 1, title: "L", objective: null, duration: null, metadataJson: null, reviewStatus: "PENDING", forkedFromId: null,
    approvedScriptVersionId: null, approvedSlideDeckVersionId: null,
  } as never);
  return { outlineId, moduleId, lessonId };
}
function seedJob(ctx: { courseId: string; userId: string }, o: { id: string; stage?: string; status?: string; targetType?: string | null; targetId?: string | null; snapshot?: unknown }): void {
  db.generationJobs.push({
    id: o.id, courseId: ctx.courseId, userId: ctx.userId, stage: o.stage ?? "brief_analysis", targetType: o.targetType ?? null, targetId: o.targetId ?? null,
    inputSnapshot: o.snapshot ?? null, promptVersionId: null, provider: "mock", model: "m", status: o.status ?? "SUCCEEDED", attempt: 0, quoteId: `quote-${o.id}`, idempotencyKey: `idem-${o.id}`,
    errorCode: null, errorMessage: null, externalRef: null, claimedAt: null, lockedBy: null, actualCreditsUsed: null, startedAt: null, completedAt: null, createdAt: new Date(),
  } as never);
}
function injectAfterCourseLock(inject: () => void): void {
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

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F30 - fail-closed intake basis for confirm and research adoption", () => {
  beforeEach(() => resetFakeDb());

  const BREAKS: [string, (courseId: string, cv: string) => void, string][] = [
    ["a NULL recorded basis", (_c, cv) => void (canonical(cv).basisBriefVersionId = null), "CANONICAL_BASIS_MISSING"],
    ["a basis id that does not exist", (_c, cv) => void (canonical(cv).basisBriefVersionId = "no-such-snapshot"), "CANONICAL_BASIS_INCOMPATIBLE"],
    [
      "a basis snapshot that belongs to ANOTHER course",
      (c, cv) => void (db.courseBriefVersions.find((v) => v.id === canonical(cv).basisBriefVersionId && v.courseId === c)!.courseId = "foreign-course"),
      "CANONICAL_BASIS_INCOMPATIBLE",
    ],
    [
      "an UNREADABLE basis snapshot",
      (c, cv) => void (db.courseBriefVersions.find((v) => v.id === canonical(cv).basisBriefVersionId && v.courseId === c)!.dataJson = { basics: "garbage" }),
      "CANONICAL_BASIS_UNREADABLE",
    ],
    ["an OLDER (valid) basis snapshot", (c) => void seedSnapshot(c, 2), "CANONICAL_BASIS_OUTDATED"],
  ];

  it.each(BREAKS)("confirm is refused for %s; the draft stays IN_REVIEW and nothing is staled", async (label, mutate, code) => {
    const ctx = await setup(`f30-confirm-${code}-${label.length}@example.com`);
    const prev = seedCanonical(ctx.courseId, 1);
    const draft = seedCanonical(ctx.courseId, 2, "IN_REVIEW");
    mutate(ctx.courseId, draft);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, draft, { expectedRevision: canonicalRevisionOf(draft) })).rejects.toMatchObject({ status: 409, errorCode: code });
    expect(canonical(draft).status).toBe("IN_REVIEW");
    expect(canonical(prev).status).toBe("APPROVED");
  });

  it.each(BREAKS)("research adoption is refused for %s; no canonical version is created, the run and claims are unchanged", async (label, mutate, code) => {
    const ctx = await setup(`f30-adopt-${code}-${label.length}@example.com`);
    const cv = seedCanonical(ctx.courseId, 1);
    const r = seedRun(ctx.courseId, cv);
    const c = seedClaim(r, "fact A", "adopted");
    mutate(ctx.courseId, cv);
    await expect(adoptClaims(ctx.workspaceId, ctx.courseId, r, [c])).rejects.toMatchObject({ status: 409, errorCode: code });
    expect(db.canonicalBriefVersions).toHaveLength(1);
    expect(run(r).status).toBe("IN_REVIEW");
  });

  it("a valid current basis (readable, same course, the latest snapshot) is accepted by confirm and adoption", async () => {
    const ctx = await setup("f30-valid@example.com");
    seedCanonical(ctx.courseId, 1);
    const draft = seedCanonical(ctx.courseId, 2, "IN_REVIEW");
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, draft, { expectedRevision: canonicalRevisionOf(draft) })).resolves.toMatchObject({ status: "approved" });
    const r = seedRun(ctx.courseId, draft);
    const c = seedClaim(r, "fact A", "adopted");
    await expect(adoptClaims(ctx.workspaceId, ctx.courseId, r, [c])).resolves.toBeDefined();
  });

  it("historical read access is preserved: a canonical version with a missing basis is still readable through GET current", async () => {
    const ctx = await setup("f30-read@example.com");
    const v = seedCanonical(ctx.courseId, 1, "APPROVED", null);
    const res = await request(ctx.app).get(`/api/courses/${ctx.courseId}/canonical-brief/current`).set("Cookie", ctx.auth.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.body.canonicalBrief.id).toBe(v);
    expect(canonical(v).basisBriefVersionId).toBeNull(); // nothing was backfilled
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F31 - recommendation / clarification currency (intake basis, same Course-locked transaction)", () => {
  beforeEach(() => resetFakeDb());

  async function fx(email: string, basis: string | null | undefined = undefined) {
    const ctx = await setup(email);
    const v = seedCanonical(ctx.courseId, 1, "IN_REVIEW", basis);
    return { ctx, v, dec: seedDecision(v), q: seedQuestion(v) };
  }

  it("valid current-version behavior is preserved: both mutations succeed", async () => {
    const f = await fx("f31-ok@example.com");
    await expect(decideRecommendation(f.ctx.workspaceId, f.ctx.courseId, f.v, f.dec, { expectedRevision: canonicalRevisionOf(f.v), action: "accepted" } as never)).resolves.toMatchObject({ action: "accepted" });
    await expect(answerClarificationQuestion(f.ctx.workspaceId, f.ctx.courseId, f.v, f.q, { expectedRevision: canonicalRevisionOf(f.v), status: "answered", answerText: "yes" } as never)).resolves.toMatchObject({ status: "answered" });
  });

  it("a completed-intake change that commits just before the Course lock is granted refuses both mutations (CANONICAL_BASIS_OUTDATED); the rows stay PENDING", async () => {
    const f = await fx("f31-race@example.com");
    injectCommittedAfterCourseLock(() => void seedSnapshot(f.ctx.courseId, 2));
    await expect(decideRecommendation(f.ctx.workspaceId, f.ctx.courseId, f.v, f.dec, { expectedRevision: canonicalRevisionOf(f.v), action: "accepted" } as never)).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_BASIS_OUTDATED" });
    expect(db.recommendationDecisions.find((d) => d.id === f.dec)!.action).toBe("PENDING");
    vi.restoreAllMocks();
    await expect(answerClarificationQuestion(f.ctx.workspaceId, f.ctx.courseId, f.v, f.q, { expectedRevision: canonicalRevisionOf(f.v), status: "answered", answerText: "x" } as never)).rejects.toMatchObject({ errorCode: "CANONICAL_BASIS_OUTDATED" });
    expect(db.clarificationQuestions.find((x) => x.id === f.q)!.status).toBe("PENDING");
  });

  it("a NULL recorded basis fails closed for both mutations (CANONICAL_BASIS_MISSING)", async () => {
    const f = await fx("f31-null@example.com", null);
    await expect(decideRecommendation(f.ctx.workspaceId, f.ctx.courseId, f.v, f.dec, { expectedRevision: canonicalRevisionOf(f.v), action: "ignored" } as never)).rejects.toMatchObject({ errorCode: "CANONICAL_BASIS_MISSING" });
    await expect(answerClarificationQuestion(f.ctx.workspaceId, f.ctx.courseId, f.v, f.q, { expectedRevision: canonicalRevisionOf(f.v), status: "skipped" } as never)).rejects.toMatchObject({ errorCode: "CANONICAL_BASIS_MISSING" });
    expect(db.recommendationDecisions.find((d) => d.id === f.dec)!.action).toBe("PENDING");
  });

  it("the intake-basis check and the update run inside ONE transaction that takes the Course lock first", async () => {
    const f = await fx("f31-tx@example.com");
    const tx = vi.spyOn(fakePrisma, "$transaction");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    await decideRecommendation(f.ctx.workspaceId, f.ctx.courseId, f.v, f.dec, { expectedRevision: canonicalRevisionOf(f.v), action: "accepted" } as never);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls.some((c) => Array.isArray(c[0]) && (c[0] as string[]).join("?").includes("FOR NO KEY UPDATE"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F32 - outline_module / outline_lesson regeneration cannot bypass F29", () => {
  beforeEach(() => resetFakeDb());

  async function fx(email: string) {
    const ctx = await setup(email);
    const c1 = seedCanonical(ctx.courseId, 1);
    const sv = seedStrategy(ctx.courseId, c1);
    course(ctx.courseId).approvedStrategyVersionId = sv;
    const tree = seedOutlineTree(ctx.courseId, c1, sv);
    return { ctx, c1, sv, ...tree };
  }
  type Fx = Awaited<ReturnType<typeof fx>>;
  const quoteFor = (f: Fx, stage: "outline_module" | "outline_lesson") =>
    createGenerationQuote(f.ctx.workspaceId, f.ctx.courseId, stage, stage === "outline_module" ? { moduleId: f.moduleId } : { lessonId: f.lessonId });
  const create = (f: Fx, quoteId: string, key: string) => createGenerationJob(f.ctx.workspaceId, f.ctx.userId, f.ctx.courseId, { quoteId, idempotencyKey: key });

  const STAGES: ["outline_module" | "outline_lesson"][] = [["outline_module"], ["outline_lesson"]];

  it.each(STAGES)("%s: a quote on a valid current Strategy still becomes a queued job", async (stage) => {
    const f = await fx(`f32-ok-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    await expect(create(f, q.id, "k1")).resolves.toMatchObject({ status: "queued" });
  });

  it.each(STAGES)("%s: a Strategy replaced after the quote is refused (OUTLINE_STRATEGY_BASIS_INVALID) with no job, reservation or ledger change", async (stage) => {
    const f = await fx(`f32-strategy-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    course(f.ctx.courseId).approvedStrategyVersionId = seedStrategy(f.ctx.courseId, f.c1, 2);
    const balance = await getBalance(f.ctx.workspaceId);
    const ledger = structuredClone(db.creditLedgerEntries);
    await expect(create(f, q.id, "k1")).rejects.toMatchObject({ status: 409, errorCode: "OUTLINE_STRATEGY_BASIS_INVALID" });
    expect(db.generationJobs).toHaveLength(0);
    expect(await getBalance(f.ctx.workspaceId)).toEqual(balance);
    expect(db.creditLedgerEntries).toEqual(ledger);
  });

  it.each(STAGES)("%s: a quote built on a superseded canonical brief is refused (QUOTE_BASIS_SUPERSEDED)", async (stage) => {
    const f = await fx(`f32-canonical-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    seedCanonical(f.ctx.courseId, 2);
    canonical(f.c1).status = "STALE";
    await expect(create(f, q.id, "k1")).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_BASIS_SUPERSEDED" });
    expect(db.generationJobs).toHaveLength(0);
  });

  it("outline_module: a module that no longer exists is refused (QUOTE_BASIS_SUPERSEDED)", async () => {
    const f = await fx("f32-module-gone@example.com");
    const q = await quoteFor(f, "outline_module");
    db.modules.splice(0, db.modules.length);
    await expect(create(f, q.id, "k1")).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_BASIS_SUPERSEDED" });
  });

  it("outline_lesson: a lesson that no longer exists is refused (QUOTE_BASIS_SUPERSEDED)", async () => {
    const f = await fx("f32-lesson-gone@example.com");
    const q = await quoteFor(f, "outline_lesson");
    db.lessons.splice(0, db.lessons.length);
    await expect(create(f, q.id, "k1")).rejects.toMatchObject({ status: 409, errorCode: "QUOTE_BASIS_SUPERSEDED" });
  });

  it.each(STAGES)("%s: the Course lock is the first statement of job creation and the Strategy is validated after it (a pointer change committed before the lock refuses the job)", async (stage) => {
    const f = await fx(`f32-lock-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    injectAfterCourseLock(() => void (course(f.ctx.courseId).approvedStrategyVersionId = seedStrategy(f.ctx.courseId, f.c1, 2)));
    await expect(create(f, q.id, "k1")).rejects.toMatchObject({ errorCode: "OUTLINE_STRATEGY_BASIS_INVALID" });
  });

  it("a quote that recorded no strategy (supported no-strategy shape) is not invented a parent: the check is skipped, the canonical check still applies", async () => {
    const f = await fx("f32-null@example.com");
    const q = await quoteFor(f, "outline_module");
    const stored = db.generationQuotes.find((x) => x.id === q.id)!;
    (stored.costDriversJson as { stageInput: Record<string, unknown> }).stageInput.strategyVersionId = null;
    await expect(create(f, q.id, "k1")).resolves.toMatchObject({ status: "queued" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F33 - claim decisions vs adoption / supersession (Course-first locking)", () => {
  beforeEach(() => resetFakeDb());

  async function fx(email: string) {
    const ctx = await setup(email);
    const cv = seedCanonical(ctx.courseId, 1);
    const r = seedRun(ctx.courseId, cv);
    const c = seedClaim(r, "fact A");
    return { ctx, cv, r, c };
  }

  it("valid claim review is preserved: adopted and ignored marks are set and no canonical version is created by a decision", async () => {
    const f = await fx("f33-ok@example.com");
    await expect(decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "adopted")).resolves.toMatchObject({ reviewStatus: "adopted" });
    await expect(decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "ignored")).resolves.toMatchObject({ reviewStatus: "ignored" });
    expect(db.canonicalBriefVersions).toHaveLength(1);
    expect(run(f.r).status).toBe("IN_REVIEW");
  });

  it("after adoption the source run is STALE: a later decision is refused (RESEARCH_RUN_STALE) and the claim is unchanged", async () => {
    const f = await fx("f33-after-adopt@example.com");
    await decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "adopted");
    await adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.c]);
    expect(run(f.r).status).toBe("STALE");
    await expect(decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "ignored")).rejects.toMatchObject({ status: 409, errorCode: "RESEARCH_RUN_STALE" });
    expect(claim(f.c).reviewStatus).toBe("adopted");
  });

  it("a supersession / adoption that commits just before the Course lock is granted refuses the decision (re-read under the lock)", async () => {
    const f = await fx("f33-race@example.com");
    injectAfterCourseLock(() => void (run(f.r).status = "STALE"));
    await expect(decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "ignored")).rejects.toMatchObject({ errorCode: "RESEARCH_RUN_STALE" });
    expect(claim(f.c).reviewStatus).toBe("pending");
  });

  it("a run built on a canonical version that is no longer current is refused (RESEARCH_RUN_BASIS_MISMATCH)", async () => {
    const f = await fx("f33-mismatch@example.com");
    seedCanonical(f.ctx.courseId, 2);
    canonical(f.cv).status = "STALE";
    await expect(decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "adopted")).rejects.toMatchObject({ errorCode: "RESEARCH_RUN_BASIS_MISMATCH" });
    expect(claim(f.c).reviewStatus).toBe("pending");
  });

  it("claim identity is re-read: a claim id that does not belong to this run is 404; a run of another course is 404", async () => {
    const f = await fx("f33-identity@example.com");
    const other = seedRun(f.ctx.courseId, f.cv, "IN_REVIEW", 2);
    const foreign = seedClaim(other, "fact B");
    await expect(decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, foreign, "adopted")).rejects.toMatchObject({ status: 404 });
    run(other).courseId = "someone-else";
    await expect(decideClaim(f.ctx.workspaceId, f.ctx.courseId, other, foreign, "adopted")).rejects.toMatchObject({ status: 404 });
    expect(claim(foreign).reviewStatus).toBe("pending");
  });

  it("an archived course refuses claim decisions (COURSE_ARCHIVED)", async () => {
    const f = await fx("f33-archived@example.com");
    course(f.ctx.courseId).archivedAt = new Date();
    course(f.ctx.courseId).status = "ARCHIVED";
    await expect(decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "adopted")).rejects.toMatchObject({ errorCode: "COURSE_ARCHIVED" });
  });

  it("the decision runs in ONE transaction that takes the Course lock first", async () => {
    const f = await fx("f33-tx@example.com");
    const tx = vi.spyOn(fakePrisma, "$transaction");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    await decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "adopted");
    expect(tx).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls.some((c) => Array.isArray(c[0]) && (c[0] as string[]).join("?").includes("FOR NO KEY UPDATE"))).toBe(true);
  });

  it("the meaning of the marks is unchanged: an 'ignored' claim still cannot be adopted (RESEARCH_CLAIM_IGNORED)", async () => {
    const f = await fx("f33-ignored@example.com");
    await decideClaim(f.ctx.workspaceId, f.ctx.courseId, f.r, f.c, "ignored");
    await expect(adoptClaims(f.ctx.workspaceId, f.ctx.courseId, f.r, [f.c])).rejects.toMatchObject({ errorCode: "RESEARCH_CLAIM_IGNORED" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("Freshness - pure evaluator (every status, every reason, ordering)", () => {
  const { evaluateCanonicalBriefFreshness } = freshnessModule;
  type Evidence = Parameters<typeof evaluateCanonicalBriefFreshness>[0];
  const CANON = { id: "cb1", version: 3, confirmedAt: new Date("2026-02-03T04:05:06.000Z") };
  const base = (o: Partial<Evidence> = {}): Evidence => ({
    intakeSync: "in_sync", canonical: CANON, basis: "CURRENT", activeAnalysisJobs: 0, pendingCheckpoints: 0, newerDraft: false,
    provenance: { status: "VERIFIED", jobId: "job-secret", basisBriefVersionId: "snap-secret" }, checkedAt: new Date("2026-03-01T00:00:00.000Z"), ...o,
  });

  const CASES: [string, Partial<Evidence>, string, string[]][] = [
    ["healthy", {}, "FRESH", []],
    ["live intake unreadable", { intakeSync: "live_unreadable" }, "UNKNOWN", ["INTAKE_UNREADABLE"]],
    ["latest snapshot unreadable", { intakeSync: "snapshot_unreadable" }, "UNKNOWN", ["INTAKE_UNREADABLE"]],
    ["canonical basis snapshot unreadable", { basis: "UNREADABLE" }, "UNKNOWN", ["INTAKE_UNREADABLE"]],
    ["unreadable suppresses diverged and outdated", { intakeSync: "snapshot_unreadable", basis: "OLDER" }, "UNKNOWN", ["INTAKE_UNREADABLE"]],
    ["no canonical", { canonical: null, basis: "NONE", provenance: null }, "NOT_AVAILABLE", ["NO_CANONICAL"]],
    ["unreadable beats no canonical in status, both reasons listed in order", { canonical: null, basis: "NONE", provenance: null, intakeSync: "live_unreadable" }, "UNKNOWN", ["INTAKE_UNREADABLE", "NO_CANONICAL"]],
    ["live intake diverged", { intakeSync: "diverged" }, "STALE", ["INTAKE_DIVERGED"]],
    ["no snapshot at all", { intakeSync: "no_snapshot" }, "STALE", ["INTAKE_DIVERGED"]],
    ["missing canonical basis", { basis: "MISSING" }, "STALE", ["INTAKE_DIVERGED"]],
    ["incompatible canonical basis", { basis: "INCOMPATIBLE" }, "STALE", ["INTAKE_DIVERGED"]],
    ["canonical based on an older valid snapshot", { basis: "OLDER" }, "STALE", ["INTAKE_OUTDATED"]],
    ["diverged AND outdated", { intakeSync: "diverged", basis: "OLDER" }, "STALE", ["INTAKE_DIVERGED", "INTAKE_OUTDATED"]],
    ["analysis active", { activeAnalysisJobs: 1 }, "UPDATING", ["ANALYSIS_ACTIVE"]],
    ["publication pending", { pendingCheckpoints: 1 }, "UPDATING", ["PUBLICATION_PENDING"]],
    ["newer draft pending", { newerDraft: true }, "STALE", ["DRAFT_PENDING"]],
    ["provenance unknown is advisory (still FRESH)", { provenance: { status: "UNKNOWN", reason: "NO_PRODUCING_JOB" } }, "FRESH", ["PROVENANCE_UNKNOWN"]],
    [
      "all reasons that can co-occur, in canonical order",
      { intakeSync: "diverged", basis: "OLDER", activeAnalysisJobs: 2, pendingCheckpoints: 1, newerDraft: true, provenance: { status: "UNKNOWN", reason: "AMBIGUOUS_PRODUCING_JOBS" } },
      "STALE",
      ["INTAKE_DIVERGED", "INTAKE_OUTDATED", "ANALYSIS_ACTIVE", "PUBLICATION_PENDING", "DRAFT_PENDING", "PROVENANCE_UNKNOWN"],
    ],
  ];
  it.each(CASES)("%s", (_label, over, status, reasons) => {
    const out = evaluateCanonicalBriefFreshness(base(over));
    expect(out.status).toBe(status);
    expect(out.reasons).toEqual(reasons);
    expect(shared.canonicalBriefFreshnessSchema.safeParse(out).success).toBe(true);
    expect(new Set(out.reasons).size).toBe(out.reasons.length);
  });

  it("never returns FRESH when intake currency cannot be established (every non-current basis / sync combination)", () => {
    const syncs = ["diverged", "no_snapshot", "snapshot_unreadable", "live_unreadable"] as const;
    const bases = ["MISSING", "INCOMPATIBLE", "UNREADABLE", "OLDER"] as const;
    for (const s of syncs) expect(evaluateCanonicalBriefFreshness(base({ intakeSync: s })).status).not.toBe("FRESH");
    for (const b of bases) expect(evaluateCanonicalBriefFreshness(base({ basis: b })).status).not.toBe("FRESH");
  });

  it("multiple active jobs: ANALYSIS_ACTIVE plus the MULTIPLE_ACTIVE_ANALYSIS_JOBS anomaly; one job has no anomaly", () => {
    expect(evaluateCanonicalBriefFreshness(base({ activeAnalysisJobs: 3 }))).toMatchObject({ analysis: { activeJobCount: 3, publicationPending: false }, anomalies: ["MULTIPLE_ACTIVE_ANALYSIS_JOBS"] });
    expect(evaluateCanonicalBriefFreshness(base({ activeAnalysisJobs: 1 })).anomalies).toEqual([]);
  });

  const MAPPING: [string, string][] = [
    ["NO_PRODUCING_JOB", "NOT_RECORDED"],
    ["AMBIGUOUS_PRODUCING_JOBS", "AMBIGUOUS"],
    ["EVIDENCE_CONFLICT", "INCONSISTENT"],
    ["MALFORMED_EVIDENCE", "INCONSISTENT"],
  ];
  it.each(MAPPING)("internal provenance reason %s maps to the public category %s and is never VERIFIED", (internal, publicReason) => {
    const out = evaluateCanonicalBriefFreshness(base({ provenance: { status: "UNKNOWN", reason: internal as never } }));
    expect(out.provenance).toEqual({ status: "UNKNOWN", unknownReason: publicReason });
    expect(out.reasons).toContain("PROVENANCE_UNKNOWN");
  });

  it("the public object never carries the producing job id or the basis snapshot id (strict schema)", () => {
    const out = evaluateCanonicalBriefFreshness(base());
    expect(JSON.stringify(out)).not.toMatch(/job-secret|snap-secret/);
    expect(out.provenance).toEqual({ status: "VERIFIED", unknownReason: null });
    expect(Object.keys(out).sort()).toEqual(["analysis", "anomalies", "checkedAt", "currentCanonical", "provenance", "reasons", "schemaVersion", "status"]);
    expect(out.currentCanonical).toEqual({ id: "cb1", version: 3, confirmedAt: "2026-02-03T04:05:06.000Z" });
  });

  it("a canonical without a confirmation time reports confirmedAt null (never fabricated)", () => {
    expect(evaluateCanonicalBriefFreshness(base({ canonical: { id: "cb1", version: 1, confirmedAt: null } })).currentCanonical?.confirmedAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("Freshness - GET /api/courses/:courseId/canonical-brief/freshness", () => {
  beforeEach(() => resetFakeDb());

  const url = (courseId: string) => `/api/courses/${courseId}/canonical-brief/freshness`;
  const get = (ctx: Ctx, courseId = ctx.courseId) => request(ctx.app).get(url(courseId)).set("Cookie", ctx.auth.cookieHeader);

  /** A completed course with a snapshot in sync with its live intake, a current APPROVED canonical based on it, and the unique successful brief_analysis job that produced it. */
  async function healthy(email: string) {
    const ctx = await setup(email);
    course(ctx.courseId).intakeCompletedAt = new Date();
    const snap = seedSyncedSnapshot(ctx.courseId, 1);
    const cv = seedCanonical(ctx.courseId, 1, "APPROVED", snap);
    seedJob(ctx, { id: "job-prod", targetType: "CanonicalBriefVersion", targetId: cv, snapshot: { stageInput: { basisBriefVersionId: snap } } });
    return { ctx, snap, cv };
  }
  const body = (res: request.Response) => res.body.freshness as ReturnType<typeof freshnessModule.evaluateCanonicalBriefFreshness>;

  it("requires authentication (401) and is ownership-scoped (404 for another workspace's course)", async () => {
    const h = await healthy("fr-auth@example.com");
    expect((await request(h.ctx.app).get(url(h.ctx.courseId))).status).toBe(401);
    const stranger = await signInAsMock(h.ctx.app, "fr-stranger@example.com");
    const res = await request(h.ctx.app).get(url(h.ctx.courseId)).set("Cookie", stranger.cookieHeader);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toMatch(/job-prod|canonical/i);
  });

  it("an incomplete intake returns 409 INTAKE_NOT_COMPLETED", async () => {
    const ctx = await setup("fr-incomplete@example.com");
    const res = await get(ctx);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("INTAKE_NOT_COMPLETED");
  });

  it("healthy course: 200, FRESH, no reasons, VERIFIED provenance, schema-valid, and the response contains no job / snapshot / checkpoint identifier", async () => {
    const h = await healthy("fr-healthy@example.com");
    const res = await get(h.ctx);
    expect(res.status).toBe(200);
    expect(shared.canonicalBriefFreshnessResponseSchema.safeParse(res.body).success).toBe(true);
    expect(body(res)).toMatchObject({ schemaVersion: 1, status: "FRESH", reasons: [], provenance: { status: "VERIFIED", unknownReason: null }, analysis: { activeJobCount: 0, publicationPending: false }, anomalies: [] });
    expect(body(res).currentCanonical).toEqual({ id: h.cv, version: 1, confirmedAt: "2026-01-02T03:04:05.000Z" });
    expect(JSON.stringify(res.body)).not.toContain("job-prod");
    expect(JSON.stringify(res.body)).not.toContain(h.snap);
  });

  it("archived courses stay readable", async () => {
    const h = await healthy("fr-archived@example.com");
    course(h.ctx.courseId).archivedAt = new Date();
    course(h.ctx.courseId).status = "ARCHIVED";
    const res = await get(h.ctx);
    expect(res.status).toBe(200);
    expect(body(res).status).toBe("FRESH");
  });

  it("no confirmed canonical: NOT_AVAILABLE / NO_CANONICAL, currentCanonical null, provenance UNKNOWN / NOT_RECORDED", async () => {
    const ctx = await setup("fr-nocanon@example.com");
    course(ctx.courseId).intakeCompletedAt = new Date();
    seedSyncedSnapshot(ctx.courseId, 1);
    const res = await get(ctx);
    expect(body(res)).toMatchObject({ status: "NOT_AVAILABLE", reasons: ["NO_CANONICAL"], currentCanonical: null, provenance: { status: "UNKNOWN", unknownReason: "NOT_RECORDED" } });
  });

  it("a research-adopted canonical (no producing job) is FRESH with the advisory PROVENANCE_UNKNOWN / NOT_RECORDED", async () => {
    const h = await healthy("fr-adopted@example.com");
    db.generationJobs.splice(0, db.generationJobs.length);
    const body1 = body(await get(h.ctx));
    expect(body1).toMatchObject({ status: "FRESH", reasons: ["PROVENANCE_UNKNOWN"], provenance: { status: "UNKNOWN", unknownReason: "NOT_RECORDED" } });
  });

  it("live intake divergence from the saved snapshot -> STALE / INTAKE_DIVERGED", async () => {
    const h = await healthy("fr-live-diverged@example.com");
    course(h.ctx.courseId).title = "A different title";
    expect(body(await get(h.ctx))).toMatchObject({ status: "STALE", reasons: ["INTAKE_DIVERGED"] });
  });

  it("a missing snapshot -> STALE / INTAKE_DIVERGED + advisory PROVENANCE_UNKNOWN (never FRESH)", async () => {
    const h = await healthy("fr-nosnap@example.com");
    db.courseBriefVersions.splice(0, db.courseBriefVersions.length);
    // The producing job's recorded basis snapshot no longer exists, so provenance cannot be verified (EVIDENCE_CONFLICT -> INCONSISTENT) and stays advisory.
    const out = body(await get(h.ctx));
    expect(out.status).toBe("STALE");
    expect(out.reasons).toEqual(["INTAKE_DIVERGED", "PROVENANCE_UNKNOWN"]);
    expect(out.provenance).toEqual({ status: "UNKNOWN", unknownReason: "INCONSISTENT" });
  });

  it("unreadable LIVE intake -> UNKNOWN / INTAKE_UNREADABLE", async () => {
    const h = await healthy("fr-live-unreadable@example.com");
    (course(h.ctx.courseId) as { intakeDraft: unknown }).intakeDraft = "not-an-object";
    expect(body(await get(h.ctx))).toMatchObject({ status: "UNKNOWN", reasons: ["INTAKE_UNREADABLE"] });
  });

  it("unreadable saved (latest) snapshot -> UNKNOWN; it suppresses INTAKE_DIVERGED even though the live data now differs", async () => {
    const h = await healthy("fr-snap-unreadable@example.com");
    db.courseBriefVersions.find((v) => v.id === h.snap)!.dataJson = { basics: "garbage" };
    course(h.ctx.courseId).title = "changed as well";
    expect(body(await get(h.ctx))).toMatchObject({ status: "UNKNOWN", reasons: ["INTAKE_UNREADABLE"] });
  });

  it("a missing canonical basis -> STALE / INTAKE_DIVERGED + advisory PROVENANCE_UNKNOWN, never FRESH", async () => {
    const h = await healthy("fr-basis-null@example.com");
    canonical(h.cv).basisBriefVersionId = null;
    // The canonical records no basis, so the producing job's evidence cannot be tied to it (MALFORMED_EVIDENCE -> INCONSISTENT).
    const out = body(await get(h.ctx));
    expect(out.status).toBe("STALE");
    expect(out.reasons).toEqual(["INTAKE_DIVERGED", "PROVENANCE_UNKNOWN"]);
    expect(out.provenance).toEqual({ status: "UNKNOWN", unknownReason: "INCONSISTENT" });
  });

  it("an incompatible canonical basis (a snapshot of another course) -> STALE / INTAKE_DIVERGED + advisory PROVENANCE_UNKNOWN", async () => {
    const h = await healthy("fr-basis-foreign@example.com");
    const foreign = seedSnapshot("other-course", 1);
    canonical(h.cv).basisBriefVersionId = foreign;
    // The canonical's basis differs from the job's recorded basis (EVIDENCE_CONFLICT -> INCONSISTENT).
    const out = body(await get(h.ctx));
    expect(out.status).toBe("STALE");
    expect(out.reasons).toEqual(["INTAKE_DIVERGED", "PROVENANCE_UNKNOWN"]);
    expect(out.provenance).toEqual({ status: "UNKNOWN", unknownReason: "INCONSISTENT" });
  });

  it("a canonical based on an OLDER valid snapshot while the live intake matches the latest -> STALE / INTAKE_OUTDATED only", async () => {
    const h = await healthy("fr-outdated@example.com");
    seedSyncedSnapshot(h.ctx.courseId, 2);
    expect(body(await get(h.ctx))).toMatchObject({ status: "STALE", reasons: ["INTAKE_OUTDATED"] });
  });

  it("outdated basis AND live divergence -> both reasons, in the canonical order", async () => {
    const h = await healthy("fr-outdated-diverged@example.com");
    seedSyncedSnapshot(h.ctx.courseId, 2);
    course(h.ctx.courseId).title = "edited after the last snapshot";
    expect(body(await get(h.ctx)).reasons).toEqual(["INTAKE_DIVERGED", "INTAKE_OUTDATED"]);
  });

  it("an unreadable OLDER basis snapshot -> UNKNOWN / INTAKE_UNREADABLE (precedence over outdated)", async () => {
    const h = await healthy("fr-basis-unreadable@example.com");
    db.courseBriefVersions.find((v) => v.id === h.snap)!.dataJson = { basics: "garbage" };
    seedSyncedSnapshot(h.ctx.courseId, 2);
    expect(body(await get(h.ctx))).toMatchObject({ status: "UNKNOWN", reasons: ["INTAKE_UNREADABLE"] });
  });

  it("one queued job -> UPDATING / ANALYSIS_ACTIVE; a running job counts too; terminal jobs do not", async () => {
    const h = await healthy("fr-active@example.com");
    seedJob(h.ctx, { id: "job-q", status: "QUEUED" });
    seedJob(h.ctx, { id: "job-f", status: "FAILED" });
    expect(body(await get(h.ctx))).toMatchObject({ status: "UPDATING", reasons: ["ANALYSIS_ACTIVE"], analysis: { activeJobCount: 1 }, anomalies: [] });
    db.generationJobs.find((j) => j.id === "job-q")!.status = "RUNNING";
    expect(body(await get(h.ctx)).analysis.activeJobCount).toBe(1);
  });

  it("several active jobs -> ANALYSIS_ACTIVE plus the MULTIPLE_ACTIVE_ANALYSIS_JOBS anomaly; evidence is not merged across jobs (provenance still comes only from the canonical's own producing job)", async () => {
    const h = await healthy("fr-multi@example.com");
    seedJob(h.ctx, { id: "job-q1", status: "QUEUED" });
    seedJob(h.ctx, { id: "job-q2", status: "RUNNING" });
    const out = body(await get(h.ctx));
    expect(out).toMatchObject({ status: "UPDATING", reasons: ["ANALYSIS_ACTIVE"], analysis: { activeJobCount: 2 }, anomalies: ["MULTIPLE_ACTIVE_ANALYSIS_JOBS"], provenance: { status: "VERIFIED" } });
  });

  it("a PENDING_PUBLICATION checkpoint -> UPDATING / PUBLICATION_PENDING; PUBLISHED and ABANDONED checkpoints do not count", async () => {
    const h = await healthy("fr-checkpoint@example.com");
    db.briefAnalysisCheckpoints.push({ id: "cp-pub", jobId: "job-prod", state: "PUBLISHED" } as never, { id: "cp-ab", jobId: "job-prod", state: "ABANDONED" } as never);
    expect(body(await get(h.ctx)).status).toBe("FRESH");
    db.briefAnalysisCheckpoints.push({ id: "cp-pend", jobId: "job-prod", state: "PENDING_PUBLICATION" } as never);
    const out = body(await get(h.ctx));
    expect(out).toMatchObject({ status: "UPDATING", reasons: ["PUBLICATION_PENDING"], analysis: { publicationPending: true } });
    expect(JSON.stringify(out)).not.toMatch(/cp-pend|job-prod/);
  });

  it("a newer IN_REVIEW canonical draft -> STALE / DRAFT_PENDING", async () => {
    const h = await healthy("fr-draft@example.com");
    seedCanonical(h.ctx.courseId, 2, "IN_REVIEW", h.snap);
    expect(body(await get(h.ctx))).toMatchObject({ status: "STALE", reasons: ["DRAFT_PENDING"] });
  });

  it("several simultaneous reasons are listed once each in the deterministic order", async () => {
    const h = await healthy("fr-many@example.com");
    seedSyncedSnapshot(h.ctx.courseId, 2);
    seedCanonical(h.ctx.courseId, 2, "IN_REVIEW", h.snap);
    seedJob(h.ctx, { id: "job-q", status: "QUEUED" });
    db.briefAnalysisCheckpoints.push({ id: "cp", jobId: "job-prod", state: "PENDING_PUBLICATION" } as never);
    db.generationJobs.find((j) => j.id === "job-prod")!.status = "FAILED"; // provenance can no longer be verified
    const out = body(await get(h.ctx));
    expect(out.reasons).toEqual(["INTAKE_OUTDATED", "ANALYSIS_ACTIVE", "PUBLICATION_PENDING", "DRAFT_PENDING", "PROVENANCE_UNKNOWN"]);
    expect(out.status).toBe("STALE");
    expect(out.provenance).toEqual({ status: "UNKNOWN", unknownReason: "INCONSISTENT" });
  });

  it("ambiguous provenance (two jobs target the canonical) -> UNKNOWN / AMBIGUOUS, never VERIFIED", async () => {
    const h = await healthy("fr-ambiguous@example.com");
    seedJob(h.ctx, { id: "job-dup", targetType: "CanonicalBriefVersion", targetId: h.cv, snapshot: { stageInput: { basisBriefVersionId: h.snap } } });
    expect(body(await get(h.ctx)).provenance).toEqual({ status: "UNKNOWN", unknownReason: "AMBIGUOUS" });
  });

  it("malformed job evidence (no recorded basis in the job snapshot) -> UNKNOWN / INCONSISTENT", async () => {
    const h = await healthy("fr-malformed@example.com");
    db.generationJobs.find((j) => j.id === "job-prod")!.inputSnapshot = { stageInput: {} } as never;
    expect(body(await get(h.ctx)).provenance).toEqual({ status: "UNKNOWN", unknownReason: "INCONSISTENT" });
  });

  it("is read-only: one REPEATABLE READ transaction, no writes, no jobs / quotes / ledger entries created, nothing in the database changes", async () => {
    const h = await healthy("fr-readonly@example.com");
    seedJob(h.ctx, { id: "job-q", status: "QUEUED" });
    const before = structuredClone({
      canonicals: db.canonicalBriefVersions, snaps: db.courseBriefVersions, jobs: db.generationJobs, quotes: db.generationQuotes, ledger: db.creditLedgerEntries,
      courses: db.courses, runs: db.researchRuns, cps: db.briefAnalysisCheckpoints,
    });
    const tx = vi.spyOn(fakePrisma, "$transaction");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const balance = await getBalance(h.ctx.workspaceId);
    expect((await get(h.ctx)).status).toBe(200);
    const repeatableRead = tx.mock.calls.filter((c) => (c[1] as { isolationLevel?: unknown } | undefined)?.isolationLevel === Prisma.TransactionIsolationLevel.RepeatableRead);
    expect(repeatableRead).toHaveLength(1);
    expect(tx.mock.calls).toHaveLength(1);
    expect(raw).not.toHaveBeenCalled(); // no row lock of any kind
    expect(
      structuredClone({
        canonicals: db.canonicalBriefVersions, snaps: db.courseBriefVersions, jobs: db.generationJobs, quotes: db.generationQuotes, ledger: db.creditLedgerEntries,
        courses: db.courses, runs: db.researchRuns, cps: db.briefAnalysisCheckpoints,
      }),
    ).toEqual(before);
    expect(await getBalance(h.ctx.workspaceId)).toEqual(balance);
  });

  it("the legacy canonical-brief routes are unchanged: GET current still answers next to the new route", async () => {
    const h = await healthy("fr-legacy@example.com");
    expect((await request(h.ctx.app).get(`/api/courses/${h.ctx.courseId}/canonical-brief/current`).set("Cookie", h.ctx.auth.cookieHeader)).status).toBe(200);
  });
});
