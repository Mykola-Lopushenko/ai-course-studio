import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A4-R3-4C.2. STATIC checks of the hardening migration. No database is touched; they prove the SQL text is additive, leaves
 * the applied R3-4C.1 migration and the Prisma schema alone, and carries the invariants it claims. PostgreSQL acceptance
 * and enforcement are verified only by the manually run steps (see the design notes).
 */
const PRISMA = join(__dirname, "..", "prisma");
const NEW = "20261124180000_r3_4c2_provider_spend_hardening";
const OLD = "20261123230000_r3_4c1_provider_spend_foundation";
const sql = readFileSync(join(PRISMA, "migrations", NEW, "migration.sql"), "utf8");
const code = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

describe("R3-4C.2 hardening migration (static)", () => {
  it("exists, sorts after its predecessors and before every later migration (durable ordering: later approved migrations may follow it)", () => {
    const names = readdirSync(join(PRISMA, "migrations")).filter((n) => /^\d{14}_/.test(n)).sort();
    expect(names).toContain(NEW);
    expect(names).toContain(OLD);
    expect(names.indexOf(OLD)).toBeLessThan(names.indexOf(NEW));
    // every migration that sorts BEFORE it is an older timestamp; every one that sorts AFTER it has a strictly later timestamp (no duplicate or interleaved timestamps)
    const ts = (n: string) => n.slice(0, 14);
    for (const n of names.slice(0, names.indexOf(NEW))) expect(ts(n) < ts(NEW), n).toBe(true);
    for (const n of names.slice(names.indexOf(NEW) + 1)) expect(ts(n) > ts(NEW), n).toBe(true);
  });
  it("is purely additive: only CREATE FUNCTION and ALTER TABLE ... ADD CONSTRAINT, inside one explicit transaction", () => {
    const stmts = code.replace(/\$\$[\s\S]*?\$\$/g, "$$$$").split(";").map((s) => s.trim()).filter(Boolean);
    expect(stmts.length).toBe(6);
    expect(stmts[0]).toBe("BEGIN");
    expect(stmts.at(-1)).toBe("COMMIT");
    expect(code.match(/\bBEGIN\b/g)).toHaveLength(1);
    expect(code.match(/\bCOMMIT\b/g)).toHaveLength(1);
    for (const s of stmts.slice(1, -1)) expect(/^(CREATE FUNCTION|ALTER TABLE "\w+" ADD CONSTRAINT)/.test(s), s.slice(0, 60)).toBe(true);
    for (const bad of [/\bDROP\b/i, /\bDELETE\b/i, /\bUPDATE\b/i, /\bINSERT\b/i, /\bTRUNCATE\b/i, /DISABLE\s+TRIGGER/i, /session_replication_role/i, /ALTER\s+TYPE/i, /ALTER\s+COLUMN/i, /\bGRANT\b|\bREVOKE\b/i])
      expect(code).not.toMatch(bad);
  });
  it("uses only transaction-safe DDL (no CONCURRENTLY, no VACUUM, no enum value additions)", () => {
    expect(code).not.toMatch(/CONCURRENTLY|\bVACUUM\b|ADD VALUE|CREATE DATABASE|ALTER SYSTEM/i);
  });
  it("adds the three named constraints and the immutable date function", () => {
    for (const n of ["ProviderExecutionAttempt_period_matches_authorization", "ProviderExecutionAttempt_authorized_no_outcome", "ProviderSpendCounter_period_valid_date"])
      expect(code).toContain(`"${n}"`);
    expect(code).toMatch(/CREATE FUNCTION "provider_spend_is_valid_day_key"\(k TEXT\) RETURNS BOOLEAN\s+LANGUAGE sql IMMUTABLE STRICT/);
  });
  it("F-1 derives the key from sendAuthorizedAt with timestamp-without-zone arithmetic only (no session time zone)", () => {
    const f1 = code.slice(code.indexOf("period_matches_authorization"), code.indexOf("authorized_no_outcome"));
    expect(f1).toContain('extract(year FROM "sendAuthorizedAt")');
    expect(f1).toContain('extract(month FROM "sendAuthorizedAt")');
    expect(f1).toContain('extract(day FROM "sendAuthorizedAt")');
    expect(code).not.toMatch(/AT TIME ZONE|timezone\(|now\(\)|current_timestamp|to_char|::timestamptz|::date\b/i);
  });
  it("F-3 names every outcome, usage, completion and reconciliation column", () => {
    const f3 = code.slice(code.indexOf("authorized_no_outcome"), code.indexOf("ProviderSpendCounter_period_valid_date"));
    for (const c of ["unknownRecordedAt", "providerRequestId", "errorCategory", "httpStatus", "finishedAt", "actualProviderCostMicroUsd", "inputTokens", "outputTokens", "cacheCreationInputTokens", "cacheReadInputTokens", "reconciliationSource", "reconciledAt", "reconciledBy", "reconciliationReason"])
      expect(f3).toContain(`"${c}" IS NULL`);
    expect(f3).toContain(`"state" <> 'SEND_AUTHORIZED' OR`);
  });
  it("calendar function implements the Gregorian leap rule and month lengths", () => {
    expect(code).toContain("% 4 = 0");
    expect(code).toContain("% 100 <> 0");
    expect(code).toContain("% 400 = 0");
    expect(code).toMatch(/THEN 29 ELSE 28/);
    expect(code).toMatch(/WHEN 4 THEN 30 WHEN 6 THEN 30 WHEN 9 THEN 30 WHEN 11 THEN 30/);
    expect(code).toMatch(/ELSE 31/);
  });
  it("new constraint names sort so that the 4C.1 constraint names still report first for their own violations", () => {
    expect("ProviderSpendCounter_period_key" < "ProviderSpendCounter_period_valid_date").toBe(true);
    expect("ProviderExecutionAttempt_period_keys" < "ProviderExecutionAttempt_period_matches_authorization").toBe(true);
  });
  it("does not modify the applied R3-4C.1 migration (its text still has no 4C.2 objects)", () => {
    const old = readFileSync(join(PRISMA, "migrations", OLD, "migration.sql"), "utf8");
    expect(old).not.toContain("provider_spend_is_valid_day_key");
    expect(old).not.toContain("period_matches_authorization");
    expect(old).not.toContain("authorized_no_outcome");
  });
  it("schema.prisma is unchanged by 4C.2 (no 4C.2 object appears in it)", () => {
    const schema = readFileSync(join(PRISMA, "schema.prisma"), "utf8");
    expect(schema).not.toContain("provider_spend_is_valid_day_key");
    expect(schema).not.toContain("authorized_no_outcome");
  });
  it("contains no credentials or URLs", () => {
    expect(sql).not.toMatch(/postgres(ql)?:\/\/|password|api[_-]?key|secret/i);
  });
});
