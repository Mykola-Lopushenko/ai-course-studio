import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const gate = await import("../src/modules/generation/briefAnalysisGate");
const own = await import("../src/modules/generation/briefAnalysisOwnership");
const exec = await import("../src/modules/generation/briefAnalysisExecution");
const pub = await import("../src/modules/generation/briefAnalysisPublication");
const cons = await import("../src/modules/generation/completionConsistency");
const { assessUsageEvidence } = await import("../src/modules/generation/briefAnalysisCheckpoint");
const { mockAiProvider } = await import("../src/providers/ai/mockProvider");
const worker = await import("../src/modules/generation/generation.worker");
const fake = await import("./helpers/fake-prisma");
const { projectLiveIntake } = await import("@ai-course-builder/shared");

/**
 * UX-3C.5A.4A.P2.2 unit tests (deterministic; fake / stubbed collaborators; PREPARED, NOT RUN by the implementer). They prove the ORDER and the decisions of the managed
 * execution path, the pure rules (episodes, backoff, synthetic usage, gate) and source-level invariants. Everything that needs real locks, real constraints or real
 * transaction outcomes is covered by briefAnalysisP22.postgres.integration.test.ts.
 */

const OUTPUT = { recommendations: [], clarificationQuestions: [] };

interface Harness {
  deps: import("../src/modules/generation/briefAnalysisExecution").ManagedRunDeps;
  job: import("@prisma/client").GenerationJob;
  calls: { generate: number; persist: number; jobUpdates: Array<Record<string, unknown>>; ledgerCreates: number; sleeps: number[] };
}

function harness(
  o: {
    jobRow?: Record<string, unknown> | null;
    persist?: (db: unknown, input: unknown) => Promise<unknown>;
    generate?: () => Promise<unknown>;
    provider?: { name: string };
  } = {},
): Harness {
  const calls = { generate: 0, persist: 0, jobUpdates: [] as Array<Record<string, unknown>>, ledgerCreates: 0, sleeps: [] as number[] };
  const lockedBy = `bacp1:w:${randomUUID()}`;
  const claimedAt = new Date(2_000_000);
  const base = { id: "job-1", courseId: "course-1", stage: "brief_analysis", status: "RUNNING", lockedBy, claimedAt, startedAt: claimedAt, quoteId: "quote-1", inputSnapshot: { stageInput: { basisBriefVersionId: "b1" } } };
  const jobRow = o.jobRow === null ? null : { ...base, ...(o.jobRow ?? {}) };
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("set_config")) return [];
      if (text.includes('FROM "GenerationJob"')) return jobRow ? [jobRow] : [];
      if (text.includes('FROM "BriefAnalysisResultCheckpoint"')) return [];
      throw new Error(`unexpected raw statement: ${text.slice(0, 60)}`);
    },
    briefAnalysisResultCheckpoint: { findUnique: async () => null, update: async () => ({}) },
    creditLedgerEntry: {
      count: async () => 0,
      findFirst: async () => ({ amount: 5 }),
      create: async () => {
        calls.ledgerCreates += 1;
        return {};
      },
    },
    generationQuote: { findUnique: async () => ({ id: "quote-1", workspaceId: "ws-1", estimatedCredits: 5 }) },
    workspaceCreditBalance: { updateMany: async () => ({ count: 1 }) },
    generationJob: {
      update: async (a: { data: Record<string, unknown> }) => {
        calls.jobUpdates.push(a.data);
        return {};
      },
    },
  };
  const provider = {
    name: o.provider?.name ?? "mock-ai-provider",
    supportsCancellation: false,
    isAvailable: async () => true,
    generate: o.generate ?? (async () => {
      calls.generate += 1;
      return { output: OUTPUT, actualCreditsUsed: 3 };
    }),
  };
  const db = {
    $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
    generationJob: { findUnique: async () => ({ ...jobRow, provider: "mock", model: "m" }) },
    generationQuote: { findUnique: async () => ({ id: "quote-1", workspaceId: "ws-1", estimatedCredits: 5 }) },
  };
  const persist =
    o.persist ??
    (async () => {
      calls.persist += 1;
      return { kind: "UNRESOLVED_COMMIT_OUTCOME", resolutionAttempts: 3, lastErrorCode: "X" };
    });
  const deps = {
    db,
    getProvider: () => provider,
    sleep: async (ms: number) => {
      calls.sleeps.push(ms);
    },
    persist: async (...a: unknown[]) => {
      calls.persist += o.persist ? 1 : 0;
      return (persist as (...x: unknown[]) => Promise<unknown>)(...a);
    },
    now: () => new Date(),
  } as unknown as Harness["deps"];
  const job = { ...base, ...(o.jobRow ?? {}), provider: "mock", model: "m", attempt: 1 } as unknown as Harness["job"];
  return { deps, job, calls };
}

beforeEach(() => {
  own.resetEnteredEpisodesForTests();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  gate.resetBriefAnalysisCheckpointExecutionGateForTests();
  vi.restoreAllMocks();
});

describe("activation gate", () => {
  it("is false by default and the exported constant is false", () => {
    expect(gate.BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY).toBe(false);
    expect(gate.isBriefAnalysisCheckpointExecutionReady()).toBe(false);
  });
  it("the test-only setter opens and the reset closes it", () => {
    gate.setBriefAnalysisCheckpointExecutionReadyForTests(true);
    expect(gate.isBriefAnalysisCheckpointExecutionReady()).toBe(true);
    gate.resetBriefAnalysisCheckpointExecutionGateForTests();
    expect(gate.isBriefAnalysisCheckpointExecutionReady()).toBe(false);
  });
  it("the setter refuses to run outside the test environment", () => {
    const prev = process.env.NODE_ENV;
    try {
      vi.stubEnv("NODE_ENV", "production");
      expect(() => gate.setBriefAnalysisCheckpointExecutionReadyForTests(true)).toThrow();
    } finally {
      vi.unstubAllEnvs();
      expect(process.env.NODE_ENV).toBe(prev);
    }
    expect(gate.isBriefAnalysisCheckpointExecutionReady()).toBe(false);
  });
  it("source: the gate reads no environment variable except to RESTRICT the test setter, and production code never imports the setter", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "generation", "briefAnalysisGate.ts"), "utf8");
    const envReads = [...src.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]);
    expect(new Set(envReads)).toEqual(new Set(["NODE_ENV"]));
    for (const f of ["generation.worker.ts", "generation.service.ts", "briefAnalysisExecution.ts", "briefAnalysisRecovery.ts", "briefAnalysisPublication.ts"]) {
      const s = readFileSync(join(__dirname, "..", "src", "modules", "generation", f), "utf8");
      expect(s).not.toMatch(/setBriefAnalysisCheckpointExecutionReadyForTests/);
    }
  });
});

describe("ownership episodes", () => {
  it("lockedBy is unique per episode, prefixed, bounded and recognised as an episode owner", () => {
    const a = own.newEpisodeLockedBy("worker-1");
    const b = own.newEpisodeLockedBy("worker-1");
    expect(a).not.toBe(b);
    expect(a.startsWith(own.EPISODE_LOCKED_BY_PREFIX)).toBe(true);
    expect(own.isEpisodeOwner(a)).toBe(true);
    expect(own.isEpisodeOwner("worker-1")).toBe(false);
    expect(own.isEpisodeOwner(null)).toBe(false);
    expect(own.newEpisodeLockedBy("x".repeat(500)).length).toBeLessThanOrEqual(256);
  });
  it("claimedAt: the first claim is `now`; every later claim is STRICTLY later, even in the same millisecond or with a clock that went backwards", () => {
    const now = new Date(10_000);
    expect(own.nextEpisodeClaimedAt(null, now)).toEqual(now);
    expect(own.nextEpisodeClaimedAt(new Date(5_000), now)).toEqual(now);
    expect(own.nextEpisodeClaimedAt(new Date(10_000), now).getTime()).toBe(10_001);
    expect(own.nextEpisodeClaimedAt(new Date(20_000), now).getTime()).toBe(20_001);
  });
  it("first episode = startedAt equals claimedAt; a reclaim keeps the first startedAt and never matches", () => {
    expect(own.isFirstEpisode({ startedAt: new Date(5), claimedAt: new Date(5) })).toBe(true);
    expect(own.isFirstEpisode({ startedAt: new Date(5), claimedAt: new Date(6) })).toBe(false);
    expect(own.isFirstEpisode({ startedAt: null, claimedAt: new Date(6) })).toBe(false);
  });
  it.each<[string, { lockedBy: string | null; startedAt: Date | null }, boolean, boolean, string]>([
    ["never started, gate closed -> legacy", { lockedBy: null, startedAt: null }, false, false, "LEGACY"],
    ["never started, gate open -> managed first", { lockedBy: null, startedAt: null }, false, true, "MANAGED_FIRST"],
    ["episode owner, gate closed -> managed reclaim (never legacy)", { lockedBy: "bacp1:w:u", startedAt: new Date(1) }, false, false, "MANAGED_RECLAIM"],
    ["existing checkpoint, gate closed -> managed reclaim (never legacy)", { lockedBy: "worker-1", startedAt: new Date(1) }, true, false, "MANAGED_RECLAIM"],
    ["existing checkpoint, gate open -> managed reclaim", { lockedBy: null, startedAt: null }, true, true, "MANAGED_RECLAIM"],
    ["legacy started job, gate open -> legacy", { lockedBy: "worker-1", startedAt: new Date(1) }, false, true, "LEGACY"],
  ])("claim decision: %s", (_n, job, hasCp, ready, expected) => {
    expect(own.decideBriefAnalysisClaim(job, hasCp, ready)).toBe(expected);
  });
  it("an ownership episode can enter the managed path at most once", () => {
    const j = { id: "j", lockedBy: "bacp1:w:u", claimedAt: new Date(1) };
    expect(own.enterEpisodeOnce(j)).toBe(true);
    expect(own.enterEpisodeOnce(j)).toBe(false);
    expect(own.enterEpisodeOnce({ ...j, claimedAt: new Date(2) })).toBe(true);
  });
});

describe("mock-only synthetic usage evidence", () => {
  const fakeSameName = { name: mockAiProvider.name, supportsCancellation: false, isAvailable: async () => true, generate: async () => ({ output: {}, actualCreditsUsed: 1 }) };
  it("identity, not a name, decides: only the actual mock provider instance", () => {
    expect(exec.isActualMockProvider(mockAiProvider)).toBe(true);
    expect(exec.isActualMockProvider(fakeSameName)).toBe(false);
  });
  it("the mock gets synthetic, publishable usage; the evidence is marked synthetic and names the invoked provider", () => {
    for (const credits of [0, 1, 7]) {
      const usage = exec.resolveCheckpointUsage(mockAiProvider, { actualCreditsUsed: credits, usageMetadata: undefined }, "mock-model") as Record<string, unknown>;
      expect(usage).toMatchObject({ synthetic: true, syntheticProvider: mockAiProvider.name, model: "mock-model" });
      expect(assessUsageEvidence(credits, usage)).toMatchObject({ publicationEligible: true, status: credits === 0 ? "VERIFIED_ZERO" : "COMPLETE" });
    }
  });
  it("a real (non-mock) provider NEVER receives synthetic evidence: missing usage stays missing, supplied usage passes through verbatim", () => {
    expect(exec.resolveCheckpointUsage(fakeSameName, { actualCreditsUsed: 5, usageMetadata: undefined }, "m")).toBeUndefined();
    const real = { model: "claude", inputTokens: 10, outputTokens: 4 };
    expect(exec.resolveCheckpointUsage(fakeSameName, { actualCreditsUsed: 5, usageMetadata: real }, "m")).toBe(real);
    expect(assessUsageEvidence(5, undefined)).toMatchObject({ status: "MISSING", publicationEligible: false });
  });
  it("the mock's own supplied usage is never replaced", () => {
    const own1 = { model: "m", inputTokens: 1, outputTokens: 1 };
    expect(exec.resolveCheckpointUsage(mockAiProvider, { actualCreditsUsed: 1, usageMetadata: own1 }, "m")).toBe(own1);
  });
});

describe("publication timing rules", () => {
  it("inter-episode backoff: 30 s doubling, capped at 30 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20, 1000].map(pub.interEpisodeBackoffSeconds)).toEqual([30, 60, 120, 240, 480, 960, 1800, 1800, 1800]);
    expect(pub.interEpisodeBackoffSeconds(0)).toBe(30);
  });
  it("intra-episode delays are 2 s then 4 s", () => {
    expect([1, 2].map(pub.intraEpisodeDelayMs)).toEqual([2000, 4000]);
  });
});

describe("persistence retries", () => {
  const transient = { kind: "TRANSIENT_DB_FAILURE", errorCode: "P1001" };
  const created = { kind: "CREATED", resolution: "NONE", resultSha256: "a".repeat(64), usageEvidence: "COMPLETE", publicationEligible: true };
  it("retries ONLY after a confirmed rollback, at most three additional times, with the provider untouched", async () => {
    const h = harness({ persist: async () => transient });
    const r = await exec.persistWithBoundedRetries(h.deps, {} as never);
    expect(r.outcome).toEqual(transient);
    expect(r.rollbackRetries).toBe(3);
    expect(h.calls.persist).toBe(4);
    expect(h.calls.generate).toBe(0);
    expect(h.calls.sleeps).toHaveLength(3);
  });
  it("a transient failure followed by success stops retrying", async () => {
    let n = 0;
    const h = harness({ persist: async () => (++n < 3 ? transient : created) });
    expect((await exec.persistWithBoundedRetries(h.deps, {} as never)).outcome).toEqual(created);
    expect(h.calls.persist).toBe(3);
  });
  it("an ambiguous (unresolved) outcome is never retried here: the resolution budget is not reset", async () => {
    const unresolved = { kind: "UNRESOLVED_COMMIT_OUTCOME", resolutionAttempts: 3, lastErrorCode: "X" };
    const h = harness({ persist: async () => unresolved });
    const r = await exec.persistWithBoundedRetries(h.deps, {} as never);
    expect(r.outcome).toEqual(unresolved);
    expect(h.calls.persist).toBe(1);
    expect(r.rollbackRetries).toBe(0);
  });
  it("a deterministic outcome is returned at once", async () => {
    const lost = { kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" };
    const h = harness({ persist: async () => lost });
    expect((await exec.persistWithBoundedRetries(h.deps, {} as never)).outcome).toEqual(lost);
    expect(h.calls.persist).toBe(1);
  });
});

describe("managed run decisions", () => {
  it("first episode, no checkpoint: the provider runs EXACTLY once; an unresolved persistence outcome preserves everything (no write, no release)", async () => {
    const h = harness();
    const r = await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps);
    expect(r).toEqual({ kind: "UNRESOLVED", reason: "CHECKPOINT_COMMIT_OUTCOME_UNKNOWN" });
    expect(h.calls.generate).toBe(1);
    expect(h.calls.persist).toBe(1);
    expect(h.calls.jobUpdates).toEqual([]);
    expect(h.calls.ledgerCreates).toBe(0);
  });
  it("exhausted rollback retries are DEFERRED, never a failure: no job write, no release, and the provider is not called again", async () => {
    const h = harness({ persist: async () => ({ kind: "TRANSIENT_DB_FAILURE", errorCode: "P1001" }) });
    expect(await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps)).toEqual({ kind: "DEFERRED", reason: "PERSISTENCE_RETRIES_EXHAUSTED" });
    expect(h.calls.generate).toBe(1);
    expect(h.calls.jobUpdates).toEqual([]);
    expect(h.calls.ledgerCreates).toBe(0);
  });
  it("the same ownership episode cannot run twice: the duplicate entry never reaches the provider", async () => {
    const h = harness();
    await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps);
    expect(await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps)).toEqual({ kind: "DUPLICATE_ENTRY" });
    expect(h.calls.generate).toBe(1);
  });
  it("a RECLAIM without its checkpoint never executes the provider: WORKER_ABANDONED, exactly one release, no charge", async () => {
    const h = harness({ jobRow: { startedAt: new Date(1_000_000) } }); // startedAt != claimedAt
    const r = await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps);
    expect(r).toEqual({ kind: "TERMINAL_FAILED", errorCode: "WORKER_ABANDONED" });
    expect(h.calls.generate).toBe(0);
    expect(h.calls.ledgerCreates).toBe(1);
    expect(h.calls.jobUpdates).toEqual([expect.objectContaining({ status: "FAILED", errorCode: "WORKER_ABANDONED" })]);
  });
  it("ownership loss (another episode holds the job) ends the run with no provider call and no write", async () => {
    const h = harness({ jobRow: { lockedBy: "bacp1:other:uuid" } });
    h.job.lockedBy = `bacp1:w:${randomUUID()}`;
    const r = await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps);
    expect(r).toEqual({ kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" });
    expect(h.calls.generate).toBe(0);
    expect(h.calls.jobUpdates).toEqual([]);
  });
  it("a conflicting / corrupt / terminal persistence outcome goes to operator resolution with NO release and NO job write", async () => {
    for (const kind of ["CONFLICT", "CORRUPT_EXISTING", "UNSUPPORTED_SCHEMA_VERSION", "INPUT_PROVENANCE_MISMATCH", "EXISTING_TERMINAL"]) {
      const h = harness({ persist: async () => ({ kind }) });
      expect(await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps)).toEqual({ kind: "OPERATOR_RESOLUTION", reason: kind });
      expect(h.calls.jobUpdates).toEqual([]);
      expect(h.calls.ledgerCreates).toBe(0);
    }
  });
  it("a permanently invalid result fails the job FAILED_VALIDATION with one release and no checkpoint expected", async () => {
    const h = harness({ persist: async () => ({ kind: "INVALID_INPUT", code: "RESULT_SCHEMA_INVALID" }) });
    const r = await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps);
    expect(r).toEqual({ kind: "TERMINAL_FAILED", errorCode: "BRIEF_ANALYSIS_RESULT_INVALID" });
    expect(h.calls.ledgerCreates).toBe(1);
    expect(h.calls.jobUpdates).toEqual([expect.objectContaining({ status: "FAILED_VALIDATION", errorCode: "BRIEF_ANALYSIS_RESULT_INVALID" })]);
  });
  it("a token / snapshot problem is NOT a content failure: operator resolution, nothing released", async () => {
    const h = harness({ persist: async () => ({ kind: "INVALID_INPUT", code: "TOKEN_INVALID" }) });
    expect(await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps)).toEqual({ kind: "OPERATOR_RESOLUTION", reason: "TOKEN_INVALID" });
    expect(h.calls.ledgerCreates).toBe(0);
  });
  it("a provider failure before any result fails the job through the fenced terminal write (one release, provider not retried)", async () => {
    const h = harness({ generate: async () => { throw new Error("boom"); } });
    const r = await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps);
    expect(r).toEqual({ kind: "TERMINAL_FAILED", errorCode: "PROVIDER_FAILURE" });
    expect(h.calls.ledgerCreates).toBe(1);
  });
});

describe("B2 completion consistency (pure rules)", () => {
  // B5.4 (F41 completion side) INTENTIONALLY extends the set: the four dependent paid stages now complete Course-first as well.
  it("the five canonical-dependent stages and (B5.4) the four dependent paid stages complete Course-first", () => {
    for (const s of ["research", "strategy", "outline", "outline_module", "outline_lesson", "script", "slides", "voice", "video"]) expect(cons.requiresCourseFirstCompletion(s)).toBe(true);
    for (const s of ["brief_analysis", "slide_plan", "script_edit"]) expect(cons.requiresCourseFirstCompletion(s)).toBe(false);
  });
  it("lesson shape comparison treats null and absent alike but never a changed value", () => {
    expect(cons.lessonShapeMatches({ title: "T", objective: null, duration: null }, { title: "T", objective: null, duration: null })).toBe(true);
    expect(cons.lessonShapeMatches({ title: "T" }, { title: "T", objective: null, duration: null })).toBe(true);
    expect(cons.lessonShapeMatches({ title: "T", objective: "o", duration: 5 }, { title: "T", objective: "o", duration: 6 })).toBe(false);
    expect(cons.lessonShapeMatches(null, { title: "T", objective: null, duration: null })).toBe(false);
  });
  it("source: the worker takes the Course lock BEFORE the job fence for these stages and never the reverse", () => {
    const src = readFileSync(join(__dirname, "..", "src", "modules", "generation", "generation.worker.ts"), "utf8");
    expect(src).toMatch(/requiresCourseFirstCompletion\(job\.stage\)\s*\n?\s*\?\s*await runCourseFirstCompletion/);
    const body = src.slice(src.indexOf("const successBody"), src.indexOf("outcome = requiresCourseFirstCompletion"));
    expect(body.indexOf("generationJob.updateMany")).toBeGreaterThan(-1);
    expect(body.indexOf("assertCompletionConsistency")).toBeGreaterThan(body.indexOf("generationJob.updateMany"));
    expect(body).not.toMatch(/lockCourseForWrite|withCourseLockedTransaction/);
  });
});

describe("source-level invariants of the P2.2 modules", () => {
  const read = (f: string) => readFileSync(join(__dirname, "..", "src", "modules", "generation", f), "utf8");
  it("no P2.2 module writes externalRef or calls a provider outside the one managed provider call", () => {
    for (const f of ["briefAnalysisDurable.ts", "briefAnalysisPublication.ts", "briefAnalysisRecovery.ts", "briefAnalysisOwnership.ts"]) {
      expect(read(f), f).not.toMatch(/externalRef|\.generate\(/);
    }
    expect(read("briefAnalysisExecution.ts").match(/\.generate\(/g)).toHaveLength(1);
  });
  it("the checkpoint module itself (P2.1) is unchanged in spirit: the P2.2 modules import from it, it imports none of them", () => {
    const cp = read("briefAnalysisCheckpoint.ts");
    expect(cp).not.toMatch(/briefAnalysis(Execution|Publication|Recovery|Durable|Gate|Ownership)/);
  });
  it("publication lock order is Course -> job -> checkpoint (source order inside the publication transaction)", () => {
    const src = read("briefAnalysisPublication.ts");
    const body = src.slice(src.indexOf("async function publishOnce"), src.indexOf("type PublishObservation"));
    const course = body.indexOf("withCourseLockedTransaction");
    const job = body.indexOf("lockJobRowOnly");
    const checkpoint = body.indexOf("lockCheckpointForUpdate");
    const canonical = body.indexOf("canonicalBriefVersion.create");
    const ledger = body.indexOf("reconcileJobSuccess");
    expect(course).toBeGreaterThan(-1);
    expect(job).toBeGreaterThan(course);
    expect(checkpoint).toBeGreaterThan(job);
    expect(canonical).toBeGreaterThan(checkpoint);
    expect(ledger).toBeGreaterThan(canonical);
  });
  it("publication never charges before the canonical is created and purges the duplicate payload in the same transaction", () => {
    const src = read("briefAnalysisPublication.ts");
    expect(src).toMatch(/resultJson: Prisma\.DbNull/);
    expect(src).toMatch(/state: "PUBLISHED"/);
  });
  it("recovery runs before the generic stale failure handling", () => {
    const src = read("generation.worker.ts");
    expect(src.indexOf("recoverStaleBriefAnalysis(prisma")).toBeGreaterThan(-1);
    expect(src.indexOf("recoverStaleBriefAnalysis(prisma")).toBeLessThan(src.indexOf("[ownedRunningWhere(candidate)"));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// P2.2-Fix1
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

describe("F37 managed jobs never fall back to legacy provider execution", () => {
  it("a checkpointed brief_analysis job without an episode marker is not executed by the legacy path (no provider call, no write)", async () => {
    fake.resetFakeDb();
    fake.db.briefAnalysisCheckpoints.push({ id: "cp-1", jobId: "job-legacy", state: "PENDING_PUBLICATION" });
    const generate = vi.spyOn(mockAiProvider, "generate");
    const job = { id: "job-legacy", courseId: "c", stage: "brief_analysis", status: "RUNNING", lockedBy: "worker-1", claimedAt: new Date(), quoteId: "q", provider: "mock", model: "m" };
    await worker.runClaimedJob(job as never);
    expect(generate).not.toHaveBeenCalled();
    expect(fake.db.creditLedgerEntries.length).toBe(0);
  });
});

describe("F38 live-intake classification at publication (pure)", () => {
  const COURSE = { id: "c1", title: "T", language: "en", format: null, description: null, targetAudience: null, estimatedLengthHours: 10, destinationPlatform: "udemy", intakeDraft: null } as never;
  const live = projectLiveIntake(COURSE as never);
  if (!live.ok) throw new Error("fixture: unreadable");
  const snap = (id: string, version: number, over: Record<string, unknown> = {}) => ({ id, courseId: "c1", version, submittedAt: new Date(), dataJson: live.value as unknown, ...over });

  it("basis is the latest snapshot AND live intake equals it -> CURRENT", () => {
    expect(pub.classifyPublicationBasis(COURSE, snap("s1", 1), snap("s1", 1) as never)).toEqual({ kind: "CURRENT" });
  });
  it("live intake edited after the snapshot WITHOUT a new snapshot -> born STALE (never current, never rebased)", () => {
    const edited = { ...(COURSE as object), title: "Edited live" } as never;
    expect(pub.classifyPublicationBasis(edited, snap("s1", 1), snap("s1", 1) as never)).toEqual({ kind: "STALE_ON_ARRIVAL", reason: "LIVE_INTAKE_DIVERGED" });
  });
  it("unreadable live intake is never treated as current -> STALE on arrival", () => {
    const broken = { ...(COURSE as object), intakeDraft: "not-an-object" } as never;
    expect(pub.classifyPublicationBasis(broken, snap("s1", 1), snap("s1", 1) as never)).toEqual({ kind: "STALE_ON_ARRIVAL", reason: "LIVE_INTAKE_UNREADABLE" });
  });
  it("a newer snapshot exists -> superseded -> STALE on arrival", () => {
    expect(pub.classifyPublicationBasis(COURSE, snap("s1", 1), snap("s2", 2) as never)).toEqual({ kind: "STALE_ON_ARRIVAL", reason: "BASIS_SUPERSEDED" });
  });
  it("a missing, foreign-course or unreadable basis is incompatible evidence -> OPERATOR (no automatic financial outcome)", () => {
    expect(pub.classifyPublicationBasis(COURSE, null, snap("s1", 1) as never)).toEqual({ kind: "OPERATOR", reason: "BASIS_SNAPSHOT_UNAVAILABLE" });
    expect(pub.classifyPublicationBasis(COURSE, snap("s1", 1, { courseId: "other" }), snap("s1", 1) as never)).toEqual({ kind: "OPERATOR", reason: "BASIS_SNAPSHOT_UNAVAILABLE" });
    expect(pub.classifyPublicationBasis(COURSE, snap("s1", 1, { dataJson: [] }), snap("s1", 1) as never)).toEqual({ kind: "OPERATOR", reason: "BASIS_SNAPSHOT_UNREADABLE" });
  });
});

describe("F39 claim-window starvation (fake-backed; the real-PostgreSQL proof is in the integration suite)", () => {
  const queued = (id: string, over: Record<string, unknown> = {}) =>
    ({
      id, courseId: "c", userId: "u", stage: "brief_analysis", targetType: null, targetId: null, inputSnapshot: {}, promptVersionId: null, provider: "mock", model: "m",
      status: "QUEUED", attempt: 1, quoteId: "q", idempotencyKey: id, errorCode: null, errorMessage: null, externalRef: null, claimedAt: null, lockedBy: null,
      actualCreditsUsed: null, startedAt: null, completedAt: null, createdAt: new Date(1_000 + Number(id.replace(/\D/g, "") || 0)), ...over,
    }) as never;

  it("more than five not-due managed jobs ahead of an eligible job cannot starve it", async () => {
    fake.resetFakeDb();
    const future = new Date(Date.now() + 600_000);
    for (let i = 1; i <= 7; i += 1) {
      fake.db.generationJobs.push(queued(`due${i}`, { claimedAt: new Date(500 + i), lockedBy: `bacp1:w:${i}`, startedAt: new Date(500 + i) }));
      fake.db.briefAnalysisCheckpoints.push({ id: `cp${i}`, jobId: `due${i}`, state: "PENDING_PUBLICATION", nextPublishAt: future });
    }
    fake.db.generationJobs.push(queued("ready9", { stage: "research" }));
    const claimed = await worker.claimNextJob("w-test");
    expect(claimed?.id).toBe("ready9");
    expect(fake.db.generationJobs.filter((j) => j.id.startsWith("due")).every((j) => j.status === "QUEUED")).toBe(true);
  });
  it("a managed job whose checkpoint is due IS claimable, as a managed episode, even with the gate closed", async () => {
    fake.resetFakeDb();
    fake.db.generationJobs.push(queued("due1", { claimedAt: new Date(500), lockedBy: "bacp1:w:1", startedAt: new Date(500) }));
    fake.db.briefAnalysisCheckpoints.push({ id: "cp1", jobId: "due1", state: "PENDING_PUBLICATION", nextPublishAt: new Date(Date.now() - 1_000) });
    const claimed = await worker.claimNextJob("w-test");
    expect(claimed?.id).toBe("due1");
    expect(own.isEpisodeOwner(claimed!.lockedBy)).toBe(true);
    expect(claimed!.claimedAt!.getTime()).toBeGreaterThan(500);
    expect(claimed!.startedAt!.getTime()).toBe(500);
  });
  it("eligibility is revalidated inside the claim itself: a job that became not-due after the candidate read is NOT claimed", async () => {
    fake.resetFakeDb();
    fake.db.generationJobs.push(queued("due1", { claimedAt: new Date(500), lockedBy: "bacp1:w:1", startedAt: new Date(500) }));
    fake.db.briefAnalysisCheckpoints.push({ id: "cp1", jobId: "due1", state: "PENDING_PUBLICATION", nextPublishAt: null });
    const real = fake.prisma.generationJob.findMany;
    vi.spyOn(fake.prisma.generationJob, "findMany").mockImplementationOnce(async (a: never) => {
      const rows = await real(a);
      fake.db.briefAnalysisCheckpoints[0]!.nextPublishAt = new Date(Date.now() + 600_000); // becomes not-due between the read and the claim
      return rows;
    });
    expect(await worker.claimNextJob("w-test")).toBeNull();
    expect(fake.db.generationJobs[0]!.status).toBe("QUEUED");
  });
});

describe("R3 Fix3 (F44) NULL-safe claim eligibility (fake-backed; the real-PostgreSQL proof is in the integration suite)", () => {
  const queued = (id: string, over: Record<string, unknown> = {}) =>
    ({
      id, courseId: "c", userId: "u", stage: "brief_analysis", targetType: null, targetId: null, inputSnapshot: {}, promptVersionId: null, provider: "mock", model: "m",
      status: "QUEUED", attempt: 1, quoteId: "q", idempotencyKey: id, errorCode: null, errorMessage: null, externalRef: null, claimedAt: null, lockedBy: null,
      actualCreditsUsed: null, startedAt: null, completedAt: null, createdAt: new Date(1_000 + Number(id.replace(/\D/g, "") || 0)), ...over,
    }) as never;
  const managed = (id: string, next: Date | null | undefined) => {
    fake.db.generationJobs.push(queued(id, { claimedAt: new Date(500), lockedBy: "bacp1:w:1", startedAt: new Date(500) }));
    fake.db.briefAnalysisCheckpoints.push({ id: `cp-${id}`, jobId: id, state: "PENDING_PUBLICATION", ...(next === undefined ? {} : { nextPublishAt: next }) });
  };

  it("the shared predicate is exactly the NULL-safe disjunction (no NOT, one definition for the candidate query and the claim UPDATE)", () => {
    const now = new Date(5_000);
    expect(worker.notDueManagedPublicationFilter(now)).toEqual({
      OR: [
        { stage: { not: "brief_analysis" } },
        { briefAnalysisResultCheckpoint: { is: null } },
        { briefAnalysisResultCheckpoint: { is: { nextPublishAt: null } } },
        { briefAnalysisResultCheckpoint: { is: { nextPublishAt: { lte: now } } } },
      ],
    });
    const src = readFileSync(join(__dirname, "../src/modules/generation/generation.worker.ts"), "utf8");
    expect(src.match(/\.\.\.notDueManagedPublicationFilter\(new Date\(\)\)/g)).toHaveLength(2); // candidate findMany + managed claim updateMany
  });

  it.each<[string, Date | null | undefined, boolean]>([
    ["a checkpoint with a NULL schedule", null, true],
    ["a checkpoint whose schedule field is absent", undefined, true],
    ["a past schedule", new Date(Date.now() - 1_000), true],
    ["a future schedule", new Date(Date.now() + 600_000), false],
  ])("a managed job with %s is claimable only when due (gate closed, as a managed episode)", async (_label, next, claimable) => {
    fake.resetFakeDb();
    managed("m1", next);
    const claimed = await worker.claimNextJob("w-test");
    if (claimable) {
      expect(claimed?.id).toBe("m1");
      expect(own.isEpisodeOwner(claimed!.lockedBy)).toBe(true);
    } else {
      expect(claimed).toBeNull();
      expect(fake.db.generationJobs[0]!.status).toBe("QUEUED");
    }
  });

  it("a schedule exactly equal to the comparison time is due (lte), in the candidate query and the claim UPDATE", async () => {
    fake.resetFakeDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(1_800_000_000_000));
      managed("m1", new Date(1_800_000_000_000));
      expect((await worker.claimNextJob("w-test"))?.id).toBe("m1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a never-started job without a checkpoint and a non-brief job keep their existing eligibility", async () => {
    fake.resetFakeDb();
    fake.db.generationJobs.push(queued("a1"), queued("r2", { stage: "research" }));
    expect((await worker.claimNextJob("w-test"))?.id).toBe("a1");
    expect((await worker.claimNextJob("w-test"))?.id).toBe("r2");
  });

  it("the stand-in is strict: a clause shape it does not model THROWS instead of matching permissively", async () => {
    fake.resetFakeDb();
    fake.db.generationJobs.push(queued("a1"));
    await expect(fake.prisma.generationJob.findMany({ where: { status: "QUEUED", OR: [{ stage: { not: "x" } }, { briefAnalysisResultCheckpoint: { is: { nextPublishAt: { gt: new Date() } } } }] } } as never)).rejects.toThrow(/unsupported/);
  });
});

describe("F40 approved F22 failure matrix (managed execution branches)", () => {
  it("1: a confirmed initial RESULT_PAYLOAD violation is a permanent failure (FAILED_VALIDATION, one release)", async () => {
    const h = harness({ persist: async () => ({ kind: "CHECKPOINT_CONSTRAINT_VIOLATION", constraint: "RESULT_PAYLOAD", errorCode: "23514" }) });
    expect(await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps)).toEqual({ kind: "TERMINAL_FAILED", errorCode: "BRIEF_ANALYSIS_RESULT_NOT_STORABLE" });
    expect(h.calls.ledgerCreates).toBe(1);
  });
  it("2: a USAGE_PAYLOAD violation is held and escalated: no failure, no release, reservation preserved", async () => {
    const h = harness({ persist: async () => ({ kind: "CHECKPOINT_CONSTRAINT_VIOLATION", constraint: "USAGE_PAYLOAD", errorCode: "23514" }) });
    expect(await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps)).toEqual({ kind: "OPERATOR_RESOLUTION", reason: "CHECKPOINT_CONSTRAINT_VIOLATION" });
    expect(h.calls.jobUpdates).toEqual([]);
    expect(h.calls.ledgerCreates).toBe(0);
  });
  it("5: lifecycle / OTHER checkpoint constraint violations are held, never classified as a provider failure", async () => {
    const h = harness({ persist: async () => ({ kind: "CHECKPOINT_CONSTRAINT_VIOLATION", constraint: "OTHER_CHECKPOINT_CHECK", errorCode: "23514" }) });
    expect(await exec.runCheckpointManagedBriefAnalysis(h.job, h.deps)).toEqual({ kind: "OPERATOR_RESOLUTION", reason: "CHECKPOINT_CONSTRAINT_VIOLATION" });
    expect(h.calls.jobUpdates).toEqual([]);
    expect(h.calls.ledgerCreates).toBe(0);
  });
});
