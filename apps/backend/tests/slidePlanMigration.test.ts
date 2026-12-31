import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  planValidationStateSchema,
  slidePlanRenderModeSchema,
  slidePlanReviewStatusSchema,
} from "@ai-course-builder/shared";

/**
 * P3B-2B.10B. Static checks of the Slide Plan v2 migration and Prisma schema. They cannot execute SQL; the triggers
 * themselves are exercised by slidePlanPersistence.postgres.integration.test.ts (opt-in, real Postgres).
 */
const PRISMA = join(__dirname, "..", "prisma");
const MIG = "20261115000000_p3b_2b_10b_slide_plan_persistence";
const sqlRaw = readFileSync(join(PRISMA, "migrations", MIG, "migration.sql"), "utf8");
const sql = sqlRaw.replace(/^\s*--.*$/gm, "");
const schema = readFileSync(join(PRISMA, "schema.prisma"), "utf8");
const model = (name: string) =>
  schema.match(new RegExp(`\\nmodel ${name} \\{[\\s\\S]*?\\n\\}`))![0];
const enumBody = (name: string) =>
  [
    ...schema
      .match(new RegExp(`\\nenum ${name} \\{([\\s\\S]*?)\\n\\}`))![1]!
      .matchAll(/^\s*([A-Z_]+)\s*$/gm),
  ].map((m) => m[1]);
const stmts = sql
  .split(/;\s*\n/)
  .map((s) => s.trim())
  .filter(Boolean);

describe("migration is additive and non-destructive", () => {
  it("exists, keeps the repo's naming convention, and does not need to be the newest migration", () => {
    const dirs = readdirSync(join(PRISMA, "migrations"))
      .filter((d) => /^\d{14}_/.test(d))
      .sort();
    expect(dirs).toContain(MIG);
    // later, unrelated migrations (e.g. the VideoVersion.durationSeconds fix) may follow it
    expect(dirs.indexOf(MIG)).toBeGreaterThan(
      dirs.indexOf("20261102000000_task15a_video_generation_foundation"),
    );
  });
  it("contains no DROP, TRUNCATE, DELETE, data UPDATE or type rewrite", () => {
    expect(sql).not.toMatch(
      /\bDROP\b|\bTRUNCATE\b|\bDELETE\s+FROM\b|\bALTER\s+COLUMN\b|\bRENAME\b/i,
    );
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).not.toMatch(/ON DELETE CASCADE/i);
  });
  it("alters no existing table except adding two Lesson columns, and never touches v1 slide tables", () => {
    const alters = stmts.filter((s) => /^ALTER TABLE/.test(s) && !/ADD CONSTRAINT/.test(s));
    expect(alters).toHaveLength(1);
    expect(alters[0]).toMatch(
      /^ALTER TABLE "Lesson" ADD COLUMN\s+"approvedSlidePlanVersionId" TEXT,\s*ADD COLUMN\s+"lastSlidePlanVersionNumber" INTEGER NOT NULL DEFAULT 0$/,
    );
    const fkTables = stmts
      .filter((s) => /ADD CONSTRAINT .* FOREIGN KEY/.test(s))
      .map((s) => s.match(/^ALTER TABLE "(\w+)"/)![1]);
    expect(new Set(fkTables)).toEqual(
      new Set(["Lesson", "SlidePlanVersion", "SlidePlanReviewDecision", "SlidePlanRender"]),
    );
    expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX [^;]*ON "(?!SlidePlan|Lesson)/);
    for (const forbidden of ["SlideDeckVersion", "AudioVersion", "VideoVersion"])
      expect(sql).not.toContain(`"${forbidden}"`);
  });
  it("creates exactly the three tables and five enums", () => {
    expect([...sql.matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1])).toEqual([
      "SlidePlanVersion",
      "SlidePlanReviewDecision",
      "SlidePlanRender",
    ]);
    expect([...sql.matchAll(/CREATE TYPE "(\w+)"/g)].map((m) => m[1])).toHaveLength(5);
  });
  it("every new foreign key is RESTRICT (history is never cascaded); the only SET NULL is the Lesson pointer", () => {
    const fks = stmts.filter((s) => /FOREIGN KEY/.test(s));
    expect(fks.length).toBe(11);
    for (const fk of fks) {
      if (fk.includes('"Lesson_approvedSlidePlanVersionId_fkey"'))
        expect(fk).toMatch(/ON DELETE SET NULL/);
      else expect(fk).toMatch(/ON DELETE RESTRICT/);
    }
  });
});

describe("database-level integrity is declared", () => {
  it("has the uniqueness constraints", () => {
    for (const n of [
      "Lesson_approvedSlidePlanVersionId_key",
      "SlidePlanVersion_generationJobId_key",
      "SlidePlanVersion_lessonId_version_key",
      "SlidePlanDecision_plan_item_revision_key",
      "SlidePlanDecision_plan_reviewer_request_key",
      "SlidePlanRender_artifactId_key",
    ])
      expect(sql).toMatch(new RegExp(`CREATE UNIQUE INDEX "${n}"`));
    for (const m of sql.matchAll(/(?:INDEX|CONSTRAINT) "(\w+)"/g))
      expect(m[1]!.length).toBeLessThanOrEqual(63);
  });
  it("has the CHECK constraints for status, staleness, fingerprints and render mode", () => {
    for (const n of [
      "SlidePlanVersion_status_matches_validation",
      "SlidePlanVersion_approvedAt_matches_status",
      "SlidePlanVersion_staleAt_matches_flag",
      "SlidePlanVersion_stale_not_approved",
      "SlidePlanVersion_fingerprints_hex",
      "SlidePlanReviewDecision_fingerprint_hex",
      "SlidePlanRender_decision_set_by_mode",
    ])
      expect(sql).toContain(`CONSTRAINT "${n}" CHECK`);
  });
  it("makes decisions and renders append-only and plans non-deletable", () => {
    expect(sql).toMatch(
      /CREATE TRIGGER "SlidePlanReviewDecision_append_only" BEFORE UPDATE OR DELETE/,
    );
    expect(sql).toMatch(/CREATE TRIGGER "SlidePlanRender_append_only" BEFORE UPDATE OR DELETE/);
    expect(sql).toMatch(/CREATE TRIGGER "SlidePlanVersion_no_delete" BEFORE DELETE/);
    expect(sql).toMatch(/CREATE TRIGGER "SlidePlanVersion_before_update" BEFORE UPDATE/);
  });
  it("assigns revision order and decidedAt on the server and binds decisions to the plan snapshot", () => {
    expect(sql).toMatch(/NEW\."revision" <> COALESCE\(prev_revision, 0\) \+ 1/);
    expect(sql).toMatch(/NEW\."decidedAt" := now_utc/);
    expect(sql).toMatch(/clock_timestamp\(\)/);
    expect(sql).toMatch(/prev_at \+ interval '1 millisecond'/);
    expect(sql).toMatch(/e ->> 'fingerprint' = NEW\."itemFingerprint"/);
    expect(sql).toMatch(/NEW\."scriptVersionId" <> plan_script/);
  });
  it("gates strict renders and the lesson pointer on an approved, non-stale plan", () => {
    expect(sql).toMatch(/NEW\."mode" = 'STRICT' AND \(plan_status <> 'APPROVED' OR plan_stale\)/);
    expect(sql).toMatch(/p\."approvalStatus" = 'APPROVED'\s+AND NOT p\."isStale"/);
    expect(sql).toMatch(
      /CREATE TRIGGER "Lesson_approved_slide_plan_update" BEFORE UPDATE ON "Lesson"\s+FOR EACH ROW WHEN/,
    );
  });
  it("forbids new plans from being born approved or stale", () => {
    expect(sql).toMatch(
      /NEW\."approvalStatus" = 'APPROVED' OR NEW\."approvedAt" IS NOT NULL OR NEW\."isStale"/,
    );
  });
});

describe("Prisma schema", () => {
  it("enum values mirror the shared contracts", () => {
    expect(enumBody("SlidePlanApprovalStatus")).toEqual([...slidePlanReviewStatusSchema.options]);
    expect([...enumBody("SlidePlanValidationState")].sort()).toEqual(
      [...planValidationStateSchema.options].sort(),
    );
    expect(enumBody("SlidePlanRenderMode")).toEqual(
      slidePlanRenderModeSchema.options.map((o) => o.toUpperCase()),
    );
  });
  it("migration enums match the schema enums", () => {
    for (const name of [
      "SlidePlanSourceType",
      "SlidePlanValidationState",
      "SlidePlanApprovalStatus",
      "SlidePlanDecisionValue",
      "SlidePlanRenderMode",
    ]) {
      const inSql = sql
        .match(new RegExp(`CREATE TYPE "${name}" AS ENUM \\(([^)]*)\\)`))![1]!
        .split(",")
        .map((v) => v.trim().replace(/'/g, ""));
      expect(inSql).toEqual(enumBody(name));
    }
  });
  it("new models never cascade and history models carry no updatedAt", () => {
    for (const m of ["SlidePlanVersion", "SlidePlanReviewDecision", "SlidePlanRender"])
      expect(model(m)).not.toMatch(/onDelete:\s*Cascade/);
    expect(model("SlidePlanReviewDecision")).not.toMatch(/updatedAt/);
    expect(model("SlidePlanRender")).not.toMatch(/updatedAt/);
    expect(model("SlidePlanVersion")).toMatch(/@@unique\(\[lessonId, version\]\)/);
    expect(model("SlidePlanReviewDecision")).toMatch(/revision/);
  });
  it("v1 slide pointers and models are untouched", () => {
    const lesson = model("Lesson");
    expect(lesson).toMatch(/approvedSlideDeckVersionId\s+String\?\s+@unique/);
    expect(lesson).toMatch(/approvedSlidePlanVersionId\s+String\?\s+@unique/);
    const deck = model("SlideDeckVersion");
    expect(deck).not.toMatch(/SlidePlan/);
    expect(deck).toMatch(/@@unique\(\[lessonId, version\]\)/);
  });
});
