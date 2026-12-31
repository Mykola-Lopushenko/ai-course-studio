import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { checkDedicatedProviderSpendDbUrl, checkDedicatedSlidePlanDbUrl, checkDisposableDbUrl, evaluateOptIn, type OptIn } from "./providerSpendDbGuard";

export { checkDedicatedProviderSpendDbUrl, checkDedicatedSlidePlanDbUrl, checkDisposableDbUrl, isDisposableDbName } from "./providerSpendDbGuard";

/** Opt-in for ROLLED-BACK suites (any disposable loopback test database). Same shared guard implementation. */
export function pgTestSetup(): OptIn {
  return evaluateOptIn(process.env.SLIDE_PLAN_DB_TEST_URL, checkDisposableDbUrl);
}
/** Opt-in for COMMITTED-FIXTURE suites: requires the dedicated provider_spend_r<N>_test[_suffix] database. */
export function dedicatedPgTestSetup(): OptIn {
  return evaluateOptIn(process.env.SLIDE_PLAN_DB_TEST_URL, checkDedicatedProviderSpendDbUrl);
}
/** Opt-in for the slide-plan generation and execution suites: requires the dedicated slideplan_r<N>_c<M>_test[_suffix] database. */
export function slidePlanDedicatedPgTestSetup(): OptIn {
  return evaluateOptIn(process.env.SLIDE_PLAN_DB_TEST_URL, checkDedicatedSlidePlanDbUrl);
}
/** A supplied-but-rejected URL fails VISIBLY here and no connection is attempted; an unset variable just skips the suite. */
export function failVisiblyIfRejected(label: string, o: OptIn): void {
  if (!o.rejected) return;
  describe(`${label} SLIDE_PLAN_DB_TEST_URL guard`, () => {
    it("the supplied SLIDE_PLAN_DB_TEST_URL was rejected", () => {
      throw new Error(`SLIDE_PLAN_DB_TEST_URL was supplied but rejected for ${label}: ${o.reason}. No connection was attempted.`);
    });
  });
}
/** Post-connect verification of the ACTUAL database name (never trust the URL alone). */
export async function assertConnectedToExpectedDb(db: PrismaClient, expected: string): Promise<void> {
  const [{ d }] = await db.$queryRawUnsafe<{ d: string }[]>(`SELECT current_database() AS d`);
  expect(d, "connected database differs from the one the guard accepted").toBe(expected);
}

/** A NEW PrismaClient with exactly one pooled connection = one independent PostgreSQL session. */
export function newSessionClient(url: string): PrismaClient {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "1");
  u.searchParams.set("pool_timeout", "30");
  return new PrismaClient({ datasources: { db: { url: u.toString() } } });
}

export const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function dbError(e: unknown): { code: string; text: string } {
  const err = e as { code?: string; message?: string; meta?: { code?: string; message?: string } };
  const text = `${err?.message ?? ""}\n${JSON.stringify(err?.meta ?? {})}`;
  const m = /Code: `([0-9A-Z]{5})`/.exec(text);
  return { code: err?.meta?.code ?? m?.[1] ?? "", text };
}

export type Tx = Prisma.TransactionClient;
export interface BaseFixture { userId: string; wsId: string; courseId: string; quoteId: string; jobId: string; lessonId: string }

/** Creates user, workspace, course, quote and a QUEUED slide-plan-free job via the given client (inside a tx or committed). */
export async function createBaseFixture(
  db: PrismaClient | Tx,
  o: { stage: string; status?: "QUEUED" | "RUNNING"; workerId?: string; claimedAt?: Date; snapshot?: Prisma.InputJsonValue; withReserve?: boolean; userId?: string; wsId?: string; courseId?: string },
): Promise<BaseFixture> {
  const n = randomUUID().slice(0, 8);
  let userId = o.userId, wsId = o.wsId, courseId = o.courseId;
  if (!userId) userId = (await db.user.create({ data: { email: `r34c2-${n}@example.test` } })).id;
  if (!wsId) wsId = (await db.workspace.create({ data: { ownerId: userId, name: "r34c2" } })).id;
  if (!courseId) courseId = (await db.course.create({ data: { workspaceId: wsId, title: "r34c2" } })).id;
  const lessonId = `lesson-${n}`;
  const quote = await db.generationQuote.create({
    data: { workspaceId: wsId, courseId, stage: o.stage, estimatedCredits: 1, costDriversJson: {}, expiresAt: new Date(Date.now() + 3_600_000) },
  });
  const job = await db.generationJob.create({
    data: {
      courseId, userId, stage: o.stage, quoteId: quote.id, idempotencyKey: `r34c2-${n}`,
      targetType: "Lesson", targetId: lessonId, inputSnapshot: o.snapshot ?? { tag: "r34c2" },
      ...(o.status === "RUNNING" ? { status: "RUNNING" as const, lockedBy: o.workerId ?? `worker-${n}`, claimedAt: o.claimedAt ?? new Date(), startedAt: o.claimedAt ?? new Date() } : {}),
    },
  });
  if (o.withReserve !== false)
    await db.creditLedgerEntry.create({ data: { workspaceId: wsId, type: "RESERVE", amount: 1, jobId: job.id, quoteId: quote.id } });
  return { userId, wsId, courseId, quoteId: quote.id, jobId: job.id, lessonId };
}
