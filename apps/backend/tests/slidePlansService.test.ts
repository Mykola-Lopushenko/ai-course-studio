import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { slidePlanVersionMetaSchema } from "@ai-course-builder/shared";
import {
  buildPlanReviewItems,
  evaluateAssembledPlanApproval,
} from "../src/lib/slides/slidePlanFacade";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";

/**
 * P3B-2B.10C-A1. Read-only Slide Plan service tests against an in-memory stand-in whose delegates expose READ methods
 * only, so any write attempt fails loudly. lib/prisma builds a client at import; presetting the documented
 * globalThis singleton keeps that import inert (same effect as the repo's vi.mock of lib/prisma).
 */
(globalThis as { prisma?: unknown }).prisma = {};
const svcP = import("../src/modules/lessonPlans/slidePlans.service");

type Row = Record<string, unknown> & { id: string };
const T0 = Date.UTC(2026, 0, 1);
const at = (n: number) => new Date(T0 + n * 60_000);
const items = buildPlanReviewItems(mockPlanCaseA(), mockApprovedScript());

function makeData() {
  const d = {
    courses: [
      { id: "C1", workspaceId: "W1" },
      { id: "C2", workspaceId: "W2" },
    ] as Row[],
    lessons: [
      { id: "L1", courseId: "C1", approvedScriptVersionId: "s1", approvedSlidePlanVersionId: null },
      {
        id: "L1b",
        courseId: "C1",
        approvedScriptVersionId: "sb",
        approvedSlidePlanVersionId: null,
      },
      {
        id: "L-empty",
        courseId: "C1",
        approvedScriptVersionId: null,
        approvedSlidePlanVersionId: null,
      },
      { id: "L2", courseId: "C2", approvedScriptVersionId: "s9", approvedSlidePlanVersionId: null },
    ] as Row[],
    scripts: [
      { id: "s1", status: "APPROVED" },
      { id: "s2", status: "APPROVED" },
      { id: "sb", status: "APPROVED" },
      { id: "s9", status: "APPROVED" },
    ] as Row[],
    plans: [] as Row[],
    decisions: [] as Row[],
    renders: [] as Row[],
  };
  return d;
}
type Data = ReturnType<typeof makeData>;

function plan(
  id: string,
  lessonId: string,
  courseId: string,
  version: number,
  scriptVersionId: string,
  over: Record<string, unknown> = {},
): Row {
  return {
    id,
    lessonId,
    courseId,
    scriptVersionId,
    version,
    generationJobId: null,
    sourceType: "MOCK",
    planJson: [{ secret: "plan body" }],
    planFingerprint: "a".repeat(64),
    scriptFingerprint: "b".repeat(64),
    planSchemaVersion: "2.0",
    promptVersion: null,
    validationState: "NEEDS_HUMAN_REVIEW",
    validationDiagnosticsJson: { big: true },
    reviewItemsJson: items,
    approvalStatus: "PENDING_REVIEW",
    approvedAt: null,
    isStale: false,
    staleAt: null,
    createdAt: at(version),
    updatedAt: at(version),
    ...over,
  };
}
function decision(
  id: string,
  planId: string,
  item: { id: string; fingerprint: string },
  revision: number,
  value: "APPROVED" | "REJECTED",
  over: Record<string, unknown> = {},
): Row {
  return {
    id,
    slidePlanVersionId: planId,
    reviewItemId: item.id,
    itemFingerprint: item.fingerprint,
    revision,
    decision: value,
    reviewerId: "user-1",
    scriptVersionId: "s1",
    clientRequestId: `req-${id}`,
    decidedAt: at(100 + revision),
    ...over,
  };
}

function fakeDb(d: Data): PrismaClient {
  const pick = (r: Row | undefined, select?: Record<string, boolean>) => {
    if (!r) return null;
    if (!select) return { ...r };
    return Object.fromEntries(
      Object.keys(select)
        .filter((k) => select[k])
        .map((k) => [k, r[k]]),
    );
  };
  const matches = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) =>
      v && typeof v === "object" && "in" in (v as object)
        ? (v as { in: unknown[] }).in.includes(r[k])
        : r[k] === v,
    );
  const db = {
    course: {
      findFirst: async (a: { where: Record<string, unknown> }) =>
        pick(d.courses.find((r) => matches(r, a.where))),
    },
    lesson: {
      findUnique: async (a: { where: { id: string } }) =>
        pick(d.lessons.find((r) => r.id === a.where.id)),
    },
    scriptVersion: {
      findMany: async (a: { where: Record<string, unknown>; select?: Record<string, boolean> }) =>
        d.scripts.filter((r) => matches(r, a.where)).map((r) => pick(r, a.select)),
    },
    slidePlanVersion: {
      findMany: async (a: {
        where: Record<string, unknown>;
        orderBy: { version: "asc" | "desc" };
        select?: Record<string, boolean>;
      }) =>
        d.plans
          .filter((r) => matches(r, a.where))
          .sort(
            (x, y) =>
              ((x.version as number) - (y.version as number)) *
              (a.orderBy.version === "desc" ? -1 : 1),
          )
          .map((r) => pick(r, a.select)),
      findUnique: async (a: { where: { id: string }; include?: unknown }) => {
        const p = d.plans.find((r) => r.id === a.where.id);
        if (!p) return null;
        if (!a.include) return { ...p };
        return {
          ...p,
          decisions: d.decisions
            .filter((x) => x.slidePlanVersionId === p.id)
            .sort(
              (x, y) =>
                (x.reviewItemId as string).localeCompare(y.reviewItemId as string) ||
                (x.revision as number) - (y.revision as number),
            ),
          renders: d.renders.filter((x) => x.slidePlanVersionId === p.id),
        };
      },
    },
  };
  return db as unknown as PrismaClient;
}

const ctx = (over: Partial<{ workspaceId: string; courseId: string; lessonId: string }> = {}) => ({
  workspaceId: "W1",
  courseId: "C1",
  lessonId: "L1",
  ...over,
});
async function fail(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as { status: number; message: string };
  }
  return null;
}

describe("ownership and isolation", () => {
  it("returns the same 404 for foreign and nonexistent courses and lessons (no existence leak)", async () => {
    const svc = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    const foreign = await fail(svc.listSlidePlanVersions(ctx({ workspaceId: "W2" }), db));
    const missing = await fail(svc.listSlidePlanVersions(ctx({ courseId: "C-none" }), db));
    expect(foreign).toMatchObject({ status: 404, message: "Course not found" });
    expect(missing).toMatchObject({ status: 404, message: "Course not found" });
    const crossLesson = await fail(svc.listSlidePlanVersions(ctx({ lessonId: "L2" }), db)); // lesson of another course
    const noLesson = await fail(svc.listSlidePlanVersions(ctx({ lessonId: "L-none" }), db));
    expect(crossLesson).toMatchObject({ status: 404, message: "Lesson not found" });
    expect(noLesson).toMatchObject({ status: 404, message: "Lesson not found" });
    for (const call of [svc.getSlidePlanVersion]) {
      expect((await fail(call(ctx({ workspaceId: "W2" }), "p", db)))?.status).toBe(404);
    }
    expect((await fail(svc.detectStaleSlidePlans(ctx({ workspaceId: "W2" }), db)))?.message).toBe(
      "Course not found",
    );
  });
  it("never shows another lesson's or course's plans", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(
      plan("p1", "L1", "C1", 1, "s1"),
      plan("pb", "L1b", "C1", 1, "sb"),
      plan("p2", "L2", "C2", 1, "s9"),
    );
    const db = fakeDb(d);
    expect((await svc.listSlidePlanVersions(ctx(), db)).versions.map((v) => v.id)).toEqual(["p1"]);
    expect(
      (await svc.detectStaleSlidePlans(ctx({ lessonId: "L1b" }), db)).plans.map((p) => p.planId),
    ).toEqual([]);
    const other = await fail(svc.getSlidePlanVersion(ctx(), "pb", db)); // same course, other lesson
    const none = await fail(svc.getSlidePlanVersion(ctx(), "nope", db));
    const foreignCourse = await fail(svc.getSlidePlanVersion(ctx(), "p2", db)); // other workspace's plan
    for (const e of [other, none, foreignCourse])
      expect(e).toMatchObject({ status: 404, message: "Slide plan version not found" });
    expect(
      (
        await fail(
          svc.getSlidePlanVersion(
            ctx({ workspaceId: "W2", courseId: "C2", lessonId: "L2" }),
            "p1",
            db,
          ),
        )
      )?.message,
    ).toBe("Slide plan version not found");
  });
});

describe("read models", () => {
  it("empty lesson: no versions, no pointer, no stale plans", async () => {
    const svc = await svcP;
    const db = fakeDb(makeData());
    const list = await svc.listSlidePlanVersions(ctx({ lessonId: "L-empty" }), db);
    expect(list).toEqual({ versions: [], approvedPointer: { state: "NONE", planId: null } });
    expect(await svc.detectStaleSlidePlans(ctx({ lessonId: "L-empty" }), db)).toEqual({
      approvedScriptVersionId: null,
      plans: [],
    });
  });
  it("lists newest first, with shared-contract metadata and no plan bodies", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1"), plan("p2", "L1", "C1", 2, "s1"));
    const { versions } = await svc.listSlidePlanVersions(ctx(), fakeDb(d));
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    const v = versions[0]!;
    const meta = {
      id: v.id,
      scriptVersionId: v.scriptVersionId,
      planVersion: v.planVersion,
      planFingerprint: v.planFingerprint,
      validationState: v.validationState,
      reviewStatus: v.reviewStatus,
      createdAt: v.createdAt,
      generationJobId: v.generationJobId,
    };
    expect(slidePlanVersionMetaSchema.safeParse(meta).success).toBe(true);
    expect(JSON.stringify(versions)).not.toMatch(/plan body|big|reviewItems|planJson/);
  });
  it("detail with no decisions: every item open, empty history, no renders", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1"));
    const r = await svc.getSlidePlanVersion(ctx(), "p1", fakeDb(d));
    expect(r.reviewItems.length).toBe(items.length);
    expect(r.reviewItems.every((i) => i.resolution === "open")).toBe(true);
    expect(r.decisions).toEqual([]);
    expect(r.renders).toEqual([]);
    expect(r.plan.reviewStatus).toBe("PENDING_REVIEW");
    expect(r.approvedPointer.state).toBe("NONE");
  });
  it("detail history is ordered, and resolution follows the latest revision, fingerprints and script version", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1"));
    const [a, b, c, e] = [items[0]!, items[1]!, items[2]!, items[3] ?? items[2]!];
    d.decisions.push(
      decision("d1", "p1", a, 1, "REJECTED"),
      decision("d2", "p1", a, 2, "APPROVED"), // approved after rejection
      decision("d3", "p1", b, 1, "REJECTED"),
      decision("d4", "p1", c, 1, "APPROVED", { itemFingerprint: "f".repeat(64) }), // fingerprint no longer current
    );
    const r = await svc.getSlidePlanVersion(ctx(), "p1", fakeDb(d));
    const res = Object.fromEntries(r.reviewItems.map((i) => [i.id, i.resolution]));
    expect(res[a.id]).toBe("approved");
    expect(res[b.id]).toBe("rejected");
    expect(res[c.id]).toBe("stale");
    if (e.id !== c.id) expect(res[e.id]).toBe("open");
    const keys = r.decisions.map((x) => `${x.reviewItemId}#${x.revision}`);
    expect(keys).toEqual([...keys].sort());
    expect(r.decisions.find((x) => x.id === "d2")).toMatchObject({
      decision: "approved",
      revision: 2,
      reviewerId: "user-1",
    });
    expect(JSON.stringify(r.decisions)).not.toMatch(/clientRequestId|req-/);
  });
  it("display resolutions agree with the real evaluator on a fully approved plan", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1"));
    items.forEach((it, n) => d.decisions.push(decision(`d${n}`, "p1", it, 1, "APPROVED")));
    const r = await svc.getSlidePlanVersion(ctx(), "p1", fakeDb(d));
    expect(r.reviewItems.every((i) => i.resolution === "approved")).toBe(true);
    const ev = evaluateAssembledPlanApproval({
      slides: mockPlanCaseA(),
      script: mockApprovedScript(),
      decisions: d.decisions.map((x) => ({
        reviewItemId: x.reviewItemId as string,
        fingerprint: x.itemFingerprint as string,
        decision: "approved" as const,
        reviewerId: "user-1",
        decidedAt: (x.decidedAt as Date).toISOString(),
        scriptVersionId: "script-v1",
      })),
    });
    expect(ev.status).toBe("APPROVED");
  });
  it("maps render records: strict establishes approval, evaluation never does", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1"));
    d.renders.push(
      {
        id: "r1",
        slidePlanVersionId: "p1",
        mode: "EVALUATION",
        artifactId: "art1",
        rendererVersion: "v",
        createdAt: at(5),
      },
      {
        id: "r2",
        slidePlanVersionId: "p1",
        mode: "STRICT",
        artifactId: "art2",
        rendererVersion: "v",
        createdAt: at(6),
      },
    );
    const r = await svc.getSlidePlanVersion(ctx(), "p1", fakeDb(d));
    expect(r.renders.map((x) => [x.mode, x.approvalEstablished])).toEqual([
      ["evaluation", false],
      ["strict", true],
    ]);
  });
  it("reports the approved-plan pointer state", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(
      plan("p1", "L1", "C1", 1, "s1", { approvalStatus: "APPROVED", approvedAt: at(9) }),
    );
    d.lessons[0]!.approvedSlidePlanVersionId = "p1";
    const db = fakeDb(d);
    expect((await svc.listSlidePlanVersions(ctx(), db)).approvedPointer).toEqual({
      state: "CURRENT",
      planId: "p1",
    });
    d.lessons[0]!.approvedScriptVersionId = "s2";
    expect((await svc.listSlidePlanVersions(ctx(), db)).approvedPointer).toMatchObject({
      state: "INVALID",
      planId: "p1",
    });
  });
});

describe("stale detection (computed from provenance, never writes)", () => {
  const snapshot = (d: Data) =>
    JSON.stringify([d.courses, d.lessons, d.scripts, d.plans, d.decisions, d.renders]);
  it("a plan on the currently approved script is fresh", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1"));
    const rep = await svc.detectStaleSlidePlans(ctx(), fakeDb(d));
    expect(rep).toEqual({ approvedScriptVersionId: "s1", plans: [] });
  });
  it("is stale when the approved script moved on, even though no flag is stored", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1"), plan("p2", "L1", "C1", 2, "s2"));
    d.lessons[0]!.approvedScriptVersionId = "s2";
    const before = snapshot(d);
    const db = fakeDb(d);
    const rep = await svc.detectStaleSlidePlans(ctx(), db);
    expect(rep.plans).toEqual([
      {
        planId: "p1",
        version: 1,
        scriptVersionId: "s1",
        persistedStale: false,
        needsFlagging: true,
        reasons: ["SCRIPT_SUPERSEDED"],
      },
    ]);
    const listed = await svc.listSlidePlanVersions(ctx(), db);
    expect(listed.versions.find((v) => v.id === "p1")!.staleness).toMatchObject({
      isStale: true,
      persistedStale: false,
    });
    expect(listed.versions.find((v) => v.id === "p2")!.staleness.isStale).toBe(false);
    expect(snapshot(d)).toBe(before); // nothing was written
  });
  it("reports flagged plans as already persisted, and keeps them stale even if the script matches again", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1", { isStale: true, staleAt: at(7) }));
    const rep = await svc.detectStaleSlidePlans(ctx(), fakeDb(d));
    expect(rep.plans[0]).toMatchObject({
      persistedStale: true,
      needsFlagging: false,
      reasons: ["FLAGGED"],
    });
    const detail = await svc.getSlidePlanVersion(ctx(), "p1", fakeDb(d));
    expect(detail.plan.staleness).toMatchObject({
      isStale: true,
      persistedStale: true,
      staleAt: at(7).toISOString(),
    });
  });
  it("is stale when the plan's script version is itself STALE or no longer approved", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L1", "C1", 1, "s1"));
    d.scripts[0]!.status = "STALE";
    const stale = (await svc.detectStaleSlidePlans(ctx(), fakeDb(d))).plans[0]!;
    expect([stale.reasons, stale.needsFlagging]).toEqual([["SCRIPT_STALE"], true]); // irreversible
    d.scripts[0]!.status = "IN_REVIEW";
    const notApproved = (await svc.detectStaleSlidePlans(ctx(), fakeDb(d))).plans[0]!;
    // blocked for review/approval, but transient: it must NOT be flagged terminally
    expect([notApproved.reasons, notApproved.needsFlagging]).toEqual([
      ["SCRIPT_NOT_APPROVED"],
      false,
    ]);
    d.scripts[0]!.status = "WAIVED";
    expect((await svc.detectStaleSlidePlans(ctx(), fakeDb(d))).plans).toEqual([]);
  });
  it("is stale when the lesson has no approved script at all", async () => {
    const svc = await svcP;
    const d = makeData();
    d.plans.push(plan("p1", "L-empty", "C1", 1, "s1"));
    const rep = await svc.detectStaleSlidePlans(ctx({ lessonId: "L-empty" }), fakeDb(d));
    expect(rep.approvedScriptVersionId).toBeNull();
    expect(rep.plans[0]!.reasons).toEqual(["NO_APPROVED_SCRIPT"]);
    expect(rep.plans[0]!.needsFlagging).toBe(false); // blocked for gating, never persisted
  });
  it("pure staleness function combines reasons", async () => {
    const svc = await svcP;
    const s = svc.computeSlidePlanStaleness(
      { scriptVersionId: "x", isStale: true, staleAt: null },
      { approvedScriptVersionId: "y", scriptStatusById: new Map([["x", "STALE"]]) },
    );
    expect(s.reasons).toEqual(["FLAGGED", "SCRIPT_SUPERSEDED", "SCRIPT_STALE"]);
  });
});

describe("source-level boundary", () => {
  const src = readFileSync(
    join(__dirname, "..", "src", "modules", "lessonPlans", "slidePlans.service.ts"),
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  it("performs no writes and opens no transactions", () => {
    expect(src).not.toMatch(
      /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(|\$transaction|\$executeRaw|\$queryRaw/,
    );
  });
  it("does not import the facade, validator, renderer, planner, providers, env or fs", () => {
    const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).sort();
    expect(specs).toEqual(
      [
        "../../lib/prisma",
        "../../middleware/errorHandler",
        "./slidePlanPersistence",
        "./slidePlanStalePolicy",
        "@ai-course-builder/shared",
        "@prisma/client",
        "zod", // validates (never reshapes) the stored slides/diagnostics for the detail read model
      ].sort(),
    );
    expect(src).not.toMatch(/process\.env|fetch\(|node:fs|anthropic|gamma|lib\/slides/i);
  });
  it("does not use the stored flag as the only staleness input", () => {
    // the policy itself lives in one shared module (slidePlanStalePolicy.ts); the service must use it, not re-implement it
    const policy = readFileSync(
      join(__dirname, "..", "src", "modules", "lessonPlans", "slidePlanStalePolicy.ts"),
      "utf8",
    );
    expect(src).toMatch(/computeSlidePlanStaleness/);
    expect(src).not.toMatch(/reasons\.push/);
    expect(policy).toMatch(/SCRIPT_SUPERSEDED/);
    expect(policy).toMatch(/approvedScriptVersionId/);
  });
});
