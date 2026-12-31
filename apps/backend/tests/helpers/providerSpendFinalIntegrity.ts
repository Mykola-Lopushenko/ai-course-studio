/**
 * A4-R3-4C.3.4. READ-ONLY, INDEPENDENT final financial integrity verification for a dedicated provider-spend test database.
 *
 * Independence: this module imports NOTHING from src/. The contribution rules below are written out again, from the schema
 * documentation of ProviderSpendCounter / ProviderExecutionAttempt, and are evaluated with plain BigInt arithmetic. A second,
 * separate derivation is done by the database itself (FINAL_EXPECTED_COUNTERS_SQL). A finding is reported when the production
 * counters, the BigInt reconstruction and the SQL aggregate do not all agree. It never writes, repairs or "normalizes" anything.
 *
 * Contribution rules (schema comments, ProviderSpendCounter):
 *   reservedMicroUsd = exposure committed for attempts not yet resolved (SEND_AUTHORIZED and UNKNOWN_COST, at their ceiling).
 *   settledMicroUsd  = known actual cost: spend scopes sum COMPLETED + FAILED known cost; GLOBAL_DAILY_FAILED_COST sums FAILED only.
 *   PROVEN_NOT_SENT contributes nothing.
 * Scopes and keys: GLOBAL_DAILY_SPEND and GLOBAL_DAILY_FAILED_COST -> ("platform", globalDayKey); USER_DAILY_SPEND ->
 * (userId, userDayKey); USER_MONTHLY_SPEND -> (userId, userMonthKey).
 */
export const SCOPES = ["GLOBAL_DAILY_SPEND", "USER_DAILY_SPEND", "USER_MONTHLY_SPEND", "GLOBAL_DAILY_FAILED_COST"] as const;
export type Scope = (typeof SCOPES)[number];
export const STATES = ["SEND_AUTHORIZED", "COMPLETED_KNOWN_COST", "FAILED_KNOWN_COST", "UNKNOWN_COST", "PROVEN_NOT_SENT"] as const;
export type State = (typeof STATES)[number];
export const EXPECTED_GATE_KEY = "slide-plan-provider-send";

export interface AttemptRow {
  id: string;
  state: string;
  userId: string;
  ceiling: bigint;
  actual: bigint | null;
  globalDayKey: string;
  userDayKey: string;
  userMonthKey: string;
  finishedAt: string | null;
}
export interface CounterRow { scope: string; scopeKey: string; periodKey: string; reserved: bigint; settled: bigint }
export type Amounts = { reserved: bigint; settled: bigint };
export type Finding = { kind: string; detail: string };

const key = (scope: string, scopeKey: string, periodKey: string) => `${scope}|${scopeKey}|${periodKey}`;

/** Independent contribution of one attempt to one scope. Returns an error string instead of assuming a cost. */
export function contribution(scope: Scope, a: Pick<AttemptRow, "state" | "ceiling" | "actual">): Amounts | string {
  switch (a.state) {
    case "SEND_AUTHORIZED":
    case "UNKNOWN_COST":
      return { reserved: a.ceiling, settled: 0n };
    case "PROVEN_NOT_SENT":
      return { reserved: 0n, settled: 0n };
    case "COMPLETED_KNOWN_COST":
      if (a.actual === null || a.actual < 0n) return "known-cost state without a known non-negative cost";
      return { reserved: 0n, settled: scope === "GLOBAL_DAILY_FAILED_COST" ? 0n : a.actual };
    case "FAILED_KNOWN_COST":
      if (a.actual === null || a.actual < 0n) return "known-cost state without a known non-negative cost";
      return { reserved: 0n, settled: a.actual };
    default:
      return `unknown attempt state ${a.state}`;
  }
}

export function reconstructFromAttempts(attempts: readonly AttemptRow[]): { expected: Map<string, Amounts>; findings: Finding[] } {
  const expected = new Map<string, Amounts>();
  const findings: Finding[] = [];
  for (const a of attempts) {
    for (const scope of SCOPES) {
      const c = contribution(scope, a);
      if (typeof c === "string") {
        findings.push({ kind: "ATTEMPT_UNRECONSTRUCTIBLE", detail: `${a.id}: ${c}` });
        continue;
      }
      const k =
        scope === "USER_DAILY_SPEND" ? key(scope, a.userId, a.userDayKey)
        : scope === "USER_MONTHLY_SPEND" ? key(scope, a.userId, a.userMonthKey)
        : key(scope, "platform", a.globalDayKey);
      const cur = expected.get(k) ?? { reserved: 0n, settled: 0n };
      expected.set(k, { reserved: cur.reserved + c.reserved, settled: cur.settled + c.settled });
    }
  }
  return { expected, findings };
}

const isZero = (x: Amounts | undefined) => x === undefined || (x.reserved === 0n && x.settled === 0n);
const same = (x: Amounts | undefined, y: Amounts | undefined) => (x?.reserved ?? 0n) === (y?.reserved ?? 0n) && (x?.settled ?? 0n) === (y?.settled ?? 0n);
const show = (x: Amounts | undefined) => (x ? `reserved=${x.reserved} settled=${x.settled}` : "absent");

/** A zero counter with no expected exposure is legitimate (a fully released row stays at 0/0); everything else must match exactly. */
export function compareToCounters(expected: Map<string, Amounts>, counters: readonly CounterRow[]): Finding[] {
  const out: Finding[] = [];
  const actual = new Map<string, Amounts>();
  for (const c of counters) {
    const k = key(c.scope, c.scopeKey, c.periodKey);
    if (actual.has(k)) out.push({ kind: "DUPLICATE_COUNTER", detail: k });
    actual.set(k, { reserved: c.reserved, settled: c.settled });
    if (c.reserved < 0n || c.settled < 0n) out.push({ kind: "NEGATIVE_COUNTER", detail: `${k} ${show({ reserved: c.reserved, settled: c.settled })}` });
    if (!(SCOPES as readonly string[]).includes(c.scope)) out.push({ kind: "UNKNOWN_SCOPE", detail: k });
  }
  for (const k of [...new Set([...expected.keys(), ...actual.keys()])].sort()) {
    const e = expected.get(k);
    const a = actual.get(k);
    if (same(e, a)) continue;
    if (a === undefined) out.push({ kind: "MISSING_COUNTER", detail: `${k} expected ${show(e)}` });
    else if (isZero(e)) out.push({ kind: "UNEXPECTED_COUNTER", detail: `${k} actual ${show(a)}` });
    else out.push({ kind: "AMOUNT_MISMATCH", detail: `${k} expected ${show(e)} actual ${show(a)}` });
  }
  return out;
}

/** Facts that must hold for every durable attempt, independent of counters. */
export function attemptViolations(attempts: readonly AttemptRow[]): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const a of attempts) {
    if (seen.has(a.id)) out.push({ kind: "DUPLICATE_ATTEMPT", detail: a.id });
    seen.add(a.id);
    if (!(STATES as readonly string[]).includes(a.state)) out.push({ kind: "UNKNOWN_STATE", detail: `${a.id} ${a.state}` });
    if (a.ceiling <= 0n) out.push({ kind: "NON_POSITIVE_CEILING", detail: a.id });
    if (a.actual !== null && a.actual < 0n) out.push({ kind: "NEGATIVE_ACTUAL_COST", detail: a.id });
    if ((a.state === "COMPLETED_KNOWN_COST" || a.state === "FAILED_KNOWN_COST") && a.actual === null) out.push({ kind: "KNOWN_COST_WITHOUT_COST", detail: a.id });
    if ((a.state === "COMPLETED_KNOWN_COST" || a.state === "FAILED_KNOWN_COST" || a.state === "PROVEN_NOT_SENT") && a.finishedAt === null)
      out.push({ kind: "RESOLVED_WITHOUT_FINISHED_AT", detail: a.id });
    if (a.state === "SEND_AUTHORIZED") out.push({ kind: "UNRESOLVED_SEND_AUTHORIZED", detail: a.id });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a.globalDayKey) || !/^\d{4}-\d{2}-\d{2}$/.test(a.userDayKey) || !/^\d{4}-\d{2}$/.test(a.userMonthKey))
      out.push({ kind: "MALFORMED_PERIOD_KEY", detail: a.id });
    else if (a.userDayKey.slice(0, 7) !== a.userMonthKey) out.push({ kind: "PERIOD_KEY_INCONSISTENT", detail: a.id });
  }
  return out;
}

export function gateFindings(gates: readonly { gateKey: string }[]): Finding[] {
  if (gates.length > 1) return [{ kind: "MORE_THAN_ONE_GATE", detail: String(gates.length) }];
  if (gates.length === 1 && gates[0]!.gateKey !== EXPECTED_GATE_KEY) return [{ kind: "UNEXPECTED_GATE_KEY", detail: "gate key differs from the fixed slide-plan gate" }];
  return [];
}

/** All three derivations must agree: production counters, BigInt reconstruction, and the database-side aggregate. */
export function verifyFinalIntegrity(input: {
  attempts: readonly AttemptRow[];
  counters: readonly CounterRow[];
  sqlExpected: readonly CounterRow[];
  gates: readonly { gateKey: string }[];
}): { ok: boolean; findings: Finding[]; periodsCovered: number; attemptsCovered: number } {
  const { expected, findings } = reconstructFromAttempts(input.attempts);
  const all: Finding[] = [...findings, ...attemptViolations(input.attempts), ...compareToCounters(expected, input.counters), ...gateFindings(input.gates)];
  const sqlMap = new Map<string, Amounts>(input.sqlExpected.map((c) => [key(c.scope, c.scopeKey, c.periodKey), { reserved: c.reserved, settled: c.settled }]));
  for (const k of [...new Set([...expected.keys(), ...sqlMap.keys()])].sort())
    if (!same(expected.get(k), sqlMap.get(k))) all.push({ kind: "RECONSTRUCTION_PATHS_DISAGREE", detail: `${k} bigint ${show(expected.get(k))} sql ${show(sqlMap.get(k))}` });
  return { ok: all.length === 0, findings: all, periodsCovered: expected.size, attemptsCovered: input.attempts.length };
}

/** SELECT-only. Row values are cast to text so BigInt precision is exact. */
export const FINAL_ATTEMPTS_SQL = `SELECT "id", "state"::text AS "state", "userId", "estimatedCeilingMicroUsd"::text AS "ceiling", "actualProviderCostMicroUsd"::text AS "actual", "globalDayKey", "userDayKey", "userMonthKey", "finishedAt"::text AS "finishedAt" FROM "ProviderExecutionAttempt" ORDER BY "id"`;
export const FINAL_COUNTERS_SQL = `SELECT "scope"::text AS "scope", "scopeKey", "periodKey", "reservedMicroUsd"::text AS "reserved", "settledMicroUsd"::text AS "settled" FROM "ProviderSpendCounter" ORDER BY 1, 2, 3`;
export const FINAL_GATES_SQL = `SELECT "gateKey" FROM "ProviderSendGate" ORDER BY "gateKey"`;
/** Database-side derivation of the expected counters from the durable attempts (a second path, independent of the BigInt code above). */
export const FINAL_EXPECTED_COUNTERS_SQL = `WITH c AS (
  SELECT "userId", "globalDayKey", "userDayKey", "userMonthKey",
         CASE WHEN "state"::text IN ('SEND_AUTHORIZED','UNKNOWN_COST') THEN "estimatedCeilingMicroUsd" ELSE 0 END AS res,
         CASE WHEN "state"::text IN ('COMPLETED_KNOWN_COST','FAILED_KNOWN_COST') THEN coalesce("actualProviderCostMicroUsd", 0) ELSE 0 END AS setl,
         CASE WHEN "state"::text = 'FAILED_KNOWN_COST' THEN coalesce("actualProviderCostMicroUsd", 0) ELSE 0 END AS failed
    FROM "ProviderExecutionAttempt")
SELECT 'GLOBAL_DAILY_SPEND' AS "scope", 'platform' AS "scopeKey", "globalDayKey" AS "periodKey", sum(res)::text AS "reserved", sum(setl)::text AS "settled" FROM c GROUP BY 3
UNION ALL SELECT 'GLOBAL_DAILY_FAILED_COST', 'platform', "globalDayKey", sum(res)::text, sum(failed)::text FROM c GROUP BY 3
UNION ALL SELECT 'USER_DAILY_SPEND', "userId", "userDayKey", sum(res)::text, sum(setl)::text FROM c GROUP BY 2, 3
UNION ALL SELECT 'USER_MONTHLY_SPEND', "userId", "userMonthKey", sum(res)::text, sum(setl)::text FROM c GROUP BY 2, 3
ORDER BY 1, 2, 3`;

export const toAttemptRows = (rows: { id: string; state: string; userId: string; ceiling: string; actual: string | null; globalDayKey: string; userDayKey: string; userMonthKey: string; finishedAt: string | null }[]): AttemptRow[] =>
  rows.map((r) => ({ ...r, ceiling: BigInt(r.ceiling), actual: r.actual === null ? null : BigInt(r.actual) }));
export const toCounterRows = (rows: { scope: string; scopeKey: string; periodKey: string; reserved: string; settled: string }[]): CounterRow[] =>
  rows.map((r) => ({ ...r, reserved: BigInt(r.reserved), settled: BigInt(r.settled) }));

/* ------------------------------------------------------------------------------------------------------------------------
 * A4-R3-4C.3.5 (D-C3.14). STRICT post-service verification. `verifyFinalIntegrity` above stays GENERIC (an empty dataset is
 * internally consistent). The strict form is for a database on which the 35-scenario provider-spend service suite has completed.
 * Workload evidence below is derived from the actual scenarios, NOT from arbitrary row counts, and it is evidence of persisted
 * residue only: it does not prove that Vitest passed (the runbook requires exit code 0 and 35 passed scenarios separately).
 *   - scenario 25 settles by `i % 4`: COMPLETED_KNOWN_COST, FAILED_KNOWN_COST, UNKNOWN_COST, PROVEN_NOT_SENT (8 sessions), and
 *     scenarios 11/13/26/28 leave further UNKNOWN_COST exposure -> all four durable resolved/unknown states must be present.
 *   - scenarios 3, 5, 25 and 31 use several tenants -> at least two distinct userIds.
 *   - scenarios 19 and 20 cross a UTC midnight and a UTC month boundary on an injected clock -> at least two distinct
 *     globalDayKeys and at least two distinct userMonthKeys.
 *   - scenario 23 records an actual cost above its ceiling (reconciled FAILED_KNOWN_COST) -> at least one attempt with actual > ceiling.
 * The four counter scopes must each hold at least one persisted counter.
 * ---------------------------------------------------------------------------------------------------------------------- */
export const STRICT_REQUIRED_STATES = ["COMPLETED_KNOWN_COST", "FAILED_KNOWN_COST", "UNKNOWN_COST", "PROVEN_NOT_SENT"] as const;

export function strictWorkloadFindings(attempts: readonly AttemptRow[], counters: readonly CounterRow[]): Finding[] {
  const out: Finding[] = [];
  if (attempts.length === 0) {
    out.push({ kind: "EMPTY_OR_UNINITIALISED_DATABASE", detail: "no durable provider execution attempts" });
    return out;
  }
  const states = new Set(attempts.map((a) => a.state));
  for (const s of STRICT_REQUIRED_STATES) if (!states.has(s)) out.push({ kind: "MISSING_WORKLOAD_EVIDENCE", detail: `no ${s} attempt` });
  if (new Set(attempts.map((a) => a.userId)).size < 2) out.push({ kind: "MISSING_WORKLOAD_EVIDENCE", detail: "fewer than two distinct users" });
  if (new Set(attempts.map((a) => a.globalDayKey)).size < 2) out.push({ kind: "MISSING_WORKLOAD_EVIDENCE", detail: "fewer than two distinct UTC days" });
  if (new Set(attempts.map((a) => a.userMonthKey)).size < 2) out.push({ kind: "MISSING_WORKLOAD_EVIDENCE", detail: "fewer than two distinct UTC months" });
  if (!attempts.some((a) => a.actual !== null && a.actual > a.ceiling)) out.push({ kind: "MISSING_WORKLOAD_EVIDENCE", detail: "no attempt with an actual cost above its ceiling" });
  for (const scope of SCOPES) if (!counters.some((c) => c.scope === scope)) out.push({ kind: "MISSING_WORKLOAD_EVIDENCE", detail: `no persisted counter in scope ${scope}` });
  return out;
}

/** Strict: exactly ONE gate with the fixed key (generic `gateFindings` also accepts none). */
export function strictGateFindings(gates: readonly { gateKey: string }[]): Finding[] {
  if (gates.length === 0) return [{ kind: "MISSING_GATE", detail: "no ProviderSendGate row" }];
  if (gates.length > 1) return [{ kind: "MORE_THAN_ONE_GATE", detail: String(gates.length) }];
  return gates[0]!.gateKey === EXPECTED_GATE_KEY ? [] : [{ kind: "UNEXPECTED_GATE_KEY", detail: "gate key differs from the fixed slide-plan gate" }];
}

export function verifyStrictPostServiceIntegrity(input: Parameters<typeof verifyFinalIntegrity>[0]): ReturnType<typeof verifyFinalIntegrity> {
  const generic = verifyFinalIntegrity(input);
  // generic gate findings are replaced by the strict ones (the strict rule is a superset of the generic one)
  const base = generic.findings.filter((f) => f.kind !== "MORE_THAN_ONE_GATE" && f.kind !== "UNEXPECTED_GATE_KEY");
  const findings = [...base, ...strictGateFindings(input.gates), ...strictWorkloadFindings(input.attempts, input.counters)];
  return { ...generic, ok: findings.length === 0, findings };
}
