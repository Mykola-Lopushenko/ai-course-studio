import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

/**
 * UX-3C.5A.4B.5.6-Fix2 (D74): ACTUAL worker-level coverage of the script_edit financial protection.
 * Real routes, real quote / acceptance, REAL `runClaimedJob`, REAL preflight and REAL evidence classifier on the in-memory fake database. Only the external provider call is observed (spy on the
 * deterministic mock provider; it is never replaced). Fixtures carry valid ORIGINAL ACCEPTANCE EVIDENCE (the quote, the frozen snapshot and the single RESERVE come from the real acceptance path),
 * so corrupt / unconfirmed evidence is always an explicit, local corruption of one record. Authored without execution (Vitest is unavailable in the authoring environment).
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { claimNextJob, pollOnce, recoverStaleRunningJobOutcome, runClaimedJob } = await import("../src/modules/generation/generation.worker");
const { mockAiProvider } = await import("../src/providers/ai/mockProvider");

const realGenerate = mockAiProvider.generate.bind(mockAiProvider); // captured before any spy
const wsOf = (email: string) => db.workspaces.find((w) => w.ownerId === db.users.find((u) => u.email === email)?.id)!.id;

async function createCourse(app: Express, auth: AuthedContext) {
  const res = await request(app).post("/api/courses").set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send({ title: "B56 script_edit" });
  return res.body.course.id as string;
}
function seedBasis(courseId: string) {
  const briefId = `cbv-${courseId}`;
  db.canonicalBriefVersions.push({ id: briefId, courseId, version: 1, basisBriefVersionId: null, contentJson: {}, aiAnalysisJson: null, status: "APPROVED", confirmedAt: new Date(), createdAt: new Date() } as never);
  const strategyId = `sv-${courseId}`;
  db.strategyVersions.push({ id: strategyId, courseId, canonicalBriefVersionId: briefId, researchRunId: null, generationJobId: null, version: 1, inputsJson: null, strategyJson: {}, approvalStatus: "APPROVED", selectedOptionId: null, approvedAt: new Date(), createdAt: new Date() } as never);
  db.courses.find((c) => c.id === courseId)!.approvedStrategyVersionId = strategyId;
  const outlineId = `ov-${courseId}`;
  db.outlineVersions.push({ id: outlineId, courseId, canonicalBriefVersionId: briefId, researchRunId: null, strategyVersionId: strategyId, generationJobId: null, version: 1, title: "Outline", summary: null, status: "APPROVED", totalDuration: 30, createdAt: new Date() } as never);
  const lessons: string[] = [];
  db.modules.push({ id: `mod-${courseId}`, courseId, outlineVersionId: outlineId, order: 1, title: "Module 1", objective: "o", duration: 30 } as never);
  for (const n of [1, 2]) {
    const id = `lesson-${courseId}-${n}`;
    db.lessons.push({ id, courseId, moduleId: `mod-${courseId}`, order: n, title: `Lesson ${n}`, objective: "o", duration: 15, metadataJson: null, approvedScriptVersionId: null } as never);
    lessons.push(id);
  }
  db.courses.find((c) => c.id === courseId)!.approvedOutlineVersionId = outlineId;
  return { lessons };
}

const post = (app: Express, auth: AuthedContext, url: string, body: unknown) => request(app).post(url).set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send(body as object);
const workingDoc = { blocks: [{ type: "paragraph", runs: [{ text: "Hello there, this is the lesson script." }] }] };
const selection = { start: { blockIndex: 0, offset: 0 }, end: { blockIndex: 0, offset: 5 } };

async function makeScript(app: Express, auth: AuthedContext, courseId: string, lessonId: string, key: string) {
  const q = await post(app, auth, `/api/generation/courses/${courseId}/quotes`, { stage: "script", stageInput: { lessonId } });
  expect(q.status).toBe(201);
  const j = await post(app, auth, `/api/generation/courses/${courseId}/jobs`, { quoteId: q.body.quote.id, idempotencyKey: key });
  expect(j.status).toBe(201);
  expect(await pollOnce("seed-worker")).toBe(true);
  const job = db.generationJobs.find((x) => x.id === j.body.job.id)!;
  expect(job.status).toBe("SUCCEEDED");
  return job.targetId as string;
}

describe("B5.6-Fix2 D74: script_edit through the REAL worker (preflight, evidence, recovery, held-job protection)", () => {
  let app: Express;
  let auth: AuthedContext;
  let workspaceId: string;
  let courseId: string;
  let lessons: string[];
  let baseId: string;
  /** The REAL pre-acceptance financial baseline: 1000 granted minus the CHARGE of the legitimately generated base script (fixture setup), never a hard-coded figure. */
  let baseline: { available: number; reserved: number };
  let generate: ReturnType<typeof vi.fn>;
  const email = "b56-script-edit@example.com";

  /** Accepts a real script_edit quote + job for `lessonId` (the real acceptance path: RESERVE, frozen snapshot, 100% reserved) and returns the CLAIMED (RUNNING) job. */
  async function acceptAndClaim(lessonId: string, base: string, key: string) {
    const q = await post(app, auth, `/api/generation/courses/${courseId}/quotes`, { stage: "script_edit", stageInput: { lessonId, baseScriptVersionId: base, workingDoc, selection, command: "make_simpler" } });
    expect(q.status).toBe(201);
    const j = await post(app, auth, `/api/generation/courses/${courseId}/jobs`, { quoteId: q.body.quote.id, idempotencyKey: key });
    expect(j.status).toBe(201);
    const claimed = await claimNextJob("w-b56");
    expect(claimed?.id).toBe(j.body.job.id);
    return { job: claimed!, quote: q.body.quote as { id: string; estimatedCredits: number } };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row = (id: string): any => db.generationJobs.find((j) => j.id === id)!;
  const ledger = (jobId: string) => db.creditLedgerEntries.filter((e) => e.jobId === jobId).map((e) => `${e.type}:${e.amount}`).sort();
  const money = async () => {
    const b = await getBalance(workspaceId);
    return { available: b.availableCredits, reserved: b.reservedCredits };
  };

  beforeEach(async () => {
    resetFakeDb();
    vi.restoreAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    app = createApp();
    auth = await signInAsMock(app, email);
    workspaceId = wsOf(email);
    await grantCredits(workspaceId, 1000);
    courseId = await createCourse(app, auth);
    lessons = seedBasis(courseId).lessons;
    baseId = await makeScript(app, auth, courseId, lessons[0], "seed-script");
    // R2-Fix2 (F84): the base script is a real, paid `script` generation. Its CHARGE is legitimate setup cost, so the baseline is derived from the ledger and pinned exactly.
    const setupCharge = db.creditLedgerEntries.filter((e) => e.type === "CHARGE").reduce((a, e) => a + e.amount, 0);
    expect(setupCharge).toBeGreaterThan(0);
    baseline = await money();
    expect(baseline).toEqual({ available: 1000 - setupCharge, reserved: 0 });
    generate = vi.spyOn(mockAiProvider, "generate") as unknown as ReturnType<typeof vi.fn>;
  });

  it("VALID basis: the preflight proceeds, ONE provider call, a proposal is persisted (no ScriptVersion row), exact CHARGE + RELEASE = the reservation", async () => {
    const { job, quote } = await acceptAndClaim(lessons[0], baseId, "k-valid");
    expect(quote.estimatedCredits).toBeGreaterThan(0);
    const versionsBefore = db.scriptVersions.length;
    const reservedBefore = await money();
    expect(reservedBefore.reserved).toBe(quote.estimatedCredits);
    await runClaimedJob(job);
    const done = row(job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect(done.resultPayloadJson).not.toBeNull();
    expect(db.scriptVersions.length).toBe(versionsBefore); // a proposal, never a version (F44)
    expect(generate).toHaveBeenCalledTimes(1);
    const entries = db.creditLedgerEntries.filter((e) => e.jobId === job.id);
    const sum = (t: string) => entries.filter((e) => e.type === t).reduce((a, e) => a + e.amount, 0);
    expect(sum("RESERVE")).toBe(quote.estimatedCredits);
    expect(sum("CHARGE") + sum("RELEASE")).toBe(quote.estimatedCredits);
    expect((await money()).reserved).toBe(0);
  });

  it("SUPERSEDED base BEFORE the provider: refused with zero external calls, FAILED_VALIDATION / PREFLIGHT_BASIS_SUPERSEDED, exactly one full RELEASE, no CHARGE", async () => {
    const { job, quote } = await acceptAndClaim(lessons[0], baseId, "k-sup");
    db.lessons.find((l) => l.id === lessons[0])!.currentScriptVersionId = "some-newer-script"; // the lesson's current script moved on after acceptance
    await runClaimedJob(job);
    const done = row(job.id);
    expect([done.status, done.errorCode]).toEqual(["FAILED_VALIDATION", "PREFLIGHT_BASIS_SUPERSEDED"]);
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual([`RELEASE:${quote.estimatedCredits}`, `RESERVE:${quote.estimatedCredits}`].sort());
    expect(await money()).toEqual(baseline); // pre-acceptance balance restored exactly
    // a second pass changes nothing (no duplicate release)
    await runClaimedJob(job);
    expect(ledger(job.id)).toHaveLength(2);
  });

  it("CORRUPT accepted snapshot: OPERATOR_HOLD, reservation preserved, zero external calls, no release, no charge", async () => {
    const { job, quote } = await acceptAndClaim(lessons[0], baseId, "k-corrupt");
    row(job.id).inputSnapshot = { stageInput: { lessonId: "", baseScriptVersionId: baseId, selection } } as never; // malformed identity
    await runClaimedJob(job);
    const held = row(job.id);
    expect([held.status, held.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_SNAPSHOT_INVALID"]);
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual([`RESERVE:${quote.estimatedCredits}`]);
    expect((await money()).reserved).toBe(quote.estimatedCredits);
  });

  it("UNCONFIRMED evidence (the RESERVE disagrees with the quote): OPERATOR_HOLD with its own reason, reservation preserved, zero external calls", async () => {
    const { job, quote } = await acceptAndClaim(lessons[0], baseId, "k-unconf");
    db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "RESERVE")!.amount = 7;
    await runClaimedJob(job);
    const held = row(job.id);
    expect([held.status, held.errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_EVIDENCE_UNCONFIRMED"]);
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual(["RESERVE:7"]);
    expect((await money()).reserved).toBe(quote.estimatedCredits);
  });

  it("TRANSIENT preflight failure: no provider call, the job stays RUNNING, the reservation and the ledger are untouched", async () => {
    const { job, quote } = await acceptAndClaim(lessons[0], baseId, "k-transient");
    vi.spyOn(prisma.lesson, "findUnique").mockRejectedValue(new Error("57P01 terminating connection due to administrator command"));
    await runClaimedJob(job);
    vi.restoreAllMocks();
    expect(row(job.id).status).toBe("RUNNING");
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual([`RESERVE:${quote.estimatedCredits}`]);
    expect((await money()).reserved).toBe(quote.estimatedCredits);
  });

  it("OWNERSHIP LOSS before the external call: no provider call, no settlement by the late worker", async () => {
    const { job, quote } = await acceptAndClaim(lessons[0], baseId, "k-owner");
    row(job.id).status = "FAILED"; // recovery (or another actor) already owns the outcome
    row(job.id).errorCode = "WORKER_ABANDONED";
    const before = ledger(job.id);
    await runClaimedJob(job);
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual(before);
    expect(row(job.id).status).toBe("FAILED");
    expect((await money()).reserved).toBe(quote.estimatedCredits); // the late worker wrote nothing
  });

  it("DEPENDENCY CHANGE DURING proposal generation: the proposal is still persisted and paid (no born-STALE form); Apply is rejected for the outdated base", async () => {
    const { job } = await acceptAndClaim(lessons[0], baseId, "k-during");
    generate.mockImplementationOnce(async (input: never) => {
      db.lessons.find((l) => l.id === lessons[0])!.currentScriptVersionId = "newer-script-during-generation"; // the dependency changes DURING the provider call
      return realGenerate(input);
    });
    await runClaimedJob(job);
    const done = row(job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect(done.resultPayloadJson).not.toBeNull();
    expect(generate).toHaveBeenCalledTimes(1);
    const entries = db.creditLedgerEntries.filter((e) => e.jobId === job.id);
    expect(entries.filter((e) => e.type === "RESERVE")).toHaveLength(1);
    expect(entries.filter((e) => e.type === "CHARGE").length).toBe(1);
    expect(entries.reduce((a, e) => a + (e.type === "RESERVE" ? e.amount : -e.amount), 0)).toBe(0);
    expect((await money()).reserved).toBe(0);

    // Apply of the outdated proposal is rejected by the F44 gate (the base is no longer the lesson's current script)
    const versionsBefore = db.scriptVersions.length;
    const apply = await request(app)
      .patch(`/api/courses/${courseId}/lessons/${lessons[0]}/scripts/current`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ content: "x", richText: workingDoc, baseVersionId: baseId });
    expect(apply.status).toBe(409);
    expect(db.scriptVersions.length).toBe(versionsBefore);
  });

  // ---------------------------------------------------------------- the pre-existing `script` stage keeps the same contract through the SAME worker path
  describe("the existing `script` stage (regression of the shared preflight)", () => {
    async function acceptScriptJob(lessonId: string, key: string) {
      const q = await post(app, auth, `/api/generation/courses/${courseId}/quotes`, { stage: "script", stageInput: { lessonId } });
      expect(q.status).toBe(201);
      const j = await post(app, auth, `/api/generation/courses/${courseId}/jobs`, { quoteId: q.body.quote.id, idempotencyKey: key });
      expect(j.status).toBe(201);
      const claimed = await claimNextJob("w-b56");
      expect(claimed?.id).toBe(j.body.job.id);
      return { job: claimed!, reserved: q.body.quote.estimatedCredits as number };
    }

    it("VALID: normal execution, one provider call, exact settlement", async () => {
      const { job, reserved } = await acceptScriptJob(lessons[1], "s-valid");
      generate.mockClear();
      await runClaimedJob(job);
      expect(row(job.id).status).toBe("SUCCEEDED");
      expect(generate).toHaveBeenCalledTimes(1);
      const entries = db.creditLedgerEntries.filter((e) => e.jobId === job.id);
      expect(entries.filter((e) => e.type === "CHARGE" || e.type === "RELEASE").reduce((a, e) => a + e.amount, 0)).toBe(reserved);
      expect((await money()).reserved).toBe(0);
    });

    it("SUPERSEDED outline before the provider: zero external calls, one full RELEASE", async () => {
      const { job, reserved } = await acceptScriptJob(lessons[1], "s-sup");
      generate.mockClear();
      db.courses.find((c) => c.id === courseId)!.approvedOutlineVersionId = null;
      await runClaimedJob(job);
      expect([row(job.id).status, row(job.id).errorCode]).toEqual(["FAILED_VALIDATION", "PREFLIGHT_BASIS_SUPERSEDED"]);
      expect(generate).not.toHaveBeenCalled();
      expect(ledger(job.id)).toEqual([`RELEASE:${reserved}`, `RESERVE:${reserved}`].sort());
    });

    it("UNCONFIRMED evidence: OPERATOR_HOLD, reservation kept, zero external calls", async () => {
      const { job, reserved } = await acceptScriptJob(lessons[1], "s-unconf");
      generate.mockClear();
      db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "RESERVE")!.amount = 7;
      await runClaimedJob(job);
      expect(row(job.id).status).toBe("OPERATOR_HOLD");
      expect(generate).not.toHaveBeenCalled();
      expect(ledger(job.id)).toEqual(["RESERVE:7"]);
      expect((await money()).reserved).toBe(reserved);
    });
  });

  // ---------------------------------------------------------------- stale recovery
  describe("evidence-aware stale recovery for script_edit (provider never began / no attempt exists)", () => {
    const stale = () => new Date(Date.now() + 60_000);

    it("VALID evidence: FAILED / WORKER_ABANDONED, exactly one full RELEASE, no CHARGE, no provider call", async () => {
      const { job, quote } = await acceptAndClaim(lessons[0], baseId, "r-valid");
      expect(await recoverStaleRunningJobOutcome(row(job.id), stale())).toBe("RECOVERED");
      expect([row(job.id).status, row(job.id).errorCode]).toEqual(["FAILED", "WORKER_ABANDONED"]);
      expect(ledger(job.id)).toEqual([`RELEASE:${quote.estimatedCredits}`, `RESERVE:${quote.estimatedCredits}`].sort());
      expect(await money()).toEqual(baseline); // pre-acceptance balance restored exactly
      expect(generate).not.toHaveBeenCalled();
      expect(await recoverStaleRunningJobOutcome(row(job.id), stale())).not.toBe("RECOVERED"); // repeated recovery releases nothing again
      expect(ledger(job.id)).toHaveLength(2);
    });

    it("CORRUPT evidence: HELD, nothing released", async () => {
      const { job, quote } = await acceptAndClaim(lessons[0], baseId, "r-corrupt");
      row(job.id).inputSnapshot = { stageInput: { lessonId: lessons[0] } } as never;
      expect(await recoverStaleRunningJobOutcome(row(job.id), stale())).toBe("HELD");
      expect(row(job.id).status).toBe("OPERATOR_HOLD");
      expect(ledger(job.id)).toEqual([`RESERVE:${quote.estimatedCredits}`]);
    });

    it("UNCONFIRMED evidence: HELD, nothing released", async () => {
      const { job, quote } = await acceptAndClaim(lessons[0], baseId, "r-unconf");
      db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "RESERVE")!.amount = 7;
      expect(await recoverStaleRunningJobOutcome(row(job.id), stale())).toBe("HELD");
      expect(row(job.id).errorCode).toBe("COMPLETION_EVIDENCE_UNCONFIRMED");
      expect((await money()).reserved).toBe(quote.estimatedCredits);
    });

    it("a SUPERSEDED base with confirmed evidence still releases exactly once (the evidence is confirmed; nothing ran)", async () => {
      const { job, quote } = await acceptAndClaim(lessons[0], baseId, "r-sup");
      db.lessons.find((l) => l.id === lessons[0])!.currentScriptVersionId = "newer";
      expect(await recoverStaleRunningJobOutcome(row(job.id), stale())).toBe("RECOVERED");
      expect(ledger(job.id)).toEqual([`RELEASE:${quote.estimatedCredits}`, `RESERVE:${quote.estimatedCredits}`].sort());
    });

    it("TRANSIENT failure: nothing changes, the job stays RUNNING with its reservation", async () => {
      const { job, quote } = await acceptAndClaim(lessons[0], baseId, "r-transient");
      vi.spyOn(prisma.lesson, "findUnique").mockRejectedValue(new Error("57P01 terminating connection"));
      await recoverStaleRunningJobOutcome(row(job.id), stale()).catch(() => undefined);
      vi.restoreAllMocks();
      expect(row(job.id).status).toBe("RUNNING");
      expect(ledger(job.id)).toEqual([`RESERVE:${quote.estimatedCredits}`]);
    });

    it("OWNERSHIP already lost: SKIPPED, no release", async () => {
      const { job, quote } = await acceptAndClaim(lessons[0], baseId, "r-owner");
      row(job.id).status = "SUCCEEDED";
      expect(await recoverStaleRunningJobOutcome(row(job.id), stale())).toBe("SKIPPED");
      expect(ledger(job.id)).toEqual([`RESERVE:${quote.estimatedCredits}`]);
    });
  });

  // ---------------------------------------------------------------- held-job protection
  describe("held script_edit jobs block ONLY the same Lesson (existing scope contract)", () => {
    const quoteFor = (lessonId: string, base: string) => post(app, auth, `/api/generation/courses/${courseId}/quotes`, { stage: "script_edit", stageInput: { lessonId, baseScriptVersionId: base, workingDoc, selection, command: "make_simpler" } });

    async function holdOne() {
      const { job } = await acceptAndClaim(lessons[0], baseId, "h-1");
      row(job.id).inputSnapshot = row(job.id).inputSnapshot; // identity intact: the frozen base resolves the lesson
      row(job.id).status = "OPERATOR_HOLD";
      return job;
    }

    it("a same-Lesson quote and an ACCEPTANCE of an earlier quote are refused with GENERATION_HELD_FOR_REVIEW and touch no money", async () => {
      const pending = await quoteFor(lessons[0], baseId); // quoted before the hold exists
      expect(pending.status).toBe(201);
      const job = await holdOne();
      const before = { ledger: db.creditLedgerEntries.length, money: await money() };
      const q = await quoteFor(lessons[0], baseId);
      expect([q.status, q.body.error?.code ?? q.body.code ?? q.body.errorCode]).toEqual([409, "GENERATION_HELD_FOR_REVIEW"]);
      const j = await post(app, auth, `/api/generation/courses/${courseId}/jobs`, { quoteId: pending.body.quote.id, idempotencyKey: "h-accept" });
      expect(j.status).toBe(409);
      expect(db.creditLedgerEntries.length).toBe(before.ledger);
      expect(await money()).toEqual(before.money);
      expect(row(job.id).status).toBe("OPERATOR_HOLD");
    });

    it("an UNRELATED Lesson and an UNRELATED stage are allowed", async () => {
      await holdOne();
      const other = await makeScript(app, auth, courseId, lessons[1], "seed-2"); // the independent `script` stage on the other lesson... and
      const q = await quoteFor(lessons[1], other);
      expect(q.status).toBe(201); // ...a script_edit of the unrelated Lesson
      const sameLessonScript = await post(app, auth, `/api/generation/courses/${courseId}/quotes`, { stage: "script", stageInput: { lessonId: lessons[0] } });
      expect(sameLessonScript.status).toBe(201); // the held script_edit does not block the independent script stage
    });

    it("a malformed held identity falls back to the conservative course-wide same-stage block", async () => {
      const job = await holdOne();
      row(job.id).inputSnapshot = { stageInput: { lessonId: lessons[0] } } as never; // the frozen base is gone: the Lesson cannot be established safely
      // R2-Fix2 (F85): `baseId` belongs to lessons[0], so quoting lessons[1] with it is rejected by ordinary request validation (400) BEFORE the held-job guard. Use a valid base of lessons[1].
      const base1 = await makeScript(app, auth, courseId, lessons[1], "seed-held-malformed");
      const jobsBefore = db.generationJobs.length;
      const ledgerBefore = db.creditLedgerEntries.length;
      const moneyBefore = await money();
      const q = await quoteFor(lessons[1], base1);
      expect([q.status, q.body.error?.code ?? q.body.code ?? q.body.errorCode]).toEqual([409, "GENERATION_HELD_FOR_REVIEW"]);
      expect(db.generationJobs.length).toBe(jobsBefore);
      expect(db.creditLedgerEntries.length).toBe(ledgerBefore);
      expect(await money()).toEqual(moneyBefore);
      // positive control: once the held job leaves OPERATOR_HOLD, the very same valid request succeeds, so the 409 above came from the held guard and not from validation.
      row(job.id).status = "FAILED_VALIDATION";
      expect((await quoteFor(lessons[1], base1)).status).toBe(201);
    });

    it("idempotent replay of the job that was already accepted before the hold returns that job (not a conflict)", async () => {
      const q = await quoteFor(lessons[0], baseId);
      const first = await post(app, auth, `/api/generation/courses/${courseId}/jobs`, { quoteId: q.body.quote.id, idempotencyKey: "h-replay" });
      expect(first.status).toBe(201);
      row(first.body.job.id).status = "OPERATOR_HOLD";
      const again = await post(app, auth, `/api/generation/courses/${courseId}/jobs`, { quoteId: q.body.quote.id, idempotencyKey: "h-replay" });
      expect([200, 201]).toContain(again.status);
      expect(again.body.job.id).toBe(first.body.job.id);
    });

    it("once the hold is resolved (no longer OPERATOR_HOLD) a new same-Lesson operation is allowed again", async () => {
      const job = await holdOne();
      expect((await quoteFor(lessons[0], baseId)).status).toBe(409);
      row(job.id).status = "FAILED_VALIDATION"; // the effect of resolveHeldJob; its real execution is covered by the PostgreSQL file
      expect((await quoteFor(lessons[0], baseId)).status).toBe(201);
    });
  });
});
