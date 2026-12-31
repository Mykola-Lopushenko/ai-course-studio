import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  appendReviewDecision,
  createSlidePlanVersion,
  findStaleSlidePlanVersions,
  getApprovedSlidePlanPointer,
  isRevisionRace,
  getSlidePlanVersionWithHistory,
  loadDecisionsForEvaluator,
  markSlidePlanVersionsStale,
  recordApprovalEvaluation,
  SlidePlanPersistenceError,
} from "../src/modules/lessonPlans/slidePlanPersistence";
import {
  buildPlanReviewItems,
  evaluateAssembledPlanApproval,
  validateAssembledPlan,
} from "../src/lib/slides/slidePlanFacade";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";

/**
 * P3B-2B.10B. Logic tests for the persistence utilities against a small in-memory stand-in for the Prisma delegates
 * they call. The stand-in models unique keys (P2002) and atomic increments, NOT the database triggers/CHECKs: those are
 * covered by slidePlanMigration.test.ts (static) and slidePlanPersistence.postgres.integration.test.ts (real Postgres,
 * opt-in). Synthetic fixtures only.
 */
type Row = Record<string, unknown> & { id: string };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const p2002 = () =>
  new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" });

function matches(row: Row, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      const c = v as { not?: unknown; in?: unknown[] };
      if ("not" in c) return row[k] !== c.not;
      if ("in" in c) return (c.in as unknown[]).includes(row[k]);
    }
    return row[k] === v;
  });
}

function makeDb() {
  const t = {
    lessons: [] as Row[],
    scripts: [] as Row[],
    plans: [] as Row[],
    decisions: [] as Row[],
    jobs: [] as Row[],
    locks: [] as unknown[][],
  };
  let n = 0;
  const id = (p: string) => `${p}-${++n}`;
  let clock = Date.UTC(2026, 0, 1);
  const tick = () => new Date((clock += 1000));
  const sel = (r: Row | undefined | null) => (r ? { ...r } : null);
  const orderBy = (rows: Row[], ob: unknown) => {
    const list = (Array.isArray(ob) ? ob : ob ? [ob] : []) as Record<string, "asc" | "desc">[];
    return [...rows].sort((a, b) => {
      for (const o of list)
        for (const [k, dir] of Object.entries(o)) {
          const av = a[k] as number | string;
          const bv = b[k] as number | string;
          if (av === bv) continue;
          return (av < bv ? -1 : 1) * (dir === "desc" ? -1 : 1);
        }
      return 0;
    });
  };
  const client = {
    lesson: {
      findUnique: async (a: { where: { id: string } }) =>
        sel(t.lessons.find((l) => l.id === a.where.id)),
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        const l = t.lessons.find((x) => x.id === a.where.id)!;
        for (const [k, v] of Object.entries(a.data))
          l[k] =
            v && typeof v === "object" && "increment" in (v as object)
              ? (l[k] as number) + (v as { increment: number }).increment
              : v;
        return sel(l);
      },
      updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = t.lessons.filter((l) => matches(l, a.where));
        for (const l of hit) Object.assign(l, a.data);
        return { count: hit.length };
      },
    },
    scriptVersion: {
      findUnique: async (a: { where: { id: string } }) =>
        sel(t.scripts.find((s) => s.id === a.where.id)),
      findMany: async (a: { where?: Record<string, unknown> }) =>
        t.scripts.filter((s) => matches(s, a.where)).map((s) => ({ ...s })),
    },
    generationJob: {
      findUnique: async (a: { where: { id: string } }) =>
        sel(t.jobs.find((s) => s.id === a.where.id)),
    },
    slidePlanVersion: {
      create: async (a: { data: Record<string, unknown> }) => {
        const d = a.data;
        if (t.plans.some((p) => p.lessonId === d.lessonId && p.version === d.version))
          throw p2002();
        if (d.generationJobId && t.plans.some((p) => p.generationJobId === d.generationJobId))
          throw p2002();
        const row: Row = {
          id: id("plan"),
          approvedAt: null,
          isStale: false,
          staleAt: null,
          createdAt: tick(),
          updatedAt: tick(),
          ...d,
        };
        t.plans.push(row);
        return sel(row);
      },
      findUnique: async (a: { where: { id: string }; include?: unknown }) => {
        const p = t.plans.find((x) => x.id === a.where.id);
        if (!p) return null;
        return a.include
          ? {
              ...p,
              decisions: orderBy(
                t.decisions.filter((d) => d.slidePlanVersionId === p.id),
                [{ reviewItemId: "asc" }, { revision: "asc" }],
              ),
              renders: [],
            }
          : { ...p };
      },
      findMany: async (a: { where?: Record<string, unknown>; orderBy?: unknown }) =>
        orderBy(
          t.plans.filter((p) => matches(p, a.where)),
          a.orderBy,
        ).map((p) => ({ ...p })),
      update: async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        const p = t.plans.find((x) => x.id === a.where.id)!;
        Object.assign(p, a.data, { updatedAt: tick() });
        return sel(p);
      },
    },
    slidePlanReviewDecision: {
      findFirst: async (a: { where: Record<string, unknown>; orderBy?: unknown }) =>
        sel(
          orderBy(
            t.decisions.filter((d) => matches(d, a.where)),
            a.orderBy,
          )[0],
        ),
      findMany: async (a: { where: Record<string, unknown>; orderBy?: unknown }) =>
        orderBy(
          t.decisions.filter((d) => matches(d, a.where)),
          a.orderBy,
        ).map((d) => ({ ...d })),
      create: async (a: { data: Record<string, unknown> }) => {
        const d = a.data;
        if (
          t.decisions.some(
            (x) =>
              x.slidePlanVersionId === d.slidePlanVersionId &&
              x.reviewItemId === d.reviewItemId &&
              x.revision === d.revision,
          )
        )
          throw p2002();
        if (
          t.decisions.some(
            (x) =>
              x.slidePlanVersionId === d.slidePlanVersionId &&
              x.reviewerId === d.reviewerId &&
              x.clientRequestId === d.clientRequestId,
          )
        )
          throw p2002();
        // stands in for the database trigger: server-assigned, strictly increasing per item
        const row: Row = { id: id("dec"), ...d, decidedAt: tick() };
        t.decisions.push(row);
        return sel(row);
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
    // The plan row lock (FOR UPDATE). Records each call so tests can prove decisions are serialised.
    $queryRaw: async (...args: unknown[]) => {
      t.locks.push(args);
      return [];
    },
  };
  return { t, client: client as unknown as PrismaClient, id };
}

const script = mockApprovedScript;
function seed() {
  const h = makeDb();
  h.t.lessons.push({
    id: "L1",
    courseId: "C1",
    lastSlidePlanVersionNumber: 0,
    approvedSlidePlanVersionId: null,
    approvedScriptVersionId: "script-v1",
  });
  h.t.lessons.push({
    id: "L2",
    courseId: "C2",
    lastSlidePlanVersionNumber: 0,
    approvedSlidePlanVersionId: null,
    approvedScriptVersionId: "other-1",
  });
  h.t.scripts.push(
    { id: "script-v1", lessonId: "L1", status: "APPROVED" },
    { id: "script-v2", lessonId: "L1", status: "APPROVED" },
    { id: "other-1", lessonId: "L2", status: "APPROVED" },
  );
  return h;
}
function planInput(over: Record<string, unknown> = {}) {
  const slides = mockPlanCaseA();
  const validation = validateAssembledPlan(slides, script());
  const reviewItems = buildPlanReviewItems(slides, script());
  const evaluation = evaluateAssembledPlanApproval({ slides, script: script(), decisions: [] });
  return {
    lessonId: "L1",
    courseId: "C1",
    scriptVersionId: "script-v1",
    sourceType: "MOCK",
    planJson: slides,
    planFingerprint: sha(JSON.stringify(slides)),
    scriptFingerprint: sha(JSON.stringify(script())),
    planSchemaVersion: "2.0",
    validationState: validation.state,
    validationDiagnostics: { items: validation.items, warnings: validation.warnings },
    reviewItems,
    approvalStatus: evaluation.status,
    ...over,
  };
}
const dec = (
  planId: string,
  item: { id: string; fingerprint: string },
  over: Record<string, unknown> = {},
) => ({
  slidePlanVersionId: planId,
  reviewItemId: item.id,
  clientFingerprint: item.fingerprint,
  decision: "approved",
  clientRequestId: `req-${Math.random().toString(36).slice(2)}`,
  ...over,
});
const reviewer = { reviewerId: "user-1" };
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as SlidePlanPersistenceError;
  }
  return null;
};

describe("plan creation and versioning", () => {
  it("creates monotonically numbered, unapproved, fresh plans bound to a script version", async () => {
    const { client } = seed();
    const a = (await createSlidePlanVersion(client, planInput())) as unknown as Row;
    const b = (await createSlidePlanVersion(
      client,
      planInput({ scriptVersionId: "script-v2" }),
    )) as unknown as Row;
    expect([a.version, b.version]).toEqual([1, 2]);
    expect(a.approvalStatus).toBe("PENDING_REVIEW");
    expect(a.approvedAt).toBeNull();
    expect(a.isStale).toBe(false);
    expect(b.scriptVersionId).toBe("script-v2");
  });
  it("concurrent allocation yields distinct versions with no gaps", async () => {
    const { client } = seed();
    const rows = (await Promise.all(
      Array.from({ length: 8 }, () => createSlidePlanVersion(client, planInput())),
    )) as unknown as Row[];
    expect(rows.map((r) => r.version as number).sort((x, y) => x - y)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });
  it("a new plan never inherits a previous plan's approval", async () => {
    const { client, t } = seed();
    const first = (await createSlidePlanVersion(client, planInput())) as unknown as Row;
    Object.assign(t.plans[0]!, { approvalStatus: "APPROVED", approvedAt: new Date() });
    t.lessons[0]!.approvedSlidePlanVersionId = first.id;
    const second = (await createSlidePlanVersion(client, planInput())) as unknown as Row;
    expect(second.approvalStatus).toBe("PENDING_REVIEW");
    expect(second.approvedAt).toBeNull();
    expect(t.lessons[0]!.approvedSlidePlanVersionId).toBe(first.id); // regeneration did not move the pointer
    expect(await loadDecisionsForEvaluator(client, second.id)).toEqual([]);
  });
  it("rejects approval/stale/timestamp fields and inconsistent status from callers", async () => {
    const { client } = seed();
    for (const extra of [
      { approvalStatus: "APPROVED" },
      { approvedAt: new Date().toISOString() },
      { isStale: true },
      { version: 99 },
      { approvalStatus: "BLOCKED_FAIL" }, // validation is not FAIL
    ])
      expect((await failure(createSlidePlanVersion(client, planInput(extra))))?.code).toBe(
        "INVALID_INPUT",
      );
    const failing = planInput({ validationState: "FAIL", approvalStatus: "PENDING_REVIEW" });
    expect((await failure(createSlidePlanVersion(client, failing)))?.code).toBe("INVALID_INPUT");
  });
  it("rejects cross-lesson / cross-course associations", async () => {
    const { client } = seed();
    expect(
      (await failure(createSlidePlanVersion(client, planInput({ courseId: "C2" }))))?.code,
    ).toBe("RELATION_MISMATCH");
    expect(
      (await failure(createSlidePlanVersion(client, planInput({ scriptVersionId: "other-1" }))))
        ?.code,
    ).toBe("RELATION_MISMATCH");
    expect(
      (await failure(createSlidePlanVersion(client, planInput({ lessonId: "nope" }))))?.code,
    ).toBe("NOT_FOUND");
  });
  it("one plan per generation job", async () => {
    const { client, t } = seed();
    t.jobs.push({ id: "job-1", courseId: "C1" });
    await createSlidePlanVersion(client, planInput({ generationJobId: "job-1" }));
    expect(
      (await failure(createSlidePlanVersion(client, planInput({ generationJobId: "job-1" }))))
        ?.code,
    ).toBe("CONFLICT");
    t.jobs.push({ id: "job-x", courseId: "C2" });
    expect(
      (await failure(createSlidePlanVersion(client, planInput({ generationJobId: "job-x" }))))
        ?.code,
    ).toBe("RELATION_MISMATCH");
  });
});

describe("review decisions", () => {
  async function plan() {
    const h = seed();
    const p = (await createSlidePlanVersion(h.client, planInput())) as unknown as Row;
    const items = buildPlanReviewItems(mockPlanCaseA(), script());
    return { ...h, p, items };
  }
  it("appends revisions 1,2,... with server-owned fingerprint, script version and timestamp", async () => {
    const { client, p, items } = await plan();
    const it0 = items[0]!;
    const one = await appendReviewDecision(
      client,
      dec(p.id, it0, { decision: "rejected" }),
      reviewer,
    );
    const two = await appendReviewDecision(client, dec(p.id, it0), reviewer);
    const [r1, r2] = [one.decision as unknown as Row, two.decision as unknown as Row];
    expect([r1.revision, r2.revision]).toEqual([1, 2]);
    expect(r1.itemFingerprint).toBe(it0.fingerprint);
    expect(r1.scriptVersionId).toBe("script-v1");
    expect(r1.reviewerId).toBe("user-1");
    expect((r2.decidedAt as Date).getTime()).toBeGreaterThan((r1.decidedAt as Date).getTime());
  });
  it("rejects client-supplied reviewer, timestamps, script version and approval flags", async () => {
    const { client, p, items } = await plan();
    for (const extra of [
      { reviewerId: "u-evil" },
      { decidedAt: "2026-01-01T00:00:00.000Z" },
      { scriptVersionId: "script-v2" },
      { humanApprovalEstablished: true },
      { strictRenderAllowed: true },
      { revision: 7 },
      { itemFingerprint: "a".repeat(64) },
    ])
      expect(
        (await failure(appendReviewDecision(client, dec(p.id, items[0]!, extra), reviewer)))?.code,
      ).toBe("INVALID_INPUT");
  });
  it("is idempotent per (plan, reviewer, request id) and conflicts on reuse for a different decision", async () => {
    const { client, t, p, items } = await plan();
    const input = dec(p.id, items[0]!, { clientRequestId: "req-1" });
    const a = await appendReviewDecision(client, input, reviewer);
    const b = await appendReviewDecision(client, input, reviewer);
    expect([a.replayed, b.replayed]).toEqual([false, true]);
    expect((b.decision as unknown as Row).id).toBe((a.decision as unknown as Row).id);
    expect(t.decisions).toHaveLength(1);
    expect(
      (await failure(appendReviewDecision(client, { ...input, decision: "rejected" }, reviewer)))
        ?.code,
    ).toBe("IDEMPOTENCY_CONFLICT");
    // another reviewer may reuse the same request id
    await appendReviewDecision(client, input, { reviewerId: "user-2" });
    expect(t.decisions).toHaveLength(2);
  });
  it("concurrent decisions on one item get distinct, gap-free revisions", async () => {
    const { client, t, p, items } = await plan();
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        appendReviewDecision(client, dec(p.id, items[0]!, { clientRequestId: `c-${n}` }), reviewer),
      ),
    );
    expect(t.decisions.map((d) => d.revision as number).sort()).toEqual([1, 2, 3, 4]);
  });
  it("a stale client fingerprint is refused and nothing is written", async () => {
    const { client, t, p, items } = await plan();
    const e = await failure(
      appendReviewDecision(
        client,
        dec(p.id, items[0]!, { clientFingerprint: "f".repeat(64) }),
        reviewer,
      ),
    );
    expect(e?.code).toBe("STALE_FINGERPRINT");
    expect(t.decisions).toHaveLength(0);
  });
  it("refuses unknown items, stale plans and non-reviewable plans", async () => {
    const { client, t, p, items } = await plan();
    expect(
      (
        await failure(
          appendReviewDecision(
            client,
            dec(p.id, { id: "rv:nope", fingerprint: "a".repeat(64) }),
            reviewer,
          ),
        )
      )?.code,
    ).toBe("UNKNOWN_REVIEW_ITEM");
    t.plans[0]!.isStale = true;
    expect(
      (await failure(appendReviewDecision(client, dec(p.id, items[0]!), reviewer)))?.code,
    ).toBe("STALE_PLAN");
    t.plans[0]!.isStale = false;
    t.plans[0]!.validationState = "FAIL";
    expect(
      (await failure(appendReviewDecision(client, dec(p.id, items[0]!), reviewer)))?.code,
    ).toBe("NOT_REVIEWABLE");
    expect(
      (await failure(appendReviewDecision(client, dec("missing", items[0]!), reviewer)))?.code,
    ).toBe("NOT_FOUND");
  });
  it("stored decisions drive the existing evaluator: rejection blocks, a later approval can lift it, missing stays open", async () => {
    const { client, p, items } = await plan();
    const slides = mockPlanCaseA();
    const evaluate = async () =>
      evaluateAssembledPlanApproval({
        slides,
        script: script(),
        decisions: await loadDecisionsForEvaluator(client, p.id),
      });
    expect((await evaluate()).status).toBe("PENDING_REVIEW");
    for (const it of items)
      await appendReviewDecision(
        client,
        dec(p.id, it, { decision: it === items[0] ? "rejected" : "approved" }),
        reviewer,
      );
    const blocked = await evaluate();
    expect(blocked.approvable).toBe(false);
    expect(blocked.rejectedReviewItemIds).toContain(items[0]!.id);
    await appendReviewDecision(client, dec(p.id, items[0]!), reviewer); // explicit later approval
    expect((await evaluate()).status).toBe("APPROVED");
    await appendReviewDecision(client, dec(p.id, items[0]!, { decision: "rejected" }), reviewer); // and a later rejection blocks again
    expect((await evaluate()).approvable).toBe(false);
  });
  it("decisions do not carry over to another plan version", async () => {
    const { client, p, items } = await plan();
    for (const it of items) await appendReviewDecision(client, dec(p.id, it), reviewer);
    const next = (await createSlidePlanVersion(client, planInput())) as unknown as Row;
    const slides = mockPlanCaseA();
    const ev = evaluateAssembledPlanApproval({
      slides,
      script: script(),
      decisions: await loadDecisionsForEvaluator(client, next.id),
    });
    expect(ev.status).toBe("PENDING_REVIEW");
  });
  it("history read returns decisions ordered by item then revision", async () => {
    const { client, p, items } = await plan();
    await appendReviewDecision(client, dec(p.id, items[1]!), reviewer);
    await appendReviewDecision(client, dec(p.id, items[0]!), reviewer);
    await appendReviewDecision(client, dec(p.id, items[0]!, { decision: "rejected" }), reviewer);
    const h = (await getSlidePlanVersionWithHistory(client, p.id)) as unknown as {
      decisions: Row[];
    };
    const keys = h.decisions.map((d) => `${d.reviewItemId}#${d.revision}`);
    expect(keys).toEqual([...keys].sort());
  });
});

describe("approval cache, pointer and staleness", () => {
  async function approved() {
    const h = seed();
    const p = (await createSlidePlanVersion(h.client, planInput())) as unknown as Row;
    await recordApprovalEvaluation(h.client, p.id, "APPROVED");
    h.t.lessons[0]!.approvedSlidePlanVersionId = p.id;
    return { ...h, p };
  }
  it("identifies the approved-plan pointer and when it stops being valid", async () => {
    const { client, t, p } = await approved();
    expect((await getApprovedSlidePlanPointer(client, "L2")).state).toBe("NONE");
    expect((await getApprovedSlidePlanPointer(client, "L1")).state).toBe("CURRENT");
    t.lessons[0]!.approvedScriptVersionId = "script-v2";
    const moved = await getApprovedSlidePlanPointer(client, "L1");
    expect(moved.state).toBe("INVALID");
    t.lessons[0]!.approvedScriptVersionId = "script-v1";
    t.plans[0]!.lessonId = "L2";
    expect((await getApprovedSlidePlanPointer(client, "L1")) as { reason?: string }).toMatchObject({
      state: "INVALID",
      reason: "plan belongs to another lesson",
    });
    expect(p.id).toBeTruthy();
  });
  it("withdrawing approval releases the pointer first; FAIL plans can never be approved", async () => {
    const { client, t, p } = await approved();
    await recordApprovalEvaluation(client, p.id, "PENDING_REVIEW");
    expect(t.lessons[0]!.approvedSlidePlanVersionId).toBeNull();
    expect(t.plans[0]!.approvedAt).toBeNull();
    t.plans[0]!.validationState = "FAIL";
    expect((await failure(recordApprovalEvaluation(client, p.id, "APPROVED")))?.code).toBe(
      "NOT_REVIEWABLE",
    );
  });
  it("finds plans built from a script that is no longer approved and marks them stale without losing decisions", async () => {
    const { client, t, p } = await approved();
    const fresh = (await createSlidePlanVersion(
      client,
      planInput({ scriptVersionId: "script-v2" }),
    )) as unknown as Row;
    expect(
      (await findStaleSlidePlanVersions(client, "L1")).map((x) => (x as unknown as Row).id),
    ).toEqual([fresh.id]);
    t.lessons[0]!.approvedScriptVersionId = "script-v2";
    expect(
      (await findStaleSlidePlanVersions(client, "L1")).map((x) => (x as unknown as Row).id),
    ).toEqual([p.id]);
    const ids = await markSlidePlanVersionsStale(
      client as unknown as Prisma.TransactionClient,
      "C1",
      ["script-v1"],
    );
    expect(ids).toEqual([p.id]);
    const stale = t.plans.find((x) => x.id === p.id)!;
    expect(stale).toMatchObject({
      isStale: true,
      approvalStatus: "PENDING_REVIEW",
      approvedAt: null,
    });
    expect(stale.staleAt instanceof Date).toBe(true);
    expect(t.lessons[0]!.approvedSlidePlanVersionId).toBeNull();
    expect(t.plans.find((x) => x.id === fresh.id)!.isStale).toBe(false);
    expect(await findStaleSlidePlanVersions(client, "L1")).toEqual([]);
  });
});

describe("A2b: stale policy gates review and approval; only irreversible reasons are persisted", () => {
  async function fresh() {
    const h = seed();
    const p = (await createSlidePlanVersion(h.client, planInput())) as unknown as Row;
    return { ...h, p, items: buildPlanReviewItems(mockPlanCaseA(), script()) };
  }
  it("a lesson with no approved script blocks review and approval without flagging anything", async () => {
    const { client, t, p, items } = await fresh();
    t.lessons[0]!.approvedScriptVersionId = null;
    const e = await failure(appendReviewDecision(client, dec(p.id, items[0]!), reviewer));
    expect(e?.code).toBe("STALE_PLAN");
    expect(e?.message).toMatch(/NO_APPROVED_SCRIPT/);
    expect((await failure(recordApprovalEvaluation(client, p.id, "APPROVED")))?.code).toBe(
      "STALE_PLAN",
    );
    expect(t.decisions).toHaveLength(0);
    expect(t.plans[0]!.isStale).toBe(false); // transient: never persisted
    expect(await findStaleSlidePlanVersions(client, "L1")).toEqual([]);
    // the lesson gets its script approved again: the very same plan is reviewable again
    t.lessons[0]!.approvedScriptVersionId = "script-v1";
    expect((await appendReviewDecision(client, dec(p.id, items[0]!), reviewer)).replayed).toBe(
      false,
    );
  });
  it("a plan whose script is not approved at the moment is blocked but not flagged; it recovers", async () => {
    const { client, t, p, items } = await fresh();
    t.scripts[0]!.status = "IN_REVIEW";
    const e = await failure(appendReviewDecision(client, dec(p.id, items[0]!), reviewer));
    expect([e?.code, /SCRIPT_NOT_APPROVED/.test(e?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    expect(await findStaleSlidePlanVersions(client, "L1")).toEqual([]);
    t.scripts[0]!.status = "APPROVED";
    expect((await appendReviewDecision(client, dec(p.id, items[0]!), reviewer)).replayed).toBe(
      false,
    );
  });
  it("a superseded plan is blocked by provenance even though no flag is stored", async () => {
    const { client, t, p, items } = await fresh();
    t.lessons[0]!.approvedScriptVersionId = "script-v2";
    expect(t.plans[0]!.isStale).toBe(false);
    const e = await failure(appendReviewDecision(client, dec(p.id, items[0]!), reviewer));
    expect([e?.code, /SCRIPT_SUPERSEDED/.test(e?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    expect((await failure(recordApprovalEvaluation(client, p.id, "APPROVED")))?.code).toBe(
      "STALE_PLAN",
    );
    // ...and it is a candidate for terminal flagging, unlike the transient cases above
    expect(
      (await findStaleSlidePlanVersions(client, "L1")).map((x) => (x as unknown as Row).id),
    ).toEqual([p.id]);
  });
  it("a plan whose script version became STALE is blocked and is a flagging candidate", async () => {
    const { client, t, p, items } = await fresh();
    t.scripts[0]!.status = "STALE";
    const e = await failure(appendReviewDecision(client, dec(p.id, items[0]!), reviewer));
    expect([e?.code, /SCRIPT_STALE/.test(e?.message ?? "")]).toEqual(["STALE_PLAN", true]);
    expect(
      (await findStaleSlidePlanVersions(client, "L1")).map((x) => (x as unknown as Row).id),
    ).toEqual([p.id]);
  });
  it("replaying an already stored decision still works after the plan went stale", async () => {
    const { client, t, p, items } = await fresh();
    const input = dec(p.id, items[0]!, { clientRequestId: "same" });
    await appendReviewDecision(client, input, reviewer);
    t.lessons[0]!.approvedScriptVersionId = null;
    const again = await appendReviewDecision(client, input, reviewer);
    expect(again.replayed).toBe(true);
    expect(t.decisions).toHaveLength(1);
  });
  it("neither review nor a refused approval touches the approval state or the lesson pointer", async () => {
    const { client, t, p, items } = await fresh();
    await appendReviewDecision(client, dec(p.id, items[0]!), reviewer);
    t.lessons[0]!.approvedScriptVersionId = null;
    await failure(recordApprovalEvaluation(client, p.id, "APPROVED"));
    expect(t.plans[0]).toMatchObject({ approvalStatus: "PENDING_REVIEW", approvedAt: null });
    expect(t.lessons[0]!.approvedSlidePlanVersionId).toBeNull();
  });
  it("serialises decisions with a plan row lock taken before the plan is read", async () => {
    const { client, t, p, items } = await fresh();
    await appendReviewDecision(client, dec(p.id, items[0]!), reviewer);
    expect(t.locks).toHaveLength(1);
    const sql = (t.locks[0]![0] as string[]).join("?");
    expect(sql).toMatch(/FROM "SlidePlanVersion" WHERE "id" = \? FOR UPDATE/);
    expect(t.locks[0]![1]).toBe(p.id);
  });
  it("classifies only ordering races as retryable", () => {
    expect(isRevisionRace(p2002())).toBe(true);
    expect(
      isRevisionRace(
        new Error(
          "Invalid `create()` invocation: SlidePlanReviewDecision: revision must be 3, got 2",
        ),
      ),
    ).toBe(true);
    expect(isRevisionRace(new Error("SlidePlanReviewDecision: plan x is stale"))).toBe(false);
    expect(isRevisionRace(new Error("connection reset"))).toBe(false);
    expect(
      isRevisionRace(
        new Prisma.PrismaClientKnownRequestError("fk", { code: "P2003", clientVersion: "t" }),
      ),
    ).toBe(false);
    expect(
      isRevisionRace(new SlidePlanPersistenceError("CONFLICT", "revision must be 3, got 2")),
    ).toBe(false);
  });
  it("retries the trigger's revision error once, then succeeds; other database errors are not retried", async () => {
    const { client, t, p, items } = await fresh();
    const orig = (client as unknown as { slidePlanReviewDecision: { create: unknown } })
      .slidePlanReviewDecision;
    const realCreate = orig.create as (a: unknown) => Promise<unknown>;
    let calls = 0;
    orig.create = async (a: unknown) => {
      calls++;
      if (calls === 1) throw new Error("SlidePlanReviewDecision: revision must be 2, got 1");
      return realCreate(a);
    };
    const r = await appendReviewDecision(client, dec(p.id, items[0]!), reviewer);
    expect([calls, r.replayed, t.decisions.length]).toEqual([2, false, 1]);
    calls = 0;
    orig.create = async () => {
      calls++;
      throw new Error("connection reset");
    };
    const reset = await failure(appendReviewDecision(client, dec(p.id, items[0]!), reviewer));
    expect(reset?.message).toMatch(/connection reset/);
    expect(reset instanceof SlidePlanPersistenceError).toBe(false);
    expect(calls).toBe(1);
    calls = 0;
    orig.create = async () => {
      calls++;
      throw new Error("SlidePlanReviewDecision: revision must be 9, got 1");
    };
    expect(
      (await failure(appendReviewDecision(client, dec(p.id, items[0]!), reviewer)))?.code,
    ).toBe("CONFLICT");
    expect(calls).toBe(4);
  });
});

describe("source-level boundary", () => {
  it("the persistence module imports no lib/slides, provider, network or live-experiment code", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(
      join(__dirname, "..", "src", "modules", "lessonPlans", "slidePlanPersistence.ts"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
    expect(specs.sort()).toEqual(
      [
        "./slidePlanStalePolicy",
        "@ai-course-builder/shared",
        "@prisma/client",
        "@prisma/client",
        "zod",
      ].sort(),
    );
    expect(src).not.toMatch(/process\.env|fetch\(|node:fs|anthropic|gamma|openai|lib\/slides/i);
  });
});
