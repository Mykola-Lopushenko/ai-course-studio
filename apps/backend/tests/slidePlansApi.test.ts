import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";
import {
  buildPlanReviewItems,
  fingerprintPlan,
  fingerprintScript,
} from "../src/lib/slides/slidePlanFacade";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";

/**
 * P3B-2B.10C-A3b. HTTP tests for the Slide Plan v2 API. The REAL app (createApp) runs with the REAL session, cookie,
 * CSRF, auth and error-handler middleware and the REAL controller/services; only the database is a stand-in: the
 * project's shared fake Prisma (users, sessions, workspaces, courses, lessons, script versions) plus an in-memory
 * implementation of the Slide Plan tables that models the plan-row/lesson-row locks as no-ops (the single event loop
 * serialises the stand-in) and the database's append-only/ordering rules at the level the services depend on. Real
 * locking and trigger behaviour is covered by the opt-in PostgreSQL suite, not here. Synthetic fixtures only.
 */
const store = vi.hoisted(() => ({
  plans: [] as Record<string, unknown>[],
  decisions: [] as Record<string, unknown>[],
  approvals: [] as Record<string, unknown>[],
  failNextPlanRead: false,
  // F83 (Fix8): ordered record of the publication-relevant statements (Course lock, plan insert)
  events: [] as string[],
  // A4-R1 (render endpoint): in-memory SlidePlanRender / Artifact tables and storage adapter
  renders: [] as Record<string, unknown>[],
  artifacts: [] as Record<string, unknown>[],
  files: new Map<string, Buffer>(),
  failPut: false,
  // A4-R2: preview cache directory and fake rasteriser state
  cacheDir: "",
  rasterCalls: [] as Buffer[],
  rasterFail: null as Error | null,
}));

// A4-R1: no test in this file may write to the real storage directory.
vi.mock("../src/lib/storage", () => ({
  storageAdapter: {
    put: async (buffer: Buffer) => {
      if (store.failPut) throw new Error("disk full: /secret/path");
      const key = `mem-${store.files.size + 1}-${Math.random().toString(16).slice(2)}.pptx`;
      store.files.set(key, Buffer.from(buffer));
      return key;
    },
    get: async (key: string) => {
      const { Readable } = await import("node:stream");
      const b = store.files.get(key);
      if (!b) throw new Error("not found");
      return Readable.from([b]);
    },
    delete: async (key: string) => void store.files.delete(key),
  },
}));

// A4-R2: no test in this file may write to the real preview cache or need LibreOffice. The REAL PreviewCache runs against a
// private temp directory with a fake rasteriser (the real chain is covered by slidePlanRenderFiles.integration.test.ts).
vi.mock("../src/modules/lessonPlans/slidePlanPreviewCache", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/modules/lessonPlans/slidePlanPreviewCache")>();
  const { mkdtempSync } = await import("node:fs");
  const { readFile, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  store.cacheDir = mkdtempSync(path.join(os.tmpdir(), "sp-preview-test-"));
  const rasterize: import("../src/modules/lessonPlans/slidePlanPreviewCache").RasterizeFn = async (
    pptxPath,
    ws,
    o,
  ) => {
    store.rasterCalls.push(await readFile(pptxPath));
    await new Promise((r) => setTimeout(r, 20));
    if (store.rasterFail) throw store.rasterFail;
    const slides = [];
    for (let i = 1; i <= o.expectedSlideCount; i += 1) {
      const imagePath = ws.resolve(`fake-${i}.png`);
      await writeFile(
        imagePath,
        Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(`slide-${i}`)]),
      );
      slides.push({ slideIndex: i, imagePath, width: o.targetWidthPx, height: o.targetHeightPx });
    }
    return { slides, slideCount: slides.length };
  };
  return {
    ...actual,
    defaultPreviewCache: new actual.PreviewCache({ rootDir: store.cacheDir, rasterize }),
  };
});
const FLAG = "SLIDE_PLAN_DEV_FIXTURES";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  const f = fake.prisma as unknown as Record<string, Record<string, unknown>>;
  const matches = (r: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => r[k] === v);
  const composite: Record<string, unknown> = {
    ...f,
    workspace: {
      ...f.workspace,
      findFirst: async (a: { where: Record<string, unknown> }) =>
        fake.db.workspaces.find((w) => matches(w as never, a.where)) ?? null,
    },
    lesson: {
      ...f.lesson,
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        const l = fake.db.lessons.find((x) => x.id === a.where.id)! as unknown as Record<
          string,
          unknown
        >;
        for (const [k, v] of Object.entries(a.data))
          l[k] =
            v && typeof v === "object" && "increment" in v
              ? ((l[k] as number) ?? 0) + (v as { increment: number }).increment
              : v;
        return { ...l };
      },
    },
    generationJob: { findUnique: async () => null },
    artifact: {
      ...f.artifact,
      create: async (a: { data: Record<string, unknown> }) => {
        const row = { id: `art-${store.artifacts.length + 1}`, createdAt: new Date(), ...a.data };
        store.artifacts.push(row);
        return { ...row };
      },
    },
    slidePlanRender: {
      findFirst: async (a: { where: Record<string, unknown> }) => {
        const r = store.renders.find((x) => matches(x, a.where));
        return r
          ? { ...r, artifact: store.artifacts.find((x) => x.id === r.artifactId) ?? null }
          : null;
      },
      findMany: async (a: { where: Record<string, unknown> }) =>
        [...store.renders]
          .reverse()
          .filter((r) => matches(r, a.where))
          .map((r) => ({
            ...r,
            artifact: store.artifacts.find((x) => x.id === r.artifactId) ?? null,
          })),
      create: async (a: { data: Record<string, unknown> }) => {
        const row = { id: `rnd-${store.renders.length + 1}`, createdAt: new Date(), ...a.data };
        store.renders.push(row);
        return { ...row };
      },
    },
    slidePlanVersion: {
      create: async (a: { data: Record<string, unknown> }) => {
        store.events.push("plan.create");
        const row = {
          id: `plan-created-${store.plans.length + 1}`,
          approvedAt: null,
          isStale: false,
          staleAt: null,
          createdAt: new Date(Date.UTC(2026, 0, 3, 0, store.plans.length)),
          updatedAt: new Date(Date.UTC(2026, 0, 3)),
          ...a.data,
        };
        store.plans.push(row);
        return { ...row };
      },
      findMany: async (a: { where: Record<string, unknown> }) =>
        store.plans
          .filter((p) => matches(p, a.where))
          .sort((x, y) => (y.version as number) - (x.version as number))
          .map((p) => ({ ...p })),
      findUnique: async (a: { where: { id: string }; include?: unknown }) => {
        if (store.failNextPlanRead) {
          store.failNextPlanRead = false;
          throw new Error("connection refused: postgres://secret-host/secret-db");
        }
        const p = store.plans.find((x) => x.id === a.where.id);
        if (!p) return null;
        if (!a.include) return { ...p };
        return {
          ...p,
          decisions: store.decisions
            .filter((x) => x.slidePlanVersionId === p.id)
            .sort(
              (x, y) =>
                (x.reviewItemId as string).localeCompare(y.reviewItemId as string) ||
                (x.revision as number) - (y.revision as number),
            )
            .map((x) => ({ ...x })),
          renders: [],
        };
      },
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        const p = store.plans.find((x) => x.id === a.where.id)!;
        Object.assign(p, a.data);
        return { ...p };
      },
    },
    slidePlanReviewDecision: {
      findFirst: async (a: { where: Record<string, unknown> }) => {
        const rows = store.decisions
          .filter((x) => matches(x, a.where))
          .sort((x, y) => (y.revision as number) - (x.revision as number));
        return rows[0] ? { ...rows[0] } : null;
      },
      findMany: async (a: { where: Record<string, unknown> }) =>
        store.decisions.filter((x) => matches(x, a.where)).map((x) => ({ ...x })),
      create: async (a: { data: Record<string, unknown> }) => {
        const row = {
          id: `dec-${store.decisions.length + 1}`,
          ...a.data,
          decidedAt: new Date(Date.UTC(2026, 0, 1) + (store.decisions.length + 1) * 1000),
        };
        store.decisions.push(row);
        return { ...row };
      },
    },
    approval: {
      create: async (a: { data: Record<string, unknown> }) => {
        const row = {
          id: `ap-${store.approvals.length + 1}`,
          createdAt: new Date(Date.UTC(2026, 0, 2) + store.approvals.length * 1000),
          ...a.data,
        };
        store.approvals.push(row);
        return { ...row };
      },
      findFirst: async (a: { where: Record<string, unknown> }) => {
        const rows = store.approvals.filter((x) => matches(x, a.where));
        return rows.length ? { ...rows[rows.length - 1] } : null;
      },
    },
    // F83 (Fix8): faithful to the approved publication transaction contract (D57). The creation service now runs `acquirePublicationCourseLock` FIRST: it reads `current_setting('lock_timeout')`
    // (unreadable = fail closed), sets its own timeout, takes the owned Course row FOR KEY SHARE (exactly one row, otherwise the Course is unavailable) and restores the previous value.
    // The former stand-in answered every raw query with [] and so was (correctly) refused as an unreadable lock_timeout. Statements are matched by shape, never by values.
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      if (/current_setting\('lock_timeout'\)/.test(text)) return [{ v: "0" }];
      if (/set_config\('lock_timeout'/.test(text)) return [];
      if (/FROM "Course"[^]*FOR KEY SHARE/.test(text)) {
        store.events.push("lock:Course:FOR KEY SHARE");
        return fake.db.courses.filter((c) => c.id === values[0] && c.workspaceId === values[1]).map((c) => ({ id: c.id }));
      }
      return [];
    },
    // Each interactive transaction gets its OWN client identity (as Prisma does): the caller-lock marker is keyed by the transaction object and must never leak between transactions.
    $transaction: async (arg: unknown) =>
      typeof arg === "function"
        ? (arg as (tx: unknown) => Promise<unknown>)(new Proxy(composite as object, {}))
        : Promise.all(arg as Promise<unknown>[]),
  };
  return { prisma: composite };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");

const MOCK_ID = mockApprovedScript().scriptVersionId;
const bind = (slides: unknown, id: string): unknown =>
  JSON.parse(JSON.stringify(slides).split(MOCK_ID).join(id));

interface World {
  app: Express;
  alice: AuthedContext;
  bob: AuthedContext;
  courseId: string;
  lessonId: string;
  planId: string;
  base: string;
  aliceId: string;
  items: { id: string; fingerprint: string }[];
}

async function world(): Promise<World> {
  resetFakeDb();
  store.plans.length = 0;
  store.events.length = 0;
  store.decisions.length = 0;
  store.approvals.length = 0;
  store.failNextPlanRead = false;
  store.renders.length = 0;
  store.artifacts.length = 0;
  store.files.clear();
  store.failPut = false;
  const app = createApp();
  const alice = await signInAsMock(app, "alice@example.test", "Alice");
  const bob = await signInAsMock(app, "bob@example.test", "Bob");
  const created = await request(app)
    .post("/api/courses")
    .set("Cookie", alice.cookieHeader)
    .set("X-CSRF-Token", alice.csrfToken)
    .send({ title: "Slide Plan API" });
  const courseId = created.body.course.id as string;
  const lessonId = "lesson-api-1";
  const scriptId = "script-api-1";
  const sections = mockApprovedScript().sections;
  db.lessons.push({
    id: lessonId,
    courseId,
    moduleId: "m1",
    order: 1,
    title: "L1",
    approvedScriptVersionId: scriptId,
    approvedSlidePlanVersionId: null,
    lastSlidePlanVersionNumber: 1,
  } as never);
  db.scriptVersions.push({
    id: scriptId,
    lessonId,
    courseId,
    status: "APPROVED",
    contentJson: { sections },
  } as never);
  const slides = bind(mockPlanCaseA(), scriptId);
  const scriptInput = { scriptVersionId: scriptId, sections } as never;
  const reviewItems = buildPlanReviewItems(slides, scriptInput);
  const planId = "plan-api-1";
  store.plans.push({
    id: planId,
    lessonId,
    courseId,
    scriptVersionId: scriptId,
    version: 1,
    generationJobId: null,
    sourceType: "MOCK",
    planJson: slides,
    planFingerprint: fingerprintPlan(slides),
    scriptFingerprint: fingerprintScript(scriptInput),
    planSchemaVersion: "2.0",
    promptVersion: null,
    validationState: "NEEDS_HUMAN_REVIEW",
    validationDiagnosticsJson: {},
    reviewItemsJson: reviewItems,
    approvalStatus: "PENDING_REVIEW",
    approvedAt: null,
    isStale: false,
    staleAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    updatedAt: new Date(Date.UTC(2026, 0, 1)),
  });
  const aliceId = db.users.find((u) => u.email === "alice@example.test")!.id;
  return {
    app,
    alice,
    bob,
    courseId,
    lessonId,
    planId,
    base: `/api/courses/${courseId}/lessons/${lessonId}/slide-plans`,
    aliceId,
    items: reviewItems.map((i) => ({ id: i.id, fingerprint: i.fingerprint })),
  };
}

const post = (w: World, path: string, body: unknown, as: AuthedContext = w.alice) =>
  request(w.app)
    .post(path)
    .set("Cookie", as.cookieHeader)
    .set("X-CSRF-Token", as.csrfToken)
    .send(body as object);
const get = (w: World, path: string, as: AuthedContext = w.alice) =>
  request(w.app).get(path).set("Cookie", as.cookieHeader);
let n = 0;
const decision = (
  item: { id: string; fingerprint: string },
  over: Record<string, unknown> = {},
) => ({
  reviewItemId: item.id,
  fingerprint: item.fingerprint,
  decision: "approved",
  clientRequestId: `req-${++n}`,
  ...over,
});
async function decideAll(w: World, verdict = "approved") {
  for (const item of w.items)
    expect(
      (await post(w, `${w.base}/${w.planId}/decisions`, decision(item, { decision: verdict })))
        .status,
    ).toBe(201);
}

let w: World;
beforeEach(async () => {
  // A developer's local .env (loaded by config/env.ts) may opt in to the dev fixtures; every test here must start from
  // the documented default (flag unset) and opt in explicitly through withEnv.
  delete process.env[FLAG];
  w = await world();
});

describe("authentication and CSRF", () => {
  it("returns 401 for every unauthenticated request", async () => {
    const id = w.planId;
    for (const res of [
      await request(w.app).get(w.base),
      await request(w.app).get(`${w.base}/${id}`),
      await request(w.app).post(`${w.base}/${id}/decisions`).send({}),
      await request(w.app).post(`${w.base}/${id}/approve`).send({}),
    ])
      expect(res.status).toBe(401);
    expect(store.decisions).toHaveLength(0);
    expect(store.approvals).toHaveLength(0);
  });
  it("returns 403 for POSTs without a valid CSRF token and writes nothing", async () => {
    const id = w.planId;
    const noHeader = await request(w.app)
      .post(`${w.base}/${id}/decisions`)
      .set("Cookie", w.alice.cookieHeader)
      .send(decision(w.items[0]!));
    const wrong = await request(w.app)
      .post(`${w.base}/${id}/approve`)
      .set("Cookie", w.alice.cookieHeader)
      .set("X-CSRF-Token", "not-the-token")
      .send({});
    expect([noHeader.status, wrong.status]).toEqual([403, 403]);
    expect(store.decisions).toHaveLength(0);
    expect(store.approvals).toHaveLength(0);
  });
  it("GET does not need a CSRF token", async () => {
    expect((await get(w, w.base)).status).toBe(200);
  });
});

describe("read endpoints", () => {
  it("lists the lesson's plan versions with computed staleness and the approved pointer", async () => {
    const res = await get(w, w.base);
    expect(res.status).toBe(200);
    expect(res.body.approvedPointer).toEqual({ state: "NONE", planId: null });
    expect(res.body.versions).toHaveLength(1);
    const v = res.body.versions[0];
    expect([v.id, v.version, v.sourceType]).toEqual([w.planId, 1, "MOCK"]);
    expect([v.validationState, v.reviewStatus]).toEqual(["NEEDS_HUMAN_REVIEW", "PENDING_REVIEW"]);
    expect(v.staleness.isStale).toBe(false);

    expect(res.body.versions[0].planJson).toBeUndefined(); // list never carries plan bodies
  });
  it("returns one plan with review items, resolutions, decision history, renders and pointer", async () => {
    const res = await get(w, `${w.base}/${w.planId}`);
    expect(res.status).toBe(200);
    expect(res.body.plan.id).toBe(w.planId);
    expect(res.body.plan.staleness.isStale).toBe(false);
    expect(res.body.reviewItems.length).toBe(w.items.length);
    expect(res.body.reviewItems.every((i: { resolution: string }) => i.resolution === "open")).toBe(
      true,
    );
    expect(res.body.decisions).toEqual([]);
    expect(res.body.renders).toEqual([]);
    expect(res.body.approvedPointer.state).toBe("NONE");
  });
  it("reports computed staleness when the lesson's approved script moved", async () => {
    db.lessons.find((l) => l.id === w.lessonId)!.approvedScriptVersionId = "script-other";
    const res = await get(w, `${w.base}/${w.planId}`);
    expect(res.status).toBe(200);
    expect(res.body.plan.staleness.isStale).toBe(true);
  });
});

describe("tenant isolation and identity", () => {
  it("gives another user the same 404 as a missing course on all four endpoints", async () => {
    const id = w.planId;
    const mine = [
      await get(w, w.base, w.bob),
      await get(w, `${w.base}/${id}`, w.bob),
      await post(w, `${w.base}/${id}/decisions`, decision(w.items[0]!), w.bob),
      await post(w, `${w.base}/${id}/approve`, {}, w.bob),
    ];
    const missingBase = "/api/courses/no-such-course/lessons/no-lesson/slide-plans";
    const missing = [
      await get(w, missingBase, w.bob),
      await get(w, `${missingBase}/${id}`, w.bob),
      await post(w, `${missingBase}/${id}/decisions`, decision(w.items[0]!), w.bob),
      await post(w, `${missingBase}/${id}/approve`, {}, w.bob),
    ];
    for (let i = 0; i < 4; i++) {
      expect(mine[i]!.status).toBe(404);
      expect(mine[i]!.body).toEqual(missing[i]!.body);
    }
    expect(store.decisions).toHaveLength(0);
    expect(store.approvals).toHaveLength(0);
  });
  it("gives the same 404 for an unknown plan and a plan of another lesson", async () => {
    db.lessons.push({
      id: "lesson-api-2",
      courseId: w.courseId,
      moduleId: "m1",
      order: 2,
      title: "L2",
      approvedScriptVersionId: null,
      approvedSlidePlanVersionId: null,
    } as never);
    const other = `/api/courses/${w.courseId}/lessons/lesson-api-2/slide-plans`;
    const foreign = await get(w, `${other}/${w.planId}`);
    const unknown = await get(w, `${other}/nope`);
    expect([foreign.status, unknown.status]).toEqual([404, 404]);
    expect(foreign.body).toEqual(unknown.body);
    expect((await post(w, `${other}/${w.planId}/approve`, {})).status).toBe(404);
  });
  it("derives reviewer and approver from the session and rejects any client-supplied identity", async () => {
    const id = w.planId;
    const withIdentity: Record<string, unknown>[] = [
      { reviewerId: "someone-else" },
      { userId: "someone-else" },
      { workspaceId: "ws-other" },
      { decidedAt: "2026-01-01T00:00:00.000Z" },
      { revision: 9 },
    ];
    for (const extra of withIdentity)
      expect(
        (await post(w, `${w.base}/${id}/decisions`, { ...decision(w.items[0]!), ...extra })).status,
      ).toBe(400);
    for (const extra of [
      { approverId: "x" },
      { userId: "x" },
      { status: "APPROVED" },
      { approvalStatus: "APPROVED" },
    ])
      expect((await post(w, `${w.base}/${id}/approve`, extra)).status).toBe(400);
    expect(store.decisions).toHaveLength(0);
    const ok = await post(w, `${w.base}/${id}/decisions`, decision(w.items[0]!));
    expect(ok.status).toBe(201);
    expect(ok.body.decision.reviewerId).toBe(w.aliceId);
    expect(store.decisions[0]!.reviewerId).toBe(w.aliceId);
  });
});

describe("review decisions", () => {
  it("records a verdict (201) and returns the item resolution, progress and plan", async () => {
    const res = await post(
      w,
      `${w.base}/${w.planId}/decisions`,
      decision(w.items[0]!, { decision: "rejected" }),
    );
    expect(res.status).toBe(201);
    expect(res.body.replayed).toBe(false);
    expect([res.body.decision.decision, res.body.decision.revision]).toEqual(["rejected", 1]);
    expect([res.body.reviewItem.id, res.body.reviewItem.resolution]).toEqual([
      w.items[0]!.id,
      "rejected",
    ]);
    expect([
      res.body.reviewProgress.total,
      res.body.reviewProgress.rejected,
      res.body.reviewProgress.open,
    ]).toEqual([w.items.length, 1, w.items.length - 1]);
    expect(res.body.plan.reviewStatus).toBe("PENDING_REVIEW");
  });
  it("replays the same request id (200, no new row) and conflicts on a changed verdict (409)", async () => {
    const body = decision(w.items[0]!, { clientRequestId: "same" });
    const first = await post(w, `${w.base}/${w.planId}/decisions`, body);
    const again = await post(w, `${w.base}/${w.planId}/decisions`, body);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body.replayed).toBe(true);
    expect(again.body.decision.id).toBe(first.body.decision.id);
    const conflict = await post(w, `${w.base}/${w.planId}/decisions`, {
      ...body,
      decision: "rejected",
    });
    expect(conflict.status).toBe(409);
    expect(store.decisions).toHaveLength(1);
  });
  it("maps validation, fingerprint and unknown-item problems to 400 / 409 / 404", async () => {
    const item = w.items[0]!;
    const url = `${w.base}/${w.planId}/decisions`;
    expect((await post(w, url, { ...decision(item), extra: 1 })).status).toBe(400);
    expect((await post(w, url, { ...decision(item), decision: "maybe" })).status).toBe(400);
    expect((await post(w, url, { reviewItemId: item.id })).status).toBe(400);
    expect((await post(w, url, {})).status).toBe(400);
    expect((await post(w, url, decision(item, { fingerprint: "f".repeat(64) }))).status).toBe(409);
    expect(
      (await post(w, url, decision({ id: "rv:nope", fingerprint: "a".repeat(64) }))).status,
    ).toBe(404);
    expect(store.decisions).toHaveLength(0);
  });
  it("refuses a decision on a stale plan (409) and writes nothing", async () => {
    db.lessons.find((l) => l.id === w.lessonId)!.approvedScriptVersionId = "script-other";
    const res = await post(w, `${w.base}/${w.planId}/decisions`, decision(w.items[0]!));
    expect(res.status).toBe(409);
    expect(store.decisions).toHaveLength(0);
  });
});

describe("explicit approval", () => {
  it("refuses an unreviewed plan (409), then approves after every item is approved", async () => {
    const url = `${w.base}/${w.planId}/approve`;
    const early = await post(w, url, {});
    expect(early.status).toBe(409);
    expect(early.body.error.message).toMatch(/PENDING_REVIEW/);
    expect(store.approvals).toHaveLength(0);
    await decideAll(w);
    expect(store.plans[0]!.approvalStatus).toBe("PENDING_REVIEW"); // deciding everything approves nothing
    const res = await post(w, url, { comment: "  ship it  " });
    expect(res.status).toBe(200);
    expect(res.body.alreadyApproved).toBe(false);
    expect([res.body.evaluation.status, res.body.evaluation.approvable]).toEqual([
      "APPROVED",
      true,
    ]);
    expect([res.body.plan.id, res.body.plan.reviewStatus]).toEqual([w.planId, "APPROVED"]);
    expect(res.body.approvedPointer).toEqual({ state: "CURRENT", planId: w.planId });
    expect([res.body.approval.approverId, res.body.approval.comment]).toEqual([
      w.aliceId,
      "ship it",
    ]);

    expect(store.approvals).toHaveLength(1);
    expect(store.approvals[0]).toMatchObject({
      userId: w.aliceId,
      entityId: w.planId,
      decision: "approved",
    });
    const detail = await get(w, `${w.base}/${w.planId}`);
    expect(detail.body.plan.reviewStatus).toBe("APPROVED");
    expect(detail.body.approvedPointer).toEqual({ state: "CURRENT", planId: w.planId });
  });
  it("a repeated approval is a safe 200 with alreadyApproved and no new records", async () => {
    await decideAll(w);
    const url = `${w.base}/${w.planId}/approve`;
    const first = await post(w, url, {});
    const again = await post(w, url, {});
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.body.alreadyApproved).toBe(true);
    expect(store.approvals).toHaveLength(1);
  });
  it("refuses a rejected item (409) and a stale plan (409), writing nothing", async () => {
    await decideAll(w);
    const first = w.items[0]!;
    expect(
      (await post(w, `${w.base}/${w.planId}/decisions`, decision(first, { decision: "rejected" })))
        .status,
    ).toBe(201);
    const rejected = await post(w, `${w.base}/${w.planId}/approve`, {});
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.message).toMatch(/PENDING_REVIEW/);
    await post(w, `${w.base}/${w.planId}/decisions`, decision(first)); // re-approve the item
    db.lessons.find((l) => l.id === w.lessonId)!.approvedScriptVersionId = "script-other";
    const stale = await post(w, `${w.base}/${w.planId}/approve`, {});
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toMatch(/not current/);
    expect(store.approvals).toHaveLength(0);
    expect(store.plans[0]!.approvalStatus).toBe("PENDING_REVIEW");
  });
  it("rejects invalid approval bodies with 400", async () => {
    await decideAll(w);
    const url = `${w.base}/${w.planId}/approve`;
    for (const body of [
      { comment: "" },
      { comment: "x".repeat(1001) },
      { comment: 5 },
      { extra: true },
    ])
      expect((await post(w, url, body)).status).toBe(400);
    expect(store.approvals).toHaveLength(0);
  });
  it("refuses a MOCK plan in production (409) and still allows it in development", async () => {
    await decideAll(w);
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const res = await post(w, `${w.base}/${w.planId}/approve`, {});
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/MOCK/);
      expect(store.approvals).toHaveLength(0);
    } finally {
      process.env.NODE_ENV = prev;
    }
    expect((await post(w, `${w.base}/${w.planId}/approve`, {})).status).toBe(200);
  });
});

describe("decisions after approval", () => {
  it("refuses a NEW decision (409) but replays an earlier request (200); approval is untouched", async () => {
    const early = decision(w.items[0]!, { clientRequestId: "kept" });
    expect((await post(w, `${w.base}/${w.planId}/decisions`, early)).status).toBe(201);
    for (const item of w.items.slice(1))
      await post(w, `${w.base}/${w.planId}/decisions`, decision(item));
    expect((await post(w, `${w.base}/${w.planId}/approve`, {})).status).toBe(200);
    const before = JSON.stringify({
      plans: store.plans,
      approvals: store.approvals,
      decisions: store.decisions,
    });
    const late = await post(
      w,
      `${w.base}/${w.planId}/decisions`,
      decision(w.items[0]!, { decision: "rejected" }),
    );
    expect(late.status).toBe(409);
    expect(late.body.error.message).toMatch(/already approved/);
    const replay = await post(w, `${w.base}/${w.planId}/decisions`, early);
    expect([replay.status, replay.body.replayed]).toEqual([200, true]);
    const conflict = await post(w, `${w.base}/${w.planId}/decisions`, {
      ...early,
      decision: "rejected",
    });
    expect(conflict.status).toBe(409);
    expect(
      JSON.stringify({
        plans: store.plans,
        approvals: store.approvals,
        decisions: store.decisions,
      }),
    ).toBe(before);
    const lesson = db.lessons.find((l) => l.id === w.lessonId) as unknown as {
      approvedSlidePlanVersionId: string | null;
    };
    expect(lesson.approvedSlidePlanVersionId).toBe(w.planId);
  });
});

describe("error handling and surface area", () => {
  it("does not leak internal error details (500 is generic)", async () => {
    store.failNextPlanRead = true;
    const res = await get(w, `${w.base}/${w.planId}`);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/postgres|secret|connection/i);
    expect(res.body.error.message).toBe("Internal server error");
  });
  it("exposes no mock-generation (creation is off by default), render-history, download, withdrawal or waiver endpoint", async () => {
    const id = w.planId;
    const attempts = [
      post(w, w.base, { slides: [], sourceType: "MOCK" }),
      post(w, `${w.base}/mock`, {}),
      // A4-R1 added POST .../render and A4-R2 GET .../render, .../renders/:id/download and .../renders/:id/preview;
      // a render list, and download/preview addressed by plan alone, stay absent
      post(w, `${w.base}/${id}/renders`, {}),
      get(w, `${w.base}/${id}/download`),
      get(w, `${w.base}/${id}/preview`),
      post(w, `${w.base}/${id}/withdraw`, {}),
      post(w, `${w.base}/${id}/waive`, {}),
      get(w, `${w.base}/${id}/renders`),
      request(w.app)
        .put(`${w.base}/${id}`)
        .set("Cookie", w.alice.cookieHeader)
        .set("X-CSRF-Token", w.alice.csrfToken)
        .send({}),
      request(w.app)
        .delete(`${w.base}/${id}`)
        .set("Cookie", w.alice.cookieHeader)
        .set("X-CSRF-Token", w.alice.csrfToken),
      request(w.app)
        .patch(`${w.base}/${id}`)
        .set("Cookie", w.alice.cookieHeader)
        .set("X-CSRF-Token", w.alice.csrfToken)
        .send({}),
    ];
    for (const res of await Promise.all(attempts)) expect(res.status).toBe(404);
    expect(store.plans).toHaveLength(1);
  });
  it("the HTTP layer reaches the database and the Slide Plan engine only through the services", () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const dir = join(__dirname, "..", "src", "modules", "lessonPlans");
    for (const file of ["slidePlans.controller.ts", "slidePlans.routes.ts"]) {
      // A4-R1/R2: the HTTP layer may name exactly the render handlers, their service imports and their routes; nothing else
      // render-related (the renderer, the facade and storage stay behind the service).
      const src = strip(readFileSync(join(dir, file), "utf8")).replace(
        /getSlidePlan\w+|renderApprovedSlidePlan|\.\/slidePlans\.render(?:Files)?\.service|renderStatus|downloadRender|renderPreview\w*|renderId|renders|\brender\b/g,
        "",
      );
      expect(src).not.toMatch(
        /lib\/prisma|@prisma\/client|lib\/slides|slidePlanPersistence|slidePlanFacade|render|storage|billing|process\.env/i,
      );
    }
    const controller = strip(readFileSync(join(dir, "slidePlans.controller.ts"), "utf8"));
    expect(controller).not.toMatch(/req\.(body|query)\.(workspaceId|reviewerId|approverId|userId)/);
  });
});

describe("detail read model: stored slides and diagnostics (A3c)", () => {
  const diagnostics = {
    items: [
      {
        layer: "provenance",
        state: "PASS",
        check: "exact-quote",
        slideId: "slide-1",
        elementId: null,
        message: "visible text equals a unique substring of the approved script",
      },
    ],
    warnings: [{ slideId: "slide-2", check: "density", message: "40 words" }],
  };
  it("returns the stored slides byte-for-byte and the stored diagnostics, with every earlier field intact", async () => {
    store.plans[0]!.validationDiagnosticsJson = diagnostics;
    const stored = JSON.stringify(store.plans[0]!.planJson);
    const res = await get(w, `${w.base}/${w.planId}`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body.slides)).toBe(stored);
    expect(res.body.diagnostics).toEqual(diagnostics);
    expect(res.body.contentIssues).toEqual([]);
    for (const key of ["plan", "reviewItems", "decisions", "renders", "approvedPointer"])
      expect(res.body[key]).toBeDefined();
    expect(res.body.plan.sourceType).toBe("MOCK");
    expect(res.body.plan.staleness.isStale).toBe(false);
    expect(JSON.stringify(store.plans[0]!.planJson)).toBe(stored); // reading never mutates the stored plan
  });
  it("exposes no database metadata or unrelated fields", async () => {
    const res = await get(w, `${w.base}/${w.planId}`);
    expect(Object.keys(res.body).sort()).toEqual(
      [
        "approvedPointer",
        "contentIssues",
        "decisions",
        "diagnostics",
        "plan",
        "renders",
        "reviewItems",
        "slides",
      ].sort(),
    );
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(
      /reviewItemsJson|planJson|validationDiagnosticsJson|lessonId|courseId/,
    );
    // A4-M1-D1: the ONE deliberate exposure is the plan's own `generationJobId` (null for a plan with no job), never a job body.
    expect(res.body.plan.generationJobId).toBeNull();
    expect(text.match(/generationJobId/g)).toHaveLength(1);
  });
  it("keeps the list lightweight: no slides, diagnostics or review items", async () => {
    const res = await get(w, w.base);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/"slides"|"diagnostics"|"reviewItems"|"elements"|"plan":\{/);
    expect(res.body.versions[0].slides).toBeUndefined();
  });
  it("degrades safely when stored content is malformed: 200, empty parts, and the issue named", async () => {
    store.plans[0]!.planJson = { not: "an array" };
    store.plans[0]!.validationDiagnosticsJson = "garbage";
    const res = await get(w, `${w.base}/${w.planId}`);
    expect(res.status).toBe(200);
    expect(res.body.slides).toEqual([]);
    expect(res.body.diagnostics).toEqual({ items: [], warnings: [] });
    expect([...res.body.contentIssues].sort()).toEqual(["diagnostics", "slides"]);
    expect(res.body.reviewItems.length).toBe(w.items.length);
  });
  it("still gives the uniform 404 for missing and foreign plans", async () => {
    const foreign = await get(w, `${w.base}/${w.planId}`, w.bob);
    const missing = await get(w, `${w.base}/nope`);
    expect([foreign.status, missing.status]).toEqual([404, 404]);
    expect(JSON.stringify(foreign.body)).not.toMatch(/slides/);
  });
});

describe("development-only creation route (A3c)", () => {
  const withEnv = async <T>(
    env: { NODE_ENV?: string; flag?: string },
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prev = { NODE_ENV: process.env.NODE_ENV, flag: process.env[FLAG] };
    const set = (k: string, v: string | undefined) =>
      v === undefined ? delete process.env[k] : (process.env[k] = v);
    set("NODE_ENV", env.NODE_ENV);
    set(FLAG, env.flag);
    try {
      return await fn();
    } finally {
      set("NODE_ENV", prev.NODE_ENV);
      set(FLAG, prev.flag);
    }
  };
  const dev = { NODE_ENV: "development", flag: "true" };
  const create = (as: AuthedContext = w.alice, body: unknown = {}, base = w.base) =>
    post(w, base, body, as);

  it("is a non-disclosing 404, identical to an unmatched route, by default (flag unset)", async () => {
    await withEnv({ NODE_ENV: "development" }, async () => {
      // /api/courses/* is behind the courses router's blanket auth, so an anonymous caller gets the same 401 here as
      // for any other path under it; an authenticated caller gets exactly the shared "no route" 404.
      const anon = await request(w.app).post(w.base).send({});
      const anonOther = await request(w.app).post(`${w.base}-nothing`).send({});
      expect([anon.status, anon.body]).toEqual([anonOther.status, anonOther.body]);
      const authed = await create();
      const authedOther = await create(w.alice, {}, `${w.base}-nothing`);
      expect([authed.status, authedOther.status]).toEqual([404, 404]);
      expect(authed.body.error.message.replace(w.base, "X")).toBe(
        authedOther.body.error.message.replace(`${w.base}-nothing`, "X"),
      );
      expect(authed.body.error.message).toMatch(/^No route for POST/);
    });
    expect(store.plans).toHaveLength(1);
  });
  it("stays a 404 for any flag value but exactly 'true'", async () => {
    for (const flag of ["false", "1", "TRUE", "yes", ""])
      await withEnv({ NODE_ENV: "development", flag }, async () => {
        expect((await create()).status).toBe(404);
      });
    expect(store.plans).toHaveLength(1);
  });
  it("is a 404 in production even when the flag is enabled", async () => {
    await withEnv({ NODE_ENV: "production", flag: "true" }, async () => {
      const res = await create();
      expect([res.status, res.body.error.message]).toEqual([404, `No route for POST ${w.base}`]);
    });
    expect(store.plans).toHaveLength(1);
  });
  it("is enabled only outside production with the explicit flag, and still needs authentication and CSRF", async () => {
    await withEnv(dev, async () => {
      expect((await request(w.app).post(w.base).send({})).status).toBe(401);
      const noCsrf = await request(w.app).post(w.base).set("Cookie", w.alice.cookieHeader).send({});
      expect(noCsrf.status).toBe(403);
      expect(store.plans).toHaveLength(1);
      expect((await create()).status).toBe(201);
    });
    await withEnv({ NODE_ENV: "test", flag: "true" }, async () => {
      expect((await create()).status).toBe(201);
    });
  });
  it("F83: the Course KEY SHARE lock is taken BEFORE the plan insert, the plan is MOCK and PENDING_REVIEW, and a Course the workspace does not own is refused with nothing written", async () => {
    await withEnv(dev, async () => {
      const before = store.plans.length;
      store.events.length = 0;
      const res = await create();
      expect(res.status).toBe(201);
      expect(res.body.plan.reviewStatus).toBe("PENDING_REVIEW");
      expect(res.body.plan.sourceType).toBe("MOCK");
      expect(store.events.indexOf("lock:Course:FOR KEY SHARE")).toBeGreaterThanOrEqual(0);
      expect(store.events.indexOf("lock:Course:FOR KEY SHARE")).toBeLessThan(store.events.indexOf("plan.create"));
      expect(store.plans).toHaveLength(before + 1);
      // unavailable Course at the lock statement: nothing is written
      const owned = db.courses.splice(0, db.courses.length);
      store.events.length = 0;
      const refused = await create();
      db.courses.push(...owned);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(store.events).not.toContain("plan.create");
      expect(store.plans).toHaveLength(before + 1);
    });
  });
  it("assembles from the lesson's real approved script and persists an unapproved MOCK plan through the creation service", async () => {
    const scriptBefore = JSON.stringify(db.scriptVersions);
    const ledgerBefore = db.creditLedgerEntries.length;
    const jobsBefore = db.generationJobs.length;
    await withEnv(dev, async () => {
      const res = await create();
      expect(res.status).toBe(201);
      expect(res.body.plan.sourceType).toBe("MOCK");
      expect(res.body.plan.reviewStatus).toBe("PENDING_REVIEW");
      expect(res.body.plan.validationState).toBe("NEEDS_HUMAN_REVIEW");
      expect(res.body.plan.version).toBe(2);
      expect(res.body.plan.approvedAt).toBeNull();
      expect(res.body.reviewItems.length).toBeGreaterThan(0);
      expect(
        res.body.reviewItems.every((i: { resolution: string }) => i.resolution === "open"),
      ).toBe(true);
      const row = store.plans.find((p) => p.id === res.body.plan.id)!;
      expect([row.sourceType, row.promptVersion, row.scriptVersionId]).toEqual([
        "MOCK",
        "dev-mock-assembler-1",
        "script-api-1",
      ]);
      const slides = row.planJson as {
        mapping: { scriptSectionId: string; scriptVersionId: string };
      }[];
      const sectionIds = new Set(mockApprovedScript().sections.map((x) => x.id));
      expect(slides.length).toBeGreaterThan(1);
      for (const sl of slides) {
        expect(sectionIds.has(sl.mapping.scriptSectionId)).toBe(true);
        expect(sl.mapping.scriptVersionId).toBe("script-api-1");
      }
      // the stored diagnostics come from the real validator, and the detail endpoint serves the persisted deck
      const detail = await get(w, `${w.base}/${res.body.plan.id}`);
      expect(detail.body.slides).toEqual(JSON.parse(JSON.stringify(row.planJson)));
      expect(detail.body.diagnostics.items.length).toBeGreaterThan(0);
      expect(
        detail.body.diagnostics.items.every((i: { state: string }) => i.state !== "FAIL"),
      ).toBe(true);
    });
    // creation approves nothing, moves no pointer, writes no approval, and touches no script, ledger or job
    const lesson = db.lessons.find((l) => l.id === w.lessonId) as unknown as {
      approvedSlidePlanVersionId: string | null;
    };
    expect(lesson.approvedSlidePlanVersionId).toBeNull();
    expect(store.approvals).toHaveLength(0);
    expect(JSON.stringify(db.scriptVersions)).toBe(scriptBefore);
    expect([db.creditLedgerEntries.length, db.generationJobs.length]).toEqual([
      ledgerBefore,
      jobsBefore,
    ]);
  });
  it("the created plan flows through the real review and approval endpoints (dev environment)", async () => {
    await withEnv(dev, async () => {
      const created = await create();
      const id = created.body.plan.id as string;
      const url = `${w.base}/${id}`;
      expect((await post(w, `${url}/approve`, {})).status).toBe(409); // unreviewed
      for (const item of created.body.reviewItems as { id: string; fingerprint: string }[])
        expect((await post(w, `${url}/decisions`, decision(item))).status).toBe(201);
      expect(store.plans.find((p) => p.id === id)!.approvalStatus).toBe("PENDING_REVIEW");
      const approved = await post(w, `${url}/approve`, {});
      expect(approved.status).toBe(200);
      expect(approved.body.approvedPointer).toEqual({ state: "CURRENT", planId: id });
    });
  });
  it("rejects every client-supplied field: the body must be empty", async () => {
    await withEnv(dev, async () => {
      for (const body of [
        { slides: [] },
        { sourceType: "AI_GENERATED" },
        { scriptVersionId: "x" },
        { workspaceId: "ws" },
        { approvalStatus: "APPROVED" },
        { reviewerId: "x" },
        { anything: 1 },
      ])
        expect((await create(w.alice, body)).status).toBe(400);
    });
    expect(store.plans).toHaveLength(1);
  });
  it("enforces tenant ownership with the same 404 as a missing course", async () => {
    await withEnv(dev, async () => {
      const foreign = await create(w.bob);
      const missing = await create(w.bob, {}, "/api/courses/no-such/lessons/none/slide-plans");
      expect([foreign.status, missing.status]).toEqual([404, 404]);
      expect(foreign.body).toEqual(missing.body);
    });
    expect(store.plans).toHaveLength(1);
  });
  it("returns clear 409s for a missing, unapproved or stale approved script and creates nothing", async () => {
    const lesson = db.lessons.find((l) => l.id === w.lessonId)!;
    const script = db.scriptVersions.find((x) => x.id === "script-api-1")!;
    await withEnv(dev, async () => {
      lesson.approvedScriptVersionId = null;
      const none = await create();
      lesson.approvedScriptVersionId = "script-api-1";
      script.status = "IN_REVIEW" as never;
      const unapproved = await create();
      script.status = "STALE";
      const stale = await create();
      expect([none.status, unapproved.status, stale.status]).toEqual([409, 409, 409]);
      expect(none.body.error.message).toMatch(/no approved script/);
      expect(unapproved.body.error.message).toMatch(/not approved/);
      expect(stale.body.error.message).toMatch(/stale/);
    });
    expect(store.plans).toHaveLength(1);
  });
  it("returns a clear 409 (and creates nothing) when the script cannot support a faithful plan", async () => {
    db.scriptVersions.find((x) => x.id === "script-api-1")!.contentJson = {
      sections: [
        { id: "s1", heading: "", content: "No heading at all." },
        { id: "s2", heading: "Second part", content: "Body of the second part." },
      ],
    };
    await withEnv(dev, async () => {
      const res = await create();
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/usable heading/);
    });
    expect(store.plans).toHaveLength(1);
  });
  it("creates a plan from a manually edited approved script (sections: [] + narration), unchanged and unapproved", async () => {
    const script = db.scriptVersions.find((x) => x.id === "script-api-1")!;
    const narration =
      "Pricing depends on two things. Course length drives production cost. Depth drives review effort.";
    script.contentJson = { content: narration, sections: [] };
    const scriptBefore = JSON.stringify(db.scriptVersions);
    const plansBefore = store.plans.length;
    await withEnv(dev, async () => {
      const res = await create();
      expect(res.status).toBe(201);
      expect(res.body.plan.reviewStatus).toBe("PENDING_REVIEW");
      expect(res.body.plan.validationState).not.toBe("FAIL");
      const detail = await get(w, `${w.base}/${res.body.plan.id}`);
      expect(detail.status).toBe(200);
      const slides = detail.body.slides as {
        mapping: { scriptSectionId: string };
        plan: { title: { text: string } };
      }[];
      expect(slides).toHaveLength(1);
      expect(slides[0]!.mapping.scriptSectionId).toBe("section-1");
      expect(narration.includes(slides[0]!.plan.title.text)).toBe(true);
      expect(detail.body.contentIssues).toEqual([]);
      expect(detail.body.approvedPointer.state).not.toBe("CURRENT");
      // review + approval still work through the real endpoints
      const url = `${w.base}/${res.body.plan.id}`;
      for (const item of res.body.reviewItems as { id: string; fingerprint: string }[])
        expect((await post(w, `${url}/decisions`, decision(item))).status).toBe(201);
      expect((await post(w, `${url}/approve`, {})).status).toBe(200);
    });
    expect(store.plans.length).toBe(plansBefore + 1);
    expect(JSON.stringify(db.scriptVersions)).toBe(scriptBefore); // the stored script is untouched
  });
  it("still returns 409 for a script with neither sections nor narration", async () => {
    db.scriptVersions.find((x) => x.id === "script-api-1")!.contentJson = {
      content: "  ",
      sections: [],
    };
    await withEnv(dev, async () => {
      const res = await create();
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/no sections/);
    });
    expect(store.plans).toHaveLength(1);
  });
  it("leaves the production-safe endpoints unchanged whether or not the flag is on", async () => {
    for (const env of [{ NODE_ENV: "production" }, dev])
      await withEnv(env, async () => {
        expect((await get(w, w.base)).status).toBe(200);
        expect((await get(w, `${w.base}/${w.planId}`)).status).toBe(200);
        expect(
          (
            await post(
              w,
              `${w.base}/${w.planId}/decisions`,
              decision(w.items[0]!, { clientRequestId: `k-${env.NODE_ENV}` }),
            )
          ).status,
        ).toBe(201);
        expect((await post(w, `${w.base}/${w.planId}/approve`, {})).status).toBe(409);
      });
  });
  it("the creation path reaches no provider, billing, render or storage code", () => {
    const strip = (x: string) => x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const dir = join(__dirname, "..", "src", "modules", "lessonPlans");
    for (const file of ["slidePlans.devFixture.service.ts", "slidePlans.devAssembler.ts"]) {
      const src = strip(readFileSync(join(dir, file), "utf8"));
      expect(src).not.toMatch(
        /billing|credit|generation|provider|anthropic|gamma|openai|storage|render|fetch\(|process\.env/i,
      );
    }
  });
});

describe("POST .../slide-plans/:planId/render (A4-R1)", () => {
  // The stand-in models the database's row locks as no-ops, so concurrent-request behaviour is covered by
  // slidePlansRenderService.test.ts (mutex model) and the PostgreSQL suite (real locks), not here.
  const renderUrl = () => `${w.base}/${w.planId}/render`;
  async function approvePlan() {
    await decideAll(w);
    const res = await post(w, `${w.base}/${w.planId}/approve`, {});
    expect(res.status).toBe(200);
  }

  it("requires authentication and a CSRF token and writes nothing", async () => {
    await approvePlan();
    const anon = await request(w.app).post(renderUrl()).send({});
    const noCsrf = await request(w.app)
      .post(renderUrl())
      .set("Cookie", w.alice.cookieHeader)
      .send({});
    expect([anon.status, noCsrf.status]).toEqual([401, 403]);
    expect(store.renders).toHaveLength(0);
    expect(store.files.size).toBe(0);
  });
  it("refuses an unapproved plan with 409 and writes nothing", async () => {
    const res = await post(w, renderUrl(), {});
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/approved/);
    expect(store.renders).toHaveLength(0);
    expect(store.artifacts).toHaveLength(0);
    expect(store.files.size).toBe(0);
  });
  it("renders an approved plan: 201 with metadata and artifact identity, no storage key; a repeat is 200 and reuses it", async () => {
    await approvePlan();
    const res = await post(w, renderUrl(), {});
    expect(res.status).toBe(201);
    expect(res.body.reused).toBe(false);
    const r = res.body.render;
    expect(r).toMatchObject({
      planId: w.planId,
      mode: "STRICT",
      slideCount: (store.plans[0]!.planJson as unknown[]).length,
    });
    expect(r.planFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(r.decisionSetFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(r.artifact).toMatchObject({
      type: "slide_plan_pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    expect(r.artifact.size).toBeGreaterThan(1000);
    const stored = [...store.files.values()][0]!;
    expect(stored.subarray(0, 2).toString("latin1")).toBe("PK");
    expect(JSON.stringify(res.body)).not.toMatch(/storageKey|mem-\d/);
    expect(store.renders[0]).toMatchObject({ userId: w.aliceId, mode: "STRICT" });

    const again = await post(w, renderUrl(), {});
    expect(again.status).toBe(200);
    expect(again.body.reused).toBe(true);
    expect(again.body.render.id).toBe(r.id);
    expect(store.renders).toHaveLength(1);
    expect(store.files.size).toBe(1);
  });
  it("accepts no plan JSON, status, fingerprint, path, mode or identity from the client", async () => {
    await approvePlan();
    for (const body of [
      { planJson: [] },
      { slides: [{ id: "x" }] },
      { approvalStatus: "APPROVED" },
      { planFingerprint: "a".repeat(64) },
      { storageKey: "../../etc/passwd" },
      { outputPath: "C:/Windows/x.pptx" },
      { mode: "EVALUATION" },
      { userId: "someone-else" },
      { workspaceId: "someone-elses" },
    ]) {
      const res = await post(w, renderUrl(), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(store.renders).toHaveLength(0);
    expect(store.files.size).toBe(0);
  });
  it("gives another user the same 404 as a missing course, and a hostile plan id cannot name a file", async () => {
    await approvePlan();
    const foreign = await post(w, renderUrl(), {}, w.bob);
    const missingCourse = await post(
      w,
      `/api/courses/does-not-exist/lessons/${w.lessonId}/slide-plans/${w.planId}/render`,
      {},
    );
    const unknownPlan = await post(w, `${w.base}/does-not-exist/render`, {});
    const traversal = await post(w, `${w.base}/..%2F..%2Fetc%2Fpasswd/render`, {});
    expect([foreign.status, missingCourse.status, unknownPlan.status, traversal.status]).toEqual([
      404, 404, 404, 404,
    ]);
    // a course that belongs to someone else is indistinguishable from one that does not exist
    expect(foreign.body).toEqual(missingCourse.body);
    expect(store.renders).toHaveLength(0);
  });
  it("refuses a plan that became stale after approval (script superseded) with 409", async () => {
    await approvePlan();
    db.lessons.find((l) => l.id === w.lessonId)!.approvedScriptVersionId = "script-newer";
    const res = await post(w, renderUrl(), {});
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not current|stale|SCRIPT_SUPERSEDED/i);
    expect(store.renders).toHaveLength(0);
  });
  it("storage failure is a generic 500 that leaks no path and persists nothing", async () => {
    await approvePlan();
    store.failPut = true;
    const res = await post(w, renderUrl(), {});
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/secret|disk full/);
    expect(store.renders).toHaveLength(0);
    expect(store.artifacts).toHaveLength(0);
  });
  it("accepts only POST for rendering (no PUT, DELETE or PATCH), and exposes no plan-level download or preview", async () => {
    await approvePlan();
    await post(w, renderUrl(), {});
    for (const res of [
      await get(w, `${renderUrl()}/download`),
      await get(w, `${w.base}/${w.planId}/download`),
      await get(w, `${w.base}/${w.planId}/preview`),
      await request(w.app)
        .put(renderUrl())
        .set("Cookie", w.alice.cookieHeader)
        .set("X-CSRF-Token", w.alice.csrfToken)
        .send({}),
      await request(w.app)
        .delete(renderUrl())
        .set("Cookie", w.alice.cookieHeader)
        .set("X-CSRF-Token", w.alice.csrfToken),
    ])
      expect(res.status).toBe(404);
  });
  it("does not change the approved plan, the lesson's pointers or the decisions", async () => {
    await approvePlan();
    const before = JSON.stringify({
      plans: store.plans,
      decisions: store.decisions,
      lessons: db.lessons,
    });
    expect((await post(w, renderUrl(), {})).status).toBe(201);
    expect(
      JSON.stringify({ plans: store.plans, decisions: store.decisions, lessons: db.lessons }),
    ).toBe(before);
  });
});

describe("render status, download and preview (A4-R2)", () => {
  const statusUrl = () => `${w.base}/${w.planId}/render`;
  const renderUrl = statusUrl;
  const fileUrl = (renderId: string, tail: string) =>
    `${w.base}/${w.planId}/renders/${renderId}/${tail}`;
  const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const binary = (req: request.Test) =>
    req.buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
  const getBinary = (path: string, as: AuthedContext = w.alice) =>
    binary(request(w.app).get(path).set("Cookie", as.cookieHeader));
  const slideCount = () => (store.plans[0]!.planJson as unknown[]).length;

  beforeEach(() => {
    rmSync(store.cacheDir, { recursive: true, force: true });
    store.rasterCalls.length = 0;
    store.rasterFail = null;
  });
  async function approveAndRender() {
    await decideAll(w);
    expect((await post(w, `${w.base}/${w.planId}/approve`, {})).status).toBe(200);
    const res = await post(w, renderUrl(), {});
    expect(res.status).toBe(201);
    return res.body.render as {
      id: string;
      slideCount: number;
      artifact: { size: number; checksum: string };
    };
  }

  it("requires authentication on all four read routes", async () => {
    const r = await approveAndRender();
    for (const path of [
      statusUrl(),
      fileUrl(r.id, "download"),
      fileUrl(r.id, "preview"),
      fileUrl(r.id, "preview/slides/1"),
    ])
      expect((await request(w.app).get(path)).status, path).toBe(401);
    expect(store.rasterCalls).toHaveLength(0);
  });

  describe("status", () => {
    it("reports NOT_RENDERABLE with the blocking reason for a plan that is not approved", async () => {
      const res = await get(w, statusUrl());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        planId: w.planId,
        state: "NOT_RENDERABLE",
        current: null,
        renders: [],
      });
      expect(res.body.blocked.code).toBe("NOT_APPROVED");
    });
    it("reports READY_TO_RENDER for an approved plan without a render", async () => {
      await decideAll(w);
      await post(w, `${w.base}/${w.planId}/approve`, {});
      const res = await get(w, statusUrl());
      expect(res.body).toMatchObject({
        state: "READY_TO_RENDER",
        blocked: null,
        current: null,
        renders: [],
      });
    });
    it("reports the verified render as CURRENT, with metadata only (no storage key or path)", async () => {
      const r = await approveAndRender();
      const res = await get(w, statusUrl());
      expect(res.body.state).toBe("CURRENT");
      expect(res.body.current.id).toBe(r.id);
      expect(res.body.renders).toHaveLength(1);
      expect(res.body.renders[0]).toMatchObject({
        id: r.id,
        currency: "CURRENT",
        slideCount: slideCount(),
      });
      expect(JSON.stringify(res.body)).not.toMatch(/storageKey|mem-\d|\.pptx"/);
    });
    it("reports UNAVAILABLE when the stored file is missing, and a new render becomes CURRENT while the old one is history", async () => {
      const r = await approveAndRender();
      store.files.clear();
      const gone = await get(w, statusUrl());
      expect(gone.body).toMatchObject({ state: "UNAVAILABLE", current: null });
      expect(gone.body.renders[0]).toMatchObject({ id: r.id, currency: "UNAVAILABLE" });
      const again = await post(w, renderUrl(), {});
      expect(again.status).toBe(201);
      const now = await get(w, statusUrl());
      expect(now.body.state).toBe("CURRENT");
      expect(now.body.current.id).toBe(again.body.render.id);
      const old = now.body.renders.find((x: { id: string }) => x.id === r.id);
      expect(old.currency).toBe("SUPERSEDED");
      expect(now.body.renders[0].id).toBe(again.body.render.id);
    });
    it("reports UNAVAILABLE when the stored file no longer matches its checksum", async () => {
      await approveAndRender();
      const [key, bytes] = [...store.files.entries()][0]!;
      const bad = Buffer.from(bytes);
      bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff;
      store.files.set(key, bad);
      const res = await get(w, statusUrl());
      expect(res.body.state).toBe("UNAVAILABLE");
      expect(res.body.current).toBeNull();
    });
    it("never shows a render of a stale plan as current (script superseded -> STALE)", async () => {
      const r = await approveAndRender();
      db.lessons.find((l) => l.id === w.lessonId)!.approvedScriptVersionId = "script-newer";
      const res = await get(w, statusUrl());
      expect(res.body.state).toBe("NOT_RENDERABLE");
      expect(res.body.current).toBeNull();
      expect(res.body.renders).toHaveLength(1);
      expect(res.body.renders[0]).toMatchObject({ id: r.id, currency: "STALE" });
    });
    it("never shows a render of a superseded plan as current (not the lesson's approved plan -> SUPERSEDED)", async () => {
      const r = await approveAndRender();
      db.lessons.find((l) => l.id === w.lessonId)!.approvedSlidePlanVersionId = "plan-other";
      const res = await get(w, statusUrl());
      expect(res.body).toMatchObject({ state: "NOT_RENDERABLE", current: null });
      expect(res.body.blocked.code).toBe("NOT_CURRENT");
      expect(res.body.renders).toHaveLength(1);
      expect(res.body.renders[0]).toMatchObject({ id: r.id, currency: "SUPERSEDED" });
    });
    it("gives another user the same 404 as a missing course, and writes nothing", async () => {
      await approveAndRender();
      const before = [store.renders.length, store.artifacts.length, store.files.size];
      const foreign = await get(w, statusUrl(), w.bob);
      const missing = await get(
        w,
        `/api/courses/does-not-exist/lessons/${w.lessonId}/slide-plans/${w.planId}/render`,
      );
      const unknown = await get(w, `${w.base}/does-not-exist/render`);
      expect([foreign.status, missing.status, unknown.status]).toEqual([404, 404, 404]);
      expect(foreign.body).toEqual(missing.body);
      expect([store.renders.length, store.artifacts.length, store.files.size]).toEqual(before);
    });
  });

  describe("download", () => {
    it("serves exactly the persisted bytes with safe headers", async () => {
      const r = await approveAndRender();
      const res = await getBinary(fileUrl(r.id, "download"));
      expect(res.status).toBe(200);
      const stored = [...store.files.values()][0]!;
      expect(Buffer.compare(res.body as Buffer, stored)).toBe(0);
      expect(sha(res.body as Buffer)).toBe(r.artifact.checksum);
      expect(res.headers["content-type"]).toBe(PPTX);
      expect(res.headers["content-length"]).toBe(String(r.artifact.size));
      expect(res.headers["content-disposition"]).toBe('attachment; filename="L1-slides.pptx"');
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(JSON.stringify(res.headers)).not.toMatch(/mem-\d|storage/i);
    });
    it("is a real, multi-slide PPTX (ZIP container)", async () => {
      const r = await approveAndRender();
      const res = await getBinary(fileUrl(r.id, "download"));
      expect((res.body as Buffer).subarray(0, 2).toString("latin1")).toBe("PK");
      expect(r.slideCount).toBeGreaterThan(1);
    });
    it("still serves an intact render of a stale or superseded plan (history stays downloadable)", async () => {
      const r = await approveAndRender();
      db.lessons.find((l) => l.id === w.lessonId)!.approvedScriptVersionId = "script-newer";
      expect((await getBinary(fileUrl(r.id, "download"))).status).toBe(200);
    });
    it("gives uniform 404s for another user, an unknown render, a render of another plan and a hostile id", async () => {
      const r = await approveAndRender();
      const foreign = await getBinary(fileUrl(r.id, "download"), w.bob);
      const missingCourse = await getBinary(
        `/api/courses/nope/lessons/${w.lessonId}/slide-plans/${w.planId}/renders/${r.id}/download`,
      );
      const unknown = await getBinary(fileUrl("does-not-exist", "download"));
      const otherPlan = await getBinary(`${w.base}/other-plan/renders/${r.id}/download`);
      const traversal = await getBinary(fileUrl("..%2F..%2Fetc%2Fpasswd", "download"));
      expect([
        foreign.status,
        missingCourse.status,
        unknown.status,
        otherPlan.status,
        traversal.status,
      ]).toEqual([404, 404, 404, 404, 404]);
      expect(foreign.body).toEqual(missingCourse.body);
    });
    it("answers a missing or corrupt file with a generic 410, leaves the render in place, and leaks no key or path", async () => {
      const r = await approveAndRender();
      const [key, bytes] = [...store.files.entries()][0]!;
      const bad = Buffer.from(bytes);
      bad[10] = bad[10]! ^ 0xff;
      store.files.set(key, bad);
      const corrupt = await get(w, fileUrl(r.id, "download"));
      store.files.clear();
      const missing = await get(w, fileUrl(r.id, "download"));
      for (const res of [corrupt, missing]) {
        expect(res.status).toBe(410);
        expect(res.body.error.message).toMatch(/no longer available/);
        expect(JSON.stringify(res.body)).not.toMatch(/mem-\d|\/secret|integrity|checksum|storage/i);
      }
      expect(store.renders).toHaveLength(1);
      expect(store.artifacts).toHaveLength(1);
    });
  });

  describe("preview", () => {
    it("generates the slide list from the persisted PPTX (the rasteriser receives exactly the stored bytes)", async () => {
      const r = await approveAndRender();
      const res = await get(w, fileUrl(r.id, "preview"));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        renderId: r.id,
        planId: w.planId,
        slideCount: slideCount(),
        width: 1280,
        height: 720,
      });
      expect(res.body.slides.map((x: { index: number }) => x.index)).toEqual(
        Array.from({ length: slideCount() }, (_, i) => i + 1),
      );
      expect(store.rasterCalls).toHaveLength(1);
      expect(Buffer.compare(store.rasterCalls[0]!, [...store.files.values()][0]!)).toBe(0);
      expect(JSON.stringify(res.body)).not.toMatch(/storage|sp-preview|\/tmp|png"/i);
    });
    it("reuses the cache for repeats and shares one rasterisation between concurrent requests", async () => {
      const r = await approveAndRender();
      const all = await Promise.all([1, 2, 3].map(() => get(w, fileUrl(r.id, "preview"))));
      expect(all.map((x) => x.status)).toEqual([200, 200, 200]);
      expect(store.rasterCalls).toHaveLength(1);
      await get(w, fileUrl(r.id, "preview"));
      await getBinary(fileUrl(r.id, "preview/slides/2"));
      expect(store.rasterCalls).toHaveLength(1);
    });
    it("serves each slide image in order with image headers", async () => {
      const r = await approveAndRender();
      for (const i of [1, slideCount()]) {
        const res = await getBinary(fileUrl(r.id, `preview/slides/${i}`));
        expect(res.status).toBe(200);
        expect(res.headers["content-type"]).toBe("image/png");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
        expect(res.headers["cache-control"]).toBe("private, max-age=300");
        expect((res.body as Buffer).subarray(1, 4).toString("latin1")).toBe("PNG");
        expect((res.body as Buffer).toString("latin1")).toContain(`slide-${i}`);
      }
    });
    it("rejects malformed and out-of-range slide indices without touching the file system", async () => {
      const r = await approveAndRender();
      for (const bad of ["0", "abc", "-1", "1.5", "01", "..%2Fx", "99999", "1e3"])
        expect((await get(w, fileUrl(r.id, `preview/slides/${bad}`))).status, bad).toBe(400);
      expect((await get(w, fileUrl(r.id, `preview/slides/${slideCount() + 1}`))).status).toBe(404);
      expect((await get(w, fileUrl(r.id, "preview/slides/9999"))).status).toBe(404);
    });
    it("gives another user and unknown renders a uniform 404 and never rasterises", async () => {
      const r = await approveAndRender();
      const statuses = [
        (await get(w, fileUrl(r.id, "preview"), w.bob)).status,
        (await get(w, fileUrl(r.id, "preview/slides/1"), w.bob)).status,
        (await get(w, fileUrl("nope", "preview"))).status,
        (await get(w, fileUrl("nope", "preview/slides/1"))).status,
      ];
      expect(statuses).toEqual([404, 404, 404, 404]);
      expect(store.rasterCalls).toHaveLength(0);
    });
    it("a missing file is a generic 410 and nothing is rasterised", async () => {
      const r = await approveAndRender();
      store.files.clear();
      const res = await get(w, fileUrl(r.id, "preview"));
      expect(res.status).toBe(410);
      expect(store.rasterCalls).toHaveLength(0);
    });
    it("a missing LibreOffice is a generic 503 and the render and download are unaffected; a later preview works", async () => {
      const r = await approveAndRender();
      const { MissingLibreOfficeError } = await import("../src/lib/video/rasterizationErrors");
      store.rasterFail = new MissingLibreOfficeError("C:\\secret\\soffice.exe not found");
      const res = await get(w, fileUrl(r.id, "preview"));
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toMatch(/secret|soffice|C:/i);
      expect((await get(w, statusUrl())).body.state).toBe("CURRENT");
      expect((await getBinary(fileUrl(r.id, "download"))).status).toBe(200);
      store.rasterFail = null;
      expect((await get(w, fileUrl(r.id, "preview"))).status).toBe(200);
    });
    it("any other rasterisation failure is a generic 500 that leaks nothing and leaves the render untouched", async () => {
      const r = await approveAndRender();
      store.rasterFail = new Error("pdftoppm crashed at /secret/tmp/deck.pdf");
      const res = await get(w, fileUrl(r.id, "preview/slides/1"));
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(/secret|pdftoppm|\/tmp/);
      expect(res.body.error.message).toMatch(/unaffected/);
      expect((await get(w, statusUrl())).body.state).toBe("CURRENT");
      expect(store.renders).toHaveLength(1);
    });
    it("changes no database row and writes no stored file", async () => {
      const r = await approveAndRender();
      const before = JSON.stringify({
        plans: store.plans,
        decisions: store.decisions,
        lessons: db.lessons,
        renders: store.renders,
        artifacts: store.artifacts,
      });
      const files = store.files.size;
      await get(w, fileUrl(r.id, "preview"));
      await getBinary(fileUrl(r.id, "preview/slides/1"));
      await getBinary(fileUrl(r.id, "download"));
      await get(w, statusUrl());
      expect(
        JSON.stringify({
          plans: store.plans,
          decisions: store.decisions,
          lessons: db.lessons,
          renders: store.renders,
          artifacts: store.artifacts,
        }),
      ).toBe(before);
      expect(store.files.size).toBe(files);
    });
  });
});

describe("generationJobId on the plan read models (A4-M1-D1)", () => {
  it("exposes the exact generating job, or null, identically on the list and the detail", async () => {
    store.plans[0]!.generationJobId = "job-gen-1"; // a plan an AI generation job produced
    store.plans.push({ ...store.plans[0]!, id: "plan-api-2", version: 2, generationJobId: null }); // e.g. a dev fixture
    const list = await get(w, w.base);
    expect(list.status).toBe(200);
    const byId = new Map<string, { generationJobId: unknown }>(
      list.body.versions.map((v: { id: string; generationJobId: unknown }) => [v.id, v]),
    );
    expect(byId.get(w.planId)!.generationJobId).toBe("job-gen-1");
    expect(byId.get("plan-api-2")!.generationJobId).toBeNull();
    for (const id of [w.planId, "plan-api-2"]) {
      const detail = await get(w, `${w.base}/${id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.plan.generationJobId).toBe(byId.get(id)!.generationJobId);
    }
  });

  it("keeps the existing ownership boundary: another user never receives the job id", async () => {
    store.plans[0]!.generationJobId = "job-gen-1";
    for (const path of [w.base, `${w.base}/${w.planId}`]) {
      const res = await get(w, path, w.bob);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain("job-gen-1");
    }
    expect((await get(w, w.base)).body.versions[0].generationJobId).toBe("job-gen-1"); // the owner still reads it
  });
});
