import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma", () => ({ prisma: {} }));

import { HIDE_REFUSAL_MESSAGE, evaluateHideEligibility, type HideCandidate, type HideContext } from "../src/modules/canonicalBrief/canonicalBrief.historyVisibility";
import { hideCanonicalBriefFromHistoryInTx } from "../src/modules/canonicalBrief/canonicalBrief.draft";
import { allocateNextCanonicalVersionNumber } from "../src/modules/canonicalBrief/canonicalBrief.lifecycle";
import { CANONICAL_HIDE_REFUSAL_CODES, hideCanonicalBriefFromHistoryResponseSchema, canonicalBriefVersionsResponseSchema } from "@ai-course-builder/shared";

const SRC = join(__dirname, "..", "src", "modules", "canonicalBrief");
const read = (f: string) => readFileSync(join(SRC, f), "utf8");

const row = (o: Partial<HideCandidate> & { id: string; version: number }): HideCandidate => ({ status: "STALE", discardedAt: null, historyHiddenAt: null, ...o });
const ctx = (o: Partial<HideContext> = {}): HideContext => ({ confirmedId: "c", confirmedVersion: 9, activeDraftId: "d", ...o });

describe("R5.FIX5.D eligibility matrix (pure, explicit, fail closed; the confirmed version is the protective boundary)", () => {
  it.each([
    ["superseded: STALE, not discarded, strictly below the confirmed version", row({ id: "s", version: 3 }), ctx(), { eligible: true, kind: "superseded" }],
    ["superseded: immediately below the confirmed version", row({ id: "s8", version: 8 }), ctx(), { eligible: true, kind: "superseded" }],
    ["discarded draft above the confirmed version", row({ id: "x", version: 12, discardedAt: new Date() }), ctx(), { eligible: true, kind: "discarded_draft" }],
    ["discarded draft below the confirmed version", row({ id: "x2", version: 4, discardedAt: new Date() }), ctx(), { eligible: true, kind: "discarded_draft" }],
    ["discarded draft when no version was ever confirmed", row({ id: "x3", version: 2, discardedAt: new Date() }), ctx({ confirmedId: null, confirmedVersion: null }), { eligible: true, kind: "discarded_draft" }],
    ["current confirmed version", row({ id: "c", version: 9, status: "APPROVED" }), ctx(), { eligible: false, reason: "CURRENT_CONFIRMED" }],
    ["current confirmed even when (corruptly) STALE", row({ id: "c", version: 9 }), ctx(), { eligible: false, reason: "CURRENT_CONFIRMED" }],
    ["active draft", row({ id: "d", version: 10, status: "IN_REVIEW" }), ctx(), { eligible: false, reason: "ACTIVE_DRAFT" }],
    ["older APPROVED (the undefined 'other' role)", row({ id: "o", version: 2, status: "APPROVED" }), ctx(), { eligible: false, reason: "NOT_HISTORICAL_STATUS" }],
    ["older WAIVED", row({ id: "w", version: 2, status: "WAIVED" }), ctx(), { eligible: false, reason: "NOT_HISTORICAL_STATUS" }],
    ["a non-active IN_REVIEW row", row({ id: "r", version: 2, status: "IN_REVIEW" }), ctx(), { eligible: false, reason: "NOT_HISTORICAL_STATUS" }],
    ["RUNNING", row({ id: "r2", version: 2, status: "RUNNING" }), ctx(), { eligible: false, reason: "NOT_HISTORICAL_STATUS" }],
    ["NOT_STARTED", row({ id: "n", version: 2, status: "NOT_STARTED" }), ctx(), { eligible: false, reason: "NOT_HISTORICAL_STATUS" }],
    ["an unexpected legacy status", row({ id: "lg", version: 2, status: "SOMETHING_ELSE" }), ctx(), { eligible: false, reason: "NOT_HISTORICAL_STATUS" }],
    ["non-discarded STALE ABOVE the confirmed version (could become the served current brief)", row({ id: "v3", version: 10 }), ctx(), { eligible: false, reason: "ABOVE_CONFIRMED_BOUNDARY" }],
    ["non-discarded STALE far above the confirmed version", row({ id: "v3b", version: 30 }), ctx(), { eligible: false, reason: "ABOVE_CONFIRMED_BOUNDARY" }],
    ["non-discarded STALE with the same number as the confirmed version", row({ id: "eq", version: 9 }), ctx(), { eligible: false, reason: "ABOVE_CONFIRMED_BOUNDARY" }],
    ["non-discarded STALE when no version was ever confirmed", row({ id: "nb", version: 1 }), ctx({ confirmedId: null, confirmedVersion: null }), { eligible: false, reason: "NO_CONFIRMED_BOUNDARY" }],
  ])("%s", (_name, candidate, context, expected) => {
    expect(evaluateHideEligibility(candidate, context)).toEqual(expected);
  });

  it("every refusal has a coded, user-safe message and none leaks an id or a number", () => {
    for (const r of Object.values(HIDE_REFUSAL_MESSAGE)) {
      expect(r.code).toMatch(/^CANONICAL_HIDE_/);
      expect(r.message).not.toMatch(/\d/);
      expect(CANONICAL_HIDE_REFUSAL_CODES as readonly string[]).toContain(r.code); // the client's closed set of definitive refusals cannot drift from the server's codes
    }
    expect(CANONICAL_HIDE_REFUSAL_CODES as readonly string[]).toContain("COURSE_ARCHIVED");
  });
});

// A tiny in-memory transaction that implements exactly the Prisma calls the service uses.
type Rec = { id: string; courseId: string; version: number; status: string; discardedAt: Date | null; historyHiddenAt: Date | null; revision: number };
function fakeTx(rows: Rec[]) {
  const writes: unknown[] = [];
  const match = (r: Rec, w: Record<string, unknown>): boolean =>
    Object.entries(w).every(([k, v]) => {
      const cur = (r as unknown as Record<string, unknown>)[k];
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const o = v as { in?: unknown[]; gt?: number };
        if (o.in) return o.in.includes(cur);
        if (o.gt !== undefined) return (cur as number) > o.gt;
        return false;
      }
      return cur === v;
    });
  const tx = {
    canonicalBriefVersion: {
      findUnique: async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null,
      findFirst: async ({ where, orderBy }: { where: Record<string, unknown>; orderBy?: { version: "desc" } }) => {
        const m = rows.filter((r) => match(r, where));
        if (orderBy) m.sort((a, b) => b.version - a.version);
        return m[0] ?? null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        writes.push({ where, data });
        const m = rows.filter((r) => match(r, where));
        for (const r of m) Object.assign(r, data);
        return { count: m.length };
      },
      update: async () => {
        throw new Error("hide must never call update()");
      },
    },
  };
  return { tx: tx as never, writes, rows };
}
const mk = (id: string, version: number, status: string, o: Partial<Rec> = {}): Rec => ({ id, courseId: "C", version, status, discardedAt: null, historyHiddenAt: null, revision: 1, ...o });
const live = { archivedAt: null, status: "IN_PROGRESS" } as never;
const example = () => [mk("v1", 1, "STALE"), mk("v2", 2, "STALE", { discardedAt: new Date("2026-01-01") }), mk("v3", 3, "STALE"), mk("v4", 4, "APPROVED")];

describe("R5.FIX5.B hideCanonicalBriefFromHistoryInTx (under the Course lock)", () => {
  it("writes ONLY historyHiddenAt: no revision bump, no status change, no other column", async () => {
    const { tx, writes, rows } = fakeTx(example());
    const out = await hideCanonicalBriefFromHistoryInTx(tx, live, "C", "v2");
    expect(out.outcome).toBe("hidden");
    expect(writes).toHaveLength(1);
    expect(Object.keys((writes[0] as { data: object }).data)).toEqual(["historyHiddenAt"]);
    expect(rows.map((r) => r.revision)).toEqual([1, 1, 1, 1]);
    expect(rows.map((r) => r.status)).toEqual(["STALE", "STALE", "STALE", "APPROVED"]);
    expect(rows.map((r) => r.version)).toEqual([1, 2, 3, 4]);
    expect(hideCanonicalBriefFromHistoryResponseSchema.safeParse(out).success).toBe(true);
  });

  it("the guarded update repeats the id, course, not-yet-hidden and STALE predicates", async () => {
    const { tx, writes } = fakeTx(example());
    await hideCanonicalBriefFromHistoryInTx(tx, live, "C", "v1");
    expect((writes[0] as { where: unknown }).where).toEqual({ id: "v1", courseId: "C", historyHiddenAt: null, status: "STALE" });
  });

  it("is idempotent and keeps the ORIGINAL timestamp on replay (no second write)", async () => {
    const { tx, writes } = fakeTx(example());
    const first = await hideCanonicalBriefFromHistoryInTx(tx, live, "C", "v2");
    const again = await hideCanonicalBriefFromHistoryInTx(tx, live, "C", "v2");
    expect(again).toEqual({ outcome: "already_hidden", versionId: "v2", historyHiddenAt: first.historyHiddenAt });
    expect(writes).toHaveLength(1);
  });

  it("refuses the current confirmed version and the active draft with 409 and writes nothing", async () => {
    const { tx, writes } = fakeTx([mk("a", 1, "STALE"), mk("b", 2, "APPROVED"), mk("c", 3, "IN_REVIEW")]);
    await expect(hideCanonicalBriefFromHistoryInTx(tx, live, "C", "b")).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_HIDE_CURRENT_CONFIRMED" });
    await expect(hideCanonicalBriefFromHistoryInTx(tx, live, "C", "c")).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_HIDE_ACTIVE_DRAFT" });
    expect(writes).toHaveLength(0);
  });

  it("refuses an archived course (even a replay) BEFORE reading the version", async () => {
    const { tx, writes } = fakeTx(example());
    await expect(hideCanonicalBriefFromHistoryInTx(tx, { archivedAt: new Date(), status: "ARCHIVED" } as never, "C", "v2")).rejects.toMatchObject({ status: 409, errorCode: "COURSE_ARCHIVED" });
    expect(writes).toHaveLength(0);
  });

  it("another course's id and an unknown id are both a plain 404", async () => {
    const { tx } = fakeTx([...example(), mk("x1", 1, "STALE", { courseId: "OTHER" })]);
    await expect(hideCanonicalBriefFromHistoryInTx(tx, live, "C", "x1")).rejects.toMatchObject({ status: 404 });
    await expect(hideCanonicalBriefFromHistoryInTx(tx, live, "C", "nope")).rejects.toMatchObject({ status: 404 });
  });

  it("P1-2 regression: V2 confirmed, V3 then V4 published (V3 stale), V3 removal is REFUSED so discarding V4 can never expose a hidden current brief", async () => {
    const { tx, writes, rows } = fakeTx([mk("v1", 1, "STALE"), mk("v2", 2, "APPROVED"), mk("v3", 3, "STALE"), mk("v4", 4, "IN_REVIEW")]);
    await expect(hideCanonicalBriefFromHistoryInTx(tx, live, "C", "v3")).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_HIDE_NOT_HISTORICAL" });
    expect(writes).toHaveLength(0);
    // after V4 is discarded the newest non-discarded row (what getCurrentCanonicalBrief serves) is V3, which was never hidden
    rows.find((r) => r.id === "v4")!.status = "STALE";
    rows.find((r) => r.id === "v4")!.discardedAt = new Date();
    const newestNonDiscarded = [...rows].filter((r) => r.discardedAt === null).sort((a, b) => b.version - a.version)[0]!;
    expect(newestNonDiscarded.id).toBe("v3");
    expect(newestNonDiscarded.historyHiddenAt).toBeNull();
    // the discarded V4 and the superseded V1 (below the confirmed V2) remain removable
    expect((await hideCanonicalBriefFromHistoryInTx(tx, live, "C", "v4")).outcome).toBe("hidden");
    expect((await hideCanonicalBriefFromHistoryInTx(tx, live, "C", "v1")).outcome).toBe("hidden");
  });

  it("no confirmed version: a non-discarded stale row is refused, a discarded one is allowed", async () => {
    const { tx } = fakeTx([mk("a", 1, "STALE"), mk("b", 2, "STALE", { discardedAt: new Date() })]);
    await expect(hideCanonicalBriefFromHistoryInTx(tx, live, "C", "a")).rejects.toMatchObject({ status: 409, errorCode: "CANONICAL_HIDE_NOT_HISTORICAL" });
    expect((await hideCanonicalBriefFromHistoryInTx(tx, live, "C", "b")).outcome).toBe("hidden");
  });

  it("a lost guard (count 0) is re-read: a concurrent identical removal is a replay, otherwise a 409 with nothing changed", async () => {
    const { tx } = fakeTx(example());
    const original = tx as unknown as { canonicalBriefVersion: { updateMany: (a: unknown) => Promise<{ count: number }>; findUnique: (a: { where: { id: string } }) => Promise<Rec | null> } };
    const stamp = new Date("2026-02-02T00:00:00Z");
    original.canonicalBriefVersion.updateMany = async () => {
      const r = await original.canonicalBriefVersion.findUnique({ where: { id: "v1" } });
      r!.historyHiddenAt = stamp;
      return { count: 0 };
    };
    expect(await hideCanonicalBriefFromHistoryInTx(tx, live, "C", "v1")).toEqual({ outcome: "already_hidden", versionId: "v1", historyHiddenAt: stamp.toISOString() });
    const { tx: tx2 } = fakeTx(example());
    (tx2 as unknown as typeof original).canonicalBriefVersion.updateMany = async () => ({ count: 0 });
    await expect(hideCanonicalBriefFromHistoryInTx(tx2, live, "C", "v1")).rejects.toMatchObject({ status: 409 });
  });

  // NOTE: this fake computes the maximum itself, so it only documents the call shape. The REAL non-reuse evidence is the PostgreSQL suite ("a removed version number is never reused").
  it("allocator call-shape documentation (NOT proof of non-reuse; see the PostgreSQL suite)", async () => {
    const all = [mk("a", 1, "APPROVED"), mk("b", 2, "STALE", { discardedAt: new Date(), historyHiddenAt: new Date() })];
    const tx = { canonicalBriefVersion: { findFirst: async () => ({ version: Math.max(...all.map((r) => r.version)) }), aggregate: async () => ({ _max: { version: 2 } }) } } as never;
    expect(await allocateNextCanonicalVersionNumber(tx, "C")).toBe(3);
  });
});

describe("R5.FIX5.B/D STRUCTURAL GUARDRAILS (source-level text checks, NOT behavioural proof)", () => {
  const draft = read("canonicalBrief.draft.ts");
  const hideSrc = draft.slice(draft.indexOf("export async function hideCanonicalBriefFromHistoryInTx"));

  it("the allocator is unchanged and filters nothing on visibility", () => {
    const lifecycle = read("canonicalBrief.lifecycle.ts");
    const fn = lifecycle.slice(lifecycle.indexOf("export async function allocateNextCanonicalVersionNumber"), lifecycle.indexOf("export async function allocateNextCanonicalVersionNumber") + 600);
    expect(fn).not.toMatch(/historyHiddenAt/);
  });

  it("hide touches no revision, no provenance, no ledger / job / quote / provider / downstream table, and never calls update()", () => {
    expect(hideSrc).not.toMatch(/REVISION_BUMP|seedProvenanceJson|creditLedger|generationJob|generationQuote|workspaceCreditBalance|providerAttempt|researchRun|strategyVersion|outlineVersion|stageProgress/i);
    expect(hideSrc).not.toMatch(/\.update\(|\.delete|deleteMany|\$executeRaw/);
  });

  it("hide runs inside the Course-first locked transaction and checks archive state first", () => {
    expect(draft).toMatch(/withCourseLockedTransaction\(prisma, workspaceId, courseId, \(tx, course\) => hideCanonicalBriefFromHistoryInTx/);
    expect(hideSrc.indexOf("assertCourseWritable(course)")).toBeGreaterThan(-1);
    expect(hideSrc.indexOf("assertCourseWritable(course)")).toBeLessThan(hideSrc.indexOf("readOwnedVersion"));
  });

  it("the version list reads every part inside ONE RepeatableRead snapshot and ranks with a parameterised window query over the complete visible history", () => {
    const list = draft.slice(draft.indexOf("export async function getCanonicalBriefVersions"), draft.indexOf("export async function getCanonicalBriefVersionDetail"));
    expect(list).toMatch(/prisma\.\$transaction\(/);
    expect(list).toMatch(/TransactionIsolationLevel\.RepeatableRead/);
    expect(list).toMatch(/ROW_NUMBER\(\) OVER \(ORDER BY "version" ASC\)/);
    expect(list).toMatch(/"historyHiddenAt" IS NULL/);
    expect(list).toMatch(/\$\{courseId\}/);
    expect(list).toMatch(/Prisma\.join\(ids\)/);
    expect(list).not.toMatch(/ANY\(/);
    // the snapshot fingerprint and the per-row eligibility are computed in the same transaction callback / from the same snapshot values
    expect(list).toMatch(/historyToken/);
    expect(list).toMatch(/evaluateHideEligibility\(/);
    // D7: the eligibility guard uses the SNAPSHOT's archived value (not a value read before or outside the transaction), directly in front of the shared evaluator
    expect(list).toMatch(/!snapshot\.archived &&\s*evaluateHideEligibility\(/);
    expect(list).toMatch(/const archived = courseRow === null \|\| courseRow\.archivedAt !== null \|\| courseRow\.status === "ARCHIVED"/);
    // ... and `archived` is produced by the transaction callback: the course read happens after the transaction opens and before the snapshot object is returned
    expect(list.indexOf("prisma.$transaction(")).toBeLessThan(list.indexOf("tx.course.findUnique("));
    expect(list.indexOf("tx.course.findUnique(")).toBeLessThan(list.indexOf("supplementalVersionIds"));
    expect(list).toMatch(/\n\s+archived,\s*\r?\n/);
    // R5.FIX5.F D7: the archived flag is read INSIDE the same RepeatableRead snapshot and is part of the token; D3: supplemental (pinned) ids are reported explicitly
    expect(list).toMatch(/tx\.course\.findUnique\(\{ where: \{ id: courseId \}, select: \{ archivedAt: true, status: true \} \}\)/);
    expect(list).toMatch(/\$\{archived \? 1 : 0\}/);
    expect(list).toMatch(/supplementalVersionIds/);
    expect(list).not.toMatch(/\$queryRawUnsafe|\$executeRawUnsafe/);
    // hidden rows are filtered in the page query itself, i.e. BEFORE `take`
    expect(list).toMatch(/where: \{ courseId, historyHiddenAt: null, \.\.\.\(before !== undefined/);
    // the cursor is the immutable persisted version, never a display number
    expect(list).toMatch(/nextBefore: truncated \? pageRows\[pageRows\.length - 1\]!\.version : null/);
  });

  it("the route is POST, authenticated, CSRF-protected and keyed by the immutable version id", () => {
    expect(read("canonicalBrief.routes.ts")).toMatch(/post\("\/courses\/:courseId\/canonical-brief\/:versionId\/hide-from-history", requireAuth, csrfProtection, asyncHandler\(hideFromHistory\)\)/);
  });

  it("the versions response schema carries displayNumber and nextDraftDisplayNumber and keeps the persisted version", () => {
    const shape = canonicalBriefVersionsResponseSchema.shape;
    expect(Object.keys(shape)).toEqual(expect.arrayContaining(["nextDraftDisplayNumber", "nextBefore"]));
    expect(Object.keys(shape.versions.element.shape)).toEqual(expect.arrayContaining(["version", "displayNumber", "canRemoveFromHistory"]));
    expect(Object.keys(shape)).toContain("historyToken");
    expect(Object.keys(shape)).toContain("supplementalVersionIds");
  });

  it("the three production execution gates are still false", () => {
    const mods = join(__dirname, "..", "src", "modules");
    expect(readFileSync(join(mods, "generation", "learningOutcomesGate.ts"), "utf8")).toMatch(/LEARNING_OUTCOMES_REAL_EXECUTION_READY\s*=\s*false;/);
    expect(readFileSync(join(mods, "generation", "briefAnalysisGate.ts"), "utf8")).toMatch(/BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY\s*=\s*false;/);
    expect(readFileSync(join(mods, "slidePlanAvailability", "slidePlanAvailability.ts"), "utf8")).toMatch(/PRODUCTION_EXECUTION_READY\s*=\s*false as boolean;/);
  });
});
