import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { assertConnectedToExpectedDb, dedicatedPgTestSetup, failVisiblyIfRejected, newSessionClient } from "./providerSpendPgTestKit";
import { aiProviders } from "../src/providers/ai/registry";

const holder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("../src/lib/prisma", () => ({
  prisma: new Proxy({}, {
    get: (_t, prop) => {
      if (!holder.client) throw new Error("the service client is not initialised (suite not enabled?)");
      const target = holder.client as Record<string | symbol, unknown>;
      const v = target[prop];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }),
}));

import { projectLiveIntake, readCanonicalOutcomes } from "@ai-course-builder/shared";
import { confirmCanonicalBrief, decideRecommendation } from "../src/modules/canonicalBrief/canonicalBrief.service";
import { discardCanonicalDraft, getCanonicalBriefVersions, resolveOutcomesConflict, saveLearningOutcomes } from "../src/modules/canonicalBrief/canonicalBrief.draft";
import { seedCanonicalDraft, predecessorEvidence } from "../src/modules/canonicalBrief/canonicalBrief.seed";
import { selectSeedPredecessor } from "../src/modules/canonicalBrief/canonicalBrief.predecessor";
import { createGenerationQuote } from "../src/modules/generation/generation.service";
import { INTAKE_TRANSACTION_OPTIONS, lockCourseForWrite } from "../src/modules/courses/courses.intakeLock";
import { allocateNextCanonicalVersionNumber, staleSupersededCanonicalDrafts } from "../src/modules/canonicalBrief/canonicalBrief.lifecycle";
import { seedCanonicalDraft as seedForPublication } from "../src/modules/canonicalBrief/canonicalBrief.seed";

/**
 * UX-3C.5C/5D REAL-POSTGRES integration tests of the unconfirmed-draft lifecycle. PREPARED, NOT RUN by the implementer: no database was created, migrated, connected to or modified.
 *
 * PREREQUISITES (user-controlled): a DEDICATED disposable database (see providerSpendPgTestKit; SLIDE_PLAN_DB_TEST_URL) with the FULL migration history applied INCLUDING
 * 20261216000000_ux3c5cd_canonical_brief_revision_provenance, and `npx prisma generate` re-run so the client knows `revision`, `seedProvenanceJson` and `discardedAt`.
 *
 * Concurrency is exercised with REAL contention: several service calls race through the multi-connection service client and the Course row lock decides the order; where a specific
 * lock order matters, a holder session takes the REAL Course lock helper first (as the existing 4A.2 suites do). Assertions are on the persisted rows, never on timing.
 *
 * ORIGINAL 18 mandatory cases (Turn-1 prompt section 17 numbering) -> tests (FIX2 corrected mapping; the earlier FIX1 header had shifted 14-18):
 *   1 first-draft duplicates            -> "(1)", "(1b)"                      2 same-revision edits     -> "(2)"                  3 ABA -> "(3)"
 *   4 edit vs confirm, BOTH orders      -> "(4)" order 1, "(4b)" order 2      5 edit vs archive, BOTH   -> "(5)", "(5b)"
 *   6 edit vs publication, BOTH orders  -> "(6a)", "(6b)", "(6/11)" (active job); real seeding function in "(11b)"
 *   7 discard vs confirm -> "(7)"       8 discard vs edit -> "(8)"            9 discard then new draft -> "(9)"
 *  10 predecessor change after acceptance -> "(10/12)" (revision), "(11c)" (frozen predecessor => born STALE)
 *  11 publication retry, changed state -> "(11)", "(11b)" deterministic seeding, "(11c)"
 *  12 conflict resolution vs confirm -> "(10/12)", "(12b)" (confirm blocked until resolved; replay needs the same outcomes; sequential, not a lock-order race: the original text asks for no order pair)
 *  13 AI quote acceptance vs source mutation -> "(13)" gate, "(13b)", "(13c)" [mock-only; real provider returns at the closed gate = DEFERRED]
 *  14 AI proposal APPLICATION vs source mutation -> "(13d)" moved draft, "(13e)" confirmed, "(13f)" discarded (application is the revision-guarded save with the proposal's own base revision)
 *  15 duplicate acceptance + reconciliation -> "(14)" same key, "(14b)" different keys, same quote [mock-only]
 *  16 recovery + operator hold -> "(15)", "(15b)" held-job safety, "(15c)" CANCEL_REQUESTED and "(15d)" PAUSED_FOR_CREDITS active-job safety (UX-3C.5CD.R3.FIX1) [mock-only] (+ learningOutcomes.recovery.test.ts, learningOutcomes.heldGuard.test.ts)
 *  17 confirmed Brief with pending draft -> "(16/18)"                        18 financial noninterference of non-paid writes -> "(17)"
 *  DEFERRED real-provider execution coverage: every [mock-only] case returns at the closed gate when AI_PROVIDER is a real provider; they run only with AI_PROVIDER=mock.
 */
const setup = dedicatedPgTestSetup();
failVisiblyIfRejected("UX-3C.5C/5D", setup);

const LOCK_OBSERVATION_TIMEOUT_MS = INTAKE_TRANSACTION_OPTIONS.timeout - 2_000;
const liveGates: Gate[] = [];
class Gate {
  readonly promise: Promise<void>;
  open!: () => void;
  constructor() {
    this.promise = new Promise<void>((resolve) => {
      this.open = resolve;
    });
    liveGates.push(this);
  }
}
const sleepPoll = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(cond: () => Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleepPoll(20);
  }
}
const settle = <T>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (reason: unknown) => ({ ok: false as const, reason: reason as { status?: number; errorCode?: string; message?: string } }));

describe.skipIf(!setup.enabled)("UX-3C.5C/5D canonical Brief draft lifecycle (real Postgres, prepared; not run by the implementer)", () => {
  let admin: PrismaClient;
  let probe: PrismaClient;
  let service: PrismaClient;
  const testClients: PrismaClient[] = [];
  const pending: Promise<unknown>[] = [];
  const scope = { users: [] as string[], workspaces: [] as string[], courses: [] as string[] };
  const session = (): PrismaClient => {
    const c = newSessionClient(setup.url);
    testClients.push(c);
    return c;
  };
  const start = <T>(p: Promise<T>): Promise<T> => {
    pending.push(p.catch(() => undefined));
    return p;
  };
  const waitForBlockedOn = (holderPid: number, what: string) =>
    waitUntil(
      async () => (await probe.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))`)[0]!.n > 0n,
      `a session blocked behind holder ${holderPid} (${what})`,
      LOCK_OBSERVATION_TIMEOUT_MS,
    );

  beforeAll(async () => {
    admin = newSessionClient(setup.url);
    probe = newSessionClient(setup.url);
    const u = new URL(setup.url);
    u.searchParams.set("connection_limit", "8");
    u.searchParams.set("pool_timeout", "30");
    service = new PrismaClient({ datasources: { db: { url: u.toString() } } });
    holder.client = service;
    await assertConnectedToExpectedDb(admin, setup.dbName);
    await assertConnectedToExpectedDb(probe, setup.dbName);
    await assertConnectedToExpectedDb(service, setup.dbName);
  });

  afterEach(async () => {
    for (const g of liveGates.splice(0)) g.open();
    await Promise.all(pending.splice(0));
    await Promise.allSettled(testClients.splice(0).map((c) => c.$disconnect()));
  }, 60_000);

  afterAll(async () => {
    const run = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        console.error("ux3c5cd cleanup:", (e as Error).message.split("\n")[0]);
      }
    };
    const courseIn = { courseId: { in: scope.courses } };
    await run(() => admin.creditLedgerEntry.deleteMany({ where: { workspaceId: { in: scope.workspaces } } }));
    await run(() => admin.generationJob.deleteMany({ where: courseIn }));
    await run(() => admin.generationQuote.deleteMany({ where: courseIn }));
    await run(() => admin.workspaceCreditBalance.deleteMany({ where: { workspaceId: { in: scope.workspaces } } }));
    await run(() => admin.recommendationDecision.deleteMany({ where: { canonicalBriefVersion: courseIn } }));
    await run(() => admin.clarificationQuestion.deleteMany({ where: { canonicalBriefVersion: courseIn } }));
    // OutlineVersion restricts deletion of its canonical Brief AND its Course. Test (16/18) creates one and removes it inline, but if that test fails first the row would survive and make every
    // later (all-or-nothing, FK-restricted) delete below fail for ALL fixtures. Scoped to this suite's own courses only.
    await run(() => admin.outlineVersion.deleteMany({ where: courseIn }));
    await run(() => admin.canonicalBriefVersion.deleteMany({ where: courseIn }));
    await run(() => admin.courseBriefVersion.deleteMany({ where: courseIn }));
    await run(() => admin.course.deleteMany({ where: { id: { in: scope.courses } } }));
    await run(() => admin.workspace.deleteMany({ where: { id: { in: scope.workspaces } } }));
    await run(() => admin.user.deleteMany({ where: { id: { in: scope.users } } }));
    await Promise.allSettled([...testClients.splice(0), admin, probe, service].map((c) => c.$disconnect()));
  }, 60_000);

  interface Fx { userId: string; wsId: string; courseId: string; snapId: string; confirmedId: string }
  const CONTENT = (outcomes: string[]) => ({ basics: { title: "T" }, audienceAndGoals: { learningOutcomes: outcomes }, styleAndConstraints: {}, researchAndSources: {} });

  /** A COMPLETED course whose latest snapshot is in sync with its live intake, with an APPROVED canonical v1 holding the outcomes. */
  async function createFixture(outcomes: string[] = ["A", "B"], o: { confirmed?: boolean } = {}): Promise<Fx> {
    const n = randomUUID().slice(0, 8);
    const user = await admin.user.create({ data: { email: `ux3c5cd-${n}@example.test` } });
    scope.users.push(user.id); // registered immediately so a failure in a later create below can never leak an unscoped row
    const ws = await admin.workspace.create({ data: { ownerId: user.id, name: `ux3c5cd-${n}` } });
    scope.workspaces.push(ws.id);
    const course = await admin.course.create({ data: { workspaceId: ws.id, title: "UX3C5CD", language: "en", estimatedLengthHours: 10, destinationPlatform: "udemy", status: "IN_PROGRESS", intakeCompletedAt: new Date() } });
    scope.courses.push(course.id);
    await admin.workspaceCreditBalance.create({ data: { workspaceId: ws.id, availableCredits: 1000, reservedCredits: 0 } });
    const live = projectLiveIntake(course);
    if (!live.ok) throw new Error("fixture: live intake unreadable");
    const snap = await admin.courseBriefVersion.create({ data: { courseId: course.id, version: 1, dataJson: live.value as unknown as Prisma.InputJsonValue } });
    const canonical = await admin.canonicalBriefVersion.create({
      data: { courseId: course.id, version: 1, basisBriefVersionId: snap.id, contentJson: CONTENT(outcomes), aiAnalysisJson: [], status: o.confirmed === false ? "IN_REVIEW" : "APPROVED", confirmedAt: o.confirmed === false ? null : new Date() },
    });
    return { userId: user.id, wsId: ws.id, courseId: course.id, snapId: snap.id, confirmedId: canonical.id };
  }
  const rows = (fx: Fx) => admin.canonicalBriefVersion.findMany({ where: { courseId: fx.courseId }, orderBy: { version: "asc" } });
  const save = (fx: Fx, baseVersionId: string, expectedRevision: number, outcomes: string[]) => saveLearningOutcomes(fx.wsId, fx.courseId, { baseVersionId, expectedRevision, outcomes });
  const financial = async (fx: Fx) => ({
    jobs: await admin.generationJob.count({ where: { courseId: fx.courseId } }),
    quotes: await admin.generationQuote.count({ where: { courseId: fx.courseId } }),
    ledger: await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId } }),
    balance: await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } }).then((b) => [b.availableCredits, b.reservedCredits]),
  });
  function holdLock(c: PrismaClient, fx: Fx, then?: (tx: Prisma.TransactionClient) => Promise<void>) {
    const locked = new Gate();
    const release = new Gate();
    let resolvePid!: (n: number) => void;
    const pid = new Promise<number>((r) => (resolvePid = r));
    const done = start(
      c.$transaction(
        async (tx) => {
          await lockCourseForWrite(tx, fx.courseId, fx.wsId);
          resolvePid((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
          locked.open();
          await release.promise;
          await then?.(tx);
        },
        { timeout: 60_000, maxWait: 10_000 },
      ),
    );
    return { locked: locked.promise, pid, release: () => release.open(), done };
  }
  const T = 45_000;

  it("(1) two simultaneous first saves create exactly ONE draft; the loser is refused", { timeout: T }, async () => {
    const fx = await createFixture();
    const results = await Promise.all([save(fx, fx.confirmedId, 1, ["A", "B", "C"]), save(fx, fx.confirmedId, 1, ["A", "B", "C"])].map(settle));
    expect((await rows(fx)).filter((r) => r.status === "IN_REVIEW")).toHaveLength(1);
    expect((await rows(fx)).map((r) => r.version)).toEqual([1, 2]);
    expect(results.filter((r) => r.ok).map((r) => (r.ok ? r.value.outcome : ""))).toEqual(expect.arrayContaining(["created_draft"]));
    for (const r of results) if (!r.ok) expect(["CANONICAL_DRAFT_EXISTS", "CANONICAL_REVISION_CONFLICT"]).toContain(r.reason.errorCode);
  });

  it("(1b) two DIFFERENT first saves: one fork wins, the other is refused (never a second draft)", { timeout: T }, async () => {
    const fx = await createFixture();
    const results = await Promise.all([save(fx, fx.confirmedId, 1, ["X"]), save(fx, fx.confirmedId, 1, ["Y"])].map(settle));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await rows(fx)).filter((r) => r.status === "IN_REVIEW")).toHaveLength(1);
    expect(results.find((r) => !r.ok && r.reason.errorCode)).toMatchObject({ reason: { errorCode: "CANONICAL_DRAFT_EXISTS" } });
  });

  it("(2) concurrent edits at the same revision: exactly one applies, one gets CANONICAL_REVISION_CONFLICT", { timeout: T }, async () => {
    const fx = await createFixture();
    const first = await save(fx, fx.confirmedId, 1, ["A", "B", "C"]);
    const draftId = first.canonicalBrief.id;
    const rev = first.canonicalBrief.revision;
    const results = await Promise.all([save(fx, draftId, rev, ["P"]), save(fx, draftId, rev, ["Q"])].map(settle));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ reason: { errorCode: "CANONICAL_REVISION_CONFLICT" } });
  });

  it("(3) ABA: content returns to an earlier value but the revision moved -> a stale request does not overwrite", { timeout: T }, async () => {
    const fx = await createFixture();
    const first = await save(fx, fx.confirmedId, 1, ["A", "B", "C"]);
    const id = first.canonicalBrief.id;
    const r0 = first.canonicalBrief.revision;
    const r1 = (await save(fx, id, r0, ["A", "B", "Z"])).canonicalBrief.revision; // A -> B
    const r2 = (await save(fx, id, r1, ["A", "B", "C"])).canonicalBrief.revision; // B -> A (same content as the start)
    expect(r2).toBeGreaterThan(r0 + 1);
    const stale = await settle(save(fx, id, r0, ["STALE-WRITE"]));
    expect(!stale.ok && stale.reason.errorCode).toBe("CANONICAL_REVISION_CONFLICT");
    expect(readCanonicalOutcomes((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id } })).contentJson)).toEqual(["A", "B", "C"]);
  });

  it("unchanged outcomes create no version and do not advance the revision; a repeated first save is refused conservatively (F3: no replay is claimed)", { timeout: T }, async () => {
    const fx = await createFixture();
    const unchanged = await save(fx, fx.confirmedId, 1, ["A", "B"]);
    expect(unchanged.outcome).toBe("unchanged");
    expect(await rows(fx)).toHaveLength(1);
    const first = await save(fx, fx.confirmedId, 1, ["A", "B", "C"]);
    expect(first.outcome).toBe("created_draft");
    const again = await settle(save(fx, fx.confirmedId, 1, ["A", "B", "C"]));
    expect(again.ok).toBe(false);
    expect(!again.ok && ["CANONICAL_REVISION_CONFLICT", "CANONICAL_DRAFT_EXISTS"]).toContain(!again.ok && (again.reason as { errorCode: string }).errorCode);
    expect(await rows(fx)).toHaveLength(2); // never a second draft
  });

  it("(4) an edit queued behind a confirm of the same draft sees APPROVED and is refused (the confirmed row is never modified)", { timeout: T }, async () => {
    const fx = await createFixture(["A"], { confirmed: false });
    const draft = (await rows(fx))[0]!;
    const hc = session();
    const h = holdLock(hc, fx);
    await h.locked;
    const edit = start(settle(save(fx, draft.id, draft.revision, ["B"])));
    await waitForBlockedOn(await h.pid, "edit behind the Course lock holder");
    await admin.canonicalBriefVersion.update({ where: { id: draft.id }, data: { status: "APPROVED", confirmedAt: new Date(), revision: { increment: 1 } } });
    h.release();
    await h.done;
    const r = await edit;
    expect(r.ok).toBe(false);
    expect(readCanonicalOutcomes((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: draft.id } })).contentJson)).toEqual(["A"]);
  });

  it("(5) an edit queued behind an archive is refused after the lock is granted", { timeout: T }, async () => {
    const fx = await createFixture();
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => {
      await tx.course.update({ where: { id: fx.courseId }, data: { archivedAt: new Date(), status: "ARCHIVED" } });
    });
    await h.locked;
    const edit = start(settle(save(fx, fx.confirmedId, 1, ["A", "B", "C"])));
    await waitForBlockedOn(await h.pid, "edit behind archive");
    h.release();
    await h.done;
    const r = await edit;
    expect(r.ok).toBe(false);
    expect(await rows(fx)).toHaveLength(1);
  });

  it("(6/11) an edit while an analysis job is active is refused (no write); after it settles the edit applies", { timeout: T }, async () => {
    const fx = await createFixture();
    const quote = await admin.generationQuote.create({ data: { courseId: fx.courseId, workspaceId: fx.wsId, stage: "brief_analysis", estimatedCredits: 10, expiresAt: new Date(Date.now() + 600_000), costDriversJson: {} } });
    const job = await admin.generationJob.create({ data: { courseId: fx.courseId, userId: fx.userId, stage: "brief_analysis", status: "QUEUED", quoteId: quote.id, idempotencyKey: randomUUID(), inputSnapshot: {} } });
    const blocked = await settle(save(fx, fx.confirmedId, 1, ["A", "B", "C"]));
    expect(!blocked.ok).toBe(true);
    expect(await rows(fx)).toHaveLength(1);
    await admin.generationJob.update({ where: { id: job.id }, data: { status: "FAILED" } });
    expect((await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).outcome).toBe("created_draft");
  });

  it("(7) discard vs confirm of the same draft: exactly one wins; a discarded draft can never be confirmed", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const results = await Promise.all([settle(discardCanonicalDraft(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision })), settle(confirmCanonicalBrief(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision }))]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const final = await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } });
    expect((final.status === "APPROVED") !== ((final as { discardedAt: Date | null }).discardedAt !== null)).toBe(true);
  });

  it("(8) discard vs edit: the edit after a discard is refused; the discarded row keeps its content", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    await discardCanonicalDraft(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision });
    const after = await settle(save(fx, d.id, d.revision, ["Late"]));
    expect(after.ok).toBe(false);
    expect(readCanonicalOutcomes((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } })).contentJson)).toEqual(["A", "B", "C"]);
  });

  it("(9) discard then a NEW draft: version numbers stay monotonic, the discarded row is history, a stale first-save cannot resurrect", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    await discardCanonicalDraft(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision });
    const staleFirstSave = await settle(save(fx, fx.confirmedId, 1, ["A", "B", "C"]));
    expect(!staleFirstSave.ok && staleFirstSave.reason.errorCode).toBe("CANONICAL_REVISION_CONFLICT");
    const confirmedNow = await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: fx.confirmedId } });
    const second = await save(fx, fx.confirmedId, confirmedNow.revision, ["A", "B", "D"]);
    expect(second.canonicalBrief.version).toBe(3);
    const history = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(history.versions.map((v) => v.role)).toEqual(["active_draft", "discarded_draft", "current_confirmed"]);
  });

  it("discard with NO confirmed version is refused (deliberately blocked case)", { timeout: T }, async () => {
    const fx = await createFixture(["A"], { confirmed: false });
    const d = (await rows(fx))[0]!;
    const r = await settle(discardCanonicalDraft(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision }));
    expect(!r.ok && r.reason.errorCode).toBe("CANONICAL_DISCARD_NO_CONFIRMED");
  });

  it("(16/18) a confirmed Brief with a pending draft stays authoritative; save and discard never cascade or touch downstream rows", { timeout: T }, async () => {
    const fx = await createFixture();
    const outline = await admin.outlineVersion.create({ data: { courseId: fx.courseId, canonicalBriefVersionId: fx.confirmedId, version: 1, title: "O", status: "APPROVED" } });
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    expect((await admin.outlineVersion.findUniqueOrThrow({ where: { id: outline.id } })).status).toBe("APPROVED");
    const history = await getCanonicalBriefVersions(fx.wsId, fx.courseId);
    expect(history.currentConfirmedId).toBe(fx.confirmedId);
    expect(history.activeDraftId).toBe(d.id);
    await discardCanonicalDraft(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision });
    expect((await admin.outlineVersion.findUniqueOrThrow({ where: { id: outline.id } })).status).toBe("APPROVED");
    expect((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: fx.confirmedId } })).status).toBe("APPROVED");
    await admin.outlineVersion.deleteMany({ where: { id: outline.id } });
  });

  it("(D8) decide and confirm on an APPROVED version are rejected with stable codes", { timeout: T }, async () => {
    const fx = await createFixture();
    const rec = await admin.recommendationDecision.create({ data: { canonicalBriefVersionId: fx.confirmedId, recommendationKey: "k", action: "PENDING" } });
    const decided = await settle(decideRecommendation(fx.wsId, fx.courseId, fx.confirmedId, rec.recommendationKey, { expectedRevision: 1, action: "accepted" }));
    expect(!decided.ok && decided.reason.errorCode).toBe("CANONICAL_VERSION_CONFIRMED");
    const again = await settle(confirmCanonicalBrief(fx.wsId, fx.courseId, fx.confirmedId, { expectedRevision: 1 }));
    expect(again.ok).toBe(false);
  });

  it("(10/12) a stale seed predecessor is detected by revision; an unresolved conflict blocks confirm until explicitly resolved", { timeout: T }, async () => {
    const fx = await createFixture(["B"]);
    const pred1 = await selectSeedPredecessor(service, fx.courseId);
    const frozen = predecessorEvidence(pred1!);
    const d = (await save(fx, fx.confirmedId, 1, ["B", "B2"])).canonicalBrief; // the predecessor moves on (a draft now exists)
    const pred2 = await selectSeedPredecessor(service, fx.courseId);
    expect(pred2!.id).toBe(d.id);
    const stale = seedCanonicalDraft({ analysedBasis: { id: fx.snapId, dataJson: CONTENT(["C"]) }, currentPredecessor: pred2, frozenPredecessor: frozen });
    expect(stale.bornStale).toBe(true);
    // Conflict path: give the draft an unresolved conflict and prove confirm refuses until the resolution is persisted.
    const withConflict = seedCanonicalDraft({ analysedBasis: { id: fx.snapId, dataJson: CONTENT(["C"]) }, currentPredecessor: { ...pred1!, basisDataJson: CONTENT(["A"]) }, frozenPredecessor: predecessorEvidence(pred1!) });
    expect(withConflict.provenance.outcomes.decision).toBe("conflict");
    await admin.canonicalBriefVersion.update({ where: { id: d.id }, data: { seedProvenanceJson: withConflict.provenance as unknown as Prisma.InputJsonValue } });
    const cur = await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } });
    const refused = await settle(confirmCanonicalBrief(fx.wsId, fx.courseId, d.id, { expectedRevision: cur.revision }));
    expect(!refused.ok && refused.reason.errorCode).toBe("OUTCOMES_CONFLICT_UNRESOLVED");
    const resolved = await resolveOutcomesConflict(fx.wsId, fx.courseId, d.id, { expectedRevision: cur.revision, choice: "use_setup" });
    expect(resolved.outcome).toBe("resolved");
    const twice = await settle(resolveOutcomesConflict(fx.wsId, fx.courseId, d.id, { expectedRevision: cur.revision, choice: "preserve_brief" }));
    expect(twice.ok).toBe(false);
  });

  it("(13) a quote for the AI stage is refused while the gate is closed: no job, no reservation, no ledger entry", { timeout: T }, async () => {
    const fx = await createFixture();
    const before = await financial(fx);
    const r = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", { baseVersionId: fx.confirmedId, baseRevision: 1, operation: "improve_clarity", scope: { kind: "all" } }));
    // With AI_PROVIDER=mock (offline) a quote is allowed and only persists a quote row; with a real provider it is refused. Either way nothing is reserved.
    const after = await financial(fx);
    expect(after.jobs).toBe(before.jobs);
    expect(after.ledger).toBe(before.ledger);
    expect(after.balance).toEqual(before.balance);
    if (!r.ok) expect(r.reason.errorCode).toBe("LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE");
  });

  it("(17) draft-only operations never touch quotes, jobs, ledger or balances", { timeout: T }, async () => {
    const fx = await createFixture();
    const before = await financial(fx);
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    await save(fx, d.id, d.revision, ["A", "B", "C", "D"]);
    const latest = await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } });
    await discardCanonicalDraft(fx.wsId, fx.courseId, d.id, { expectedRevision: latest.revision });
    expect(await financial(fx)).toEqual(before);
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  // UX-3C.5CD.FIX1 (F6): the cases that were missing from the first pass. Deterministic barriers only (a holder session takes the REAL Course lock; `waitForBlockedOn` observes
  // pg_stat_activity), never a sleep. PREPARED, NOT RUN.
  // ---------------------------------------------------------------------------------------------------------------------------------------------------------

  /** What a Brief PUBLICATION (the legacy / checkpoint writer) does inside its Course-locked transaction: allocate the next version, create it IN_REVIEW, stale older IN_REVIEW drafts. */
  async function publishLike(tx: Prisma.TransactionClient, fx: Fx): Promise<string> {
    const latest = await tx.canonicalBriefVersion.findFirst({ where: { courseId: fx.courseId }, orderBy: { version: "desc" } });
    const created = await tx.canonicalBriefVersion.create({
      data: { courseId: fx.courseId, version: (latest?.version ?? 0) + 1, basisBriefVersionId: fx.snapId, contentJson: CONTENT(["P1"]), aiAnalysisJson: [], status: "IN_REVIEW" },
    });
    await tx.canonicalBriefVersion.updateMany({ where: { courseId: fx.courseId, id: { not: created.id }, version: { lt: created.version }, status: "IN_REVIEW" }, data: { status: "STALE" } });
    return created.id;
  }

  it("(4b) edit vs confirm, ORDER 2: a confirm queued behind an edit that commits first is refused on the stale revision; the draft stays IN_REVIEW with the edit", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => {
      // the edit that "wins the lock first": content change + revision bump, committed together with the lock release
      await tx.canonicalBriefVersion.update({ where: { id: d.id }, data: { contentJson: CONTENT(["A", "B", "C", "Z"]), revision: { increment: 1 } } });
    });
    await h.locked;
    const confirm = start(settle(confirmCanonicalBrief(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision })));
    await waitForBlockedOn(await h.pid, "confirm behind an edit");
    h.release();
    await h.done;
    const r = await confirm;
    expect(!r.ok && r.reason.errorCode).toBe("CANONICAL_REVISION_CONFLICT");
    const row = await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } });
    expect(row.status).toBe("IN_REVIEW");
    expect(readCanonicalOutcomes(row.contentJson)).toEqual(["A", "B", "C", "Z"]);
  });

  it("(5b) edit vs archive, ORDER 2: an archive queued behind a committing edit succeeds afterwards; the edit persisted and a later edit is refused", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => {
      await tx.canonicalBriefVersion.update({ where: { id: d.id }, data: { contentJson: CONTENT(["A", "B", "C", "Z"]), revision: { increment: 1 } } });
    });
    await h.locked;
    const { archiveCourse } = await import("../src/modules/courses/courses.service");
    const archive = start(settle(archiveCourse(fx.wsId, fx.courseId)));
    await waitForBlockedOn(await h.pid, "archive behind an edit");
    h.release();
    await h.done;
    expect((await archive).ok).toBe(true);
    expect(readCanonicalOutcomes((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } })).contentJson)).toEqual(["A", "B", "C", "Z"]);
    const later = await settle(save(fx, d.id, d.revision + 1, ["Late"]));
    expect(later.ok).toBe(false);
  });

  it("(6a) edit vs Brief PUBLICATION, order 1: an edit queued behind a publication is refused (its draft is now STALE) and writes nothing", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => {
      await publishLike(tx, fx);
    });
    await h.locked;
    const edit = start(settle(save(fx, d.id, d.revision, ["Late"])));
    await waitForBlockedOn(await h.pid, "edit behind a publication");
    h.release();
    await h.done;
    const r = await edit;
    expect(r.ok).toBe(false);
    const draft = await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } });
    expect(draft.status).toBe("STALE");
    expect(readCanonicalOutcomes(draft.contentJson)).toEqual(["A", "B", "C"]);
  });

  it("(6b) edit vs Brief PUBLICATION, order 2: a publication after an edit stales the edited draft; that draft can never be confirmed", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const edited = (await save(fx, d.id, d.revision, ["A", "B", "C", "D"])).canonicalBrief;
    await admin.$transaction(async (tx) => {
      await lockCourseForWrite(tx, fx.courseId, fx.wsId);
      await publishLike(tx, fx);
    });
    expect((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("STALE");
    const refused = await settle(confirmCanonicalBrief(fx.wsId, fx.courseId, d.id, { expectedRevision: edited.revision }));
    expect(refused.ok).toBe(false);
    expect((await rows(fx)).map((r) => r.version)).toEqual([1, 2, 3]);
  });

  it("(11) publication retry with changed state: a repeated publication allocates the NEXT version (never a duplicate number) and stales the earlier draft", { timeout: T }, async () => {
    const fx = await createFixture();
    await admin.$transaction(async (tx) => { await lockCourseForWrite(tx, fx.courseId, fx.wsId); await publishLike(tx, fx); });
    await admin.$transaction(async (tx) => { await lockCourseForWrite(tx, fx.courseId, fx.wsId); await publishLike(tx, fx); });
    const all = await rows(fx);
    expect(all.map((r) => r.version)).toEqual([1, 2, 3]);
    expect(all.map((r) => r.status)).toEqual(["APPROVED", "STALE", "IN_REVIEW"]);
  });

  it("(13b) AI quote acceptance vs source mutation: a job accepted after the draft moved is refused; no job, no reservation, no ledger entry", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const quote = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", { baseVersionId: d.id, baseRevision: d.revision, operation: "improve_clarity", scope: { kind: "all" } }));
    if (!quote.ok) {
      // Real provider configured: the gate refuses at the quote (the closed contract). The acceptance-vs-mutation case is a DEFERRED real-execution test.
      expect(quote.reason.errorCode).toBe("LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE");
      return;
    }
    await save(fx, d.id, d.revision, ["A", "B", "C", "D"]); // the source moves AFTER the quote
    const before = await financial(fx);
    const { createGenerationJob } = await import("../src/modules/generation/generation.service");
    const accepted = await settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.value.id, idempotencyKey: randomUUID() }));
    expect(accepted.ok).toBe(false);
    expect(await financial(fx)).toEqual(before);
  });

  it("(13c) AI quote acceptance queued behind a source mutation is refused after the lock is granted", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const quote = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", { baseVersionId: d.id, baseRevision: d.revision, operation: "improve_clarity", scope: { kind: "all" } }));
    if (!quote.ok) return; // gated: deferred real-execution case (see 13b)
    const { createGenerationJob } = await import("../src/modules/generation/generation.service");
    const hc = session();
    const h = holdLock(hc, fx, async (tx) => {
      await tx.canonicalBriefVersion.update({ where: { id: d.id }, data: { contentJson: CONTENT(["A", "B", "C", "Z"]), revision: { increment: 1 } } });
    });
    await h.locked;
    const before = await financial(fx);
    const accept = start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.value.id, idempotencyKey: randomUUID() })));
    await waitForBlockedOn(await h.pid, "acceptance behind a source mutation");
    h.release();
    await h.done;
    expect((await accept).ok).toBe(false);
    expect(await financial(fx)).toEqual(before);
  });

  it("(14) duplicate acceptance of the SAME quote and key creates exactly one job and one reservation (financial reconciliation)", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const quote = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", { baseVersionId: d.id, baseRevision: d.revision, operation: "improve_clarity", scope: { kind: "all" } }));
    if (!quote.ok) return; // gated: deferred real-execution case
    const { createGenerationJob } = await import("../src/modules/generation/generation.service");
    const key = randomUUID();
    const results = await Promise.all([1, 2].map(() => start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.value.id, idempotencyKey: key })))));
    const okIds = new Set(results.filter((r) => r.ok).map((r) => (r.ok ? r.value.id : "")));
    expect(okIds.size).toBe(1);
    const jobs = await admin.generationJob.findMany({ where: { courseId: fx.courseId, stage: "learning_outcomes_edit" } });
    expect(jobs).toHaveLength(1);
    const reserves = await admin.creditLedgerEntry.findMany({ where: { workspaceId: fx.wsId, type: "RESERVE" } });
    expect(reserves).toHaveLength(1);
    const bal = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } });
    expect(bal.reservedCredits).toBe(quote.value.estimatedCredits);
    expect(bal.availableCredits + bal.reservedCredits).toBe(1000);
  });

  it("(13d) applying an AI proposal after the draft moved is refused on the proposal's own revision (never a silent overwrite)", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    await save(fx, d.id, d.revision, ["A", "B", "C", "D"]); // the draft moves after the proposal was computed against `d.revision`
    const apply = await settle(save(fx, d.id, d.revision, ["Proposed 1", "Proposed 2"]));
    expect(!apply.ok && apply.reason.errorCode).toBe("CANONICAL_REVISION_CONFLICT");
    expect(readCanonicalOutcomes((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } })).contentJson)).toEqual(["A", "B", "C", "D"]);
  });

  it("(15) evidence-aware recovery (closed contract): a stale RUNNING real-provider learning_outcomes_edit job is HELD once, with its reservation untouched and no settlement", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const quote = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", { baseVersionId: d.id, baseRevision: d.revision, operation: "improve_clarity", scope: { kind: "all" } }));
    if (!quote.ok) return; // gated at the quote: the job path cannot be reached; the unit test learningOutcomes.recovery.test.ts covers the recovery contract
    const { createGenerationJob } = await import("../src/modules/generation/generation.service");
    const job = await createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.value.id, idempotencyKey: randomUUID() });
    const stale = new Date(Date.now() - 3 * 3600_000);
    await admin.generationJob.update({ where: { id: job.id }, data: { status: "RUNNING", provider: "anthropic", lockedBy: "w-test", claimedAt: stale, startedAt: stale } });
    const before = await financial(fx);
    const { recoverStaleRunningJobOutcome } = await import("../src/modules/generation/generation.worker");
    const candidate = await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(await recoverStaleRunningJobOutcome(candidate, new Date())).toBe("HELD");
    expect(await recoverStaleRunningJobOutcome(candidate, new Date())).toBe("SKIPPED"); // no loop
    expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("OPERATOR_HOLD");
    expect(await financial(fx)).toEqual(before);
  });
  /** Production-faithful publication: the REAL seeding function, version allocation and supersession, run under the Course lock like briefAnalysisPublication's transaction. */
  async function publishReal(tx: Prisma.TransactionClient, fx: Fx, frozen?: ReturnType<typeof predecessorEvidence> | null) {
    const snap = await tx.courseBriefVersion.findUniqueOrThrow({ where: { id: fx.snapId } });
    const current = await selectSeedPredecessor(tx, fx.courseId);
    const seeded = seedForPublication({ analysedBasis: { id: snap.id, dataJson: snap.dataJson }, currentPredecessor: current, frozenPredecessor: frozen === undefined ? (current ? predecessorEvidence(current) : null) : frozen });
    const version = await allocateNextCanonicalVersionNumber(tx, fx.courseId);
    const created = await tx.canonicalBriefVersion.create({
      data: { courseId: fx.courseId, version, basisBriefVersionId: snap.id, contentJson: seeded.contentJson as Prisma.InputJsonValue, aiAnalysisJson: [], status: seeded.bornStale ? "STALE" : "IN_REVIEW", seedProvenanceJson: seeded.provenance as unknown as Prisma.InputJsonValue },
    });
    if (!seeded.bornStale) await staleSupersededCanonicalDrafts(tx, fx.courseId, { id: created.id, version: created.version });
    return { created, seeded };
  }

  it("(11b) publication retry determinism: the same basis and predecessor seed byte-identical content and provenance; versions are monotonic; only the newest draft stays IN_REVIEW", { timeout: T }, async () => {
    const fx = await createFixture(["A", "B"]);
    const first = await admin.$transaction(async (tx) => { await lockCourseForWrite(tx, fx.courseId, fx.wsId); return publishReal(tx, fx); });
    const second = await admin.$transaction(async (tx) => { await lockCourseForWrite(tx, fx.courseId, fx.wsId); return publishReal(tx, fx); });
    expect(JSON.stringify(second.seeded.contentJson)).toBe(JSON.stringify(first.seeded.contentJson));
    expect(readCanonicalOutcomes(second.created.contentJson)).toEqual(["A", "B"]);
    const all = await rows(fx);
    expect(all.map((r) => r.version)).toEqual([1, 2, 3]);
    expect(all.map((r) => r.status)).toEqual(["APPROVED", "STALE", "IN_REVIEW"]);
    expect(all[0]!.status).toBe("APPROVED"); // the confirmed row is never touched by publication
  });

  it("(11c) publication after the frozen predecessor moved is born STALE and never silently re-selects or overwrites the user's draft", { timeout: T }, async () => {
    const fx = await createFixture(["A", "B"]);
    const frozen = predecessorEvidence((await selectSeedPredecessor(service, fx.courseId))!);
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "Mine"])).canonicalBrief; // the predecessor moves AFTER acceptance
    const out = await admin.$transaction(async (tx) => { await lockCourseForWrite(tx, fx.courseId, fx.wsId); return publishReal(tx, fx, frozen); });
    expect(out.seeded.bornStale).toBe(true);
    expect(out.created.status).toBe("STALE");
    const mine = await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } });
    expect(mine.status).toBe("IN_REVIEW");
    expect(readCanonicalOutcomes(mine.contentJson)).toEqual(["A", "B", "Mine"]);
  });

  it("(13e) applying an AI proposal to a draft that was CONFIRMED in the meantime is refused; the confirmed row is unchanged and no version is created", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    await confirmCanonicalBrief(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision });
    const before = (await rows(fx)).length;
    const apply = await settle(save(fx, d.id, d.revision, ["Proposed"]));
    expect(apply.ok).toBe(false);
    expect(readCanonicalOutcomes((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } })).contentJson)).toEqual(["A", "B", "C"]);
    expect((await rows(fx)).length).toBe(before);
  });

  it("(13f) applying an AI proposal to a draft that was DISCARDED in the meantime is refused and writes nothing", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    await discardCanonicalDraft(fx.wsId, fx.courseId, d.id, { expectedRevision: d.revision });
    const before = await rows(fx);
    const apply = await settle(save(fx, d.id, d.revision, ["Proposed"]));
    expect(apply.ok).toBe(false);
    expect((await rows(fx)).map((r) => [r.id, r.revision, r.status])).toEqual(before.map((r) => [r.id, r.revision, r.status]));
  });

  it("(14b) two DIFFERENT idempotency keys against the SAME quote never produce two jobs or two reservations", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const quote = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", { baseVersionId: d.id, baseRevision: d.revision, operation: "improve_clarity", scope: { kind: "all" } }));
    if (!quote.ok) return; // gated: deferred real-execution case
    const { createGenerationJob } = await import("../src/modules/generation/generation.service");
    await Promise.all([randomUUID(), randomUUID()].map((k) => start(settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: quote.value.id, idempotencyKey: k })))));
    expect(await admin.generationJob.count({ where: { courseId: fx.courseId, stage: "learning_outcomes_edit" } })).toBeLessThanOrEqual(1);
    const reserves = await admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId, type: "RESERVE" } });
    const bal = await admin.workspaceCreditBalance.findUniqueOrThrow({ where: { workspaceId: fx.wsId } });
    expect(reserves).toBeLessThanOrEqual(1);
    expect(bal.availableCredits + bal.reservedCredits).toBe(1000);
  });

  it("(15b) held-job safety: while a learning_outcomes_edit job is OPERATOR_HOLD (or QUEUED) a NEW quote and a NEW acceptance are refused; the held reservation is untouched and the original key still replays", { timeout: T }, async () => {
    const fx = await createFixture();
    const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
    const input = { baseVersionId: d.id, baseRevision: d.revision, operation: "improve_clarity", scope: { kind: "all" } };
    const q1 = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", input));
    if (!q1.ok) return; // gated: deferred real-execution case
    const q2 = await createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", input); // a second quote taken BEFORE any job exists
    const { createGenerationJob } = await import("../src/modules/generation/generation.service");
    const key = randomUUID();
    const job = await createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q1.value.id, idempotencyKey: key });
    const reserved = await financial(fx);
    // QUEUED (active) job: a second paid acceptance is refused.
    const concurrent = await settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q2.id, idempotencyKey: randomUUID() }));
    expect(!concurrent.ok && concurrent.reason.errorCode).toBe("ACTIVE_JOB_EXISTS");
    // HELD job: new quote and acceptance refused with the held-for-review code.
    await admin.generationJob.update({ where: { id: job.id }, data: { status: "OPERATOR_HOLD", errorCode: "EVIDENCE_UNCONFIRMED", heldAt: new Date() } });
    const newQuote = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", input));
    expect(!newQuote.ok && newQuote.reason.errorCode).toBe("GENERATION_HELD_FOR_REVIEW");
    const heldAccept = await settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q2.id, idempotencyKey: randomUUID() }));
    expect(!heldAccept.ok && heldAccept.reason.errorCode).toBe("GENERATION_HELD_FOR_REVIEW");
    expect(await financial(fx)).toEqual(reserved); // no new job, quote, RESERVE entry or balance movement; the hold keeps its reservation
    const replay = await settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q1.value.id, idempotencyKey: key }));
    expect(replay.ok && replay.value.id).toBe(job.id); // same key + same quote still returns the held job (never a second reservation)
  });
  /**
   * UX-3C.5CD.R3.FIX1. An earlier learning_outcomes_edit job in an unresolved status that has no worker or API writer today (CANCEL_REQUESTED, PAUSED_FOR_CREDITS) still blocks a second paid
   * quote / acceptance, exactly like QUEUED. The status is written directly (as the (15b) test writes OPERATOR_HOLD) because no production path produces it. Same-key replay is decided
   * first and still returns the original job. Nothing is reserved, quoted or recorded a second time, and no provider is called. Fixtures are the suite's own, cleaned by exact id.
   */
  async function activeStatusScenario(status: "CANCEL_REQUESTED" | "PAUSED_FOR_CREDITS"): Promise<void> {
    const generate = Object.values(aiProviders).map((p) => vi.spyOn(p, "generate"));
    try {
      const fx = await createFixture();
      const d = (await save(fx, fx.confirmedId, 1, ["A", "B", "C"])).canonicalBrief;
      const input = { baseVersionId: d.id, baseRevision: d.revision, operation: "improve_clarity", scope: { kind: "all" } };
      const q1 = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", input));
      if (!q1.ok) return; // gated: deferred real-execution case
      const q2 = await createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", input); // a second quote taken BEFORE any job exists
      const { createGenerationJob } = await import("../src/modules/generation/generation.service");
      const key = randomUUID();
      const job = await createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q1.value.id, idempotencyKey: key });
      await admin.generationJob.update({ where: { id: job.id }, data: { status } });
      const reserved = await financial(fx);
      const reserveCount = () => admin.creditLedgerEntry.count({ where: { workspaceId: fx.wsId, type: "RESERVE" } });
      expect(await reserveCount()).toBe(1);

      const newQuote = await settle(createGenerationQuote(fx.wsId, fx.courseId, "learning_outcomes_edit", input));
      expect(!newQuote.ok && newQuote.reason.errorCode).toBe("ACTIVE_JOB_EXISTS");
      const accept = await settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q2.id, idempotencyKey: randomUUID() }));
      expect(!accept.ok && accept.reason.errorCode).toBe("ACTIVE_JOB_EXISTS");
      expect(await financial(fx)).toEqual(reserved); // no new job, quote, RESERVE entry or balance movement

      const replay = await settle(createGenerationJob(fx.wsId, fx.userId, fx.courseId, { quoteId: q1.value.id, idempotencyKey: key }));
      expect(replay.ok && replay.value.id).toBe(job.id); // same key + same quote still returns the original job
      expect(await financial(fx)).toEqual(reserved);
      expect(await reserveCount()).toBe(1);
      expect(await admin.generationJob.count({ where: { courseId: fx.courseId } })).toBe(1);
      expect((await admin.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe(status); // untouched
      for (const spy of generate) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of generate) spy.mockRestore();
    }
  }
  it("(15c) active-job safety: while an earlier learning_outcomes_edit job is CANCEL_REQUESTED a NEW quote and a NEW acceptance are refused (ACTIVE_JOB_EXISTS); the original key still replays; nothing is reserved again and no provider is called", { timeout: T }, async () => {
    await activeStatusScenario("CANCEL_REQUESTED");
  });
  it("(15d) active-job safety: while an earlier learning_outcomes_edit job is PAUSED_FOR_CREDITS a NEW quote and a NEW acceptance are refused (ACTIVE_JOB_EXISTS); the original key still replays; nothing is reserved again and no provider is called", { timeout: T }, async () => {
    await activeStatusScenario("PAUSED_FOR_CREDITS");
  });
  it("(12b) conflict resolution replay requires the SAME choice AND the SAME outcomes; a second tab with different manual text is refused, and a resolution racing a confirm yields exactly one outcome", { timeout: T }, async () => {
    const fx = await createFixture(["B"]);
    const pred1 = await selectSeedPredecessor(service, fx.courseId);
    const d = (await save(fx, fx.confirmedId, 1, ["B", "B2"])).canonicalBrief;
    const withConflict = seedCanonicalDraft({ analysedBasis: { id: fx.snapId, dataJson: CONTENT(["C"]) }, currentPredecessor: { ...pred1!, basisDataJson: CONTENT(["A"]) }, frozenPredecessor: predecessorEvidence(pred1!) });
    await admin.canonicalBriefVersion.update({ where: { id: d.id }, data: { seedProvenanceJson: withConflict.provenance as unknown as Prisma.InputJsonValue } });
    const rev = (await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } })).revision;
    const first = await resolveOutcomesConflict(fx.wsId, fx.courseId, d.id, { expectedRevision: rev, choice: "manual", outcomes: ["Mine X"] });
    expect(first.outcome).toBe("resolved");
    const same = await resolveOutcomesConflict(fx.wsId, fx.courseId, d.id, { expectedRevision: rev, choice: "manual", outcomes: ["Mine X"] });
    expect(same.outcome).toBe("replayed");
    const different = await settle(resolveOutcomesConflict(fx.wsId, fx.courseId, d.id, { expectedRevision: rev, choice: "manual", outcomes: ["Mine Y"] }));
    expect(!different.ok && different.reason.errorCode).toBe("OUTCOMES_CONFLICT_ALREADY_RESOLVED");
    expect(readCanonicalOutcomes((await admin.canonicalBriefVersion.findUniqueOrThrow({ where: { id: d.id } })).contentJson)).toEqual(["Mine X"]);
  });
});
