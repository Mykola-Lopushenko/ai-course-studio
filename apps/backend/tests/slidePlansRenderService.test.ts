import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  buildPlanReviewItems,
  fingerprintDecisionSet,
  fingerprintPlan,
  fingerprintScript,
} from "../src/lib/slides/slidePlanFacade";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";
import { readZip, runTexts, slideNumbers, xmlText } from "./support/pptxZip";

/**
 * Task A4-R1. Production render service against an in-memory stand-in for the database and the storage adapter.
 *
 * What is REAL here: the service, the facade, the production evaluator, the validator and the PptxGenJS renderer (every
 * successful case renders a real .pptx whose bytes are stored and then inspected). What is a STAND-IN: the database
 * (row locks are modelled as a mutex on the plan row held until the transaction ends, the SlidePlanRender trigger as a
 * check on insert, rollback as an undo log) and the storage adapter. Real locking and trigger behaviour is covered by the
 * opt-in PostgreSQL suite (slidePlanPersistence.postgres.integration.test.ts). Synthetic fixtures only.
 */
(globalThis as { prisma?: unknown }).prisma = {};

vi.mock("../src/lib/slides/slidePlanFacade", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/slides/slidePlanFacade")>();
  return { ...actual, renderEditablePptx: vi.fn(actual.renderEditablePptx) };
});
const loadService = () => import("../src/modules/lessonPlans/slidePlans.render.service");
const loadFacade = () => import("../src/lib/slides/slidePlanFacade");

type Row = Record<string, unknown> & { id: string };
const T0 = Date.UTC(2026, 0, 1);
const MOCK_ID = mockApprovedScript().scriptVersionId;
const sections = () => mockApprovedScript().sections;
const bind = (slides: unknown, id: string): unknown =>
  JSON.parse(JSON.stringify(slides).split(MOCK_ID).join(id));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function makePlan(
  id: string,
  lessonId: string,
  scriptId: string,
  over: Record<string, unknown> = {},
): Row {
  const slides = bind(mockPlanCaseA(), scriptId);
  const scriptInput = { scriptVersionId: scriptId, sections: sections() as never };
  return {
    id,
    lessonId,
    courseId: "C1",
    scriptVersionId: scriptId,
    version: 1,
    sourceType: "AI_GENERATED",
    planJson: slides,
    planFingerprint: fingerprintPlan(slides),
    scriptFingerprint: fingerprintScript(scriptInput),
    validationState: "NEEDS_HUMAN_REVIEW",
    reviewItemsJson: buildPlanReviewItems(slides, scriptInput),
    approvalStatus: "APPROVED",
    approvedAt: new Date(T0),
    isStale: false,
    staleAt: null,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...over,
  };
}
const verdicts = (p: Row, value: "APPROVED" | "REJECTED" = "APPROVED"): Row[] =>
  (p.reviewItemsJson as { id: string; fingerprint: string }[]).map((it, i) => ({
    id: `d-${p.id}-${i}`,
    slidePlanVersionId: p.id,
    reviewItemId: it.id,
    itemFingerprint: it.fingerprint,
    revision: 1,
    decision: value,
    reviewerId: "user-1",
    scriptVersionId: p.scriptVersionId,
    clientRequestId: `r-${p.id}-${i}`,
    decidedAt: new Date(T0 + 1000 + i),
  }));

function makeData() {
  const p1 = makePlan("p1", "L1", "s1");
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
      {
        id: "L1",
        courseId: "C1",
        title: "Lesson one",
        approvedScriptVersionId: "s1",
        approvedSlidePlanVersionId: "p1",
      },
      {
        id: "L1b",
        courseId: "C1",
        title: "Other",
        approvedScriptVersionId: "s1",
        approvedSlidePlanVersionId: null,
      },
      {
        id: "L2",
        courseId: "C2",
        title: "Foreign",
        approvedScriptVersionId: "s9",
        approvedSlidePlanVersionId: null,
      },
    ] as Row[],
    scripts: [
      {
        id: "s1",
        lessonId: "L1",
        courseId: "C1",
        status: "APPROVED",
        contentJson: { sections: sections() },
      },
      {
        id: "s2",
        lessonId: "L1",
        courseId: "C1",
        status: "APPROVED",
        contentJson: { sections: sections() },
      },
      {
        id: "s9",
        lessonId: "L2",
        courseId: "C2",
        status: "APPROVED",
        contentJson: { sections: sections() },
      },
    ] as Row[],
    plans: [p1] as Row[],
    decisions: verdicts(p1),
    renders: [] as Row[],
    artifacts: [] as Row[],
    events: [] as string[],
    undo: [] as (() => void)[],
    planMutex: Promise.resolve() as Promise<void>,
    failRenderInsert: false,
  };
  return d;
}
type Data = ReturnType<typeof makeData>;

function fakeDb(d: Data): PrismaClient {
  const matches = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => r[k] === v);
  const untouched = (name: string) =>
    new Proxy(
      {},
      {
        get() {
          throw new Error(`${name} must not be touched by plan rendering`);
        },
      },
    );
  const client = {
    // Slides v1, audio and video must never be read or written by this service.
    slideDeckVersion: untouched("slideDeckVersion"),
    audioVersion: untouched("audioVersion"),
    videoVersion: untouched("videoVersion"),
    workspace: {
      findFirst: async (a: { where: Record<string, unknown> }) =>
        d.workspaces.find((x) => matches(x, a.where)) ?? null,
    },
    course: {
      findFirst: async (a: { where: Record<string, unknown> }) =>
        d.courses.find((x) => matches(x, a.where)) ?? null,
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
    },
    slidePlanVersion: {
      findUnique: async (a: { where: { id: string } }) => {
        const r = d.plans.find((x) => x.id === a.where.id);
        return r ? { ...r } : null;
      },
    },
    slidePlanReviewDecision: {
      findMany: async (a: { where: Record<string, unknown> }) =>
        d.decisions.filter((x) => matches(x, a.where)).map((x) => ({ ...x })),
    },
    artifact: {
      // F50: reference verification for storage cleanup. Reads COMMITTED state only (rows created inside a rolled-back transaction are removed by the undo log).
      findFirst: async (a: { where: Record<string, unknown> }) => {
        const r = d.artifacts.find((x) => matches(x, a.where));
        return r ? { ...r } : null;
      },
      create: async (a: { data: Record<string, unknown> }) => {
        const row: Row = {
          id: `art-${d.artifacts.length + 1}`,
          createdAt: new Date(T0),
          ...a.data,
        };
        d.artifacts.push(row);
        d.undo.push(() => d.artifacts.splice(d.artifacts.indexOf(row), 1));
        d.events.push("artifact.create");
        return { ...row };
      },
    },
    slidePlanRender: {
      findMany: async (a: { where: Record<string, unknown>; take?: number }) =>
        d.renders
          .filter((x) => matches(x, a.where))
          .sort((x, y) => (y.createdAt as Date).getTime() - (x.createdAt as Date).getTime())
          .slice(0, a.take ?? 100)
          .map((x) => ({ ...x, artifact: d.artifacts.find((r) => r.id === x.artifactId) ?? null })),
      create: async (a: { data: Record<string, unknown> }) => {
        d.events.push("render.create");
        if (d.failRenderInsert) throw new Error("connection reset: postgres://secret-host/db");
        // the SlidePlanRender BEFORE INSERT trigger
        const plan = d.plans.find((p) => p.id === a.data.slidePlanVersionId);
        if (!plan || plan.planFingerprint !== a.data.planFingerprint)
          throw new Error("SlidePlanRender: plan fingerprint does not match plan");
        if (a.data.mode === "STRICT" && (plan.approvalStatus !== "APPROVED" || plan.isStale))
          throw new Error("SlidePlanRender: STRICT render needs an approved, non-stale plan");
        const row: Row = {
          id: `rnd-${d.renders.length + 1}`,
          createdAt: new Date(T0 + 5000 + d.renders.length),
          ...a.data,
        };
        d.renders.push(row);
        d.undo.push(() => d.renders.splice(d.renders.indexOf(row), 1));
        return { ...row };
      },
    },
  };
  const transaction = async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    const held: (() => void)[] = [];
    const undoStart = d.undo.length;
    const tx = {
      ...client,
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        const kind = /ScriptVersion/.test(sql)
          ? "script"
          : /"Lesson"/.test(sql)
            ? "lesson"
            : "plan";
        if (kind === "plan") {
          // FOR UPDATE on the plan row: a real mutex held until this transaction ends
          const prev = d.planMutex;
          let release!: () => void;
          d.planMutex = new Promise<void>((r) => (release = r));
          await prev;
          held.push(release);
        }
        d.events.push(`lock.${kind}`);
        return [];
      },
    };
    try {
      return await fn(tx);
    } catch (e) {
      while (d.undo.length > undoStart) d.undo.pop()!();
      throw e;
    } finally {
      held.forEach((r) => r());
    }
  };
  return { ...client, $transaction: transaction } as unknown as PrismaClient;
}

function fakeStorage() {
  const files = new Map<string, Buffer>();
  const log: string[] = [];
  const st = {
    files,
    log,
    failPut: false,
    afterPut: undefined as undefined | (() => void),
    seq: 0,
    async put(buffer: Buffer) {
      if (st.failPut) throw new Error("disk full: /secret/path");
      const key = `k${++st.seq}.pptx`;
      files.set(key, Buffer.from(buffer));
      log.push(`put:${key}`);
      st.afterPut?.();
      return key;
    },
    async putFile() {
      throw new Error("unused");
    },
    async get(key: string) {
      const b = files.get(key);
      if (!b) throw new Error("not found");
      return Readable.from([b]);
    },
    async getRange() {
      throw new Error("unused");
    },
    async delete(key: string) {
      log.push(`delete:${key}`);
      files.delete(key);
    },
  };
  return st;
}
type Storage = ReturnType<typeof fakeStorage>;

const ctx = (over: Record<string, string> = {}) => ({
  workspaceId: "W1",
  courseId: "C1",
  lessonId: "L1",
  userId: "user-1",
  ...over,
});
const render = async (d: Data, st: Storage, id = "p1", c = ctx(), req: unknown = {}) => {
  const svc = await loadService();
  return svc.renderApprovedSlidePlan(c, id, req, { db: fakeDb(d), storage: st as never });
};
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error & {
      code?: string;
      status?: number;
      diagnostics?: { code: string }[];
    };
  }
  return null;
};
const snap = (d: Data) =>
  JSON.stringify({
    plans: d.plans,
    lessons: d.lessons,
    scripts: d.scripts,
    decisions: d.decisions,
  });
const nothingPersisted = (d: Data, st: Storage) => {
  expect(d.renders).toHaveLength(0);
  expect(d.artifacts).toHaveLength(0);
  expect(st.files.size).toBe(0);
};

describe("successful render", () => {
  it("renders an approved, current plan to a real PPTX and persists the Artifact and the STRICT SlidePlanRender", async () => {
    const d = makeData();
    const st = fakeStorage();
    const before = snap(d);
    const out = await render(d, st);
    expect(out.reused).toBe(false);

    const plan = d.plans[0]!;
    expect(d.renders).toHaveLength(1);
    expect(d.artifacts).toHaveLength(1);
    const row = d.renders[0]!;
    expect(row).toMatchObject({
      slidePlanVersionId: "p1",
      mode: "STRICT",
      planFingerprint: plan.planFingerprint,
      decisionSetFingerprint: fingerprintDecisionSet(
        d.decisions.map((x) => ({
          reviewItemId: x.reviewItemId as string,
          fingerprint: x.itemFingerprint as string,
          decision: "approved" as const,
          reviewerId: x.reviewerId as string,
          decidedAt: (x.decidedAt as Date).toISOString(),
          scriptVersionId: x.scriptVersionId as string,
        })),
      ),
      userId: "user-1",
    });
    expect(row.decisionSetFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(row.rendererVersion).toBeTruthy();

    const art = d.artifacts[0]!;
    expect(art).toMatchObject({ workspaceId: "W1", type: "slide_plan_pptx", status: "active" });
    const bytes = st.files.get(art.storageKey as string)!;
    expect(bytes.length).toBe(art.size);
    expect(sha(bytes)).toBe(art.checksum);

    expect(out.render).toMatchObject({
      id: row.id,
      planId: "p1",
      mode: "STRICT",
      slideCount: (plan.planJson as unknown[]).length,
      artifact: { id: art.id, type: "slide_plan_pptx", size: bytes.length, checksum: art.checksum },
    });
    // metadata only: no storage key anywhere in the response
    expect(JSON.stringify(out)).not.toContain(art.storageKey as string);
    // the approved plan, script, decisions and pointer are untouched
    expect(snap(d)).toBe(before);
  });

  it("takes the SHARE/UPDATE locks in approval's order: script, lesson, plan", async () => {
    const d = makeData();
    await render(d, fakeStorage());
    expect(d.events).toEqual([
      "lock.script",
      "lock.lesson",
      "lock.plan",
      "artifact.create",
      "render.create",
    ]);
  });

  it("never touches Slides v1, audio or video (those stand-ins throw on any access)", async () => {
    const d = makeData();
    await expect(render(d, fakeStorage())).resolves.toBeTruthy();
  });
});

describe("real PPTX output", () => {
  it("is a readable OOXML package with one slide per plan slide, in plan order, with the exact quoted text", async () => {
    const d = makeData();
    const st = fakeStorage();
    await render(d, st);
    const bytes = [...st.files.values()][0]!;
    expect(bytes.subarray(0, 2).toString("latin1")).toBe("PK");
    const files = readZip(bytes);
    for (const required of ["[Content_Types].xml", "ppt/presentation.xml", "ppt/slides/slide1.xml"])
      expect(files.has(required), required).toBe(true);

    const planSlides = d.plans[0]!.planJson as {
      id: string;
      order: number;
      title: string;
      plan: { elements: { text?: string }[] };
    }[];
    expect(planSlides.length).toBeGreaterThan(2); // multi-slide fixture
    expect(slideNumbers(files)).toEqual(planSlides.map((_, i) => i + 1));
    // slide order == plan order: the n-th slide file carries the n-th plan slide's title
    planSlides.forEach((s, i) => {
      const texts = runTexts(xmlText(files.get(`ppt/slides/slide${i + 1}.xml`)));
      expect(texts.join(" | "), `slide ${i + 1}`).toContain(s.title);
    });
    // every element's exact text appears on its slide (nothing silently omitted)
    planSlides.forEach((s, i) => {
      const all = runTexts(xmlText(files.get(`ppt/slides/slide${i + 1}.xml`))).join("\n");
      for (const el of s.plan.elements.filter((e) => e.text))
        expect(all, `${s.id}: ${el.text}`).toContain(el.text as string);
    });
    // the verbatim script quotes used by the fixture survive
    const everything = [...files.entries()]
      .filter(([k]) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .map(([, v]) => runTexts(xmlText(v)).join("\n"))
      .join("\n");
    for (const quote of ["a few bullet points", "a clear, friendly email", "in seconds"])
      expect(everything).toContain(quote);
  });
});

describe("idempotency and history", () => {
  it("returns the existing verified render for a repeat request and writes nothing", async () => {
    const d = makeData();
    const st = fakeStorage();
    const first = await render(d, st);
    const putsBefore = st.log.filter((x) => x.startsWith("put:")).length;
    const second = await render(d, st);
    expect(second.reused).toBe(true);
    expect(second.render).toEqual(first.render);
    expect(d.renders).toHaveLength(1);
    expect(d.artifacts).toHaveLength(1);
    expect(st.log.filter((x) => x.startsWith("put:")).length).toBe(putsBefore);
  });

  it("does not reuse a render whose stored file is corrupted: appends a new render and keeps the old row as history", async () => {
    const d = makeData();
    const st = fakeStorage();
    const first = await render(d, st);
    const oldKey = d.artifacts[0]!.storageKey as string;
    st.files.set(oldKey, Buffer.from("not a pptx"));
    const second = await render(d, st);
    expect(second.reused).toBe(false);
    expect(second.render.id).not.toBe(first.render.id);
    expect(d.renders).toHaveLength(2);
    expect(d.artifacts).toHaveLength(2);
    expect(st.files.get(oldKey)!.toString()).toBe("not a pptx"); // an existing artifact is never overwritten or deleted
  });

  it("does not reuse a render whose stored file is missing", async () => {
    const d = makeData();
    const st = fakeStorage();
    await render(d, st);
    st.files.delete(d.artifacts[0]!.storageKey as string);
    const again = await render(d, st);
    expect(again.reused).toBe(false);
    expect(d.renders).toHaveLength(2);
  });

  it("does not reuse a render whose Artifact lost its checksum or is not active", async () => {
    const d = makeData();
    const st = fakeStorage();
    await render(d, st);
    d.artifacts[0]!.status = "deleted";
    expect((await render(d, st)).reused).toBe(false);
    expect(d.renders).toHaveLength(2);
  });

  it("a new approving-decision set is a different render (evidence-addressed)", async () => {
    const d = makeData();
    const st = fakeStorage();
    await render(d, st);
    // a later re-approval of the first item by another reviewer changes the approving decision set
    const first = d.decisions[0]!;
    d.decisions.push({
      ...first,
      id: "d-new",
      revision: 2,
      reviewerId: "user-9",
      clientRequestId: "again",
      decidedAt: new Date(T0 + 9000),
    });
    const out = await render(d, st);
    expect(out.reused).toBe(false);
    expect(d.renders).toHaveLength(2);
    expect(d.renders[0]!.decisionSetFingerprint).not.toBe(d.renders[1]!.decisionSetFingerprint);
  });
});

describe("concurrency", () => {
  it("concurrent requests produce exactly one authoritative render; the losers return it and discard their own file", async () => {
    const d = makeData();
    const st = fakeStorage();
    const results = await Promise.all(Array.from({ length: 6 }, () => render(d, st)));
    expect(d.renders).toHaveLength(1);
    expect(d.artifacts).toHaveLength(1);
    expect(new Set(results.map((r) => r.render.id)).size).toBe(1);
    expect(results.filter((r) => !r.reused)).toHaveLength(1);
    // only the winner's file remains: no orphans
    expect(st.files.size).toBe(1);
    expect([...st.files.keys()][0]).toBe(d.artifacts[0]!.storageKey);
  });
});

describe("authorization and ownership", () => {
  it("gives identical 404s for a foreign workspace, course, lesson and plan, and persists nothing", async () => {
    const d = makeData();
    const st = fakeStorage();
    const cases: [string, ReturnType<typeof ctx>, string][] = [
      ["other user", ctx({ userId: "user-2" }), "p1"],
      ["other workspace id", ctx({ workspaceId: "W2" }), "p1"],
      ["other course", ctx({ courseId: "C2" }), "p1"],
      ["other lesson", ctx({ lessonId: "L1b" }), "p1"],
      ["unknown lesson", ctx({ lessonId: "nope" }), "p1"],
      ["unknown plan", ctx(), "nope"],
    ];
    for (const [label, c, id] of cases) {
      const e = await failure(render(d, st, id, c));
      expect([label, e?.status], label).toEqual([label, 404]);
    }
    nothingPersisted(d, st);
  });
  it("requires an authenticated user", async () => {
    const d = makeData();
    expect((await failure(render(d, fakeStorage(), "p1", ctx({ userId: "" }))))?.status).toBe(401);
  });
});

describe("request validation", () => {
  it("accepts only an empty body: no plan JSON, status, fingerprint, path or identity", async () => {
    const d = makeData();
    const st = fakeStorage();
    const bad: unknown[] = [
      { slides: [] },
      { planJson: [] },
      { approvalStatus: "APPROVED" },
      { planFingerprint: "a".repeat(64) },
      { storageKey: "../../etc/passwd" },
      { outputPath: "C:/x.pptx" },
      { userId: "user-2" },
      { workspaceId: "W2" },
      { mode: "EVALUATION" },
      "x",
      [],
    ];
    for (const req of bad) {
      const e = await failure(render(d, st, "p1", ctx(), req));
      expect([e?.name, e?.code, e?.status], JSON.stringify(req)).toEqual([
        "SlidePlanRenderError",
        "INVALID_INPUT",
        400,
      ]);
    }
    nothingPersisted(d, st);
    expect((await render(d, st, "p1", ctx(), undefined)).reused).toBe(false);
  });
});

describe("preconditions: unapproved, stale, superseded and not-current plans cannot be rendered", () => {
  const rejected = async (d: Data, code: string, c = ctx(), id = "p1") => {
    const st = fakeStorage();
    const e = await failure(render(d, st, id, c));
    expect([e?.name, e?.code, e?.status]).toEqual(["SlidePlanRenderError", code, 409]);
    nothingPersisted(d, st);
    return e!;
  };
  it("rejects a plan that is not APPROVED", async () => {
    const d = makeData();
    d.plans[0]!.approvalStatus = "PENDING_REVIEW";
    await rejected(d, "NOT_APPROVED");
    d.plans[0]!.approvalStatus = "BLOCKED_FAIL";
    await rejected(d, "NOT_APPROVED");
  });
  it("rejects a plan whose stale flag is set", async () => {
    const d = makeData();
    d.plans[0]!.isStale = true;
    await rejected(d, "STALE_PLAN");
  });
  it("rejects a plan whose script has been superseded by a newer approved script", async () => {
    const d = makeData();
    d.lessons[0]!.approvedScriptVersionId = "s2";
    await rejected(d, "STALE_PLAN");
  });
  it("rejects a plan whose script is STALE or no longer approved, or a lesson with no approved script", async () => {
    for (const mutate of [
      (d: Data) => (d.scripts[0]!.status = "STALE"),
      (d: Data) => (d.scripts[0]!.status = "IN_REVIEW"),
      (d: Data) => (d.lessons[0]!.approvedScriptVersionId = null),
    ]) {
      const d = makeData();
      mutate(d);
      await rejected(d, "STALE_PLAN");
    }
  });
  it("rejects an approved plan that is not the lesson's currently approved plan (superseded by a later approval)", async () => {
    const d = makeData();
    d.lessons[0]!.approvedSlidePlanVersionId = "p-other";
    await rejected(d, "NOT_CURRENT");
    d.lessons[0]!.approvedSlidePlanVersionId = null;
    await rejected(d, "NOT_CURRENT");
  });
  it("rejects a MOCK development plan in production, and renders it in development", async () => {
    const d = makeData();
    d.plans[0]!.sourceType = "MOCK";
    const prev = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      await rejected(d, "NOT_APPROVABLE");
      process.env.NODE_ENV = "development";
      expect((await render(d, fakeStorage())).reused).toBe(false);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
  it("rejects a plan with no review decisions, with a rejected item, or with a decision on a changed item", async () => {
    let d = makeData();
    d.decisions = [];
    await rejected(d, "NOT_APPROVABLE");

    d = makeData();
    d.decisions = verdicts(d.plans[0]!, "REJECTED");
    await rejected(d, "NOT_APPROVABLE");

    d = makeData();
    d.decisions = d.decisions.map((x, i) =>
      i === 0 ? { ...x, itemFingerprint: "f".repeat(64) } : x,
    );
    await rejected(d, "NOT_APPROVABLE");

    d = makeData();
    d.decisions = d.decisions.slice(1); // one item still open
    await rejected(d, "NOT_APPROVABLE");
  });
  it("rejects a plan whose validation FAILS against its script (a quote that is not in the script)", async () => {
    const d = makeData();
    const changed = sections().map((s, i) =>
      i === 1 ? { ...s, content: s.content.replace("in seconds", "in moments") } : s,
    );
    d.scripts[0]!.contentJson = { sections: changed };
    d.plans[0]!.scriptFingerprint = fingerprintScript({
      scriptVersionId: "s1",
      sections: changed as never,
    });
    await rejected(d, "NOT_APPROVABLE");
  });
  it("rejects tampered stored data: a plan or script that no longer matches its fingerprint", async () => {
    let d = makeData();
    d.plans[0]!.planFingerprint = "0".repeat(64);
    await rejected(d, "PLAN_INTEGRITY");
    d = makeData();
    d.scripts[0]!.contentJson = {
      sections: sections().map((s) => ({ ...s, content: s.content + " x" })),
    };
    await rejected(d, "PLAN_INTEGRITY");
  });
});

describe("renderer failures return structured errors and persist nothing", () => {
  it("returns RENDER_BLOCKED with the blocking diagnostics instead of a truncated file", async () => {
    const d = makeData();
    const st = fakeStorage();
    const facade = await loadFacade();
    vi.mocked(facade.renderEditablePptx).mockResolvedValueOnce({
      success: false,
      status: "blocked",
      mode: "strict",
      validationState: "PASS",
      reviewPending: false,
      approvalEstablished: true,
      buffer: null,
      slideCount: 3,
      layouts: [],
      diagnostics: [
        {
          severity: "blocking",
          code: "text-overflow",
          slideId: "slide-2",
          elementId: "e1",
          message: "text does not fit",
        },
        {
          severity: "info",
          code: "font-fallback-risk",
          slideId: null,
          elementId: null,
          message: "ignored",
        },
      ],
      manifest: null,
    } as never);
    const e = await failure(render(d, st));
    expect([e?.code, e?.status]).toEqual(["RENDER_BLOCKED", 422]);
    expect(e?.diagnostics).toEqual([
      { code: "text-overflow", slideId: "slide-2", elementId: "e1", message: "text does not fit" },
    ]);
    nothingPersisted(d, st);
  });
  it("fails closed when the renderer throws or returns the wrong number of slides or a non-PPTX buffer", async () => {
    const facade = await loadFacade();
    const actual = await vi.importActual<typeof import("../src/lib/slides/slidePlanFacade")>(
      "../src/lib/slides/slidePlanFacade",
    );
    const tampered = [
      async () => {
        throw new Error("boom: /secret");
      },
      async (i: never) => ({ ...(await actual.renderEditablePptx(i)), slideCount: 1 }),
      async (i: never) => ({
        ...(await actual.renderEditablePptx(i)),
        buffer: Buffer.from("hello world"),
      }),
    ];
    for (const impl of tampered) {
      const d = makeData();
      const st = fakeStorage();
      vi.mocked(facade.renderEditablePptx).mockImplementationOnce(impl as never);
      const e = await failure(render(d, st));
      expect([e?.code, e?.status]).toEqual(["RENDER_FAILED", 500]);
      expect(e?.message).not.toMatch(/secret|boom/);
      nothingPersisted(d, st);
    }
  });
});

describe("storage and database failures", () => {
  it("a storage write failure commits nothing and leaks no detail", async () => {
    const d = makeData();
    const st = fakeStorage();
    st.failPut = true;
    const e = await failure(render(d, st));
    expect([e?.code, e?.status]).toEqual(["STORAGE_FAILED", 500]);
    expect(e?.message).not.toMatch(/secret|disk/);
    nothingPersisted(d, st);
  });
  it("a database failure after the file was stored rolls back the rows and deletes the file", async () => {
    const d = makeData();
    const st = fakeStorage();
    d.failRenderInsert = true;
    const e = await failure(render(d, st));
    expect(e).toBeTruthy();
    nothingPersisted(d, st);
    expect(st.log.filter((x) => x.startsWith("delete:"))).toHaveLength(1);
  });
  it("a failing cleanup does not hide the original error", async () => {
    const d = makeData();
    const st = fakeStorage();
    d.failRenderInsert = true;
    st.delete = async () => {
      throw new Error("cannot delete");
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const e = await failure(render(d, st));
    expect(e?.message).toMatch(/connection reset/);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("races that make a plan stale or different while it is being rendered", () => {
  it("a script approved during rendering stops the commit: no current render, the file is deleted", async () => {
    const d = makeData();
    const st = fakeStorage();
    st.afterPut = () => {
      d.lessons[0]!.approvedScriptVersionId = "s2"; // a new ScriptVersion is approved while we render
    };
    const e = await failure(render(d, st));
    expect([e?.code, e?.status]).toEqual(["STALE_PLAN", 409]);
    nothingPersisted(d, st);
  });
  it("a plan flagged stale during rendering stops the commit", async () => {
    const d = makeData();
    const st = fakeStorage();
    st.afterPut = () => {
      d.plans[0]!.isStale = true;
    };
    expect((await failure(render(d, st)))?.code).toBe("STALE_PLAN");
    nothingPersisted(d, st);
  });
  it("another plan approved for the lesson during rendering stops the commit", async () => {
    const d = makeData();
    const st = fakeStorage();
    st.afterPut = () => {
      d.lessons[0]!.approvedSlidePlanVersionId = "p-newer";
    };
    expect((await failure(render(d, st)))?.code).toBe("NOT_CURRENT");
    nothingPersisted(d, st);
  });
  it("a review decision changed during rendering stops the commit (the evidence differs)", async () => {
    const d = makeData();
    const st = fakeStorage();
    st.afterPut = () => {
      d.decisions.push({
        ...d.decisions[0]!,
        id: "d-late",
        revision: 2,
        reviewerId: "user-7",
        clientRequestId: "late",
        decidedAt: new Date(T0 + 99999),
      });
    };
    expect((await failure(render(d, st)))?.code).toBe("PLAN_CHANGED");
    nothingPersisted(d, st);
  });
  it("the SlidePlanRender trigger backstop is reported as a stale plan, not an internal error", async () => {
    const d = makeData();
    const st = fakeStorage();
    const db = fakeDb(d) as never as {
      $transaction: (fn: (tx: Record<string, unknown>) => Promise<unknown>) => Promise<unknown>;
    };
    // the database trigger refuses the row (e.g. the plan stopped being approved at insert time)
    const refusing = {
      ...db,
      $transaction: (fn: (tx: Record<string, unknown>) => Promise<unknown>) =>
        db.$transaction((tx) =>
          fn({
            ...tx,
            slidePlanRender: {
              ...(tx.slidePlanRender as object),
              create: async () => {
                throw new Error("SlidePlanRender: STRICT render needs an approved, non-stale plan");
              },
            },
          }),
        ),
    } as unknown as PrismaClient;
    const svc = await loadService();
    const e = await failure(
      svc.renderApprovedSlidePlan(ctx(), "p1", {}, { db: refusing, storage: st as never }),
    );
    expect([e?.code, e?.status]).toEqual(["STALE_PLAN", 409]);
    nothingPersisted(d, st);
  });
});

// UX-3C.5A.4B.5.2-Fix1 (F50). PREPARED, NOT RUN. Storage cleanup after the commit transaction.
// "Commit then throw" = the fake transaction commits for real and the caller then sees an error: a deterministic SIMULATION of a lost acknowledgement, not a network disconnection.
describe("F50 storage cleanup after the commit transaction", () => {
  const quiet = () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  };
  afterEach(() => vi.restoreAllMocks());
  const renderWith = async (db: PrismaClient, st: Storage) => {
    const svc = await loadService();
    return svc.renderApprovedSlidePlan(ctx(), "p1", {}, { db, storage: st as never });
  };
  const deletes = (st: Storage) => st.log.filter((x) => x.startsWith("delete:"));

  it("a successful publication keeps the file referenced by its committed Artifact and deletes nothing", async () => {
    quiet();
    const d = makeData();
    const st = fakeStorage();
    const out = await render(d, st);
    expect(out.reused).toBe(false);
    expect(deletes(st)).toEqual([]);
    expect(d.artifacts).toHaveLength(1);
    expect(d.renders).toHaveLength(1);
    expect([...st.files.keys()]).toEqual([d.artifacts[0]!.storageKey]);
  });

  it("a confirmed rollback (the body threw) with no reference deletes exactly the allocated file after a verification read", async () => {
    quiet();
    const d = makeData();
    const st = fakeStorage();
    d.failRenderInsert = true;
    const e = await failure(render(d, st));
    expect(e?.message).toMatch(/connection reset/);
    expect(d.artifacts).toHaveLength(0);
    expect(d.renders).toHaveLength(0);
    expect(st.log.filter((x) => x.startsWith("put:"))).toEqual(["put:k1.pptx"]);
    expect(deletes(st)).toEqual(["delete:k1.pptx"]);
    expect(st.files.size).toBe(0);
  });

  it("commit followed by a SIMULATED lost acknowledgement preserves the file, the Artifact and the render, and surfaces the original error", async () => {
    quiet();
    const d = makeData();
    const st = fakeStorage();
    const base = fakeDb(d) as unknown as { $transaction: (fn: never, o?: never) => Promise<unknown> };
    const lost = {
      ...base,
      $transaction: async (fn: never, o?: never) => {
        await base.$transaction(fn, o); // the REAL (fake-DB) transaction commits ...
        throw new Error("simulated: connection lost after COMMIT"); // ... and the acknowledgement never arrives
      },
    } as unknown as PrismaClient;
    const e = await failure(renderWith(lost, st));
    expect(e?.message).toBe("simulated: connection lost after COMMIT");
    expect(d.artifacts).toHaveLength(1);
    expect(d.renders).toHaveLength(1);
    expect(deletes(st)).toEqual([]);
    expect(st.files.has(d.artifacts[0]!.storageKey as string)).toBe(true);
    // a repeat request reuses the committed render: nothing new is written and the file is intact
    const again = await render(d, st);
    expect(again.reused).toBe(true);
    expect(d.renders).toHaveLength(1);
  });

  it("an existing committed Artifact reference prevents deletion even when the body threw", async () => {
    quiet();
    const d = makeData();
    const st = fakeStorage();
    d.failRenderInsert = true;
    st.afterPut = () => {
      d.artifacts.push({ id: "art-foreign", workspaceId: "W1", type: "other", storageKey: `k${st.seq}.pptx`, size: 1, mimeType: "x", checksum: "x", status: "active", createdAt: new Date(T0) });
    };
    const e = await failure(render(d, st));
    expect(e).toBeTruthy();
    expect(deletes(st)).toEqual([]);
    expect(st.files.has("k1.pptx")).toBe(true);
    expect(d.artifacts).toHaveLength(1);
  });

  it("a reused/adopted key is not deleted: a concurrent commit that references THIS request's key preserves it", async () => {
    quiet();
    const d = makeData();
    const st = fakeStorage();
    const first = await render(d, st);
    const firstKey = d.artifacts[0]!.storageKey as string;
    st.files.set(firstKey, Buffer.from("not a pptx")); // corrupt: the repeat request cannot reuse it up front and goes on to store a new file
    const winner = d.renders[0]!;
    st.afterPut = () => {
      // between this request's put and its commit another committer records an equivalent usable render that references the SAME new key
      const adopted: Row = { ...d.artifacts[0]!, id: "art-adopted", storageKey: `k${st.seq}.pptx` };
      d.artifacts.push(adopted);
      d.renders.push({ ...winner, id: "rnd-adopted", artifactId: "art-adopted", createdAt: new Date(T0 + 90000) });
    };
    const out = await render(d, st);
    expect(first.reused).toBe(false);
    expect(out.reused).toBe(true);
    expect(deletes(st)).toEqual([]);
    expect(st.files.has("k2.pptx")).toBe(true);
    expect(d.artifacts.find((a) => a.id === "art-adopted")!.storageKey).toBe("k2.pptx");
  });

  it("a verification-read failure preserves the file and still surfaces the original error", async () => {
    quiet();
    const d = makeData();
    const st = fakeStorage();
    d.failRenderInsert = true;
    const base = fakeDb(d) as unknown as { artifact: object };
    const db = {
      ...base,
      artifact: {
        ...base.artifact,
        findFirst: async () => {
          throw new Error("verification read unavailable");
        },
      },
    } as unknown as PrismaClient;
    const e = await failure(renderWith(db, st));
    expect(e?.message).toMatch(/connection reset/);
    expect(deletes(st)).toEqual([]);
    expect(st.files.has("k1.pptx")).toBe(true);
  });

  it("a cleanup failure after a committed reuse never fails the render or changes its result", async () => {
    quiet();
    const d = makeData();
    const st = fakeStorage();
    st.delete = async () => {
      throw new Error("cannot delete");
    };
    const results = await Promise.all(Array.from({ length: 4 }, () => render(d, st)));
    expect(d.renders).toHaveLength(1);
    expect(d.artifacts).toHaveLength(1);
    expect(new Set(results.map((r) => r.render.id)).size).toBe(1);
    expect(results.filter((r) => !r.reused)).toHaveLength(1);
    expect(st.files.has(d.artifacts[0]!.storageKey as string)).toBe(true);
  });

  it("rendering, idempotency and error contracts are unchanged: same view shape, same reuse, same STALE_PLAN mapping, no storage key exposed", async () => {
    quiet();
    const d = makeData();
    const st = fakeStorage();
    const out = await render(d, st);
    const again = await render(d, st);
    expect(again.reused).toBe(true);
    expect(again.render.id).toBe(out.render.id);
    expect(JSON.stringify(out)).not.toContain(d.artifacts[0]!.storageKey as string);
    const d2 = makeData();
    const st2 = fakeStorage();
    st2.afterPut = () => {
      d2.plans[0]!.isStale = true;
    };
    const e = await failure(render(d2, st2));
    expect(e?.code).toBe("STALE_PLAN");
    expect(deletes(st2)).toEqual(["delete:k1.pptx"]);
  });
});

describe("source-level guarantees", () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const code = strip(
    readFileSync(
      join(__dirname, "..", "src", "modules", "lessonPlans", "slidePlans.render.service.ts"),
      "utf8",
    ),
  );
  it("renders only in STRICT mode and only through the facade", () => {
    expect(code).toMatch(/mode:\s*"strict"/);
    expect(code).not.toMatch(/mode:\s*"evaluation"/);
    expect(code).not.toMatch(/validatorOptions|outputPath/);
  });
  it("touches no v1 slide, audio, video, billing, provider or env code", () => {
    expect(code).not.toMatch(
      /slideDeckVersion|audioVersion|videoVersion|billing|credit|generationJob|anthropic|gamma|elevenlabs|openai|process\.env|fetch\(/i,
    );
  });
  it("never writes the plan, script, decisions or pointers", () => {
    expect(code).not.toMatch(
      /\b(?:tx|db|prisma)\.\w+\.(?:update|updateMany|delete|deleteMany|upsert)\(/,
    );
    expect(code).not.toMatch(/slidePlanVersion\.(create|update)|lesson\.update|approval\.create/);
  });
  it("does not render while a transaction is open (the renderer call is outside $transaction)", () => {
    const tx = code.indexOf("$transaction(");
    expect(code.indexOf("renderEditablePptx({")).toBeGreaterThan(-1);
    expect(code.indexOf("renderEditablePptx({")).toBeLessThan(tx);
  });
});
