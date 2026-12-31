/**
 * R3-4C.6B.1. PERMANENT, reusable, READ-ONLY financial verifier for an ISOLATED test database that ran the slide-plan production suite.
 * It independently reconstructs (a) the customer-credit ledger and balances and (b) the four provider spend counter scopes, and exits nonzero on ANY
 * unexpected mismatch. Customer credits and provider micro-USD are reported separately. See scripts/lib/slidePlanFinancialVerification.ts for the rules.
 *
 * It performs NO writes: one REPEATABLE READ, READ ONLY transaction (asserted with SHOW before any data is read). It is NOT part of the test suite and nothing
 * runs it automatically; it is run by a person against a database the maintainer approved.
 *
 * Required (all three, supplied explicitly; there are no defaults):
 *   env LEDGER_VERIFY_DB_URL        connection URL (never printed). Must pass the existing dedicated-database guard (loopback host, provider_spend_r<N>_test[_suffix]).
 *   --expect-db-name <name>         must equal current_database() AND the name in the URL
 *   --expect-db-oid <oid>           must equal pg_database.oid of that database
 *   --expect-cluster-id <id>        must equal pg_control_system().system_identifier (PostgreSQL cluster identity)
 * Optional:
 *   --opening-available <n>         credits every workspace was seeded with directly (the PG suite seeds 10000000; default 0 = strict)
 *   --allow-unreserved <id,id>      jobs intentionally constructed without a RESERVE entry (each is reported)
 *   --expect-outstanding <id,id>    non-terminal jobs whose reservation is expected to stay outstanding (each is reported)
 *   --fixture-available-adjustment <workspaceId>:<signedInteger>:<reason>
 *                                   repeatable, no default. A declared, workspace-specific, TEST-FIXTURE-ONLY change of the stored AVAILABLE balance that no ledger
 *                                   entry accounts for (e.g. "set availableCredits = 0 after the reservation"). Never inferred. The amount is a non-zero signed
 *                                   integer; the reason may contain ':'; a duplicate workspace, an unknown workspace or a workspace without a balance row is refused.
 *                                   Every declaration is reported individually; all other checks still apply to that workspace.
 *   --no-require-attempts           do not require a provider attempt for SUCCEEDED slide_plan jobs
 *   --json                          print the full machine-readable report
 * Exit codes: 0 = verified, 1 = anomalies found, 2 = refused or failed to run (identity/guard/read-only/other).
 *
 * Usage (Git Bash, from apps/backend):
 *   LEDGER_VERIFY_DB_URL="$SLIDE_PLAN_DB_TEST_URL" npx tsx scripts/verify-slide-plan-financials.ts \
 *     --expect-db-name provider_spend_r3_test_c5_retry3 --expect-db-oid <oid> --expect-cluster-id <system_identifier> --opening-available 10000000
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { checkDedicatedProviderSpendDbUrl } from "../tests/providerSpendDbGuard";
import { parseFixtureAvailableAdjustment, verifyFinancialState, type FixtureAvailableAdjustment, type VerificationInput } from "./lib/slidePlanFinancialVerification";

const MAX_ROWS = 500_000;

function fail(msg: string): never {
  console.error(`verify-slide-plan-financials: ${msg}`);
  process.exit(2);
}
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);
const list = (name: string) => (arg(name) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
/** Every occurrence of a repeatable flag; a flag without a value (end of arguments or another flag) is a hard error, never skipped. */
function repeated(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((v, i) => {
    if (v !== name) return;
    const next = process.argv[i + 1];
    if (next === undefined || next.startsWith("--")) fail(`${name} requires a value`);
    out.push(next);
  });
  return out;
}
const scrub = (text: string, url: string) => text.split(url).join("<url>").replace(/postgres(?:ql)?:\/\/\S+/gi, "<url>");

async function main(): Promise<void> {
  const url = process.env.LEDGER_VERIFY_DB_URL;
  if (!url) fail("LEDGER_VERIFY_DB_URL is not set");
  const expectName = arg("--expect-db-name"), expectOid = arg("--expect-db-oid"), expectCluster = arg("--expect-cluster-id");
  if (!expectName || !expectOid || !expectCluster) fail("--expect-db-name, --expect-db-oid and --expect-cluster-id are all required (no defaults)");
  if (!/^[0-9]+$/.test(expectOid) || !/^[0-9]+$/.test(expectCluster)) fail("--expect-db-oid and --expect-cluster-id must be decimal numbers");
  const g = checkDedicatedProviderSpendDbUrl(url);
  if (!g.ok) fail(`database refused by the dedicated-database guard: ${g.reason}`); // the reason never echoes the URL
  if (g.db !== expectName) fail("the database named in the URL is not the expected database");
  const opening = arg("--opening-available");
  if (opening !== undefined && !/^[0-9]+$/.test(opening)) fail("--opening-available must be a non-negative integer");

  const adjustments: FixtureAvailableAdjustment[] = [];
  for (const raw of repeated("--fixture-available-adjustment")) {
    try { adjustments.push(parseFixtureAvailableAdjustment(raw)); } catch (e) { fail(e instanceof Error ? e.message : "malformed --fixture-available-adjustment"); }
  }
  if (new Set(adjustments.map((a) => a.workspaceId)).size !== adjustments.length) fail("--fixture-available-adjustment: a workspace is declared more than once");

  const db = new PrismaClient({ datasources: { db: { url } }, log: [] });
  try {
    const report = await db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const ro = await tx.$queryRawUnsafe<{ transaction_read_only: string; transaction_isolation: string }[]>("SELECT current_setting('transaction_read_only') AS transaction_read_only, current_setting('transaction_isolation') AS transaction_isolation");
        if (ro[0]?.transaction_read_only !== "on" || ro[0]?.transaction_isolation !== "repeatable read") throw new Error("the verification transaction is not READ ONLY / REPEATABLE READ");
        const id = await tx.$queryRawUnsafe<{ name: string; oid: string; cluster: string }[]>(
          `SELECT current_database() AS name, (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid, (SELECT system_identifier::text FROM pg_control_system()) AS cluster`,
        );
        const who = id[0];
        if (!who || who.name !== expectName) throw new Error("database name mismatch (the connected database is not the expected one)");
        if (who.oid !== expectOid) throw new Error("database OID mismatch");
        if (who.cluster !== expectCluster) throw new Error("PostgreSQL cluster identity mismatch");

        const counts = await tx.$queryRawUnsafe<{ t: string; n: number }[]>(
          `SELECT 'ledger' AS t, count(*)::int AS n FROM "CreditLedgerEntry" UNION ALL SELECT 'jobs', count(*)::int FROM "GenerationJob" UNION ALL SELECT 'attempts', count(*)::int FROM "ProviderExecutionAttempt" UNION ALL SELECT 'counters', count(*)::int FROM "ProviderSpendCounter"`,
        );
        for (const c of counts) if (c.n > MAX_ROWS) throw new Error(`refusing to load ${c.n} ${c.t} rows (limit ${MAX_ROWS}); this verifier is for isolated test databases`);

        const num = (v: unknown): number | null => (typeof v === "string" && /^[0-9]+$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null);
        const workspaces = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT "id" FROM "Workspace"`);
        const ledger = await tx.$queryRawUnsafe<{ id: string; workspaceId: string; type: string; amount: number; jobId: string | null; quoteId: string | null }[]>(
          `SELECT "id", "workspaceId", "type"::text AS "type", "amount", "jobId", "quoteId" FROM "CreditLedgerEntry"`,
        );
        const balances = await tx.$queryRawUnsafe<{ workspaceId: string; availableCredits: number; reservedCredits: number }[]>(`SELECT "workspaceId", "availableCredits", "reservedCredits" FROM "WorkspaceCreditBalance"`);
        const jobsRaw = await tx.$queryRawUnsafe<
          { id: string; stage: string; status: string; quoteId: string; actualCreditsUsed: number | null; userId: string; courseWorkspaceId: string; quoteWorkspaceId: string; quoteEstimatedCredits: number; sres: string | null; sppm: string | null; sper: string | null; plans: number }[]
        >(`SELECT j."id", j."stage", j."status"::text AS "status", j."quoteId", j."actualCreditsUsed", j."userId",
                  c."workspaceId" AS "courseWorkspaceId", q."workspaceId" AS "quoteWorkspaceId", q."estimatedCredits" AS "quoteEstimatedCredits",
                  (j."inputSnapshot"->'ceiling'->>'reservedCredits') AS "sres",
                  (j."inputSnapshot"->'ceiling'->>'targetGrossMarginPpm') AS "sppm",
                  (j."inputSnapshot"->'ceiling'->>'microUsdPerCredit') AS "sper",
                  (SELECT count(*)::int FROM "SlidePlanVersion" s WHERE s."generationJobId" = j."id") AS "plans"
             FROM "GenerationJob" j JOIN "Course" c ON c."id" = j."courseId" JOIN "GenerationQuote" q ON q."id" = j."quoteId"`);
        const attempts = await tx.$queryRawUnsafe<
          { id: string; jobId: string; workspaceId: string; userId: string; state: string; ceil: bigint; cost: bigint | null; globalDayKey: string; userDayKey: string; userMonthKey: string }[]
        >(`SELECT "id", "jobId", "workspaceId", "userId", "state"::text AS "state", "estimatedCeilingMicroUsd" AS "ceil", "actualProviderCostMicroUsd" AS "cost", "globalDayKey", "userDayKey", "userMonthKey" FROM "ProviderExecutionAttempt"`);
        const counters = await tx.$queryRawUnsafe<{ scope: string; scopeKey: string; periodKey: string; r: bigint; s: bigint }[]>(
          `SELECT "scope"::text AS "scope", "scopeKey", "periodKey", "reservedMicroUsd" AS "r", "settledMicroUsd" AS "s" FROM "ProviderSpendCounter"`,
        );
        const input: VerificationInput = {
          workspaceIds: workspaces.map((w) => w.id),
          ledger, balances,
          jobs: jobsRaw.map((j) => ({
            id: j.id, stage: j.stage, status: j.status, quoteId: j.quoteId, actualCreditsUsed: j.actualCreditsUsed, userId: j.userId,
            courseWorkspaceId: j.courseWorkspaceId, quoteWorkspaceId: j.quoteWorkspaceId, quoteEstimatedCredits: j.quoteEstimatedCredits,
            snapshotReservedCredits: num(j.sres), snapshotPpm: num(j.sppm), snapshotMicroUsdPerCredit: num(j.sper), publishedPlanCount: j.plans,
          })),
          attempts: attempts.map((a) => ({ id: a.id, jobId: a.jobId, workspaceId: a.workspaceId, userId: a.userId, state: a.state, ceilingMicroUsd: a.ceil, costMicroUsd: a.cost, globalDayKey: a.globalDayKey, userDayKey: a.userDayKey, userMonthKey: a.userMonthKey })),
          counters: counters.map((c) => ({ scope: c.scope, scopeKey: c.scopeKey, periodKey: c.periodKey, reservedMicroUsd: c.r, settledMicroUsd: c.s })),
        };
        return verifyFinancialState(input, {
          ...(opening !== undefined ? { openingAvailableCredits: Number(opening) } : {}),
          fixtureAvailableAdjustments: adjustments,
          allowUnreservedJobIds: list("--allow-unreserved"),
          expectOutstandingJobIds: list("--expect-outstanding"),
          requireAttemptsForSuccess: !flag("--no-require-attempts"),
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 120_000, maxWait: 10_000 },
    );
    console.log(`verify-slide-plan-financials: ${report.ok ? "VERIFIED" : "ANOMALIES FOUND"}`);
    console.log(`  database: ${expectName} (identity confirmed: name, OID, cluster)  read-only repeatable-read snapshot`);
    console.log(`  scanned: ${JSON.stringify(report.stats)}`);
    console.log(`  anomalies: ${report.anomalyCount} ${JSON.stringify(report.anomalyCountsByCode)}`);
    for (const e of report.exceptions) console.log(`  exception [${e.kind}] ${e.subject}: ${e.detail}`);
    for (const a of report.anomalies) console.log(`  ANOMALY [${a.section}] ${a.code} ${a.subject}: ${a.detail}`);
    if (flag("--json")) console.log(JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    console.error(`verify-slide-plan-financials: failed to run: ${scrub(e instanceof Error ? e.message : String(e), url)}`);
    process.exitCode = 2;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}

void main();
