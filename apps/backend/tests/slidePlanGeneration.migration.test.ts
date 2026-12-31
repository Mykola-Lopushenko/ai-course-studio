import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A4-R3-4A. Static checks of the D6 migration (no database needed): it is a single additive partial unique index with
 * the exact scope, and its status list, name and target convention agree with the code that depends on them.
 * What this CANNOT show - that PostgreSQL accepts and enforces it, and what error shape Prisma reports - is covered by
 * slidePlanGeneration.postgres.integration.test.ts (opt-in).
 */
const PRISMA = join(__dirname, "..", "prisma");
const MIG = "20261119230000_r3_4a_active_slide_plan_job_unique";
const sql = readFileSync(join(PRISMA, "migrations", MIG, "migration.sql"), "utf8");
const code = sql.replace(/^\s*--.*$/gm, "");
const gen = readFileSync(join(__dirname, "..", "src", "modules", "generation", "slidePlanGeneration.ts"), "utf8");
const schema = readFileSync(join(PRISMA, "schema.prisma"), "utf8");
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

describe("R3-4A D6 migration", () => {
  it("exists, follows the naming convention, and later migrations may follow it (A4-R3-4C.1 added one)", () => {
    const dirs = readdirSync(join(PRISMA, "migrations")).filter((d) => /^\d{14}_/.test(d)).sort();
    expect(dirs).toContain(MIG);
    expect(MIG).toMatch(/^\d{14}_[a-z0-9_]+$/);
  });
  it("is one additive statement: a single CREATE UNIQUE INDEX, nothing destructive, nothing for other tables", () => {
    const statements = code.split(";").map(norm).filter(Boolean);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^CREATE UNIQUE INDEX "GenerationJob_active_slide_plan_per_lesson_key" ON "GenerationJob" \("targetId"\) WHERE /);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|ALTER|INSERT|CASCADE|TRIGGER|FUNCTION)\b/i);
    expect(code.match(/"GenerationJob"/g)).toHaveLength(1); // the table; the index name is a different identifier
    expect(code).not.toMatch(/"(Lesson|Course|ScriptVersion|SlidePlanVersion|GenerationQuote)"/);
  });
  it("is scoped to slide_plan + Lesson targets with a non-null target, so legacy NULL-target rows cannot violate it", () => {
    const where = norm(code.slice(code.indexOf("WHERE")));
    expect(where).toContain(`"stage" = 'slide_plan'`);
    expect(where).toContain(`"targetType" = 'Lesson'`);
    expect(where).toContain(`"targetId" IS NOT NULL`);
  });
  it("covers exactly the non-terminal statuses, matching the code and the Prisma enum", () => {
    const m = /"status" IN \(([^)]*)\)/.exec(code)!;
    const sqlStatuses = m[1]!.split(",").map((x) => x.trim().replace(/'/g, "")).sort();
    const codeList = /SLIDE_PLAN_ACTIVE_STATUSES\s*=\s*\[([^\]]*)\]/.exec(gen)![1]!.split(",").map((x) => x.trim().replace(/"/g, "")).sort();
    expect(sqlStatuses).toEqual(["CANCEL_REQUESTED", "PAUSED_FOR_CREDITS", "QUEUED", "RUNNING"]);
    expect(codeList).toEqual(sqlStatuses);
    const enumBody = /enum GenerationJobStatus \{([^}]*)\}/.exec(schema)![1]!;
    const enumValues = [...enumBody.matchAll(/^\s*([A-Z_]+)\s*$/gm)].map((x) => x[1]!);
    for (const s of sqlStatuses) expect(enumValues).toContain(s);
    for (const terminal of ["SUCCEEDED", "FAILED", "FAILED_VALIDATION", "CANCELLED"]) {
      expect(enumValues).toContain(terminal);
      expect(sqlStatuses).not.toContain(terminal);
    }
  });
  it("the index name and target type used by the code match the migration", () => {
    const name = /ACTIVE_SLIDE_PLAN_JOB_INDEX\s*=\s*"([^"]+)"/.exec(gen)![1]!;
    expect(code).toContain(`"${name}"`);
    expect(/SLIDE_PLAN_TARGET_TYPE\s*=\s*"([^"]+)"/.exec(gen)![1]).toBe("Lesson");
  });
  it("schema.prisma documents the index Prisma cannot model, and adds no model or field", () => {
    expect(schema).toContain("GenerationJob_active_slide_plan_per_lesson_key");
    expect(schema).toContain("20261119230000_r3_4a_active_slide_plan_job_unique");
    const model = /model GenerationJob \{[\s\S]*?\n\}/.exec(schema)![0];
    expect(model).not.toMatch(/@@unique\(\[[^\]]*targetId/);
    expect(model).toContain("@@unique([courseId, stage, idempotencyKey])"); // existing constraint untouched
  });
});
