import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** UX-3C.5C/5D (D-N5). Static validation of the additive migration and the Prisma model. It cannot execute SQL; applying it is user-controlled. */
const PRISMA = join(__dirname, "..", "prisma");
const MIG = "20261216000000_ux3c5cd_canonical_brief_revision_provenance";
const raw = readFileSync(join(PRISMA, "migrations", MIG, "migration.sql"), "utf8");
const sql = raw.replace(/^\s*--.*$/gm, "");
const schema = readFileSync(join(PRISMA, "schema.prisma"), "utf8");
const model = schema.match(/\nmodel CanonicalBriefVersion \{[\s\S]*?\n\}/)![0];

describe("UX-3C.5C/5D migration", () => {
  it("applies directly before the history-visibility migration", () => {
    const names = readdirSync(join(PRISMA, "migrations")).filter((n) => /^\d{14}_/.test(n)).sort();
    expect(names.indexOf(MIG)).toBeGreaterThan(0);
    expect(names[names.indexOf(MIG) + 1]).toBe("20261220000000_ux3c5cd_canonical_brief_history_hidden");
  });
  it("only adds three columns to CanonicalBriefVersion", () => {
    const statements = sql.split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(3);
    for (const s of statements) expect(s).toMatch(/^ALTER TABLE "CanonicalBriefVersion" ADD COLUMN /);
  });
  it("is additive and non-destructive: no DROP, UPDATE, DELETE, RENAME, ALTER COLUMN, TYPE change, index or new table", () => {
    expect(sql).not.toMatch(/\b(DROP|UPDATE|DELETE|TRUNCATE|RENAME|CREATE\s+(TABLE|INDEX|UNIQUE)|ALTER\s+COLUMN|SET\s+NOT\s+NULL|ADD\s+CONSTRAINT)\b/i);
  });
  it("existing rows stay valid: revision has a default, the others are nullable", () => {
    expect(sql).toMatch(/"revision" INTEGER NOT NULL DEFAULT 1/);
    expect(sql).toMatch(/"seedProvenanceJson" JSONB(?!\s+NOT NULL)/);
    expect(sql).toMatch(/"discardedAt" TIMESTAMP\(3\)(?!\s+NOT NULL)/);
  });
  it("matches the Prisma model", () => {
    expect(model).toMatch(/revision\s+Int\s+@default\(1\)/);
    expect(model).toMatch(/seedProvenanceJson\s+Json\?/);
    expect(model).toMatch(/discardedAt\s+DateTime\?/);
  });
  it("introduces no outcomes table", () => {
    expect(schema).not.toMatch(/\nmodel \w*Outcome\w* \{/);
  });
});
