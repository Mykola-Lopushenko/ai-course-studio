import { describe, expect, it } from "vitest";
import {
  attemptViolations, compareToCounters, contribution, gateFindings, reconstructFromAttempts, verifyFinalIntegrity, verifyStrictPostServiceIntegrity, strictGateFindings, strictWorkloadFindings, type AttemptRow, type CounterRow,
  FINAL_ATTEMPTS_SQL, FINAL_COUNTERS_SQL, FINAL_EXPECTED_COUNTERS_SQL, FINAL_GATES_SQL,
} from "./helpers/providerSpendFinalIntegrity";

/** A4-R3-4C.3.4 (PG-3). OFFLINE tests of the independent read-only reconstruction. No database. */
const att = (o: Partial<AttemptRow> & { id: string }): AttemptRow => ({
  state: "COMPLETED_KNOWN_COST", userId: "u1", ceiling: 100n, actual: 40n, globalDayKey: "2026-01-05", userDayKey: "2026-01-05", userMonthKey: "2026-01", finishedAt: "t", ...o,
});
const ctr = (scope: string, scopeKey: string, periodKey: string, reserved: bigint, settled: bigint): CounterRow => ({ scope, scopeKey, periodKey, reserved, settled });
const consistent = (attempts: AttemptRow[]) => {
  const { expected } = reconstructFromAttempts(attempts);
  return [...expected].map(([k, v]) => { const [s, sk, pk] = k.split("|"); return ctr(s!, sk!, pk!, v.reserved, v.settled); });
};

describe("independent contribution rules", () => {
  it("applies the documented rules per state and scope", () => {
    expect(contribution("GLOBAL_DAILY_SPEND", { state: "UNKNOWN_COST", ceiling: 9n, actual: null })).toEqual({ reserved: 9n, settled: 0n });
    expect(contribution("USER_DAILY_SPEND", { state: "SEND_AUTHORIZED", ceiling: 9n, actual: null })).toEqual({ reserved: 9n, settled: 0n });
    expect(contribution("USER_MONTHLY_SPEND", { state: "PROVEN_NOT_SENT", ceiling: 9n, actual: null })).toEqual({ reserved: 0n, settled: 0n });
    expect(contribution("GLOBAL_DAILY_SPEND", { state: "COMPLETED_KNOWN_COST", ceiling: 9n, actual: 4n })).toEqual({ reserved: 0n, settled: 4n });
    expect(contribution("GLOBAL_DAILY_FAILED_COST", { state: "COMPLETED_KNOWN_COST", ceiling: 9n, actual: 4n })).toEqual({ reserved: 0n, settled: 0n });
    expect(contribution("GLOBAL_DAILY_FAILED_COST", { state: "FAILED_KNOWN_COST", ceiling: 9n, actual: 4n })).toEqual({ reserved: 0n, settled: 4n });
  });
  it("never assumes a missing cost", () => {
    expect(typeof contribution("GLOBAL_DAILY_SPEND", { state: "FAILED_KNOWN_COST", ceiling: 9n, actual: null })).toBe("string");
    expect(typeof contribution("GLOBAL_DAILY_SPEND", { state: "BOGUS", ceiling: 9n, actual: 1n })).toBe("string");
  });
  it("uses exact BigInt arithmetic beyond Number.MAX_SAFE_INTEGER", () => {
    const big = 9007199254740993n;
    const { expected } = reconstructFromAttempts([att({ id: "a", actual: big }), att({ id: "b", actual: 1n })]);
    expect(expected.get("GLOBAL_DAILY_SPEND|platform|2026-01-05")!.settled).toBe(big + 1n);
  });
});

describe("comparison to persisted counters", () => {
  const attempts = [att({ id: "a" }), att({ id: "b", state: "UNKNOWN_COST", actual: null, finishedAt: null }), att({ id: "c", state: "FAILED_KNOWN_COST", actual: 7n })];
  it("a consistent database verifies clean", () => {
    const counters = consistent(attempts);
    const r = verifyFinalIntegrity({ attempts, counters, sqlExpected: counters, gates: [{ gateKey: "slide-plan-provider-send" }] });
    expect(r.findings).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.attemptsCovered).toBe(3);
  });
  it("reports mismatches, missing, unexpected nonzero, negative and duplicate counters, never excluding a period", () => {
    const good = consistent(attempts);
    const kinds = (c: CounterRow[]) => compareToCounters(reconstructFromAttempts(attempts).expected, c).map((f) => f.kind);
    expect(kinds(good.map((c, i) => (i === 0 ? { ...c, settled: c.settled + 1n } : c)))).toContain("AMOUNT_MISMATCH");
    expect(kinds(good.slice(1))).toContain("MISSING_COUNTER");
    expect(kinds([...good, ctr("USER_DAILY_SPEND", "ghost", "2026-01-05", 1n, 0n)])).toContain("UNEXPECTED_COUNTER");
    expect(kinds([...good, ctr("USER_DAILY_SPEND", "ghost", "2026-01-05", 0n, 0n)])).toEqual([]); // zero ghost row is not a discrepancy
    expect(kinds([...good, ctr("USER_DAILY_SPEND", "ghost", "2026-01-05", -1n, 0n)])).toContain("NEGATIVE_COUNTER");
    expect(kinds([...good, good[0]!])).toContain("DUPLICATE_COUNTER");
  });
  it("flags disagreement between the BigInt path and the SQL path", () => {
    const counters = consistent(attempts);
    const r = verifyFinalIntegrity({ attempts, counters, sqlExpected: counters.slice(1), gates: [] });
    expect(r.findings.map((f) => f.kind)).toContain("RECONSTRUCTION_PATHS_DISAGREE");
  });
});

describe("attempt and gate invariants", () => {
  it("flags unresolved SEND_AUTHORIZED, missing cost, missing finishedAt, bad ceilings, malformed keys, duplicates", () => {
    const kinds = attemptViolations([
      att({ id: "1", state: "SEND_AUTHORIZED", actual: null, finishedAt: null }),
      att({ id: "2", actual: null }),
      att({ id: "3", finishedAt: null }),
      att({ id: "4", ceiling: 0n }),
      att({ id: "5", actual: -1n }),
      att({ id: "6", userMonthKey: "bad" }),
      att({ id: "7", userMonthKey: "2026-02" }),
      att({ id: "1" }),
    ]).map((f) => f.kind);
    for (const k of ["UNRESOLVED_SEND_AUTHORIZED", "KNOWN_COST_WITHOUT_COST", "RESOLVED_WITHOUT_FINISHED_AT", "NON_POSITIVE_CEILING", "NEGATIVE_ACTUAL_COST", "MALFORMED_PERIOD_KEY", "PERIOD_KEY_INCONSISTENT", "DUPLICATE_ATTEMPT"])
      expect(kinds, k).toContain(k);
  });
  it("accepts an unresolved-free set of resolved attempts and allows UNKNOWN_COST", () => {
    expect(attemptViolations([att({ id: "a" }), att({ id: "b", state: "UNKNOWN_COST", actual: null, finishedAt: null }), att({ id: "c", state: "PROVEN_NOT_SENT", actual: null })])).toEqual([]);
  });
  it("gate: none or the fixed one pass; a second or different key fails", () => {
    expect(gateFindings([])).toEqual([]);
    expect(gateFindings([{ gateKey: "slide-plan-provider-send" }])).toEqual([]);
    expect(gateFindings([{ gateKey: "x" }])).toHaveLength(1);
    expect(gateFindings([{ gateKey: "slide-plan-provider-send" }, { gateKey: "y" }])).toHaveLength(1);
  });
});

describe("the SQL is read-only", () => {
  it.each([FINAL_ATTEMPTS_SQL, FINAL_COUNTERS_SQL, FINAL_GATES_SQL, FINAL_EXPECTED_COUNTERS_SQL])("contains no write or DDL keyword", (sql) => {
    expect(sql.trim()).toMatch(/^(SELECT|WITH)\b/);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|DISABLE|TRIGGER)\b/i);
  });
});

describe("A4-R3-4C.3.5 (D-C3.14): strict post-service verification", () => {
  const GATE = [{ gateKey: "slide-plan-provider-send" }];
  // a representative completed workload: all four states, two users, two days, two months, an overrun, UNKNOWN_COST exposure
  const workload = (): AttemptRow[] => [
    att({ id: "w1", userId: "u1", state: "COMPLETED_KNOWN_COST", actual: 40n }),
    att({ id: "w2", userId: "u2", state: "FAILED_KNOWN_COST", actual: 150n, ceiling: 100n, globalDayKey: "2026-02-01", userDayKey: "2026-02-01", userMonthKey: "2026-02" }),
    att({ id: "w3", userId: "u2", state: "UNKNOWN_COST", actual: null, finishedAt: null }),
    att({ id: "w4", userId: "u1", state: "PROVEN_NOT_SENT", actual: null }),
  ];
  const strict = (attempts: AttemptRow[], o: { counters?: CounterRow[]; sqlExpected?: CounterRow[]; gates?: { gateKey: string }[] } = {}) => {
    const c = consistent(attempts);
    return verifyStrictPostServiceIntegrity({ attempts, counters: o.counters ?? c, sqlExpected: o.sqlExpected ?? c, gates: o.gates ?? GATE });
  };
  const kinds = (r: { findings: { kind: string }[] }) => r.findings.map((f) => f.kind);

  it("accepts a valid representative completed workload, legitimate UNKNOWN_COST exposure and a zero-valued ghost counter", () => {
    expect(strict(workload()).findings).toEqual([]);
    const c = consistent(workload());
    expect(strict(workload(), { counters: [...c, ctr("USER_DAILY_SPEND", "ghost", "2026-01-05", 0n, 0n)] }).ok).toBe(true);
    const unknown = consistent(workload()).filter((x) => x.reserved > 0n);
    expect(unknown.length).toBeGreaterThan(0); // UNKNOWN_COST exposure is part of the reconstruction, not settled away
  });
  it("rejects an empty database representation and missing durable attempt history", () => {
    const r = strict([], { counters: [], sqlExpected: [] });
    expect(kinds(r)).toContain("EMPTY_OR_UNINITIALISED_DATABASE");
    expect(r.ok).toBe(false);
    expect(verifyFinalIntegrity({ attempts: [], counters: [], sqlExpected: [], gates: [] }).ok).toBe(true); // the GENERIC verifier legitimately accepts empty
  });
  it("rejects a missing gate, multiple gates and an incorrect gate key (strictly exactly one fixed gate)", () => {
    expect(kinds(strict(workload(), { gates: [] }))).toContain("MISSING_GATE");
    expect(kinds(strict(workload(), { gates: [...GATE, { gateKey: "other" }] }))).toContain("MORE_THAN_ONE_GATE");
    expect(kinds(strict(workload(), { gates: [{ gateKey: "other" }] }))).toContain("UNEXPECTED_GATE_KEY");
    expect(strictGateFindings([])).toHaveLength(1);
    expect(gateFindings([])).toEqual([]); // generic behaviour preserved
  });
  it("rejects missing meaningful workload evidence", () => {
    const only = [att({ id: "x1" }), att({ id: "x2", userId: "u2" })];
    const r = strict(only);
    expect(kinds(r)).toContain("MISSING_WORKLOAD_EVIDENCE");
    const details = strictWorkloadFindings(only, consistent(only)).map((f) => f.detail).join("|");
    for (const s of ["FAILED_KNOWN_COST", "UNKNOWN_COST", "PROVEN_NOT_SENT", "UTC days", "UTC months", "above its ceiling"]) expect(details, s).toContain(s);
    expect(strictWorkloadFindings(workload().map((a) => ({ ...a, userId: "u1" })), consistent(workload())).map((f) => f.detail).join("|")).toContain("two distinct users");
  });
  it("rejects unresolved SEND_AUTHORIZED attempts", () => {
    expect(kinds(strict([...workload(), att({ id: "s", state: "SEND_AUTHORIZED", actual: null, finishedAt: null })]))).toContain("UNRESOLVED_SEND_AUTHORIZED");
  });
  it("rejects missing, unexpected nonzero and mismatching counters", () => {
    const c = consistent(workload());
    expect(kinds(strict(workload(), { counters: c.slice(1) }))).toContain("MISSING_COUNTER");
    expect(kinds(strict(workload(), { counters: [...c, ctr("USER_DAILY_SPEND", "ghost", "2026-01-05", 5n, 0n)] }))).toContain("UNEXPECTED_COUNTER");
    expect(kinds(strict(workload(), { counters: c.map((x, i) => (i === 0 ? { ...x, reserved: x.reserved + 1n } : x)) }))).toContain("AMOUNT_MISMATCH");
    expect(kinds(strict(workload(), { counters: c.map((x, i) => (i === 0 ? { ...x, settled: x.settled + 1n } : x)) }))).toContain("AMOUNT_MISMATCH");
  });
  it("rejects disagreement between the BigInt reconstruction and the SQL aggregate", () => {
    const c = consistent(workload());
    expect(kinds(strict(workload(), { sqlExpected: c.map((x, i) => (i === 0 ? { ...x, settled: x.settled + 1n } : x)) }))).toContain("RECONSTRUCTION_PATHS_DISAGREE");
  });
  it("rejects negative and duplicate persisted counters", () => {
    const c = consistent(workload());
    expect(kinds(strict(workload(), { counters: [...c, { ...c[0]!, reserved: -1n }] }))).toEqual(expect.arrayContaining(["NEGATIVE_COUNTER", "DUPLICATE_COUNTER"]));
  });
});
