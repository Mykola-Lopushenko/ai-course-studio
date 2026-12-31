import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FINAL_ATTEMPTS_SQL, FINAL_COUNTERS_SQL, FINAL_EXPECTED_COUNTERS_SQL, FINAL_GATES_SQL, toAttemptRows, toCounterRows, verifyStrictPostServiceIntegrity,
} from "./helpers/providerSpendFinalIntegrity";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";

/**
 * A4-R3-4C.3.4 (PG-3). READ-ONLY final financial integrity verification of a provider-spend test database AFTER the service suite.
 * Run it ONLY against the same dedicated database the service suite just used (provider_spend_r<N>_test[_suffix]):
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://...@[::1]:5432/provider_spend_r3_test_a2  npx vitest run tests/providerSpend.finalIntegrity.postgres.integration.test.ts
 * STRICT (D-C3.14): fails on an empty database, a missing/duplicate/incorrect gate, or missing workload evidence. Persisted evidence is NOT proof that
 * the service suite passed: run this only after that suite exited 0 with all 35 scenarios passed (see the runbook).
 * It issues SELECT statements only, inside one `REPEATABLE READ, READ ONLY` transaction; it never repairs, deletes or disables anything.
 * It has NO import path to src/ (the reconstruction is independent of production accounting). Absent URL: skipped. Unsafe URL: visible failure.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("A4-R3-4C.3.4 final integrity", setup);

describe.skipIf(!setup.enabled)("A4-R3-4C.3.4 final financial integrity (read-only, independent reconstruction)", () => {
  let db: PrismaClient | undefined;
  let snapshot: { attempts: ReturnType<typeof toAttemptRows>; counters: ReturnType<typeof toCounterRows>; sqlExpected: ReturnType<typeof toCounterRows>; gates: { gateKey: string }[] } | undefined;

  beforeAll(async () => {
    db = newSessionClient(setup.url!);
    await assertConnectedToExpectedDb(db, new URL(setup.url!).pathname.slice(1)); // identity before ANY read
    snapshot = await db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const attempts = toAttemptRows(await tx.$queryRawUnsafe(FINAL_ATTEMPTS_SQL));
        const counters = toCounterRows(await tx.$queryRawUnsafe(FINAL_COUNTERS_SQL));
        const sqlExpected = toCounterRows(await tx.$queryRawUnsafe(FINAL_EXPECTED_COUNTERS_SQL));
        const gates = await tx.$queryRawUnsafe<{ gateKey: string }[]>(FINAL_GATES_SQL);
        return { attempts, counters, sqlExpected, gates };
      },
      { isolationLevel: "RepeatableRead", timeout: 60_000 },
    );
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it("the database holds durable attempts to verify (strict D-C3.14: an empty or uninitialised database must FAIL here)", () => {
    expect(snapshot!.attempts.length).toBeGreaterThan(0);
  });
  it("counters match an independent BigInt reconstruction over ALL periods, and the SQL aggregate agrees with both; no unresolved SEND_AUTHORIZED; fixed gate identity", () => {
    const r = verifyStrictPostServiceIntegrity(snapshot!);
    expect(r.findings, JSON.stringify(r.findings, null, 1)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.periodsCovered).toBeGreaterThan(0);
  });
  it("INFORMATIONAL: UNKNOWN_COST attempts remain as reserved exposure by design (never settled or released by this check)", () => {
    const n = snapshot!.attempts.filter((a) => a.state === "UNKNOWN_COST").length;
    expect(n).toBeGreaterThanOrEqual(0);
    console.info(`[A4-R3-4C.3.4] attempts=${snapshot!.attempts.length} unknownCostAttempts=${n} counters=${snapshot!.counters.length}`);
  });
});
