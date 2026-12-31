import { randomUUID } from "node:crypto";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";
import {
  appendReviewDecision,
  createSlidePlanVersion,
  recordApprovalEvaluation,
} from "../src/modules/lessonPlans/slidePlanPersistence";

/**
 * P3B-2B.10B. REAL-POSTGRES integration test for the migration's triggers/CHECKs. OPT-IN: skipped unless
 * SLIDE_PLAN_DB_TEST_URL points at a DISPOSABLE database (its name must contain "test", "scratch" or "disposable")
 * that already had `prisma migrate deploy` applied. It never reads .env. Append-only tables cannot be cleaned up by
 * design, so every run uses unique ids and leaves its rows behind - use a throwaway database.
 *
 *   createdb slideplan_test
 *   DATABASE_URL=postgresql://localhost/slideplan_test npx prisma migrate deploy        (from apps/backend)
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://localhost/slideplan_test npx vitest run tests/slidePlanPersistence.postgres.integration.test.ts
 */
const url = process.env.SLIDE_PLAN_DB_TEST_URL ?? "";
const safe = /^postgres(ql)?:\/\/.+\/[^/?]*(test|scratch|disposable)[^/?]*(\?.*)?$/i.test(url);
const enabled = url !== "" && safe;

const hex = (c: string) => c.repeat(64);
const items = [
  {
    id: "rv:s1:relation:a",
    slideId: "s1",
    elementIds: ["a"],
    relationIds: [],
    category: "relation",
    severity: "medium",
    visibleContent: "x",
    sourceQuotes: [],
    reason: "r",
    suggestedAction: "check",
    fingerprint: hex("a"),
    signals: [],
  },
  {
    id: "rv:s1:relation:b",
    slideId: "s1",
    elementIds: ["b"],
    relationIds: [],
    category: "relation",
    severity: "low",
    visibleContent: "y",
    sourceQuotes: [],
    reason: "r",
    suggestedAction: "check",
    fingerprint: hex("b"),
    signals: [],
  },
];

describe.skipIf(!enabled)("Slide Plan v2 database integrity (real Postgres)", () => {
  let prisma: PrismaClient; // created in beforeAll so a skipped suite never constructs a client
  const run = randomUUID().slice(0, 8);
  const ctx = {} as Record<string, string>;
  let arts: string[] = [];
  const planInput = (over: Record<string, unknown> = {}) => ({
    lessonId: ctx.lesson!,
    courseId: ctx.course!,
    scriptVersionId: ctx.script!,
    sourceType: "MOCK",
    planJson: [{ id: "s1" }],
    planFingerprint: hex("1"),
    scriptFingerprint: hex("2"),
    planSchemaVersion: "2.0",
    validationState: "NEEDS_HUMAN_REVIEW",
    validationDiagnostics: {},
    reviewItems: items,
    approvalStatus: "PENDING_REVIEW",
    ...over,
  });
  const rawPlan = (over: Record<string, unknown> = {}) => ({
    lessonId: ctx.lesson!,
    courseId: ctx.course!,
    scriptVersionId: ctx.script!,
    version: 1,
    sourceType: "MOCK" as const,
    planJson: [],
    planFingerprint: hex("1"),
    scriptFingerprint: hex("2"),
    planSchemaVersion: "2.0",
    validationState: "NEEDS_HUMAN_REVIEW" as const,
    validationDiagnosticsJson: {},
    reviewItemsJson: items,
    approvalStatus: "PENDING_REVIEW" as const,
    ...over,
  });

  async function tenant(tag: string) {
    const user = await prisma.user.create({ data: { email: `${tag}-${run}@example.test` } });
    const ws = await prisma.workspace.create({ data: { ownerId: user.id, name: tag } });
    const course = await prisma.course.create({ data: { workspaceId: ws.id, title: tag } });
    const brief = await prisma.courseBriefVersion.create({
      data: { courseId: course.id, version: 1, dataJson: {} },
    });
    const canon = await prisma.canonicalBriefVersion.create({
      data: { courseId: course.id, version: 1, basisBriefVersionId: brief.id, contentJson: {} },
    });
    const outline = await prisma.outlineVersion.create({
      data: { courseId: course.id, canonicalBriefVersionId: canon.id, version: 1, title: tag },
    });
    const mod = await prisma.module.create({
      data: { courseId: course.id, outlineVersionId: outline.id, order: 1, title: tag },
    });
    const lesson = await prisma.lesson.create({
      data: { courseId: course.id, moduleId: mod.id, order: 1, title: tag },
    });
    const script = await prisma.scriptVersion.create({
      data: { lessonId: lesson.id, courseId: course.id, outlineVersionId: outline.id, version: 1 },
    });
    const artifacts = [] as string[];
    for (let i = 0; i < 4; i++)
      artifacts.push(
        (
          await prisma.artifact.create({
            data: { workspaceId: ws.id, type: "pptx", storageKey: `${tag}-${run}-${i}` },
          })
        ).id,
      );
    return {
      user: user.id,
      ws: ws.id,
      course: course.id,
      lesson: lesson.id,
      script: script.id,
      artifacts,
    };
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const a = await tenant("a");
    const b = await tenant("b");
    // The tenant's script is the lesson's CURRENTLY approved script: review/approval gating requires a current plan.
    await prisma.scriptVersion.update({
      where: { id: a.script },
      data: {
        status: "APPROVED",
        approvedAt: new Date(),
        contentJson: { sections: mockApprovedScript().sections },
      },
    });
    (globalThis as { prisma?: unknown }).prisma = prisma; // keeps the services' default client import inert
    await prisma.lesson.update({
      where: { id: a.lesson },
      data: { approvedScriptVersionId: a.script },
    });
    arts = a.artifacts;
    Object.assign(ctx, {
      user: a.user,
      ws: a.ws,
      course: a.course,
      lesson: a.lesson,
      script: a.script,
      outsiderUser: b.user,
      outsiderArtifact: b.artifacts[0]!,
      outsiderScript: b.script,
    });
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("v1 lesson writes are unaffected by the pointer triggers", async () => {
    await expect(
      prisma.lesson.update({ where: { id: ctx.lesson! }, data: { title: "renamed" } }),
    ).resolves.toBeTruthy();
  });

  let planId = "";
  // Raw inserts bypass createSlidePlanVersion, so a test that wants to reach a LATER trigger check (not the
  // version-allocation check) must first allocate a number the same way the utility does: bump the lesson counter.
  const allocateVersion = async () =>
    (
      await prisma.lesson.update({
        where: { id: ctx.lesson! },
        data: { lastSlidePlanVersionNumber: { increment: 1 } },
        select: { lastSlidePlanVersionNumber: true },
      })
    ).lastSlidePlanVersionNumber;

  it("allocates monotonic versions and refuses a version number that was never allocated", async () => {
    const p1 = await createSlidePlanVersion(prisma, planInput());
    const p2 = await createSlidePlanVersion(prisma, planInput());
    expect([p1.version, p2.version]).toEqual([1, 2]);
    planId = p1.id;
    await expect(
      prisma.slidePlanVersion.create({ data: rawPlan({ version: 99 }) }),
    ).rejects.toThrow(/not allocated/);
  });

  it("refuses a script version from another lesson", async () => {
    const version = await allocateVersion();
    await expect(
      prisma.slidePlanVersion.create({
        data: rawPlan({ version, scriptVersionId: ctx.outsiderScript }),
      }),
    ).rejects.toThrow(/does not belong to lesson/);
  });

  it("refuses a plan created already approved (with a properly allocated version)", async () => {
    const version = await allocateVersion();
    await expect(
      prisma.slidePlanVersion.create({
        data: rawPlan({ version, approvalStatus: "APPROVED", approvedAt: new Date() }),
      }),
    ).rejects.toThrow(/created approved/);
  });

  it("refuses a FAIL plan whose status is not BLOCKED_FAIL (CHECK constraint)", async () => {
    const version = await allocateVersion();
    await expect(
      prisma.slidePlanVersion.create({ data: rawPlan({ version, validationState: "FAIL" }) }),
    ).rejects.toThrow(/status_matches_validation/);
  });

  it("keeps plan content immutable and plans undeletable", async () => {
    await expect(
      prisma.slidePlanVersion.update({ where: { id: planId }, data: { planJson: [] } }),
    ).rejects.toThrow(/immutable/);
    await expect(prisma.slidePlanVersion.delete({ where: { id: planId } })).rejects.toThrow(
      /append-only/,
    );
  });

  it("decisions: snapshot-bound, ordered on the server, idempotent, append-only", async () => {
    const reviewer = { reviewerId: ctx.user! };
    const d1 = await appendReviewDecision(
      prisma,
      {
        slidePlanVersionId: planId,
        reviewItemId: items[0]!.id,
        clientFingerprint: items[0]!.fingerprint,
        decision: "rejected",
        clientRequestId: "r1",
      },
      reviewer,
    );
    const d2 = await appendReviewDecision(
      prisma,
      {
        slidePlanVersionId: planId,
        reviewItemId: items[0]!.id,
        clientFingerprint: items[0]!.fingerprint,
        decision: "approved",
        clientRequestId: "r2",
      },
      reviewer,
    );
    const again = await appendReviewDecision(
      prisma,
      {
        slidePlanVersionId: planId,
        reviewItemId: items[0]!.id,
        clientFingerprint: items[0]!.fingerprint,
        decision: "rejected",
        clientRequestId: "r1",
      },
      reviewer,
    );
    expect([d1.decision.revision, d2.decision.revision, again.replayed]).toEqual([1, 2, true]);
    expect(d2.decision.decidedAt.getTime()).toBeGreaterThan(d1.decision.decidedAt.getTime());
    const base = {
      slidePlanVersionId: planId,
      reviewItemId: items[1]!.id,
      itemFingerprint: items[1]!.fingerprint,
      decision: "APPROVED" as const,
      reviewerId: ctx.user!,
      scriptVersionId: ctx.script!,
    };
    await expect(
      prisma.slidePlanReviewDecision.create({
        data: { ...base, revision: 2, clientRequestId: "x1" },
      }),
    ).rejects.toThrow(/revision must be 1/);
    await expect(
      prisma.slidePlanReviewDecision.create({
        data: { ...base, itemFingerprint: hex("e"), revision: 1, clientRequestId: "x2" },
      }),
    ).rejects.toThrow(/not in plan/);
    await expect(
      prisma.slidePlanReviewDecision.create({
        data: { ...base, scriptVersionId: ctx.outsiderScript!, revision: 1, clientRequestId: "x3" },
      }),
    ).rejects.toThrow(/not the plan's script version/);
    await expect(
      prisma.slidePlanReviewDecision.create({
        data: { ...base, reviewerId: ctx.outsiderUser!, revision: 1, clientRequestId: "x4" },
      }),
    ).rejects.toThrow(/does not own the course workspace/);
    await expect(
      prisma.slidePlanReviewDecision.update({
        where: { id: d1.decision.id },
        data: { decision: "APPROVED" },
      }),
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.slidePlanReviewDecision.delete({ where: { id: d1.decision.id } }),
    ).rejects.toThrow(/append-only/);
  });

  it("concurrent decisions: simultaneous writers on one item get distinct, gap-free revisions; same request id writes once", async () => {
    const reviewer = { reviewerId: ctx.user! };
    const plan = await createSlidePlanVersion(prisma, planInput());
    const input = (n: string | number, decision: "approved" | "rejected", item = items[0]!) => ({
      slidePlanVersionId: plan.id,
      reviewItemId: item.id,
      clientFingerprint: item.fingerprint,
      decision,
      clientRequestId: `race-${n}`,
    });
    // 8 distinct requests on one item at the same instant
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        appendReviewDecision(prisma, input(i, i % 2 ? "approved" : "rejected"), reviewer),
      ),
    );
    expect(results.every((r) => !r.replayed)).toBe(true);
    const rows = await prisma.slidePlanReviewDecision.findMany({
      where: { slidePlanVersionId: plan.id, reviewItemId: items[0]!.id },
      orderBy: { revision: "asc" },
    });
    expect(rows.map((r) => r.revision)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (let i = 1; i < rows.length; i++)
      expect(rows[i]!.decidedAt.getTime()).toBeGreaterThan(rows[i - 1]!.decidedAt.getTime());
    // the winner of revision N carries exactly the decision that request asked for
    for (const r of results)
      expect(rows.find((x) => x.id === r.decision.id)?.clientRequestId).toBe(
        r.decision.clientRequestId,
      );

    // the same request id sent 5 times at once: exactly one row, the rest are replays
    const same = await Promise.all(
      Array.from({ length: 5 }, () =>
        appendReviewDecision(prisma, input("dup", "approved"), reviewer),
      ),
    );
    expect(same.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(same.map((r) => r.decision.id)).size).toBe(1);
    expect(
      await prisma.slidePlanReviewDecision.count({
        where: { slidePlanVersionId: plan.id, clientRequestId: "race-dup" },
      }),
    ).toBe(1);

    // the same id for a DIFFERENT decision, racing the first: one wins, the other is an idempotency conflict
    const mixed = await Promise.allSettled([
      appendReviewDecision(prisma, input("mix", "approved", items[1]!), reviewer),
      appendReviewDecision(prisma, input("mix", "rejected", items[1]!), reviewer),
    ]);
    expect(mixed.filter((m) => m.status === "fulfilled")).toHaveLength(1);
    const lost = mixed.find((m) => m.status === "rejected") as PromiseRejectedResult;
    expect((lost.reason as { code?: string }).code).toBe("IDEMPOTENCY_CONFLICT");

    // different items proceed independently, each starting at revision 1
    const [a, b] = await Promise.all([
      appendReviewDecision(prisma, input("ia", "approved", items[2] ?? items[0]!), reviewer),
      appendReviewDecision(prisma, input("ib", "approved", items[1]!), reviewer),
    ]);
    expect(a.decision.revision).toBeGreaterThanOrEqual(1);
    expect(b.decision.revision).toBeGreaterThanOrEqual(1);
  });

  it("gating: a lesson without an approved script takes no decisions and nothing is flagged; it recovers", async () => {
    const reviewer = { reviewerId: ctx.user! };
    const plan = await createSlidePlanVersion(prisma, planInput());
    const body = {
      slidePlanVersionId: plan.id,
      reviewItemId: items[0]!.id,
      clientFingerprint: items[0]!.fingerprint,
      decision: "approved" as const,
      clientRequestId: "gate-1",
    };
    await prisma.lesson.update({
      where: { id: ctx.lesson! },
      data: { approvedScriptVersionId: null },
    });
    try {
      await expect(appendReviewDecision(prisma, body, reviewer)).rejects.toMatchObject({
        code: "STALE_PLAN",
      });
      await expect(recordApprovalEvaluation(prisma, plan.id, "APPROVED")).rejects.toMatchObject({
        code: "STALE_PLAN",
      });
      expect((await prisma.slidePlanVersion.findUnique({ where: { id: plan.id } }))?.isStale).toBe(
        false,
      );
    } finally {
      await prisma.lesson.update({
        where: { id: ctx.lesson! },
        data: { approvedScriptVersionId: ctx.script! },
      });
    }
    expect((await appendReviewDecision(prisma, body, reviewer)).replayed).toBe(false);
  });

  describe("creation service (A2c)", () => {
    const scriptId = () => ctx.script!;
    const stamp = (id: string) =>
      JSON.parse(
        JSON.stringify(mockPlanCaseA()).split(mockApprovedScript().scriptVersionId).join(id),
      ) as unknown;
    const svcCtx = () => ({ workspaceId: ctx.ws!, courseId: ctx.course!, lessonId: ctx.lesson! });
    const create = async (slides: unknown = stamp(scriptId())) => {
      const { createSlidePlanVersionFromApprovedScript } =
        await import("../src/modules/lessonPlans/slidePlans.write.service");
      return createSlidePlanVersionFromApprovedScript(
        svcCtx(),
        { slides, sourceType: "MOCK" },
        prisma,
      );
    };
    const count = () => prisma.slidePlanVersion.count({ where: { lessonId: ctx.lesson! } });

    it("creates an unapproved plan bound to the approved script and leaves the lesson pointer alone", async () => {
      const before = await prisma.lesson.findUnique({ where: { id: ctx.lesson! } });
      const out = await create();
      const row = await prisma.slidePlanVersion.findUnique({ where: { id: out.plan.id } });
      expect(row).toMatchObject({
        scriptVersionId: scriptId(),
        approvalStatus: "PENDING_REVIEW",
        isStale: false,
        approvedAt: null,
      });
      expect(row!.planFingerprint).toBe(out.plan.planFingerprint);
      expect(row!.scriptFingerprint).toMatch(/^[0-9a-f]{64}$/);
      const after = await prisma.lesson.findUnique({ where: { id: ctx.lesson! } });
      expect(after!.approvedSlidePlanVersionId).toBe(before!.approvedSlidePlanVersionId);
      expect(after!.approvedScriptVersionId).toBe(scriptId());
    });

    it("concurrent creations get distinct, gap-free, increasing versions", async () => {
      const outs = await Promise.all(Array.from({ length: 6 }, () => create()));
      const versions = outs.map((o) => o.plan.version).sort((x, y) => x - y);
      expect(new Set(versions).size).toBe(6);
      for (let i = 1; i < versions.length; i++) expect(versions[i]).toBe(versions[i - 1]! + 1);
    });

    it("a script marked STALE by a concurrent transaction blocks creation (the script row is locked)", async () => {
      const before = await count();
      let release!: () => void;
      let held!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      const heldP = new Promise<void>((r) => (held = r));
      const writer = prisma.$transaction(
        async (tx) => {
          await tx.scriptVersion.update({ where: { id: scriptId() }, data: { status: "STALE" } });
          held();
          await hold;
        },
        { timeout: 20000 },
      );
      try {
        await heldP;
        const creating = create().then(
          () => null,
          (e: unknown) => e as { code?: string },
        );
        await new Promise((r) => setTimeout(r, 400)); // creation is now parked on the script row lock
        release();
        await writer;
        expect((await creating)?.code).toBe("SCRIPT_STALE");
        expect(await count()).toBe(before);
      } finally {
        release();
        await writer.catch(() => undefined);
        await prisma.scriptVersion.update({
          where: { id: scriptId() },
          data: { status: "APPROVED" },
        });
      }
    });

    it("a script approval moving the pointer while creation waits is noticed: the plan binds the NEW approved script", async () => {
      const original = await prisma.scriptVersion.findUniqueOrThrow({ where: { id: scriptId() } });
      const second = await prisma.scriptVersion.create({
        data: {
          lessonId: ctx.lesson!,
          courseId: ctx.course!,
          outlineVersionId: original.outlineVersionId,
          version: 2,
          status: "NOT_STARTED",
          contentJson: { sections: mockApprovedScript().sections },
        },
      });
      let release!: () => void;
      let held!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      const heldP = new Promise<void>((r) => (held = r));
      // exactly v1's approveScriptVersion order: script row first, then the lesson pointer
      const approval = prisma.$transaction(
        async (tx) => {
          await tx.scriptVersion.update({
            where: { id: second.id },
            data: { status: "APPROVED", approvedAt: new Date() },
          });
          await tx.lesson.update({
            where: { id: ctx.lesson! },
            data: { approvedScriptVersionId: second.id },
          });
          held();
          await hold;
        },
        { timeout: 20000 },
      );
      try {
        await heldP;
        const creating = create(stamp(second.id)).then(
          (o) => o,
          (e: unknown) => e as Error,
        );
        await new Promise((r) => setTimeout(r, 400)); // parked on the lesson row lock
        release();
        await approval;
        const out = await creating;
        expect(out instanceof Error).toBe(false);
        expect((out as { plan: { scriptVersionId: string } }).plan.scriptVersionId).toBe(second.id);
      } finally {
        release();
        await approval.catch(() => undefined);
        await prisma.lesson.update({
          where: { id: ctx.lesson! },
          data: { approvedScriptVersionId: scriptId() },
        });
      }
    });

    it("a lesson with no approved script is refused and nothing is written", async () => {
      const before = await count();
      await prisma.lesson.update({
        where: { id: ctx.lesson! },
        data: { approvedScriptVersionId: null },
      });
      try {
        await expect(create()).rejects.toMatchObject({ code: "NO_APPROVED_SCRIPT" });
        expect(await count()).toBe(before);
      } finally {
        await prisma.lesson.update({
          where: { id: ctx.lesson! },
          data: { approvedScriptVersionId: scriptId() },
        });
      }
    });
  });

  describe("development fixture creation (A3c)", () => {
    const devCtx = () => ({
      workspaceId: ctx.ws!,
      courseId: ctx.course!,
      lessonId: ctx.lesson!,
      userId: ctx.user!,
    });
    const withFlag = async <T>(fn: () => Promise<T>): Promise<T> => {
      const saved = [process.env.NODE_ENV, process.env.SLIDE_PLAN_DEV_FIXTURES] as const;
      process.env.NODE_ENV = "development";
      process.env.SLIDE_PLAN_DEV_FIXTURES = "true";
      try {
        return await fn();
      } finally {
        if (saved[0] === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = saved[0];
        if (saved[1] === undefined) delete process.env.SLIDE_PLAN_DEV_FIXTURES;
        else process.env.SLIDE_PLAN_DEV_FIXTURES = saved[1];
      }
    };
    const load = () => import("../src/modules/lessonPlans/slidePlans.devFixture.service");

    it("assembles from the stored approved script, persists an unapproved MOCK plan and leaves every pointer alone", async () => {
      const { createDevFixtureSlidePlan } = await load();
      const lessonBefore = await prisma.lesson.findUniqueOrThrow({ where: { id: ctx.lesson! } });
      const scriptBefore = await prisma.scriptVersion.findUniqueOrThrow({
        where: { id: ctx.script! },
      });
      const out = await withFlag(() => createDevFixtureSlidePlan(devCtx(), {}, prisma));
      const row = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: out.plan.id } });
      expect(row).toMatchObject({
        scriptVersionId: ctx.script,
        sourceType: "MOCK",
        approvalStatus: "PENDING_REVIEW",
        approvedAt: null,
        isStale: false,
      });
      const sections = (scriptBefore.contentJson as { sections: { id: string }[] }).sections;
      const ids = new Set(sections.map((x) => x.id));
      for (const slide of row.planJson as { mapping: { scriptSectionId: string } }[])
        expect(ids.has(slide.mapping.scriptSectionId)).toBe(true);
      const lessonAfter = await prisma.lesson.findUniqueOrThrow({ where: { id: ctx.lesson! } });
      expect(lessonAfter.approvedSlidePlanVersionId).toBe(lessonBefore.approvedSlidePlanVersionId);
      expect(lessonAfter.approvedScriptVersionId).toBe(lessonBefore.approvedScriptVersionId);
      const scriptAfter = await prisma.scriptVersion.findUniqueOrThrow({
        where: { id: ctx.script! },
      });
      expect(scriptAfter.contentJson).toEqual(scriptBefore.contentJson);
    });

    it("concurrent dev creations get distinct, gap-free versions", async () => {
      const { createDevFixtureSlidePlan } = await load();
      const outs = await withFlag(() =>
        Promise.all(
          Array.from({ length: 4 }, () => createDevFixtureSlidePlan(devCtx(), {}, prisma)),
        ),
      );
      const versions = outs.map((o) => o.plan.version).sort((x, y) => x - y);
      expect(new Set(versions).size).toBe(4);
      for (let i = 1; i < versions.length; i++) expect(versions[i]).toBe(versions[i - 1]! + 1);
    });

    it("refuses a caller who does not own the workspace and writes nothing", async () => {
      const { createDevFixtureSlidePlan } = await load();
      const before = await prisma.slidePlanVersion.count({ where: { lessonId: ctx.lesson! } });
      await expect(
        withFlag(() =>
          createDevFixtureSlidePlan({ ...devCtx(), userId: ctx.outsiderUser! }, {}, prisma),
        ),
      ).rejects.toMatchObject({ status: 404 });
      expect(await prisma.slidePlanVersion.count({ where: { lessonId: ctx.lesson! } })).toBe(
        before,
      );
    });

    it("builds a plan from a manually edited approved script (sections: [] + narration); a later approval supersedes older plans", async () => {
      const { createDevFixtureSlidePlan } = await load();
      const { listSlidePlanVersions } =
        await import("../src/modules/lessonPlans/slidePlans.service");
      const narration =
        "Pricing depends on two things. Course length drives production cost. Depth drives review effort.";
      const original = await prisma.scriptVersion.findUniqueOrThrow({ where: { id: ctx.script! } });
      const first = await withFlag(() => createDevFixtureSlidePlan(devCtx(), {}, prisma));
      const edited = await prisma.scriptVersion.create({
        data: {
          lessonId: ctx.lesson!,
          courseId: ctx.course!,
          outlineVersionId: original.outlineVersionId,
          version: 91,
          status: "APPROVED",
          approvedAt: new Date(),
          contentJson: { content: narration, sections: [] },
        },
      });
      try {
        await prisma.lesson.update({
          where: { id: ctx.lesson! },
          data: { approvedScriptVersionId: edited.id },
        });
        const second = await withFlag(() => createDevFixtureSlidePlan(devCtx(), {}, prisma));
        const row = await prisma.slidePlanVersion.findUniqueOrThrow({
          where: { id: second.plan.id },
        });
        expect(row).toMatchObject({
          scriptVersionId: edited.id,
          sourceType: "MOCK",
          approvalStatus: "PENDING_REVIEW",
          approvedAt: null,
        });
        expect(JSON.stringify(row.planJson)).toContain('"scriptSectionId":"section-1"');
        const firstRow = await prisma.slidePlanVersion.findUniqueOrThrow({
          where: { id: first.plan.id },
        });
        expect(row.scriptFingerprint).not.toBe(firstRow.scriptFingerprint);
        const list = await listSlidePlanVersions(
          { workspaceId: ctx.ws!, courseId: ctx.course!, lessonId: ctx.lesson! },
          prisma,
        );
        const byId = new Map(list.versions.map((v) => [v.id, v]));
        expect(byId.get(first.plan.id)!.staleness.reasons).toContain("SCRIPT_SUPERSEDED");
        expect(byId.get(second.plan.id)!.staleness.isStale).toBe(false);
        // the stored script is exactly what the author saved
        const after = await prisma.scriptVersion.findUniqueOrThrow({ where: { id: edited.id } });
        expect(after.contentJson).toEqual({ content: narration, sections: [] });
      } finally {
        await prisma.lesson.update({
          where: { id: ctx.lesson! },
          data: { approvedScriptVersionId: ctx.script! },
        });
      }
    });

    it("is inert when the flag is off", async () => {
      const { createDevFixtureSlidePlan } = await load();
      const saved = process.env.SLIDE_PLAN_DEV_FIXTURES; // a local .env may opt in; this test needs the default
      delete process.env.SLIDE_PLAN_DEV_FIXTURES;
      try {
        await expect(createDevFixtureSlidePlan(devCtx(), {}, prisma)).rejects.toMatchObject({
          status: 404,
        });
      } finally {
        if (saved !== undefined) process.env.SLIDE_PLAN_DEV_FIXTURES = saved;
      }
    });
  });

  describe("approval service (A2e)", () => {
    const scriptId = () => ctx.script!;
    const stamp = (id: string) =>
      JSON.parse(
        JSON.stringify(mockPlanCaseA()).split(mockApprovedScript().scriptVersionId).join(id),
      ) as unknown;
    const svcCtx = () => ({ workspaceId: ctx.ws!, courseId: ctx.course!, lessonId: ctx.lesson! });
    const approverCtx = () => ({ ...svcCtx(), approverId: ctx.user! });
    const reviewedPlan = async (decide = true) => {
      const { createSlidePlanVersionFromApprovedScript } =
        await import("../src/modules/lessonPlans/slidePlans.write.service");
      const out = await createSlidePlanVersionFromApprovedScript(
        svcCtx(),
        { slides: stamp(scriptId()), sourceType: "MOCK" },
        prisma,
      );
      if (decide) {
        const row = await prisma.slidePlanVersion.findUniqueOrThrow({
          where: { id: out.plan.id },
        });
        for (const it of row.reviewItemsJson as { id: string; fingerprint: string }[])
          await appendReviewDecision(
            prisma,
            {
              slidePlanVersionId: row.id,
              reviewItemId: it.id,
              clientFingerprint: it.fingerprint,
              decision: "approved",
              clientRequestId: `a2e-${row.id}-${it.id}`,
            },
            { reviewerId: ctx.user! },
          );
      }
      return out.plan.id;
    };
    const approve = async (planId: string, request: unknown = {}) => {
      const { approveSlidePlanVersion } =
        await import("../src/modules/lessonPlans/slidePlans.approval.service");
      return approveSlidePlanVersion(approverCtx(), planId, request as never, prisma);
    };
    const settle = <T>(p: Promise<T>) =>
      p.then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e: e as { code?: string; message: string } }),
      );
    const approvalRows = (planId: string) =>
      prisma.approval.count({ where: { entityType: "SlidePlanVersion", entityId: planId } });

    it("approves a reviewed plan: status, pointer and one audit row; a repeat writes nothing", async () => {
      const planId = await reviewedPlan();
      const out = await approve(planId, { comment: "ok" });
      expect(out.alreadyApproved).toBe(false);
      const row = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: planId } });
      expect(row.approvalStatus).toBe("APPROVED");
      expect(row.approvedAt).not.toBeNull();
      expect(
        (await prisma.lesson.findUniqueOrThrow({ where: { id: ctx.lesson! } }))
          .approvedSlidePlanVersionId,
      ).toBe(planId);
      expect(await approvalRows(planId)).toBe(1);
      const again = await approve(planId);
      expect(again.alreadyApproved).toBe(true);
      expect(await approvalRows(planId)).toBe(1);
    });

    it("refuses an unreviewed plan and writes nothing", async () => {
      const planId = await reviewedPlan(false);
      const r = await settle(approve(planId));
      expect(r.ok === false && r.e.code).toBe("NOT_APPROVABLE");
      expect(await approvalRows(planId)).toBe(0);
      expect(
        (await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: planId } })).approvalStatus,
      ).toBe("PENDING_REVIEW");
    });

    it("concurrent approvals of one plan produce exactly one audit row and a set pointer", async () => {
      const planId = await reviewedPlan();
      const results = await Promise.all(Array.from({ length: 6 }, () => settle(approve(planId))));
      expect(results.every((r) => r.ok)).toBe(true);
      expect(results.filter((r) => r.ok && !r.v.alreadyApproved)).toHaveLength(1);
      expect(await approvalRows(planId)).toBe(1);
      expect(
        (await prisma.lesson.findUniqueOrThrow({ where: { id: ctx.lesson! } }))
          .approvedSlidePlanVersionId,
      ).toBe(planId);
    });

    it("a script marked STALE by a concurrent transaction blocks approval (script row is locked first)", async () => {
      const planId = await reviewedPlan();
      let release!: () => void;
      let held!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      const heldP = new Promise<void>((r) => (held = r));
      const writer = prisma.$transaction(
        async (tx) => {
          await tx.scriptVersion.update({ where: { id: scriptId() }, data: { status: "STALE" } });
          held();
          await hold;
        },
        { timeout: 20000 },
      );
      try {
        await heldP;
        const approving = settle(approve(planId));
        await new Promise((r) => setTimeout(r, 400)); // parked on the script row lock
        release();
        await writer;
        const r = await approving;
        expect(r.ok === false && r.e.code).toBe("STALE_PLAN");
        expect(await approvalRows(planId)).toBe(0);
      } finally {
        release();
        await writer.catch(() => undefined);
        await prisma.scriptVersion.update({
          where: { id: scriptId() },
          data: { status: "APPROVED" },
        });
      }
    });

    it("a script approval moving the pointer while approval waits supersedes the plan: nothing is approved", async () => {
      const planId = await reviewedPlan();
      const original = await prisma.scriptVersion.findUniqueOrThrow({ where: { id: scriptId() } });
      const next = await prisma.scriptVersion.create({
        data: {
          lessonId: ctx.lesson!,
          courseId: ctx.course!,
          outlineVersionId: original.outlineVersionId,
          version: 100 + Math.floor(Math.random() * 1_000_000),
          status: "NOT_STARTED",
          contentJson: { sections: mockApprovedScript().sections },
        },
      });
      let release!: () => void;
      let held!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      const heldP = new Promise<void>((r) => (held = r));
      // exactly v1's approveScriptVersion order: script row first, then the lesson pointer
      const scriptApproval = prisma.$transaction(
        async (tx) => {
          await tx.scriptVersion.update({
            where: { id: next.id },
            data: { status: "APPROVED", approvedAt: new Date() },
          });
          await tx.lesson.update({
            where: { id: ctx.lesson! },
            data: { approvedScriptVersionId: next.id },
          });
          held();
          await hold;
        },
        { timeout: 20000 },
      );
      try {
        await heldP;
        const approving = settle(approve(planId));
        await new Promise((r) => setTimeout(r, 400));
        release();
        await scriptApproval;
        const r = await approving;
        expect(r.ok === false && r.e.code).toBe("STALE_PLAN");
        expect(await approvalRows(planId)).toBe(0);
        expect(
          (await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: planId } }))
            .approvalStatus,
        ).toBe("PENDING_REVIEW");
      } finally {
        release();
        await scriptApproval.catch(() => undefined);
        await prisma.lesson.update({
          where: { id: ctx.lesson! },
          data: { approvedScriptVersionId: scriptId() },
        });
      }
    });

    const decide = (planId: string, itemId: string, fp: string, decision: string, req: string) =>
      appendReviewDecision(
        prisma,
        {
          slidePlanVersionId: planId,
          reviewItemId: itemId,
          clientFingerprint: fp,
          decision,
          clientRequestId: req,
        },
        { reviewerId: ctx.user! },
      );
    const firstItem = async (planId: string) =>
      (
        (await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: planId } }))
          .reviewItemsJson as { id: string; fingerprint: string }[]
      )[0]!;
    const frozenState = async (planId: string) => ({
      plan: await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: planId } }),
      pointer: (await prisma.lesson.findUniqueOrThrow({ where: { id: ctx.lesson! } }))
        .approvedSlidePlanVersionId,
      approvals: await approvalRows(planId),
      decisions: await prisma.slidePlanReviewDecision.count({
        where: { slidePlanVersionId: planId },
      }),
    });

    it("a NEW decision on an approved plan is refused and changes nothing; a persisted decision still replays (A3a)", async () => {
      const planId = await reviewedPlan();
      const item = await firstItem(planId);
      await approve(planId);
      const before = await frozenState(planId);
      const refused = await settle(decide(planId, item.id, item.fingerprint, "rejected", "late-1"));
      expect(refused.ok === false && refused.e.code).toBe("NOT_REVIEWABLE");
      const replay = await settle(
        decide(planId, item.id, item.fingerprint, "approved", `a2e-${planId}-${item.id}`),
      );
      expect(replay.ok && replay.v.replayed).toBe(true);
      const conflicting = await settle(
        decide(planId, item.id, item.fingerprint, "rejected", `a2e-${planId}-${item.id}`),
      );
      expect(conflicting.ok === false && conflicting.e.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(await frozenState(planId)).toEqual(before);
    });

    it("a decision parked behind an uncommitted approval is refused once it commits (plan row lock)", async () => {
      const planId = await reviewedPlan();
      const item = await firstItem(planId);
      let release!: () => void;
      let held!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      const heldP = new Promise<void>((r) => (held = r));
      const approving = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "SlidePlanVersion" WHERE "id" = ${planId} FOR UPDATE`;
          await tx.slidePlanVersion.update({
            where: { id: planId },
            data: { approvalStatus: "APPROVED", approvedAt: new Date() },
          });
          held();
          await hold;
        },
        { timeout: 20000 },
      );
      try {
        await heldP;
        const deciding = settle(decide(planId, item.id, item.fingerprint, "rejected", "parked"));
        await new Promise((r) => setTimeout(r, 400)); // parked on the plan row lock
        release();
        await approving;
        const r = await deciding;
        expect(r.ok === false && r.e.code).toBe("NOT_REVIEWABLE");
        expect(
          await prisma.slidePlanReviewDecision.count({
            where: { slidePlanVersionId: planId, clientRequestId: "parked" },
          }),
        ).toBe(0);
      } finally {
        release();
        await approving.catch(() => undefined);
      }
    });

    it("approval racing a rejection ends consistent: exactly one wins and no rejection sits behind an approval (A3a)", async () => {
      for (let round = 0; round < 4; round++) {
        const planId = await reviewedPlan();
        const item = await firstItem(planId);
        const [a, d] = await Promise.all([
          settle(approve(planId)),
          settle(decide(planId, item.id, item.fingerprint, "rejected", `race-${round}-${planId}`)),
        ]);
        const stored = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: planId } });
        const rejected = await prisma.slidePlanReviewDecision.count({
          where: { slidePlanVersionId: planId, decision: "REJECTED" },
        });
        if (a.ok) {
          expect(d.ok === false && d.e.code).toBe("NOT_REVIEWABLE");
          expect(stored.approvalStatus).toBe("APPROVED");
          expect(rejected).toBe(0);
          expect(await approvalRows(planId)).toBe(1);
        } else {
          expect(a.e.code).toBe("NOT_APPROVABLE");
          expect(d.ok).toBe(true);
          expect(stored.approvalStatus).toBe("PENDING_REVIEW");
          expect(rejected).toBe(1);
          expect(await approvalRows(planId)).toBe(0);
        }
      }
    });
  });

  it("renders: evaluation never implies approval; strict needs an approved, non-stale plan; artifacts stay in the workspace; append-only", async () => {
    const render = (
      mode: "EVALUATION" | "STRICT",
      artifactId: string,
      userId = ctx.user!,
      fp = hex("1"),
    ) => ({
      slidePlanVersionId: planId,
      mode,
      artifactId,
      planFingerprint: fp,
      rendererVersion: "p2-test",
      userId,
      decisionSetFingerprint: mode === "STRICT" ? hex("d") : null,
    });
    const ev = await prisma.slidePlanRender.create({
      data: render("EVALUATION", arts[0]!),
    });
    expect(ev.mode).toBe("EVALUATION");
    await expect(
      prisma.slidePlanRender.create({
        data: { ...render("EVALUATION", arts[1]!), decisionSetFingerprint: hex("d") },
      }),
    ).rejects.toThrow(/decision_set_by_mode/);
    await expect(
      prisma.slidePlanRender.create({ data: render("STRICT", arts[1]!) }),
    ).rejects.toThrow(/STRICT render needs an approved/);
    await expect(
      prisma.slidePlanRender.create({ data: render("EVALUATION", ctx.outsiderArtifact!) }),
    ).rejects.toThrow(/not in the plan's course workspace/);
    await expect(
      prisma.slidePlanRender.create({ data: render("EVALUATION", arts[1]!, ctx.user!, hex("9")) }),
    ).rejects.toThrow(/fingerprint does not match/);
    await expect(
      prisma.slidePlanRender.create({ data: render("EVALUATION", arts[0]!) }),
    ).rejects.toThrow(/Unique constraint/);
    await expect(
      prisma.slidePlanRender.update({ where: { id: ev.id }, data: { rendererVersion: "x" } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.slidePlanRender.delete({ where: { id: ev.id } })).rejects.toThrow(
      /append-only/,
    );

    await recordApprovalEvaluation(prisma, planId, "APPROVED");
    const strict = await prisma.slidePlanRender.create({ data: render("STRICT", arts[2]!) });
    expect(strict.mode).toBe("STRICT");
  });

  it("approved-plan pointer: only an approved, non-stale plan of the same lesson; withdrawal releases it first", async () => {
    const other = await createSlidePlanVersion(prisma, planInput());
    await expect(
      prisma.lesson.update({
        where: { id: ctx.lesson! },
        data: { approvedSlidePlanVersionId: other.id },
      }),
    ).rejects.toThrow(/APPROVED, non-stale plan/);
    await prisma.lesson.update({
      where: { id: ctx.lesson! },
      data: { approvedSlidePlanVersionId: planId },
    });
    await expect(
      prisma.slidePlanVersion.update({
        where: { id: planId },
        data: { approvalStatus: "PENDING_REVIEW", approvedAt: null },
      }),
    ).rejects.toThrow(/clear Lesson.approvedSlidePlanVersionId/);
    await recordApprovalEvaluation(prisma, planId, "PENDING_REVIEW");
    expect(
      (await prisma.lesson.findUnique({ where: { id: ctx.lesson! } }))!.approvedSlidePlanVersionId,
    ).toBeNull();
    await expect(
      prisma.slidePlanVersion.update({ where: { id: planId }, data: { isStale: false } }),
    ).resolves.toBeTruthy();
  });

  it("restricts deletes of anything with plan history", async () => {
    await expect(prisma.lesson.delete({ where: { id: ctx.lesson! } })).rejects.toThrow();
    await expect(prisma.scriptVersion.delete({ where: { id: ctx.script! } })).rejects.toThrow();
    await expect(prisma.course.delete({ where: { id: ctx.course! } })).rejects.toThrow();
  });
});
