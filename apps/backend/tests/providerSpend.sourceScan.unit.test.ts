import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifySql, extractRawSql, sqlViolation } from "./providerSpendSqlScan";

/**
 * A4-R3-4C.2.2. OFFLINE structural guards over the provider-spend sources (static text scan, no execution). They pin the
 * security-relevant shape of the code so a later edit cannot silently reopen a closed door.
 */
const dir = join(__dirname, "..", "src", "modules", "providerSpend");
const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
const src = (f: string) => readFileSync(join(dir, f), "utf8");
const code = (f: string) => src(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""); // comments removed

describe("provider spend source structure", () => {
  it("only the service and the evidence module may take the ticket-issuer capability", () => {
    for (const f of files) {
      if (f === "providerSpend.service.ts" || f === "providerSpend.evidence.ts") continue;
      expect(code(f), f).not.toMatch(/issueProviderSendTicket|takeProviderSendTicketIssuer/);
    }
    const svcUses = code("providerSpend.service.ts").match(/takeProviderSendTicketIssuer\(/g) ?? [];
    expect(svcUses.length).toBe(1);
  });
  it("R3-4C.4C.1: the sealed-evidence registrar is taken only by the transport's outcome module in production source", () => {
    const root = join(__dirname, "..", "src");
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : /\.ts$/.test(e.name) ? [join(d, e.name)] : []));
    const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const users = (name: string) => walk(root).filter((f) => strip(readFileSync(f, "utf8")).includes(name)).map((f) => f.slice(root.length + 1).replace(/\\/g, "/")).sort();
    expect(users("takeSealedEvidenceRegistrar")).toEqual(["modules/claudeTransport/claudeTransportOutcome.ts", "modules/providerSpend/providerSpend.evidence.ts"]);
    expect(users("takeOutcomeMinter")).toEqual(["modules/claudeTransport/authorizedClaudeTransport.ts", "modules/claudeTransport/claudeTransportOutcome.ts"]);
    expect(users("takeProviderSendTicketIssuer")).toEqual(["modules/providerSpend/providerSpend.evidence.ts", "modules/providerSpend/providerSpend.service.ts"]);
    // the service holds only the READ side of the evidence registry
    expect(strip(src("providerSpend.service.ts"))).not.toMatch(/takeSealedEvidenceRegistrar|genuineKnownCostEvidence/);
  });
  it("no caller-selectable gate key exists in the configuration", () => {
    expect(code("providerSpend.config.ts")).not.toMatch(/gateKey\s*[:?]/);
    expect(code("providerSpend.config.ts")).not.toMatch(/limits\.gateKey|config\.gateKey/);
  });
  it("no old per-call pricing path survives (settlement prices from the frozen snapshot only)", () => {
    for (const f of files) {
      expect(code(f), f).not.toMatch(/calculateActualCost|priceReportedUsage|VERIFIED_MODELS\[[^\]]*\]\s*\.\s*(input|output)/);
    }
    expect(code("providerSpend.evidence.ts")).toMatch(/priceUsageWithFrozenPricing/);
  });
  it("the stage binding carries no caller intent", () => {
    expect(code("slidePlanSpendBindings.ts")).not.toMatch(/\bintent\b/);
  });
  it("F-F: every raw SQL statement in the service obeys the mutation rule (scanner finds real statements, not nothing)", () => {
    const all = extractRawSql(src("providerSpend.service.ts"));
    // The scanner must actually see the statements it polices, so a broken extractor cannot pass vacuously.
    expect(all.length).toBeGreaterThanOrEqual(24);
    const cls = all.map((t) => ({ t, c: classifySql(t.sql) }));
    expect(cls.filter((x) => x.t.method === "executeRaw" && x.c.mutation).length).toBeGreaterThanOrEqual(5);
    expect(cls.filter((x) => x.t.method === "queryRaw" && x.c.mutation && x.c.returningAfterMutation).length).toBeGreaterThanOrEqual(4);
    const lockSelects = all.filter((t) => /\bFOR\s+UPDATE\b/i.test(t.sql) && !classifySql(t.sql).mutation);
    expect(lockSelects.length).toBeGreaterThanOrEqual(2); // the job lock and the gate lock are valid, non-mutating SELECT ... FOR UPDATE
    expect(all.map(sqlViolation).filter(Boolean)).toEqual([]);
  });
  it("F-F: no other provider-spend source contains raw SQL", () => {
    for (const f of files) if (f !== "providerSpend.service.ts") expect(extractRawSql(src(f)), f).toEqual([]);
  });
  it("the test-only fixed clock exists only in the service and is refused outside NODE_ENV=test", () => {
    for (const f of files) {
      if (f === "providerSpend.service.ts") continue;
      expect(code(f), f).not.toMatch(/fixed_for_tests/);
    }
    expect(code("providerSpend.service.ts")).toMatch(/NODE_ENV/);
  });
  it("the lock timeout is applied transaction-locally and only from validated configuration", () => {
    const text = code("providerSpend.service.ts");
    expect(text).toMatch(/set_config\(\s*'lock_timeout'[^)]*true\s*\)/);
    expect(text).not.toMatch(/SET\s+lock_timeout/i);
  });
  it("the anomaly observer is invoked through the async-safe emitter only", () => {
    const text = code("providerSpend.service.ts");
    const direct = text.match(/deps\.onAnomaly\??\.?\(/g) ?? [];
    expect(direct.length).toBeLessThanOrEqual(1);
  });
  it("source files contain no obvious credential material", () => {
    for (const f of files) expect(src(f), f).not.toMatch(/sk-ant-[A-Za-z0-9]{8,}|postgres(ql)?:\/\/[^\s'"`]*:[^\s'"`@]+@/);
  });
});

describe("SQL mutation detection (scanner self-tests)", () => {
  const q = (sql: string) => sqlViolation({ method: "queryRaw", sql, line: 1 });
  const e = (sql: string) => sqlViolation({ method: "executeRaw", sql, line: 1 });

  describe("valid statements are accepted", () => {
    it.each([
      ["plain SELECT", `SELECT "id" FROM "T" WHERE "a" = $1`],
      ["SELECT ... FOR UPDATE (the reported false positive)", `SELECT "id" FROM "ProviderSendGate" WHERE "gateKey" = $1 FOR UPDATE`],
      ["FOR UPDATE across lines and extra spaces", `SELECT 1 FROM "T"\n   FOR\n    UPDATE\n`],
      ["FOR NO KEY UPDATE", `SELECT 1 FROM "T" FOR NO KEY UPDATE`],
      ["FOR UPDATE OF alias SKIP LOCKED", `SELECT j."id" FROM "J" j JOIN "Q" q ON q."id" = j."quoteId" FOR UPDATE OF j SKIP LOCKED`],
      ["FOR SHARE and FOR KEY SHARE", `SELECT 1 FROM "T" FOR SHARE; `],
      ["lowercase for update", `select 1 from "T" for update`],
      ["keyword only in a comment", `-- UPDATE or INSERT INTO are only words here\nSELECT 1`],
      ["keyword only in a block comment", `/* DELETE FROM x */ SELECT 1`],
      ["keyword only in a string literal", `SELECT 'UPDATE', 'INSERT INTO t' AS "x"`],
      ["keyword only in a quoted identifier", `SELECT "update" FROM "T"`],
      ["UPDATE with RETURNING through $queryRaw", `UPDATE "A" SET "state" = 'X' WHERE "id" = $1 AND "state" = 'Y' RETURNING "id"`],
      ["UPDATE ... FOR UPDATE SKIP LOCKED subselect with RETURNING (sweeper form)", `UPDATE "A" SET "state" = 'U' WHERE "id" IN (SELECT "id" FROM "A" WHERE "s" = 'S' ORDER BY "id" LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING "id", "jobId"`],
      ["CTE locking SELECT then UPDATE ... RETURNING", `WITH s AS (SELECT "id" FROM "T" FOR UPDATE) UPDATE "T" SET "a" = 1 FROM s WHERE "T"."id" = s."id" RETURNING "T"."id"`],
      ["CTE INSERT ... RETURNING consumed by a SELECT", `WITH i AS (INSERT INTO "T" ("a") VALUES ($1) RETURNING "id") SELECT "id" FROM i`],
      ["INSERT ... ON CONFLICT DO UPDATE ... RETURNING", `INSERT INTO "T" ("id") VALUES ($1) ON CONFLICT ("id") DO UPDATE SET "a" = 1 RETURNING "id"`],
    ])("queryRaw accepts: %s", (_n, sql) => {
      expect(q(sql)).toBeNull();
    });
    it.each([
      ["INSERT without RETURNING", `INSERT INTO "T" ("a") VALUES ($1) ON CONFLICT DO NOTHING`],
      ["UPDATE without RETURNING", `UPDATE "T" SET "a" = 1 WHERE "id" = $1`],
      ["DELETE", `DELETE FROM "T" WHERE "id" = $1`],
      ["SELECT FOR UPDATE", `SELECT 1 FROM "T" FOR UPDATE`],
    ])("executeRaw accepts: %s", (_n, sql) => {
      expect(e(sql)).toBeNull();
    });
  });

  describe("violations are rejected (the invariant is not weakened)", () => {
    it.each([
      ["INSERT without RETURNING", `INSERT INTO "T" ("a") VALUES ($1)`],
      ["INSERT ... ON CONFLICT DO NOTHING without RETURNING", `INSERT INTO "T" ("a") VALUES ($1) ON CONFLICT DO NOTHING`],
      ["UPDATE without RETURNING", `UPDATE "T" SET "a" = 1 WHERE "id" = $1`],
      ["DELETE without RETURNING", `DELETE FROM "T" WHERE "id" = $1`],
      ["MERGE without RETURNING", `MERGE INTO "T" USING "U" ON true WHEN MATCHED THEN DO NOTHING`],
      ["UPDATE that hides behind FOR UPDATE in a subselect, no RETURNING", `UPDATE "T" SET "a" = 1 WHERE "id" IN (SELECT "id" FROM "T" FOR UPDATE SKIP LOCKED)`],
      ["CTE locking SELECT then UPDATE, no RETURNING", `WITH s AS (SELECT "id" FROM "T" FOR UPDATE) UPDATE "T" SET "a" = 1 FROM s WHERE "T"."id" = s."id"`],
      ["CTE INSERT with no RETURNING, consumed by SELECT", `WITH i AS (INSERT INTO "T" ("a") VALUES ($1)) SELECT 1`],
      ["RETURNING only inside a comment", `/* RETURNING "id" */ UPDATE "T" SET "a" = 1`],
      ["RETURNING only in a line comment", `UPDATE "T" SET "a" = 1 -- RETURNING "id"`],
      ["RETURNING only inside a string literal", `UPDATE "T" SET "a" = 'RETURNING'`],
      ["RETURNING of an EARLIER CTE does not cover a LATER mutation", `WITH d AS (DELETE FROM "T" RETURNING "id") UPDATE "U" SET "a" = 1 WHERE "id" IN (SELECT "id" FROM d)`],
      ["lowercase update without returning", `update "T" set "a" = 1`],
    ])("queryRaw rejects: %s", (_n, sql) => {
      expect(q(sql), sql).not.toBeNull();
    });
    it("the Unsafe variants are never allowed", () => {
      expect(sqlViolation({ method: "queryRawUnsafe", sql: "", line: 1 })).not.toBeNull();
      expect(sqlViolation({ method: "executeRawUnsafe", sql: "", line: 1 })).not.toBeNull();
    });
  });

  describe("extraction", () => {
    it("handles direct templates, generics, Prisma.sql wrappers and nested interpolations", () => {
      const code = [
        "await tx.$queryRaw`SELECT 1 FOR UPDATE`;",
        "const a = await tx.$queryRaw<{ id: string; n: bigint | null }[]>`UPDATE \"T\" SET \"a\" = ${x} RETURNING \"id\"`;",
        "const b = await tx.$queryRaw<Row[]>(Prisma.sql`SELECT \"id\" FROM \"T\" ${filter}`);",
        "await tx.$executeRaw`INSERT INTO \"T\" (\"id\") VALUES (${`psc-${randomUUID()}`}, ${f({ k: `x${1}` })})`;",
        "// $queryRaw mentioned in a comment without a template",
        "const t: typeof $queryRaw = null;",
      ].join("\n");
      const r = extractRawSql(code);
      expect(r.map((x) => x.method)).toEqual(["queryRaw", "queryRaw", "queryRaw", "executeRaw"]);
      expect(r[1]!.sql).toContain("RETURNING");
      expect(r[3]!.sql).toMatch(/VALUES \(\$1, \$2\)$/);
      expect(r.map((x) => x.line)).toEqual([1, 2, 3, 4]);
      expect(r.map(sqlViolation)).toEqual([null, null, null, null]);
    });
    it("detects the exact previously-failing statement as valid and a real mutation as invalid", () => {
      const ok = extractRawSql('await tx.$queryRaw`SELECT "id" FROM "ProviderSendGate" WHERE "gateKey" = ${stageBinding.gateKey} FOR UPDATE`;');
      expect(ok).toHaveLength(1);
      expect(sqlViolation(ok[0]!)).toBeNull();
      const bad = extractRawSql('await tx.$queryRaw`UPDATE "ProviderSpendCounter" SET "reservedMicroUsd" = 0 WHERE "id" = ${id}`;');
      expect(sqlViolation(bad[0]!)).toMatch(/executeRaw/);
    });
    it("handles a generic argument that contains semicolons, and reports (never skips) a call it cannot inspect", () => {
      const r = extractRawSql("return tx.$queryRaw<{ id: string; jobId: string }[]>`UPDATE \"A\" SET \"s\" = 1 RETURNING \"id\"`;");
      expect(r).toHaveLength(1);
      expect(r[0]!.sql).toContain("RETURNING");
      const u = extractRawSql("await tx.$queryRaw(someSqlVariable); await tx.$executeRaw<number>(build());");
      expect(u).toHaveLength(2);
      expect(u.every((x) => x.unparsed)).toBe(true);
      expect(u.map(sqlViolation).every((v) => v !== null)).toBe(true);
    });
    it("flags the Unsafe variants wherever they appear", () => {
      const r = extractRawSql("await db.$executeRawUnsafe('DELETE FROM t'); await db.$queryRawUnsafe(sql);");
      expect(r.map(sqlViolation).every((v) => v !== null)).toBe(true);
    });
  });
});
