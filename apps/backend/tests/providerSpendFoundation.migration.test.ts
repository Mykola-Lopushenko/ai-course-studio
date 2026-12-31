import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A4-R3-4C.1. STATIC checks of the provider spend foundation migration and its Prisma models. No database is touched.
 * They prove the migration text is additive, matches the schema, and carries the invariants it claims. They CANNOT
 * prove that PostgreSQL accepts the SQL or enforces the constraints and triggers: that is verified only by the
 * manually run PostgreSQL steps in the design notes (R3-4C.1 section).
 */
const PRISMA = join(__dirname, "..", "prisma");
const MIG = "20261123230000_r3_4c1_provider_spend_foundation";
const raw = readFileSync(join(PRISMA, "migrations", MIG, "migration.sql"), "utf8");
const code = raw.replace(/^\s*--.*$/gm, "");
const schema = readFileSync(join(PRISMA, "schema.prisma"), "utf8");
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

const NEW_MODELS = ["ProviderExecutionAttempt", "ProviderSpendCounter", "ProviderSendGate"] as const;
const NEW_ENUMS = [
  "ProviderExecutionAttemptState",
  "ProviderCostReconciliationSource",
  "ProviderSpendCounterScope",
] as const;

const model = (name: string): string => {
  const m = new RegExp(`^model ${name} \\{([\\s\\S]*?)\\n\\}`, "m").exec(schema);
  if (!m) throw new Error(`model ${name} not found`);
  return m[1]!;
};
const enumBody = (name: string): string[] => {
  const m = new RegExp(`^enum ${name} \\{([\\s\\S]*?)\\n\\}`, "m").exec(schema);
  if (!m) throw new Error(`enum ${name} not found`);
  return m[1]!
    .split("\n")
    .map((l) => l.replace(/\/\/.*/, "").trim())
    .filter(Boolean);
};
const tableSql = (name: string): string => {
  const m = new RegExp(`CREATE TABLE "${name}" \\(([\\s\\S]*?)\\n\\);`).exec(code);
  if (!m) throw new Error(`table ${name} not found`);
  return m[1]!;
};
const allModelNames = [...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]!);
const scalarFields = (name: string): string[] =>
  model(name)
    .split("\n")
    .map((l) => l.replace(/\/\/.*/, "").trim())
    .filter((l) => l && !l.startsWith("@@"))
    .map((l) => /^(\w+)\s+(\w+)/.exec(l))
    .filter((m): m is RegExpExecArray => !!m && !allModelNames.includes(m[2]!))
    .map((m) => m[1]!);

describe("R3-4C.1 provider spend foundation migration", () => {
  it("exists and follows the naming convention", () => {
    const dirs = readdirSync(join(PRISMA, "migrations")).filter((d) => /^\d{14}_/.test(d));
    expect(dirs).toContain(MIG);
    expect(MIG).toMatch(/^\d{14}_[a-z0-9_]+$/);
  });

  it("is additive: no drop, truncate, data statement or change to an existing table other than its own", () => {
    expect(code).not.toMatch(/\bDROP\b|\bTRUNCATE\b/i);
    expect(code).not.toMatch(/\bINSERT\s+INTO\b|\bDELETE\s+FROM\b|\bUPDATE\s+"[A-Za-z]+"\s+SET\b/i);
    const alters = [...code.matchAll(/ALTER TABLE "(\w+)"/g)].map((m) => m[1]);
    expect(new Set(alters)).toEqual(new Set(["ProviderExecutionAttempt"]));
    expect(code).not.toMatch(/ALTER TYPE|ADD COLUMN|ALTER COLUMN/i);
    const created = [...code.matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1]);
    expect(created.sort()).toEqual([...NEW_MODELS].sort());
    const types = [...code.matchAll(/CREATE TYPE "(\w+)"/g)].map((m) => m[1]);
    expect(types.sort()).toEqual([...NEW_ENUMS].sort());
  });

  it("every foreign key is RESTRICT, never cascades, and financial history cannot be deleted", () => {
    const fks = [...code.matchAll(/FOREIGN KEY[^;]*;/g)].map((m) => m[0]);
    expect(fks).toHaveLength(3);
    for (const fk of fks) expect(fk).toMatch(/ON DELETE RESTRICT ON UPDATE CASCADE;$/);
    expect(code).not.toMatch(/ON DELETE (CASCADE|SET NULL|SET DEFAULT)/i);
    expect(model("ProviderExecutionAttempt")).not.toMatch(/onDelete:\s*(Cascade|SetNull)/);
    expect(code).toMatch(/CREATE TRIGGER "ProviderExecutionAttempt_no_delete" BEFORE DELETE/);
  });

  it("is independent of customer credit accounting", () => {
    expect(code).not.toMatch(/CreditLedgerEntry|WorkspaceCreditBalance|GenerationQuote"\s*\(/);
    for (const m of NEW_MODELS)
      expect(model(m).replace(/\/\/.*$/gm, "")).not.toMatch(/Credit|Ledger/);
  });

  it("migration columns match the Prisma models exactly", () => {
    for (const m of NEW_MODELS) {
      const sql = tableSql(m);
      const cols = scalarFields(m);
      expect(cols.length).toBeGreaterThan(2);
      for (const c of cols) expect(sql, `${m}.${c}`).toMatch(new RegExp(`^\\s{4}"${c}" `, "m"));
      const sqlCols = [...sql.matchAll(/^\s{4}"(\w+)" /gm)].map((x) => x[1]);
      expect(sqlCols.sort()).toEqual([...cols].sort());
    }
  });

  it("migration enums match the schema enums", () => {
    for (const name of NEW_ENUMS) {
      const inSql = code
        .match(new RegExp(`CREATE TYPE "${name}" AS ENUM \\(([^)]*)\\)`))![1]!
        .split(",")
        .map((v) => v.trim().replace(/'/g, ""));
      expect(inSql).toEqual(enumBody(name));
    }
  });

  it("adds no column to any existing model: only virtual back-relations on User, Workspace and GenerationJob", () => {
    for (const m of ["User", "Workspace", "GenerationJob"]) {
      const rel = model(m)
        .split("\n")
        .filter((l) => /ProviderExecutionAttempt/.test(l) && !/^\s*\/\//.test(l));
      expect(rel).toHaveLength(1);
      expect(rel[0]).toMatch(/ProviderExecutionAttempts?\??(\[\])?\s*$/);
    }
  });

  it("enforces at most ONE send authorization per job with a database unique index", () => {
    expect(model("ProviderExecutionAttempt")).toMatch(/jobId\s+String\s+@unique/);
    expect(code).toMatch(/CREATE UNIQUE INDEX "ProviderExecutionAttempt_jobId_key" ON "ProviderExecutionAttempt"\("jobId"\)/);
  });

  it("states are the approved set and the default does not imply a network request was transmitted", () => {
    expect(enumBody("ProviderExecutionAttemptState")).toEqual([
      "SEND_AUTHORIZED",
      "COMPLETED_KNOWN_COST",
      "FAILED_KNOWN_COST",
      "UNKNOWN_COST",
      "PROVEN_NOT_SENT",
    ]);
    expect(tableSql("ProviderExecutionAttempt")).toMatch(/"state" "ProviderExecutionAttemptState" NOT NULL DEFAULT 'SEND_AUTHORIZED'/);
    expect(enumBody("ProviderExecutionAttemptState")).not.toContain("SENT");
  });

  it("money is BIGINT micro-USD (no float or numeric); cost is nullable so unknown is distinct from zero", () => {
    const t = tableSql("ProviderExecutionAttempt");
    expect(t).toMatch(/"estimatedCeilingMicroUsd" BIGINT NOT NULL,/);
    expect(t).toMatch(/"actualProviderCostMicroUsd" BIGINT,/); // nullable, no default
    expect(t).not.toMatch(/"actualProviderCostMicroUsd"[^,]*DEFAULT/);
    expect(norm(t)).not.toMatch(/DOUBLE PRECISION|DECIMAL|NUMERIC|REAL\b|FLOAT/i);
    const c = tableSql("ProviderSpendCounter");
    expect(c).toMatch(/"reservedMicroUsd" BIGINT NOT NULL DEFAULT 0,/);
    expect(c).toMatch(/"settledMicroUsd" BIGINT NOT NULL DEFAULT 0,/);
    expect(norm(c)).not.toMatch(/DOUBLE PRECISION|DECIMAL|NUMERIC|REAL\b|FLOAT/i);
  });

  it("known cost exists exactly in the known-cost states, and an overrun above the ceiling is never rejected", () => {
    const t = norm(tableSql("ProviderExecutionAttempt"));
    expect(t).toContain(`("actualProviderCostMicroUsd" IS NOT NULL) = ("state" IN ('COMPLETED_KNOWN_COST', 'FAILED_KNOWN_COST', 'PROVEN_NOT_SENT'))`);
    expect(t).toContain(`"actualProviderCostMicroUsd" IS NULL OR "actualProviderCostMicroUsd" >= 0`);
    // No constraint may compare the actual cost to the ceiling.
    expect(t).not.toMatch(/"actualProviderCostMicroUsd" <=? "estimatedCeilingMicroUsd"/);
    expect(t).not.toMatch(/"estimatedCeilingMicroUsd" >=? "actualProviderCostMicroUsd"/);
    expect(t).toContain(`"estimatedCeilingMicroUsd" > 0`);
  });

  it("counters use NOT NULL composite identity, nonnegative amounts and UTC period formats", () => {
    const c = tableSql("ProviderSpendCounter");
    for (const col of ["scope", "scopeKey", "periodKey"]) expect(c).toMatch(new RegExp(`"${col}" [^,]* NOT NULL,`));
    expect(code).toMatch(/CREATE UNIQUE INDEX "ProviderSpendCounter_scope_scopeKey_periodKey_key" ON "ProviderSpendCounter"\("scope", "scopeKey", "periodKey"\)/);
    expect(norm(c)).toContain(`"reservedMicroUsd" >= 0 AND "settledMicroUsd" >= 0`);
    expect(enumBody("ProviderSpendCounterScope")).toEqual([
      "GLOBAL_DAILY_SPEND",
      "USER_DAILY_SPEND",
      "USER_MONTHLY_SPEND",
      "GLOBAL_DAILY_FAILED_COST",
    ]);
  });

  it("the in-flight gate holds no accounting state and is unique per key (cross-period mutex)", () => {
    const g = tableSql("ProviderSendGate");
    expect(sqlColumns(g)).toEqual(["createdAt", "gateKey", "id"]);
    expect(code).toMatch(/CREATE UNIQUE INDEX "ProviderSendGate_gateKey_key" ON "ProviderSendGate"\("gateKey"\)/);
  });

  it("stores no secret, prompt, script or raw provider body column", () => {
    for (const m of NEW_MODELS)
      for (const col of scalarFields(m))
        expect(col).not.toMatch(/apiKey|secret|token(?!s)|password|prompt|script|rawText|response|body|header|connection/i);
  });

  it("carries the insert, update and delete triggers that enforce the state matrix and immutability", () => {
    for (const t of ["before_insert", "before_update", "no_delete"])
      expect(code).toMatch(new RegExp(`CREATE FUNCTION "provider_execution_attempt_${t}"\\(\\)`));
    const upd = code.slice(code.indexOf(`CREATE FUNCTION "provider_execution_attempt_before_update"`));
    expect(upd).toMatch(/terminal and cannot change/);
    expect(upd).toMatch(/only a manual administrative reconciliation can prove a request was not sent/);
    expect(upd).toMatch(/resolving UNKNOWN_COST requires a reconciliation source/);
  });
});

function sqlColumns(table: string): string[] {
  return [...table.matchAll(/^\s{4}"(\w+)" /gm)].map((m) => m[1]!).sort();
}
