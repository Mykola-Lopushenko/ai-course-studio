/**
 * A minimal in-memory stand-in for the parts of PrismaClient this codebase
 * actually calls. the original build environment has no live Postgres to test against, so
 * tests substitute this for "../../src/lib/prisma" via vi.mock and assert
 * against real HTTP requests through the real Express app - only the DB
 * layer is faked, everything else (session hashing, cookies, CSRF,
 * validation, route wiring) runs for real. Not a general Prisma emulator:
 * it implements exactly the query shapes this codebase issues, nothing more.
 *
 * Task 3A additions (generationQuote, generationJob, creditLedgerEntry,
 * workspaceCreditBalance) preserve the same real-Postgres semantics the
 * production code actually depends on for correctness under concurrency:
 * `updateMany` with a conditional WHERE clause only mutates rows matching
 * that WHERE at the moment it runs and reports how many it affected via
 * `count` - exactly the "atomic compare-and-swap" contract
 * billing.service.ts's reserveCredits and generation.worker.ts's
 * claimNextJob depend on. Because each fake method below does its
 * read-check-write synchronously (no `await` between reading current state
 * and mutating it), two "concurrent" calls issued via Promise.all() in a
 * test cannot interleave mid-operation - the same atomicity guarantee a
 * single-statement conditional UPDATE gives under real Postgres row
 * locking, for the same underlying reason (no other code can run between
 * the read and the write of one synchronous turn).
 *
 * Task 3B additions (artifact, sourceMaterial, canonicalBriefVersion,
 * recommendationDecision, clarificationQuestion, researchRun, source, claim,
 * citation, strategyVersion, strategyOption, plus course.findUnique and
 * course.update's new approvedStrategyVersionId field) follow the exact same
 * "implement only the query shapes actually issued" principle - see each
 * new module's service file for what it calls.
 */
import { randomUUID } from "node:crypto";

interface FakeUser {
  id: string;
  email: string;
  name: string | null;
  locale: string;
  timezone: string;
  status: string;
  emailVerifiedAt: Date | null;
  createdAt: Date;
}
interface FakeWorkspace {
  id: string;
  ownerId: string;
  name: string;
  createdAt: Date;
}
interface FakeOAuthAccount {
  id: string;
  userId: string;
  provider: string;
  providerAccountId: string;
  email: string | null;
  createdAt: Date;
}
interface FakeSession {
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: Date;
  expiresAt: Date;
}
interface FakeCourse {
  id: string;
  workspaceId: string;
  title: string;
  status: "DRAFT" | "IN_PROGRESS" | "COMPLETED" | "ARCHIVED";
  language: string;
  format: string | null;
  currentStage: string | null;
  description: string | null;
  targetAudience: string | null;
  estimatedLengthHours: number | null;
  destinationPlatform: string | null;
  intakeDraft: unknown;
  intakeCompletedAt: Date | null;
  approvedStrategyVersionId: string | null;
  // Task 5. Same pattern as approvedStrategyVersionId above.
  approvedOutlineVersionId: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
interface FakeCourseBriefVersion {
  id: string;
  courseId: string;
  version: number;
  dataJson: unknown;
  submittedAt: Date;
}

type GenerationJobStatus =
  | "QUEUED"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "FAILED_VALIDATION"
  | "PAUSED_FOR_CREDITS"
  | "CANCEL_REQUESTED"
  | "CANCELLED";

interface FakeGenerationQuote {
  id: string;
  workspaceId: string;
  courseId: string;
  stage: string;
  estimatedCredits: number;
  costDriversJson: unknown;
  expiresAt: Date;
  createdAt: Date;
}

interface FakeGenerationJob {
  id: string;
  courseId: string;
  userId: string;
  stage: string;
  targetType: string | null;
  targetId: string | null;
  inputSnapshot: unknown;
  promptVersionId: string | null;
  provider: string | null;
  model: string | null;
  status: GenerationJobStatus;
  attempt: number;
  quoteId: string;
  idempotencyKey: string;
  errorCode: string | null;
  errorMessage: string | null;
  externalRef: string | null;
  claimedAt: Date | null;
  lockedBy: string | null;
  // Design decision 8: denormalized snapshot of the actual whole-credit
  // charge, mirroring GenerationJob.actualCreditsUsed (see schema.prisma).
  // Initialized to null in create() below; set via update()'s existing
  // Object.assign semantics when a test simulates a succeeded job.
  actualCreditsUsed: number | null;
  // TASK "AI-ASSISTED SCRIPT EDITING": mirrors GenerationJob.resultPayloadJson
  // (schema.prisma) - a narrow, validated RESULT payload for a stage whose
  // success is a user-facing proposal rather than an immediately-persisted
  // domain row (today: only "script_edit"). Not set in create() below
  // (defaults to undefined, same as a fresh real row's null); written via
  // update()'s existing Object.assign semantics when generation.worker.ts's
  // success transaction persists a stage's result payload.
  resultPayloadJson?: unknown;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}

type CreditTransactionType = "GRANT" | "RESERVE" | "CHARGE" | "RELEASE" | "REFUND" | "ADJUSTMENT" | "EXPIRATION";

interface FakeCreditLedgerEntry {
  id: string;
  workspaceId: string;
  type: CreditTransactionType;
  amount: number;
  currencyEquivalent: unknown;
  jobId: string | null;
  quoteId: string | null;
  expiresAt: Date | null;
  metadataJson: unknown;
  createdAt: Date;
}

interface FakeWorkspaceCreditBalance {
  workspaceId: string;
  availableCredits: number;
  reservedCredits: number;
  updatedAt: Date;
}

// TASK 13B (Credit Packages + Stripe Checkout).
type PurchaseStatus = "PENDING" | "COMPLETED" | "FAILED";

interface FakePurchase {
  id: string;
  workspaceId: string;
  userId: string;
  packageId: string;
  credits: number;
  amountUsdCents: number;
  currency: string;
  status: PurchaseStatus;
  providerCheckoutSessionId: string;
  providerPaymentIntentId: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

// --- Task 3B ---

type StageStatus = "NOT_STARTED" | "IN_REVIEW" | "APPROVED" | "STALE" | "WAIVED";

interface FakeArtifact {
  id: string;
  workspaceId: string;
  type: string;
  storageKey: string;
  size: number;
  mimeType: string;
  checksum: string;
  status: string;
  createdAt: Date;
}

interface FakeSourceMaterial {
  id: string;
  courseId: string;
  kind: "UPLOAD" | "LINK" | "NOTE";
  artifactId: string | null;
  url: string | null;
  noteText: string | null;
  title: string | null;
  status: "PENDING" | "READY" | "FAILED";
  failureReason: string | null;
  createdAt: Date;
}

interface FakeCanonicalBriefVersion {
  id: string;
  courseId: string;
  version: number;
  basisBriefVersionId: string | null;
  contentJson: unknown;
  aiAnalysisJson: unknown;
  status: StageStatus;
  confirmedAt: Date | null;
  createdAt: Date;
  /** UX-3C.5C/5D: monotonic draft revision (DB default 1), seed provenance and the explicit discard marker. */
  revision?: number;
  seedProvenanceJson?: unknown;
  discardedAt?: Date | null;
}

interface FakeRecommendationDecision {
  id: string;
  canonicalBriefVersionId: string;
  recommendationKey: string;
  action: "PENDING" | "ACCEPTED" | "EDITED" | "IGNORED";
  editedValueJson: unknown;
  decidedAt: Date | null;
  createdAt: Date;
}

interface FakeClarificationQuestion {
  id: string;
  canonicalBriefVersionId: string;
  question: string;
  reasonContext: string | null;
  answerText: string | null;
  status: "PENDING" | "ANSWERED" | "SKIPPED";
  answeredAt: Date | null;
  createdAt: Date;
}

interface FakeResearchRun {
  id: string;
  courseId: string;
  canonicalBriefVersionId: string | null;
  generationJobId: string | null;
  version: number;
  scopeJson: unknown;
  status: StageStatus;
  createdAt: Date;
}

interface FakeSource {
  id: string;
  researchRunId: string;
  url: string;
  title: string | null;
  publisher: string | null;
  publishedAt: Date | null;
  retrievedAt: Date;
}

interface FakeClaim {
  id: string;
  researchRunId: string;
  text: string;
  type: string;
  confidence: string | null;
  reviewStatus: string;
}

interface FakeCitation {
  id: string;
  claimId: string;
  sourceId: string;
  excerpt: string | null;
  locator: string | null;
}

interface FakeStrategyVersion {
  id: string;
  courseId: string;
  canonicalBriefVersionId: string;
  researchRunId: string | null;
  generationJobId: string | null;
  version: number;
  inputsJson: unknown;
  strategyJson: unknown;
  approvalStatus: StageStatus;
  selectedOptionId: string | null;
  approvedAt: Date | null;
  createdAt: Date;
}

interface FakeStrategyOption {
  id: string;
  strategyVersionId: string;
  label: string;
  generatedContentJson: unknown;
  editedContentJson: unknown;
  createdAt: Date;
}

// --- Task 4 ---

interface FakeOutlineVersion {
  id: string;
  courseId: string;
  canonicalBriefVersionId: string;
  researchRunId: string | null;
  strategyVersionId: string | null;
  generationJobId: string | null;
  version: number;
  title: string;
  summary: string | null;
  status: StageStatus;
  totalDuration: number | null;
  createdAt: Date;
}

interface FakeModule {
  id: string;
  courseId: string;
  outlineVersionId: string;
  order: number;
  title: string;
  objective: string | null;
  duration: number | null;
  // Task 10 (Outline Workspace).
  reviewStatus: string;
  forkedFromId: string | null;
}

interface FakeLesson {
  id: string;
  courseId: string;
  moduleId: string;
  order: number;
  title: string;
  objective: string | null;
  duration: number | null;
  metadataJson: unknown;
  // Task 10 (Outline Workspace).
  reviewStatus: string;
  forkedFromId: string | null;
  // Task 5. Same single-explicit-pointer pattern as
  // Course.approvedStrategyVersionId/approvedOutlineVersionId.
  approvedScriptVersionId: string | null;
  // Task 6. Same pattern, one stage further down the pipeline.
  approvedSlideDeckVersionId: string | null;
  // Task 14 (Voice Generation). Same pattern, one stage further down -
  // optional approval (Decision 6), not a generation-readiness gate.
  approvedAudioVersionId: string | null;
  // TASK 15A (Video Generation Foundation). Same pattern, one stage
  // further down - optional approval, not a generation-readiness gate.
  approvedVideoVersionId: string | null;
  // TASK "REDESIGN SCRIPT RESTORE - SWITCH CURRENT VERSION INSTEAD OF
  // COPYING IT": same single-explicit-pointer pattern, tracking a
  // different concept from approvedScriptVersionId - see that field's
  // schema.prisma doc comment for the full rationale.
  currentScriptVersionId: string | null;
  // TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT EVER
  // REUSING VERSION NUMBERS": the lesson's persistent, monotonically
  // increasing counter of the last ScriptVersion.version number ever
  // allocated - see that field's schema.prisma doc comment for the full
  // rationale. Only ever read and incremented by exactly 1 via the
  // `{ increment: 1 }` update shape below (never set directly, mirroring
  // how editScriptVersion/handleScriptSuccess use it in production).
  lastScriptVersionNumber: number;
}

// Task 10 (Outline Workspace), decision 3: MVP Topic shape only.
interface FakeTopic {
  id: string;
  lessonId: string;
  order: number;
  title: string;
}

// Task 10 (Outline Workspace), decision 7: the Approval model (already in
// schema.prisma since before this task; the fake DB gains a table for it
// only now, because this is the first code path that actually writes to
// it).
interface FakeApproval {
  id: string;
  entityType: string;
  entityId: string;
  versionId: string;
  userId: string;
  decision: string;
  comment: string | null;
  createdAt: Date;
}

interface FakeScriptVersion {
  id: string;
  lessonId: string;
  courseId: string;
  outlineVersionId: string;
  generationJobId: string | null;
  version: number;
  contentJson: unknown;
  instructions: string | null;
  status: StageStatus;
  wordCount: number | null;
  durationSeconds: number | null;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface FakeSlideDeckVersion {
  id: string;
  lessonId: string;
  courseId: string;
  scriptVersionId: string;
  generationJobId: string | null;
  version: number;
  slideJson: unknown;
  instructions: string | null;
  status: StageStatus;
  // Task 7.
  pptxArtifactId: string | null;
  pptxMimeType: string | null;
  pptxFileSize: number | null;
  pptxRenderedAt: Date | null;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// TASK 14 (Voice Generation): AudioVersion is now a real, written model -
// same shape as FakeSlideDeckVersion above, matching schema.prisma's
// AudioVersion model one stage further up the pipeline.
interface FakeAudioVersion {
  id: string;
  lessonId: string;
  courseId: string;
  scriptVersionId: string;
  generationJobId: string | null;
  version: number;
  voiceId: string | null;
  voiceSettingsJson: unknown;
  instructions: string | null;
  durationSeconds: number | null;
  audioArtifactId: string | null;
  audioMimeType: string | null;
  audioFileSize: number | null;
  audioGeneratedAt: Date | null;
  status: StageStatus;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// TASK 15A (Video Generation Foundation): VideoVersion is now a real,
// written model - same shape convention as FakeSlideDeckVersion/
// FakeAudioVersion above, matching schema.prisma's activated VideoVersion
// model one stage further up the pipeline. Pinned to TWO upstream version
// ids (deckVersionId/audioVersionId) rather than one scriptVersionId.
interface FakeVideoVersion {
  id: string;
  lessonId: string;
  courseId: string;
  deckVersionId: string;
  audioVersionId: string;
  generationJobId: string | null;
  version: number;
  settingsJson: unknown;
  durationSeconds: number | null;
  videoArtifactId: string | null;
  videoMimeType: string | null;
  videoFileSize: number | null;
  videoGeneratedAt: Date | null;
  status: StageStatus;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** R3 Fix3: the claim eligibility predicate is a NULL-safe OR of exactly these four clause shapes (see notDueManagedPublicationFilter). */
type ClaimEligibilityClause =
  | { stage: { not: string } }
  | { briefAnalysisResultCheckpoint: { is: null | { nextPublishAt: null | { lte: Date } } } };
type KeysetClause = { claimedAt: Date | { gt: Date }; id?: { gt: string } };
type NotDueManagedWhere = { OR?: ClaimEligibilityClause[] };
type JobUpdateWhere = {
  id?: string;
  status?: GenerationJobStatus;
  lockedBy?: string | null;
  claimedAt?: Date | null | { lt: Date };
} & NotDueManagedWhere;

const isClaimEligibilityClause = (c: unknown): c is ClaimEligibilityClause =>
  typeof c === "object" && c !== null && ("stage" in c || "briefAnalysisResultCheckpoint" in c);

/**
 * R3 Fix3 (F44): evaluates the claim-time NULL-safe eligibility disjunction against the fake checkpoint table (true = the job is eligible). Only the four known clause
 * shapes are understood; anything else THROWS (never a permissive match). Semantics mirror PostgreSQL for these shapes: `stage: { not }` is a plain inequality,
 * `is: null` means NO checkpoint row, `is: { nextPublishAt: null }` means a row WITH a NULL schedule, and `lte` is false for a NULL schedule.
 */
function passesNotDueManagedFilter(j: { id: string; stage: string }, or: NotDueManagedWhere["OR"]): boolean {
  if (or === undefined) return true;
  // Validate EVERY clause first (a short-circuiting match must never hide an unmodelled shape).
  for (const clause of or) {
    if ("stage" in clause) {
      if (typeof clause.stage?.not !== "string") throw new Error("fake-prisma: unsupported stage predicate in the claim eligibility filter");
    } else if ("briefAnalysisResultCheckpoint" in clause) {
      const is = clause.briefAnalysisResultCheckpoint.is;
      const ok = is === null || (typeof is === "object" && "nextPublishAt" in is && (is.nextPublishAt === null || is.nextPublishAt?.lte instanceof Date));
      if (!ok) throw new Error("fake-prisma: unsupported checkpoint predicate in the claim eligibility filter");
    } else {
      throw new Error("fake-prisma: unsupported clause in the claim eligibility filter");
    }
  }
  const cp = db.briefAnalysisCheckpoints.find((c) => c.jobId === j.id);
  return or.some((clause) => {
    if ("stage" in clause) return j.stage !== clause.stage.not;
    const is = clause.briefAnalysisResultCheckpoint.is;
    if (is === null) return cp === undefined;
    if (cp === undefined) return false;
    const next = is.nextPublishAt;
    if (next === null) return cp.nextPublishAt === null || cp.nextPublishAt === undefined;
    return cp.nextPublishAt instanceof Date && cp.nextPublishAt.getTime() <= next.lte.getTime();
  });
}

export const db = {
  users: [] as FakeUser[],
  workspaces: [] as FakeWorkspace[],
  oauthAccounts: [] as FakeOAuthAccount[],
  sessions: [] as FakeSession[],
  courses: [] as FakeCourse[],
  courseBriefVersions: [] as FakeCourseBriefVersion[],
  generationQuotes: [] as FakeGenerationQuote[],
  generationJobs: [] as FakeGenerationJob[],
  // A.4A.2b additive: only the columns the lifecycle code reads (state + job association).
  briefAnalysisCheckpoints: [] as { id: string; jobId: string; state: "PENDING_PUBLICATION" | "PUBLISHED" | "ABANDONED"; nextPublishAt?: Date | null }[],
  creditLedgerEntries: [] as FakeCreditLedgerEntry[],
  workspaceCreditBalances: [] as FakeWorkspaceCreditBalance[],
  purchases: [] as FakePurchase[],
  artifacts: [] as FakeArtifact[],
  sourceMaterials: [] as FakeSourceMaterial[],
  canonicalBriefVersions: [] as FakeCanonicalBriefVersion[],
  recommendationDecisions: [] as FakeRecommendationDecision[],
  clarificationQuestions: [] as FakeClarificationQuestion[],
  researchRuns: [] as FakeResearchRun[],
  sources: [] as FakeSource[],
  claims: [] as FakeClaim[],
  citations: [] as FakeCitation[],
  strategyVersions: [] as FakeStrategyVersion[],
  strategyOptions: [] as FakeStrategyOption[],
  outlineVersions: [] as FakeOutlineVersion[],
  modules: [] as FakeModule[],
  lessons: [] as FakeLesson[],
  // Task 10 (Outline Workspace).
  topics: [] as FakeTopic[],
  approvals: [] as FakeApproval[],
  scriptVersions: [] as FakeScriptVersion[],
  slideDeckVersions: [] as FakeSlideDeckVersion[],
  audioVersions: [] as FakeAudioVersion[],
  // B5.6 (F49): minimal rows - only the foreign key to ScriptVersion matters to the deletion guard.
  slidePlanVersions: [] as { id: string; scriptVersionId: string }[],
  slidePlanReviewDecisions: [] as { id: string; scriptVersionId: string }[],
  videoVersions: [] as FakeVideoVersion[],
  // R3-4D.3.C (test-only): minimal provider-attempt rows, read ONLY by the recovery guard's raw query below.
  providerExecutionAttempts: [] as FakeProviderAttempt[],
};

/** R3-4D.3.C test-only. Just the columns the stale-recovery guard reads. */
export type FakeProviderAttempt = {
  jobId: string;
  state: "SEND_AUTHORIZED" | "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST" | "UNKNOWN_COST" | "PROVEN_NOT_SENT" | (string & {});
  inFlightUntil: Date;
};

/**
 * R3-4D.3.C test-only. The fake's stand-in for PostgreSQL `clock_timestamp()`. null = the real time. It is deliberately separate from the
 * process clock the worker reads (Date.now / new Date), so a test can prove the guard decides lease expiry from the DATABASE clock.
 * Reset by resetFakeDb(); tests must set it back (resetFakeDb in beforeEach is sufficient).
 */
export const fakeDbClock: { nowMs: number | null } = { nowMs: null };

export function resetFakeDb() {
  db.users.length = 0;
  db.workspaces.length = 0;
  db.oauthAccounts.length = 0;
  db.sessions.length = 0;
  db.courses.length = 0;
  db.courseBriefVersions.length = 0;
  db.generationQuotes.length = 0;
  db.generationJobs.length = 0;
  db.briefAnalysisCheckpoints.length = 0;
  db.creditLedgerEntries.length = 0;
  db.workspaceCreditBalances.length = 0;
  db.purchases.length = 0;
  db.artifacts.length = 0;
  db.sourceMaterials.length = 0;
  db.canonicalBriefVersions.length = 0;
  db.recommendationDecisions.length = 0;
  db.clarificationQuestions.length = 0;
  db.researchRuns.length = 0;
  db.sources.length = 0;
  db.claims.length = 0;
  db.citations.length = 0;
  db.strategyVersions.length = 0;
  db.strategyOptions.length = 0;
  db.outlineVersions.length = 0;
  db.modules.length = 0;
  db.lessons.length = 0;
  db.topics.length = 0;
  db.approvals.length = 0;
  db.scriptVersions.length = 0;
  db.slideDeckVersions.length = 0;
  db.audioVersions.length = 0;
  db.slidePlanVersions.length = 0;
  db.slidePlanReviewDecisions.length = 0;
  db.videoVersions.length = 0;
  db.providerExecutionAttempts.length = 0;
  fakeDbClock.nowMs = null;
}

function id() {
  return randomUUID();
}

/** A P2002-shaped error, close enough for code that only checks err.code. */
class FakeUniqueConstraintError extends Error {
  code = "P2002";
  constructor(target: string) {
    super(`Unique constraint failed on the fields: (\`${target}\`)`);
  }
}

/** Applies a Prisma-style {increment:n} / {decrement:n} / plain-value field update. */
function applyNumberOp(current: number, op: number | { increment?: number; decrement?: number }): number {
  if (typeof op === "number") return op;
  if (op.increment !== undefined) return current + op.increment;
  if (op.decrement !== undefined) return current - op.decrement;
  return current;
}

/**
 * Applies a Partial<Lesson>-shaped update (including the `{ increment }`
 * numeric-op shape) to one already-found lesson row in place - shared by
 * `lesson.update` and `lesson.updateMany` below so there is one definition
 * of "how a Lesson field update is applied," not two independently
 * drifting copies.
 *
 * BUGFIX (regression found while diagnosing "generates a script using the
 * approved outline version..." and ~60 related failures, all surfacing as
 * the GenerationJob ending FAILED): `lastScriptVersionNumber Int
 * @default(0)` is NOT NULL with a schema-level default in Postgres, so a
 * real row can never actually have a missing/NULL value for it - any
 * INSERT that doesn't mention the column still gets 0 from the database
 * itself, never undefined. But many existing test helpers in this file
 * (scripts.test.ts's seedApprovedOutline, among others) build a Lesson row
 * as a hand-written object literal pushed directly onto `db.lessons`,
 * rather than going through this fake's own `lesson.create` (which DOES
 * set the `0` default - see FakeLesson's doc comment on this field). That
 * bypasses the default the same way a raw INSERT naming only some columns
 * would in Postgres - except Postgres fills the gap and this in-memory
 * array literal just leaves the property absent (`undefined`), which is
 * the actual fake-vs-production divergence, not a bug in these
 * pre-existing test fixtures (none of them has ever needed to know about a
 * field production code didn't yet read/write). Treating a
 * missing/non-numeric existing value as the column's own default (0)
 * before incrementing - as this does - is what makes the fake behave like
 * the real, schema-enforced NOT NULL column it stands in for, instead of
 * an `Object.assign`-style literal object replacing the field outright
 * (the original gap this increment handling exists to close) or a hard
 * throw that has no counterpart in real Postgres at all. This only ever
 * applies to `lastScriptVersionNumber` today (the only field any
 * production code increments on Lesson); if a future field adopts the same
 * `{ increment }` pattern with a non-zero schema default, this generic
 * fallback would need a per-field default table instead of a bare `?? 0`.
 */
function applyLessonFieldUpdate(
  lesson: FakeLesson,
  data: Partial<{ [K in keyof FakeLesson]: FakeLesson[K] | { increment: number } }>,
) {
  for (const [key, value] of Object.entries(data)) {
    if (value !== null && typeof value === "object" && "increment" in (value as { increment?: unknown })) {
      const existing = (lesson as Record<string, unknown>)[key];
      const current = typeof existing === "number" ? existing : 0;
      (lesson as Record<string, unknown>)[key] = current + (value as { increment: number }).increment;
    } else {
      (lesson as Record<string, unknown>)[key] = value;
    }
  }
}

function inList<T>(value: T, filter: { in: T[] } | T | undefined): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "object" && filter !== null && "in" in (filter as object)) {
    return (filter as { in: T[] }).in.includes(value);
  }
  // A.4B.2-Fix1 additive: `{ not: x }` (used by the fenced approval updates: status != STALE).
  if (typeof filter === "object" && filter !== null && "not" in (filter as object)) {
    return value !== (filter as { not: T }).not;
  }
  return value === filter;
}

function notFilter<T>(value: T, filter: { not: T } | T | undefined): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "object" && filter !== null && "not" in (filter as object)) {
    return value !== (filter as { not: T }).not;
  }
  return value === filter;
}

function attachArtifact(row: FakeSourceMaterial) {
  return { ...row, artifact: row.artifactId ? db.artifacts.find((a) => a.id === row.artifactId) ?? null : null };
}

function attachCitationSource(row: FakeCitation) {
  return { ...row, source: db.sources.find((s) => s.id === row.sourceId) ?? null };
}

function attachClaimCitations(row: FakeClaim) {
  return {
    ...row,
    citations: db.citations.filter((c) => c.claimId === row.id).map(attachCitationSource),
  };
}

export const prisma = {
  user: {
    findUnique: async ({ where }: { where: { id?: string; email?: string } }) =>
      db.users.find((u) => (where.id ? u.id === where.id : u.email === where.email)) ?? null,
    create: async ({ data }: { data: Partial<FakeUser> & { email: string } }) => {
      const user: FakeUser = {
        id: id(),
        email: data.email,
        name: data.name ?? null,
        locale: data.locale ?? "en",
        timezone: data.timezone ?? "UTC",
        status: data.status ?? "active",
        emailVerifiedAt: data.emailVerifiedAt ?? null,
        createdAt: new Date(),
      };
      db.users.push(user);
      return user;
    },
  },
  workspace: {
    create: async ({ data }: { data: { ownerId: string; name: string } }) => {
      const workspace: FakeWorkspace = { id: id(), ownerId: data.ownerId, name: data.name, createdAt: new Date() };
      db.workspaces.push(workspace);
      return workspace;
    },
    findFirst: async ({ where }: { where: { ownerId: string } }) =>
      db.workspaces.find((w) => w.ownerId === where.ownerId) ?? null,
  },
  oAuthAccount: {
    findUnique: async ({
      where,
    }: {
      where: { provider_providerAccountId: { provider: string; providerAccountId: string } };
    }) => {
      const account = db.oauthAccounts.find(
        (a) =>
          a.provider === where.provider_providerAccountId.provider &&
          a.providerAccountId === where.provider_providerAccountId.providerAccountId,
      );
      if (!account) return null;
      const user = db.users.find((u) => u.id === account.userId) ?? null;
      return { ...account, user };
    },
    create: async ({
      data,
    }: {
      data: { userId: string; provider: string; providerAccountId: string; email?: string };
    }) => {
      const account: FakeOAuthAccount = {
        id: id(),
        userId: data.userId,
        provider: data.provider,
        providerAccountId: data.providerAccountId,
        email: data.email ?? null,
        createdAt: new Date(),
      };
      db.oauthAccounts.push(account);
      return account;
    },
  },
  session: {
    create: async ({ data }: { data: { userId: string; tokenHash: string; expiresAt: Date } }) => {
      const session: FakeSession = { id: id(), ...data, createdAt: new Date() };
      db.sessions.push(session);
      return session;
    },
    findUnique: async ({ where }: { where: { tokenHash: string } }) =>
      db.sessions.find((s) => s.tokenHash === where.tokenHash) ?? null,
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeSession> }) => {
      const session = db.sessions.find((s) => s.id === where.id);
      if (!session) throw new Error("not found");
      Object.assign(session, data);
      return session;
    },
    delete: async ({ where }: { where: { id: string } }) => {
      const index = db.sessions.findIndex((s) => s.id === where.id);
      if (index === -1) throw new Error("not found");
      const [removed] = db.sessions.splice(index, 1);
      return removed;
    },
    deleteMany: async ({ where }: { where: { userId?: string; tokenHash?: string } }) => {
      const before = db.sessions.length;
      for (let i = db.sessions.length - 1; i >= 0; i--) {
        const s = db.sessions[i];
        if ((where.userId && s.userId === where.userId) || (where.tokenHash && s.tokenHash === where.tokenHash)) {
          db.sessions.splice(i, 1);
        }
      }
      return { count: before - db.sessions.length };
    },
  },
  course: {
    findMany: async ({ where }: { where: { workspaceId: string; status?: string; title?: { contains: string } } }) => {
      let results = db.courses.filter((c) => c.workspaceId === where.workspaceId);
      if (where.status) results = results.filter((c) => c.status === where.status);
      if (where.title?.contains) {
        const needle = where.title.contains.toLowerCase();
        results = results.filter((c) => c.title.toLowerCase().includes(needle));
      }
      return [...results].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    },
    create: async ({ data }: { data: { workspaceId: string; title: string } }) => {
      const now = new Date();
      const course: FakeCourse = {
        id: id(),
        workspaceId: data.workspaceId,
        title: data.title,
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
      };
      db.courses.push(course);
      return course;
    },
    findFirst: async ({ where }: { where: { id: string; workspaceId: string } }) =>
      db.courses.find((c) => c.id === where.id && c.workspaceId === where.workspaceId) ?? null,
    // Task 3B: used by strategy.service.ts's isOutlineReady, with an
    // `include: { approvedStrategyVersion: true }` to resolve the pointed-at
    // StrategyVersion's own approvalStatus in the same call.
    findUnique: async ({
      where,
      include,
    }: {
      where: { id: string };
      include?: { approvedStrategyVersion?: boolean; approvedOutlineVersion?: boolean };
    }) => {
      const course = db.courses.find((c) => c.id === where.id);
      if (!course) return null;
      let result: typeof course & {
        approvedStrategyVersion?: FakeStrategyVersion | null;
        approvedOutlineVersion?: FakeOutlineVersion | null;
      } = course;
      if (include?.approvedStrategyVersion) {
        const approvedStrategyVersion = course.approvedStrategyVersionId
          ? db.strategyVersions.find((v) => v.id === course.approvedStrategyVersionId) ?? null
          : null;
        result = { ...result, approvedStrategyVersion };
      }
      // Task 5: resolves the pointed-at OutlineVersion's own status in the
      // same call - used by outline.service.ts's isScriptGenerationReady,
      // mirroring the approvedStrategyVersion resolution above exactly.
      if (include?.approvedOutlineVersion) {
        const approvedOutlineVersion = course.approvedOutlineVersionId
          ? db.outlineVersions.find((v) => v.id === course.approvedOutlineVersionId) ?? null
          : null;
        result = { ...result, approvedOutlineVersion };
      }
      return result;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeCourse> }) => {
      const course = db.courses.find((c) => c.id === where.id);
      if (!course) throw new Error("not found");
      Object.assign(course, data, { updatedAt: new Date() });
      return course;
    },
    delete: async ({ where }: { where: { id: string } }) => {
      const index = db.courses.findIndex((c) => c.id === where.id);
      if (index === -1) throw new Error("not found");
      const [removed] = db.courses.splice(index, 1);
      return removed;
    },
  },
  courseBriefVersion: {
    // A.4A.2b additive: id lookup used by the provenance resolver.
    findUnique: async ({ where }: { where: { id: string } }) => db.courseBriefVersions.find((v) => v.id === where.id) ?? null,
    findFirst: async ({ where }: { where: { courseId: string } }) => {
      const versions = db.courseBriefVersions.filter((v) => v.courseId === where.courseId);
      return versions.sort((a, b) => b.version - a.version)[0] ?? null;
    },
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const version = db.courseBriefVersions.find((v) => v.id === where.id);
      if (!version) throw new Error(`CourseBriefVersion not found: ${where.id}`);
      return version;
    },
    create: async ({ data }: { data: { courseId: string; version: number; dataJson: unknown } }) => {
      const version: FakeCourseBriefVersion = { id: id(), ...data, submittedAt: new Date() };
      db.courseBriefVersions.push(version);
      return version;
    },
  },

  generationQuote: {
    create: async ({
      data,
    }: {
      data: { workspaceId: string; courseId: string; stage: string; estimatedCredits: number; costDriversJson: unknown; expiresAt: Date };
    }) => {
      const quote: FakeGenerationQuote = { id: id(), createdAt: new Date(), ...data };
      db.generationQuotes.push(quote);
      return quote;
    },
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.generationQuotes.find((q) => q.id === where.id) ?? null,
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const quote = db.generationQuotes.find((q) => q.id === where.id);
      if (!quote) throw new Error(`GenerationQuote not found: ${where.id}`);
      return quote;
    },
  },

  generationJob: {
    create: async ({
      data,
    }: {
      data: {
        courseId: string;
        userId: string;
        stage: string;
        quoteId: string;
        idempotencyKey: string;
        provider?: string;
        model?: string | null;
        inputSnapshot?: unknown;
        status: GenerationJobStatus;
      };
    }) => {
      if (db.generationJobs.some((j) => j.quoteId === data.quoteId)) {
        throw new FakeUniqueConstraintError("quoteId");
      }
      if (
        db.generationJobs.some(
          (j) => j.courseId === data.courseId && j.stage === data.stage && j.idempotencyKey === data.idempotencyKey,
        )
      ) {
        throw new FakeUniqueConstraintError("courseId_stage_idempotencyKey");
      }
      const job: FakeGenerationJob = {
        id: id(),
        courseId: data.courseId,
        userId: data.userId,
        stage: data.stage,
        targetType: null,
        targetId: null,
        inputSnapshot: data.inputSnapshot ?? null,
        promptVersionId: null,
        provider: data.provider ?? null,
        model: data.model ?? null,
        status: data.status,
        attempt: 1,
        quoteId: data.quoteId,
        idempotencyKey: data.idempotencyKey,
        errorCode: null,
        errorMessage: null,
        externalRef: null,
        claimedAt: null,
        lockedBy: null,
        actualCreditsUsed: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date(),
      };
      db.generationJobs.push(job);
      return job;
    },
    findUnique: async ({
      where,
    }: {
      where:
        | { id: string }
        | { quoteId: string }
        | { courseId_stage_idempotencyKey: { courseId: string; stage: string; idempotencyKey: string } };
    }) => {
      if ("id" in where) {
        return db.generationJobs.find((j) => j.id === where.id) ?? null;
      }
      if ("quoteId" in where) {
        return db.generationJobs.find((j) => j.quoteId === where.quoteId) ?? null;
      }
      const key = where.courseId_stage_idempotencyKey;
      return (
        db.generationJobs.find(
          (j) => j.courseId === key.courseId && j.stage === key.stage && j.idempotencyKey === key.idempotencyKey,
        ) ?? null
      );
    },
    findMany: async ({
      where,
      orderBy,
      take,
    }: {
      // TASK "FIX STALE/STUCK RUNNING GENERATION JOBS (AUDIT FINDING #1)":
      // `claimedAt: { lt }` added for recoverStaleRunningJobs's candidate
      // query - optional, so every pre-existing caller (claimNextJob's own
      // `where: { status: "QUEUED" }`) is unaffected.
      where: {
        // A.4A.2b additive: status may be a scalar or { in }, and courseId/stage/targetType/targetId equality filters are accepted; every pre-existing caller passes a bare `status`.
        status?: GenerationJobStatus | { in: GenerationJobStatus[] };
        courseId?: string;
        stage?: string;
        targetType?: string;
        targetId?: string;
        quoteId?: string;
        userId?: string;
        claimedAt?: { lt: Date };
        id?: { notIn: string[] };
        // `OR` is EITHER the R3-4D.1A keyset resume position of the stale-recovery sweep ((claimedAt > c) OR (claimedAt = c AND id > i)) OR the R3 Fix3 claim
        // eligibility disjunction. Mixing the two shapes in one OR is rejected.
        OR?: Array<KeysetClause | ClaimEligibilityClause>;
      };
      orderBy?:
        | { createdAt?: "asc" | "desc"; claimedAt?: "asc" | "desc" }
        | Array<{ claimedAt?: "asc" | "desc"; id?: "asc" | "desc" }>;
      take?: number;
    }) => {
      let results = db.generationJobs.filter(
        (j) =>
          inList(j.status, where.status) &&
          (where.courseId === undefined || j.courseId === where.courseId) &&
          (where.stage === undefined || j.stage === where.stage) &&
          (where.targetType === undefined || j.targetType === where.targetType) &&
          (where.targetId === undefined || j.targetId === where.targetId) &&
          (where.quoteId === undefined || j.quoteId === where.quoteId) &&
          (where.userId === undefined || j.userId === where.userId),
      );
      const orClauses = where.OR ?? [];
      const eligibilityClauses = orClauses.filter(isClaimEligibilityClause);
      const keysetClauses = orClauses.filter((c): c is KeysetClause => !isClaimEligibilityClause(c));
      if (eligibilityClauses.length > 0 && keysetClauses.length > 0) throw new Error("fake-prisma: a keyset OR and a claim eligibility OR cannot be mixed");
      if (eligibilityClauses.length > 0) results = results.filter((j) => passesNotDueManagedFilter(j, eligibilityClauses));
      // R3-4D.1: `id: { notIn }` for the stale-recovery sweep's bounded paging.
      if (where.id?.notIn) results = results.filter((j) => !where.id!.notIn.includes(j.id));
      if (where.claimedAt?.lt) {
        results = results.filter((j) => j.claimedAt !== null && j.claimedAt.getTime() < where.claimedAt!.lt.getTime());
      }
      if (keysetClauses.length > 0) {
        results = results.filter((j) =>
          keysetClauses.some((c) => {
            if (j.claimedAt === null) return false;
            if (c.claimedAt instanceof Date) return j.claimedAt.getTime() === c.claimedAt.getTime() && c.id !== undefined && j.id > c.id.gt;
            return j.claimedAt.getTime() > c.claimedAt.gt.getTime();
          }),
        );
      }
      if (Array.isArray(orderBy)) {
        // [{ claimedAt: asc }, { id: asc }] - deterministic total order.
        results = [...results].sort((a, b) => {
          const d = (a.claimedAt?.getTime() ?? 0) - (b.claimedAt?.getTime() ?? 0);
          return d !== 0 ? d : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
        return take ? results.slice(0, take) : results;
      }
      const sortKey = orderBy?.claimedAt ? "claimedAt" : "createdAt";
      const direction = orderBy?.[sortKey] === "desc" ? -1 : 1;
      results = [...results].sort((a, b) => {
        const aTime = (a[sortKey] as Date | null)?.getTime() ?? 0;
        const bTime = (b[sortKey] as Date | null)?.getTime() ?? 0;
        return direction * (aTime - bTime);
      });
      return take ? results.slice(0, take) : results;
    },
    // UX-3C.5CD.R3.FIX1 additive: `findFirst` for the Learning Outcomes hold / active guard (courseId, stage, status scalar or { in }). Same filter semantics as findMany, first row or null.
    findFirst: async ({ where }: { where: { status?: GenerationJobStatus | { in: GenerationJobStatus[] }; courseId?: string; stage?: string } }) =>
      db.generationJobs.find(
        (j) => inList(j.status, where.status) && (where.courseId === undefined || j.courseId === where.courseId) && (where.stage === undefined || j.stage === where.stage),
      ) ?? null,
    // Conditional atomic update: only rows matching the full WHERE (including
    // the status guard) are mutated. Synchronous read-check-write, same
    // atomicity reasoning as the module doc comment above.
    //
    // TASK "FIX STALE/STUCK RUNNING GENERATION JOBS (AUDIT FINDING #1)":
    // `claimedAt: { lt }` added to the WHERE shape for
    // recoverStaleRunningJob's own atomic recovery CAS - optional, so every
    // pre-existing caller (claimNextJob's `{ status: "QUEUED" }`,
    // runClaimedJob's new ownership guard `{ status: "RUNNING" }`,
    // cancelGenerationJob's `{ status: "QUEUED" }`) is unaffected.
    updateMany: async ({
      where,
      data,
    }: {
      where: JobUpdateWhere | { AND: JobUpdateWhere[] };
      data: Partial<FakeGenerationJob>;
    }) => {
      // R3-4D.1: `AND: [...]` (stale recovery's fence = ownership where + staleness) is the conjunction of its parts;
      // lockedBy/claimedAt equality is the slide-plan ownership epoch.
      const parts: JobUpdateWhere[] = "AND" in where ? where.AND : [where];
      const matches = (j: FakeGenerationJob, w: JobUpdateWhere): boolean =>
        (w.id === undefined || j.id === w.id) &&
        (w.status === undefined || j.status === w.status) &&
        (w.lockedBy === undefined || j.lockedBy === w.lockedBy) &&
        (w.claimedAt === undefined ||
          (w.claimedAt === null
            ? j.claimedAt === null
            : j.claimedAt !== null &&
              (w.claimedAt instanceof Date
                ? j.claimedAt.getTime() === w.claimedAt.getTime()
                : j.claimedAt.getTime() < w.claimedAt.lt.getTime()))) &&
        passesNotDueManagedFilter(j, w.OR);
      const job = db.generationJobs.find((j) => parts.every((w) => matches(j, w)));
      if (!job) return { count: 0 };
      Object.assign(job, data);
      return { count: 1 };
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeGenerationJob> }) => {
      const job = db.generationJobs.find((j) => j.id === where.id);
      if (!job) throw new Error("not found");
      Object.assign(job, data);
      return job;
    },
    // B5.6 R2-Fix1: the F47 pre-provider preflight's read-only OWNERSHIP check is `generationJob.count({ where: ownedRunningWhere(job) })` (0 => OWNERSHIP_LOST). The fake had no `count`, so the call threw a
    // TypeError that the preflight (correctly) classifies as an operational failure -> DEFERRED -> every dependent-stage job stayed RUNNING. Same WHERE semantics as `updateMany`'s fence (id / status /
    // lockedBy / claimedAt equality), counted instead of mutated.
    count: async ({ where }: { where: JobUpdateWhere | { AND: JobUpdateWhere[] } }) => {
      const parts: JobUpdateWhere[] = "AND" in where ? where.AND : [where];
      return db.generationJobs.filter((j) =>
        parts.every(
          (w) =>
            (w.id === undefined || j.id === w.id) &&
            (w.status === undefined || j.status === w.status) &&
            (w.lockedBy === undefined || j.lockedBy === w.lockedBy) &&
            (w.claimedAt === undefined ||
              (w.claimedAt === null
                ? j.claimedAt === null
                : j.claimedAt !== null && (w.claimedAt instanceof Date ? j.claimedAt.getTime() === w.claimedAt.getTime() : j.claimedAt.getTime() < w.claimedAt.lt.getTime()))) &&
            passesNotDueManagedFilter(j, w.OR),
        ),
      ).length;
    },
  },

  creditLedgerEntry: {
    create: async ({
      data,
    }: {
      data: {
        workspaceId: string;
        type: CreditTransactionType;
        amount: number;
        jobId?: string | null;
        quoteId?: string | null;
        currencyEquivalent?: unknown;
        expiresAt?: Date | null;
        metadataJson?: unknown;
      };
    }) => {
      const entry: FakeCreditLedgerEntry = {
        id: id(),
        workspaceId: data.workspaceId,
        type: data.type,
        amount: data.amount,
        currencyEquivalent: data.currencyEquivalent ?? null,
        jobId: data.jobId ?? null,
        quoteId: data.quoteId ?? null,
        expiresAt: data.expiresAt ?? null,
        metadataJson: data.metadataJson ?? null,
        createdAt: new Date(),
      };
      db.creditLedgerEntries.push(entry);
      return entry;
    },
    findFirst: async ({ where }: { where: { jobId: string; type: CreditTransactionType } }) =>
      db.creditLedgerEntries.find((e) => e.jobId === where.jobId && e.type === where.type) ?? null,
    // TASK 13A (Billing Foundation + User-Facing Credits): `include` added
    // for billing.service.ts's listLedger, which needs each entry's
    // originating job's `stage` to build an understandable history label
    // (e.g. "Script generation") without a second round-trip - optional,
    // so every pre-existing caller (none pass `include` today) is
    // unaffected.
    findMany: async ({
      where,
      orderBy,
      take,
      cursor,
      skip,
      include,
    }: {
      where: { workspaceId?: string; jobId?: string };
      orderBy?: { createdAt: "asc" | "desc" };
      take?: number;
      cursor?: { id: string };
      skip?: number;
      include?: { job?: { select?: { stage?: boolean } } };
    }) => {
      let results = db.creditLedgerEntries.filter(
        (e) =>
          (where.workspaceId === undefined || e.workspaceId === where.workspaceId) &&
          (where.jobId === undefined || e.jobId === where.jobId),
      );
      const direction = orderBy?.createdAt === "asc" ? 1 : -1;
      results = [...results].sort((a, b) => direction * (a.createdAt.getTime() - b.createdAt.getTime()));
      if (cursor) {
        const idx = results.findIndex((e) => e.id === cursor.id);
        results = idx === -1 ? [] : results.slice(idx + (skip ?? 0));
      }
      const page = take ? results.slice(0, take) : results;
      if (!include?.job) return page;
      return page.map((entry) => {
        const job = entry.jobId ? db.generationJobs.find((j) => j.id === entry.jobId) : undefined;
        return { ...entry, job: job ? { stage: job.stage } : null };
      });
    },
  },

  workspaceCreditBalance: {
    findUnique: async ({ where }: { where: { workspaceId: string } }) =>
      db.workspaceCreditBalances.find((b) => b.workspaceId === where.workspaceId) ?? null,
    upsert: async ({
      where,
      create,
      update,
    }: {
      where: { workspaceId: string };
      create: { workspaceId: string; availableCredits: number; reservedCredits: number };
      update: { availableCredits?: number | { increment?: number; decrement?: number } };
    }) => {
      const existing = db.workspaceCreditBalances.find((b) => b.workspaceId === where.workspaceId);
      if (!existing) {
        const balance: FakeWorkspaceCreditBalance = { ...create, updatedAt: new Date() };
        db.workspaceCreditBalances.push(balance);
        return balance;
      }
      if (update.availableCredits !== undefined) {
        existing.availableCredits = applyNumberOp(existing.availableCredits, update.availableCredits);
      }
      existing.updatedAt = new Date();
      return existing;
    },
    // The atomic reservation primitive: only mutates the row if it exists
    // AND has enough availableCredits, and does so as a single synchronous
    // read-check-write - see the module doc comment.
    updateMany: async ({
      where,
      data,
    }: {
      // R3-4D.1A: `reservedCredits: { gte }` (the guarded stale-recovery release) is an alternative / additional condition.
      where: { workspaceId: string; availableCredits?: { gte: number }; reservedCredits?: { gte: number } };
      data: {
        availableCredits: { increment?: number; decrement?: number };
        reservedCredits: { increment?: number; decrement?: number };
      };
    }) => {
      const balance = db.workspaceCreditBalances.find(
        (b) =>
          b.workspaceId === where.workspaceId &&
          (where.availableCredits === undefined || b.availableCredits >= where.availableCredits.gte) &&
          (where.reservedCredits === undefined || b.reservedCredits >= where.reservedCredits.gte),
      );
      if (!balance) return { count: 0 };
      balance.availableCredits = applyNumberOp(balance.availableCredits, data.availableCredits);
      balance.reservedCredits = applyNumberOp(balance.reservedCredits, data.reservedCredits);
      balance.updatedAt = new Date();
      return { count: 1 };
    },
    update: async ({
      where,
      data,
    }: {
      where: { workspaceId: string };
      data: {
        availableCredits?: number | { increment?: number; decrement?: number };
        reservedCredits?: number | { increment?: number; decrement?: number };
      };
    }) => {
      const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === where.workspaceId);
      if (!balance) throw new Error("not found");
      if (data.availableCredits !== undefined) {
        balance.availableCredits = applyNumberOp(balance.availableCredits, data.availableCredits);
      }
      if (data.reservedCredits !== undefined) {
        balance.reservedCredits = applyNumberOp(balance.reservedCredits, data.reservedCredits);
      }
      balance.updatedAt = new Date();
      return balance;
    },
  },

  // TASK 13B (Credit Packages + Stripe Checkout).
  purchase: {
    create: async ({
      data,
    }: {
      data: {
        workspaceId: string;
        userId: string;
        packageId: string;
        credits: number;
        amountUsdCents: number;
        currency: string;
        status: PurchaseStatus;
        providerCheckoutSessionId: string;
      };
    }) => {
      if (db.purchases.some((p) => p.providerCheckoutSessionId === data.providerCheckoutSessionId)) {
        throw new FakeUniqueConstraintError("providerCheckoutSessionId");
      }
      const purchase: FakePurchase = {
        id: id(),
        workspaceId: data.workspaceId,
        userId: data.userId,
        packageId: data.packageId,
        credits: data.credits,
        amountUsdCents: data.amountUsdCents,
        currency: data.currency,
        status: data.status,
        providerCheckoutSessionId: data.providerCheckoutSessionId,
        providerPaymentIntentId: null,
        createdAt: new Date(),
        completedAt: null,
      };
      db.purchases.push(purchase);
      return purchase;
    },
    findUnique: async ({
      where,
    }: {
      where: { id: string } | { providerCheckoutSessionId: string };
    }) => {
      if ("id" in where) {
        return db.purchases.find((p) => p.id === where.id) ?? null;
      }
      return db.purchases.find((p) => p.providerCheckoutSessionId === where.providerCheckoutSessionId) ?? null;
    },
    // The idempotency primitive the whole webhook-reconciliation flow
    // depends on (see billing.service.ts's reconcilePurchaseCompletion's
    // doc comment): only mutates the row if it exists AND is still
    // PENDING, as a single synchronous read-check-write - the same
    // atomic compare-and-swap contract workspaceCreditBalance.updateMany
    // above provides, so a duplicate or "concurrent" (Promise.all) webhook
    // delivery for the same Checkout Session can flip this row at most
    // once.
    updateMany: async ({
      where,
      data,
    }: {
      where: { providerCheckoutSessionId: string; status: PurchaseStatus };
      data: { status: PurchaseStatus; completedAt?: Date; providerPaymentIntentId?: string };
    }) => {
      const purchase = db.purchases.find(
        (p) => p.providerCheckoutSessionId === where.providerCheckoutSessionId && p.status === where.status,
      );
      if (!purchase) return { count: 0 };
      purchase.status = data.status;
      if (data.completedAt !== undefined) purchase.completedAt = data.completedAt;
      if (data.providerPaymentIntentId !== undefined) purchase.providerPaymentIntentId = data.providerPaymentIntentId;
      return { count: 1 };
    },
  },

  // --- Task 3B ---

  artifact: {
    create: async ({
      data,
    }: {
      data: {
        workspaceId: string;
        type: string;
        storageKey: string;
        size: number;
        mimeType: string;
        checksum: string;
        status: string;
      };
    }) => {
      const artifact: FakeArtifact = { id: id(), createdAt: new Date(), ...data };
      db.artifacts.push(artifact);
      return artifact;
    },
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.artifacts.find((a) => a.id === where.id) ?? null,
    // A.4B.2 additive: the sources writers look an Artifact up by its storageKey (cleanup / ambiguous-commit checks).
    findFirst: async ({ where }: { where: { storageKey?: string; id?: string } }) =>
      db.artifacts.find((a) => (where.storageKey === undefined || a.storageKey === where.storageKey) && (where.id === undefined || a.id === where.id)) ?? null,
    delete: async ({ where }: { where: { id: string } }) => {
      const index = db.artifacts.findIndex((a) => a.id === where.id);
      if (index === -1) throw new Error("not found");
      const [removed] = db.artifacts.splice(index, 1);
      return removed;
    },
  },

  sourceMaterial: {
    findMany: async ({
      where,
      include,
      orderBy,
    }: {
      where: { courseId: string; status?: string };
      include?: { artifact?: boolean };
      orderBy?: { createdAt: "asc" | "desc" };
    }) => {
      let results = db.sourceMaterials.filter((s) => s.courseId === where.courseId);
      if (where.status) results = results.filter((s) => s.status === where.status);
      const direction = orderBy?.createdAt === "asc" ? 1 : -1;
      results = [...results].sort((a, b) => direction * (a.createdAt.getTime() - b.createdAt.getTime()));
      return include?.artifact ? results.map(attachArtifact) : results;
    },
    findFirst: async ({ where }: { where: { id?: string; courseId?: string; artifactId?: string } }) =>
      db.sourceMaterials.find(
        (s) =>
          (where.id === undefined || s.id === where.id) &&
          (where.courseId === undefined || s.courseId === where.courseId) &&
          (where.artifactId === undefined || s.artifactId === where.artifactId),
      ) ?? null,
    create: async ({
      data,
    }: {
      data: {
        courseId: string;
        kind: "UPLOAD" | "LINK" | "NOTE";
        artifactId?: string;
        url?: string;
        noteText?: string;
        title: string;
        status: "PENDING" | "READY" | "FAILED";
      };
    }) => {
      const row: FakeSourceMaterial = {
        id: id(),
        courseId: data.courseId,
        kind: data.kind,
        artifactId: data.artifactId ?? null,
        url: data.url ?? null,
        noteText: data.noteText ?? null,
        title: data.title,
        status: data.status,
        failureReason: null,
        createdAt: new Date(),
      };
      db.sourceMaterials.push(row);
      return row;
    },
    delete: async ({ where }: { where: { id: string } }) => {
      const index = db.sourceMaterials.findIndex((s) => s.id === where.id);
      if (index === -1) throw new Error("not found");
      const [removed] = db.sourceMaterials.splice(index, 1);
      return removed;
    },
  },

  canonicalBriefVersion: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.canonicalBriefVersions.find((v) => v.id === where.id) ?? null,
    findFirst: async ({
      where,
      orderBy,
    }: {
      // A.4A.2b additive: `status` may also be a bare value and `version` may carry gt/lt bounds (real Prisma supports both); existing callers are unaffected.
      where: { courseId: string; status?: StageStatus | { in: StageStatus[] }; version?: { gt?: number; lt?: number }; discardedAt?: null };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      let results = db.canonicalBriefVersions.filter((v) => v.courseId === where.courseId);
      if (where.discardedAt === null) results = results.filter((v) => (v.discardedAt ?? null) === null);
      if (where.status) results = results.filter((v) => inList(v.status, where.status));
      if (where.version?.gt !== undefined) results = results.filter((v) => v.version > where.version!.gt!);
      if (where.version?.lt !== undefined) results = results.filter((v) => v.version < where.version!.lt!);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version))[0] ?? null;
    },
    create: async ({
      data,
    }: {
      data: {
        courseId: string;
        version: number;
        basisBriefVersionId?: string | null;
        contentJson: unknown;
        aiAnalysisJson?: unknown;
        status: StageStatus;
        confirmedAt?: Date;
      };
    }) => {
      const row: FakeCanonicalBriefVersion = {
        id: id(),
        courseId: data.courseId,
        version: data.version,
        basisBriefVersionId: data.basisBriefVersionId ?? null,
        contentJson: data.contentJson,
        aiAnalysisJson: data.aiAnalysisJson ?? null,
        status: data.status,
        confirmedAt: data.confirmedAt ?? null,
        createdAt: new Date(),
        revision: (data as { revision?: number }).revision ?? 1,
        seedProvenanceJson: (data as { seedProvenanceJson?: unknown }).seedProvenanceJson ?? null,
        discardedAt: null,
      };
      db.canonicalBriefVersions.push(row);
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeCanonicalBriefVersion>;
    }) => {
      const row = db.canonicalBriefVersions.find((v) => v.id === where.id);
      if (!row) throw new Error("not found");
      // `{ revision: { increment: n } }` is applied like the database does (a missing legacy value reads as the column default 1).
      const { revision, ...rest } = data as Omit<Partial<FakeCanonicalBriefVersion>, "revision"> & { revision?: number | { increment?: number } };
      Object.assign(row, rest);
      if (revision !== undefined) row.revision = typeof revision === "number" ? revision : (row.revision ?? 1) + (revision.increment ?? 0);
      return row;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { courseId: string; id?: { not: string }; status?: StageStatus | { in: StageStatus[] }; version?: { gt?: number; lt?: number } };
      data: Partial<FakeCanonicalBriefVersion>;
    }) => {
      const rows = db.canonicalBriefVersions.filter(
        (v) =>
          v.courseId === where.courseId &&
          notFilter(v.id, where.id) &&
          inList(v.status, where.status) &&
          (where.version?.gt === undefined || v.version > where.version.gt) &&
          (where.version?.lt === undefined || v.version < where.version.lt),
      );
      for (const row of rows) {
        const { revision, ...rest } = data as Omit<Partial<FakeCanonicalBriefVersion>, "revision"> & { revision?: number | { increment?: number } };
        Object.assign(row, rest);
        if (revision !== undefined) row.revision = typeof revision === "number" ? revision : (row.revision ?? 1) + (revision.increment ?? 0);
      }
      return { count: rows.length };
    },
  },

  // A.4A.2b additive: read-only count used by assertNoActiveBriefAnalysis (`job: { courseId }` joins through the fake generationJobs table).
  briefAnalysisResultCheckpoint: {
    count: async ({ where }: { where: { jobId?: string; state?: string; job?: { courseId: string } } }) =>
      db.briefAnalysisCheckpoints.filter(
        (c) =>
          (where.jobId === undefined || c.jobId === where.jobId) &&
          (where.state === undefined || c.state === where.state) &&
          (where.job === undefined || db.generationJobs.find((j) => j.id === c.jobId)?.courseId === where.job.courseId),
      ).length,
  },

  recommendationDecision: {
    findMany: async ({ where }: { where: { canonicalBriefVersionId: string } }) =>
      db.recommendationDecisions.filter((d) => d.canonicalBriefVersionId === where.canonicalBriefVersionId),
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeRecommendationDecision>;
    }) => {
      const row = db.recommendationDecisions.find((d) => d.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
    createMany: async ({
      data,
    }: {
      data: { canonicalBriefVersionId: string; recommendationKey: string; action: "PENDING" }[];
    }) => {
      for (const item of data) {
        db.recommendationDecisions.push({
          id: id(),
          canonicalBriefVersionId: item.canonicalBriefVersionId,
          recommendationKey: item.recommendationKey,
          action: item.action,
          editedValueJson: null,
          decidedAt: null,
          createdAt: new Date(),
        });
      }
      return { count: data.length };
    },
  },

  clarificationQuestion: {
    findMany: async ({ where }: { where: { canonicalBriefVersionId: string } }) =>
      db.clarificationQuestions.filter((q) => q.canonicalBriefVersionId === where.canonicalBriefVersionId),
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeClarificationQuestion>;
    }) => {
      const row = db.clarificationQuestions.find((q) => q.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
    createMany: async ({
      data,
    }: {
      data: { canonicalBriefVersionId: string; question: string; reasonContext: string | null }[];
    }) => {
      for (const item of data) {
        db.clarificationQuestions.push({
          id: id(),
          canonicalBriefVersionId: item.canonicalBriefVersionId,
          question: item.question,
          reasonContext: item.reasonContext,
          answerText: null,
          status: "PENDING",
          answeredAt: null,
          createdAt: new Date(),
        });
      }
      return { count: data.length };
    },
  },

  researchRun: {
    // P2.2 additive: single-row update by id (same shape as strategyVersion.update / outlineVersion.update); used by the STALE-on-arrival completion step.
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeResearchRun> }) => {
      const row = db.researchRuns.find((r) => r.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
    // A.4A.2a: optional `include: { claims: true }` (the shape buildStrategyInputSnapshot issues); without it the row is returned unchanged, exactly as before.
    findUnique: async ({ where, include }: { where: { id: string }; include?: { claims?: boolean } }) => {
      const row = db.researchRuns.find((r) => r.id === where.id) ?? null;
      if (row && include?.claims) return { ...row, claims: db.claims.filter((c) => c.researchRunId === row.id) };
      return row;
    },
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const row = db.researchRuns.find((r) => r.id === where.id);
      if (!row) throw new Error(`ResearchRun not found: ${where.id}`);
      return row;
    },
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: { courseId: string; status?: { in: StageStatus[] } };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      let results = db.researchRuns.filter((r) => r.courseId === where.courseId);
      if (where.status) results = results.filter((r) => inList(r.status, where.status));
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version))[0] ?? null;
    },
    findMany: async ({
      where,
      orderBy,
    }: {
      where: { courseId: string; status?: { in: StageStatus[] } };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      let results = db.researchRuns.filter((r) => r.courseId === where.courseId);
      if (where.status) results = results.filter((r) => inList(r.status, where.status));
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version));
    },
    create: async ({
      data,
    }: {
      data: {
        courseId: string;
        canonicalBriefVersionId?: string | null;
        generationJobId?: string | null;
        version: number;
        scopeJson?: unknown;
        status: StageStatus;
      };
    }) => {
      const row: FakeResearchRun = {
        id: id(),
        courseId: data.courseId,
        canonicalBriefVersionId: data.canonicalBriefVersionId ?? null,
        generationJobId: data.generationJobId ?? null,
        version: data.version,
        scopeJson: data.scopeJson ?? null,
        status: data.status,
        createdAt: new Date(),
      };
      db.researchRuns.push(row);
      return row;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { courseId: string; canonicalBriefVersionId?: { not: string | null }; status?: { in: StageStatus[] } };
      data: Partial<FakeResearchRun>;
    }) => {
      const rows = db.researchRuns.filter(
        (r) =>
          r.courseId === where.courseId &&
          notFilter(r.canonicalBriefVersionId, where.canonicalBriefVersionId) &&
          inList(r.status, where.status),
      );
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
  },

  source: {
    create: async ({
      data,
    }: {
      data: { researchRunId: string; url: string; title?: string | null; publisher?: string | null };
    }) => {
      const row: FakeSource = {
        id: id(),
        researchRunId: data.researchRunId,
        url: data.url,
        title: data.title ?? null,
        publisher: data.publisher ?? null,
        publishedAt: null,
        retrievedAt: new Date(),
      };
      db.sources.push(row);
      return row;
    },
  },

  claim: {
    findMany: async ({
      where,
      include,
    }: {
      where: { researchRunId: string };
      include?: { citations?: { include?: { source?: boolean } } };
    }) => {
      const results = db.claims.filter((c) => c.researchRunId === where.researchRunId);
      return include?.citations ? results.map(attachClaimCitations) : results;
    },
    update: async ({
      where,
      data,
      include,
    }: {
      where: { id: string };
      data: Partial<FakeClaim>;
      include?: { citations?: { include?: { source?: boolean } } };
    }) => {
      const row = db.claims.find((c) => c.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return include?.citations ? attachClaimCitations(row) : row;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: { in: string[] } };
      data: Partial<FakeClaim>;
    }) => {
      const rows = db.claims.filter((c) => where.id.in.includes(c.id));
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
    create: async ({
      data,
    }: {
      data: {
        researchRunId: string;
        text: string;
        type: string;
        confidence?: string | null;
        reviewStatus: string;
      };
    }) => {
      const row: FakeClaim = {
        id: id(),
        researchRunId: data.researchRunId,
        text: data.text,
        type: data.type,
        confidence: data.confidence ?? null,
        reviewStatus: data.reviewStatus,
      };
      db.claims.push(row);
      return row;
    },
  },

  citation: {
    create: async ({ data }: { data: { claimId: string; sourceId: string; excerpt?: string; locator?: string } }) => {
      const row: FakeCitation = {
        id: id(),
        claimId: data.claimId,
        sourceId: data.sourceId,
        excerpt: data.excerpt ?? null,
        locator: data.locator ?? null,
      };
      db.citations.push(row);
      return row;
    },
  },

  strategyVersion: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.strategyVersions.find((v) => v.id === where.id) ?? null,
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: { courseId: string };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      const results = db.strategyVersions.filter((v) => v.courseId === where.courseId);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version))[0] ?? null;
    },
    findMany: async ({
      where,
      orderBy,
    }: {
      where: { courseId: string };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      const results = db.strategyVersions.filter((v) => v.courseId === where.courseId);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version));
    },
    create: async ({
      data,
    }: {
      data: {
        courseId: string;
        canonicalBriefVersionId: string;
        researchRunId?: string | null;
        generationJobId?: string | null;
        version: number;
        inputsJson?: unknown;
        strategyJson: unknown;
        approvalStatus: StageStatus;
      };
    }) => {
      const row: FakeStrategyVersion = {
        id: id(),
        courseId: data.courseId,
        canonicalBriefVersionId: data.canonicalBriefVersionId,
        researchRunId: data.researchRunId ?? null,
        generationJobId: data.generationJobId ?? null,
        version: data.version,
        inputsJson: data.inputsJson ?? null,
        strategyJson: data.strategyJson,
        approvalStatus: data.approvalStatus,
        selectedOptionId: null,
        approvedAt: null,
        createdAt: new Date(),
      };
      db.strategyVersions.push(row);
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeStrategyVersion>;
    }) => {
      const row = db.strategyVersions.find((v) => v.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id?: string; courseId: string; canonicalBriefVersionId?: { not: string }; approvalStatus?: { in: StageStatus[] } };
      data: Partial<FakeStrategyVersion>;
    }) => {
      const rows = db.strategyVersions.filter(
        (v) =>
          (where.id === undefined || v.id === where.id) &&
          v.courseId === where.courseId &&
          notFilter(v.canonicalBriefVersionId, where.canonicalBriefVersionId) &&
          inList(v.approvalStatus, where.approvalStatus),
      );
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
  },

  strategyOption: {
    findMany: async ({ where }: { where: { strategyVersionId: string } }) =>
      db.strategyOptions.filter((o) => o.strategyVersionId === where.strategyVersionId),
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeStrategyOption> }) => {
      const row = db.strategyOptions.find((o) => o.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
    create: async ({
      data,
    }: {
      data: { strategyVersionId: string; label: string; generatedContentJson: unknown };
    }) => {
      const row: FakeStrategyOption = {
        id: id(),
        strategyVersionId: data.strategyVersionId,
        label: data.label,
        generatedContentJson: data.generatedContentJson,
        editedContentJson: null,
        createdAt: new Date(),
      };
      db.strategyOptions.push(row);
      return row;
    },
  },

  // --- Task 4 ---

  outlineVersion: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.outlineVersions.find((v) => v.id === where.id) ?? null,
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: { courseId: string };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      const results = db.outlineVersions.filter((v) => v.courseId === where.courseId);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version))[0] ?? null;
    },
    findMany: async ({
      where,
      orderBy,
    }: {
      where: { courseId: string };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      const results = db.outlineVersions.filter((v) => v.courseId === where.courseId);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version));
    },
    create: async ({
      data,
    }: {
      data: {
        courseId: string;
        canonicalBriefVersionId: string;
        researchRunId?: string | null;
        strategyVersionId?: string | null;
        generationJobId?: string | null;
        version: number;
        title: string;
        summary?: string | null;
        status: StageStatus;
        totalDuration?: number | null;
      };
    }) => {
      const row: FakeOutlineVersion = {
        id: id(),
        courseId: data.courseId,
        canonicalBriefVersionId: data.canonicalBriefVersionId,
        researchRunId: data.researchRunId ?? null,
        strategyVersionId: data.strategyVersionId ?? null,
        generationJobId: data.generationJobId ?? null,
        version: data.version,
        title: data.title,
        summary: data.summary ?? null,
        status: data.status,
        totalDuration: data.totalDuration ?? null,
        createdAt: new Date(),
      };
      db.outlineVersions.push(row);
      return row;
    },
    // Task 10 (Outline Workspace) regression fix: outline.service.ts's
    // approveOutlineVersion/waiveOutlineVersion (both pre-existing, from
    // Task 5) call `tx.outlineVersion.update({ where: { id }, data: {
    // status } })` directly inside their $transaction callback. This
    // single-row `update` was never previously implemented on this mock -
    // only `updateMany` was. It went unnoticed until now because every
    // other test needing "an approved outline" (scripts.test.ts,
    // presentation.test.ts) seeds that state by mutating
    // `course.approvedOutlineVersionId` directly on the fake DB, never
    // driving the real HTTP approve/waive endpoints end-to-end. Task 10's
    // own tests are the first to call POST .../approve and .../waive for
    // real, which is what surfaced the gap (as a 500, since
    // `tx.outlineVersion.update` was `undefined` and threw
    // "is not a function"). Same single-row-by-id shape as
    // module.update/lesson.update below.
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeOutlineVersion>;
    }) => {
      const row = db.outlineVersions.find((v) => v.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
    // Task 4 staleness cascade (canonicalBrief.service.ts's
    // applyCanonicalBriefSupersessionCascade) - each call is scoped to a
    // single FK column (courseId + canonicalBriefVersionId/strategyVersionId/
    // researchRunId + status), matching how it's actually invoked: several
    // independent updateMany calls, not one combined OR query.
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id?: string;
        courseId: string;
        canonicalBriefVersionId?: { not: string };
        strategyVersionId?: { in: string[] };
        researchRunId?: { in: string[] };
        status?: { in: StageStatus[] };
      };
      data: Partial<FakeOutlineVersion>;
    }) => {
      const rows = db.outlineVersions.filter(
        (v) =>
          (where.id === undefined || v.id === where.id) &&
          v.courseId === where.courseId &&
          notFilter(v.canonicalBriefVersionId, where.canonicalBriefVersionId) &&
          inList(v.strategyVersionId, where.strategyVersionId) &&
          inList(v.researchRunId, where.researchRunId) &&
          inList(v.status, where.status),
      );
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
  },

  module: {
    // Task 5: used by scripts.service.ts's buildScriptInputSnapshot to
    // confirm a requested lesson's module belongs to the approved outline
    // version. Task 10 (Outline Workspace): `include.lessons` resolves the
    // module's own lessons in the same call - used by
    // outline.service.ts's buildOutlineModuleInputSnapshot.
    findUnique: async ({
      where,
      include,
    }: {
      where: { id: string };
      include?: { lessons?: boolean };
    }) => {
      const mod = db.modules.find((m) => m.id === where.id);
      if (!mod) return null;
      if (include?.lessons) {
        return { ...mod, lessons: db.lessons.filter((l) => l.moduleId === mod.id) };
      }
      return mod;
    },
    findMany: async ({
      where,
      orderBy,
    }: {
      // B5.6 (F51): `outlineVersionId` is optional - the multi-generation invalidation reads every module of the course in one query.
      where: { outlineVersionId?: string; courseId?: string };
      orderBy?: { order: "asc" | "desc" };
    }) => {
      const results = db.modules.filter(
        (m) => (where.outlineVersionId === undefined || m.outlineVersionId === where.outlineVersionId) && (where.courseId === undefined || m.courseId === where.courseId),
      );
      const direction = orderBy?.order === "desc" ? -1 : 1;
      return [...results].sort((a, b) => direction * (a.order - b.order));
    },
    create: async ({
      data,
    }: {
      data: {
        courseId: string;
        outlineVersionId: string;
        order: number;
        title: string;
        objective?: string | null;
        duration?: number | null;
        reviewStatus?: string;
        forkedFromId?: string | null;
      };
    }) => {
      const row: FakeModule = {
        id: id(),
        courseId: data.courseId,
        outlineVersionId: data.outlineVersionId,
        order: data.order,
        title: data.title,
        objective: data.objective ?? null,
        duration: data.duration ?? null,
        reviewStatus: data.reviewStatus ?? "PENDING",
        forkedFromId: data.forkedFromId ?? null,
      };
      db.modules.push(row);
      return row;
    },
    // Task 10 (Outline Workspace): manual edits (editOutlineModule),
    // reorder (reorderOutlineModules), review state (setModuleReviewStatus),
    // and targeted regeneration (handleOutlineModuleSuccess) all go through
    // this single generic Object.assign update, same pattern as every
    // other model's `update` in this file.
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeModule> }) => {
      const row = db.modules.find((m) => m.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
    // Task 10 (Outline Workspace): deleteOutlineModule - always against an
    // unapproved draft version's own row (see that function's doc comment
    // in outline.service.ts for why this is always safe).
    delete: async ({ where }: { where: { id: string } }) => {
      const idx = db.modules.findIndex((m) => m.id === where.id);
      if (idx === -1) throw new Error("not found");
      const [row] = db.modules.splice(idx, 1);
      return row;
    },
  },

  lesson: {
    findMany: async ({
      where,
      orderBy,
    }: {
      where: {
        moduleId?: string | { in: string[] };
        courseId?: string;
        lessonId?: string;
        // Task 10 (Outline Workspace): nested-relation filter used by
        // outline.service.ts's staleDownstreamForSupersededOutline/
        // setApprovedOutlineVersion to scope lessons by their parent
        // module's outlineVersionId without a direct FK column on Lesson.
        module?: { outlineVersionId: string };
        // B5.6 (F51): lineage children of a set of lessons (the real predicate, across courses).
        forkedFromId?: { in: string[] };
      };
      orderBy?: { order: "asc" | "desc" };
    }) => {
      let results = db.lessons.slice();
      if (where.forkedFromId !== undefined) {
        results = results.filter((l) => l.forkedFromId !== null && where.forkedFromId!.in.includes(l.forkedFromId));
      }
      if (where.moduleId !== undefined) {
        results =
          typeof where.moduleId === "string"
            ? results.filter((l) => l.moduleId === where.moduleId)
            : results.filter((l) => (where.moduleId as { in: string[] }).in.includes(l.moduleId));
      }
      if (where.courseId !== undefined) {
        results = results.filter((l) => l.courseId === where.courseId);
      }
      if (where.module !== undefined) {
        const moduleIds = new Set(
          db.modules.filter((m) => m.outlineVersionId === where.module!.outlineVersionId).map((m) => m.id),
        );
        results = results.filter((l) => moduleIds.has(l.moduleId));
      }
      const direction = orderBy?.order === "desc" ? -1 : 1;
      return [...results].sort((a, b) => direction * (a.order - b.order));
    },
    create: async ({
      data,
    }: {
      data: {
        courseId: string;
        moduleId: string;
        order: number;
        title: string;
        objective?: string | null;
        duration?: number | null;
        metadataJson?: unknown;
        reviewStatus?: string;
        forkedFromId?: string | null;
      };
    }) => {
      const row: FakeLesson = {
        id: id(),
        courseId: data.courseId,
        moduleId: data.moduleId,
        order: data.order,
        title: data.title,
        objective: data.objective ?? null,
        duration: data.duration ?? null,
        metadataJson: data.metadataJson ?? null,
        reviewStatus: data.reviewStatus ?? "PENDING",
        forkedFromId: data.forkedFromId ?? null,
        approvedScriptVersionId: null,
        approvedSlideDeckVersionId: null,
        approvedAudioVersionId: null,
        approvedVideoVersionId: null,
        currentScriptVersionId: null,
        // TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION
        // WITHOUT EVER REUSING VERSION NUMBERS": matches schema.prisma's
        // `@default(0)` - a freshly created lesson has allocated nothing
        // yet, so its first real version is still 1 (0 + 1).
        lastScriptVersionNumber: 0,
      };
      db.lessons.push(row);
      return row;
    },
    // Task 10 (Outline Workspace): deleteOutlineLesson/deleteOutlineModule's
    // cascade - same delete-safety reasoning as module.delete above.
    delete: async ({ where }: { where: { id: string } }) => {
      const idx = db.lessons.findIndex((l) => l.id === where.id);
      if (idx === -1) throw new Error("not found");
      const [row] = db.lessons.splice(idx, 1);
      return row;
    },
    deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
      let count = 0;
      for (let i = db.lessons.length - 1; i >= 0; i -= 1) {
        if (where.id.in.includes(db.lessons[i].id)) {
          db.lessons.splice(i, 1);
          count += 1;
        }
      }
      return { count };
    },
    // Task 10 (Outline Workspace), decision 10: setApprovedOutlineVersion's
    // "does the new version carry any fork lineage at all" check.
    count: async ({
      where,
    }: {
      where: { module: { outlineVersionId: string }; forkedFromId?: { not: null } };
    }) => {
      const moduleIds = new Set(
        db.modules.filter((m) => m.outlineVersionId === where.module.outlineVersionId).map((m) => m.id),
      );
      return db.lessons.filter(
        (l) => moduleIds.has(l.moduleId) && (where.forkedFromId === undefined || l.forkedFromId !== null),
      ).length;
    },
    // Task 5/6: used by scripts.service.ts's/slides.service.ts's
    // getOwnedLesson. The `include.approvedScriptVersion` option (Task 6)
    // resolves the pointed-at ScriptVersion's own status in the same call -
    // used by slides.service.ts's isSlideGenerationReady, mirroring
    // course.findUnique's approvedStrategyVersion/approvedOutlineVersion
    // resolution exactly, one stage further down the pipeline.
    findUnique: async ({
      where,
      include,
    }: {
      where: { id: string };
      include?: {
        approvedScriptVersion?: boolean;
        // TASK 15A (Video Generation Foundation): isVideoGenerationReady
        // needs both of these resolved in the same call, mirroring
        // course.findUnique's own multi-relation resolution
        // (approvedStrategyVersion/approvedOutlineVersion) rather than the
        // single-relation shape approvedScriptVersion above was written
        // for when only one caller needed it.
        approvedSlideDeckVersion?: boolean;
        approvedAudioVersion?: boolean;
      };
    }) => {
      const lesson = db.lessons.find((l) => l.id === where.id);
      if (!lesson) return null;
      if (!include) return lesson;
      const result: Record<string, unknown> = { ...lesson };
      if (include.approvedScriptVersion) {
        result.approvedScriptVersion = lesson.approvedScriptVersionId
          ? db.scriptVersions.find((v) => v.id === lesson.approvedScriptVersionId) ?? null
          : null;
      }
      if (include.approvedSlideDeckVersion) {
        result.approvedSlideDeckVersion = lesson.approvedSlideDeckVersionId
          ? db.slideDeckVersions.find((v) => v.id === lesson.approvedSlideDeckVersionId) ?? null
          : null;
      }
      if (include.approvedAudioVersion) {
        result.approvedAudioVersion = lesson.approvedAudioVersionId
          ? db.audioVersions.find((v) => v.id === lesson.approvedAudioVersionId) ?? null
          : null;
      }
      return result;
    },
    // Task 5: used by scripts.service.ts's approveScriptVersion to set
    // Lesson.approvedScriptVersionId - same generic Object.assign pattern
    // as course.update above.
    //
    // TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT
    // EVER REUSING VERSION NUMBERS": editScriptVersion/handleScriptSuccess
    // now allocate the next ScriptVersion number via Prisma's atomic
    // `data: { lastScriptVersionNumber: { increment: 1 } }` update shape
    // (see this field's doc comment on FakeLesson above), not a plain
    // numeric assignment. A naive `Object.assign(lesson, data)` would store
    // the literal object `{ increment: 1 }` as the field's value instead of
    // performing the arithmetic, silently corrupting every version
    // allocation from that point on. This fake DB has no real concurrent
    // writers (every test runs its `await`s sequentially), so there is no
    // race to simulate here - this only needs to apply the same arithmetic
    // Postgres' `SET col = col + 1` would, not actually arbitrate
    // concurrent access. Handled generically (not special-cased to just
    // `lastScriptVersionNumber`) so any future numeric field adopting the
    // same increment pattern on Lesson is handled correctly without another
    // fix here.
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<{ [K in keyof FakeLesson]: FakeLesson[K] | { increment: number } }>;
    }) => {
      const lesson = db.lessons.find((l) => l.id === where.id);
      if (!lesson) throw new Error("not found");
      applyLessonFieldUpdate(lesson, data);
      return lesson;
    },
    // TASK "FIX AI EDIT APPLY CONCURRENCY RACE (AUDIT FINDING #2)": the
    // atomic compare-and-swap primitive editScriptVersion's Apply path now
    // uses to move `currentScriptVersionId` - same "synchronous
    // read-check-write, no `await` in between" pattern as
    // generationJob.updateMany/workspaceCreditBalance.updateMany above (see
    // this file's own module doc comment for why that makes it safe to test
    // via Promise.all(): two "concurrent" calls cannot interleave
    // mid-operation here, the same atomicity guarantee a single conditional
    // UPDATE gives under real Postgres row-level locking). `where.
    // currentScriptVersionId` is OPTIONAL - editScriptVersion only includes
    // it when the caller actually submitted a `baseVersionId`; omitted
    // entirely (a plain manual edit), this always matches, exactly
    // preserving every non-AI-Edit caller's existing unconditional,
    // last-write-wins behavior.
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; currentScriptVersionId?: string | null } & Record<string, string | null | undefined>;
      data: Partial<{ [K in keyof FakeLesson]: FakeLesson[K] | { increment: number } }>;
    }) => {
      // A.4B.2-Fix1: generalized - every key other than `id` that is PRESENT in `where` must equal the stored value (the approval-pointer compare-and-set).
      const lesson = db.lessons.find(
        (l) =>
          l.id === where.id &&
          Object.entries(where).every(([k, v]) => k === "id" || (l as Record<string, unknown>)[k] === v),
      );
      if (!lesson) return { count: 0 };
      applyLessonFieldUpdate(lesson, data);
      return { count: 1 };
    },
  },

  scriptVersion: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.scriptVersions.find((v) => v.id === where.id) ?? null,
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: { lessonId: string };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      const results = db.scriptVersions.filter((v) => v.lessonId === where.lessonId);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version))[0] ?? null;
    },
    findMany: async ({
      where,
      orderBy,
    }: {
      where: {
        lessonId?: string | { in: string[] };
        courseId?: string;
        // A.4B.2-Fix3 additive: the real query predicate used by staleScriptsForOutlineVersions' capture; previously ignored (see F16).
        outlineVersionId?: { in: string[] } | string;
        status?: { in: StageStatus[] };
      };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      let results = db.scriptVersions.slice();
      if (where.outlineVersionId !== undefined) {
        results = results.filter((v) => inList(v.outlineVersionId, where.outlineVersionId as never));
      }
      if (where.lessonId !== undefined) {
        results =
          typeof where.lessonId === "string"
            ? results.filter((v) => v.lessonId === where.lessonId)
            : results.filter((v) => (where.lessonId as { in: string[] }).in.includes(v.lessonId));
      }
      if (where.courseId !== undefined) {
        results = results.filter((v) => v.courseId === where.courseId);
      }
      if (where.status !== undefined) {
        results = results.filter((v) => inList(v.status, where.status));
      }
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version));
    },
    create: async ({
      data,
    }: {
      data: {
        // TASK "FIX AI EDIT APPLY CONCURRENCY RACE (AUDIT FINDING #2)":
        // editScriptVersion now generates this id itself (so it can be
        // written into Lesson.currentScriptVersionId by the SAME atomic
        // compare-and-swap statement that performs the staleness check,
        // before this row exists at all) rather than leaving it to the
        // schema's `@default(cuid())` - optional so every other existing
        // caller (whole-script generation, restore, etc.) is unaffected.
        id?: string;
        lessonId: string;
        courseId: string;
        outlineVersionId: string;
        generationJobId?: string | null;
        version: number;
        contentJson?: unknown;
        instructions?: string | null;
        status: StageStatus;
        wordCount?: number | null;
        durationSeconds?: number | null;
      };
    }) => {
      const now = new Date();
      const row: FakeScriptVersion = {
        id: data.id ?? id(),
        lessonId: data.lessonId,
        courseId: data.courseId,
        outlineVersionId: data.outlineVersionId,
        generationJobId: data.generationJobId ?? null,
        version: data.version,
        contentJson: data.contentJson ?? null,
        instructions: data.instructions ?? null,
        status: data.status,
        wordCount: data.wordCount ?? null,
        durationSeconds: data.durationSeconds ?? null,
        approvedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      db.scriptVersions.push(row);
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeScriptVersion>;
    }) => {
      const row = db.scriptVersions.find((v) => v.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    },
    // Task 5 staleness cascade (outline.service.ts's
    // staleScriptsForOutlineVersions) - scoped to courseId +
    // outlineVersionId-in-list + status-in-list, matching how it's actually
    // invoked, same shape as outlineVersion.updateMany above.
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id?: { in: string[] };
        courseId?: string;
        lessonId?: { in: string[] };
        outlineVersionId?: { in: string[] };
        status?: { in: StageStatus[] };
      };
      data: Partial<FakeScriptVersion>;
    }) => {
      // Task 10 (Outline Workspace): staleDownstreamForSupersededOutline
      // stales a precomputed set of ScriptVersion rows by id directly -
      // same updateMany call, a different where shape than the existing
      // courseId+outlineVersionId-in-list cascade below.
      // A.4B.2-Fix1 additive: a single-id fenced update (`id: string`, optional lessonId string, status `{ not }`) used by the approval transaction.
      const fenced = typeof (where as { id?: unknown }).id === "string";
      const rows = fenced
        ? db.scriptVersions.filter(
            (v) =>
              v.id === (where as { id?: string }).id &&
              (where.courseId === undefined || v.courseId === where.courseId) &&
              inList(v.lessonId, (where as { lessonId?: unknown }).lessonId as never) &&
              inList(v.status, where.status as never),
          )
        : where.id
        ? db.scriptVersions.filter((v) => where.id!.in.includes(v.id))
        : db.scriptVersions.filter(
            (v) =>
              (where.courseId === undefined || v.courseId === where.courseId) &&
              (where.lessonId === undefined || where.lessonId.in.includes(v.lessonId)) &&
              inList(v.outlineVersionId, where.outlineVersionId) &&
              inList(v.status, where.status),
          );
      for (const row of rows) Object.assign(row, data, { updatedAt: new Date() });
      return { count: rows.length };
    },
    // TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 13:
    // scripts.service.ts's deleteScriptVersion permanently removes exactly
    // one eligible row by id - same shape as artifact.delete/
    // sourceMaterial.delete above.
    delete: async ({ where }: { where: { id: string } }) => {
      const index = db.scriptVersions.findIndex((v) => v.id === where.id);
      if (index === -1) throw new Error("not found");
      const [removed] = db.scriptVersions.splice(index, 1);
      return removed;
    },
    // B5.6 (F49): the guarded delete (id + lesson + status not in [...]) whose affected-row count the service verifies.
    deleteMany: async ({ where }: { where: { id: string; lessonId?: string; status?: { notIn: StageStatus[] } } }) => {
      const matches = (v: (typeof db.scriptVersions)[number]) =>
        v.id === where.id && (where.lessonId === undefined || v.lessonId === where.lessonId) && (where.status === undefined || !where.status.notIn.includes(v.status));
      const before = db.scriptVersions.length;
      const kept = db.scriptVersions.filter((v) => !matches(v));
      db.scriptVersions.length = 0;
      db.scriptVersions.push(...kept);
      return { count: before - kept.length };
    },
  },

  slidePlanVersion: {
    count: async ({ where }: { where: { scriptVersionId: string } }) => db.slidePlanVersions.filter((v) => v.scriptVersionId === where.scriptVersionId).length,
  },
  slidePlanReviewDecision: {
    count: async ({ where }: { where: { scriptVersionId: string } }) => db.slidePlanReviewDecisions.filter((v) => v.scriptVersionId === where.scriptVersionId).length,
  },
  slideDeckVersion: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.slideDeckVersions.find((v) => v.id === where.id) ?? null,
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: { lessonId: string };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      const results = db.slideDeckVersions.filter((v) => v.lessonId === where.lessonId);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version))[0] ?? null;
    },
    findMany: async ({
      where,
      orderBy,
    }: {
      where: {
        lessonId?: string;
        scriptVersionId?: { in: string[] };
        courseId?: string;
        status?: { in: StageStatus[] };
      };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      let results = db.slideDeckVersions.slice();
      if (where.lessonId !== undefined) results = results.filter((v) => v.lessonId === where.lessonId);
      if (where.scriptVersionId !== undefined) {
        results = results.filter((v) => where.scriptVersionId!.in.includes(v.scriptVersionId));
      }
      if (where.courseId !== undefined) results = results.filter((v) => v.courseId === where.courseId);
      if (where.status !== undefined) results = results.filter((v) => inList(v.status, where.status));
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version));
    },
    create: async ({
      data,
    }: {
      data: {
        lessonId: string;
        courseId: string;
        scriptVersionId: string;
        generationJobId?: string | null;
        version: number;
        slideJson?: unknown;
        instructions?: string | null;
        status: StageStatus;
      };
    }) => {
      const now = new Date();
      const row: FakeSlideDeckVersion = {
        id: id(),
        lessonId: data.lessonId,
        courseId: data.courseId,
        scriptVersionId: data.scriptVersionId,
        generationJobId: data.generationJobId ?? null,
        version: data.version,
        slideJson: data.slideJson ?? null,
        instructions: data.instructions ?? null,
        status: data.status,
        pptxArtifactId: null,
        pptxMimeType: null,
        pptxFileSize: null,
        pptxRenderedAt: null,
        approvedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      db.slideDeckVersions.push(row);
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeSlideDeckVersion>;
    }) => {
      const row = db.slideDeckVersions.find((v) => v.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    },
    // Task 6 staleness cascade (slides.service.ts's
    // staleSlideDecksForScriptVersions) - scoped to courseId +
    // scriptVersionId-in-list + status-in-list, same shape as
    // scriptVersion.updateMany above.
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        courseId: string;
        // A.4B.2 additive: exact-id filter used by lifecycle/downstreamStaleness.ts.
        id?: { in: string[] };
        scriptVersionId?: { in: string[] };
        status?: { in: StageStatus[] };
      };
      data: Partial<FakeSlideDeckVersion>;
    }) => {
      const rows = db.slideDeckVersions.filter(
        (v) =>
          v.courseId === where.courseId &&
          inList(v.lessonId, (where as { lessonId?: string }).lessonId) &&
          ("id" in where ? inList(v.id, (where as { id?: string | { in: string[] } }).id as never) : true) &&
          inList(v.scriptVersionId, where.scriptVersionId) &&
          inList(v.status, where.status),
      );
      for (const row of rows) Object.assign(row, data, { updatedAt: new Date() });
      return { count: rows.length };
    },
    // TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 13:
    // scripts.service.ts's deleteScriptVersion's downstream-reference
    // safety check - "does any SlideDeckVersion (approved or not, current
    // or historical) still point at this ScriptVersion". A plain count, not
    // `{ count }` - matches real Prisma's `count()` return shape (a bare
    // number), unlike `updateMany`/`deleteMany` above.
    count: async ({ where }: { where: { scriptVersionId: string } }) =>
      db.slideDeckVersions.filter((v) => v.scriptVersionId === where.scriptVersionId).length,
  },

  // TASK 14 (Voice Generation): a real, written model now - same query
  // shapes as slideDeckVersion above, one stage further up the pipeline.
  // scripts.service.ts's deleteScriptVersion's downstream-reference count
  // check (unchanged from before this task) continues to work against the
  // same `scriptVersionId` field.
  audioVersion: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.audioVersions.find((v) => v.id === where.id) ?? null,
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: { lessonId: string };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      const results = db.audioVersions.filter((v) => v.lessonId === where.lessonId);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version))[0] ?? null;
    },
    findMany: async ({
      where,
      orderBy,
    }: {
      where: {
        lessonId?: string;
        scriptVersionId?: { in: string[] };
        courseId?: string;
        status?: { in: StageStatus[] };
      };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      let results = db.audioVersions.slice();
      if (where.lessonId !== undefined) results = results.filter((v) => v.lessonId === where.lessonId);
      if (where.scriptVersionId !== undefined) {
        results = results.filter((v) => where.scriptVersionId!.in.includes(v.scriptVersionId));
      }
      if (where.courseId !== undefined) results = results.filter((v) => v.courseId === where.courseId);
      if (where.status !== undefined) results = results.filter((v) => inList(v.status, where.status));
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version));
    },
    create: async ({
      data,
    }: {
      data: {
        lessonId: string;
        courseId: string;
        scriptVersionId: string;
        generationJobId?: string | null;
        version: number;
        voiceId?: string | null;
        voiceSettingsJson?: unknown;
        instructions?: string | null;
        // Task 14: unlike SlideDeckVersion (created with null file
        // pointers, populated later by a separate render call), a
        // voice AudioVersion is created ALREADY carrying its generated
        // file's metadata in one call - see voice.service.ts's
        // handleVoiceSuccess, which has no separate "render" step the
        // way slides does (Decision 5: there is no decoupling point
        // between the TTS call and its storage write).
        durationSeconds?: number | null;
        audioArtifactId?: string | null;
        audioMimeType?: string | null;
        audioFileSize?: number | null;
        audioGeneratedAt?: Date | null;
        status: StageStatus;
      };
    }) => {
      const now = new Date();
      const row: FakeAudioVersion = {
        id: id(),
        lessonId: data.lessonId,
        courseId: data.courseId,
        scriptVersionId: data.scriptVersionId,
        generationJobId: data.generationJobId ?? null,
        version: data.version,
        voiceId: data.voiceId ?? null,
        voiceSettingsJson: data.voiceSettingsJson ?? null,
        instructions: data.instructions ?? null,
        durationSeconds: data.durationSeconds ?? null,
        audioArtifactId: data.audioArtifactId ?? null,
        audioMimeType: data.audioMimeType ?? null,
        audioFileSize: data.audioFileSize ?? null,
        audioGeneratedAt: data.audioGeneratedAt ?? null,
        status: data.status,
        approvedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      db.audioVersions.push(row);
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeAudioVersion>;
    }) => {
      const row = db.audioVersions.find((v) => v.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    },
    // Task 14 staleness cascade (voice.service.ts's
    // staleAudioVersionsForScriptVersions) - identical shape to
    // slideDeckVersion.updateMany above, called from the same trigger
    // point (scripts.service.ts's approveScriptVersion).
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        courseId: string;
        // A.4B.2 additive: exact-id filter used by lifecycle/downstreamStaleness.ts.
        id?: { in: string[] };
        scriptVersionId?: { in: string[] };
        status?: { in: StageStatus[] };
      };
      data: Partial<FakeAudioVersion>;
    }) => {
      const rows = db.audioVersions.filter(
        (v) =>
          v.courseId === where.courseId &&
          inList(v.lessonId, (where as { lessonId?: string }).lessonId) &&
          ("id" in where ? inList(v.id, (where as { id?: string | { in: string[] } }).id as never) : true) &&
          inList(v.scriptVersionId, where.scriptVersionId) &&
          inList(v.status, where.status),
      );
      for (const row of rows) Object.assign(row, data, { updatedAt: new Date() });
      return { count: rows.length };
    },
    // scripts.service.ts's deleteScriptVersion's downstream-reference
    // safety check - unchanged shape from before this task.
    count: async ({ where }: { where: { scriptVersionId: string } }) =>
      db.audioVersions.filter((v) => v.scriptVersionId === where.scriptVersionId).length,
  },

  // TASK 15A (Video Generation Foundation): a real, written model now -
  // same query shapes as slideDeckVersion/audioVersion above, pinned to
  // TWO upstream version ids (deckVersionId/audioVersionId) instead of
  // one scriptVersionId.
  videoVersion: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.videoVersions.find((v) => v.id === where.id) ?? null,
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: { lessonId: string };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      const results = db.videoVersions.filter((v) => v.lessonId === where.lessonId);
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version))[0] ?? null;
    },
    findMany: async ({
      where,
      orderBy,
    }: {
      where: {
        lessonId?: string;
        deckVersionId?: { in: string[] };
        audioVersionId?: { in: string[] };
        courseId?: string;
        status?: { in: StageStatus[] };
      };
      orderBy?: { version: "asc" | "desc" };
    }) => {
      let results = db.videoVersions.slice();
      if (where.lessonId !== undefined) results = results.filter((v) => v.lessonId === where.lessonId);
      if (where.deckVersionId !== undefined) {
        results = results.filter((v) => where.deckVersionId!.in.includes(v.deckVersionId));
      }
      if (where.audioVersionId !== undefined) {
        results = results.filter((v) => where.audioVersionId!.in.includes(v.audioVersionId));
      }
      if (where.courseId !== undefined) results = results.filter((v) => v.courseId === where.courseId);
      if (where.status !== undefined) results = results.filter((v) => inList(v.status, where.status));
      const direction = orderBy?.version === "asc" ? 1 : -1;
      return [...results].sort((a, b) => direction * (a.version - b.version));
    },
    create: async ({
      data,
    }: {
      data: {
        lessonId: string;
        courseId: string;
        deckVersionId: string;
        audioVersionId: string;
        generationJobId?: string | null;
        version: number;
        settingsJson?: unknown;
        durationSeconds?: number | null;
        videoArtifactId?: string | null;
        videoMimeType?: string | null;
        videoFileSize?: number | null;
        videoGeneratedAt?: Date | null;
        status: StageStatus;
      };
    }) => {
      const now = new Date();
      const row: FakeVideoVersion = {
        id: id(),
        lessonId: data.lessonId,
        courseId: data.courseId,
        deckVersionId: data.deckVersionId,
        audioVersionId: data.audioVersionId,
        generationJobId: data.generationJobId ?? null,
        version: data.version,
        settingsJson: data.settingsJson ?? null,
        durationSeconds: data.durationSeconds ?? null,
        videoArtifactId: data.videoArtifactId ?? null,
        videoMimeType: data.videoMimeType ?? null,
        videoFileSize: data.videoFileSize ?? null,
        videoGeneratedAt: data.videoGeneratedAt ?? null,
        status: data.status,
        approvedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      db.videoVersions.push(row);
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<FakeVideoVersion>;
    }) => {
      const row = db.videoVersions.find((v) => v.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    },
    // TASK 15A instruction 10: targeted video staleness - two separate
    // cascades (one keyed to deckVersionId, one to audioVersionId), each
    // scoped to courseId + an exact upstream-id-list + status-in-list,
    // same shape as slideDeckVersion.updateMany/audioVersion.updateMany
    // above.
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        courseId: string;
        deckVersionId?: { in: string[] };
        audioVersionId?: { in: string[] };
        status?: { in: StageStatus[] };
      };
      data: Partial<FakeVideoVersion>;
    }) => {
      const rows = db.videoVersions.filter(
        (v) =>
          v.courseId === where.courseId &&
          inList(v.lessonId, (where as { lessonId?: string }).lessonId) &&
          ("id" in where ? inList(v.id, (where as { id?: string | { in: string[] } }).id as never) : true) &&
          inList(v.deckVersionId, where.deckVersionId) &&
          inList(v.audioVersionId, where.audioVersionId) &&
          inList(v.status, where.status),
      );
      for (const row of rows) Object.assign(row, data, { updatedAt: new Date() });
      return { count: rows.length };
    },
  },

  // Task 10 (Outline Workspace), decision 3: MVP Topic shape only.
  topic: {
    findMany: async ({
      where,
      orderBy,
    }: {
      where: { lessonId: string | { in: string[] } };
      orderBy?: { order: "asc" | "desc" };
    }) => {
      const results =
        typeof where.lessonId === "string"
          ? db.topics.filter((t) => t.lessonId === where.lessonId)
          : db.topics.filter((t) => (where.lessonId as { in: string[] }).in.includes(t.lessonId));
      const direction = orderBy?.order === "desc" ? -1 : 1;
      return [...results].sort((a, b) => direction * (a.order - b.order));
    },
    create: async ({ data }: { data: { lessonId: string; order: number; title: string } }) => {
      const row: FakeTopic = { id: id(), lessonId: data.lessonId, order: data.order, title: data.title };
      db.topics.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeTopic> }) => {
      const row = db.topics.find((t) => t.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    },
    delete: async ({ where }: { where: { id: string } }) => {
      const idx = db.topics.findIndex((t) => t.id === where.id);
      if (idx === -1) throw new Error("not found");
      const [row] = db.topics.splice(idx, 1);
      return row;
    },
    deleteMany: async ({ where }: { where: { lessonId: string | { in: string[] } } }) => {
      let count = 0;
      for (let i = db.topics.length - 1; i >= 0; i -= 1) {
        const matches =
          typeof where.lessonId === "string"
            ? db.topics[i].lessonId === where.lessonId
            : (where.lessonId as { in: string[] }).in.includes(db.topics[i].lessonId);
        if (matches) {
          db.topics.splice(i, 1);
          count += 1;
        }
      }
      return { count };
    },
  },

  // Task 10 (Outline Workspace), decision 7: the previously-unused
  // Approval model - now actually written by outline.service.ts's
  // recordOutlineApproval.
  approval: {
    create: async ({
      data,
    }: {
      data: {
        entityType: string;
        entityId: string;
        versionId: string;
        userId: string;
        decision: string;
        comment?: string | null;
      };
    }) => {
      const row: FakeApproval = {
        id: id(),
        entityType: data.entityType,
        entityId: data.entityId,
        versionId: data.versionId,
        userId: data.userId,
        decision: data.decision,
        comment: data.comment ?? null,
        createdAt: new Date(),
      };
      db.approvals.push(row);
      return row;
    },
    findMany: async ({ where }: { where: { entityId: string } }) =>
      db.approvals.filter((a) => a.entityId === where.entityId),
  },

  /**
   * REGRESSION FIX (AUDIT FINDING #1 follow-up - "local validation found a
   * real regression"): this previously ran the interactive-transaction
   * callback with no rollback whatsoever - every fake method below mutates
   * `db` eagerly and permanently, so if the callback threw partway through,
   * whatever it had already written stayed written. Every transaction in
   * this codebase happened to write its terminal/finalizing field LAST
   * (see generation.worker.ts's runClaimedJob, pre-dating this fix), so a
   * throw from stage validation/handler logic always occurred before any
   * write had actually happened - "nothing was written" was
   * indistinguishable from "the write was rolled back," and this gap went
   * unnoticed.
   *
   * generation.worker.ts's stale-RUNNING-job ownership guard (AUDIT FINDING
   * #1) is the first code to make a transaction's FIRST write be something
   * a later step can still invalidate (the `status: "RUNNING" ->
   * "SUCCEEDED"` CAS, followed by stage validation that can throw
   * GenerationValidationError). Real Postgres rolls that CAS back
   * automatically when the transaction aborts - correctly reverting status
   * to RUNNING so the failure path's own CAS can then transition it to
   * FAILED_VALIDATION, exactly as before this feature existed. This fake
   * must provide that same guarantee for the ownership-guard design (and
   * any future one) to be testable at all: snapshot every table before
   * running the callback, and if it throws, restore every table in place
   * (same array identities - other code may hold a direct reference to
   * `db.<table>`, e.g. via destructuring `db` once at module scope) before
   * rethrowing. `structuredClone` is sufficient here because every row
   * field in this file is already structured-clone-safe (plain objects/
   * arrays/strings/numbers/null/Date - no functions, no class instances).
   *
   * This does NOT change the atomicity guarantee the module's own doc
   * comment already describes for a single conditional `updateMany` (that
   * guarantee came from synchronous read-check-write, unrelated to this) -
   * it adds the SEPARATE guarantee that an interactive transaction's writes
   * are all-or-nothing, which production code has always depended on and
   * this fake had never actually provided.
   */
  /**
   * R3-4D.3.C test-only. Supports exactly ONE raw query: the stale-recovery provider-attempt guard (reads "ProviderExecutionAttempt" by jobId and
   * compares inFlightUntil strictly with the database clock truncated to milliseconds). Any other raw query throws, so no test silently
   * relies on an unmodelled statement. It proves the worker's use of the result, NOT PostgreSQL semantics (see the PG integration tests).
   */
  $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    // UX-3C.5A.3 test-only. The two statements of the Course intake lock protocol (courses.intakeLock.ts). This fake has NO locks and NO isolation: it
    // only lets the transaction body run and answers "does this workspace own the course". It proves nothing about PostgreSQL concurrency.
    if (/set_config\(\s*'lock_timeout'/.test(text)) return [{ set_config: String(values[0]) }];
    if (/FROM "Course"/.test(text) && /FOR NO KEY UPDATE/.test(text)) {
      const [courseId, workspaceId] = values as [string, string];
      return db.courses.some((c) => c.id === courseId && c.workspaceId === workspaceId) ? [{ id: courseId }] : [];
    }
    if (!/"ProviderExecutionAttempt"/.test(text) || !/clock_timestamp\(\)/.test(text) || !/"inFlightUntil"\s*>/.test(text)) {
      throw new Error("fake-prisma: unsupported raw query");
    }
    const nowMs = fakeDbClock.nowMs ?? Date.now();
    const jobId = values[0] as string;
    return db.providerExecutionAttempts
      .filter((a) => a.jobId === jobId)
      .map((a) => ({ state: a.state, unexpired: a.inFlightUntil.getTime() > nowMs }));
  },
  $transaction: async (arg: unknown) => {
    if (typeof arg === "function") {
      const snapshot = structuredClone(db);
      try {
        return await (arg as (tx: typeof prisma) => Promise<unknown>)(prisma);
      } catch (err) {
        for (const key of Object.keys(db) as (keyof typeof db)[]) {
          const table = db[key] as unknown[];
          table.length = 0;
          table.push(...(snapshot[key] as unknown[]));
        }
        throw err;
      }
    }
    return Promise.all(arg as Promise<unknown>[]);
  },
};

/** UX-3C.5CD.FIX1 (F1): the current stored revision of a fake canonical version (the column default 1 when the row predates the field), for tests that must send `expectedRevision`. */
export function canonicalRevisionOf(versionId: string): number {
  return db.canonicalBriefVersions.find((v) => v.id === versionId)?.revision ?? 1;
}
