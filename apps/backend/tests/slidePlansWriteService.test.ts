import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  buildPlanReviewItems,
  evaluateAssembledPlanApproval,
  fingerprintPlan,
  fingerprintScript,
  validateAssembledPlan,
} from "../src/lib/slides/slidePlanFacade";
import {
  mockApprovedScript,
  mockPlanCaseA,
  mockPlanCaseB,
} from "../src/lib/slides/mockSlidePlanner";

/**
 * P3B-2B.10C-A2c. Creation service against an in-memory stand-in (unit logic only: it models lock calls and rollback,
 * NOT row locking; real locking is covered by the opt-in Postgres integration test). Synthetic fixtures only.
 * lib/prisma builds a client at import; presetting the documented globalThis singleton keeps that import inert.
 */
(globalThis as { prisma?: unknown }).prisma = {};
const svcP = import("../src/modules/lessonPlans/slidePlans.write.service");

type Row = Record<string, unknown> & { id: string };
const sections = () => mockApprovedScript().sections;
/**
 * A plan maps every slide to its script version, and the validator FAILs a plan that maps to a different script. The
 * trusted assembler therefore stamps the approved script's id; the fixtures do the same.
 */
const MOCK_SCRIPT_ID = mockApprovedScript().scriptVersionId;
const bind = (slides: unknown, scriptVersionId: string): unknown =>
  JSON.parse(JSON.stringify(slides).split(MOCK_SCRIPT_ID).join(scriptVersionId));
const legacySections = () => sections().map(({ heading, content }) => ({ heading, content }));
/** The same plan, re-pointed from the mock's `card-<n>` ids to the legacy `section-<n>` fallback ids. */
const asLegacyPlan = () =>
  JSON.parse(JSON.stringify(mockPlanCaseA()).replace(/card-(\d+)/g, "section-$1")) as unknown;

function makeData() {
  return {
    courses: [
      { id: "C1", workspaceId: "W1" },
      { id: "C2", workspaceId: "W2" },
    ] as Row[],
    lessons: [
      lesson("L1", "C1", "sv1"),
      lesson("L-none", "C1", null),
      lesson("L-legacy", "C1", "sv-legacy"),
      lesson("L-bad", "C1", "sv-bad"),
      lesson("L2", "C2", "sv9"),
    ],
    scripts: [
      script("sv1", "L1", "C1", { sections: sections() }),
      script("sv2", "L1", "C1", { sections: sections() }),
      script("sv-legacy", "L-legacy", "C1", { sections: legacySections() }),
      script("sv-bad", "L-bad", "C1", { sections: [] }),
      script("sv9", "L2", "C2", { sections: sections() }),
    ],
    plans: [] as Row[],
    events: [] as string[],
  };
}
type Data = ReturnType<typeof makeData>;
function lesson(id: string, courseId: string, approvedScriptVersionId: string | null): Row {
  return {
    id,
    courseId,
    approvedScriptVersionId,
    approvedSlidePlanVersionId: null,
    lastSlidePlanVersionNumber: 0,
  };
}
function script(id: string, lessonId: string, courseId: string, contentJson: unknown): Row {
  return { id, lessonId, courseId, status: "APPROVED", contentJson };
}

function fakeDb(d: Data, onLessonLock?: () => void): PrismaClient {
  const client = {
    course: {
      findFirst: async (a: { where: { id: string; workspaceId: string } }) =>
        d.courses.find((c) => c.id === a.where.id && c.workspaceId === a.where.workspaceId) ?? null,
    },
    lesson: {
      findUnique: async (a: { where: { id: string } }) => {
        const l = d.lessons.find((x) => x.id === a.where.id);
        return l ? { ...l } : null;
      },
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        d.events.push("lesson.update");
        const l = d.lessons.find((x) => x.id === a.where.id)!;
        const inc = (a.data.lastSlidePlanVersionNumber as { increment: number }).increment;
        l.lastSlidePlanVersionNumber = (l.lastSlidePlanVersionNumber as number) + inc;
        return { ...l };
      },
    },
    scriptVersion: {
      findUnique: async (a: { where: { id: string } }) => {
        const s = d.scripts.find((x) => x.id === a.where.id);
        return s ? { ...s } : null;
      },
    },
    generationJob: { findUnique: async () => null },
    slidePlanVersion: {
      create: async (a: { data: Record<string, unknown> }) => {
        d.events.push("plan.create");
        const row: Row = {
          id: `plan-${d.plans.length + 1}`,
          approvedAt: null,
          isStale: false,
          staleAt: null,
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, d.plans.length)),
          updatedAt: new Date(),
          ...a.data,
        };
        d.plans.push(row);
        return { ...row };
      },
    },
    $queryRaw: async (strings: TemplateStringsArray, ...vals: unknown[]) => {
      const sql = strings.join("?");
      // F70: the Course-first publication lock statements (slidePlanPublicationLock.ts). Modelled by condition, never by unconditional success; no event, so the ordering
      // assertions about the script / lesson locks below stay exactly as before.
      if (/current_setting\('lock_timeout'\)/.test(sql)) return [{ v: "0" }];
      if (/set_config\('lock_timeout'/.test(sql)) return [];
      if (/FROM "Course"/.test(sql) && /FOR KEY SHARE/.test(sql)) return d.courses.filter((c) => c.id === vals[0] && c.workspaceId === vals[1]).map((c) => ({ id: c.id }));
      d.events.push(/ScriptVersion/.test(sql) ? "lock.script" : "lock.lesson");
      if (/FOR UPDATE/.test(sql) && onLessonLock) onLessonLock();
      void vals;
      return [];
    },
    // Stands in for rollback: an error restores the data as it was when the transaction started.
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      // Only this transaction's own writes (version counter, plans) roll back; changes made by OTHER writers (e.g. a
      // script approval that committed meanwhile) must survive, so the approved-script pointer is not restored.
      const counters = d.lessons.map((l) => l.lastSlidePlanVersionNumber);
      const planCount = d.plans.length;
      try {
        return await fn(new Proxy(client as object, {})); // F77: an independent transaction identity per transaction (see helpers/slidePlanGenerationDb.ts)
      } catch (e) {
        d.lessons.forEach((l, i) => (l.lastSlidePlanVersionNumber = counters[i]));
        d.plans.length = planCount;
        throw e;
      }
    },
  };
  return client as unknown as PrismaClient;
}

const ctx = (over: Record<string, string> = {}) => ({
  workspaceId: "W1",
  courseId: "C1",
  lessonId: "L1",
  ...over,
});
const planA = (id = "sv1") => bind(mockPlanCaseA(), id);
const input = (slides: unknown = planA()) => ({ slides, sourceType: "MOCK" as const });
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error & { code?: string; status?: number };
  }
  return null;
};

describe("creation from the approved script", () => {
  it("persists an unapproved version bound to the approved script and returns the shared read models", async () => {
    const svc = await svcP;
    const d = makeData();
    const out = await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), fakeDb(d));
    const scriptInput = { scriptVersionId: "sv1", sections: sections() };
    const validation = validateAssembledPlan(planA(), scriptInput);
    expect(validation.state).toBe("NEEDS_HUMAN_REVIEW");
    expect(d.plans).toHaveLength(1);
    expect(d.plans[0]).toMatchObject({
      lessonId: "L1",
      courseId: "C1",
      scriptVersionId: "sv1",
      version: 1,
      sourceType: "MOCK",
      planSchemaVersion: "2.0",
      validationState: validation.state,
      approvalStatus: "PENDING_REVIEW",
      isStale: false,
      approvedAt: null,
    });
    expect(out.plan).toMatchObject({
      scriptVersionId: "sv1",
      version: 1,
      reviewStatus: "PENDING_REVIEW",
      validationState: validation.state,
      approvedAt: null,
    });
    expect(out.plan.staleness).toEqual({
      isStale: false,
      persistedStale: false,
      staleAt: null,
      reasons: [],
    });
    expect(out.plan.id).toBe(d.plans[0]!.id);
    expect(out.reviewItems.map((i) => i.id)).toEqual(validation.reviewItems.map((i) => i.id));
    expect(out.reviewItems.every((i) => i.resolution === "open")).toBe(true);
    // the persisted snapshot is exactly the facade's review items (nothing fabricated)
    expect(d.plans[0]!.reviewItemsJson).toEqual(validation.reviewItems);
    expect(validation.reviewItems.length).toBeGreaterThan(0);
  });
  it("never approves: no approved-plan pointer, no approval, no pointer change, no extra writes", async () => {
    const svc = await svcP;
    const d = makeData();
    const out = await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), fakeDb(d));
    expect(out.plan.reviewStatus).not.toBe("APPROVED");
    expect(d.plans[0]!.approvalStatus).not.toBe("APPROVED");
    expect(d.lessons.find((l) => l.id === "L1")!.approvedSlidePlanVersionId).toBeNull();
    // the stand-in has no approval / decision / render delegates, so any such call would have thrown
    expect(d.events.filter((e) => !/^lock\./.test(e))).toEqual(["lesson.update", "plan.create"]);
  });
  it("initial status follows the evaluator, except that a plan can never be born APPROVED", async () => {
    const svc = await svcP;
    for (const slides of [planA(), bind(mockPlanCaseB(), "sv1")]) {
      const d = makeData();
      const out = await svc.createSlidePlanVersionFromApprovedScript(
        ctx(),
        input(slides),
        fakeDb(d),
      );
      const evaluated = evaluateAssembledPlanApproval({
        slides,
        script: { scriptVersionId: "sv1", sections: sections() },
        decisions: [],
      }).status;
      expect(out.plan.reviewStatus).toBe(evaluated === "APPROVED" ? "PENDING_REVIEW" : evaluated);
    }
  });
  it("accepts a WAIVED approved script", async () => {
    const svc = await svcP;
    const d = makeData();
    d.scripts[0]!.status = "WAIVED";
    const out = await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), fakeDb(d));
    expect(out.plan.staleness.isStale).toBe(false);
  });
});

describe("script provenance and fingerprints", () => {
  it("fingerprints come from the facade helpers over the stored script, not from the caller", async () => {
    const svc = await svcP;
    const d = makeData();
    const out = await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), fakeDb(d));
    expect(d.plans[0]!.scriptFingerprint).toBe(
      fingerprintScript({ scriptVersionId: "sv1", sections: sections() }),
    );
    expect(d.plans[0]!.planFingerprint).toBe(fingerprintPlan(planA()));
    expect(out.plan.planFingerprint).toBe(d.plans[0]!.planFingerprint);
  });
  it("is deterministic and insensitive to object key order", async () => {
    const svc = await svcP;
    const reverse = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(reverse)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.keys(v as object)
                .reverse()
                .map((k) => [k, reverse((v as Record<string, unknown>)[k])]),
            )
          : v;
    const d = makeData();
    const db = fakeDb(d);
    const a = await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), db);
    const b = await svc.createSlidePlanVersionFromApprovedScript(
      ctx(),
      input(reverse(planA())),
      db,
    );
    expect(b.plan.planFingerprint).toBe(a.plan.planFingerprint);
    expect(d.plans[1]!.scriptFingerprint).toBe(d.plans[0]!.scriptFingerprint);
    expect([a.plan.version, b.plan.version]).toEqual([1, 2]);
    expect(b.reviewItems.map((i) => i.fingerprint)).toEqual(
      a.reviewItems.map((i) => i.fingerprint),
    );
  });
  it("different plan content changes the plan fingerprint but not the script fingerprint", async () => {
    const svc = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(planA()), db);
    await svc.createSlidePlanVersionFromApprovedScript(
      ctx(),
      input(bind(mockPlanCaseB(), "sv1")),
      db,
    );
    expect(d.plans[0]!.planFingerprint).not.toBe(d.plans[1]!.planFingerprint);
    expect(d.plans[0]!.scriptFingerprint).toBe(d.plans[1]!.scriptFingerprint);
  });
  it("legacy sections without ids get the section-<n> fallback, in the validator input and the fingerprint", async () => {
    const svc = await svcP;
    const d = makeData();
    const out = await svc.createSlidePlanVersionFromApprovedScript(
      ctx({ lessonId: "L-legacy" }),
      input(bind(asLegacyPlan(), "sv-legacy")),
      fakeDb(d),
    );
    const withIds = legacySections().map((s, i) => ({ ...s, id: `section-${i + 1}` }));
    expect(d.plans[0]!.scriptFingerprint).toBe(
      fingerprintScript({ scriptVersionId: "sv-legacy", sections: withIds }),
    );
    // the plan's section-<n> source references only resolve because the fallback ids were applied
    const resolved = validateAssembledPlan(bind(asLegacyPlan(), "sv-legacy"), {
      scriptVersionId: "sv-legacy",
      sections: withIds,
    });
    expect(out.plan.validationState).toBe(resolved.state);
    expect(out.plan.validationState).not.toBe("INCONCLUSIVE");
    // ...and against the raw id-less sections the same plan cannot be judged the same way
    const raw = validateAssembledPlan(bind(asLegacyPlan(), "sv-legacy"), {
      scriptVersionId: "sv-legacy",
      sections: legacySections(),
    });
    expect(raw.state).not.toBe(resolved.state);
  });
});

describe("script gating", () => {
  async function creationError(mut: (d: Data) => void, over: Record<string, string> = {}) {
    const svc = await svcP;
    const d = makeData();
    mut(d);
    const e = await failure(
      svc.createSlidePlanVersionFromApprovedScript(ctx(over), input(), fakeDb(d)),
    );
    expect(d.plans).toHaveLength(0);
    expect(d.lessons.every((l) => l.lastSlidePlanVersionNumber === 0)).toBe(true);
    return e;
  }
  it("rejects a lesson with no approved script", async () => {
    const e = await creationError(() => {}, { lessonId: "L-none" });
    expect([e?.name, e?.code, e?.status]).toEqual([
      "SlidePlanCreationError",
      "NO_APPROVED_SCRIPT",
      409,
    ]);
  });
  it("rejects a STALE script", async () => {
    const e = await creationError((d) => (d.scripts[0]!.status = "STALE"));
    expect(e?.code).toBe("SCRIPT_STALE");
  });
  it("rejects a script that is not approved or waived", async () => {
    for (const status of ["IN_REVIEW", "NOT_STARTED", "FAILED", "CHANGES_REQUESTED"]) {
      const e = await creationError((d) => (d.scripts[0]!.status = status));
      expect(e?.code, status).toBe("SCRIPT_NOT_APPROVED");
    }
  });
  it("rejects an approved script that belongs to another lesson", async () => {
    const e = await creationError((d) => (d.scripts[0]!.lessonId = "L-none"));
    expect(e?.code).toBe("SCRIPT_NOT_FOUND");
    const e2 = await creationError((d) => (d.lessons[0]!.approvedScriptVersionId = "missing"));
    expect(e2?.code).toBe("SCRIPT_NOT_FOUND");
  });
  it("rejects an unusable script: no sections, malformed sections, duplicate ids, no content", async () => {
    expect((await creationError(() => {}, { lessonId: "L-bad" }))?.code).toBe("SCRIPT_INVALID");
    expect(
      (await creationError((d) => (d.scripts[0]!.contentJson = { sections: [{ heading: 1 }] })))
        ?.code,
    ).toBe("SCRIPT_INVALID");
    expect(
      (
        await creationError(
          (d) =>
            (d.scripts[0]!.contentJson = {
              sections: [
                { id: "a", heading: "h", content: "c" },
                { id: "a", heading: "h2", content: "c2" },
              ],
            }),
        )
      )?.code,
    ).toBe("SCRIPT_INVALID");
    expect((await creationError((d) => (d.scripts[0]!.contentJson = null)))?.code).toBe(
      "SCRIPT_INVALID",
    );
  });
});

describe("manually edited approved script (no stored sections) - A3e", () => {
  const NARRATION =
    "Pricing depends on two things. Course length drives production cost. Depth drives review effort. We pass costs through at a fair margin.";
  const editedData = (id = "sv-edit", lessonId = "L-edit") => {
    const d = makeData();
    d.lessons.push(lesson(lessonId, "C1", id));
    d.scripts.push(script(id, lessonId, "C1", { content: NARRATION, sections: [] }));
    return d;
  };
  const assembled = async (id: string) => {
    const { assembleDevSlidePlan } =
      await import("../src/modules/lessonPlans/slidePlans.devAssembler");
    const svc = await svcP;
    const built = svc.buildApprovedScriptInput(id, { content: NARRATION, sections: [] });
    return assembleDevSlidePlan({
      scriptVersionId: id,
      sections: built.sections.map((x) => ({
        id: x.id as string,
        heading: x.heading,
        content: x.content,
      })),
    });
  };
  it("creates an unapproved plan that cites section-1 and records the real validator's verdict", async () => {
    const svc = await svcP;
    const d = editedData();
    const slides = await assembled("sv-edit");
    const out = await svc.createSlidePlanVersionFromApprovedScript(
      ctx({ lessonId: "L-edit" }),
      { slides, sourceType: "MOCK" },
      fakeDb(d),
    );
    expect(out.plan).toMatchObject({
      scriptVersionId: "sv-edit",
      reviewStatus: "PENDING_REVIEW",
      approvedAt: null,
    });
    expect(out.plan.validationState).not.toBe("FAIL");
    expect(d.lessons.find((l) => l.id === "L-edit")!.approvedSlidePlanVersionId).toBeNull();
    expect(JSON.stringify(d.plans[0]!.planJson)).toContain('"scriptSectionId":"section-1"');
    expect(d.plans[0]!.scriptFingerprint).toBe(
      fingerprintScript({
        scriptVersionId: "sv-edit",
        sections: [{ id: "section-1", heading: "", content: NARRATION }],
      }),
    );
  });
  it("a newer approved script supersedes the plan (computed staleness) and gets a different fingerprint", async () => {
    const svc = await svcP;
    const d = editedData();
    const out1 = await svc.createSlidePlanVersionFromApprovedScript(
      ctx({ lessonId: "L-edit" }),
      { slides: await assembled("sv-edit"), sourceType: "MOCK" },
      fakeDb(d),
    );
    const plan1 = d.plans[0]!;
    expect(out1.plan.staleness.isStale).toBe(false);
    // the author edits the narration again and approves the new version
    d.scripts.push(
      script("sv-edit-2", "L-edit", "C1", { content: `${NARRATION} More.`, sections: [] }),
    );
    d.lessons.find((l) => l.id === "L-edit")!.approvedScriptVersionId = "sv-edit-2";
    const { computeSlidePlanStaleness } =
      await import("../src/modules/lessonPlans/slidePlanStalePolicy");
    const stale = computeSlidePlanStaleness(
      { scriptVersionId: "sv-edit", isStale: false, staleAt: null },
      {
        approvedScriptVersionId: "sv-edit-2",
        scriptStatusById: new Map([
          ["sv-edit", "APPROVED"],
          ["sv-edit-2", "APPROVED"],
        ]),
      },
    );
    expect(stale.reasons).toEqual(["SCRIPT_SUPERSEDED"]);
    const slides2 = JSON.parse(JSON.stringify(await assembled("sv-edit-2"))) as unknown;
    const out2 = await svc.createSlidePlanVersionFromApprovedScript(
      ctx({ lessonId: "L-edit" }),
      { slides: slides2, sourceType: "MOCK" },
      fakeDb(d),
    );
    expect(out2.plan.scriptVersionId).toBe("sv-edit-2");
    expect(d.plans[1]!.scriptFingerprint).not.toBe(plan1.scriptFingerprint);
  });
  it("still rejects a lesson whose script has neither sections nor narration", async () => {
    const svc = await svcP;
    const d = makeData(); // L-bad: sections [] and no content
    const e = await failure(
      svc.createSlidePlanVersionFromApprovedScript(ctx({ lessonId: "L-bad" }), input(), fakeDb(d)),
    );
    expect(e?.code).toBe("SCRIPT_INVALID");
    expect(d.plans).toHaveLength(0);
  });
});

describe("ownership", () => {
  it("returns the same 404 whether the course or lesson is missing or belongs to someone else", async () => {
    const svc = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    const crossWorkspace = await failure(
      svc.createSlidePlanVersionFromApprovedScript(ctx({ workspaceId: "W2" }), input(), db),
    );
    const missingCourse = await failure(
      svc.createSlidePlanVersionFromApprovedScript(ctx({ courseId: "nope" }), input(), db),
    );
    expect([crossWorkspace?.status, crossWorkspace?.message]).toEqual([404, "Course not found"]);
    expect([missingCourse?.status, missingCourse?.message]).toEqual([404, "Course not found"]);
    const crossCourse = await failure(
      svc.createSlidePlanVersionFromApprovedScript(ctx({ lessonId: "L2" }), input(), db),
    );
    const missingLesson = await failure(
      svc.createSlidePlanVersionFromApprovedScript(ctx({ lessonId: "nope" }), input(), db),
    );
    expect([crossCourse?.status, crossCourse?.message]).toEqual([404, "Lesson not found"]);
    expect([missingLesson?.status, missingLesson?.message]).toEqual([404, "Lesson not found"]);
    expect(d.plans).toHaveLength(0);
    expect(d.events).toEqual([]); // nothing locked, nothing written
  });
});

describe("validation outcomes are recorded, never bypassed", () => {
  it("an INCONCLUSIVE plan is stored born BLOCKED_INCONCLUSIVE with its diagnostics", async () => {
    const svc = await svcP;
    const d = makeData();
    const out = await svc.createSlidePlanVersionFromApprovedScript(ctx(), input([]), fakeDb(d));
    expect(out.plan).toMatchObject({
      validationState: "INCONCLUSIVE",
      reviewStatus: "BLOCKED_INCONCLUSIVE",
    });
    expect(d.plans[0]!.approvalStatus).toBe("BLOCKED_INCONCLUSIVE");
    expect(out.reviewItems).toEqual([]);
    expect(d.plans[0]!.validationDiagnosticsJson).toBeTruthy();
  });
  it("a FAILing plan is stored born BLOCKED_FAIL and a blocked plan is never PENDING_REVIEW", async () => {
    const svc = await svcP;
    const d = makeData();
    const bad = [{ id: "x", order: 1, title: "t", plan: { nonsense: true } }];
    const out = await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(bad), fakeDb(d));
    expect(["FAIL", "INCONCLUSIVE"]).toContain(out.plan.validationState);
    expect(out.plan.reviewStatus).toBe(
      out.plan.validationState === "FAIL" ? "BLOCKED_FAIL" : "BLOCKED_INCONCLUSIVE",
    );
    expect(
      buildPlanReviewItems(bad, { scriptVersionId: "sv1", sections: sections() }),
    ).toBeTruthy();
  });
});

describe("trusted input only", () => {
  it("rejects client-style fields, missing slides and non-serialisable slides", async () => {
    const svc = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    const base = input();
    for (const extra of [
      { scriptText: "x" },
      { scriptVersionId: "sv2" },
      { planFingerprint: "a".repeat(64) },
      { reviewItems: [] },
      { approvalStatus: "APPROVED" },
      { version: 9 },
    ])
      expect(
        (
          await failure(
            svc.createSlidePlanVersionFromApprovedScript(ctx(), { ...base, ...extra } as never, db),
          )
        )?.code,
      ).toBe("INVALID_INPUT");
    expect(
      (
        await failure(
          svc.createSlidePlanVersionFromApprovedScript(ctx(), { sourceType: "MOCK" } as never, db),
        )
      )?.code,
    ).toBe("INVALID_INPUT");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(
      (await failure(svc.createSlidePlanVersionFromApprovedScript(ctx(), input(circular), db)))
        ?.code,
    ).toBe("INVALID_INPUT");
    expect(d.plans).toHaveLength(0);
  });
});

describe("concurrency and locking", () => {
  it("concurrent creations get distinct, gap-free, monotonic versions", async () => {
    const svc = await svcP;
    const d = makeData();
    const db = fakeDb(d);
    const outs = await Promise.all(
      Array.from({ length: 6 }, () =>
        svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), db),
      ),
    );
    expect(outs.map((o) => o.plan.version).sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(d.lessons.find((l) => l.id === "L1")!.lastSlidePlanVersionNumber).toBe(6);
  });
  it("locks the script row, then the lesson row (v1's order), before allocating and inserting", async () => {
    const svc = await svcP;
    const d = makeData();
    await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), fakeDb(d));
    expect(d.events).toEqual(["lock.script", "lock.lesson", "lesson.update", "plan.create"]);
  });
  it("re-resolves the script when the approved script moves while waiting for the lock", async () => {
    const svc = await svcP;
    const d = makeData();
    let moved = false;
    const db = fakeDb(d, () => {
      if (moved) return;
      moved = true;
      d.lessons[0]!.approvedScriptVersionId = "sv2"; // a script approval committed while we waited
    });
    const out = await svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), db);
    expect(out.plan.scriptVersionId).toBe("sv2");
    expect(d.plans).toHaveLength(1);
    expect(d.plans[0]!.scriptVersionId).toBe("sv2");
    expect(d.plans[0]!.version).toBe(1); // the aborted attempt's counter bump was rolled back
  });
  it("gives up with SCRIPT_CHANGED if the approved script keeps moving, writing nothing", async () => {
    const svc = await svcP;
    const d = makeData();
    let flip = false;
    const db = fakeDb(d, () => {
      flip = !flip;
      d.lessons[0]!.approvedScriptVersionId = flip ? "sv2" : "sv1";
    });
    // each attempt reads the pointer BEFORE the lock, then the hook moves it: never stable
    const e = await failure(svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), db));
    expect(e?.code).toBe("SCRIPT_CHANGED");
    expect(d.plans).toHaveLength(0);
  });
  it("a script made STALE before the locked read blocks creation", async () => {
    const svc = await svcP;
    const d = makeData();
    const db = fakeDb(d, () => {
      d.scripts[0]!.status = "STALE"; // committed by a concurrent writer that held the row until now
    });
    const e = await failure(svc.createSlidePlanVersionFromApprovedScript(ctx(), input(), db));
    expect(e?.code).toBe("SCRIPT_STALE");
    expect(d.plans).toHaveLength(0);
  });
});

describe("source-level boundary", () => {
  const src = readFileSync(
    join(__dirname, "..", "src", "modules", "lessonPlans", "slidePlans.write.service.ts"),
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  it("imports the facade, persistence/policy/read-service modules and the ONE approved Course-lock module (slidePlanPublicationLock) only", () => {
    const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).sort();
    expect(specs).toEqual(
      [
        "../../lib/prisma",
        "../../lib/slides/slidePlanFacade",
        "../../middleware/errorHandler",
        "../generation/slidePlanPublicationLock", // F70 / D57 (F78): the Course FOR KEY SHARE gate for the dev-fixture creation; the ONLY generation-module import, limited to the names below
        "./slidePlanPersistence",
        "./slidePlanStalePolicy",
        "./slidePlans.service",
        "@ai-course-builder/shared",
        "@prisma/client",
        "zod",
      ].sort(),
    );
  });
  it("the generation-module import is limited to the Course-lock functionality: exactly acquirePublicationCourseLock, its default timeout and the unavailable-course error (no lock-retry runner, no test seam, no other generation code)", () => {
    const m = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']\.\.\/generation\/([^"']+)["']/g)];
    expect(m.map((x) => x[2])).toEqual(["slidePlanPublicationLock"]);
    const names = m[0]![1]!.split(",").map((n) => n.trim()).filter(Boolean).sort();
    expect(names).toEqual(["DEFAULT_COURSE_LOCK_TIMEOUT_MS", "SlidePlanCourseUnavailableError", "acquirePublicationCourseLock"]);
    expect(src).not.toMatch(/registerPublicationCourseLockForTests|runSlidePlanPublicationTransaction|assertPublicationCourseLockHeld/);
    expect([...src.matchAll(/from\s+["'](\.\.\/generation\/[^"']+)["']/g)]).toHaveLength(1); // no second generation import (not even a type import)
  });
  it("has no approval, pointer, decision, render, billing, provider, env or fs code", () => {
    expect(src).not.toMatch(
      /approvedSlidePlanVersionId|\.approval\.|recordApprovalEvaluation|appendReviewDecision|renderEditablePptx|evaluateAssembledPlanApproval|billing|credit|storageAdapter|artifact/i,
    );
    expect(src).not.toMatch(/process\.env|fetch\(|node:fs|anthropic|gamma|openai/i);
    expect(src).not.toMatch(/slidePlanReviewDecision|slidePlanRender|lesson\.updateMany/);
  });
  it("exports only the creation entry point, its input schema, error type and script-input builder", async () => {
    const svc = await svcP;
    expect(Object.keys(svc).sort()).toEqual(
      [
        "SlidePlanCreationError",
        "buildApprovedScriptInput",
        "createSlidePlanInputSchema",
        "createSlidePlanVersionFromApprovedScript",
      ].sort(),
    );
  });
});
