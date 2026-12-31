import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";

/**
 * TASK 13A (Billing Foundation + User-Facing Credits): regression coverage
 * for the existing `GET /api/billing/balance` / `GET /api/billing/ledger`
 * endpoints and this task's own additions (the `stage` join in
 * listLedger/toWireLedgerEntry). Mirrors generation.test.ts's HTTP-level
 * harness (signInAsMock + supertest against the real app, fake-prisma
 * underneath) since these are authenticated HTTP endpoints, not direct
 * service calls.
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { grantCredits } = await import("../src/modules/billing/billing.service");
const { claimNextJob, runClaimedJob } = await import("../src/modules/generation/generation.worker");

// Same synthetic stage used by generation.test.ts for the generic
// credit/worker infrastructure - gets the flat-rate quote, no
// stage-specific business rules to seed.
const GENERIC_TEST_STAGE = "generic_infra_test_stage";

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

async function createCourse(app: Express, auth: AuthedContext, title = "Billing Test Course") {
  const res = await request(app)
    .post("/api/courses")
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ title });
  return res.body.course.id as string;
}

async function createQuote(app: Express, auth: AuthedContext, courseId: string, stage = GENERIC_TEST_STAGE) {
  const res = await request(app)
    .post(`/api/generation/courses/${courseId}/quotes`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ stage });
  return res.body.quote as { id: string; estimatedCredits: number };
}

async function createAndRunJob(app: Express, auth: AuthedContext, courseId: string, quoteId: string, key: string) {
  const res = await request(app)
    .post(`/api/generation/courses/${courseId}/jobs`)
    .set("Cookie", auth.cookieHeader)
    .set("X-CSRF-Token", auth.csrfToken)
    .send({ quoteId, idempotencyKey: key });
  const jobId = res.body.job.id as string;
  const claimed = await claimNextJob(`worker-${key}`);
  if (claimed) await runClaimedJob(claimed);
  return jobId;
}

function getBalance(app: Express, auth: AuthedContext) {
  return request(app).get("/api/billing/balance").set("Cookie", auth.cookieHeader);
}

function getLedger(app: Express, auth: AuthedContext, query: Record<string, string> = {}) {
  return request(app).get("/api/billing/ledger").query(query).set("Cookie", auth.cookieHeader);
}

describe("Billing summary and history (Task 13A)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("1: billing summary returns the correct authoritative available balance", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "summary1@example.com");
    await grantCredits(workspaceIdFor("summary1@example.com"), 1000);

    const res = await getBalance(app, auth);
    expect(res.status).toBe(200);
    expect(res.body.balance.availableCredits).toBe(1000);
  });

  it("2: reserved credits are returned correctly while a job is in flight", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "summary2@example.com");
    await grantCredits(workspaceIdFor("summary2@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ quoteId: quote.id, idempotencyKey: "key-1" });
    // Deliberately NOT claimed/run - job stays QUEUED/reserved.

    const res = await getBalance(app, auth);
    expect(res.status).toBe(200);
    expect(res.body.balance.reservedCredits).toBe(quote.estimatedCredits);
  });

  it("3: reservation is not double-counted against available credits (available already reflects the hold, no further subtraction needed)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "summary3@example.com");
    await grantCredits(workspaceIdFor("summary3@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ quoteId: quote.id, idempotencyKey: "key-1" });

    const res = await getBalance(app, auth);
    // available + reserved must equal the original grant exactly once -
    // if the frontend (or a regression here) subtracted reserved from
    // available a SECOND time, this invariant would be the first thing to
    // break.
    expect(res.body.balance.availableCredits + res.body.balance.reservedCredits).toBe(1000);
    expect(res.body.balance.availableCredits).toBe(1000 - quote.estimatedCredits);
  });

  it("4: history returns the user's ledger activity, derived from the authoritative ledger", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "history1@example.com");
    await grantCredits(workspaceIdFor("history1@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    await createAndRunJob(app, auth, courseId, quote.id, "key-1");

    const res = await getLedger(app, auth);
    expect(res.status).toBe(200);
    // GRANT, RESERVE, and (success path) CHARGE at minimum.
    expect(res.body.entries.length).toBeGreaterThanOrEqual(3);
    const types = res.body.entries.map((e: { type: string }) => e.type);
    expect(types).toContain("grant");
    expect(types).toContain("reserve");
    expect(types).toContain("charge");
  });

  it("5: history ordering is newest first", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "history2@example.com");
    await grantCredits(workspaceIdFor("history2@example.com"), 500);
    await grantCredits(workspaceIdFor("history2@example.com"), 500);

    const res = await getLedger(app, auth);
    const timestamps = res.body.entries.map((e: { createdAt: string }) => new Date(e.createdAt).getTime());
    const sorted = [...timestamps].sort((a, b) => b - a);
    expect(timestamps).toEqual(sorted);
  });

  it("6: different transaction types are represented correctly, including the job's stage for context", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "history3@example.com");
    await grantCredits(workspaceIdFor("history3@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    await createAndRunJob(app, auth, courseId, quote.id, "key-1");

    const res = await getLedger(app, auth);
    const grantEntry = res.body.entries.find((e: { type: string }) => e.type === "grant");
    const reserveEntry = res.body.entries.find((e: { type: string }) => e.type === "reserve");
    const chargeEntry = res.body.entries.find((e: { type: string }) => e.type === "charge");

    // GRANT has no job at all - stage must be null, not fabricated.
    expect(grantEntry.stage).toBeNull();
    expect(grantEntry.jobId).toBeNull();
    // RESERVE/CHARGE both belong to the same job, so both carry its stage.
    expect(reserveEntry.stage).toBe(GENERIC_TEST_STAGE);
    expect(chargeEntry.stage).toBe(GENERIC_TEST_STAGE);
    expect(reserveEntry.jobId).toBe(chargeEntry.jobId);
    // amount is always a non-negative magnitude on the wire - sign/label
    // interpretation is a presentation concern (creditTransactionDisplay/
    // creditTransactionLabel in packages/shared), not encoded here.
    expect(grantEntry.amount).toBeGreaterThan(0);
    expect(chargeEntry.amount).toBeGreaterThan(0);
  });

  it("7: user A cannot retrieve user B's billing balance", async () => {
    const app = createApp();
    const authA = await signInAsMock(app, "isoA@example.com");
    const authB = await signInAsMock(app, "isoB@example.com");
    await grantCredits(workspaceIdFor("isoA@example.com"), 777);
    await grantCredits(workspaceIdFor("isoB@example.com"), 42);

    const resA = await getBalance(app, authA);
    const resB = await getBalance(app, authB);
    expect(resA.body.balance.availableCredits).toBe(777);
    expect(resB.body.balance.availableCredits).toBe(42);
  });

  it("7b: user A cannot retrieve user B's ledger history", async () => {
    const app = createApp();
    const authA = await signInAsMock(app, "isoC@example.com");
    const authB = await signInAsMock(app, "isoD@example.com");
    await grantCredits(workspaceIdFor("isoC@example.com"), 100);
    await grantCredits(workspaceIdFor("isoD@example.com"), 200);
    await grantCredits(workspaceIdFor("isoD@example.com"), 50);

    const resA = await getLedger(app, authA);
    const resB = await getLedger(app, authB);
    expect(resA.body.entries).toHaveLength(1);
    expect(resA.body.entries[0].amount).toBe(100);
    expect(resB.body.entries).toHaveLength(2);
    expect(resB.body.entries.every((e: { amount: number }) => [200, 50].includes(e.amount))).toBe(true);
  });

  it("7c: an unauthenticated request is rejected before reaching any workspace data", async () => {
    const app = createApp();
    const resBalance = await request(app).get("/api/billing/balance");
    const resLedger = await request(app).get("/api/billing/ledger");
    expect(resBalance.status).toBe(401);
    expect(resLedger.status).toBe(401);
  });

  it("8: empty history works (new workspace, no transactions yet)", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "empty@example.com");
    // No grantCredits call at all - truly empty ledger.

    const res = await getLedger(app, auth);
    expect(res.status).toBe(200);
    expect(res.body.entries).toEqual([]);
    expect(res.body.nextCursor).toBeNull();

    const balanceRes = await getBalance(app, auth);
    expect(balanceRes.body.balance.availableCredits).toBe(0);
    expect(balanceRes.body.balance.reservedCredits).toBe(0);
  });

  it("9: existing generation accounting remains unaffected by this task's listLedger join", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "unaffected@example.com");
    await grantCredits(workspaceIdFor("unaffected@example.com"), 1000);
    const courseId = await createCourse(app, auth);
    const quote = await createQuote(app, auth, courseId);
    await createAndRunJob(app, auth, courseId, quote.id, "key-1");

    const balanceRes = await getBalance(app, auth);
    // reservedCredits back to 0 after a successful job; availableCredits
    // reflects exactly the actual charge, not the reservation ceiling -
    // the exact invariant generation.test.ts's own worker tests already
    // cover, re-asserted here to confirm this task's read-path changes
    // didn't touch the write-path accounting at all.
    expect(balanceRes.body.balance.reservedCredits).toBe(0);
    expect(balanceRes.body.balance.availableCredits).toBeGreaterThan(0);
    expect(balanceRes.body.balance.availableCredits).toBeLessThan(1000);
  });

  it("pagination: `limit` and `nextCursor` behave as a normal cursor page", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "paged@example.com");
    for (let i = 0; i < 5; i += 1) {
      await grantCredits(workspaceIdFor("paged@example.com"), 10);
    }

    const firstPage = await getLedger(app, auth, { limit: "2" });
    expect(firstPage.body.entries).toHaveLength(2);
    expect(firstPage.body.nextCursor).not.toBeNull();

    const secondPage = await getLedger(app, auth, { limit: "2", cursor: firstPage.body.nextCursor });
    expect(secondPage.body.entries).toHaveLength(2);
    // No overlap between pages.
    const firstIds = new Set(firstPage.body.entries.map((e: { id: string }) => e.id));
    expect(secondPage.body.entries.every((e: { id: string }) => !firstIds.has(e.id))).toBe(true);
  });
});
