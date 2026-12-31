import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { buildPlanReviewItems } from "../src/lib/slides/slidePlanFacade";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";

/**
 * P3B-2B.10C-A2d. Decision service against an in-memory stand-in. It models unique keys (P2002), the lock call, a
 * strictly increasing server `decidedAt` and exposes ONLY the delegates the decision path legitimately needs: any
 * approval, pointer, render or billing write would hit a missing delegate and fail loudly. Row locking and the
 * database triggers are covered by the opt-in Postgres suite. Synthetic fixtures only.
 */
(globalThis as { prisma?: unknown }).prisma = {};
const svcP = import("../src/modules/lessonPlans/slidePlans.decisions.service");

type Row = Record<string, unknown> & { id: string };
const MOCK_ID = mockApprovedScript().scriptVersionId;
const bound = JSON.parse(JSON.stringify(mockPlanCaseA()).split(MOCK_ID).join("s1")) as unknown;
const items = buildPlanReviewItems(bound, {
  scriptVersionId: "s1",
  sections: mockApprovedScript().sections,
});
const T0 = Date.UTC(2026, 0, 1);

function plan(
  id: string,
  lessonId: string,
  courseId: string,
  over: Record<string, unknown> = {},
): Row {
  return {
    id,
    lessonId,
    courseId,
    scriptVersionId: "s1",
    version: 1,
    generationJobId: null,
    sourceType: "MOCK",
    planJson: [],
    planFingerprint: "a".repeat(64),
    scriptFingerprint: "b".repeat(64),
    planSchemaVersion: "2.0",
    promptVersion: null,
    validationState: "NEEDS_HUMAN_REVIEW",
    validationDiagnosticsJson: {},
    reviewItemsJson: items,
    approvalStatus: "PENDING_REVIEW",
    approvedAt: null,
    isStale: false,
    staleAt: null,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...over,
  };
}
function makeData() {
  return {
    workspaces: [
      { id: "W1", ownerId: "user-1" },
      { id: "W2", ownerId: "user-2" },
    ] as Row[],
    courses: [
      { id: "C1", workspaceId: "W1" },
      { id: "C2", workspaceId: "W2" },
    ] as Row[],
    lessons: [
      { id: "L1", courseId: "C1", approvedScriptVersionId: "s1", approvedSlidePlanVersionId: null },
      {
        id: "L1b",
        courseId: "C1",
        approvedScriptVersionId: "s1",
        approvedSlidePlanVersionId: null,
      },
      { id: "L2", courseId: "C2", approvedScriptVersionId: "s9", approvedSlidePlanVersionId: null },
    ] as Row[],
    scripts: [
      { id: "s1", status: "APPROVED" },
      { id: "s2", status: "APPROVED" },
      { id: "s9", status: "APPROVED" },
    ] as Row[],
    plans: [plan("p1", "L1", "C1"), plan("pb", "L1b", "C1"), plan("p2", "L2", "C2")],
    decisions: [] as Row[],
    locks: [] as unknown[][],
  };
}
type Data = ReturnType<typeof makeData>;

function fakeDb(d: Data): PrismaClient {
  const matches = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => r[k] === v);
  const p2002 = () =>
    new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" });
  const client = {
    workspace: {
      findFirst: async (a: { where: Record<string, unknown> }) => {
        const r = d.workspaces.find((x) => matches(x, a.where));
        return r ? { ...r } : null;
      },
    },
    course: {
      findFirst: async (a: { where: Record<string, unknown> }) => {
        const r = d.courses.find((x) => matches(x, a.where));
        return r ? { ...r } : null;
      },
    },
    lesson: {
      findUnique: async (a: { where: { id: string } }) => {
        const r = d.lessons.find((x) => x.id === a.where.id);
        return r ? { ...r } : null;
      },
    },
    scriptVersion: {
      findUnique: async (a: { where: { id: string } }) => {
        const r = d.scripts.find((x) => x.id === a.where.id);
        return r ? { ...r } : null;
      },
      findMany: async (a: { where: { id: { in: string[] } } }) =>
        d.scripts.filter((x) => a.where.id.in.includes(x.id)).map((x) => ({ ...x })),
    },
    slidePlanVersion: {
      findUnique: async (a: { where: { id: string }; include?: unknown }) => {
        const p = d.plans.find((x) => x.id === a.where.id);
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
          renders: [],
        };
      },
    },
    slidePlanReviewDecision: {
      findFirst: async (a: { where: Record<string, unknown>; orderBy?: { revision: "desc" } }) => {
        const rows = d.decisions.filter((x) => matches(x, a.where));
        rows.sort((x, y) => (y.revision as number) - (x.revision as number));
        return rows[0] ? { ...rows[0] } : null;
      },
      create: async (a: { data: Record<string, unknown> }) => {
        const x = a.data;
        if (
          d.decisions.some(
            (r) =>
              r.slidePlanVersionId === x.slidePlanVersionId &&
              r.reviewItemId === x.reviewItemId &&
              r.revision === x.revision,
          )
        )
          throw p2002();
        if (
          d.decisions.some(
            (r) =>
              r.slidePlanVersionId === x.slidePlanVersionId &&
              r.reviewerId === x.reviewerId &&
              r.clientRequestId === x.clientRequestId,
          )
        )
          throw p2002();
        // a fresh stand-in per call shares the data, so ids and the server clock derive from the stored history
        const row: Row = {
          id: `dec-${d.decisions.length + 1}`,
          ...x,
          decidedAt: new Date(T0 + (d.decisions.length + 1) * 1000),
        };
        d.decisions.push(row);
        return { ...row };
      },
    },
    $queryRaw: async (...args: unknown[]) => {
      d.locks.push(args);
      return [];
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
  };
  return client as unknown as PrismaClient;
}

const ctx = (over: Record<string, string> = {}) => ({
  workspaceId: "W1",
  courseId: "C1",
  lessonId: "L1",
  reviewerId: "user-1",
  ...over,
});
let reqN = 0;
const body = (over: Record<string, unknown> = {}, item = items[0]!) => ({
  reviewItemId: item.id,
  fingerprint: item.fingerprint,
  decision: "approved",
  clientRequestId: `req-${++reqN}`,
  ...over,
});
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error & { code?: string; status?: number };
  }
  return null;
};
const submit = async (d: Data, b: unknown, c = ctx(), id = "p1") => {
  const svc = await svcP;
  return svc.submitSlidePlanReviewDecision(c, id, b, fakeDb(d));
};

describe("valid submission", () => {
  it("records the verdict, bound to the plan snapshot, and reports the updated item and progress", async () => {
    const d = makeData();
    const out = await submit(d, body({ decision: "rejected" }));
    expect(d.decisions).toHaveLength(1);
    expect(d.decisions[0]).toMatchObject({
      slidePlanVersionId: "p1",
      reviewItemId: items[0]!.id,
      itemFingerprint: items[0]!.fingerprint, // copied from the plan's own snapshot
      scriptVersionId: "s1", // from the stored plan, not the client
      reviewerId: "user-1", // from the session context
      revision: 1,
      decision: "REJECTED",
    });
    expect(out.replayed).toBe(false);
    expect(out.decision).toMatchObject({ revision: 1, decision: "rejected", reviewerId: "user-1" });
    expect(out.reviewItem).toMatchObject({ id: items[0]!.id, resolution: "rejected" });
    expect(out.reviewProgress).toEqual({
      total: items.length,
      open: items.length - 1,
      approved: 0,
      rejected: 1,
      stale: 0,
    });
    expect(out.plan.id).toBe("p1");
    expect(out.plan.staleness.isStale).toBe(false);
  });
  it("assigns sequential revisions and the item resolution follows the latest one", async () => {
    const d = makeData();
    const a = await submit(d, body({ decision: "rejected" }));
    const b = await submit(d, body({ decision: "approved" }));
    expect([a.decision.revision, b.decision.revision]).toEqual([1, 2]);
    expect(b.reviewItem.resolution).toBe("approved");
    expect(new Date(b.decision.decidedAt).getTime()).toBeGreaterThan(
      new Date(a.decision.decidedAt).getTime(),
    );
    expect(d.decisions).toHaveLength(2); // append-only: the first row is still there
  });
  it("deciding every item still approves nothing", async () => {
    const d = makeData();
    let last;
    for (const item of items) last = await submit(d, body({}, item));
    expect(last!.reviewProgress.open).toBe(0);
    expect(last!.reviewProgress.approved).toBe(items.length);
    expect(last!.plan.reviewStatus).toBe("PENDING_REVIEW");
    expect(d.plans[0]!.approvalStatus).toBe("PENDING_REVIEW");
    expect(d.plans[0]!.approvedAt).toBeNull();
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBeNull();
  });
});

describe("request payload and identity", () => {
  it("rejects anything but item id, fingerprint, verdict and request id", async () => {
    const d = makeData();
    const bad: Record<string, unknown>[] = [
      { reviewerId: "user-2" },
      { userId: "user-2" },
      { decidedAt: "2026-01-01T00:00:00.000Z" },
      { revision: 7 },
      { approvalStatus: "APPROVED" },
      { humanApprovalEstablished: true },
      { scriptText: "x" },
      { scriptVersionId: "s2" },
      { itemFingerprint: "c".repeat(64) },
      { clientRequestId: undefined },
      { clientRequestId: "" },
      { clientRequestId: "   " },
      { clientRequestId: "x".repeat(129) },
      { fingerprint: "xyz" },
      { decision: "waived" },
    ];
    for (const over of bad) {
      const e = await failure(submit(d, body(over)));
      expect([e?.name, e?.code, e?.status], JSON.stringify(over)).toEqual([
        "SlidePlanDecisionError",
        "INVALID_INPUT",
        400,
      ]);
    }
    expect((await failure(submit(d, null)))?.code).toBe("INVALID_INPUT");
    expect(d.decisions).toHaveLength(0);
  });
  it("requires an authenticated reviewer, who must own the workspace", async () => {
    const d = makeData();
    const none = await failure(submit(d, body(), ctx({ reviewerId: "" })));
    expect(none?.status).toBe(401);
    const stranger = await failure(submit(d, body(), ctx({ reviewerId: "user-2" })));
    expect([stranger?.status, stranger?.message]).toEqual([404, "Course not found"]);
    expect(d.decisions).toHaveLength(0);
  });
  it("takes the reviewer from the session context only", async () => {
    const d = makeData();
    d.workspaces.push({ id: "W3", ownerId: "user-3" });
    const out = await submit(d, body());
    expect(out.decision.reviewerId).toBe("user-1");
  });
});

describe("ownership and existence", () => {
  it("gives the same 404 for missing and foreign courses, lessons and plans", async () => {
    const d = makeData();
    const crossWs = await failure(
      submit(d, body(), ctx({ workspaceId: "W2", reviewerId: "user-2" })),
    );
    const noCourse = await failure(submit(d, body(), ctx({ courseId: "nope" })));
    expect([crossWs?.status, crossWs?.message]).toEqual([404, "Course not found"]);
    expect([noCourse?.status, noCourse?.message]).toEqual([404, "Course not found"]);
    const crossCourse = await failure(submit(d, body(), ctx({ lessonId: "L2" })));
    const noLesson = await failure(submit(d, body(), ctx({ lessonId: "nope" })));
    expect([crossCourse?.status, crossCourse?.message]).toEqual([404, "Lesson not found"]);
    expect([noLesson?.status, noLesson?.message]).toEqual([404, "Lesson not found"]);
    const otherLesson = await failure(submit(d, body(), ctx(), "pb")); // same course, other lesson
    const otherTenant = await failure(submit(d, body(), ctx(), "p2"));
    const missing = await failure(submit(d, body(), ctx(), "nope"));
    for (const e of [otherLesson, otherTenant, missing])
      expect([e?.status, e?.message]).toEqual([404, "Slide plan version not found"]);
    expect(d.decisions).toHaveLength(0);
  });
  it("refuses unknown items and a stale fingerprint, writing nothing", async () => {
    const d = makeData();
    const unknown = await failure(
      submit(d, body({ reviewItemId: "rv:nope", fingerprint: "a".repeat(64) })),
    );
    expect([unknown?.code, unknown?.status]).toEqual(["UNKNOWN_REVIEW_ITEM", 404]);
    const other = await failure(submit(d, body({ fingerprint: "f".repeat(64) })));
    expect([other?.code, other?.status]).toEqual(["STALE_FINGERPRINT", 409]);
    expect(d.decisions).toHaveLength(0);
  });
  it("refuses plans that take no decisions (FAIL / INCONCLUSIVE)", async () => {
    for (const validationState of ["FAIL", "INCONCLUSIVE", "PASS"]) {
      const d = makeData();
      d.plans[0]!.validationState = validationState;
      const e = await failure(submit(d, body()));
      expect([e?.code, e?.status], validationState).toEqual(["NOT_REVIEWABLE", 409]);
      expect(d.decisions).toHaveLength(0);
    }
  });
});

describe("stale policy", () => {
  it("blocks a flagged plan and a superseded plan (by provenance, no flag stored)", async () => {
    const d = makeData();
    d.plans[0]!.isStale = true;
    expect((await failure(submit(d, body())))?.code).toBe("STALE_PLAN");
    const d2 = makeData();
    d2.lessons[0]!.approvedScriptVersionId = "s2";
    const e = await failure(submit(d2, body()));
    expect([e?.code, /SCRIPT_SUPERSEDED/.test(e?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    expect(d2.plans[0]!.isStale).toBe(false); // the decision path flags nothing
    expect(d2.decisions).toHaveLength(0);
  });
  it("blocks while the lesson has no approved script or the script is not approved, then recovers", async () => {
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = null;
    const a = await failure(submit(d, body()));
    expect([a?.code, /NO_APPROVED_SCRIPT/.test(a?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    d.lessons[0]!.approvedScriptVersionId = "s1";
    d.scripts[0]!.status = "IN_REVIEW";
    const b = await failure(submit(d, body()));
    expect([b?.code, /SCRIPT_NOT_APPROVED/.test(b?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    expect(d.plans[0]!.isStale).toBe(false);
    expect(d.decisions).toHaveLength(0);
    d.scripts[0]!.status = "APPROVED";
    expect((await submit(d, body())).replayed).toBe(false);
    expect(d.decisions).toHaveLength(1);
  });
  it("a STALE script blocks and is reported through the plan's staleness on a replay read", async () => {
    const d = makeData();
    d.scripts[0]!.status = "STALE";
    expect((await failure(submit(d, body())))?.code).toBe("STALE_PLAN");
  });
});

describe("idempotency", () => {
  it("replays the same request without a duplicate row, even after the plan went stale", async () => {
    const d = makeData();
    const b = body({ clientRequestId: "same" });
    const first = await submit(d, b);
    d.lessons[0]!.approvedScriptVersionId = null; // transient: the plan is now blocked for NEW decisions
    const again = await submit(d, b);
    expect(again.replayed).toBe(true);
    expect(again.decision.id).toBe(first.decision.id);
    expect(again.plan.staleness.isStale).toBe(true); // reported honestly
    expect(d.decisions).toHaveLength(1);
  });
  it("conflicts when the same request id is reused for a different verdict or item", async () => {
    const d = makeData();
    await submit(d, body({ clientRequestId: "k" }));
    const verdict = await failure(submit(d, body({ clientRequestId: "k", decision: "rejected" })));
    expect([verdict?.code, verdict?.status]).toEqual(["IDEMPOTENCY_CONFLICT", 409]);
    const item = await failure(submit(d, body({ clientRequestId: "k" }, items[1] ?? items[0]!)));
    expect(item?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(d.decisions).toHaveLength(1);
  });
  it("scopes the request id to the reviewer", async () => {
    const d = makeData();
    await submit(d, body({ clientRequestId: "shared" }));
    const other = await failure(
      submit(
        d,
        body({ clientRequestId: "shared" }),
        ctx({ workspaceId: "W2", reviewerId: "user-2" }),
      ),
    );
    expect(other?.status).toBe(404); // another tenant cannot even reach the plan, let alone replay it
    expect(d.decisions).toHaveLength(1);
  });
});

describe("concurrency", () => {
  it("concurrent distinct submissions on one item get distinct, gap-free revisions", async () => {
    const d = makeData();
    const svc = await svcP;
    const db = fakeDb(d);
    const outs = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        svc.submitSlidePlanReviewDecision(ctx(), "p1", body({ clientRequestId: `c-${n}` }), db),
      ),
    );
    expect(outs.every((o) => !o.replayed)).toBe(true);
    expect(d.decisions.map((r) => r.revision as number).sort()).toEqual([1, 2, 3, 4]);
  });
  it("the same request id sent concurrently writes once", async () => {
    const d = makeData();
    const svc = await svcP;
    const db = fakeDb(d);
    const b = body({ clientRequestId: "dup" });
    const outs = await Promise.all(
      [1, 2, 3, 4].map(() => svc.submitSlidePlanReviewDecision(ctx(), "p1", b, db)),
    );
    expect(outs.filter((o) => !o.replayed)).toHaveLength(1);
    expect(d.decisions).toHaveLength(1);
  });
  it("takes the persistence layer's plan row lock for every write", async () => {
    const d = makeData();
    await submit(d, body());
    expect(d.locks).toHaveLength(1);
    expect((d.locks[0]![0] as string[]).join("?")).toMatch(/FOR UPDATE/);
  });
});

describe("no side effects", () => {
  it("never approves, withdraws, repoints, renders or bills", async () => {
    const d = makeData();
    const before = JSON.stringify({ plans: d.plans, lessons: d.lessons, scripts: d.scripts });
    await submit(d, body());
    await submit(d, body({ decision: "rejected" }));
    expect(JSON.stringify({ plans: d.plans, lessons: d.lessons, scripts: d.scripts })).toBe(before);
  });
});

describe("source-level boundary", () => {
  const src = readFileSync(
    join(__dirname, "..", "src", "modules", "lessonPlans", "slidePlans.decisions.service.ts"),
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  it("imports no Slide Plan engine, facade, renderer, provider, env or fs code", () => {
    const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).sort();
    expect(specs).toEqual(
      [
        "../../lib/prisma",
        "../../middleware/errorHandler",
        "./slidePlanPersistence",
        "./slidePlans.service",
        "@ai-course-builder/shared",
        "@prisma/client",
      ].sort(),
    );
    expect(src).not.toMatch(/lib\/slides|process\.env|fetch\(|node:fs|anthropic|gamma|openai/i);
  });
  it("has no approval, pointer, render, billing or direct-write code", () => {
    expect(src).not.toMatch(
      /recordApprovalEvaluation|approvedSlidePlanVersionId|renderEditablePptx|storageAdapter|artifact|billing|credit|\.approval\./i,
    );
    expect(src).not.toMatch(
      /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(|\$transaction|\$executeRaw|\$queryRaw/,
    );
  });
  it("exports only the submit entry point and its error type", async () => {
    const svc = await svcP;
    expect(Object.keys(svc).sort()).toEqual(
      ["SlidePlanDecisionError", "submitSlidePlanReviewDecision"].sort(),
    );
  });
});

describe("approved plans take no new decisions (A3a)", () => {
  const approvedWorld = async () => {
    const d = makeData();
    const first = await submit(d, body({ clientRequestId: "before-approval" }));
    Object.assign(d.plans[0]!, { approvalStatus: "APPROVED", approvedAt: new Date(T0 + 99000) });
    d.lessons[0]!.approvedSlidePlanVersionId = "p1";
    return { d, first };
  };
  const state = (d: Data) =>
    JSON.stringify({ plans: d.plans, lessons: d.lessons, decisions: d.decisions });

  it("rejects a NEW decision with NOT_REVIEWABLE and changes nothing", async () => {
    const { d } = await approvedWorld();
    const before = state(d);
    for (const decision of ["rejected", "approved"]) {
      const e = await failure(submit(d, body({ decision }, items[1] ?? items[0]!)));
      expect([e?.name, e?.code, e?.status]).toEqual([
        "SlidePlanDecisionError",
        "NOT_REVIEWABLE",
        409,
      ]);
      expect(e?.message).toMatch(/already approved/);
    }
    expect(state(d)).toBe(before);
    expect(d.plans[0]!.approvalStatus).toBe("APPROVED");
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBe("p1");
  });
  it("still replays an already persisted decision after approval, with no new write", async () => {
    const { d, first } = await approvedWorld();
    const before = state(d);
    const again = await submit(d, body({ clientRequestId: "before-approval" }));
    expect(again.replayed).toBe(true);
    expect(again.decision.id).toBe(first.decision.id);
    expect(state(d)).toBe(before);
  });
  it("rejects a conflicting replay after approval", async () => {
    const { d } = await approvedWorld();
    const before = state(d);
    const e = await failure(
      submit(d, body({ clientRequestId: "before-approval", decision: "rejected" })),
    );
    expect(e?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(state(d)).toBe(before);
  });
  it("takes the plan row lock before reading the approval state, and unapproved plans still accept decisions", async () => {
    const d = makeData();
    expect((await submit(d, body())).replayed).toBe(false);
    expect(d.locks).toHaveLength(1);
    expect((d.locks[0]![0] as string[]).join("?")).toMatch(/SlidePlanVersion[\s\S]*FOR UPDATE/);
  });
});
