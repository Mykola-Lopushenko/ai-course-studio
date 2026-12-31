import { describe, expect, it } from "vitest";
import { createProviderSpendExpiryService } from "../src/modules/providerSpend/providerSpend.service";
import { ProviderSpendConfigError } from "../src/modules/providerSpend/providerSpend.config";
import { parseSlidePlanMaintenanceConfig } from "../src/modules/slidePlanAvailability/slidePlanProduction.config";
import type { PrismaClient } from "@prisma/client";

/**
 * R3-4C.5B.3 (D-C4.48): the expiry-only maintenance service needs ONLY a database handle and a validated lock timeout; it exposes ONE method, shares
 * the existing expiry SQL, and can neither authorize, send, settle nor release. A recording fake database observes the exact statements.
 */
type Call = { text: string; values: unknown[] };
function fakeDb(opts: { rows?: { id: string; jobId: string; ceiling: bigint }[]; fail?: unknown } = {}) {
  const calls: Call[] = [];
  const txOptions: unknown[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray | { strings?: string[]; sql?: string; values?: unknown[] }, ...values: unknown[]) => {
      const text = Array.isArray(strings) ? (strings as unknown as string[]).join("?") : ((strings as any).sql ?? (strings as any).strings?.join("?") ?? "");
      const vals = Array.isArray(strings) ? values : ((strings as any).values ?? []);
      calls.push({ text, values: vals });
      if (/set_config/.test(text)) return [];
      if (/date_trunc/.test(text) && !/UPDATE/.test(text)) return [{ nowMs: 1n, tText: "2026-11-25T10:00:00.000", dayKey: "2026-11-25" }];
      if (opts.fail) throw opts.fail;
      return opts.rows ?? [];
    },
  };
  const db = { $transaction: async (fn: (t: unknown) => unknown, o?: unknown) => { txOptions.push(o); return fn(tx); } } as unknown as PrismaClient;
  return { db, calls, txOptions };
}

describe("createProviderSpendExpiryService (expiry-only; no limits, pricing, bindings or ticket issuer)", () => {
  it("E1. exposes exactly one frozen method and no send, settle, release or authorize capability", () => {
    const svc = createProviderSpendExpiryService({ db: fakeDb().db, lockTimeoutMs: 1000 });
    expect(Object.keys(svc)).toEqual(["expireInFlightAuthorizations"]);
    expect(Object.isFrozen(svc)).toBe(true);
    for (const k of ["acquireSend", "settleAttempt", "settleAttemptInTransaction", "readAttemptSettlement", "releaseUnsent", "reserve", "authorize"]) expect(k in svc).toBe(false);
  });
  it("E2. uses database time and SELECT ... FOR UPDATE SKIP LOCKED, converts only SEND_AUTHORIZED to UNKNOWN_COST, and writes NO counter", async () => {
    const f = fakeDb({ rows: [{ id: "b", jobId: "j2", ceiling: 5n }, { id: "a", jobId: "j1", ceiling: 7n }] });
    const seen: unknown[] = [];
    const svc = createProviderSpendExpiryService({ db: f.db, lockTimeoutMs: 1500, onAnomaly: (e) => { seen.push(e); } });
    const r = await svc.expireInFlightAuthorizations({ limit: 10 });
    expect(r).toEqual({ expiredAttemptIds: ["a", "b"] });
    const all = f.calls.map((c) => c.text).join("\n");
    expect(all).toContain("clock_timestamp()");
    expect(all).toContain("SKIP LOCKED");
    expect(all).toContain("'SEND_AUTHORIZED'");
    expect(all).toContain("'UNKNOWN_COST'");
    expect(all).not.toContain("ProviderSpendCounter");
    expect(f.calls[0]!.values).toContain("1500ms");
    expect(f.txOptions).toEqual([{ timeout: 5000, maxWait: 2000 }]);
    expect(seen).toHaveLength(2);
  });
  it("E3. the limit is bounded 1-1000 (RangeError, no database access)", async () => {
    const f = fakeDb();
    const svc = createProviderSpendExpiryService({ db: f.db, lockTimeoutMs: 1000 });
    for (const limit of [0, -1, 1001, 1.5, NaN]) {
      const e = await svc.expireInFlightAuthorizations({ limit }).then(() => null, (x) => x);
      expect(e instanceof RangeError).toBe(true);
    }
    expect(f.calls).toHaveLength(0);
  });
  it("E4. an invalid lock timeout fails closed at construction (no fallback)", () => {
    for (const v of [undefined, NaN, 0, 99, 4001, 1.5, "1000" as unknown as number]) {
      expect(() => createProviderSpendExpiryService({ db: fakeDb().db, lockTimeoutMs: v as number })).toThrow(ProviderSpendConfigError);
    }
  });
  it("E5. a fixed clock is only accepted under NODE_ENV=test", () => {
    const clock = { kind: "fixed_for_tests" as const, utcIso: () => "2026-11-25T10:00:00.000Z" };
    expect(() => createProviderSpendExpiryService({ db: fakeDb().db, lockTimeoutMs: 1000, clock })).not.toThrow();
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try { expect(() => createProviderSpendExpiryService({ db: fakeDb().db, lockTimeoutMs: 1000, clock })).toThrow(); } finally { process.env.NODE_ENV = prev; }
  });
  it("E6. database failures map to sanitized internal errors (lock timeout, deadlock, other) without leaking driver text", async () => {
    const run = async (err: unknown) => createProviderSpendExpiryService({ db: fakeDb({ fail: err }).db, lockTimeoutMs: 1000 }).expireInFlightAuthorizations({ limit: 1 }).then(() => null, (e) => e as Error);
    const lock = await run({ meta: { code: "55P03" }, message: "secret-host lock" });
    const dead = await run({ meta: { code: "40P01" }, message: "secret-host dead" });
    const other = await run(new Error("password=hunter2 host=db.internal"));
    for (const e of [lock, dead, other]) { expect(e).toBeInstanceOf(Error); expect(String(e!.message)).not.toMatch(/secret-host|hunter2|db\.internal/); }
    expect(String(lock!.message)).toContain("LOCK_TIMEOUT");
    expect(String(dead!.message)).toContain("DEADLOCK_DETECTED");
    expect(String(other!.message)).toContain("DATABASE_ERROR");
  });
});

describe("parseSlidePlanMaintenanceConfig (reads ONLY the lock timeout; independent of send readiness)", () => {
  it("E7. valid timeout parses; missing, malformed or out-of-range values fail closed naming only the field", () => {
    expect(parseSlidePlanMaintenanceConfig({ SLIDE_PLAN_LOCK_TIMEOUT_MS: "1000" })).toEqual({ ok: true, lockTimeoutMs: 1000 });
    for (const v of [undefined, "", "abc", "99", "4001", "1.5", "-1"]) {
      expect(parseSlidePlanMaintenanceConfig({ SLIDE_PLAN_LOCK_TIMEOUT_MS: v })).toEqual({ ok: false, fields: ["timings.lockTimeoutMs"] });
    }
  });
  it("E8. send-side variables are irrelevant: a valid timeout with garbage send config still parses", () => {
    expect(parseSlidePlanMaintenanceConfig({ SLIDE_PLAN_LOCK_TIMEOUT_MS: "2000", SLIDE_PLAN_GLOBAL_DAILY_LIMIT: "junk" } as never)).toEqual({ ok: true, lockTimeoutMs: 2000 });
  });
});
