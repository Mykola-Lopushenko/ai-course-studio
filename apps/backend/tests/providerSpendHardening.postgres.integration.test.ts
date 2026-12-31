import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { assertConnectedToExpectedDb, createBaseFixture, dbError, failVisiblyIfRejected, lit, newSessionClient, pgTestSetup, type BaseFixture, type Tx } from "./providerSpendPgTestKit";

/**
 * A4-R3-4C.2. REAL-POSTGRES tests of the DEFERRED DATABASE HARDENING (migration 20261124180000_r3_4c2_provider_spend_hardening):
 * F-1 (attempt periods must equal sendAuthorizedAt in UTC), F-3 (a SEND_AUTHORIZED attempt carries no outcome facts) and
 * calendar-valid counter periods (T-3). OPT-IN (SLIDE_PLAN_DB_TEST_URL, disposable loopback database, both migrations
 * applied). Every test runs in ONE transaction that is always rolled back; nothing is committed, no trigger is disabled.
 */
const setup = pgTestSetup();
failVisiblyIfRejected("A4-R3-4C.2 hardening", setup); // a supplied-but-rejected URL fails visibly (never a silent skip)
const CHECK = "23514";
class Rollback extends Error {}

describe.skipIf(!setup.enabled)("A4-R3-4C.2 database hardening (real Postgres)", () => {
  let db: PrismaClient;
  let sp = 0;
  beforeAll(async () => {
    db = newSessionClient(setup.url);
    await assertConnectedToExpectedDb(db, setup.dbName); // post-connect check: the connected database is the one the guard accepted
    const c = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pg_constraint WHERE conname IN ('ProviderExecutionAttempt_period_matches_authorization','ProviderExecutionAttempt_authorized_no_outcome','ProviderSpendCounter_period_valid_date')`);
    if (c[0]!.n !== 3) throw new Error("apply the R3-4C.2 hardening migration (`prisma migrate deploy`) to the disposable database first");
  });
  afterAll(async () => { await db?.$disconnect(); });

  async function inTx(fn: (tx: Tx, f: BaseFixture) => Promise<void>) {
    try {
      await db.$transaction(async (tx) => {
        const f = await createBaseFixture(tx, { stage: "slide_plan_hardening_test" });
        await fn(tx, f);
        throw new Rollback();
      }, { timeout: 60_000, maxWait: 10_000 });
    } catch (e) { if (!(e instanceof Rollback)) throw e; }
  }
  async function expectDbError(tx: Tx, match: RegExp, fn: () => Promise<unknown>) {
    const name = `sp_${++sp}`;
    await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
    let thrown: unknown;
    try { await fn(); } catch (e) { thrown = e; }
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    expect(thrown, "expected the database to reject the statement").toBeDefined();
    const { code, text } = dbError(thrown);
    expect(code, text).toBe(CHECK);
    expect(text).toMatch(match);
  }
  type O = Record<string, string>;
  async function insert(tx: Tx, f: BaseFixture, at: string, o: O = {}) {
    const day = at.slice(0, 10);
    const c: O = {
      id: lit(`pea-${randomUUID()}`), jobId: lit(f.jobId), workspaceId: lit(f.wsId), userId: lit(f.userId), stage: lit("slide_plan_hardening_test"),
      provider: lit("anthropic"), model: lit("test-model"), executionMode: lit("test-fixture"), state: `'SEND_AUTHORIZED'::"ProviderExecutionAttemptState"`,
      sendAuthorizedAt: `${lit(at)}::timestamp`, inFlightUntil: `${lit(at)}::timestamp + interval '160 seconds'`,
      authorizationFingerprint: lit("a".repeat(64)), pricingSnapshotJson: `'{"v":1}'::jsonb`, estimatedCeilingMicroUsd: "100000",
      limitConfigFingerprint: lit("b".repeat(64)), limitConfigJson: `'{"v":1}'::jsonb`,
      globalDayKey: lit(day), userDayKey: lit(day), userMonthKey: lit(day.slice(0, 7)), updatedAt: "now()", ...o,
    };
    await tx.$executeRawUnsafe(`INSERT INTO "ProviderExecutionAttempt" (${Object.keys(c).map((k) => `"${k}"`).join(",")}) VALUES (${Object.values(c).join(",")})`);
  }
  const insCounter = (tx: Tx, scope: string, key: string, period: string) =>
    tx.$executeRawUnsafe(`INSERT INTO "ProviderSpendCounter" ("id","scope","scopeKey","periodKey","reservedMicroUsd","settledMicroUsd","updatedAt") VALUES (${lit(`psc-${randomUUID()}`)}, ${lit(scope)}::"ProviderSpendCounterScope", ${lit(key)}, ${lit(period)}, 0, 0, now())`);

  // ---------------------------------------------------------------- F-1
  it("F-1a. accepts keys that equal sendAuthorizedAt in UTC, including both sides of midnight", async () => {
    await inTx(async (tx, f) => {
      await insert(tx, f, "2026-11-23 23:59:59.999");
      const f2 = await createBaseFixture(tx, { stage: "slide_plan_hardening_test" });
      await insert(tx, f2, "2026-11-24 00:00:00.000");
    });
  });
  it.each([
    ["the previous day", "2026-11-24 00:00:00.000", "2026-11-23"],
    ["the next day", "2026-11-23 23:59:59.999", "2026-11-24"],
    ["a different month", "2026-12-01 00:00:00", "2026-11-30"],
  ])("F-1b. rejects keys for %s", async (_n, at, wrong) => {
    await inTx(async (tx, f) => {
      await expectDbError(tx, /period_matches_authorization/, () =>
        insert(tx, f, at, { globalDayKey: lit(wrong), userDayKey: lit(wrong), userMonthKey: lit(wrong.slice(0, 7)) }));
    });
  });
  it("F-1c. is independent of the PostgreSQL session time zone", async () => {
    await inTx(async (tx, f) => {
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE 'Pacific/Kiritimati'`);
      await insert(tx, f, "2026-11-23 23:30:00");
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
      const f2 = await createBaseFixture(tx, { stage: "slide_plan_hardening_test" });
      await expectDbError(tx, /period_matches_authorization/, () => insert(tx, f2, "2026-11-23 23:30:00", { globalDayKey: lit("2026-11-24"), userDayKey: lit("2026-11-24") }));
    });
  });
  it("F-1d. accepts a leap day and rejects a mismatched one", async () => {
    await inTx(async (tx, f) => {
      await insert(tx, f, "2028-02-29 12:00:00");
      const f2 = await createBaseFixture(tx, { stage: "slide_plan_hardening_test" });
      await expectDbError(tx, /period_matches_authorization/, () => insert(tx, f2, "2028-02-29 12:00:00", { globalDayKey: lit("2028-03-01"), userDayKey: lit("2028-03-01"), userMonthKey: lit("2028-03") }));
    });
  });

  // ---------------------------------------------------------------- F-3
  it.each([
    ["unknownRecordedAt", `"unknownRecordedAt" = '2026-11-23 10:00:01'::timestamp`],
    ["providerRequestId", `"providerRequestId" = 'req_1'`],
    ["errorCategory", `"errorCategory" = 'timeout'`],
    ["httpStatus", `"httpStatus" = 200`],
    ["finishedAt", `"finishedAt" = '2026-11-23 10:00:01'::timestamp`],
    ["actualProviderCostMicroUsd", `"actualProviderCostMicroUsd" = 0`],
    ["a reconciliation source", `"reconciliationSource" = 'MANUAL_ADMIN'::"ProviderCostReconciliationSource"`],
    ["reconciledBy", `"reconciledBy" = 'admin'`],
  ])("F-3a. a SEND_AUTHORIZED attempt cannot carry %s", async (name, set) => {
    await inTx(async (tx, f) => {
      const col = set.split(" =")[0]!;
      const val = set.slice(set.indexOf("=") + 2);
      await expectDbError(tx, /(must start|authorized_no_outcome|state_matches|reconciliation_|not_sent|usage_|timestamps)/, () => insert(tx, f, "2026-11-23 10:00:00", { [col.replace(/"/g, "")]: val }));
      void name;
    });
  });
  it("F-3b. the legitimate transitions out of SEND_AUTHORIZED still work", async () => {
    await inTx(async (tx, f) => {
      await insert(tx, f, "2026-11-23 10:00:00");
      const n = await tx.$executeRawUnsafe(`UPDATE "ProviderExecutionAttempt" SET "state"='UNKNOWN_COST', "unknownRecordedAt"='2026-11-23 10:05:00'::timestamp, "errorCategory"='timeout' WHERE "jobId" = ${lit(f.jobId)}`);
      expect(n).toBe(1);
    });
  });

  // ---------------------------------------------------------------- T-3
  it.each([
    ["USER_DAILY_SPEND", "u1", "2028-02-29", true],
    ["USER_DAILY_SPEND", "u1", "2000-02-29", true],
    ["GLOBAL_DAILY_SPEND", "platform", "2026-04-30", true],
    ["USER_MONTHLY_SPEND", "u1", "2026-12", true],
    ["USER_DAILY_SPEND", "u1", "2026-02-29", false],
    ["USER_DAILY_SPEND", "u1", "2100-02-29", false],
    ["GLOBAL_DAILY_SPEND", "platform", "2026-04-31", false],
    ["GLOBAL_DAILY_FAILED_COST", "platform", "2026-06-31", false],
    ["USER_DAILY_SPEND", "u1", "2026-11-00", false],
    ["USER_MONTHLY_SPEND", "u1", "2026-13", false],
    ["USER_MONTHLY_SPEND", "u1", "2026-00", false],
  ] as [string, string, string, boolean][])("T-3. counter %s period %s %s -> %s", async (scope, key, period, ok) => {
    await inTx(async (tx) => {
      const k = `${key}-${randomUUID().slice(0, 6)}`;
      const sk = scope.startsWith("GLOBAL") ? "platform" : k;
      if (ok) await insCounter(tx, scope, sk, period);
      else await expectDbError(tx, /(period_valid_date|period_key)/, () => insCounter(tx, scope, sk, period));
    });
  });
});
