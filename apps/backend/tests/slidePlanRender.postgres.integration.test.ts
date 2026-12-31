import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  buildPlanReviewItems,
  fingerprintPlan,
  fingerprintScript,
  validateAssembledPlan,
} from "../src/lib/slides/slidePlanFacade";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";
import { LocalFilesystemStorageAdapter } from "../src/lib/storage/LocalFilesystemStorageAdapter";
import {
  appendReviewDecision,
  createSlidePlanVersion,
  markSlidePlanVersionsStale,
} from "../src/modules/lessonPlans/slidePlanPersistence";
import { approveSlidePlanVersion } from "../src/modules/lessonPlans/slidePlans.approval.service";
import { readZip, slideNumbers } from "./support/pptxZip";

/**
 * Task A4-R1. REAL-POSTGRES integration test for the production render service: real locks, real triggers, real
 * PptxGenJS, a real (temporary-directory) storage adapter. OPT-IN, with the same gate as
 * slidePlanPersistence.postgres.integration.test.ts: skipped unless SLIDE_PLAN_DB_TEST_URL points at a DISPOSABLE
 * database (its name must contain "test", "scratch" or "disposable") that already had `prisma migrate deploy` applied.
 * It never reads .env. The append-only tables cannot be cleaned up by design, so every run uses unique ids and leaves
 * its rows behind: use a throwaway database. Files are written only under a fresh OS temp directory, removed at the end.
 *
 *   SLIDE_PLAN_DB_TEST_URL=postgresql://localhost/slideplan_test npx vitest run tests/slidePlanRender.postgres.integration.test.ts
 */
const url = process.env.SLIDE_PLAN_DB_TEST_URL ?? "";
const safe = /^postgres(ql)?:\/\/.+\/[^/?]*(test|scratch|disposable)[^/?]*(\?.*)?$/i.test(url);
const enabled = url !== "" && safe;

describe.skipIf(!enabled)("Slide Plan v2 production render (real Postgres)", () => {
  let prisma: PrismaClient;
  let dir = "";
  let storage: LocalFilesystemStorageAdapter;
  const run = randomUUID().slice(0, 8);
  const files = () => readdirSync(dir).filter((f) => f.endsWith(".pptx"));
  const svcP = () => import("../src/modules/lessonPlans/slidePlans.render.service");

  /** A fresh tenant whose lesson has an approved script and a fully reviewed, APPROVED, current plan. */
  async function approvedPlan(tag: string) {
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
    const sections = mockApprovedScript().sections;
    const script = await prisma.scriptVersion.create({
      data: {
        lessonId: lesson.id,
        courseId: course.id,
        outlineVersionId: outline.id,
        version: 1,
        status: "APPROVED",
        approvedAt: new Date(),
        contentJson: { sections },
      },
    });
    await prisma.lesson.update({
      where: { id: lesson.id },
      data: { approvedScriptVersionId: script.id },
    });

    const scriptInput = { scriptVersionId: script.id, sections } as never;
    const planJson = JSON.parse(
      JSON.stringify(mockPlanCaseA()).split(mockApprovedScript().scriptVersionId).join(script.id),
    );
    const reviewItems = [...buildPlanReviewItems(planJson, scriptInput)];
    const plan = await createSlidePlanVersion(prisma, {
      lessonId: lesson.id,
      courseId: course.id,
      scriptVersionId: script.id,
      sourceType: "OFFLINE_IMPORT",
      planJson,
      planFingerprint: fingerprintPlan(planJson),
      scriptFingerprint: fingerprintScript(scriptInput),
      planSchemaVersion: "2.0",
      validationState: validateAssembledPlan(planJson, scriptInput).state as never,
      validationDiagnostics: {},
      reviewItems,
      approvalStatus: "PENDING_REVIEW",
    });
    for (const [i, it] of reviewItems.entries())
      await appendReviewDecision(
        prisma,
        {
          slidePlanVersionId: plan.id,
          reviewItemId: it.id,
          clientFingerprint: it.fingerprint,
          decision: "approved",
          clientRequestId: `r${i}`,
        },
        { reviewerId: user.id },
      );
    const scope = { workspaceId: ws.id, courseId: course.id, lessonId: lesson.id };
    await approveSlidePlanVersion({ ...scope, approverId: user.id }, plan.id, {}, prisma);
    return {
      user: user.id,
      ws: ws.id,
      course: course.id,
      lesson: lesson.id,
      script: script.id,
      plan: plan.id,
      scope,
    };
  }
  const renderOnce = async (
    f: Awaited<ReturnType<typeof approvedPlan>>,
    deps: { db?: PrismaClient; storage?: never } = {},
  ) => {
    const svc = await svcP();
    return svc.renderApprovedSlidePlan(
      { ...f.scope, userId: f.user },
      f.plan,
      {},
      { db: deps.db ?? prisma, storage: (deps.storage ?? storage) as never },
    );
  };
  const failure = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as Error & { code?: string; status?: number };
    }
    return null;
  };
  const rendersOf = (planId: string) =>
    prisma.slidePlanRender.findMany({
      where: { slidePlanVersionId: planId },
      orderBy: { createdAt: "asc" },
    });
  const pointerState = async (f: { lesson: string; plan: string }) =>
    JSON.stringify({
      lesson: await prisma.lesson.findUnique({ where: { id: f.lesson } }),
      plan: await prisma.slidePlanVersion.findUnique({ where: { id: f.plan } }),
      decisions: await prisma.slidePlanReviewDecision.findMany({
        where: { slidePlanVersionId: f.plan },
        orderBy: [{ reviewItemId: "asc" }, { revision: "asc" }],
      }),
    });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    (globalThis as { prisma?: unknown }).prisma = prisma; // keeps the services' default client import inert
    dir = mkdtempSync(join(tmpdir(), "slideplan-render-it-"));
    storage = new LocalFilesystemStorageAdapter(dir);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("renders an approved plan: a valid STRICT SlidePlanRender, an Artifact in the workspace, a readable multi-slide PPTX", async () => {
    const f = await approvedPlan("basic");
    const before = await pointerState(f);
    const out = await renderOnce(f);
    expect(out.reused).toBe(false);

    const [row, ...rest] = await rendersOf(f.plan);
    expect(rest).toHaveLength(0);
    const plan = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: f.plan } });
    expect(row).toMatchObject({
      id: out.render.id,
      mode: "STRICT",
      planFingerprint: plan.planFingerprint,
      userId: f.user,
      artifactId: out.render.artifact.id,
    });
    expect(row!.decisionSetFingerprint).toMatch(/^[0-9a-f]{64}$/);
    const art = await prisma.artifact.findUniqueOrThrow({ where: { id: row!.artifactId } });
    expect(art).toMatchObject({ workspaceId: f.ws, type: "slide_plan_pptx", status: "active" });

    const chunks: Buffer[] = [];
    for await (const c of await storage.get(art.storageKey)) chunks.push(c as Buffer);
    const bytes = Buffer.concat(chunks);
    expect(bytes.length).toBe(art.size);
    const zip = readZip(bytes);
    expect(slideNumbers(zip)).toEqual((plan.planJson as unknown[]).map((_, i) => i + 1));
    // append-only history and approved pointers are untouched by rendering
    expect(await pointerState(f)).toBe(before);
  });

  it("is idempotent: a repeat returns the same render and writes nothing", async () => {
    const f = await approvedPlan("idem");
    const first = await renderOnce(f);
    const filesBefore = files().length;
    const second = await renderOnce(f);
    expect(second.reused).toBe(true);
    expect(second.render.id).toBe(first.render.id);
    expect(await rendersOf(f.plan)).toHaveLength(1);
    expect(files()).toHaveLength(filesBefore);
  });

  it("concurrent requests cannot create duplicate authoritative renders (real row locks) and leave no orphan file", async () => {
    const f = await approvedPlan("race");
    const filesBefore = files().length;
    const results = await Promise.all(Array.from({ length: 6 }, () => renderOnce(f)));
    expect(await rendersOf(f.plan)).toHaveLength(1);
    expect(new Set(results.map((r) => r.render.id)).size).toBe(1);
    expect(results.filter((r) => !r.reused)).toHaveLength(1);
    expect(
      await prisma.artifact.count({ where: { workspaceId: f.ws, type: "slide_plan_pptx" } }),
    ).toBe(1);
    expect(files()).toHaveLength(filesBefore + 1);
  });

  it("a corrupted stored file is not reused: a new render is appended and the earlier row is kept as history", async () => {
    const f = await approvedPlan("corrupt");
    const first = await renderOnce(f);
    const art = await prisma.artifact.findUniqueOrThrow({
      where: { id: first.render.artifact.id },
    });
    writeFileSync(join(dir, art.storageKey), "damaged");
    const second = await renderOnce(f);
    expect(second.reused).toBe(false);
    const rows = await rendersOf(f.plan);
    expect(rows.map((r) => r.id)).toEqual([first.render.id, second.render.id]);
  });

  it("a superseded script means no render, no artifact and no file", async () => {
    const f = await approvedPlan("superseded");
    const filesBefore = files().length;
    const s2 = await prisma.scriptVersion.create({
      data: {
        lessonId: f.lesson,
        courseId: f.course,
        outlineVersionId: (
          await prisma.scriptVersion.findUniqueOrThrow({ where: { id: f.script } })
        ).outlineVersionId,
        version: 2,
        status: "APPROVED",
        approvedAt: new Date(),
        contentJson: { sections: mockApprovedScript().sections },
      },
    });
    await prisma.lesson.update({
      where: { id: f.lesson },
      data: { approvedScriptVersionId: s2.id },
    });
    const e = await failure(renderOnce(f));
    expect([e?.code, e?.status]).toEqual(["STALE_PLAN", 409]);
    expect(await rendersOf(f.plan)).toHaveLength(0);
    expect(
      await prisma.artifact.count({ where: { workspaceId: f.ws, type: "slide_plan_pptx" } }),
    ).toBe(0);
    expect(files()).toHaveLength(filesBefore);
  });

  it("a script approved WHILE rendering is in progress never produces a current render, and the file is removed", async () => {
    const f = await approvedPlan("midflight");
    const filesBefore = files().length;
    const outline = (await prisma.scriptVersion.findUniqueOrThrow({ where: { id: f.script } }))
      .outlineVersionId;
    const racing = {
      put: async (b: Buffer, n: string) => {
        const key = await storage.put(b, n);
        const s2 = await prisma.scriptVersion.create({
          data: {
            lessonId: f.lesson,
            courseId: f.course,
            outlineVersionId: outline,
            version: 2,
            status: "APPROVED",
            approvedAt: new Date(),
            contentJson: { sections: mockApprovedScript().sections },
          },
        });
        await prisma.lesson.update({
          where: { id: f.lesson },
          data: { approvedScriptVersionId: s2.id },
        });
        return key;
      },
      get: storage.get.bind(storage),
      delete: storage.delete.bind(storage),
    };
    const e = await failure(renderOnce(f, { storage: racing as never }));
    expect([e?.code, e?.status]).toEqual(["STALE_PLAN", 409]);
    expect(await rendersOf(f.plan)).toHaveLength(0);
    expect(
      await prisma.artifact.count({ where: { workspaceId: f.ws, type: "slide_plan_pptx" } }),
    ).toBe(0);
    expect(files()).toHaveLength(filesBefore);
  });

  it("a failure after the rows were inserted rolls the transaction back and deletes the stored file", async () => {
    // R3-Fix3 (F94): the fault must be raised INSIDE the transaction body (after the Artifact and the SlidePlanRender rows were inserted, before the body returns). The service then sees BODY_THREW, which proves
    // COMMIT was never issued, so the unreferenced staged file may be deleted (B5.2 F45/F50: only a body that never started or threw is a confirmed rollback).
    const f = await approvedPlan("rollback");
    const filesBefore = files().length;
    const failing = {
      ...prisma,
      $transaction: (fn: (tx: never) => Promise<unknown>, o?: never) =>
        prisma.$transaction(async (tx) => {
          const faulty = new Proxy(tx as unknown as Record<string | symbol, unknown>, {
            get: (t, k) => {
              const v = t[k];
              if (k !== "slidePlanRender") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
              return new Proxy(v as Record<string | symbol, unknown>, {
                get: (dt, dk) => {
                  const m = dt[dk];
                  if (dk !== "create") return typeof m === "function" ? (m as (...a: unknown[]) => unknown).bind(dt) : m;
                  return async (...a: unknown[]) => {
                    await (m as (...x: unknown[]) => Promise<unknown>).apply(dt, a); // the LAST insert (the Artifact was inserted just before it) really executed
                    throw new Error("simulated failure after both inserts");
                  };
                },
              });
            },
          });
          return fn(faulty as never);
        }, o),
    } as unknown as PrismaClient;
    const e = await failure(renderOnce(f, { db: failing }));
    expect(e?.message).toMatch(/simulated failure/);
    expect(await rendersOf(f.plan)).toHaveLength(0);
    expect(
      await prisma.artifact.count({ where: { workspaceId: f.ws, type: "slide_plan_pptx" } }),
    ).toBe(0);
    expect(files()).toHaveLength(filesBefore);
  });

  it("an error AFTER the transaction body completed is an AMBIGUOUS outcome: the real rollback leaves no rows, but the service cannot prove it, so the staged file is PRESERVED (B5.2 F45/F50)", async () => {
    const f = await approvedPlan("ambiguous");
    const filesBefore = files().length;
    const failing = {
      ...prisma,
      $transaction: (fn: (tx: never) => Promise<unknown>, o?: never) =>
        prisma.$transaction(async (tx) => {
          await fn(tx as never); // the body completed normally...
          throw new Error("simulated failure after the body completed"); // ...then the callback fails before COMMIT: the database rolls back, the application cannot know that
        }, o),
    } as unknown as PrismaClient;
    const e = await failure(renderOnce(f, { db: failing }));
    expect(e?.message).toMatch(/simulated failure/);
    expect(await rendersOf(f.plan)).toHaveLength(0); // really rolled back
    expect(
      await prisma.artifact.count({ where: { workspaceId: f.ws, type: "slide_plan_pptx" } }),
    ).toBe(0);
    expect(files()).toHaveLength(filesBefore + 1); // preserved on purpose: deletion needs proof the commit did not happen
  });

  it("refuses an unapproved plan and another user's plan, and persists nothing", async () => {
    const a = await approvedPlan("tenant-a");
    const b = await approvedPlan("tenant-b");
    const svc = await svcP();
    const stranger = await failure(
      svc.renderApprovedSlidePlan(
        { ...a.scope, userId: b.user },
        a.plan,
        {},
        { db: prisma, storage: storage as never },
      ),
    );
    expect(stranger?.status).toBe(404);
    const crossLesson = await failure(
      svc.renderApprovedSlidePlan(
        { ...b.scope, userId: b.user },
        a.plan,
        {},
        { db: prisma, storage: storage as never },
      ),
    );
    expect(crossLesson?.status).toBe(404);
    expect(await rendersOf(a.plan)).toHaveLength(0);
  });

  it("the database trigger remains the final backstop: a STRICT row for a plan made stale by the production path is refused", async () => {
    const f = await approvedPlan("trigger");
    const out = await renderOnce(f);
    const plan = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: f.plan } });
    const art = async (tag: string) =>
      (
        await prisma.artifact.create({
          data: {
            workspaceId: f.ws,
            type: "slide_plan_pptx",
            storageKey: `trigger-${tag}-${run}`,
            size: 1,
            checksum: "x",
          },
        })
      ).id;
    const row = (mode: "STRICT" | "EVALUATION", artifactId: string) => ({
      slidePlanVersionId: f.plan,
      mode,
      artifactId,
      planFingerprint: plan.planFingerprint,
      decisionSetFingerprint: mode === "STRICT" ? "d".repeat(64) : null,
      rendererVersion: out.render.rendererVersion,
      userId: f.user,
    });

    // The schema forbids "approved AND stale" (SlidePlanVersion_stale_not_approved), so a stale plan is reached the way
    // production reaches it: markSlidePlanVersionsStale releases the lesson pointer, withdraws the approval and sets
    // the one-way stale flag in one transaction. No constraint or trigger is bypassed.
    await prisma.$transaction((tx) => markSlidePlanVersionsStale(tx, f.course, [f.script]));
    const stale = await prisma.slidePlanVersion.findUniqueOrThrow({ where: { id: f.plan } });
    expect([stale.isStale, stale.approvalStatus]).toEqual([true, "PENDING_REVIEW"]);

    // The failure must come from the SlidePlanRender trigger itself, not from an unrelated earlier CHECK.
    const refused = await failure(
      prisma.slidePlanRender.create({ data: row("STRICT", await art("s")) }),
    );
    expect(refused?.message).toMatch(
      /SlidePlanRender: STRICT render needs an approved, non-stale plan/,
    );
    expect(refused?.message).not.toMatch(/SlidePlanVersion_stale_not_approved/);
    expect(
      await prisma.slidePlanRender.count({ where: { slidePlanVersionId: f.plan, mode: "STRICT" } }),
    ).toBe(1); // only the earlier, legitimate render

    // Control: the same plan still accepts an EVALUATION row, so it is specifically STRICT that the trigger guards.
    await expect(
      prisma.slidePlanRender.create({ data: row("EVALUATION", await art("e")) }),
    ).resolves.toBeTruthy();

    // and the service refuses the plan up front (its approval was withdrawn when it went stale)
    const e = await failure(renderOnce(f));
    expect(e?.code).toBe("NOT_APPROVED");
  });
});
