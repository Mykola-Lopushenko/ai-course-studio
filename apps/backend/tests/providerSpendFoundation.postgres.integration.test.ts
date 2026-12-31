import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";
import { checkDisposableDbUrl, isDisposableDbName } from "./providerSpendDbGuard";

/**
 * A4-R3-4C.1. REAL-POSTGRES behavioural tests for the provider spend database foundation
 * (migration 20261123230000_r3_4c1_provider_spend_foundation): ProviderExecutionAttempt, ProviderSpendCounter and
 * ProviderSendGate, their CHECK / UNIQUE / FOREIGN KEY constraints and their integrity triggers.
 *
 * OPT-IN, like the other *.postgres.integration tests: skipped unless SLIDE_PLAN_DB_TEST_URL points at a DISPOSABLE
 * database (name contains "test", "scratch" or "disposable") on which `prisma migrate deploy` has been applied. It never
 * runs against any other database. An unset variable => the suite is SKIPPED, which proves nothing about the database.
 *
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://localhost/slideplan_r3_test npx vitest run tests/providerSpendFoundation.postgres.integration.test.ts
 *
 * NOTHING IS LEFT BEHIND. Every test runs inside ONE interactive transaction that is ALWAYS rolled back (a sentinel error
 * is thrown at the end). Its fixtures (user, workspace, course, quote, job) are created INSIDE that transaction, so no
 * existing generation job is read for write, locked for update or modified. Expected database errors are provoked inside a
 * SAVEPOINT that is rolled back, so the transaction stays usable and the assertion sees the real SQLSTATE and message.
 * The suite makes no provider request and uses no application code: it exercises the database only.
 */
// The URL guard lives in ./providerSpendDbGuard (shared by every provider-spend PostgreSQL suite; one implementation).
const rawUrl = process.env.SLIDE_PLAN_DB_TEST_URL;
const supplied = rawUrl !== undefined && rawUrl.trim() !== "";
const guard = supplied ? checkDisposableDbUrl(rawUrl!) : null;
const enabled = guard?.ok === true;
const url = enabled ? rawUrl! : "";

type Tx = Prisma.TransactionClient;
type Fx = { userId: string; wsId: string; courseId: string; quoteId: string; jobId: string };
type Cols = Record<string, string>;

const CHECK = "23514";
const UNIQUE = "23505";
const FK = "23503";
const BAD_ENUM = "22P02";

class Rollback extends Error {}

/** SQL string literal for TEST-CONTROLLED values only (ids generated here, constants). */
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const state = (s: string) => `'${s}'::"ProviderExecutionAttemptState"`;

describe.skipIf(!enabled)("A4-R3-4C.1 provider spend foundation (real Postgres)", () => {
  let prisma: PrismaClient;
  let spSeq = 0;
  let baseline: Record<string, number>;

  /** Row counts of the three NEW tables only (other opt-in suites may legitimately create jobs and users in parallel). */
  async function counts(): Promise<Record<string, number>> {
    const rows = await prisma.$queryRawUnsafe<{ t: string; n: number }[]>(
      `SELECT 'attempts' AS t, count(*)::int AS n FROM "ProviderExecutionAttempt"
       UNION ALL SELECT 'counters', count(*)::int FROM "ProviderSpendCounter"
       UNION ALL SELECT 'gates', count(*)::int FROM "ProviderSendGate"`,
    );
    return Object.fromEntries(rows.map((r) => [r.t, r.n]));
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const [{ db }] = await prisma.$queryRawUnsafe<{ db: string }[]>(`SELECT current_database() AS db`);
    // The ACTUAL database is checked again after connecting: it must be disposable and be the one the URL named.
    expect(isDisposableDbName(db), "refusing to run against a non-disposable database").toBe(true);
    expect(db, "connected database differs from the one named in the URL").toBe(guard!.ok ? guard!.db : "");
    const present = await prisma.$queryRawUnsafe<{ a: string | null; c: string | null; g: string | null }[]>(
      `SELECT to_regclass('"ProviderExecutionAttempt"')::text AS a, to_regclass('"ProviderSpendCounter"')::text AS c,
              to_regclass('"ProviderSendGate"')::text AS g`,
    );
    if (!present[0]?.a || !present[0]?.c || !present[0]?.g)
      throw new Error(
        "A4-R3-4C.1 tables are missing: run `prisma migrate deploy` against the disposable database first.",
      );
    baseline = await counts();
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  // ------------------------------------------------------------------------------------------------------ helpers
  /** Runs `fn` in a transaction that is ALWAYS rolled back. Assertion failures inside `fn` propagate. */
  async function inTx(fn: (tx: Tx) => Promise<void>): Promise<void> {
    try {
      await prisma.$transaction(
        async (tx) => {
          await fn(tx);
          throw new Rollback();
        },
        { timeout: 60_000, maxWait: 10_000 },
      );
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }

  async function fixture(tx: Tx): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await tx.user.create({ data: { email: `r34c1-${n}@example.test` } });
    const ws = await tx.workspace.create({ data: { ownerId: user.id, name: "r34c1" } });
    const course = await tx.course.create({ data: { workspaceId: ws.id, title: "r34c1" } });
    const quote = await tx.generationQuote.create({
      data: {
        workspaceId: ws.id,
        courseId: course.id,
        stage: "slide_plan",
        estimatedCredits: 1,
        costDriversJson: {},
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const job = await tx.generationJob.create({
      data: {
        courseId: course.id,
        userId: user.id,
        stage: "slide_plan",
        quoteId: quote.id,
        idempotencyKey: `r34c1-${n}`,
      },
    });
    return { userId: user.id, wsId: ws.id, courseId: course.id, quoteId: quote.id, jobId: job.id };
  }

  function attemptCols(f: Fx, id: string, o: Cols): Cols {
    return {
      id: lit(id),
      jobId: lit(f.jobId),
      workspaceId: lit(f.wsId),
      userId: lit(f.userId),
      stage: lit("slide_plan"),
      provider: lit("anthropic"),
      model: lit("test-model"),
      executionMode: lit("test-fixture"),
      state: state("SEND_AUTHORIZED"),
      // R3-4C.2 (F-1): the period keys must match sendAuthorizedAt in UTC, so the fixture uses a fixed instant, not now().
      sendAuthorizedAt: "'2026-11-23 10:00:00'::timestamp",
      inFlightUntil: "'2026-11-23 10:02:00'::timestamp",
      authorizationFingerprint: lit("a".repeat(64)),
      pricingSnapshotJson: `'{"inputPerMTok":1}'::jsonb`,
      estimatedCeilingMicroUsd: "500000",
      limitConfigFingerprint: lit("b".repeat(64)),
      limitConfigJson: `'{"perJobCeiling":500000}'::jsonb`,
      globalDayKey: lit("2026-11-23"),
      userDayKey: lit("2026-11-23"),
      userMonthKey: lit("2026-11"),
      updatedAt: "now()",
      ...o,
    };
  }
  /** Inserts one attempt. `o` overrides columns with trusted SQL expressions. Returns the attempt id. */
  async function insertAttempt(tx: Tx, f: Fx, o: Cols = {}): Promise<string> {
    const id = `pea-${randomUUID()}`;
    const c = attemptCols(f, id, o);
    await tx.$executeRawUnsafe(
      `INSERT INTO "ProviderExecutionAttempt" (${Object.keys(c).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.values(c).join(", ")})`,
    );
    return id;
  }
  async function upd(tx: Tx, id: string, set: string): Promise<number> {
    return tx.$executeRawUnsafe(`UPDATE "ProviderExecutionAttempt" SET ${set} WHERE "id" = ${lit(id)}`);
  }
  async function read(tx: Tx, id: string) {
    const rows = await tx.$queryRawUnsafe<
      { state: string; cost: string | null; ceiling: string; finished: boolean; unknownAt: boolean; src: string | null }[]
    >(
      `SELECT "state"::text AS state, "actualProviderCostMicroUsd"::text AS cost, "estimatedCeilingMicroUsd"::text AS ceiling,
              ("finishedAt" IS NOT NULL) AS finished, ("unknownRecordedAt" IS NOT NULL) AS "unknownAt",
              "reconciliationSource"::text AS src
         FROM "ProviderExecutionAttempt" WHERE "id" = ${lit(id)}`,
    );
    return rows[0];
  }
  async function attemptCount(tx: Tx, id: string): Promise<number> {
    const r = await tx.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "ProviderExecutionAttempt" WHERE "id" = ${lit(id)}`,
    );
    return r[0]!.n;
  }

  // Reusable SET fragments (trusted constants).
  const COMPLETED = `"state" = 'COMPLETED_KNOWN_COST', "actualProviderCostMicroUsd" = 120000, "finishedAt" = now(),
    "inputTokens" = 1000, "outputTokens" = 500, "cacheCreationInputTokens" = 0, "cacheReadInputTokens" = 0, "providerRequestId" = 'req_abc123'`;
  const FAILED = `"state" = 'FAILED_KNOWN_COST', "actualProviderCostMicroUsd" = 80000, "finishedAt" = now(), "errorCategory" = 'provider-error'`;
  const NOT_SENT = `"state" = 'PROVEN_NOT_SENT', "actualProviderCostMicroUsd" = 0, "finishedAt" = now()`;
  const UNKNOWN = `"state" = 'UNKNOWN_COST', "unknownRecordedAt" = now(), "errorCategory" = 'timeout'`;
  const TRUSTED = `"reconciliationSource" = 'TRUSTED_LATE_RESPONSE', "reconciledAt" = now()`;
  const MANUAL = `"reconciliationSource" = 'MANUAL_ADMIN', "reconciledAt" = now(), "reconciledBy" = 'operator', "reconciliationReason" = 'verified in provider console'`;

  async function makeUnknown(tx: Tx, f: Fx): Promise<string> {
    const id = await insertAttempt(tx, f);
    await upd(tx, id, UNKNOWN);
    return id;
  }

  /** Extracts the PostgreSQL SQLSTATE and the full error text from whatever Prisma threw. */
  function dbError(e: unknown): { code: string; text: string } {
    const err = e as { code?: string; message?: string; meta?: { code?: string; message?: string } };
    const text = `${err?.message ?? ""}\n${JSON.stringify(err?.meta ?? {})}`;
    const m = /Code: `([0-9A-Z]{5})`/.exec(text);
    return { code: err?.meta?.code ?? m?.[1] ?? "", text };
  }
  /**
   * Pattern for a unique violation. Prisma 5.22 reports a raw-query unique violation as "Key (<columns>)=(<values>) already
   * exists" and does NOT include the index name, so a match is the exact index name OR the exact conflicting column list
   * with the exact duplicated fixture values (never a generic "already exists"). `cols` and `vals` are test-controlled.
   */
  function uniqueViolation(indexName: string, cols: string, vals: string): RegExp {
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/"/g, '\\\\?"');
    return new RegExp(`${esc(indexName)}|Key \\(${esc(cols)}\\)=\\(${esc(vals)}\\) already exists`);
  }
  /** Runs `fn` in a SAVEPOINT that is rolled back; asserts it fails with exactly this SQLSTATE and message pattern. */
  async function expectDbError(tx: Tx, sqlstate: string, match: RegExp, fn: () => Promise<unknown>) {
    const sp = `sp_${++spSeq}`;
    await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
    let thrown: unknown;
    try {
      await fn();
    } catch (e) {
      thrown = e;
    }
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
    expect(thrown, "expected the database to reject the statement").toBeDefined();
    const { code, text } = dbError(thrown);
    expect(code, text).toBe(sqlstate);
    expect(text).toMatch(match);
  }

  async function insCounter(tx: Tx, scope: string, scopeKey: string, periodKey: string, reserved = "0", settled = "0") {
    return tx.$executeRawUnsafe(
      `INSERT INTO "ProviderSpendCounter" ("id","scope","scopeKey","periodKey","reservedMicroUsd","settledMicroUsd","updatedAt")
       VALUES (${lit(`psc-${randomUUID()}`)}, ${lit(scope)}::"ProviderSpendCounterScope", ${lit(scopeKey)}, ${lit(periodKey)}, ${reserved}, ${settled}, now())`,
    );
  }
  async function insGate(tx: Tx, key: string) {
    return tx.$executeRawUnsafe(`INSERT INTO "ProviderSendGate" ("id","gateKey") VALUES (${lit(`psg-${randomUUID()}`)}, ${lit(key)})`);
  }

  // ===================================================================================== 1-2. insert + at-most-once
  it("1. accepts a valid SEND_AUTHORIZED attempt (unknown cost = NULL, not finished)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      expect(await read(tx, id)).toEqual({
        state: "SEND_AUTHORIZED",
        cost: null,
        ceiling: "500000",
        finished: false,
        unknownAt: false,
        src: null,
      });
    });
  });

  it("2. rejects a second send authorization for the same job (UNIQUE jobId, SQLSTATE 23505)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      await insertAttempt(tx, f);
      await expectDbError(tx, UNIQUE, uniqueViolation("ProviderExecutionAttempt_jobId_key", '"jobId"', f.jobId), () =>
        insertAttempt(tx, f),
      );
      const n = await tx.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "ProviderExecutionAttempt" WHERE "jobId" = ${lit(f.jobId)}`,
      );
      expect(n[0]!.n).toBe(1);
    });
  });

  // ===================================================================================== 3. born authorized only
  it.each([
    ["COMPLETED_KNOWN_COST", { actualProviderCostMicroUsd: "1000", finishedAt: "now()" }],
    ["FAILED_KNOWN_COST", { actualProviderCostMicroUsd: "1000", finishedAt: "now()" }],
    ["UNKNOWN_COST", { unknownRecordedAt: "now()" }],
    ["PROVEN_NOT_SENT", { actualProviderCostMicroUsd: "0", finishedAt: "now()" }],
  ] as const)("3. rejects direct insertion in state %s (insert trigger, 23514)", async (s, extra) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      // Every other constraint is satisfied, so only the insert trigger can be the reason.
      await expectDbError(tx, CHECK, /must start as SEND_AUTHORIZED/, () =>
        insertAttempt(tx, f, { state: state(s), ...extra }),
      );
    });
  });

  it.each([
    ["user", (_f: Fx, other: string) => ({ userId: lit(other) })],
    ["stage", () => ({ stage: lit("script") })],
    ["workspace", (_f: Fx, _other: string, otherWs: string) => ({ workspaceId: lit(otherWs) })],
  ])("3b. rejects an attempt whose %s does not match the job (insert trigger, 23514)", async (_n, o) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const g = await fixture(tx);
      await expectDbError(tx, CHECK, /must match generation job/, () =>
        insertAttempt(tx, f, o(f, g.userId, g.wsId)),
      );
    });
  });

  // ===================================================================================== 4. negative amounts
  it.each([["0", "zero"], ["-1", "negative"]])("4a. rejects an estimated ceiling of %s (%s)", async (v) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      await expectDbError(tx, CHECK, /ProviderExecutionAttempt_ceiling_positive/, () =>
        insertAttempt(tx, f, { estimatedCeilingMicroUsd: v }),
      );
    });
  });

  it("4b. rejects a negative actual cost", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /ProviderExecutionAttempt_cost_nonnegative/, () =>
        upd(tx, id, `"state" = 'FAILED_KNOWN_COST', "actualProviderCostMicroUsd" = -1, "finishedAt" = now()`),
      );
      expect((await read(tx, id))!.state).toBe("SEND_AUTHORIZED");
    });
  });

  // ===================================================================================== 5. unknown = NULL
  it("5a. represents an unknown cost as NULL (UNKNOWN_COST, cost NULL, unknownRecordedAt set, not finished)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      expect(await read(tx, id)).toMatchObject({ state: "UNKNOWN_COST", cost: null, finished: false, unknownAt: true });
    });
  });

  it("5b. rejects zero as the cost of an UNKNOWN_COST attempt (zero means KNOWN zero)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /ProviderExecutionAttempt_state_matches_cost/, () =>
        upd(tx, id, `${UNKNOWN}, "actualProviderCostMicroUsd" = 0`),
      );
    });
  });

  it("5c. rejects UNKNOWN_COST without its unknownRecordedAt marker", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /ProviderExecutionAttempt_unknown_has_marker/, () =>
        upd(tx, id, `"state" = 'UNKNOWN_COST'`),
      );
    });
  });

  // ===================================================================================== 6. known zero accepted
  it.each([
    ["COMPLETED_KNOWN_COST", `"state" = 'COMPLETED_KNOWN_COST', "actualProviderCostMicroUsd" = 0, "finishedAt" = now(), "inputTokens" = 0, "outputTokens" = 0, "cacheCreationInputTokens" = 0, "cacheReadInputTokens" = 0`],
    ["FAILED_KNOWN_COST", `"state" = 'FAILED_KNOWN_COST', "actualProviderCostMicroUsd" = 0, "finishedAt" = now()`],
    ["PROVEN_NOT_SENT", NOT_SENT],
  ])("6. accepts a KNOWN ZERO cost in %s", async (s, set) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      expect(await upd(tx, id, set)).toBe(1);
      expect(await read(tx, id)).toMatchObject({ state: s, cost: "0", finished: true });
    });
  });

  // ===================================================================================== 7. known states need cost
  it.each([
    ["COMPLETED_KNOWN_COST", `"state" = 'COMPLETED_KNOWN_COST', "finishedAt" = now()`, /state_matches_cost/],
    ["FAILED_KNOWN_COST", `"state" = 'FAILED_KNOWN_COST', "finishedAt" = now()`, /state_matches_cost/],
    ["PROVEN_NOT_SENT", `"state" = 'PROVEN_NOT_SENT', "finishedAt" = now()`, /(state_matches_cost|not_sent_is_zero)/],
  ])("7a. rejects %s with a NULL actual cost", async (_s, set, match) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, match, () => upd(tx, id, set));
    });
  });

  it("7b. rejects a known-cost state without finishedAt", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /ProviderExecutionAttempt_state_matches_finished/, () =>
        upd(tx, id, `"state" = 'FAILED_KNOWN_COST', "actualProviderCostMicroUsd" = 5`),
      );
    });
  });

  // ===================================================================================== 8. overrun accepted
  it("8. accepts an actual provider cost ABOVE the estimated ceiling (an overrun is recorded, never discarded)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f); // ceiling 500000
      expect(await upd(tx, id, `${COMPLETED.replace("120000", "5000000")}`)).toBe(1);
      expect(await read(tx, id)).toMatchObject({ state: "COMPLETED_KNOWN_COST", cost: "5000000", ceiling: "500000" });
    });
  });

  it("8b. accepts the largest BIGINT cost (no artificial upper bound)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await upd(tx, id, FAILED.replace("80000", "9223372036854775807"));
      expect((await read(tx, id))!.cost).toBe("9223372036854775807");
    });
  });

  // ===================================================================================== 9. invalid transitions
  it("9a. rejects a same-state change other than updatedAt, and accepts an updatedAt-only touch", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /a change must move the state forward/, () =>
        upd(tx, id, `"errorCategory" = 'timeout'`),
      );
      expect(await upd(tx, id, `"updatedAt" = now() + interval '1 second'`)).toBe(1);
    });
  });

  it("9b. rejects reconciling an attempt that was never UNKNOWN_COST", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /only an UNKNOWN_COST attempt can be reconciled/, () =>
        upd(tx, id, `${COMPLETED}, ${TRUSTED}`),
      );
    });
  });

  it("9c. rejects UNKNOWN_COST moving back to SEND_AUTHORIZED", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      await expectDbError(tx, CHECK, /UNKNOWN_COST can only be resolved to a known-cost or proven-not-sent state/, () =>
        upd(tx, id, `"state" = 'SEND_AUTHORIZED'`),
      );
    });
  });

  it("9d. rejects UNKNOWN_COST -> UNKNOWN_COST carrying a change (must move forward)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      await expectDbError(tx, CHECK, /a change must move the state forward/, () =>
        upd(tx, id, `"errorCategory" = 'other'`),
      );
    });
  });

  it("9e. rejects a transition that leaves the state valid in the matrix but breaks a required field (SEND_AUTHORIZED -> COMPLETED without usage consistency)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /ProviderExecutionAttempt_usage_all_or_none/, () =>
        upd(tx, id, `"state" = 'COMPLETED_KNOWN_COST', "actualProviderCostMicroUsd" = 1, "finishedAt" = now(), "inputTokens" = 5`),
      );
    });
  });

  // ===================================================================================== 10. terminal immutability
  it.each([
    ["COMPLETED_KNOWN_COST", COMPLETED],
    ["FAILED_KNOWN_COST", FAILED],
    ["PROVEN_NOT_SENT", NOT_SENT],
  ])("10. a terminal %s attempt cannot change state or any recorded fact", async (s, set) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await upd(tx, id, set);
      const before = await read(tx, id);
      // Any other state, including UNKNOWN_COST and SEND_AUTHORIZED.
      for (const next of [
        `"state" = 'UNKNOWN_COST'`,
        `"state" = 'SEND_AUTHORIZED'`,
        `"state" = 'FAILED_KNOWN_COST', "actualProviderCostMicroUsd" = 7`,
        `"state" = 'COMPLETED_KNOWN_COST', "actualProviderCostMicroUsd" = 7`,
      ]) {
        if (next.includes(`'${s}'`)) continue;
        await expectDbError(tx, CHECK, /is terminal and cannot change/, () => upd(tx, id, next));
      }
      // Same-state rewrites (re-settling the cost, erasing the finish time, adding a request id) are refused as well.
      await expectDbError(tx, CHECK, /a change must move the state forward/, () =>
        upd(tx, id, `"actualProviderCostMicroUsd" = 1`),
      );
      await expectDbError(tx, CHECK, /a change must move the state forward/, () =>
        upd(tx, id, `"errorCategory" = 'again'`),
      );
      expect(await read(tx, id)).toEqual(before);
    });
  });

  // ===================================================================================== 11. immutable fields
  it.each([
    ["id", `"id" = "id" || 'x'`],
    ["jobId", `"jobId" = 'another-job'`],
    ["workspaceId", `"workspaceId" = 'another-ws'`],
    ["userId", `"userId" = 'another-user'`],
    ["stage", `"stage" = 'script'`],
    ["provider", `"provider" = 'other'`],
    ["model", `"model" = 'other-model'`],
    ["executionMode", `"executionMode" = 'other'`],
    ["sendAuthorizedAt", `"sendAuthorizedAt" = "sendAuthorizedAt" + interval '1 second'`],
    ["inFlightUntil", `"inFlightUntil" = "inFlightUntil" + interval '1 second'`],
    ["authorizationFingerprint", `"authorizationFingerprint" = repeat('c', 64)`],
    ["pricingSnapshotJson", `"pricingSnapshotJson" = '{"inputPerMTok":2}'::jsonb`],
    ["estimatedCeilingMicroUsd", `"estimatedCeilingMicroUsd" = "estimatedCeilingMicroUsd" + 1`],
    ["limitConfigFingerprint", `"limitConfigFingerprint" = repeat('d', 64)`],
    ["limitConfigJson", `"limitConfigJson" = '{"perJobCeiling":1}'::jsonb`],
    ["globalDayKey", `"globalDayKey" = '2026-11-24'`],
    ["userDayKey", `"userDayKey" = '2026-11-24'`],
    ["userMonthKey", `"userMonthKey" = '2026-12'`],
    ["createdAt", `"createdAt" = "createdAt" + interval '1 second'`],
  ])("11. %s is immutable after acquisition (trigger, 23514)", async (_c, set) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /identity, authorization, pricing, limits, ceiling and periods are immutable/, () =>
        upd(tx, id, set),
      );
    });
  });

  it("11b. authorization, pricing, limits and period identity stay immutable on UNKNOWN and terminal attempts too", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const unknown = await makeUnknown(tx, f);
      const g = await fixture(tx);
      const done = await insertAttempt(tx, g);
      await upd(tx, done, COMPLETED);
      for (const id of [unknown, done])
        for (const set of [
          `"pricingSnapshotJson" = '{"x":1}'::jsonb`,
          `"limitConfigJson" = '{"x":1}'::jsonb`,
          `"globalDayKey" = '2026-01-01'`,
          `"authorizationFingerprint" = repeat('e', 64)`,
        ])
          await expectDbError(tx, CHECK, /are immutable/, () => upd(tx, id, set));
    });
  });

  // ===================================================================================== 12. valid reconciliation
  it("12a. reconciles UNKNOWN_COST -> COMPLETED_KNOWN_COST by a trusted late response", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      expect(await upd(tx, id, `${COMPLETED}, ${TRUSTED}`)).toBe(1);
      expect(await read(tx, id)).toMatchObject({ state: "COMPLETED_KNOWN_COST", cost: "120000", src: "TRUSTED_LATE_RESPONSE", unknownAt: true, finished: true });
    });
  });

  it("12b. reconciles UNKNOWN_COST -> FAILED_KNOWN_COST with a cost above the ceiling", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      expect(await upd(tx, id, `${FAILED.replace("80000", "900000")}, ${TRUSTED}`)).toBe(1);
      expect(await read(tx, id)).toMatchObject({ state: "FAILED_KNOWN_COST", cost: "900000", ceiling: "500000" });
    });
  });

  it("12c. lets an administrator prove UNKNOWN_COST -> PROVEN_NOT_SENT (known zero cost)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      expect(await upd(tx, id, `${NOT_SENT}, ${MANUAL}`)).toBe(1);
      expect(await read(tx, id)).toMatchObject({ state: "PROVEN_NOT_SENT", cost: "0", src: "MANUAL_ADMIN" });
    });
  });

  // ===================================================================================== 13. invalid reconciliation metadata
  it.each([
    ["manual admin without reconciledBy", `${FAILED}, "reconciliationSource" = 'MANUAL_ADMIN', "reconciledAt" = now(), "reconciliationReason" = 'why'`, /reconciliation_consistent/],
    ["manual admin without a reason", `${FAILED}, "reconciliationSource" = 'MANUAL_ADMIN', "reconciledAt" = now(), "reconciledBy" = 'operator'`, /reconciliation_consistent/],
    ["a source without reconciledAt", `${FAILED}, "reconciliationSource" = 'TRUSTED_LATE_RESPONSE'`, /reconciliation_consistent/],
    ["reconciledAt without a source", `${FAILED}, "reconciledAt" = now()`, /(reconciliation_consistent|requires a reconciliation source)/],
    ["a blank reconciledBy", `${FAILED}, "reconciliationSource" = 'MANUAL_ADMIN', "reconciledAt" = now(), "reconciledBy" = '   ', "reconciliationReason" = 'why'`, /reconciliation_text/],
    ["a reason over 500 characters", `${FAILED}, "reconciliationSource" = 'MANUAL_ADMIN', "reconciledAt" = now(), "reconciledBy" = 'operator', "reconciliationReason" = repeat('x', 501)`, /reconciliation_text/],
  ])("13. rejects %s when resolving UNKNOWN_COST", async (_n, set, match) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      await expectDbError(tx, CHECK, match, () => upd(tx, id, set));
      expect((await read(tx, id))!.state).toBe("UNKNOWN_COST");
    });
  });

  it("13b. rejects reconciliation columns set without a reconciliation source on a first-time settlement", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, /ProviderExecutionAttempt_reconciliation_consistent/, () =>
        upd(tx, id, `${FAILED}, "reconciledBy" = 'operator'`),
      );
    });
  });

  // ===================================================================================== 14. reconciliation rules
  it("14a. a trusted late response cannot prove a request was not sent (only a manual administrator can)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      await expectDbError(tx, CHECK, /only a manual administrative reconciliation can prove a request was not sent/, () =>
        upd(tx, id, `${NOT_SENT}, ${TRUSTED}`),
      );
    });
  });

  it("14b. resolving UNKNOWN_COST without any reconciliation source is refused", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      await expectDbError(tx, CHECK, /requires a reconciliation source/, () => upd(tx, id, COMPLETED));
    });
  });

  it("14c. unknownRecordedAt is immutable once set and settable only when the attempt becomes UNKNOWN_COST", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      await expectDbError(tx, CHECK, /unknownRecordedAt is immutable once set/, () =>
        upd(tx, id, `${COMPLETED}, ${TRUSTED}, "unknownRecordedAt" = now() + interval '1 second'`),
      );
      const g = await fixture(tx);
      const fresh = await insertAttempt(tx, g);
      await expectDbError(tx, CHECK, /unknownRecordedAt can only be set when the attempt becomes UNKNOWN_COST/, () =>
        upd(tx, fresh, `${COMPLETED}, "unknownRecordedAt" = now()`),
      );
    });
  });

  it("14d. a second (late) response cannot re-settle an attempt that is already reconciled (no double settlement)", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await makeUnknown(tx, f);
      await upd(tx, id, `${COMPLETED}, ${TRUSTED}`);
      await expectDbError(tx, CHECK, /(a change must move the state forward|is terminal and cannot change)/, () =>
        upd(tx, id, `"actualProviderCostMicroUsd" = 999999`),
      );
      await expectDbError(tx, CHECK, /is terminal and cannot change/, () =>
        upd(tx, id, `${FAILED.replace("80000", "999999")}, ${TRUSTED}`),
      );
      expect((await read(tx, id))!.cost).toBe("120000");
    });
  });

  // ===================================================================================== 15. attempt deletion
  it.each([["SEND_AUTHORIZED", ""], ["COMPLETED_KNOWN_COST", COMPLETED], ["UNKNOWN_COST", UNKNOWN]])(
    "15. refuses to DELETE a %s attempt (financial history is retained)",
    async (_s, set) => {
      await inTx(async (tx) => {
        const f = await fixture(tx);
        const id = await insertAttempt(tx, f);
        if (set) await upd(tx, id, set);
        await expectDbError(tx, CHECK, /retained financial history: DELETE is not allowed/, () =>
          tx.$executeRawUnsafe(`DELETE FROM "ProviderExecutionAttempt" WHERE "id" = ${lit(id)}`),
        );
        expect(await attemptCount(tx, id)).toBe(1);
      });
    },
  );

  // ===================================================================================== 16. parents cannot cascade
  it("16a. every foreign key of the attempt table is ON DELETE RESTRICT", async () => {
    const rows = await prisma.$queryRawUnsafe<{ conname: string; del: string; upd: string }[]>(
      `SELECT conname::text AS conname, confdeltype::text AS del, confupdtype::text AS upd FROM pg_constraint
        WHERE conrelid = '"ProviderExecutionAttempt"'::regclass AND contype = 'f' ORDER BY conname`,
    );
    expect(rows.map((r) => r.conname)).toEqual([
      "ProviderExecutionAttempt_jobId_fkey",
      "ProviderExecutionAttempt_userId_fkey",
      "ProviderExecutionAttempt_workspaceId_fkey",
    ]);
    for (const r of rows) expect(r.del, r.conname).toBe("r"); // r = RESTRICT
  });

  it("16b. deleting the job that owns an attempt is refused by the foreign key and the attempt survives", async () => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, FK, /ProviderExecutionAttempt_jobId_fkey/, () =>
        tx.$executeRawUnsafe(`DELETE FROM "GenerationJob" WHERE "id" = ${lit(f.jobId)}`),
      );
      expect(await attemptCount(tx, id)).toBe(1);
    });
  });

  it.each([["Workspace", "wsId"], ["User", "userId"]] as const)(
    "16c. deleting the %s that owns an attempt is refused and cannot cascade the attempt away",
    async (table, key) => {
      await inTx(async (tx) => {
        const f = await fixture(tx);
        const id = await insertAttempt(tx, f);
        // Other RESTRICT foreign keys (course, quote, job) may be reported first; what matters is the refusal.
        await expectDbError(tx, FK, /violates foreign key constraint/, () =>
          tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "id" = ${lit(f[key])}`),
        );
        expect(await attemptCount(tx, id)).toBe(1);
      });
    },
  );

  // ===================================================================================== 17. counter identity
  it("17a. rejects a duplicate spend-counter identity (scope, scopeKey, periodKey)", async () => {
    await inTx(async (tx) => {
      await insCounter(tx, "GLOBAL_DAILY_SPEND", "platform", "2099-01-01");
      await expectDbError(
        tx,
        UNIQUE,
        uniqueViolation(
          "ProviderSpendCounter_scope_scopeKey_periodKey_key",
          'scope, "scopeKey", "periodKey"',
          "GLOBAL_DAILY_SPEND, platform, 2099-01-01",
        ),
        () => insCounter(tx, "GLOBAL_DAILY_SPEND", "platform", "2099-01-01"),
      );
      await insCounter(tx, "USER_DAILY_SPEND", "user-a", "2099-01-01");
      await expectDbError(
        tx,
        UNIQUE,
        uniqueViolation(
          "ProviderSpendCounter_scope_scopeKey_periodKey_key",
          'scope, "scopeKey", "periodKey"',
          "USER_DAILY_SPEND, user-a, 2099-01-01",
        ),
        () => insCounter(tx, "USER_DAILY_SPEND", "user-a", "2099-01-01"),
      );
    });
  });

  it("17b. accepts counters that differ in scope, user or period", async () => {
    await inTx(async (tx) => {
      await insCounter(tx, "GLOBAL_DAILY_SPEND", "platform", "2099-01-01");
      await insCounter(tx, "GLOBAL_DAILY_SPEND", "platform", "2099-01-02");
      await insCounter(tx, "GLOBAL_DAILY_FAILED_COST", "platform", "2099-01-01");
      await insCounter(tx, "USER_DAILY_SPEND", "user-a", "2099-01-01");
      await insCounter(tx, "USER_DAILY_SPEND", "user-b", "2099-01-01");
      await insCounter(tx, "USER_MONTHLY_SPEND", "user-a", "2099-01");
      const n = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "ProviderSpendCounter" WHERE "periodKey" LIKE '2099-%'`);
      expect(n[0]!.n).toBe(6);
    });
  });

  // ===================================================================================== 18. counter amounts
  it.each([
    ["negative reserved", "-1", "0"],
    ["negative settled", "0", "-1"],
  ])("18a. rejects %s amounts", async (_n, reserved, settled) => {
    await inTx(async (tx) => {
      await expectDbError(tx, CHECK, /ProviderSpendCounter_nonnegative/, () =>
        insCounter(tx, "GLOBAL_DAILY_SPEND", "platform", "2099-02-01", reserved, settled),
      );
    });
  });

  it("18b. defaults both amounts to zero and imposes no upper bound (an overrun may exceed any budget)", async () => {
    await inTx(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO "ProviderSpendCounter" ("id","scope","scopeKey","periodKey","updatedAt")
         VALUES ('psc-default', 'GLOBAL_DAILY_SPEND', 'platform', '2099-02-02', now())`,
      );
      const r = await tx.$queryRawUnsafe<{ r: string; s: string }[]>(
        `SELECT "reservedMicroUsd"::text AS r, "settledMicroUsd"::text AS s FROM "ProviderSpendCounter" WHERE "id" = 'psc-default'`,
      );
      expect(r[0]).toEqual({ r: "0", s: "0" });
      await insCounter(tx, "GLOBAL_DAILY_SPEND", "platform", "2099-02-03", "9223372036854775807", "9223372036854775807");
    });
  });

  // ===================================================================================== 19. counter scope / period
  it("19a. accepts every valid scope, key and period combination", async () => {
    await inTx(async (tx) => {
      await insCounter(tx, "GLOBAL_DAILY_SPEND", "platform", "2099-03-01");
      await insCounter(tx, "GLOBAL_DAILY_FAILED_COST", "platform", "2099-03-01");
      await insCounter(tx, "USER_DAILY_SPEND", "cuid123", "2099-03-01");
      await insCounter(tx, "USER_MONTHLY_SPEND", "cuid123", "2099-03");
    });
  });

  it.each([
    ["global scope with a user key", "GLOBAL_DAILY_SPEND", "user-a", "2099-03-01", /ProviderSpendCounter_scope_key/],
    ["global failed-cost scope with a user key", "GLOBAL_DAILY_FAILED_COST", "user-a", "2099-03-01", /ProviderSpendCounter_scope_key/],
    ["user scope keyed 'platform'", "USER_DAILY_SPEND", "platform", "2099-03-01", /ProviderSpendCounter_scope_key/],
    ["monthly user scope keyed 'platform'", "USER_MONTHLY_SPEND", "platform", "2099-03", /ProviderSpendCounter_scope_key/],
    ["a blank user key", "USER_DAILY_SPEND", "   ", "2099-03-01", /ProviderSpendCounter_scope_key/],
    ["a monthly scope with a daily period", "USER_MONTHLY_SPEND", "user-a", "2099-03-01", /ProviderSpendCounter_period_key/],
    ["a daily scope with a monthly period", "USER_DAILY_SPEND", "user-a", "2099-03", /ProviderSpendCounter_period_key/],
    ["a global scope with a monthly period", "GLOBAL_DAILY_SPEND", "platform", "2099-03", /ProviderSpendCounter_period_key/],
    ["month 13", "USER_MONTHLY_SPEND", "user-a", "2099-13", /ProviderSpendCounter_period_key/],
    ["day 32", "GLOBAL_DAILY_SPEND", "platform", "2099-03-32", /ProviderSpendCounter_period_key/],
    ["a malformed period", "GLOBAL_DAILY_SPEND", "platform", "tomorrow", /ProviderSpendCounter_period_key/],
  ])("19b. rejects %s", async (_n, scope, key, period, match) => {
    await inTx(async (tx) => {
      await expectDbError(tx, CHECK, match, () => insCounter(tx, scope, key, period));
    });
  });

  it("19c. rejects a scope that is not in the enum (SQLSTATE 22P02)", async () => {
    await inTx(async (tx) => {
      await expectDbError(tx, BAD_ENUM, /ProviderSpendCounterScope/, () => insCounter(tx, "ALL_TIME", "platform", "2099-03-01"));
    });
  });

  // ===================================================================================== 20. send gate
  it("20a. rejects a duplicate send-gate key", async () => {
    await inTx(async (tx) => {
      const key = `r34c1-test-gate-${randomUUID().slice(0, 8)}`;
      await insGate(tx, key);
      await expectDbError(tx, UNIQUE, uniqueViolation("ProviderSendGate_gateKey_key", '"gateKey"', key), () =>
        insGate(tx, key),
      );
    });
  });

  it.each([["upper-case", "Bad-Key"], ["leading digit", "1gate"], ["whitespace", "bad key"], ["empty", ""]])(
    "20b. rejects a send-gate key that is %s",
    async (_n, key) => {
      await inTx(async (tx) => {
        await expectDbError(tx, CHECK, /ProviderSendGate_key_shape/, () => insGate(tx, key));
      });
    },
  );

  // ===================================================================================== extra insert-time constraints
  it.each([
    ["a non-hex authorization fingerprint", { authorizationFingerprint: lit("z".repeat(64)) }, /fingerprints_hex/],
    ["an upper-case limit-config fingerprint", { limitConfigFingerprint: lit("A".repeat(64)) }, /fingerprints_hex/],
    ["a pricing snapshot that is not a JSON object", { pricingSnapshotJson: `'[]'::jsonb` }, /json_objects/],
    ["a limit config that is a JSON string", { limitConfigJson: `'"x"'::jsonb` }, /json_objects/],
    ["an impossible UTC day", { globalDayKey: lit("2026-13-01"), userDayKey: lit("2026-13-01"), userMonthKey: lit("2026-13") }, /period_keys/],
    ["a user day different from the global day", { userDayKey: lit("2026-11-22") }, /period_keys/],
    ["a month that is not the day's month", { userMonthKey: lit("2026-10") }, /period_keys/],
    ["an in-flight deadline that is not after the send authorization", { inFlightUntil: "'2026-11-23 10:00:00'::timestamp" }, /timestamps_ordered/],
    ["a blank provider", { provider: lit("  ") }, /text_bounds/],
    ["an over-long model name", { model: `repeat('m', 129)` }, /text_bounds/],
  ] as [string, Cols, RegExp][])("21. rejects %s at insert", async (_n, o, match) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      await expectDbError(tx, CHECK, match, () => insertAttempt(tx, f, o));
    });
  });

  // R3-4C.2 (F-3): a SEND_AUTHORIZED row can no longer carry outcome metadata, so the shape checks are exercised at settlement.
  it.each([
    ["an unsafe provider request id", `"providerRequestId" = 'bad id!'`, /request_id_shape/],
    ["a malformed error category", `"errorCategory" = 'Bad Category'`, /error_category_shape/],
    ["an HTTP status below 100", `"httpStatus" = 99`, /http_status_range/],
    ["an HTTP status above 599", `"httpStatus" = 600`, /http_status_range/],
  ] as [string, string, RegExp][])("21b. rejects %s at settlement", async (_n, extra, match) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, match, () =>
        upd(tx, id, `"state" = 'FAILED_KNOWN_COST', "actualProviderCostMicroUsd" = 5, "finishedAt" = now(), ${extra}`),
      );
    });
  });

  it.each([
    ["PROVEN_NOT_SENT with a non-zero cost", `"state" = 'PROVEN_NOT_SENT', "actualProviderCostMicroUsd" = 5, "finishedAt" = now()`, /not_sent_is_zero/],
    ["PROVEN_NOT_SENT with a provider request id", `${NOT_SENT}, "providerRequestId" = 'req_1'`, /not_sent_is_zero/],
    ["token usage on an unknown cost", `${UNKNOWN}, "inputTokens" = 1, "outputTokens" = 1, "cacheCreationInputTokens" = 0, "cacheReadInputTokens" = 0`, /usage_needs_known_cost/],
    ["a negative token count", `"state" = 'COMPLETED_KNOWN_COST', "actualProviderCostMicroUsd" = 1, "finishedAt" = now(), "inputTokens" = 1, "outputTokens" = -1, "cacheCreationInputTokens" = 0, "cacheReadInputTokens" = 0`, /usage_all_or_none/],
    ["finishedAt before the send authorization", `"state" = 'FAILED_KNOWN_COST', "actualProviderCostMicroUsd" = 5, "finishedAt" = "sendAuthorizedAt" - interval '1 second'`, /timestamps_ordered/],
  ])("22. rejects %s", async (_n, set, match) => {
    await inTx(async (tx) => {
      const f = await fixture(tx);
      const id = await insertAttempt(tx, f);
      await expectDbError(tx, CHECK, match, () => upd(tx, id, set));
    });
  });

  // ===================================================================================== residue
  it("23. left no durable rows: attempt, counter and gate counts equal the pre-suite baseline", async () => {
    expect(await counts()).toEqual(baseline);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// URL guard: OFFLINE tests. They need no database, always run, and make no connection.
// A URL that WAS supplied but is rejected fails visibly here instead of silently skipping the PostgreSQL suite.
// ---------------------------------------------------------------------------------------------------------------
if (supplied && !enabled) {
  describe("A4-R3-4C.1 SLIDE_PLAN_DB_TEST_URL guard", () => {
    it("the supplied SLIDE_PLAN_DB_TEST_URL must target a disposable database on a loopback host", () => {
      const reason = guard && !guard.ok ? guard.reason : "unknown";
      throw new Error(`SLIDE_PLAN_DB_TEST_URL was supplied but rejected: ${reason}. No connection was attempted.`);
    });
  });
}

describe("A4-R3-4C.1 database URL guard (offline)", () => {
  it.each([
    "postgresql://u:p@localhost:5432/slideplan_r3_test",
    "postgres://u:p@127.0.0.1:5432/slideplan_r3_test",
    "postgresql://u:p@[::1]:5432/slideplan_r3_test",
    "postgresql://u:p@[::1]:5432/slideplan_r3_test?schema=public",
    "postgresql://u:p@LOCALHOST/scratch",
    "postgresql://u:p@localhost/my-disposable-db",
    "postgresql://u:p@localhost/Test_Run",
  ])("accepts %s", (u) => {
    expect(checkDisposableDbUrl(u).ok).toBe(true);
  });

  it.each([
    ["a non-delimited 'test' substring", "postgresql://u:p@localhost:5432/latest_prod"],
    ["a name containing 'test' inside a word", "postgresql://u:p@localhost:5432/attestation"],
    ["the primary database", "postgresql://u:p@localhost:5432/ai_course_builder"],
    ["a remote host", "postgresql://u:p@db.example.com:5432/slideplan_r3_test"],
    ["a private network address", "postgresql://u:p@10.0.0.5:5432/slideplan_r3_test"],
    ["a look-alike host", "postgresql://u:p@localhost.evil.com:5432/slideplan_r3_test"],
    ["a userinfo trick (host is the part after @)", "postgresql://localhost:5432@db.example.com/slideplan_r3_test"],
    ["a multi-host list", "postgresql://u:p@localhost,db.example.com:5432/slideplan_r3_test"],
    ["a host override parameter", "postgresql://u:p@localhost/slideplan_r3_test?host=db.example.com"],
    ["a hostaddr override parameter", "postgresql://u:p@localhost/slideplan_r3_test?hostaddr=10.0.0.5"],
    ["no database name", "postgresql://u:p@localhost:5432/"],
    ["an extra path segment", "postgresql://u:p@localhost:5432/slideplan_r3_test/extra"],
    ["a non-PostgreSQL protocol", "mysql://u:p@localhost:3306/slideplan_r3_test"],
    ["a malformed URL", "not a url"],
    ["a name with unsafe characters", "postgresql://u:p@localhost/test%3Bdrop"],
  ])("rejects %s", (_n, u) => {
    const r = checkDisposableDbUrl(u);
    expect(r.ok).toBe(false);
  });

  it("never echoes the URL (and so any password) in a rejection reason", () => {
    const r = checkDisposableDbUrl("postgresql://user:s3cr3tpw@db.example.com:5432/prod");
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(/s3cr3tpw|user:|db\.example\.com/);
  });

  it("returns the exact database name so it can be compared after connecting", () => {
    expect(checkDisposableDbUrl("postgresql://u:p@[::1]:5432/slideplan_r3_test")).toEqual({
      ok: true,
      db: "slideplan_r3_test",
    });
  });
});
