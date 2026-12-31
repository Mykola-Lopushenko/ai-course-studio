import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  buildPlanReviewItems,
  fingerprintPlan,
  fingerprintScript,
} from "../src/lib/slides/slidePlanFacade";
import {
  mockApprovedScript,
  mockPlanCaseA,
  mockPlanCaseC,
} from "../src/lib/slides/mockSlidePlanner";

/**
 * P3B-2B.10C-A2e. Approval service against an in-memory stand-in that models: per-lesson row-lock serialisation
 * (`FOR UPDATE` on the Lesson row is a real mutex held until the transaction ends), an undo log for rollback of the
 * transaction's own writes only, and the database's lesson-pointer rule. Real locking and triggers are covered by the
 * opt-in Postgres suite. Plans carry REAL stored plan JSON, script content and fingerprints so the production evaluator
 * (through the facade) runs for real. Synthetic fixtures only.
 */
(globalThis as { prisma?: unknown }).prisma = {};
const svcP = import("../src/modules/lessonPlans/slidePlans.approval.service");

type Row = Record<string, unknown> & { id: string };
const T0 = Date.UTC(2026, 0, 1);
const MOCK_ID = mockApprovedScript().scriptVersionId;
const fullSections = () => mockApprovedScript().sections;
const bind = (slides: unknown, id: string): unknown =>
  JSON.parse(JSON.stringify(slides).split(MOCK_ID).join(id));

/** A deck that validates PASS with ZERO review items (one title-only slide over a one-section script). */
const passScript = () => [fullSections()[0]!];
const passSlides = (id: string): unknown => {
  const s = JSON.parse(JSON.stringify(mockPlanCaseA()[0])) as { plan: { elements: unknown[] } };
  s.plan.elements = [];
  return bind([s], id);
};

function plan(
  id: string,
  lessonId: string,
  scriptId: string,
  slides: unknown,
  sections: unknown[],
  over: Record<string, unknown> = {},
): Row {
  const scriptInput = { scriptVersionId: scriptId, sections: sections as never };
  return {
    id,
    lessonId,
    courseId: "C1",
    scriptVersionId: scriptId,
    version: 1,
    generationJobId: null,
    sourceType: "MOCK",
    planJson: slides,
    planFingerprint: fingerprintPlan(slides),
    scriptFingerprint: fingerprintScript(scriptInput as never),
    planSchemaVersion: "2.0",
    promptVersion: null,
    validationState: "NEEDS_HUMAN_REVIEW",
    validationDiagnosticsJson: {},
    reviewItemsJson: buildPlanReviewItems(slides, scriptInput as never),
    approvalStatus: "PENDING_REVIEW",
    approvedAt: null,
    isStale: false,
    staleAt: null,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...over,
  };
}
const planA = (id: string, lessonId = "L1", scriptId = "s1", over = {}) =>
  plan(id, lessonId, scriptId, bind(mockPlanCaseA(), scriptId), fullSections(), over);

type Item = { id: string; fingerprint: string };
const itemsOf = (p: Row) => p.reviewItemsJson as Item[];
function verdicts(
  planRow: Row,
  value: "APPROVED" | "REJECTED" = "APPROVED",
  fingerprintOverride?: string,
  startMs = 1000,
): Row[] {
  return itemsOf(planRow).map((it, i) => ({
    id: `d-${planRow.id}-${i}-${startMs}`,
    slidePlanVersionId: planRow.id,
    reviewItemId: it.id,
    itemFingerprint: fingerprintOverride ?? it.fingerprint,
    revision: 1,
    decision: value,
    reviewerId: "user-1",
    scriptVersionId: planRow.scriptVersionId,
    clientRequestId: `r-${planRow.id}-${i}-${startMs}`,
    decidedAt: new Date(T0 + startMs + i),
  }));
}

function makeData() {
  const p1 = planA("p1");
  const p1b = planA("p1b", "L1", "s1", { version: 2 });
  const pPass = plan("pPass", "Lpass", "sp", passSlides("sp"), passScript(), {
    validationState: "PASS",
  });
  const d = {
    workspaces: [
      { id: "W1", ownerId: "user-1" },
      { id: "W2", ownerId: "user-2" },
    ] as Row[],
    courses: [
      { id: "C1", workspaceId: "W1" },
      { id: "C2", workspaceId: "W2" },
    ] as Row[],
    lessons: [
      lesson("L1", "C1", "s1"),
      lesson("L1b", "C1", "s1"),
      lesson("Lpass", "C1", "sp"),
      lesson("L2", "C2", "s9"),
    ],
    scripts: [
      {
        id: "s1",
        lessonId: "L1",
        courseId: "C1",
        status: "APPROVED",
        contentJson: { sections: fullSections() },
      },
      {
        id: "s2",
        lessonId: "L1",
        courseId: "C1",
        status: "APPROVED",
        contentJson: { sections: fullSections() },
      },
      {
        id: "sp",
        lessonId: "Lpass",
        courseId: "C1",
        status: "APPROVED",
        contentJson: { sections: passScript() },
      },
      {
        id: "s9",
        lessonId: "L2",
        courseId: "C2",
        status: "APPROVED",
        contentJson: { sections: fullSections() },
      },
    ] as Row[],
    plans: [p1, p1b, planA("pb", "L1b", "s1"), pPass, planA("p9", "L2", "s9", { courseId: "C2" })],
    decisions: [
      ...verdicts(p1),
      ...verdicts(p1b),
      ...verdicts(planA("pb", "L1b"), "APPROVED"),
    ] as Row[],
    approvals: [] as Row[],
    events: [] as string[],
    undo: [] as (() => void)[],
    chain: Promise.resolve() as Promise<void>,
  };
  d.decisions.push(...verdicts(planA("p9", "L2", "s9", { courseId: "C2" })));
  return d;
}
type Data = ReturnType<typeof makeData>;
function lesson(id: string, courseId: string, approvedScriptVersionId: string | null): Row {
  return { id, courseId, approvedScriptVersionId, approvedSlidePlanVersionId: null };
}

function fakeDb(d: Data, onLessonLock?: () => void): PrismaClient {
  const matches = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => r[k] === v);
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
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        d.events.push("lesson.update");
        const l = d.lessons.find((x) => x.id === a.where.id)!;
        const target = a.data.approvedSlidePlanVersionId as string | null | undefined;
        if (target) {
          const p = d.plans.find((x) => x.id === target);
          // the database rule: must point at an APPROVED, non-stale plan of the same lesson
          if (!p || p.lessonId !== l.id || p.approvalStatus !== "APPROVED" || p.isStale)
            throw new Error(
              `Lesson ${l.id}: approvedSlidePlanVersionId must point at an APPROVED, non-stale plan`,
            );
        }
        const prev = { ...l };
        d.undo.push(() => Object.assign(l, prev));
        Object.assign(l, a.data);
        return { ...l };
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
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        d.events.push("plan.update");
        const p = d.plans.find((x) => x.id === a.where.id)!;
        const prev = { ...p };
        d.undo.push(() => Object.assign(p, prev));
        Object.assign(p, a.data);
        return { ...p };
      },
    },
    slidePlanReviewDecision: {
      findMany: async (a: { where: Record<string, unknown> }) =>
        d.decisions.filter((x) => matches(x, a.where)).map((x) => ({ ...x })),
    },
    approval: {
      create: async (a: { data: Record<string, unknown> }) => {
        d.events.push("approval.create");
        const row: Row = {
          id: `ap-${d.approvals.length + 1}`,
          createdAt: new Date(T0 + 5000 + d.approvals.length * 1000),
          ...a.data,
        };
        d.approvals.push(row);
        d.undo.push(() => d.approvals.pop());
        return { ...row };
      },
      findFirst: async (a: { where: Record<string, unknown> }) => {
        const rows = d.approvals.filter((x) => matches(x, a.where));
        return rows.length ? { ...rows[rows.length - 1]! } : null;
      },
    },
  };
  const transaction = async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    const held: (() => void)[] = [];
    d.undo.length = 0;
    const tx = {
      ...client,
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        const kind = /ScriptVersion/.test(sql)
          ? "script"
          : /"Lesson"/.test(sql)
            ? "lesson"
            : "plan";
        if (kind === "lesson") {
          // FOR UPDATE on the Lesson row: a real mutex, held until this transaction ends
          const prev = d.chain;
          let release!: () => void;
          d.chain = new Promise<void>((r) => (release = r));
          await prev;
          held.push(release);
          onLessonLock?.();
        }
        d.events.push(`lock.${kind}`);
        return [];
      },
    };
    try {
      return await fn(tx);
    } catch (e) {
      while (d.undo.length) {
        try {
          d.undo.pop()!();
        } catch {
          /* a failing undo must not stop the others */
        }
      }
      throw e;
    } finally {
      held.forEach((r) => r());
    }
  };
  return { ...client, $transaction: transaction } as unknown as PrismaClient;
}

const ctx = (over: Record<string, string> = {}) => ({
  workspaceId: "W1",
  courseId: "C1",
  lessonId: "L1",
  approverId: "user-1",
  ...over,
});
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error & {
      code?: string;
      status?: number;
      evaluation?: {
        status: string;
        openReviewItemIds: string[];
        rejectedReviewItemIds: string[];
        staleDecisionItemIds: string[];
      };
    };
  }
  return null;
};
const approve = async (d: Data, id = "p1", c = ctx(), req: unknown = {}) => {
  const svc = await svcP;
  return svc.approveSlidePlanVersion(c, id, req as never, fakeDb(d));
};
const snap = (d: Data) =>
  JSON.stringify({
    plans: d.plans,
    lessons: d.lessons,
    approvals: d.approvals,
    scripts: d.scripts,
  });

describe("explicit approval", () => {
  it("approves a fully reviewed plan, sets the lesson pointer and writes one audit record", async () => {
    const d = makeData();
    const out = await approve(d, "p1", ctx(), { comment: "  looks right  " });
    expect(out.alreadyApproved).toBe(false);
    expect(out.evaluation).toEqual({ status: "APPROVED", approvable: true });
    expect(out.plan).toMatchObject({ id: "p1", reviewStatus: "APPROVED" });
    expect(out.plan.approvedAt).toBeTruthy();
    expect(out.plan.staleness.isStale).toBe(false);
    expect(out.approvedPointer).toEqual({ state: "CURRENT", planId: "p1" });
    expect(out.approval).toMatchObject({ approverId: "user-1", comment: "looks right" });
    const stored = d.plans.find((p) => p.id === "p1")!;
    expect(stored.approvalStatus).toBe("APPROVED");
    expect(stored.approvedAt instanceof Date).toBe(true);
    expect(d.lessons.find((l) => l.id === "L1")!.approvedSlidePlanVersionId).toBe("p1");
    expect(d.approvals).toHaveLength(1);
    expect(d.approvals[0]).toMatchObject({
      entityType: "SlidePlanVersion",
      entityId: "p1",
      versionId: "p1",
      userId: "user-1",
      decision: "approved",
      comment: "looks right",
    });
  });
  it("approves a PASS plan with zero review items, only through the explicit call", async () => {
    const d = makeData();
    expect(itemsOf(d.plans.find((p) => p.id === "pPass")!)).toHaveLength(0);
    expect(d.plans.find((p) => p.id === "pPass")!.approvalStatus).toBe("PENDING_REVIEW"); // born unapproved
    const out = await approve(d, "pPass", ctx({ lessonId: "Lpass" }));
    expect(out.evaluation.status).toBe("APPROVED");
    expect(out.plan.reviewStatus).toBe("APPROVED");
    expect(out.approvedPointer).toEqual({ state: "CURRENT", planId: "pPass" });
    expect(d.approvals).toHaveLength(1);
  });
  it("takes the approver from the session context and nothing from the request", async () => {
    const d = makeData();
    const out = await approve(d, "p1", ctx({ approverId: "user-1" }), {});
    expect(out.approval.approverId).toBe("user-1");
    expect(d.approvals[0]!.userId).toBe("user-1");
  });
});

describe("approver and request validation", () => {
  it("rejects a missing approver and an approver who does not own the workspace", async () => {
    const d = makeData();
    expect((await failure(approve(d, "p1", ctx({ approverId: "" }))))?.status).toBe(401);
    const stranger = await failure(approve(d, "p1", ctx({ approverId: "user-2" })));
    expect([stranger?.status, stranger?.message]).toEqual([404, "Course not found"]);
    expect(d.approvals).toHaveLength(0);
  });
  it("rejects client-supplied identity, state, decisions, counts and fingerprints", async () => {
    const d = makeData();
    const bad: Record<string, unknown>[] = [
      { approverId: "user-2" },
      { userId: "user-2" },
      { approvedAt: "2026-01-01T00:00:00.000Z" },
      { status: "APPROVED" },
      { approvalStatus: "APPROVED" },
      { decisions: [] },
      { progress: { open: 0 } },
      { planFingerprint: "a".repeat(64) },
      { comment: "" },
      { comment: "   " },
      { comment: "x".repeat(1001) },
      { comment: 5 },
    ];
    for (const req of bad) {
      const e = await failure(approve(d, "p1", ctx(), req));
      expect([e?.name, e?.code, e?.status], JSON.stringify(req)).toEqual([
        "SlidePlanApprovalError",
        "INVALID_INPUT",
        400,
      ]);
    }
    expect(snap(d)).toBe(snap(makeData()));
  });
});

describe("ownership", () => {
  it("returns the same 404 for missing and foreign courses, lessons and plans", async () => {
    const d = makeData();
    const crossWs = await failure(
      approve(d, "p1", ctx({ workspaceId: "W2", approverId: "user-2" })),
    );
    const noCourse = await failure(approve(d, "p1", ctx({ courseId: "nope" })));
    expect([crossWs?.status, crossWs?.message]).toEqual([404, "Course not found"]);
    expect([noCourse?.status, noCourse?.message]).toEqual([404, "Course not found"]);
    const crossCourse = await failure(approve(d, "p1", ctx({ lessonId: "L2" })));
    const noLesson = await failure(approve(d, "p1", ctx({ lessonId: "nope" })));
    expect([crossCourse?.status, crossCourse?.message]).toEqual([404, "Lesson not found"]);
    expect([noLesson?.status, noLesson?.message]).toEqual([404, "Lesson not found"]);
    const otherLesson = await failure(approve(d, "pb")); // same course, other lesson
    const otherTenant = await failure(approve(d, "p9")); // another tenant's plan
    const missing = await failure(approve(d, "nope"));
    for (const e of [otherLesson, otherTenant, missing])
      expect([e?.status, e?.message]).toEqual([404, "Slide plan version not found"]);
    expect(d.events).toEqual([]); // nothing foreign was ever locked or written
    expect(d.approvals).toHaveLength(0);
  });
});

describe("authoritative evaluation", () => {
  it("refuses a plan with unresolved items and says which", async () => {
    const d = makeData();
    d.decisions = d.decisions.filter((x) => x.slidePlanVersionId !== "p1");
    const e = await failure(approve(d));
    expect([e?.code, e?.status]).toEqual(["NOT_APPROVABLE", 409]);
    expect(e?.evaluation?.status).toBe("PENDING_REVIEW");
    expect(e?.evaluation?.openReviewItemIds.length).toBe(itemsOf(d.plans[0]!).length);
    d.decisions.push(...verdicts(d.plans[0]!).slice(1)); // all but the first item
    const partial = await failure(approve(d));
    expect(partial?.evaluation?.openReviewItemIds).toEqual([itemsOf(d.plans[0]!)[0]!.id]);
    expect(d.approvals).toHaveLength(0);
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBeNull();
  });
  it("refuses rejected items; a later approval of the same item lifts the rejection", async () => {
    const d = makeData();
    const first = itemsOf(d.plans[0]!)[0]!;
    const row = d.decisions.find(
      (x) => x.slidePlanVersionId === "p1" && x.reviewItemId === first.id,
    )!;
    row.decision = "REJECTED";
    const e = await failure(approve(d));
    expect([e?.code, e?.evaluation?.rejectedReviewItemIds]).toEqual(["NOT_APPROVABLE", [first.id]]);
    d.decisions.push({
      ...row,
      id: "later",
      revision: 2,
      decision: "APPROVED",
      clientRequestId: "later",
      decidedAt: new Date(T0 + 999999),
    });
    expect((await approve(d)).evaluation.status).toBe("APPROVED");
  });
  it("does not count decisions made against another fingerprint", async () => {
    const d = makeData();
    const one = d.decisions.find((x) => x.slidePlanVersionId === "p1")!;
    one.itemFingerprint = "f".repeat(64);
    const e = await failure(approve(d));
    expect(e?.code).toBe("NOT_APPROVABLE");
    expect(e?.evaluation?.staleDecisionItemIds).toEqual([one.reviewItemId]);
  });
  it("refuses FAIL and INCONCLUSIVE plans, whatever the cached status or stored state says", async () => {
    const fail = mockPlanCaseC()[0]!.slides;
    for (const [slides, expected] of [
      [bind(fail, "s1"), "BLOCKED_FAIL"],
      [[], "BLOCKED_INCONCLUSIVE"],
    ] as const) {
      const d = makeData();
      // the cached columns LIE: pending review / needs human review, with every decision approved
      d.plans[0] = plan("p1", "L1", "s1", slides, fullSections(), {
        validationState: "NEEDS_HUMAN_REVIEW",
        approvalStatus: "PENDING_REVIEW",
        reviewItemsJson: itemsOf(planA("p1")),
      });
      const e = await failure(approve(d));
      expect([e?.code, e?.evaluation?.status]).toEqual(["NOT_APPROVABLE", expected]);
      expect(d.approvals).toHaveLength(0);
      expect(d.plans[0]!.approvalStatus).toBe("PENDING_REVIEW");
    }
  });
  it("detects a tampered stored plan or script", async () => {
    const d = makeData();
    (d.plans[0]!.planJson as { id?: string }[])[0]!.id = "tampered";
    expect((await failure(approve(d)))?.code).toBe("PLAN_INTEGRITY");
    const d2 = makeData();
    (d2.scripts[0]!.contentJson as { sections: { content: string }[] }).sections[1]!.content += "!";
    expect((await failure(approve(d2)))?.code).toBe("PLAN_INTEGRITY");
    for (const x of [d, d2]) {
      expect(x.approvals).toHaveLength(0);
      expect(x.lessons[0]!.approvedSlidePlanVersionId).toBeNull();
    }
  });
});

describe("stale policy and script provenance", () => {
  it("refuses flagged, superseded and STALE-script plans, flagging nothing", async () => {
    const flagged = makeData();
    flagged.plans[0]!.isStale = true;
    expect((await failure(approve(flagged)))?.code).toBe("STALE_PLAN");
    const superseded = makeData();
    superseded.lessons[0]!.approvedScriptVersionId = "s2";
    const e = await failure(approve(superseded));
    expect([e?.code, /SCRIPT_SUPERSEDED/.test(e?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    expect(superseded.plans[0]!.isStale).toBe(false);
    const stale = makeData();
    stale.scripts[0]!.status = "STALE";
    expect((await failure(approve(stale)))?.code).toBe("STALE_PLAN");
    for (const x of [flagged, superseded, stale]) expect(x.approvals).toHaveLength(0);
  });
  it("blocks on a transient script state without flagging, then recovers", async () => {
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = null;
    const a = await failure(approve(d));
    expect([a?.code, /NO_APPROVED_SCRIPT/.test(a?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    d.lessons[0]!.approvedScriptVersionId = "s1";
    d.scripts[0]!.status = "IN_REVIEW";
    const b = await failure(approve(d));
    expect([b?.code, /SCRIPT_NOT_APPROVED/.test(b?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    expect(d.plans[0]!.isStale).toBe(false);
    d.scripts[0]!.status = "WAIVED"; // allowed under the project's rules
    expect((await approve(d)).alreadyApproved).toBe(false);
  });
});

describe("idempotency and history", () => {
  it("a repeat approval writes nothing and keeps the pointer", async () => {
    const d = makeData();
    const first = await approve(d);
    const before = snap(d);
    const again = await approve(d);
    expect(again.alreadyApproved).toBe(true);
    expect(again.approval).toEqual(first.approval);
    expect(snap(d)).toBe(before);
    expect(d.approvals).toHaveLength(1);
  });
  it("approving another plan moves the pointer and preserves every earlier record; re-approving moves it back", async () => {
    const d = makeData();
    await approve(d, "p1");
    await approve(d, "p1b");
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBe("p1b");
    expect(d.plans.find((p) => p.id === "p1")!.approvalStatus).toBe("APPROVED"); // history, not withdrawn
    expect(d.approvals.map((a) => [a.entityId, a.decision])).toEqual([
      ["p1", "approved"],
      ["p1b", "approved"],
    ]);
    const back = await approve(d, "p1");
    expect(back.alreadyApproved).toBe(false);
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBe("p1");
    expect(d.approvals).toHaveLength(3);
    expect(d.plans.find((p) => p.id === "p1")!.approvedAt instanceof Date).toBe(true);
  });
  it("never mutates the immutable plan content or snapshots", async () => {
    const d = makeData();
    const content = JSON.stringify(
      d.plans.map((p) => [
        p.planJson,
        p.reviewItemsJson,
        p.planFingerprint,
        p.scriptFingerprint,
        p.scriptVersionId,
      ]),
    );
    await approve(d);
    expect(
      JSON.stringify(
        d.plans.map((p) => [
          p.planJson,
          p.reviewItemsJson,
          p.planFingerprint,
          p.scriptFingerprint,
          p.scriptVersionId,
        ]),
      ),
    ).toBe(content);
  });
});

describe("concurrency and locking", () => {
  it("concurrent approvals serialise: exactly one writes, the rest are repeats", async () => {
    const d = makeData();
    const svc = await svcP;
    const db = fakeDb(d);
    const outs = await Promise.all(
      [1, 2, 3, 4, 5].map(() => svc.approveSlidePlanVersion(ctx(), "p1", {}, db)),
    );
    expect(outs.filter((o) => !o.alreadyApproved)).toHaveLength(1);
    expect(d.approvals).toHaveLength(1);
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBe("p1");
    expect(d.events.filter((e) => e === "lesson.update")).toHaveLength(1);
  });
  it("locks the script row, then the lesson row, then the plan row, before any write", async () => {
    const d = makeData();
    await approve(d);
    expect(d.events).toEqual([
      "lock.script",
      "lock.lesson",
      "lock.plan",
      "plan.update",
      "lesson.update",
      "approval.create",
    ]);
  });
  it("re-resolves when the approved script moves while waiting: the plan is then stale and nothing is written", async () => {
    const d = makeData();
    let moved = false;
    const svc = await svcP;
    const db = fakeDb(d, () => {
      if (moved) return;
      moved = true;
      d.lessons[0]!.approvedScriptVersionId = "s2"; // a script approval committed while we waited
    });
    const e = await failure(svc.approveSlidePlanVersion(ctx(), "p1", {}, db));
    expect([e?.code, /SCRIPT_SUPERSEDED/.test(e?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    expect(d.approvals).toHaveLength(0);
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBeNull();
  });
  it("gives up with SCRIPT_CHANGED if the approved script keeps moving, writing nothing", async () => {
    const d = makeData();
    let flip = false;
    const svc = await svcP;
    const db = fakeDb(d, () => {
      flip = !flip;
      d.lessons[0]!.approvedScriptVersionId = flip ? "s2" : "s1";
    });
    const e = await failure(svc.approveSlidePlanVersion(ctx(), "p1", {}, db));
    expect(e?.code).toBe("SCRIPT_CHANGED");
    expect(d.approvals).toHaveLength(0);
  });
  it("a script made STALE before the locked read blocks approval", async () => {
    const d = makeData();
    const svc = await svcP;
    const db = fakeDb(d, () => {
      d.scripts[0]!.status = "STALE";
    });
    expect((await failure(svc.approveSlidePlanVersion(ctx(), "p1", {}, db)))?.code).toBe(
      "STALE_PLAN",
    );
    expect(d.approvals).toHaveLength(0);
  });
  it("a failed approval rolls everything back (no half-written state)", async () => {
    const d = makeData();
    const svc = await svcP;
    const db = fakeDb(d);
    const before = snap(d);
    // the database refuses the pointer: model it by making the lesson row's pointer write throw
    const original = d.lessons[0]!;
    Object.defineProperty(original, "approvedSlidePlanVersionId", {
      configurable: true,
      get: () => null,
      set: () => {
        throw new Error("simulated pointer failure");
      },
    });
    const e = await failure(svc.approveSlidePlanVersion(ctx(), "p1", {}, db));
    expect(e?.message).toMatch(/simulated pointer failure/);
    Object.defineProperty(original, "approvedSlidePlanVersionId", {
      value: null,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    expect(d.approvals).toHaveLength(0);
    expect(d.plans[0]!.approvalStatus).toBe("PENDING_REVIEW");
    expect(snap(d)).toBe(before);
  });
});

describe("no automatic approval and no side effects", () => {
  it("a completely reviewed plan stays unapproved until the explicit call; failures change nothing", async () => {
    const d = makeData();
    expect(d.plans[0]!.approvalStatus).toBe("PENDING_REVIEW");
    expect(d.lessons[0]!.approvedSlidePlanVersionId).toBeNull();
    d.decisions = d.decisions.filter((x) => x.slidePlanVersionId !== "p1");
    const before = snap(d);
    await failure(approve(d));
    expect(snap(d)).toBe(before);
  });
  it("never writes anything but the plan status, the lesson pointer and one audit row", async () => {
    const d = makeData();
    await approve(d);
    expect(d.events.filter((e) => !e.startsWith("lock."))).toEqual([
      "plan.update",
      "lesson.update",
      "approval.create",
    ]);
  });
});

describe("MOCK plans in production (A3a)", () => {
  const withEnv = async <T>(value: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const prev = process.env.NODE_ENV;
    if (value === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = value;
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  };
  const approvableWorld = (sourceType: string) => {
    const d = makeData();
    d.plans[0]!.sourceType = sourceType;
    return d;
  };

  it("refuses a MOCK plan in production and writes nothing", async () => {
    const d = approvableWorld("MOCK");
    const before = snap(d);
    const e = await withEnv("production", () => failure(approve(d)));
    expect([e?.code, e?.status]).toEqual(["NOT_APPROVABLE", 409]);
    expect(e?.message).toMatch(/MOCK slide plan .* production/);
    expect(snap(d)).toBe(before);
    expect(d.events.filter((x) => !x.startsWith("lock."))).toEqual([]);
  });
  it("approves a MOCK plan in development, test and unset environments", async () => {
    for (const env of ["development", "test", undefined]) {
      const d = approvableWorld("MOCK");
      const out = await withEnv(env, () => approve(d));
      expect(out.evaluation.status).toBe("APPROVED");
    }
  });
  it("does not restrict AI_GENERATED or OFFLINE_IMPORT plans in production", async () => {
    for (const sourceType of ["AI_GENERATED", "OFFLINE_IMPORT"]) {
      const d = approvableWorld(sourceType);
      expect((await withEnv("production", () => approve(d))).alreadyApproved).toBe(false);
    }
  });
  it("the policy is a pure function of source type and environment", async () => {
    const policy = await import("../src/modules/lessonPlans/slidePlanSourcePolicy");
    expect(policy.isSourceApprovable("MOCK", true)).toBe(false);
    expect(policy.isSourceApprovable("MOCK", false)).toBe(true);
    expect(policy.isSourceApprovable("OFFLINE_IMPORT", true)).toBe(true);
    expect(policy.isSourceApprovable("AI_GENERATED", true)).toBe(true);
    expect(await withEnv("production", async () => policy.isProductionEnvironment())).toBe(true);
    expect(await withEnv("development", async () => policy.isProductionEnvironment())).toBe(false);
  });
});

describe("source-level boundary", () => {
  const src = readFileSync(
    join(__dirname, "..", "src", "modules", "lessonPlans", "slidePlans.approval.service.ts"),
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  it("reaches Slide Plan code only through the facade and imports no render, provider, env or fs code", () => {
    const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).sort();
    expect(specs).toEqual(
      [
        "../../lib/prisma",
        "../../lib/slides/slidePlanFacade",
        "../../middleware/errorHandler",
        "./slidePlanPersistence",
        "./slidePlanSourcePolicy",
        "./slidePlanStalePolicy",
        "./slidePlans.service",
        "./slidePlans.write.service",
        "@prisma/client",
        "zod",
      ].sort(),
    );
    expect(src).not.toMatch(/renderEditablePptx|renderSlidePlanV2|storageAdapter|artifact/i);
    expect(src).not.toMatch(/billing|credit|process\.env|fetch\(|node:fs|anthropic|gamma|openai/i);
  });
  it("only inserts approval rows (append-only) and never withdraws, waives or decides", () => {
    expect(src).not.toMatch(/\.approval\.(update|updateMany|upsert|delete|deleteMany)/);
    expect(src).not.toMatch(
      /appendReviewDecision|slidePlanReviewDecision\.(create|update|delete)|createSlidePlanVersionIn|markSlidePlanVersionsStale/,
    );
    expect(src).not.toMatch(/approvedSlidePlanVersionId:\s*null/);
  });
  it("exports only the approve entry point, its request schema and error type", async () => {
    const svc = await svcP;
    expect(Object.keys(svc).sort()).toEqual(
      [
        "SlidePlanApprovalError",
        "approveSlidePlanVersion",
        "slidePlanApprovalRequestSchema",
      ].sort(),
    );
  });
});
