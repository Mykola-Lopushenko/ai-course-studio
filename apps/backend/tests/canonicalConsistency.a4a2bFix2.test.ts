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
const { ensureIntakeSnapshot, syncedSnapshotData } = await import("./helpers/intakeBasis");

/**
 * UX-3C.5A.4A.2b-Fix2 regression tests (fake in-memory database; PREPARED, NOT RUN by the implementer). Covers F35 (live intake must be readable and IN SYNC with the latest snapshot for confirm, adoption,
 * recommendation and clarification mutations) and F36 (outline_module / outline_lesson target identity: Course -> canonical -> Strategy -> OutlineVersion -> Module -> Lesson). Concurrency is simulated
 * by writing a change at the moment the Course lock is granted; real lock behavior is in canonicalConsistency.a4a2bFix2.postgres.integration.test.ts.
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

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F35 - live intake must be readable and in sync with the latest snapshot", () => {
  beforeEach(() => resetFakeDb());

  const DIVERGED = "INTAKE_RECONCILIATION_REQUIRED";
  const MALFORMED = "INTAKE_LIVE_DATA_MALFORMED";
  const diverge = (courseId: string) => void (course(courseId).title = "edited after the snapshot was saved");
  const breakLive = (courseId: string) => void ((course(courseId) as { intakeDraft: unknown }).intakeDraft = "not-an-object");
  const world = () =>
    structuredClone({
      canonicals: db.canonicalBriefVersions, decisions: db.recommendationDecisions, questions: db.clarificationQuestions, runs: db.researchRuns, claims: db.claims,
      jobs: db.generationJobs, ledger: db.creditLedgerEntries, approvals: db.approvals, snaps: db.courseBriefVersions,
    });

  interface Op {
    label: string;
    prepare: (ctx: Ctx) => () => Promise<unknown>;
  }
  const OPS: Op[] = [
    {
      label: "confirmCanonicalBrief",
      prepare: (ctx) => {
        seedCanonical(ctx.courseId, 1);
        const draft = seedCanonical(ctx.courseId, 2, "IN_REVIEW");
        return () => confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, draft, { expectedRevision: canonicalRevisionOf(draft) });
      },
    },
    {
      label: "adoptClaims",
      prepare: (ctx) => {
        const cv = seedCanonical(ctx.courseId, 1);
        const r = seedRun(ctx.courseId, cv);
        const c = seedClaim(r, "fact A", "adopted");
        return () => adoptClaims(ctx.workspaceId, ctx.courseId, r, [c]);
      },
    },
    {
      label: "decideRecommendation",
      prepare: (ctx) => {
        const v = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
        const d = seedDecision(v);
        return () => decideRecommendation(ctx.workspaceId, ctx.courseId, v, d, { expectedRevision: canonicalRevisionOf(v), action: "accepted" } as never);
      },
    },
    {
      label: "answerClarificationQuestion",
      prepare: (ctx) => {
        const v = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
        const q = seedQuestion(v);
        return () => answerClarificationQuestion(ctx.workspaceId, ctx.courseId, v, q, { expectedRevision: canonicalRevisionOf(v), status: "answered", answerText: "x" } as never);
      },
    },
  ];
  const CONDITIONS: [string, (courseId: string) => void, string][] = [
    ["live intake diverged from the saved snapshot", diverge, DIVERGED],
    ["live intake unreadable", breakLive, MALFORMED],
  ];
  const MATRIX: [string, number, string, number][] = OPS.flatMap((op, i) => CONDITIONS.map((c, j): [string, number, string, number] => [op.label, i, c[0], j]));

  it.each(MATRIX)("%s is refused (409) when the %s (idx %#) and nothing is written", async (_op, opIdx, _cond, condIdx) => {
    const ctx = await setup(`f35-matrix-${opIdx}-${condIdx}@example.com`);
    const run = OPS[opIdx]!.prepare(ctx);
    const [, mutate, code] = CONDITIONS[condIdx]!;
    mutate(ctx.courseId);
    const before = world();
    await expect(run()).rejects.toMatchObject({ status: 409, errorCode: code });
    expect(world()).toEqual(before);
  });

  it.each(OPS.map((o, i): [string, number] => [o.label, i]))("%s: valid current behavior is preserved when live intake is readable and in sync", async (_label, opIdx) => {
    const ctx = await setup(`f35-ok-${opIdx}@example.com`);
    await expect(OPS[opIdx]!.prepare(ctx)()).resolves.toBeDefined();
  });

  it.each(OPS.map((o, i): [string, number] => [o.label, i]))("%s: a live edit committed just before the Course lock was granted refuses the mutation (validated after the lock)", async (_label, opIdx) => {
    const ctx = await setup(`f35-race-${opIdx}@example.com`);
    const run = OPS[opIdx]!.prepare(ctx);
    injectAfterCourseLock(() => diverge(ctx.courseId));
    const before = world();
    await expect(run()).rejects.toMatchObject({ status: 409, errorCode: DIVERGED });
    expect(world()).toEqual(before);
  });

  it("restoring the live intake to the saved snapshot makes the same mutation succeed again (no state was repaired by the refusal)", async () => {
    const ctx = await setup("f35-restore@example.com");
    const run = OPS[0]!.prepare(ctx);
    const original = course(ctx.courseId).title;
    diverge(ctx.courseId);
    await expect(run()).rejects.toMatchObject({ errorCode: DIVERGED });
    course(ctx.courseId).title = original;
    await expect(run()).resolves.toMatchObject({ status: "approved" });
  });

  it("an unreadable latest snapshot (the recorded basis) fails closed (CANONICAL_BASIS_UNREADABLE)", async () => {
    const ctx = await setup("f35-snap-unreadable@example.com");
    const draft = seedCanonical(ctx.courseId, 1, "IN_REVIEW");
    db.courseBriefVersions.find((v) => v.courseId === ctx.courseId)!.dataJson = { basics: "garbage" };
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, draft, { expectedRevision: canonicalRevisionOf(draft) })).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_BASIS_UNREADABLE" });
  });

  it("the canonical basis checks keep their codes: missing, foreign and outdated bases are still reported as before when live intake is also diverged", async () => {
    const ctx = await setup("f35-codes@example.com");
    const draft = seedCanonical(ctx.courseId, 1, "IN_REVIEW", null);
    diverge(ctx.courseId);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, draft, { expectedRevision: canonicalRevisionOf(draft) })).rejects.toMatchObject({ errorCode: "CANONICAL_BASIS_MISSING" });
    canonical(draft).basisBriefVersionId = "no-such-snapshot";
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, draft, { expectedRevision: canonicalRevisionOf(draft) })).rejects.toMatchObject({ errorCode: "CANONICAL_BASIS_INCOMPATIBLE" });
    canonical(draft).basisBriefVersionId = ensureIntakeSnapshot(ctx.courseId);
    seedSnapshot(ctx.courseId, 2);
    await expect(confirmCanonicalBrief(ctx.workspaceId, ctx.courseId, draft, { expectedRevision: canonicalRevisionOf(draft) })).rejects.toMatchObject({ errorCode: "CANONICAL_BASIS_OUTDATED" });
  });

  it("the HTTP confirm route reports the refusal as 409 with the stable error code", async () => {
    const ctx = await setup("f35-http@example.com");
    seedCanonical(ctx.courseId, 1);
    const draft = seedCanonical(ctx.courseId, 2, "IN_REVIEW");
    diverge(ctx.courseId);
    const res = await request(ctx.app).post(`/api/courses/${ctx.courseId}/canonical-brief/${draft}/confirm`).set("Cookie", ctx.auth.cookieHeader).set("X-CSRF-Token", ctx.auth.csrfToken).send({ expectedRevision: canonicalRevisionOf(`${draft}`) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(DIVERGED);
  });

  it("historical read access is unchanged: with diverged AND with unreadable live intake the canonical brief and research runs stay readable", async () => {
    const ctx = await setup("f35-reads@example.com");
    const cv = seedCanonical(ctx.courseId, 1);
    const r = seedRun(ctx.courseId, cv);
    for (const mutate of [diverge, breakLive]) {
      mutate(ctx.courseId);
      expect((await request(ctx.app).get(`/api/courses/${ctx.courseId}/canonical-brief/current`).set("Cookie", ctx.auth.cookieHeader)).status).toBe(200);
      expect((await request(ctx.app).get(`/api/courses/${ctx.courseId}/research-runs/${r}`).set("Cookie", ctx.auth.cookieHeader)).status).toBe(200);
    }
  });

  it("Freshness stays advisory and no new downstream gate is added: with diverged live intake the endpoint answers 200 (STALE) and a research quote and job are still created", async () => {
    const ctx = await setup("f35-advisory@example.com");
    course(ctx.courseId).intakeCompletedAt = new Date();
    seedCanonical(ctx.courseId, 1);
    diverge(ctx.courseId);
    const res = await request(ctx.app).get(`/api/courses/${ctx.courseId}/canonical-brief/freshness`).set("Cookie", ctx.auth.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.body.freshness.status).toBe("STALE");
    const quote = await createGenerationQuote(ctx.workspaceId, ctx.courseId, "research");
    await expect(createGenerationJob(ctx.workspaceId, ctx.userId, ctx.courseId, { quoteId: quote.id, idempotencyKey: "k1" })).resolves.toMatchObject({ status: "queued" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("F36 - regeneration target identity (outline_module / outline_lesson)", () => {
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
  type Stage = "outline_module" | "outline_lesson";
  const quoteFor = (f: Fx, stage: Stage) => createGenerationQuote(f.ctx.workspaceId, f.ctx.courseId, stage, stage === "outline_module" ? { moduleId: f.moduleId } : { lessonId: f.lessonId });
  const create = (f: Fx, quoteId: string) => createGenerationJob(f.ctx.workspaceId, f.ctx.userId, f.ctx.courseId, { quoteId, idempotencyKey: `k-${quoteId}` });
  const STAGES: [Stage][] = [["outline_module"], ["outline_lesson"]];
  const storedStageInput = (quoteId: string) => (db.generationQuotes.find((q) => q.id === quoteId)!.costDriversJson as { stageInput: Record<string, unknown> }).stageInput;
  const newerOutline = (f: Fx) => {
    db.outlineVersions.push({
      id: `ov-${f.ctx.courseId}-v2`, courseId: f.ctx.courseId, canonicalBriefVersionId: f.c1, researchRunId: null, strategyVersionId: f.sv, generationJobId: null,
      version: 2, title: "T2", summary: null, status: "IN_REVIEW", totalDuration: null, createdAt: new Date(),
    } as never);
  };
  const noEffects = async (f: Fx, run: () => Promise<unknown>, code: string) => {
    const balance = await getBalance(f.ctx.workspaceId);
    const ledger = structuredClone(db.creditLedgerEntries);
    await expect(run()).rejects.toMatchObject({ status: 409, errorCode: code });
    expect(db.generationJobs).toHaveLength(0);
    expect(await getBalance(f.ctx.workspaceId)).toEqual(balance);
    expect(db.creditLedgerEntries).toEqual(ledger);
  };

  it.each(STAGES)("%s: the quote snapshot records the exact OutlineVersion (and, for a lesson, its module) of the target", async (stage) => {
    const f = await fx(`f36-record-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    const si = storedStageInput(q.id);
    expect(si.outlineVersionId).toBe(f.outlineId);
    expect(si.moduleId).toBe(f.moduleId);
    if (stage === "outline_lesson") expect(si.lessonId).toBe(f.lessonId);
  });

  it.each(STAGES)("%s: a target that belongs to the recorded current outline version becomes a queued job", async (stage) => {
    const f = await fx(`f36-ok-${stage}@example.com`);
    await expect(create(f, (await quoteFor(f, stage)).id)).resolves.toMatchObject({ status: "queued" });
  });

  const BREAKS: [string, Stage, (f: Fx, quoteId: string) => void][] = [
    ["the module was moved to a different outline version", "outline_module", (f) => void (db.modules.find((m) => m.id === f.moduleId)!.outlineVersionId = "some-other-outline")],
    ["the module now belongs to another course", "outline_module", (f) => void (db.modules.find((m) => m.id === f.moduleId)!.courseId = "other-course")],
    ["a newer outline version superseded the recorded one (module)", "outline_module", (f) => newerOutline(f)],
    ["a newer outline version superseded the recorded one (lesson)", "outline_lesson", (f) => newerOutline(f)],
    ["the recorded outline version is built on a superseded canonical brief", "outline_module", (f) => void (db.outlineVersions.find((o) => o.id === f.outlineId)!.canonicalBriefVersionId = "cbv-old")],
    ["the recorded outline version belongs to another course", "outline_lesson", (f) => void (db.outlineVersions.find((o) => o.id === f.outlineId)!.courseId = "other-course")],
    ["the quote does not record an outlineVersionId (unverifiable)", "outline_module", (_f, q) => void delete storedStageInput(q).outlineVersionId],
    ["the recorded outlineVersionId is not the module's outline version", "outline_module", (_f, q) => void (storedStageInput(q).outlineVersionId = "forged-outline")],
    ["the lesson was re-parented to another module", "outline_lesson", (f) => void (db.lessons.find((l) => l.id === f.lessonId)!.moduleId = "another-module")],
    ["the quote does not record the lesson's module (unverifiable)", "outline_lesson", (_f, q) => void delete storedStageInput(q).moduleId],
    ["the lesson belongs to another course", "outline_lesson", (f) => void (db.lessons.find((l) => l.id === f.lessonId)!.courseId = "other-course")],
  ];
  it.each(BREAKS)("refused when %s (QUOTE_BASIS_SUPERSEDED): no job, reservation or ledger change", async (label, stage, mutate) => {
    const f = await fx(`f36-break-${stage}-${label.length}-${label.charCodeAt(4)}@example.com`);
    const q = await quoteFor(f, stage);
    mutate(f, q.id);
    await noEffects(f, () => create(f, q.id), "QUOTE_BASIS_SUPERSEDED");
  });

  it.each(STAGES)("%s: when the quote recorded no strategy, the outline version's OWN Strategy is still revalidated (OUTLINE_STRATEGY_BASIS_INVALID)", async (stage) => {
    const f = await fx(`f36-ownstrategy-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    const other = seedStrategy(f.ctx.courseId, f.c1, 2);
    db.strategyVersions.find((s) => s.id === other)!.approvalStatus = "STALE";
    db.outlineVersions.find((o) => o.id === f.outlineId)!.strategyVersionId = other;
    storedStageInput(q.id).strategyVersionId = null;
    await noEffects(f, () => create(f, q.id), "OUTLINE_STRATEGY_BASIS_INVALID");
  });

  it.each(STAGES)("%s: a recorded strategy that differs from the outline version's strategy is refused (QUOTE_BASIS_SUPERSEDED)", async (stage) => {
    const f = await fx(`f36-strategy-mismatch-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    const other = seedStrategy(f.ctx.courseId, f.c1, 2);
    course(f.ctx.courseId).approvedStrategyVersionId = other;
    storedStageInput(q.id).strategyVersionId = other;
    await noEffects(f, () => create(f, q.id), "QUOTE_BASIS_SUPERSEDED");
  });

  it.each(STAGES)("%s: the Strategy-independent shape (outline version with NULL strategy, quote recording none) is unchanged and not invented a parent", async (stage) => {
    const f = await fx(`f36-nostrategy-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    db.outlineVersions.find((o) => o.id === f.outlineId)!.strategyVersionId = null;
    storedStageInput(q.id).strategyVersionId = null;
    await expect(create(f, q.id)).resolves.toMatchObject({ status: "queued" });
    expect(db.outlineVersions.every((o) => o.strategyVersionId === null)).toBe(true);
  });

  it.each(STAGES)("%s: the identity chain is re-read AFTER the Course lock (a newer outline version committed just before the lock refuses the job)", async (stage) => {
    const f = await fx(`f36-lock-${stage}@example.com`);
    const q = await quoteFor(f, stage);
    injectAfterCourseLock(() => newerOutline(f));
    await noEffects(f, () => create(f, q.id), "QUOTE_BASIS_SUPERSEDED");
  });
});
