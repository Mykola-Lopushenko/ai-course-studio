import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

/**
 * UX-3C.5A.4B.5.6-Fix3 (H15). ACTUAL worker-level coverage for the `slides` stage on the in-memory fake database: real routes, real quote / acceptance (valid original evidence, 100 % reserved),
 * REAL `runClaimedJob`, REAL preflight, REAL original-evidence classification and REAL completion consistency. Only the external call is observed (spy on the deterministic mock provider;
 * never replaced). Nonzero reservations; exact job / ledger / balance / provider-count / domain-row assertions. Authored without execution (Vitest is unavailable in the authoring environment).
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits, getBalance } = await import("../src/modules/billing/billing.service");
const { claimNextJob, runClaimedJob } = await import("../src/modules/generation/generation.worker");
const { mockAiProvider } = await import("../src/providers/ai/mockProvider");

const realGenerate = mockAiProvider.generate.bind(mockAiProvider); // captured before any spy
const wsOf = (email: string) => db.workspaces.find((w) => w.ownerId === db.users.find((u) => u.email === email)?.id)!.id;
const post = (app: Express, auth: AuthedContext, url: string, body: unknown) => request(app).post(url).set("Cookie", auth.cookieHeader).set("X-CSRF-Token", auth.csrfToken).send(body as object);

const sections = [
  { id: "section-1", heading: "Intro", content: "This lesson introduces the core idea." },
  { id: "section-2", heading: "Deep Dive", content: "We go deeper into the mechanics here." },
];

function seedChain(courseId: string) {
  const briefId = `cbv-${courseId}`;
  db.canonicalBriefVersions.push({ id: briefId, courseId, version: 1, basisBriefVersionId: null, contentJson: {}, aiAnalysisJson: null, status: "APPROVED", confirmedAt: new Date(), createdAt: new Date() } as never);
  const strategyId = `sv-${courseId}`;
  db.strategyVersions.push({ id: strategyId, courseId, canonicalBriefVersionId: briefId, researchRunId: null, generationJobId: null, version: 1, inputsJson: null, strategyJson: {}, approvalStatus: "APPROVED", selectedOptionId: null, approvedAt: new Date(), createdAt: new Date() } as never);
  db.courses.find((c) => c.id === courseId)!.approvedStrategyVersionId = strategyId;
  const outlineId = `ov-${courseId}`;
  db.outlineVersions.push({ id: outlineId, courseId, canonicalBriefVersionId: briefId, researchRunId: null, strategyVersionId: strategyId, generationJobId: null, version: 1, title: "Outline", summary: null, status: "APPROVED", totalDuration: 30, createdAt: new Date() } as never);
  db.modules.push({ id: `mod-${courseId}`, courseId, outlineVersionId: outlineId, order: 1, title: "Module 1", objective: "o", duration: 30 } as never);
  const lessonId = `lesson-${courseId}`;
  db.lessons.push({ id: lessonId, courseId, moduleId: `mod-${courseId}`, order: 1, title: "Lesson 1", objective: "o", duration: 15, metadataJson: null, approvedScriptVersionId: null } as never);
  db.courses.find((c) => c.id === courseId)!.approvedOutlineVersionId = outlineId;
  const script = (version: number, approve: boolean) => {
    const id = `scv-${lessonId}-v${version}`;
    db.scriptVersions.push({ id, lessonId, courseId, outlineVersionId: outlineId, generationJobId: null, version, contentJson: { lessonTitle: `T${version}`, content: sections.map((s) => s.content).join("\n\n"), sections, sourceReferences: [] }, instructions: null, status: approve ? "APPROVED" : "IN_REVIEW", wordCount: 42, durationSeconds: 17, approvedAt: approve ? new Date() : null, createdAt: new Date(), updatedAt: new Date() } as never);
    return id;
  };
  const approved = script(1, true);
  db.lessons.find((l) => l.id === lessonId)!.approvedScriptVersionId = approved;
  const newer = script(2, false);
  return { lessonId, approved, newer };
}

describe("B5.6-Fix3 H15: the `slides` stage through the REAL worker (preflight, evidence, born-STALE)", () => {
  let app: Express;
  let auth: AuthedContext;
  let workspaceId: string;
  let courseId: string;
  let ids: ReturnType<typeof seedChain>;
  let generate: ReturnType<typeof vi.fn>;
  const email = "b56-slides-worker@example.com";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row = (id: string): any => db.generationJobs.find((j) => j.id === id)!;
  const entries = (jobId: string) => db.creditLedgerEntries.filter((e) => e.jobId === jobId);
  const sum = (jobId: string, t: string) => entries(jobId).filter((e) => e.type === t).reduce((a, e) => a + e.amount, 0);
  const ledger = (jobId: string) => entries(jobId).map((e) => `${e.type}:${e.amount}`).sort();
  const money = async () => {
    const b = await getBalance(workspaceId);
    return { available: b.availableCredits, reserved: b.reservedCredits };
  };

  async function acceptAndClaim(key: string) {
    const q = await post(app, auth, `/api/generation/courses/${courseId}/quotes`, { stage: "slides", stageInput: { lessonId: ids.lessonId } });
    expect(q.status).toBe(201);
    const reserved = q.body.quote.estimatedCredits as number;
    expect(reserved).toBeGreaterThan(0);
    const j = await post(app, auth, `/api/generation/courses/${courseId}/jobs`, { quoteId: q.body.quote.id, idempotencyKey: key });
    expect(j.status).toBe(201);
    const claimed = await claimNextJob("w-b56-slides");
    expect(claimed?.id).toBe(j.body.job.id);
    return { job: claimed!, reserved };
  }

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
    courseId = (await post(app, auth, "/api/courses", { title: "B56 slides worker" })).body.course.id as string;
    ids = seedChain(courseId);
    generate = vi.spyOn(mockAiProvider, "generate") as unknown as ReturnType<typeof vi.fn>;
  });

  it("VALID basis: ONE provider call, the deck is published IN_REVIEW, exact CHARGE + RELEASE = the reservation, the approved deck pointer is untouched", async () => {
    const { job, reserved } = await acceptAndClaim("sl-valid");
    await runClaimedJob(job);
    const done = row(job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect(generate).toHaveBeenCalledTimes(1);
    const deck = db.slideDeckVersions.find((v) => v.id === done.targetId)!;
    expect([deck.status, deck.scriptVersionId]).toEqual(["IN_REVIEW", ids.approved]);
    expect(sum(job.id, "RESERVE")).toBe(reserved);
    expect(sum(job.id, "CHARGE")).toBeGreaterThan(0);
    expect(sum(job.id, "CHARGE") + sum(job.id, "RELEASE")).toBe(reserved);
    expect((await money()).reserved).toBe(0);
    expect(db.lessons.find((l) => l.id === ids.lessonId)!.approvedSlideDeckVersionId ?? null).toBeNull();
  });

  it("SUPERSEDED basis BEFORE the provider: zero external calls, FAILED_VALIDATION / PREFLIGHT_BASIS_SUPERSEDED, exactly one full RELEASE, no CHARGE, no deck row", async () => {
    const { job, reserved } = await acceptAndClaim("sl-sup");
    db.lessons.find((l) => l.id === ids.lessonId)!.approvedScriptVersionId = ids.newer; // the approved script changed after acceptance
    await runClaimedJob(job);
    expect([row(job.id).status, row(job.id).errorCode]).toEqual(["FAILED_VALIDATION", "PREFLIGHT_BASIS_SUPERSEDED"]);
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual([`RELEASE:${reserved}`, `RESERVE:${reserved}`].sort());
    expect(await money()).toEqual({ available: 1000, reserved: 0 });
    expect(db.slideDeckVersions).toHaveLength(0);
    await runClaimedJob(job); // a late second pass releases nothing again
    expect(ledger(job.id)).toHaveLength(2);
  });

  it("CORRUPT accepted snapshot: OPERATOR_HOLD / COMPLETION_SNAPSHOT_INVALID, reservation preserved, zero external calls, no release, no charge, no deck", async () => {
    const { job, reserved } = await acceptAndClaim("sl-corrupt");
    row(job.id).inputSnapshot = {};
    await runClaimedJob(job);
    expect([row(job.id).status, row(job.id).errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_SNAPSHOT_INVALID"]);
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual([`RESERVE:${reserved}`]);
    expect((await money()).reserved).toBe(reserved);
    expect(db.slideDeckVersions).toHaveLength(0);
  });

  it("UNCONFIRMED evidence (the RESERVE disagrees with the quote): OPERATOR_HOLD with its own reason, reservation preserved, zero external calls", async () => {
    const { job, reserved } = await acceptAndClaim("sl-unconf");
    db.creditLedgerEntries.find((e) => e.jobId === job.id && e.type === "RESERVE")!.amount = 7;
    await runClaimedJob(job);
    expect([row(job.id).status, row(job.id).errorCode]).toEqual(["OPERATOR_HOLD", "COMPLETION_EVIDENCE_UNCONFIRMED"]);
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual(["RESERVE:7"]);
    expect((await money()).reserved).toBe(reserved);
  });

  it("TRANSIENT preflight failure (the Course-locked transaction cannot start): no external call, the job stays RUNNING, the reservation and the ledger are untouched", async () => {
    const { job, reserved } = await acceptAndClaim("sl-transient");
    vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("57P01 terminating connection due to administrator command"));
    await runClaimedJob(job);
    expect(row(job.id).status).toBe("RUNNING");
    expect(generate).not.toHaveBeenCalled();
    expect(ledger(job.id)).toEqual([`RESERVE:${reserved}`]);
    expect((await money()).reserved).toBe(reserved);
    expect(db.slideDeckVersions).toHaveLength(0);
  });

  it("DEPENDENCY CHANGE DURING the external call: the preflight passed, so the paid result is published BORN-STALE with ordinary settlement (one provider call, CHARGE + RELEASE = reservation, no pointer moved)", async () => {
    const { job, reserved } = await acceptAndClaim("sl-during");
    generate.mockImplementationOnce(async (input: never) => {
      db.lessons.find((l) => l.id === ids.lessonId)!.approvedScriptVersionId = ids.newer; // the dependency changes while the provider is running
      return realGenerate(input);
    });
    await runClaimedJob(job);
    const done = row(job.id);
    expect(done.status).toBe("SUCCEEDED");
    expect(generate).toHaveBeenCalledTimes(1);
    const deck = db.slideDeckVersions.find((v) => v.id === done.targetId)!;
    expect(deck.status).toBe("STALE");
    expect(sum(job.id, "RESERVE")).toBe(reserved);
    expect(sum(job.id, "CHARGE")).toBeGreaterThan(0);
    expect(sum(job.id, "CHARGE") + sum(job.id, "RELEASE")).toBe(reserved); // ordinary reconciliation, NOT a full release
    expect(entries(job.id).filter((e) => e.type === "CHARGE")).toHaveLength(1);
    expect((await money()).reserved).toBe(0);
    expect(db.lessons.find((l) => l.id === ids.lessonId)!.approvedSlideDeckVersionId ?? null).toBeNull();
  });
});
