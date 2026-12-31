/**
 * R3-4C.6B.1. PURE, offline verification of the customer-credit ledger and the provider spend counters (no database access here).
 *
 * Purpose: a PERMANENT, reusable, READ-ONLY verification utility for an ISOLATED test database (the CLI is scripts/verify-slide-plan-financials.ts). It never
 * calls the production billing or provider spend code: every rule below is re-derived independently from the durable rows and the writers' documented
 * behavior (billing.service.ts, providerSpend.accounting.ts), so that it can disagree with them.
 *
 * Customer CREDITS (CreditLedgerEntry, WorkspaceCreditBalance) and provider MICRO-USD (ProviderExecutionAttempt, ProviderSpendCounter) are kept in separate
 * sections and are never summed or compared in one unit. The only cross-check is the documented conversion of a job's durable provider cost into the credit
 * charge under the job's FROZEN snapshot (exact BigInt integers).
 *
 * Ledger semantics (verified against billing.service.ts; the ONLY ledger writers are grantCredits, recordReserveEntry, reconcileJobSuccess, releaseFullReservation):
 *   GRANT   amount > 0, no job:   available += amount
 *   RESERVE amount > 0, one job:  available -= amount, reserved += amount        (conditional UPDATE guarded by available >= amount)
 *   CHARGE  amount >= 0, one job: reserved is consumed together with the job's RELEASE (see below); CHARGE alone never changes `available`
 *   RELEASE amount > 0, one job:  available += amount                            (reconcileJobSuccess writes it only when > 0; releaseFullReservation writes the whole reservation)
 *   reserved -= (CHARGE + RELEASE) of the job, i.e. reserved = sum(RESERVE) - sum(CHARGE) - sum(RELEASE)
 * REFUND, ADJUSTMENT and EXPIRATION exist in the enum but have NO writer: their accounting treatment is not established, so ANY occurrence is an anomaly
 * (UNSUPPORTED_LEDGER_TYPE). They are never silently ignored and never given an invented meaning.
 */

export type LedgerType = "GRANT" | "RESERVE" | "CHARGE" | "RELEASE" | "REFUND" | "ADJUSTMENT" | "EXPIRATION";
export type JobStatus = "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "FAILED_VALIDATION" | "PAUSED_FOR_CREDITS" | "CANCEL_REQUESTED" | "CANCELLED" | "OPERATOR_HOLD";
export type AttemptState = "SEND_AUTHORIZED" | "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST" | "UNKNOWN_COST" | "PROVEN_NOT_SENT";
export type CounterScope = "GLOBAL_DAILY_SPEND" | "USER_DAILY_SPEND" | "USER_MONTHLY_SPEND" | "GLOBAL_DAILY_FAILED_COST";

export interface LedgerRow { id: string; workspaceId: string; type: string; amount: number; jobId: string | null; quoteId: string | null }
export interface BalanceRow { workspaceId: string; availableCredits: number; reservedCredits: number }
export interface JobRow {
  id: string; stage: string; status: string; quoteId: string; actualCreditsUsed: number | null;
  courseWorkspaceId: string; quoteWorkspaceId: string; quoteEstimatedCredits: number; userId: string;
  /** From the frozen inputSnapshot.ceiling (slide_plan jobs); null when the job has no such snapshot. */
  snapshotReservedCredits: number | null; snapshotPpm: number | null; snapshotMicroUsdPerCredit: number | null;
  publishedPlanCount: number;
}
export interface AttemptRow {
  id: string; jobId: string; workspaceId: string; userId: string; state: string;
  ceilingMicroUsd: bigint; costMicroUsd: bigint | null; globalDayKey: string; userDayKey: string; userMonthKey: string;
}
export interface CounterRow { scope: string; scopeKey: string; periodKey: string; reservedMicroUsd: bigint; settledMicroUsd: bigint }

/** A declared, workspace-specific, TEST-FIXTURE-ONLY change of the stored available balance that no ledger entry accounts for (e.g. a suite that sets the balance directly). Never a production ledger event. */
export interface FixtureAvailableAdjustment { workspaceId: string; deltaCredits: number; reason: string }

export interface VerificationOptions {
  /** Credits every workspace was seeded with directly in WorkspaceCreditBalance WITHOUT a GRANT entry (the PG suite seeds 10,000,000). Default 0 = strict. Reported as an explicit exception. */
  openingAvailableCredits?: number;
  /**
   * Explicit, workspace-specific fixture adjustments of the AVAILABLE balance (signed, non-zero safe integers). None by default (strict). Never inferred from an observed
   * mismatch. Each is reported individually. Reserved-balance reconstruction and every ledger, job, publication and provider check are unaffected.
   */
  fixtureAvailableAdjustments?: readonly FixtureAvailableAdjustment[];
  /** Jobs that are intentionally constructed without a RESERVE entry. Each is reported individually. */
  allowUnreservedJobIds?: readonly string[];
  /** Non-terminal jobs whose reservation is expected to remain outstanding (reported individually). Any other outstanding non-terminal job is an anomaly. */
  expectOutstandingJobIds?: readonly string[];
  /** Require, for slide_plan jobs, the provider attempt the production path must have created for SUCCEEDED jobs. Default true. */
  requireAttemptsForSuccess?: boolean;
}

export interface VerificationInput {
  workspaceIds: readonly string[];
  ledger: readonly LedgerRow[];
  balances: readonly BalanceRow[];
  jobs: readonly JobRow[];
  attempts: readonly AttemptRow[];
  counters: readonly CounterRow[];
}

export interface Anomaly { code: string; section: "customer-workspace" | "customer-job" | "provider" | "cross"; subject: string; detail: string }
export interface ExceptionNote { kind: string; subject: string; detail: string }
export interface VerificationReport {
  ok: boolean;
  anomalyCount: number;
  anomalyCountsByCode: Record<string, number>;
  anomalies: Anomaly[];
  exceptions: ExceptionNote[];
  stats: { workspaces: number; ledgerEntries: number; balances: number; jobs: number; attempts: number; counters: number; expectedProviderCounters: number };
}

const TERMINAL_FAIL = new Set(["FAILED", "FAILED_VALIDATION", "CANCELLED"]);
// Fix2C: OPERATOR_HOLD is NOT terminal: its reservation is intentionally still outstanding (no CHARGE, no RELEASE) until an operator resolution, so it must be DECLARED via expectOutstandingJobIds like any other
// unsettled job instead of being reported as an unknown status or as a settled failure.
const NONTERMINAL = new Set(["QUEUED", "RUNNING", "PAUSED_FOR_CREDITS", "CANCEL_REQUESTED", "OPERATOR_HOLD"]);
const SUPPORTED = new Set(["GRANT", "RESERVE", "CHARGE", "RELEASE"]);
const UNSUPPORTED = new Set(["REFUND", "ADJUSTMENT", "EXPIRATION"]);
const MILLION = 1_000_000n;

/** Independent exact conversion: credits = ceil(cost x 1e6 / ((1e6 - ppm) x microUsdPerCredit)); zero cost = zero; capped at the reservation. (floor-then-adjust, not the production formulation.) */
export function expectedChargeCredits(cost: bigint, ppm: number, perCredit: number, reserved: number): bigint | null {
  if (cost < 0n || !Number.isSafeInteger(ppm) || ppm < 0 || ppm >= 1_000_000 || !Number.isSafeInteger(perCredit) || perCredit < 1 || !Number.isSafeInteger(reserved) || reserved < 1) return null;
  if (cost === 0n) return 0n;
  const num = cost * MILLION; const den = (MILLION - BigInt(ppm)) * BigInt(perCredit);
  let c = num / den; if (c * den < num) c += 1n;
  const cap = BigInt(reserved);
  return c > cap ? cap : c;
}

/**
 * Parses one CLI declaration `<workspaceId>:<signedInteger>:<reason>` (the reason may itself contain ':'). Strict: every part is required, the amount is a
 * plain signed decimal integer (no fraction, exponent, sign-less zero, leading '+', or unsafe magnitude) and is not zero. Throws RangeError otherwise.
 */
export function parseFixtureAvailableAdjustment(raw: unknown): FixtureAvailableAdjustment {
  if (typeof raw !== "string" || raw.length === 0) throw new RangeError("fixture adjustment: the declaration is missing");
  const first = raw.indexOf(":");
  if (first < 0) throw new RangeError("fixture adjustment: expected <workspaceId>:<signedInteger>:<reason>");
  const second = raw.indexOf(":", first + 1);
  if (second < 0) throw new RangeError("fixture adjustment: the reason is missing (expected <workspaceId>:<signedInteger>:<reason>)");
  const workspaceId = raw.slice(0, first), amount = raw.slice(first + 1, second), reason = raw.slice(second + 1);
  if (workspaceId.trim() === "") throw new RangeError("fixture adjustment: the workspace id is missing");
  if (amount === "") throw new RangeError("fixture adjustment: the amount is missing");
  if (!/^-?[1-9][0-9]*$/.test(amount)) throw new RangeError("fixture adjustment: the amount must be a non-zero signed decimal integer");
  const n = Number(amount);
  if (!Number.isSafeInteger(n) || BigInt(amount) !== BigInt(n)) throw new RangeError("fixture adjustment: the amount is not a safe integer");
  if (reason.trim() === "") throw new RangeError("fixture adjustment: the reason is missing");
  return { workspaceId, deltaCredits: n, reason };
}

export function verifyFinancialState(input: VerificationInput, opts: VerificationOptions = {}): VerificationReport {
  const anomalies: Anomaly[] = [];
  const exceptions: ExceptionNote[] = [];
  const add = (code: string, section: Anomaly["section"], subject: string, detail: string) => anomalies.push({ code, section, subject, detail });
  const opening = opts.openingAvailableCredits ?? 0;
  if (!Number.isSafeInteger(opening) || opening < 0) throw new RangeError("openingAvailableCredits must be a non-negative safe integer");
  const allowUnreserved = new Set(opts.allowUnreservedJobIds ?? []);
  const expectOutstanding = new Set(opts.expectOutstandingJobIds ?? []);
  const requireAttempts = opts.requireAttemptsForSuccess !== false;
  if (opening > 0) exceptions.push({ kind: "OPENING_BALANCE", subject: "all workspaces", detail: `every workspace is assumed seeded with ${opening} available credits without a GRANT entry (fixture seeding)` });

  const wsIds = new Set(input.workspaceIds);
  // Declared fixture adjustments: validated strictly and BEFORE any reconstruction. Nothing here is inferred, defaulted or derived from observed balances.
  const adjByWs = new Map<string, FixtureAvailableAdjustment>();
  for (const a of opts.fixtureAvailableAdjustments ?? []) {
    if (typeof a?.workspaceId !== "string" || a.workspaceId.trim() === "") throw new RangeError("fixture adjustment: empty workspace id");
    if (typeof a.reason !== "string" || a.reason.trim() === "") throw new RangeError(`fixture adjustment for ${a.workspaceId}: empty reason`);
    if (typeof a.deltaCredits !== "number" || !Number.isSafeInteger(a.deltaCredits) || a.deltaCredits === 0) throw new RangeError(`fixture adjustment for ${a.workspaceId}: the amount must be a non-zero safe integer`);
    if (adjByWs.has(a.workspaceId)) throw new RangeError(`fixture adjustment for ${a.workspaceId}: declared more than once`);
    if (!wsIds.has(a.workspaceId)) throw new RangeError(`fixture adjustment for ${a.workspaceId}: unknown workspace`);
    if (!input.balances.some((b) => b.workspaceId === a.workspaceId)) throw new RangeError(`fixture adjustment for ${a.workspaceId}: the workspace has no balance record`);
    adjByWs.set(a.workspaceId, a);
    exceptions.push({ kind: "FIXTURE_AVAILABLE_ADJUSTMENT", subject: a.workspaceId, detail: `${a.deltaCredits > 0 ? "+" : ""}${a.deltaCredits} available credits (test-fixture only, not a ledger event): ${a.reason}` });
  }
  const jobsById = new Map(input.jobs.map((j) => [j.id, j]));
  const attemptByJob = new Map<string, AttemptRow>();
  for (const a of input.attempts) {
    if (attemptByJob.has(a.jobId)) add("DUPLICATE_ATTEMPT", "provider", a.jobId, "more than one provider attempt for one job");
    attemptByJob.set(a.jobId, a);
  }

  // ---------------------------------------------------------------- customer ledger: row-level checks
  const byJob = new Map<string, LedgerRow[]>();
  const byWs = new Map<string, LedgerRow[]>();
  for (const l of input.ledger) {
    if (UNSUPPORTED.has(l.type)) add("UNSUPPORTED_LEDGER_TYPE", "customer-workspace", l.id, `${l.type} has no implemented writer; its accounting is not established (workspace ${l.workspaceId}, amount ${l.amount})`);
    else if (!SUPPORTED.has(l.type)) add("UNKNOWN_LEDGER_TYPE", "customer-workspace", l.id, `unrecognized type ${String(l.type)}`);
    if (!Number.isSafeInteger(l.amount)) add("NON_INTEGER_AMOUNT", "customer-workspace", l.id, `amount ${String(l.amount)}`);
    else if (l.amount < 0) add("NEGATIVE_AMOUNT", "customer-workspace", l.id, `${l.type} amount ${l.amount} is negative`);
    else if (l.amount === 0 && (l.type === "GRANT" || l.type === "RESERVE" || l.type === "RELEASE")) add("ZERO_AMOUNT_NOT_ALLOWED", "customer-workspace", l.id, `${l.type} of zero is never written by the implemented writers`);
    if (!wsIds.has(l.workspaceId)) add("LEDGER_WORKSPACE_UNKNOWN", "customer-workspace", l.id, `workspace ${l.workspaceId} does not exist`);
    if (l.type === "GRANT" && l.jobId !== null) add("GRANT_WITH_JOB", "customer-workspace", l.id, "a GRANT must not reference a job");
    if ((l.type === "RESERVE" || l.type === "CHARGE" || l.type === "RELEASE") && l.jobId === null) add("JOB_ENTRY_WITHOUT_JOB", "customer-workspace", l.id, `${l.type} without a job`);
    (byWs.get(l.workspaceId) ?? byWs.set(l.workspaceId, []).get(l.workspaceId)!).push(l);
    if (l.jobId !== null) (byJob.get(l.jobId) ?? byJob.set(l.jobId, []).get(l.jobId)!).push(l);
  }

  // ---------------------------------------------------------------- workspace level (exact integer replay of the supported types)
  const balByWs = new Map<string, BalanceRow>();
  for (const b of input.balances) {
    if (balByWs.has(b.workspaceId)) add("DUPLICATE_BALANCE", "customer-workspace", b.workspaceId, "more than one balance row");
    balByWs.set(b.workspaceId, b);
    if (!wsIds.has(b.workspaceId)) add("BALANCE_WORKSPACE_UNKNOWN", "customer-workspace", b.workspaceId, "balance row for an unknown workspace");
    if (!Number.isSafeInteger(b.availableCredits) || !Number.isSafeInteger(b.reservedCredits)) add("NON_INTEGER_BALANCE", "customer-workspace", b.workspaceId, `${String(b.availableCredits)} / ${String(b.reservedCredits)}`);
    if (b.availableCredits < 0) add("NEGATIVE_STORED_AVAILABLE", "customer-workspace", b.workspaceId, String(b.availableCredits));
    if (b.reservedCredits < 0) add("NEGATIVE_STORED_RESERVED", "customer-workspace", b.workspaceId, String(b.reservedCredits));
  }
  const allWs = new Set<string>([...wsIds, ...byWs.keys(), ...balByWs.keys()]);
  for (const ws of [...allWs].sort()) {
    const rows = byWs.get(ws) ?? [];
    const bal = balByWs.get(ws);
    let grant = 0n, reserve = 0n, charge = 0n, release = 0n;
    for (const l of rows) {
      const a = BigInt(Number.isSafeInteger(l.amount) ? l.amount : 0);
      if (l.type === "GRANT") grant += a; else if (l.type === "RESERVE") reserve += a; else if (l.type === "CHARGE") charge += a; else if (l.type === "RELEASE") release += a;
    }
    const adj = BigInt(adjByWs.get(ws)?.deltaCredits ?? 0);
    const repAvail = BigInt(opening) + grant + release - reserve + adj;
    const repReserved = reserve - charge - release;
    if (rows.length > 0 && !bal) { add("MISSING_BALANCE", "customer-workspace", ws, `${rows.length} ledger entries but no WorkspaceCreditBalance row`); continue; }
    if (!bal) continue;
    if (rows.length === 0 && (BigInt(bal.availableCredits) !== BigInt(opening) + adj || bal.reservedCredits !== 0)) add("BALANCE_WITHOUT_HISTORY", "customer-workspace", ws, `balance ${bal.availableCredits}/${bal.reservedCredits} has no ledger history (only the declared opening balance ${opening}/0 is supported)`);
    if (rows.length === 0 && bal.availableCredits === 0 && bal.reservedCredits === 0 && opening === 0 && adj === 0n) continue;
    if (BigInt(bal.availableCredits) !== repAvail) add("AVAILABLE_MISMATCH", "customer-workspace", ws, `stored ${bal.availableCredits}, reconstructed ${repAvail} (opening ${opening} + GRANT ${grant} + RELEASE ${release} - RESERVE ${reserve}${adj !== 0n ? ` + declared fixture adjustment ${adj}` : ""})`);
    if (BigInt(bal.reservedCredits) !== repReserved) add("RESERVED_MISMATCH", "customer-workspace", ws, `stored ${bal.reservedCredits}, reconstructed ${repReserved} (RESERVE ${reserve} - CHARGE ${charge} - RELEASE ${release})`);
    if (repAvail < 0n) add("NEGATIVE_RECONSTRUCTED_AVAILABLE", "customer-workspace", ws, repAvail.toString());
    if (repReserved < 0n) add("NEGATIVE_RECONSTRUCTED_RESERVED", "customer-workspace", ws, repReserved.toString());
  }

  // ---------------------------------------------------------------- job level
  for (const jobId of byJob.keys()) if (!jobsById.has(jobId)) add("LEDGER_JOB_UNKNOWN", "customer-job", jobId, "ledger entries reference a job that does not exist");
  for (const j of [...input.jobs].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const rows = byJob.get(j.id) ?? [];
    const of = (t: string) => rows.filter((r) => r.type === t);
    const reserves = of("RESERVE"), charges = of("CHARGE"), releases = of("RELEASE");
    const sum = (xs: LedgerRow[]) => xs.reduce((a, r) => a + BigInt(Number.isSafeInteger(r.amount) ? r.amount : 0), 0n);
    const sub = `${j.id} (${j.stage}, ${j.status})`;
    if (j.courseWorkspaceId !== j.quoteWorkspaceId) add("JOB_QUOTE_WORKSPACE_MISMATCH", "customer-job", sub, `course workspace ${j.courseWorkspaceId} vs quote workspace ${j.quoteWorkspaceId}`);
    for (const r of rows) {
      if (r.workspaceId !== j.courseWorkspaceId) add("CROSS_WORKSPACE_ENTRY", "customer-job", sub, `entry ${r.id} (${r.type}) belongs to workspace ${r.workspaceId}, the job to ${j.courseWorkspaceId}`);
      if (r.quoteId !== j.quoteId) add("ENTRY_QUOTE_MISMATCH", "customer-job", sub, `entry ${r.id} (${r.type}) quote ${String(r.quoteId)} vs job quote ${j.quoteId}`);
    }
    if (j.snapshotReservedCredits !== null && j.snapshotReservedCredits !== j.quoteEstimatedCredits) add("SNAPSHOT_QUOTE_MISMATCH", "customer-job", sub, `snapshot reservation ${j.snapshotReservedCredits} vs quote ${j.quoteEstimatedCredits}`);
    // reservation
    if (reserves.length === 0) {
      if (allowUnreserved.has(j.id)) { exceptions.push({ kind: "UNRESERVED_JOB_ALLOWED", subject: sub, detail: "intentionally constructed without a RESERVE entry" }); if (rows.length > 0) add("UNRESERVED_JOB_HAS_ENTRIES", "customer-job", sub, `${rows.length} entries on a job declared unreserved`); continue; }
      add("MISSING_RESERVATION", "customer-job", sub, `no RESERVE entry (quote ${j.quoteEstimatedCredits})`);
      continue;
    }
    if (reserves.length > 1) add("DUPLICATE_RESERVE", "customer-job", sub, `${reserves.length} RESERVE entries`);
    const reserved = sum(reserves);
    if (reserved !== BigInt(j.quoteEstimatedCredits)) add("RESERVE_AMOUNT_MISMATCH", "customer-job", sub, `RESERVE ${reserved} vs quote ${j.quoteEstimatedCredits}`);
    if (charges.length > 1) add("DUPLICATE_CHARGE", "customer-job", sub, `${charges.length} CHARGE entries`);
    if (releases.length > 1) add("DUPLICATE_RELEASE", "customer-job", sub, `${releases.length} RELEASE entries`);
    const charged = sum(charges), released = sum(releases);
    if (charged > reserved) add("CHARGE_ABOVE_RESERVATION", "customer-job", sub, `CHARGE ${charged} > RESERVE ${reserved}`);
    if (charged + released > reserved) add("OVER_SETTLED", "customer-job", sub, `CHARGE ${charged} + RELEASE ${released} > RESERVE ${reserved}`);
    const remaining = reserved - charged - released;
    const attempt = attemptByJob.get(j.id);
    const planStage = j.stage === "slide_plan";
    if (j.status === "SUCCEEDED") {
      if (charges.length !== 1) add("SUCCESS_CHARGE_COUNT", "customer-job", sub, `expected exactly one CHARGE, found ${charges.length}`);
      if (remaining !== 0n) add("SUCCESS_RESERVATION_NOT_RECONCILED", "customer-job", sub, `remaining ${remaining} (RESERVE ${reserved}, CHARGE ${charged}, RELEASE ${released})`);
      if (charged < reserved && released === 0n) add("SUCCESS_MISSING_RELEASE", "customer-job", sub, `CHARGE ${charged} < RESERVE ${reserved} but no RELEASE`);
      if (charged === reserved && releases.length > 0) add("SUCCESS_ZERO_RELEASE_ROW", "customer-job", sub, "a RELEASE exists although the whole reservation was charged");
      if (j.actualCreditsUsed === null || BigInt(j.actualCreditsUsed) !== charged) add("ACTUAL_CREDITS_MISMATCH", "customer-job", sub, `actualCreditsUsed ${String(j.actualCreditsUsed)} vs CHARGE ${charged}`);
      if (planStage) {
        if (j.publishedPlanCount !== 1) add("PUBLISHED_PLAN_COUNT", "customer-job", sub, `expected 1 published slide plan, found ${j.publishedPlanCount}`);
        if (!attempt) { if (requireAttempts) add("SUCCESS_WITHOUT_PROVIDER_ATTEMPT", "cross", sub, "a SUCCEEDED slide_plan job has no provider attempt"); }
        else if (attempt.state !== "COMPLETED_KNOWN_COST") add("SUCCESS_ATTEMPT_STATE", "cross", sub, `attempt state ${attempt.state}`);
        // independent re-derivation of the charge from the durable provider cost under the FROZEN snapshot
        if (attempt && attempt.costMicroUsd !== null && j.snapshotPpm !== null && j.snapshotMicroUsdPerCredit !== null && j.snapshotReservedCredits !== null) {
          const want = expectedChargeCredits(attempt.costMicroUsd, j.snapshotPpm, j.snapshotMicroUsdPerCredit, j.snapshotReservedCredits);
          if (want === null) add("CHARGE_NOT_RECOMPUTABLE", "cross", sub, "the frozen snapshot values or the cost are invalid");
          else if (want !== charged) add("CHARGE_MISMATCH_VS_PROVIDER_COST", "cross", sub, `CHARGE ${charged}, independent recomputation ${want} (cost ${attempt.costMicroUsd} uUSD, ppm ${j.snapshotPpm}, ${j.snapshotMicroUsdPerCredit} uUSD/credit, reservation ${j.snapshotReservedCredits})`);
        } else if (attempt && planStage) add("CHARGE_NOT_RECOMPUTABLE", "cross", sub, "missing provider cost or frozen snapshot values");
      }
    } else if (TERMINAL_FAIL.has(j.status)) {
      if (charges.length > 0 || charged > 0n) add("FAILED_JOB_CHARGED", "customer-job", sub, `CHARGE ${charged} on a ${j.status} job (failures are never charged)`);
      if (charges.length > 0 && charged === 0n) add("FAILED_JOB_HAS_CHARGE_ROW", "customer-job", sub, "a (zero) CHARGE row exists on a failed job");
      if (releases.length !== 1 || released !== reserved) add("FAILED_RESERVATION_NOT_RELEASED", "customer-job", sub, `expected one RELEASE of ${reserved}, found ${releases.length} summing ${released}`);
      if (j.actualCreditsUsed !== null && j.actualCreditsUsed !== 0) add("FAILED_JOB_ACTUAL_CREDITS", "customer-job", sub, `actualCreditsUsed ${j.actualCreditsUsed}`);
      if (planStage && j.publishedPlanCount !== 0) add("FAILED_JOB_PUBLISHED_PLAN", "customer-job", sub, `${j.publishedPlanCount} published plans on a failed job`);
      if (attempt?.state === "COMPLETED_KNOWN_COST") add("FAILED_JOB_COMPLETED_ATTEMPT", "cross", sub, "a failed job carries a COMPLETED_KNOWN_COST provider attempt");
    } else if (NONTERMINAL.has(j.status)) {
      if (expectOutstanding.has(j.id)) {
        exceptions.push({ kind: "OUTSTANDING_EXPECTED", subject: sub, detail: `reservation ${reserved} outstanding by declaration` });
        if (charges.length > 0 || releases.length > 0) add("EXPECTED_OUTSTANDING_SETTLED", "customer-job", sub, `declared outstanding but CHARGE ${charged} / RELEASE ${released} exist`);
      } else add("NONTERMINAL_OUTSTANDING_UNEXPECTED", "customer-job", sub, `reservation ${reserved} outstanding (CHARGE ${charged}, RELEASE ${released}); not declared as expected`);
      if (planStage && j.publishedPlanCount !== 0) add("NONTERMINAL_JOB_PUBLISHED_PLAN", "customer-job", sub, `${j.publishedPlanCount} plans`);
    } else add("UNKNOWN_JOB_STATUS", "customer-job", sub, j.status);
  }
  for (const id of expectOutstanding) if (!jobsById.has(id)) add("EXPECTED_OUTSTANDING_JOB_MISSING", "customer-job", id, "declared outstanding but the job does not exist");
  for (const id of allowUnreserved) if (!jobsById.has(id)) add("ALLOWED_UNRESERVED_JOB_MISSING", "customer-job", id, "declared unreserved but the job does not exist");

  // ---------------------------------------------------------------- provider microUSD (independent four-scope reconstruction from durable attempts)
  const expected = new Map<string, { scope: CounterScope; scopeKey: string; periodKey: string; reserved: bigint; settled: bigint }>();
  const bump = (scope: CounterScope, scopeKey: string, periodKey: string, reserved: bigint, settled: bigint) => {
    const k = `${scope}|${scopeKey}|${periodKey}`;
    const c = expected.get(k) ?? { scope, scopeKey, periodKey, reserved: 0n, settled: 0n };
    c.reserved += reserved; c.settled += settled; expected.set(k, c);
  };
  for (const a of input.attempts) {
    const job = jobsById.get(a.jobId);
    if (!job) add("ATTEMPT_JOB_UNKNOWN", "provider", a.id, `job ${a.jobId} does not exist`);
    else {
      if (a.workspaceId !== job.courseWorkspaceId) add("ATTEMPT_WORKSPACE_MISMATCH", "provider", a.id, `attempt workspace ${a.workspaceId} vs job workspace ${job.courseWorkspaceId}`);
      if (a.userId !== job.userId) add("ATTEMPT_USER_MISMATCH", "provider", a.id, `attempt user ${a.userId} vs job user ${job.userId}`);
    }
    if (a.ceilingMicroUsd <= 0n) { add("ATTEMPT_CEILING_NOT_POSITIVE", "provider", a.id, a.ceilingMicroUsd.toString()); continue; }
    let reserved = 0n; let settledSpend = 0n; let settledFailed = 0n;
    if (a.state === "SEND_AUTHORIZED" || a.state === "UNKNOWN_COST") reserved = a.ceilingMicroUsd;
    else if (a.state === "PROVEN_NOT_SENT") { /* nothing committed */ }
    else if (a.state === "COMPLETED_KNOWN_COST" || a.state === "FAILED_KNOWN_COST") {
      if (a.costMicroUsd === null || a.costMicroUsd < 0n) { add("KNOWN_STATE_WITHOUT_COST", "provider", a.id, `${a.state} with cost ${String(a.costMicroUsd)}`); continue; }
      settledSpend = a.costMicroUsd; settledFailed = a.state === "FAILED_KNOWN_COST" ? a.costMicroUsd : 0n;
    } else { add("UNKNOWN_ATTEMPT_STATE", "provider", a.id, a.state); continue; }
    if ((a.state === "UNKNOWN_COST" || a.state === "SEND_AUTHORIZED") && a.costMicroUsd !== null) add("UNRESOLVED_ATTEMPT_WITH_COST", "provider", a.id, `${a.state} carries a cost`);
    bump("GLOBAL_DAILY_SPEND", "platform", a.globalDayKey, reserved, settledSpend);
    bump("USER_DAILY_SPEND", a.userId, a.userDayKey, reserved, settledSpend);
    bump("USER_MONTHLY_SPEND", a.userId, a.userMonthKey, reserved, settledSpend);
    bump("GLOBAL_DAILY_FAILED_COST", "platform", a.globalDayKey, reserved, settledFailed);
  }
  const actual = new Map<string, CounterRow>();
  for (const c of input.counters) {
    const k = `${c.scope}|${c.scopeKey}|${c.periodKey}`;
    if (actual.has(k)) add("DUPLICATE_COUNTER", "provider", k, "duplicate counter key");
    actual.set(k, c);
    if (!["GLOBAL_DAILY_SPEND", "USER_DAILY_SPEND", "USER_MONTHLY_SPEND", "GLOBAL_DAILY_FAILED_COST"].includes(c.scope)) add("UNKNOWN_COUNTER_SCOPE", "provider", k, c.scope);
    if (c.reservedMicroUsd < 0n || c.settledMicroUsd < 0n) add("NEGATIVE_COUNTER", "provider", k, `${c.reservedMicroUsd} / ${c.settledMicroUsd}`);
  }
  const isZero = (r: bigint, s: bigint) => r === 0n && s === 0n;
  for (const k of [...new Set([...expected.keys(), ...actual.keys()])].sort()) {
    const e = expected.get(k); const a = actual.get(k);
    const eZero = !e || isZero(e.reserved, e.settled); const aZero = !a || isZero(a.reservedMicroUsd, a.settledMicroUsd);
    if (eZero && aZero) continue; // a fully released counter row stays at 0/0 and is not a discrepancy
    if (!eZero && !a) add("MISSING_COUNTER", "provider", k, `expected reserved ${e!.reserved} settled ${e!.settled}`);
    else if (!aZero && eZero) add("UNEXPECTED_COUNTER", "provider", k, `actual reserved ${a!.reservedMicroUsd} settled ${a!.settledMicroUsd}`);
    else if (e && a && (e.reserved !== a.reservedMicroUsd || e.settled !== a.settledMicroUsd)) add("COUNTER_AMOUNT_MISMATCH", "provider", k, `expected ${e.reserved}/${e.settled}, actual ${a.reservedMicroUsd}/${a.settledMicroUsd} (reserved/settled uUSD)`);
  }

  const counts: Record<string, number> = {};
  for (const a of anomalies) counts[a.code] = (counts[a.code] ?? 0) + 1;
  return {
    ok: anomalies.length === 0,
    anomalyCount: anomalies.length,
    anomalyCountsByCode: counts,
    anomalies,
    exceptions,
    stats: { workspaces: allWs.size, ledgerEntries: input.ledger.length, balances: input.balances.length, jobs: input.jobs.length, attempts: input.attempts.length, counters: input.counters.length, expectedProviderCounters: expected.size },
  };
}
