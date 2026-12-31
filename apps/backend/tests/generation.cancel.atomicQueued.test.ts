import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

/**
 * R3-4D.2 - atomic QUEUED job cancellation (terminal CANCELLED transition + customer reservation release in ONE transaction).
 *
 * EVIDENCE LEVEL: UNIT tests over tests/helpers/fake-prisma.ts. Its `$transaction` rolls back by restoring a snapshot of the whole fake
 * DB when the callback throws, so the rollback tests prove that the service puts every write inside one callback and that any error
 * surfaces as a throw - they do NOT prove PostgreSQL row locking, isolation or real rollback. Real-PostgreSQL evidence lives in
 * slidePlanProduction.postgres.integration.test.ts (PG-C1..PG-C10; written, run only on an isolated local validation).
 */
/**
 * PROVIDER SAFETY. Refuse to run unless the effective configuration cannot select a real provider (config/env.ts loads the real .env
 * when VITEST is unset). Never prints a configuration value.
 */
if (!process.env.VITEST || process.env.AI_PROVIDER === "anthropic" || (process.env.ANTHROPIC_API_KEY ?? "") !== "") {
  throw new Error("Refusing to run: this file must run under Vitest with the mock provider and no ANTHROPIC_API_KEY (see the safe Windows procedure).");
}

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});
// Any provider resolution during cancellation is a defect: make it observable and fatal.
const getAiProviderSpy = vi.fn(() => {
  throw new Error("provider must not be resolved during cancellation");
});
vi.mock("../src/providers/ai/registry", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAiProvider: getAiProviderSpy };
});

const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { cancelGenerationJob } = await import("../src/modules/generation/generation.service");

const SLIDE_PLAN = "slide_plan";

type Seed = {
  stage?: string;
  status?: string;
  estimated?: number;
  reserved?: number | null; // RESERVE amount; null = no RESERVE entry
  extraEntries?: Array<{ type: "RESERVE" | "CHARGE" | "RELEASE"; amount: number; workspaceId?: string; quoteId?: string | null }>;
  reservedBalance?: number;
  availableBalance?: number;
  quoteId?: string;
  reserveQuoteId?: string;
  noQuote?: boolean;
  courseWorkspaceId?: string;
  quoteWorkspaceId?: string;
  quoteCourseId?: string;
};

let seq = 0;
function seedJob(workspaceId: string, o: Seed = {}) {
  seq += 1;
  const estimated = o.estimated ?? 40;
  const quoteId = o.quoteId ?? `quote-${seq}`;
  const jobId = `job-${seq}`;
  const now = new Date();
  const stage = o.stage ?? SLIDE_PLAN;
  if (!o.noQuote) {
    db.generationQuotes.push({
      id: quoteId,
      workspaceId: o.quoteWorkspaceId ?? workspaceId,
      courseId: o.quoteCourseId ?? `course-${seq}`,
      stage,
      estimatedCredits: estimated,
      costDriversJson: {},
      expiresAt: new Date(now.getTime() + 3_600_000),
      createdAt: now,
    });
  }
  db.courses.push({
    id: `course-${seq}`,
    workspaceId: o.courseWorkspaceId ?? workspaceId,
    title: "atomic queued cancel",
    status: "DRAFT",
    language: "en",
    format: null,
    currentStage: null,
    description: null,
    targetAudience: null,
    estimatedLengthHours: null,
    destinationPlatform: null,
    intakeDraft: null,
    intakeCompletedAt: null,
    approvedStrategyVersionId: null,
    approvedOutlineVersionId: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  db.generationJobs.push({
    id: jobId,
    courseId: `course-${seq}`,
    userId: "user-1",
    stage,
    targetType: null,
    targetId: null,
    inputSnapshot: null,
    promptVersionId: null,
    provider: null,
    model: null,
    status: o.status ?? "QUEUED",
    attempt: 0,
    quoteId,
    idempotencyKey: `idem-${seq}`,
    errorCode: null,
    errorMessage: null,
    externalRef: null,
    claimedAt: null,
    lockedBy: null,
    actualCreditsUsed: null,
    startedAt: null,
    completedAt: null,
    createdAt: now,
  } as never);
  const reserved = o.reserved === undefined ? estimated : o.reserved;
  if (reserved !== null) {
    db.creditLedgerEntries.push({
      id: `le-r-${seq}`,
      workspaceId,
      type: "RESERVE",
      amount: reserved,
      currencyEquivalent: null,
      jobId,
      quoteId: o.reserveQuoteId ?? quoteId,
      expiresAt: null,
      metadataJson: null,
      createdAt: now,
    });
  }
  (o.extraEntries ?? []).forEach((e, i) =>
    db.creditLedgerEntries.push({
      id: `le-x-${seq}-${i}`,
      workspaceId: e.workspaceId ?? workspaceId,
      type: e.type,
      amount: e.amount,
      currencyEquivalent: null,
      jobId,
      quoteId: e.quoteId === undefined ? quoteId : e.quoteId,
      expiresAt: null,
      metadataJson: null,
      createdAt: now,
    }),
  );
  if (!db.workspaceCreditBalances.some((b) => b.workspaceId === workspaceId)) {
    db.workspaceCreditBalances.push({
      workspaceId,
      availableCredits: o.availableBalance ?? 1000,
      reservedCredits: o.reservedBalance ?? estimated,
      updatedAt: now,
    });
  }
  return { jobId, quoteId };
}

const job = (id: string) => db.generationJobs.find((j) => j.id === id)!;
const bal = (ws: string) => db.workspaceCreditBalances.find((b) => b.workspaceId === ws)!;
const entries = (id: string, type?: string) => db.creditLedgerEntries.filter((e) => e.jobId === id && (!type || e.type === type));
const snapshot = () => structuredClone({ jobs: db.generationJobs, ledger: db.creditLedgerEntries, bal: db.workspaceCreditBalances });
const fail = async (p: Promise<unknown>): Promise<{ status?: number; message: string; errorCode?: unknown; name: string }> => {
  try {
    await p;
  } catch (e) {
    const err = e as { status?: number; message: string; errorCode?: unknown; name: string };
    return err;
  }
  throw new Error("expected rejection");
};

describe("R3-4D.2 atomic QUEUED cancellation (unit, fake-prisma; see header for evidence limits)", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetFakeDb();
    getAiProviderSpy.mockClear();
    errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The refused cancellation must leave the WHOLE state as it was: the full snapshot, the job QUEUED, and exactly the RELEASE and CHARGE entries
  // the job had BEFORE the call (none for most cases; the pre-existing one of case 12b), compared by content so none was added, removed or changed.
  const expectUntouched = (before: ReturnType<typeof snapshot>, jobId: string) => {
    expect(snapshot()).toEqual(before);
    expect(job(jobId).status).toBe("QUEUED");
    for (const type of ["RELEASE", "CHARGE"] as const) {
      expect(entries(jobId, type)).toEqual(before.ledger.filter((e) => e.jobId === jobId && e.type === type));
    }
  };

  it("1: successful atomic cancel - CANCELLED, one RELEASE, balance moved, wire response unchanged in shape", async () => {
    const { jobId } = seedJob("ws-1");
    const out = await cancelGenerationJob("ws-1", jobId);
    expect(out.id).toBe(jobId);
    expect(out.status).toBe("cancelled");
    expect(job(jobId).status).toBe("CANCELLED");
    expect(job(jobId).completedAt).not.toBeNull();
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(bal("ws-1")).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
  });

  it("2: the RELEASE is the exact full validated reservation and the only ledger addition (no CHARGE)", async () => {
    const { jobId, quoteId } = seedJob("ws-2", { estimated: 73, availableBalance: 500, reservedBalance: 100 });
    await cancelGenerationJob("ws-2", jobId);
    const release = entries(jobId, "RELEASE")[0];
    expect(release).toMatchObject({ amount: 73, workspaceId: "ws-2", quoteId, jobId });
    expect(entries(jobId)).toHaveLength(2);
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(bal("ws-2")).toMatchObject({ availableCredits: 573, reservedCredits: 27 });
  });

  it("3: duplicate cancel - second call is the existing 409 and releases nothing more", async () => {
    const { jobId } = seedJob("ws-3");
    await cancelGenerationJob("ws-3", jobId);
    const after = snapshot();
    const e = await fail(cancelGenerationJob("ws-3", jobId));
    expect(e.status).toBe(409);
    expect(e.message).toBe("Job has already finished and cannot be cancelled");
    expect(snapshot()).toEqual(after);
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
  });

  it("4: already RUNNING (non-slide-plan stage) - existing 409, reservation intact, no release (R3-4D.5.C: slide_plan RUNNING is now cancellable; see generation.cancel.runningSlidePlan.test.ts)", async () => {
    const { jobId } = seedJob("ws-4", { status: "RUNNING", stage: "script" });
    const before = snapshot();
    const e = await fail(cancelGenerationJob("ws-4", jobId));
    expect(e.status).toBe(409);
    expect(e.message).toBe("Job is already running and cannot be cancelled in Task 3A");
    expect(snapshot()).toEqual(before);
  });

  it("4b: (R3-4D.5.C, Q8) a slide-plan claim commits AFTER the ownership read and BEFORE the QUEUED fence - the fence matches zero rows, ONE fresh read sees RUNNING, ONE fenced RUNNING cancel succeeds: CANCELLED, one RELEASE, no charge", async () => {
    const { jobId } = seedJob("ws-4b");
    const before = snapshot();
    const claim = { status: "RUNNING", lockedBy: "worker-4b", claimedAt: new Date(Date.now() - 1_000), startedAt: new Date(Date.now() - 1_000) };
    // Observation only: the status every findUnique returned, and the count every fenced updateMany returned (the real fake implementations still run).
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob) as (a: unknown) => Promise<{ status: string } | null>;
    const seenStatuses: Array<string | undefined> = [];
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (a: unknown) => {
      const r = await realFind(a);
      seenStatuses.push(r?.status);
      return r;
    }) as never);
    const realFence = prisma.generationJob.updateMany.bind(prisma.generationJob) as (a: unknown) => Promise<{ count: number }>;
    const fenceCounts: number[] = [];
    vi.spyOn(prisma.generationJob, "updateMany").mockImplementation((async (a: unknown) => {
      const r = await realFence(a);
      fenceCounts.push(r.count);
      return r;
    }) as never);
    // The independent claim must commit OUTSIDE the cancellation transaction's rollback boundary: the fake `$transaction` snapshots the whole database when it
    // is entered and restores it when the callback throws, so a write made INSIDE the callback would be undone together with the cancellation's own. The
    // ownership read (getOwnedJob) has already completed when `$transaction` is called and the snapshot is taken AFTER this interception, so the claim is part
    // of the pre-transaction durable state - exactly like a claim committed by another session between the read and the transaction.
    const realTx = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(((...a: unknown[]) => {
      expect(job(jobId).status).toBe("QUEUED"); // the cancellation's ownership read saw (and still sees) QUEUED
      Object.assign(job(jobId), claim);
      return realTx(...a);
    }) as never);

    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([] as never); // the RUNNING cancel's attempt read: no provider attempt exists

    const out = await cancelGenerationJob("ws-4b", jobId);

    expect(seenStatuses).toEqual(["QUEUED", "RUNNING", "CANCELLED"]); // initial read, the single fresh read, the final reload
    expect(fenceCounts).toEqual([0, 1]); // the QUEUED fence missed; the fenced RUNNING cancel matched exactly one row
    expect(out.status).toBe("cancelled");
    expect(job(jobId)).toMatchObject({ status: "CANCELLED", lockedBy: "worker-4b" });
    expect(job(jobId).completedAt).not.toBeNull();
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(bal("ws-4b")).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
    expect(snapshot().ledger.length).toBe(before.ledger.length + 1);
    expect(getAiProviderSpy).not.toHaveBeenCalled();
    expect(job(jobId).actualCreditsUsed).toBeNull();
    expect(job(jobId).externalRef).toBeNull();
  });

  /** Observation only (the real fake implementations still run): statuses returned by every generationJob.findUnique (eligibility read = first, fresh read = later ones) and counts of every fenced updateMany. */
  function observeFence() {
    const realFind = prisma.generationJob.findUnique.bind(prisma.generationJob) as (a: unknown) => Promise<{ status: string } | null>;
    const seen: Array<string | undefined> = [];
    vi.spyOn(prisma.generationJob, "findUnique").mockImplementation((async (a: unknown) => { const r = await realFind(a); seen.push(r?.status); return r; }) as never);
    const realFence = prisma.generationJob.updateMany.bind(prisma.generationJob) as (a: unknown) => Promise<{ count: number }>;
    const fenceCounts: number[] = [];
    vi.spyOn(prisma.generationJob, "updateMany").mockImplementation((async (a: unknown) => { const r = await realFence(a); fenceCounts.push(r.count); return r; }) as never);
    return { seen, fenceCounts };
  }

  it("4c: (R3-4D.5.C) a NON-slide-plan QUEUED job claimed between the read and the fence keeps the historical 409 'running' and is untouched", async () => {
    const { jobId } = seedJob("ws-4c", { stage: "script" });
    const before = snapshot();
    const claim = { status: "RUNNING", lockedBy: "worker-4c", claimedAt: new Date(Date.now() - 1_000), startedAt: new Date(Date.now() - 1_000) };
    const obs = observeFence();
    const realTx = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const txSpy = vi.spyOn(prisma, "$transaction").mockImplementationOnce(((...a: unknown[]) => { Object.assign(job(jobId), claim); return realTx(...a); }) as never);
    const rawSpy = vi.spyOn(prisma, "$queryRaw").mockResolvedValue([] as never);
    const e = await fail(cancelGenerationJob("ws-4c", jobId));
    expect(obs.seen).toEqual(["QUEUED", "RUNNING"]); // ONE initial eligibility read + exactly ONE fresh read (no hydration read on the refusal path)
    expect(obs.fenceCounts).toEqual([0]); // exactly one QUEUED fence, which missed; no RUNNING fence
    expect(txSpy).toHaveBeenCalledTimes(1); // no RUNNING cancellation transaction for a non-slide-plan stage
    expect(rawSpy).not.toHaveBeenCalled();
    expect(e.status).toBe(409);
    expect(e.message).toBe("Job is already running and cannot be cancelled in Task 3A");
    expect(job(jobId)).toMatchObject({ status: "RUNNING", lockedBy: "worker-4c", completedAt: null });
    expect(snapshot().ledger).toEqual(before.ledger);
  });

  it("4d: (R3-4D.5.C) a QUEUED fence miss whose fresh read is terminal is the 409 'finished'; there is exactly one fresh read and no RUNNING attempt", async () => {
    const { jobId } = seedJob("ws-4d");
    const before = snapshot();
    const obs = observeFence();
    const realTx = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const txSpy = vi.spyOn(prisma, "$transaction").mockImplementationOnce(((...a: unknown[]) => { Object.assign(job(jobId), { status: "SUCCEEDED", completedAt: new Date() }); return realTx(...a); }) as never);
    const rawSpy = vi.spyOn(prisma, "$queryRaw").mockResolvedValue([] as never);
    const e = await fail(cancelGenerationJob("ws-4d", jobId));
    expect(obs.seen).toEqual(["QUEUED", "SUCCEEDED"]); // ONE initial eligibility read + exactly ONE fresh read
    expect(obs.fenceCounts).toEqual([0]); // one QUEUED fence (missed); no RUNNING fence
    expect(txSpy).toHaveBeenCalledTimes(1); // no RUNNING cancellation transaction
    expect(e.status).toBe(409);
    expect(e.message).toBe("Job has already finished and cannot be cancelled");
    expect(rawSpy).not.toHaveBeenCalled();
    expect(snapshot().ledger).toEqual(before.ledger);
    expect(job(jobId).status).toBe("SUCCEEDED");
  });

  it.each(["SUCCEEDED", "FAILED", "CANCELLED"])("5: already terminal (%s) - existing 409, nothing changes", async (status) => {
    const { jobId } = seedJob("ws-5", { status });
    const before = snapshot();
    const e = await fail(cancelGenerationJob("ws-5", jobId));
    expect(e.status).toBe(409);
    expect(e.message).toBe("Job has already finished and cannot be cancelled");
    expect(snapshot()).toEqual(before);
  });

  it("6: unauthorized - another workspace and a missing job are the existing 404; nothing changes", async () => {
    const { jobId } = seedJob("ws-6");
    const before = snapshot();
    expect((await fail(cancelGenerationJob("ws-other", jobId))).status).toBe(404);
    expect((await fail(cancelGenerationJob("ws-6", "no-such-job"))).status).toBe(404);
    expect(snapshot()).toEqual(before);
  });

  describe("financial validation refusals (slide_plan): 409 'could not be verified', whole transaction rolled back", () => {
    const cases: Array<[string, (ws: string) => Seed]> = [
      ["7a: missing quote", () => ({ noQuote: true })],
      ["7b: quote course mismatch", () => ({ quoteCourseId: "some-other-course" })],
      ["8: missing RESERVE", () => ({ reserved: null })],
      ["9: duplicate RESERVE", () => ({ extraEntries: [{ type: "RESERVE", amount: 40 }] })],
      ["10: RESERVE amount differs from quote", () => ({ reserved: 39 })],
      ["10b: RESERVE quote differs", () => ({ reserveQuoteId: "other-quote" })],
      ["11a: ledger entry in a foreign workspace", () => ({ extraEntries: [{ type: "RESERVE", amount: 40, workspaceId: "ws-foreign" }] })],
      ["11b: quote belongs to a different workspace than the course", () => ({ quoteWorkspaceId: "ws-foreign" })],
      ["12a: existing CHARGE", () => ({ extraEntries: [{ type: "CHARGE", amount: 10 }] })],
      ["12b: existing RELEASE", () => ({ extraEntries: [{ type: "RELEASE", amount: 40 }] })],
      ["13: insufficient reserved balance", () => ({ reservedBalance: 39 })],
    ];
    it.each(cases)("%s", async (_name, seed) => {
      const { jobId } = seedJob("ws-7", seed("ws-7"));
      const before = snapshot();
      const e = await fail(cancelGenerationJob("ws-7", jobId));
      expect(e.status).toBe(409);
      expect(e.message).toMatch(/could not be verified/);
      expect(e.errorCode).toBeUndefined();
      expectUntouched(before, jobId);
      // sanitized diagnostic only: ids + fixed reason, no amounts / balances / ledger content
      const call = errSpy.mock.calls.find((c) => String(c[0]).includes("QUEUED cancellation refused"));
      expect(call).toBeDefined();
      expect(Object.keys(call![1] as object).sort()).toEqual(["jobId", "reason", "stage"]);
    });
  });

  describe("14: rollback at every write boundary (fake snapshot rollback)", () => {
    it("failure of the fenced job transition", async () => {
      const { jobId } = seedJob("ws-14a");
      const before = snapshot();
      vi.spyOn(prisma.generationJob, "updateMany").mockRejectedValueOnce(new Error("transition failed"));
      await expect(cancelGenerationJob("ws-14a", jobId)).rejects.toThrow("transition failed");
      expectUntouched(before, jobId);
    });
    it("failure at the RELEASE insert (terminal write already applied) rolls the terminal write back", async () => {
      const { jobId } = seedJob("ws-14b");
      const before = snapshot();
      vi.spyOn(prisma.creditLedgerEntry, "create").mockRejectedValueOnce(new Error("insert failed"));
      await expect(cancelGenerationJob("ws-14b", jobId)).rejects.toThrow("insert failed");
      expectUntouched(before, jobId);
    });
    it("failure of the guarded balance update (terminal write and RELEASE already applied) rolls both back", async () => {
      const { jobId } = seedJob("ws-14c");
      const before = snapshot();
      vi.spyOn(prisma.workspaceCreditBalance, "updateMany").mockRejectedValueOnce(new Error("balance failed"));
      await expect(cancelGenerationJob("ws-14c", jobId)).rejects.toThrow("balance failed");
      expectUntouched(before, jobId);
    });
    it("failure after all writes, before commit, rolls everything back", async () => {
      const { jobId } = seedJob("ws-14d");
      const before = snapshot();
      const orig = prisma.$transaction.bind(prisma);
      vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (cb: never) =>
        orig((async (tx: never) => {
          await (cb as (t: unknown) => Promise<unknown>)(tx);
          throw new Error("failed before commit");
        }) as never)) as never);
      await expect(cancelGenerationJob("ws-14d", jobId)).rejects.toThrow("failed before commit");
      expectUntouched(before, jobId);
    });
    it("no automatic retry: a failed attempt performs exactly one transaction", async () => {
      const { jobId } = seedJob("ws-14e");
      const txSpy = vi.spyOn(prisma, "$transaction");
      vi.spyOn(prisma.creditLedgerEntry, "create").mockRejectedValueOnce(new Error("insert failed"));
      await expect(cancelGenerationJob("ws-14e", jobId)).rejects.toThrow();
      expect(txSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("15: lost commit acknowledgement - the commit happened; a repeat cancel is the 409 and cannot release again", async () => {
    const { jobId } = seedJob("ws-15");
    const orig = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (cb: never) => {
      await orig(cb);
      throw new Error("connection lost after commit");
    }) as never);
    await expect(cancelGenerationJob("ws-15", jobId)).rejects.toThrow("connection lost after commit");
    expect(job(jobId).status).toBe("CANCELLED");
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    const e = await fail(cancelGenerationJob("ws-15", jobId));
    expect(e.status).toBe(409);
    expect(entries(jobId, "RELEASE")).toHaveLength(1);
    expect(bal("ws-15")).toMatchObject({ availableCredits: 1040, reservedCredits: 0 });
  });

  describe("16: legacy non-slide-plan stages keep their historical semantics", () => {
    it("releases the first RESERVE entry's amount atomically", async () => {
      const { jobId } = seedJob("ws-16a", { stage: "script", estimated: 25, reserved: 25, reservedBalance: 25 });
      const out = await cancelGenerationJob("ws-16a", jobId);
      expect(out.status).toBe("cancelled");
      expect(entries(jobId, "RELEASE")).toHaveLength(1);
      expect(bal("ws-16a")).toMatchObject({ availableCredits: 1025, reservedCredits: 0 });
    });
    it("zero-credit job (no RESERVE entry): cancels with no release and no balance change", async () => {
      const { jobId } = seedJob("ws-16b", { stage: "script", reserved: null, reservedBalance: 0 });
      const out = await cancelGenerationJob("ws-16b", jobId);
      expect(out.status).toBe("cancelled");
      expect(entries(jobId)).toHaveLength(0);
      expect(bal("ws-16b")).toMatchObject({ availableCredits: 1000, reservedCredits: 0 });
    });
    it("a missing quote does not block a non-slide-plan cancellation (historical)", async () => {
      const { jobId } = seedJob("ws-16c", { stage: "script", noQuote: true, estimated: 10, reserved: 10, reservedBalance: 10 });
      expect((await cancelGenerationJob("ws-16c", jobId)).status).toBe("cancelled");
      expect(entries(jobId, "RELEASE")).toHaveLength(1);
    });
    it("failure at the release rolls the legacy terminal write back too (now atomic)", async () => {
      const { jobId } = seedJob("ws-16d", { stage: "script", estimated: 25, reserved: 25, reservedBalance: 25 });
      const before = snapshot();
      vi.spyOn(prisma.workspaceCreditBalance, "update").mockRejectedValueOnce(new Error("balance failed"));
      await expect(cancelGenerationJob("ws-16d", jobId)).rejects.toThrow("balance failed");
      expectUntouched(before, jobId);
    });
  });

  it("17: no provider resolution, attempt, call, publication, requeue or charge", async () => {
    const { jobId } = seedJob("ws-17");
    await cancelGenerationJob("ws-17", jobId);
    expect(getAiProviderSpy).not.toHaveBeenCalled();
    const j = job(jobId);
    expect(j.status).toBe("CANCELLED");
    expect(j.attempt).toBe(0);
    expect(j.provider).toBeNull();
    expect(j.externalRef).toBeNull();
    expect(j.actualCreditsUsed).toBeNull();
    expect(j.claimedAt).toBeNull();
    expect(entries(jobId, "CHARGE")).toHaveLength(0);
    expect(db.generationJobs.filter((x) => x.status === "QUEUED")).toHaveLength(0);
  });

  it("18: a second job sharing the workspace balance is untouched; only this job's reservation is released", async () => {
    const a = seedJob("ws-18", { estimated: 40, reservedBalance: 100 });
    const b = seedJob("ws-18", { estimated: 60 });
    await cancelGenerationJob("ws-18", a.jobId);
    expect(job(b.jobId).status).toBe("QUEUED");
    expect(entries(b.jobId, "RELEASE")).toHaveLength(0);
    expect(bal("ws-18")).toMatchObject({ availableCredits: 1040, reservedCredits: 60 });
  });
});
