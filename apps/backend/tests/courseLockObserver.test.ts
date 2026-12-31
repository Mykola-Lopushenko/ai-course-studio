import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COURSE_LOCK_STATEMENT, courseLockWaiters, formatDiagnostics, isTransitivelyBlockedBy, type ActivityRow } from "./courseLockObserver";

/** R5.FIX5.Q. Pure (no database) tests of the contention observer's logic. They run in the ordinary offline suite. */
const LOCK_SQL = `SELECT id FROM "Course" WHERE id = $1 AND "workspaceId" = $2 FOR NO KEY UPDATE`;
const row = (pid: number, over: Partial<ActivityRow> = {}): ActivityRow => ({ pid, state: "active", waitEventType: "Lock", waitEvent: "transactionid", blockers: [], query: LOCK_SQL, xactAgeMs: 5, ...over });
const HOLDER = 100;
const holder = row(HOLDER, { state: "idle in transaction", waitEventType: "Client", waitEvent: "ClientRead", query: "SELECT pg_backend_pid() AS pid" });

describe("course lock observer (pure logic)", () => {
  it("counts the FIRST waiter (blocked by the holder) and the SECOND waiter (blocked only by the first: PostgreSQL's tuple-lock queue)", () => {
    const rows = [holder, row(201, { blockers: [HOLDER] }), row(202, { waitEvent: "tuple", blockers: [201] })];
    expect(courseLockWaiters(rows, HOLDER)).toEqual([201, 202]);
    // the OLD observer's direct-only rule would have seen one waiter and timed out
    expect(rows.filter((r) => r.blockers.includes(HOLDER))).toHaveLength(1);
  });

  it("follows longer chains and is cycle-safe", () => {
    const chain = [holder, row(1, { blockers: [HOLDER] }), row(2, { blockers: [1] }), row(3, { blockers: [2] })];
    expect(courseLockWaiters(chain, HOLDER)).toEqual([1, 2, 3]);
    const cycle = [row(1, { blockers: [2] }), row(2, { blockers: [1] })];
    expect(isTransitivelyBlockedBy(cycle, 1, HOLDER)).toBe(false);
    expect(courseLockWaiters(cycle, HOLDER)).toEqual([]);
  });

  it("never counts the holder, an unrelated waiter, a non-Lock wait, or a statement that is not the Course lock", () => {
    const rows = [
      holder,
      row(1, { blockers: [HOLDER] }),
      row(2, { blockers: [999] }), // blocked by somebody else's lock
      row(3, { blockers: [HOLDER], waitEventType: "IO", waitEvent: "DataFileRead" }),
      row(4, { blockers: [HOLDER], query: `UPDATE "CanonicalBriefVersion" SET "historyHiddenAt" = $1 WHERE id = $2` }),
    ];
    expect(courseLockWaiters(rows, HOLDER)).toEqual([1]);
  });

  it("a waiter whose blocker is NOT in the sampled rows is not counted (no guessing)", () => {
    expect(courseLockWaiters([row(5, { blockers: [77] })], HOLDER)).toEqual([]);
  });

  it("the statement matcher accepts the exact Course-lock text and rejects a plain Course read or a FOR UPDATE", () => {
    expect(COURSE_LOCK_STATEMENT.test(LOCK_SQL)).toBe(true);
    expect(COURSE_LOCK_STATEMENT.test(`SELECT id FROM "Course" WHERE id = $1 AND "workspaceId" = $2 FOR UPDATE`)).toBe(false);
    expect(COURSE_LOCK_STATEMENT.test(`SELECT * FROM "Course" WHERE id = $1`)).toBe(false);
  });

  it("is anchored to the REAL production statement: courses.intakeLock.ts still issues a FROM \"Course\" ... FOR NO KEY UPDATE query", () => {
    const source = readFileSync(resolve(__dirname, "../src/modules/courses/courses.intakeLock.ts"), "utf8");
    const statement = /\$queryRaw<[^>]*>`\s*(SELECT id FROM "Course"[\s\S]*?FOR NO KEY UPDATE)`/.exec(source);
    expect(statement, "lockCourseForWrite's lock statement changed: update COURSE_LOCK_STATEMENT").not.toBeNull();
    expect(COURSE_LOCK_STATEMENT.test(statement![1]!.replace(/\s+/g, " "))).toBe(true);
  });

  it("diagnostics are bounded, name the holder, waiters, wait events and blockers, and carry no credentials", () => {
    const text = formatDiagnostics(HOLDER, [holder, row(201, { blockers: [HOLDER] }), row(202, { waitEvent: "tuple", blockers: [201] })], [{ pid: 202, locktype: "tuple", mode: "ExclusiveLock", relation: '"Course"' }]);
    expect(text).toContain("pid 100 (HOLDER)");
    expect(text).toContain("blockedBy=[100]");
    expect(text).toContain("blockedBy=[201]");
    expect(text).toContain('pid 202 waits tuple/ExclusiveLock on "Course"');
    expect(text).toContain("courseLockWaiters=[201,202]");
    expect(text).not.toMatch(/password|postgres(ql)?:\/\//i);
  });
});
