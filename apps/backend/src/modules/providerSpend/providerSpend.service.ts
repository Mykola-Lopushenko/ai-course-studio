import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  GATE_KEY_RE,
  type ProviderSpendConfig,
  providerSpendConfigFingerprint,
  providerSpendConfigSnapshot,
  validateLockTimeoutMs,
  validateProviderSpendConfig,
} from "./providerSpend.config";
import { parseFrozenTokenPricing } from "./providerSpend.pricing";
import { authorizationFingerprintOf, canonicalStringify, toJsonSafe } from "./providerSpend.serialize";
import { evaluateOwnershipWindow, requiredSendWindowMs } from "./providerSpend.time";
import {
  type ActualCounter,
  type AttemptAccountingRow,
  type AttemptState,
  COUNTER_SCOPES_IN_LOCK_ORDER,
  type CounterAmounts,
  type CounterScope,
  compareCounters,
  counterContribution,
  counterIdentityFor,
  evaluateAdmission,
  type LimitDenialCode,
  reconstructExpectedCounters,
  transitionDelta,
} from "./providerSpend.accounting";
import {
  type FirstSettlementInput,
  type NormalizedSettlement,
  type ProviderSendTicket,
  type ReconciliationInput,
  takeProviderSendTicketIssuer,
  type ProviderSendTicketIssuer,
  normalizeFirstSettlement,
  normalizeReconciliation,
} from "./providerSpend.evidence";

/**
 * A4-R3-4C.2. The atomic provider spend service. INTERNAL: no route, no environment variable, no scheduler, no worker
 * integration, no provider client and no customer-credit operation lives here. Every function takes an explicit
 * PrismaClient and an explicit validated configuration, and does all money arithmetic in integer micro-USD (bigint).
 *
 * LOCK ORDER (the only order, everywhere):
 *   1. GenerationJob row            SELECT ... FOR UPDATE   (acquisition only; same position as in every other job transaction)
 *   2. ProviderSendGate row         SELECT ... FOR UPDATE   (acquisition only; the cross-period in-flight mutex)
 *   3. ProviderSpendCounter rows    GLOBAL_DAILY_SPEND, USER_DAILY_SPEND, USER_MONTHLY_SPEND, GLOBAL_DAILY_FAILED_COST
 *      (one statement per row, in exactly that order)
 *   Settlement/reconciliation/expiry take the ATTEMPT row first (by the conditional UPDATE), then step 3 in the same order,
 *   and never take the job row or the gate. Acquisition only INSERTS a new attempt row after step 3, so no cycle exists.
 *   No lesson, script or billing lock is taken here, so the order is compatible with the worker, persistence and billing paths
 *   (the job row is always their first lock too).
 *
 * No provider I/O happens in any transaction. A send authorization is usable only after its transaction commits.
 */

// ---- public types --------------------------------------------------------------------------------------------------

/** What an authorization is bound to. Server-derived from the database by a stage deriver, then compared field by field. */
/**
 * R3-4C.4C: the ONE ticket issuer (take-once capability). Only this module may issue tickets. It is taken lazily on the first acquisition,
 * BEFORE any database work, and shared by every service instance in the process; if another module already took it, acquisition fails
 * visibly before anything is committed.
 */
let ticketIssuer: ProviderSendTicketIssuer | null = null;
const issuerForService = (): ProviderSendTicketIssuer => (ticketIssuer ??= takeProviderSendTicketIssuer());

export interface ProviderSendBindings {
  jobId: string;
  workspaceId: string;
  userId: string;
  courseId: string;
  lessonId: string;
  quoteId: string;
  /** Credits reserved on the quote (customer system; compared, never changed here). */
  reservedCredits: number;
  approvedScriptVersionId: string;
  scriptFingerprint: string;
  provider: string;
  model: string;
  executionMode: string;
  promptVersion: string;
  promptFingerprint: string;
  wireSchemaVersion: string;
  wireSchemaFingerprint: string;
  /** Estimated exposure bound (micro-USD). An admission-control estimate, not a guaranteed maximum charge. */
  estimatedCeilingMicroUsd: bigint;
  /** Frozen pricing facts persisted on the attempt. */
  pricing: Record<string, unknown>;
}

export interface BindingJobRow {
  id: string;
  userId: string;
  courseId: string;
  stage: string;
  quoteId: string;
  targetType: string | null;
  targetId: string | null;
  inputSnapshot: unknown;
}
export interface BindingQuoteRow {
  id: string;
  workspaceId: string;
  courseId: string;
  stage: string;
  estimatedCredits: number;
  /**
   * R3-4D.4 (Tier 2): the quote's frozen snapshot, read in the SAME acquisition transaction as the other quote columns (one more selected column on the
   * existing, lock-free quote read; no new statement, row lock or lock order). A stage deriver may require it; deriving without it fails closed.
   */
  costDriversJson?: unknown;
}
/**
 * Derives the bindings an authorization MUST have, purely from database facts and trusted server policy. It receives NO caller
 * input (provider, model and execution mode are server facts, not caller intent). Returns null when the facts are unusable.
 */
export type StageBindingDeriver = (ctx: { job: BindingJobRow; quote: BindingQuoteRow }) => ProviderSendBindings | null;

/**
 * Everything the service needs to know about one stage. The send gate belongs to the stage (D-C2.4): a caller of the
 * production-equivalent service cannot select a gate key. All covered stages sharing one gate key share one in-flight mutex.
 */
export interface StageBinding {
  /** Slug of the single cross-period mutex row (same rule as the database CHECK). */
  gateKey: string;
  derive: StageBindingDeriver;
}

export type ProviderSpendClock =
  | { kind: "database" }
  /** TEST-ONLY (refused unless NODE_ENV is "test"): a fixed UTC instant, ISO text without zone, to exercise period boundaries. */
  | { kind: "fixed_for_tests"; utcIso: () => string };

export type AnomalyKind =
  | "LIMIT_DENIED"
  | "COST_OVERRUN"
  | "UNKNOWN_COST_RECORDED"
  | "IN_FLIGHT_EXPIRED"
  | "COUNTER_DISCREPANCY"
  | "COUNTER_INTEGRITY_VIOLATION";
/** Safe fields only: identifiers, scopes and amounts as decimal strings. Never prompts, scripts, responses or credentials. */
export interface ProviderSpendAnomaly {
  kind: AnomalyKind;
  attemptId?: string;
  jobId?: string;
  code?: string;
  scope?: string;
  periodKey?: string;
  limitMicroUsd?: string;
  currentMicroUsd?: string;
  requestedMicroUsd?: string;
  ceilingMicroUsd?: string;
  actualMicroUsd?: string;
  overrunMicroUsd?: string;
  count?: number;
  expectedReservedMicroUsd?: string;
  expectedSettledMicroUsd?: string;
}

export interface ProviderSpendDeps {
  db: PrismaClient;
  config: ProviderSpendConfig;
  /** Stage -> binding. A stage without an entry cannot be authorized (fail closed). */
  bindings: Readonly<Record<string, StageBinding>>;
  clock?: ProviderSpendClock;
  /**
   * Observer for safe anomaly events. Called ONLY after the relevant transaction has committed or rolled back, never while a
   * lock is held. It may be synchronous or return a promise: a thrown error or a rejected promise is swallowed and can never
   * change a financial result, cause a retry or become an unhandled rejection.
   */
  onAnomaly?: (event: ProviderSpendAnomaly) => void | Promise<void>;
}

export type DenialCode =
  | LimitDenialCode
  | "INVALID_INPUT"
  | "JOB_NOT_FOUND"
  | "OWNERSHIP_LOST"
  | "OWNERSHIP_WINDOW_INSUFFICIENT"
  | "ATTEMPT_ALREADY_EXISTS"
  | "STAGE_UNSUPPORTED"
  | "AUTHORIZATION_MISMATCH"
  | "RESERVATION_INVALID"
  | "ACCOUNTING_PERIOD_CHANGED"
  | "COUNTER_INTEGRITY_VIOLATION"
  | "LOCK_TIMEOUT"
  | "DEADLOCK_DETECTED"
  | "TRANSACTION_TIMEOUT";

export interface AcquireSendInput {
  jobId: string;
  /** The worker that claimed the job and the `claimedAt` it observed. Both must still match the locked job row. */
  ownership: { workerId: string; claimedAt: Date };
  authorization: ProviderSendBindings;
}
export interface AcquiredAttempt {
  attemptId: string;
  jobId: string;
  /** UTC wall-clock instant as `YYYY-MM-DDTHH:MM:SS.mmm` (no zone). */
  sendAuthorizedAt: string;
  inFlightUntil: string;
  globalDayKey: string;
  userMonthKey: string;
  estimatedCeilingMicroUsd: string;
  authorizationFingerprint: string;
  limitConfigFingerprint: string;
}
export type AcquireSendResult =
  | {
      status: "ACQUIRED";
      attempt: AcquiredAttempt;
      /** In-process evidence handle. Obtain the single claim with `ticket.claim(binding)`; call `claim.markInvoked()` immediately before any provider I/O, or `claim.abandon()` on a pre-invocation failure. */
      ticket: ProviderSendTicket;
    }
  | {
      status: "DENIED";
      code: DenialCode;
      /** True when trying again later may succeed (lock contention, a budget that frees up). The service never retries itself. */
      retryable: boolean;
      detail?: Record<string, string | number | string[]>;
    };

export interface AttemptSettlementView {
  attemptId: string;
  jobId: string;
  authorizationFingerprint: string;
  state: AttemptState;
  /** Decimal string; null = unknown cost. */
  actualCostMicroUsd: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
  errorCategory: string | null;
  httpStatus: number | null;
  reconciliationSource: string | null;
}

export type SettleResult =
  | {
      status: "APPLIED";
      attemptId: string;
      state: AttemptState;
      /** Decimal string; null only for UNKNOWN_COST. */
      actualCostMicroUsd: string | null;
      overrunMicroUsd: string | null;
    }
  | { status: "NOT_APPLIED"; attemptId: string; currentState: AttemptState | "NOT_FOUND" }
  | { status: "REJECTED"; code: string; field?: string };

export interface ExpireResult {
  expiredAttemptIds: string[];
}

export interface SerializedCounter {
  scope: string;
  scopeKey: string;
  periodKey: string;
  reservedMicroUsd: string;
  settledMicroUsd: string;
}
export interface ReconstructionReport {
  scannedAttempts: number;
  consistent: boolean;
  discrepancies: {
    kind: "MISSING_COUNTER" | "UNEXPECTED_COUNTER" | "AMOUNT_MISMATCH";
    scope: string;
    scopeKey: string;
    periodKey: string;
    expected: { reservedMicroUsd: string; settledMicroUsd: string } | null;
    actual: { reservedMicroUsd: string; settledMicroUsd: string } | null;
  }[];
  expectedCounters: SerializedCounter[];
}

/** Unexpected database or invariant failure. Carries only a SQLSTATE and a fixed code; never raw driver text. */
export class ProviderSpendInternalError extends Error {
  constructor(
    readonly code:
      | "DATABASE_ERROR"
      | "COUNTER_ROW_MISSING"
      | "COUNTER_INVARIANT_VIOLATION"
      | "STATE_REJECTED_BY_DATABASE"
      | "ARITHMETIC_OVERFLOW"
      | "LOCK_TIMEOUT"
      | "DEADLOCK_DETECTED"
      | "TRANSACTION_TIMEOUT",
    readonly sqlState?: string,
  ) {
    super(`provider spend internal error: ${code}${sqlState ? ` (${sqlState})` : ""}`);
    this.name = "ProviderSpendInternalError";
  }
}

// ---- internals -----------------------------------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;
class Denied extends Error {
  constructor(
    readonly code: DenialCode,
    readonly retryable = false,
    readonly detail?: Record<string, string | number | string[]>,
  ) {
    super(code);
  }
}

interface NowRow {
  nowMs: bigint;
  tText: string;
  dayKey: string;
}
interface JobRow {
  id: string;
  status: string;
  lockedBy: string | null;
  claimedMs: bigint | null;
  userId: string;
  courseId: string;
  stage: string;
  quoteId: string;
  targetType: string | null;
  targetId: string | null;
  inputSnapshot: unknown;
}

const TEXT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SECRET_KEY_RE = /(api[-_]?key|secret|password|authorization|bearer|credential)/i;
const MAX_PRICING_JSON = 16_384;

function sqlStateOf(e: unknown): string {
  const err = e as { code?: string; message?: string; meta?: { code?: string; message?: string } };
  const m = /Code: `([0-9A-Z]{5})`/.exec(err?.message ?? "");
  return err?.meta?.code ?? m?.[1] ?? "";
}
function prismaCodeOf(e: unknown): string {
  return (e as { code?: string })?.code ?? "";
}
function isUniqueJobViolation(e: unknown): boolean {
  if (sqlStateOf(e) !== "23505") return false;
  const text = `${(e as Error)?.message ?? ""} ${JSON.stringify((e as { meta?: unknown })?.meta ?? {})}`;
  return /ProviderExecutionAttempt_jobId_key|Key \(\\?"jobId\\?"\)/.test(text);
}

/** Authoritative UTC time from PostgreSQL (or the test clock), truncated to milliseconds (the column precision). */
async function readNowFor(clock: ProviderSpendClock, tx: Tx): Promise<NowRow> {
  const source =
    clock.kind === "fixed_for_tests"
      ? Prisma.sql`date_trunc('milliseconds', ${clock.utcIso()}::timestamp)`
      : Prisma.sql`date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')`;
  const rows = await tx.$queryRaw<NowRow[]>(Prisma.sql`
    SELECT floor(extract(epoch FROM c.t) * 1000)::bigint AS "nowMs",
           to_char(c.t, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "tText",
           lpad(extract(year FROM c.t)::int::text, 4, '0') || '-' || lpad(extract(month FROM c.t)::int::text, 2, '0')
             || '-' || lpad(extract(day FROM c.t)::int::text, 2, '0') AS "dayKey"
      FROM (SELECT ${source} AS t) c`);
  return rows[0]!;
}

/**
 * The ONE expiry implementation (database time, SKIP LOCKED, never a release: SEND_AUTHORIZED -> UNKNOWN_COST with the ceiling untouched, no counter
 * written). Used by the full service and by the expiry-only maintenance service below; it needs only a database handle, a lock timeout and a clock.
 */
async function runExpiry(
  db: PrismaClient,
  lockTimeoutMs: number,
  clock: ProviderSpendClock,
  emit: (e: ProviderSpendAnomaly) => void,
  opts: { limit: number },
): Promise<ExpireResult> {
  if (!Number.isSafeInteger(opts?.limit) || opts.limit < 1 || opts.limit > 1000) throw new RangeError("limit must be 1-1000");
  try {
    const rows = await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`;
        const now = await readNowFor(clock, tx);
        return tx.$queryRaw<{ id: string; jobId: string; ceiling: bigint }[]>`
          UPDATE "ProviderExecutionAttempt" SET "state" = 'UNKNOWN_COST'::"ProviderExecutionAttemptState", "unknownRecordedAt" = ${now.tText}::timestamp,
                 "errorCategory" = 'in-flight-expired', "updatedAt" = ${now.tText}::timestamp
           WHERE "id" IN (SELECT "id" FROM "ProviderExecutionAttempt"
                           WHERE "state" = 'SEND_AUTHORIZED' AND "inFlightUntil" <= ${now.tText}::timestamp
                           ORDER BY "inFlightUntil" ASC, "id" ASC LIMIT ${opts.limit} FOR UPDATE SKIP LOCKED)
          RETURNING "id", "jobId", "estimatedCeilingMicroUsd" AS "ceiling"`;
      },
      { timeout: 5_000, maxWait: 2_000 },
    );
    for (const r of rows) emit({ kind: "IN_FLIGHT_EXPIRED", attemptId: r.id, jobId: r.jobId, ceilingMicroUsd: r.ceiling.toString() });
    return { expiredAttemptIds: rows.map((r) => r.id).sort() };
  } catch (e) {
    const st = sqlStateOf(e);
    if (st === "55P03") throw new ProviderSpendInternalError("LOCK_TIMEOUT", st);
    if (st === "40P01") throw new ProviderSpendInternalError("DEADLOCK_DETECTED", st);
    if (prismaCodeOf(e) === "P2028") throw new ProviderSpendInternalError("TRANSACTION_TIMEOUT");
    throw new ProviderSpendInternalError("DATABASE_ERROR", st || undefined);
  }
}

/**
 * EXPIRY-ONLY maintenance service (R3-4C.5B.3, D-C4.48). It needs ONLY a database handle and a validated lock timeout: no limits, no pricing, no bindings, no
 * ticket issuer. Its sole method converts expired SEND_AUTHORIZED attempts to UNKNOWN_COST (exposure retained). It cannot authorize, send, settle or release.
 */
export function createProviderSpendExpiryService(deps: { db: PrismaClient; lockTimeoutMs: number; clock?: ProviderSpendClock; onAnomaly?: ProviderSpendDeps["onAnomaly"] }) {
  const lockTimeoutMs = validateLockTimeoutMs(deps.lockTimeoutMs); // fails closed
  const clock: ProviderSpendClock = deps.clock ?? { kind: "database" };
  if (clock.kind === "fixed_for_tests" && process.env.NODE_ENV !== "test") throw new Error("a fixed provider spend clock can only be used when NODE_ENV is test");
  const emit = (e: ProviderSpendAnomaly): void => {
    try {
      const r: unknown = deps.onAnomaly?.(e);
      if (r !== null && typeof r === "object" && typeof (r as { then?: unknown }).then === "function") (r as PromiseLike<unknown>).then(undefined, () => undefined);
    } catch {
      /* an observer must never affect accounting */
    }
  };
  return Object.freeze({ expireInFlightAuthorizations: (opts: { limit: number }) => runExpiry(deps.db, lockTimeoutMs, clock, emit, opts) });
}

/** Pricing and configuration snapshots must be bounded JSON objects with no credential-like keys. */
export function validatePricingSnapshot(p: unknown): Record<string, unknown> | null {
  if (typeof p !== "object" || p === null || Array.isArray(p)) return null;
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > 8) return false;
    if (Array.isArray(v)) return v.every((x) => walk(x, depth + 1));
    if (v && typeof v === "object")
      return Object.entries(v as object).every(([k, x]) => !SECRET_KEY_RE.test(k) && walk(x, depth + 1));
    return v === null || ["string", "number", "boolean"].includes(typeof v);
  };
  if (!walk(p, 0)) return null;
  try {
    return canonicalStringify(p).length <= MAX_PRICING_JSON ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function validateBindingsShape(a: unknown): a is ProviderSendBindings {
  if (typeof a !== "object" || a === null) return false;
  const o = a as Record<string, unknown>;
  const strs = [
    "jobId", "workspaceId", "userId", "courseId", "lessonId", "quoteId", "approvedScriptVersionId", "scriptFingerprint",
    "provider", "model", "executionMode", "promptVersion", "promptFingerprint", "wireSchemaVersion", "wireSchemaFingerprint",
  ];
  if (!strs.every((k) => typeof o[k] === "string" && (o[k] as string).trim().length > 0 && (o[k] as string).length <= 256)) return false;
  if (!TEXT_ID.test(o.provider as string) || (o.provider as string).length > 64) return false;
  if (!TEXT_ID.test(o.executionMode as string) || (o.executionMode as string).length > 64) return false;
  if ((o.model as string).length > 128) return false;
  if (typeof o.estimatedCeilingMicroUsd !== "bigint" || o.estimatedCeilingMicroUsd <= 0n) return false;
  if (!Number.isSafeInteger(o.reservedCredits) || (o.reservedCredits as number) < 1) return false;
  if (validatePricingSnapshot(o.pricing) === null) return false;
  // The frozen pricing must be a complete, supported snapshot for exactly this provider and model, and must attribute the same
  // estimated ceiling (a mismatched attribution is rejected, never repaired).
  const fp = parseFrozenTokenPricing(o.pricing, { provider: o.provider as string, modelId: o.model as string });
  return fp !== null && fp.quote.maxProviderCostMicroUsd === (o.estimatedCeilingMicroUsd as bigint).toString(10);
}

function differingFields(expected: ProviderSendBindings, actual: ProviderSendBindings): string[] {
  const keys = Object.keys(expected) as (keyof ProviderSendBindings)[];
  return keys.filter((k) => canonicalStringify(expected[k]) !== canonicalStringify(actual[k])).sort();
}

// ---- factory -------------------------------------------------------------------------------------------------------

export function createProviderSpendService(deps: ProviderSpendDeps) {
  const config = validateProviderSpendConfig(deps.config); // fails closed
  const { db } = deps;
  const clock: ProviderSpendClock = deps.clock ?? { kind: "database" };
  if (clock.kind === "fixed_for_tests" && process.env.NODE_ENV !== "test")
    throw new Error("a fixed provider spend clock can only be used when NODE_ENV is test");
  for (const [stage, b] of Object.entries(deps.bindings ?? {}))
    if (!b || typeof b.derive !== "function" || typeof b.gateKey !== "string" || !GATE_KEY_RE.test(b.gateKey))
      throw new Error(`invalid stage binding for "${stage}" (gate key or derive function)`); // fail closed
  const requiredWindowMs = requiredSendWindowMs(config.timings);
  const configFp = providerSpendConfigFingerprint(config);
  const configJson = JSON.stringify(providerSpendConfigSnapshot(config));

  // Observers run only after commit/rollback. A throw or a rejected promise is swallowed (no unhandled rejection, no retry).
  const emit = (e: ProviderSpendAnomaly): void => {
    const observer = deps.onAnomaly;
    if (!observer) return;
    try {
      const r: unknown = observer(e);
      if (r !== null && typeof r === "object" && typeof (r as { then?: unknown }).then === "function")
        (r as PromiseLike<unknown>).then(undefined, () => undefined);
    } catch {
      /* an observer must never affect accounting */
    }
  };
  /** Per-call Prisma interactive transaction bounds: the existing 5,000 ms default, made explicit (global config unchanged). */
  const TX_OPTIONS = { timeout: 5_000, maxWait: 2_000 } as const;

  async function setLockTimeout(tx: Tx): Promise<void> {
    await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${config.timings.lockTimeoutMs}ms`}, true)`;
  }

  const readNow = (tx: Tx): Promise<NowRow> => readNowFor(clock, tx);

  function counterIdentities(userId: string, dayKey: string) {
    const base = { userId, globalDayKey: dayKey, userDayKey: dayKey, userMonthKey: dayKey.slice(0, 7) };
    return COUNTER_SCOPES_IN_LOCK_ORDER.map((scope) => counterIdentityFor(scope, base));
  }

  /** Expected contribution of the DURABLE attempts to one counter (read-only; the same pure rules as settlement/reconstruction). */
  async function expectedContribution(
    tx: Tx,
    id: { scope: CounterScope; scopeKey: string; periodKey: string },
    userId: string,
  ): Promise<CounterAmounts> {
    const where =
      id.scope === "USER_DAILY_SPEND"
        ? Prisma.sql`"userId" = ${userId} AND "userDayKey" = ${id.periodKey}`
        : id.scope === "USER_MONTHLY_SPEND"
          ? Prisma.sql`"userId" = ${userId} AND "userMonthKey" = ${id.periodKey}`
          : Prisma.sql`"globalDayKey" = ${id.periodKey}`;
    const rows = await tx.$queryRaw<{ state: string; ceiling: bigint; cost: bigint | null }[]>(Prisma.sql`
      SELECT "state"::text AS "state", "estimatedCeilingMicroUsd" AS "ceiling", "actualProviderCostMicroUsd" AS "cost"
        FROM "ProviderExecutionAttempt" WHERE ${where}`);
    let reserved = 0n;
    let settled = 0n;
    for (const r of rows) {
      const c = counterContribution(id.scope, r.state as AttemptState, r.ceiling, r.cost);
      reserved += c.reserved;
      settled += c.settled;
    }
    return { reserved, settled };
  }

  // ================================================================================================ acquisition
  async function acquireSend(input: AcquireSendInput): Promise<AcquireSendResult> {
    const issueTicket = issuerForService(); // before any database work: a missing capability must fail BEFORE anything commits
    if (
      !input ||
      typeof input.jobId !== "string" ||
      input.jobId.length === 0 ||
      typeof input.ownership?.workerId !== "string" ||
      input.ownership.workerId.length === 0 ||
      !(input.ownership.claimedAt instanceof Date) ||
      Number.isNaN(input.ownership.claimedAt.getTime()) ||
      !validateBindingsShape(input.authorization) ||
      input.authorization.jobId !== input.jobId
    )
      return { status: "DENIED", code: "INVALID_INPUT", retryable: false };
    const auth = input.authorization;
    // Cheap pure rejection BEFORE any lock is taken.
    if (auth.estimatedCeilingMicroUsd > config.limits.perJobCeilingMicroUsd) {
      emit({ kind: "LIMIT_DENIED", jobId: input.jobId, code: "PER_JOB_CEILING_EXCEEDED", limitMicroUsd: config.limits.perJobCeilingMicroUsd.toString(), requestedMicroUsd: auth.estimatedCeilingMicroUsd.toString() });
      return {
        status: "DENIED",
        code: "PER_JOB_CEILING_EXCEEDED",
        retryable: false,
        detail: { limitMicroUsd: config.limits.perJobCeilingMicroUsd.toString(), requestedMicroUsd: auth.estimatedCeilingMicroUsd.toString() },
      };
    }

    try {
      const out = await db.$transaction(async (tx): Promise<{ attempt: AcquiredAttempt; ticketAttemptId: string }> => {
        await setLockTimeout(tx);

        // 1. Lock and re-read the job.
        const jobs = await tx.$queryRaw<JobRow[]>`
          SELECT j."id", j."status"::text AS "status", j."lockedBy", floor(extract(epoch FROM j."claimedAt") * 1000)::bigint AS "claimedMs",
                 j."userId", j."courseId", j."stage", j."quoteId", j."targetType", j."targetId", j."inputSnapshot"
            FROM "GenerationJob" j WHERE j."id" = ${input.jobId} FOR UPDATE`;
        const job = jobs[0];
        if (!job) throw new Denied("JOB_NOT_FOUND");

        // 2. Ownership: still RUNNING, still claimed by this worker at the claim time it observed.
        if (
          job.status !== "RUNNING" ||
          job.lockedBy !== input.ownership.workerId ||
          job.claimedMs === null ||
          Number(job.claimedMs) !== input.ownership.claimedAt.getTime()
        )
          throw new Denied("OWNERSHIP_LOST");

        // 3. One authorization per job: refuse early (the UNIQUE index on "jobId" is the final guard).
        const existing = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ProviderExecutionAttempt" WHERE "jobId" = ${job.id}`;
        if (existing.length > 0) throw new Denied("ATTEMPT_ALREADY_EXISTS");

        // 4. Server-derived authorization binding.
        const stageBinding = deps.bindings[job.stage];
        if (!stageBinding) throw new Denied("STAGE_UNSUPPORTED");
        const quotes = await tx.$queryRaw<BindingQuoteRow[]>`
          SELECT q."id", q."workspaceId", q."courseId", q."stage", q."estimatedCredits", q."costDriversJson" FROM "GenerationQuote" q WHERE q."id" = ${job.quoteId}`;
        const quote = quotes[0];
        if (!quote) throw new Denied("AUTHORIZATION_MISMATCH", false, { fields: ["quote"] });
        const expected = stageBinding.derive({
          job: { id: job.id, userId: job.userId, courseId: job.courseId, stage: job.stage, quoteId: job.quoteId, targetType: job.targetType, targetId: job.targetId, inputSnapshot: job.inputSnapshot },
          quote,
        });
        if (!expected || !validateBindingsShape(expected) || expected.workspaceId !== quote.workspaceId || expected.userId !== job.userId)
          throw new Denied("AUTHORIZATION_MISMATCH", false, { fields: ["snapshot"] });
        const diff = differingFields(expected, auth);
        if (diff.length > 0) throw new Denied("AUTHORIZATION_MISMATCH", false, { fields: diff });
        if (expected.estimatedCeilingMicroUsd > config.limits.perJobCeilingMicroUsd)
          throw new Denied("PER_JOB_CEILING_EXCEEDED");

        // 5. The customer reservation must still be intact (read-only; this service never touches credits).
        const ledger = await tx.$queryRaw<{ type: string; n: number; amount: number }[]>`
          SELECT l."type"::text AS "type", count(*)::int AS "n", coalesce(sum(l."amount"), 0)::int AS "amount"
            FROM "CreditLedgerEntry" l WHERE l."jobId" = ${job.id} GROUP BY l."type"`;
        const reserve = ledger.find((r) => r.type === "RESERVE");
        if (
          !reserve ||
          reserve.n !== 1 ||
          reserve.amount !== quote.estimatedCredits ||
          ledger.some((r) => r.type !== "RESERVE")
        )
          throw new Denied("RESERVATION_INVALID");

        // 6. Early ownership-window check (before waiting on any shared lock).
        const early = await readNow(tx);
        const early1 = evaluateOwnershipWindow(Number(job.claimedMs), Number(early.nowMs), config.timings.staleJobTimeoutMs, config.timings);
        if (!early1.sufficient) throw new Denied("OWNERSHIP_WINDOW_INSUFFICIENT", false, { remainingMs: early1.remainingMs, requiredMs: early1.requiredMs });

        // 7. The global send gate (idempotent creation, then lock). Waiting here may be long: time is read again afterwards.
        await tx.$executeRaw`
          INSERT INTO "ProviderSendGate" ("id", "gateKey", "createdAt") VALUES (${`psg-${randomUUID()}`}, ${stageBinding.gateKey}, ${early.tText}::timestamp)
          ON CONFLICT DO NOTHING`;
        await tx.$queryRaw`SELECT "id" FROM "ProviderSendGate" WHERE "gateKey" = ${stageBinding.gateKey} FOR UPDATE`;

        // 8. Provisional accounting periods from database time AFTER the gate wait; counters for those periods.
        const provisional = await readNow(tx);
        const ids = counterIdentities(job.userId, provisional.dayKey);
        const counterIds: string[] = [];
        const current = {} as Record<CounterScope, CounterAmounts>;
        for (const id of ids) {
          const created = await tx.$executeRaw`
            INSERT INTO "ProviderSpendCounter" ("id", "scope", "scopeKey", "periodKey", "reservedMicroUsd", "settledMicroUsd", "createdAt", "updatedAt")
            VALUES (${`psc-${randomUUID()}`}, ${id.scope}::"ProviderSpendCounterScope", ${id.scopeKey}, ${id.periodKey}, 0, 0, ${provisional.tText}::timestamp, ${provisional.tText}::timestamp)
            ON CONFLICT DO NOTHING`;
          if (created === 1) {
            // D-C2.5: a counter we just created must not hide existing durable exposure. Compare with what the attempts of this
            // scope and period require (same accounting as settlement and reconstruction); deny if it is nonzero. We hold the
            // job and gate locks, so no other acquisition can add attempts; a settlement of an existing attempt cannot see our
            // uncommitted row and fails closed (COUNTER_ROW_MISSING), so the sum we read cannot change under us in a harmful way.
            const need = await expectedContribution(tx, id, job.userId);
            if (need.reserved !== 0n || need.settled !== 0n)
              throw new Denied("COUNTER_INTEGRITY_VIOLATION", false, {
                scope: id.scope,
                periodKey: id.periodKey,
                expectedReservedMicroUsd: need.reserved.toString(10),
                expectedSettledMicroUsd: need.settled.toString(10),
              });
          }
          const rows = await tx.$queryRaw<{ id: string; reserved: bigint; settled: bigint }[]>`
            SELECT "id", "reservedMicroUsd" AS "reserved", "settledMicroUsd" AS "settled" FROM "ProviderSpendCounter"
             WHERE "scope" = ${id.scope}::"ProviderSpendCounterScope" AND "scopeKey" = ${id.scopeKey} AND "periodKey" = ${id.periodKey} FOR UPDATE`;
          if (rows.length !== 1) throw new ProviderSpendInternalError("COUNTER_ROW_MISSING");
          counterIds.push(rows[0]!.id);
          current[id.scope] = { reserved: rows[0]!.reserved, settled: rows[0]!.settled };
        }

        // 9. FINAL time, after every lock. The send time, the periods and the ownership window are all judged at this instant.
        const now = await readNow(tx);
        if (now.dayKey !== provisional.dayKey) throw new Denied("ACCOUNTING_PERIOD_CHANGED", true);
        const win = evaluateOwnershipWindow(Number(job.claimedMs), Number(now.nowMs), config.timings.staleJobTimeoutMs, config.timings);
        if (!win.sufficient) throw new Denied("OWNERSHIP_WINDOW_INSUFFICIENT", false, { remainingMs: win.remainingMs, requiredMs: win.requiredMs });

        // 10. Limits and the in-flight cap (valid across UTC midnight: counted over ALL authorised attempts of the stage).
        const flight = await tx.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS "n" FROM "ProviderExecutionAttempt"
           WHERE "state" = 'SEND_AUTHORIZED' AND "stage" = ${job.stage} AND "inFlightUntil" > ${now.tText}::timestamp`;
        const denial = evaluateAdmission({
          limits: config.limits,
          ceilingMicroUsd: expected.estimatedCeilingMicroUsd,
          counters: current,
          inFlight: flight[0]!.n,
        });
        if (denial) {
          const scopeForCode: Partial<Record<LimitDenialCode, CounterScope>> = {
            GLOBAL_DAILY_LIMIT: "GLOBAL_DAILY_SPEND",
            USER_DAILY_LIMIT: "USER_DAILY_SPEND",
            USER_MONTHLY_LIMIT: "USER_MONTHLY_SPEND",
            FAILED_COST_LIMIT: "GLOBAL_DAILY_FAILED_COST",
          };
          throw new Denied(denial.code, denial.code !== "PER_JOB_CEILING_EXCEEDED", {
            scope: scopeForCode[denial.code] ?? "IN_FLIGHT",
            limitMicroUsd: denial.limit.toString(),
            currentMicroUsd: denial.current.toString(),
            requestedMicroUsd: denial.requested.toString(),
          });
        }

        // 11. Reserve the estimated exposure (and the potential failed-cost exposure) on every counter, in lock order.
        const ceiling = expected.estimatedCeilingMicroUsd;
        for (const counterId of counterIds) {
          const n = await tx.$executeRaw`
            UPDATE "ProviderSpendCounter" SET "reservedMicroUsd" = "reservedMicroUsd" + ${ceiling}::bigint, "updatedAt" = ${now.tText}::timestamp
             WHERE "id" = ${counterId}`;
          if (n !== 1) throw new ProviderSpendInternalError("COUNTER_ROW_MISSING");
        }

        // 12. The durable attempt. UNIQUE("jobId") is the last line of defence against a duplicate authorization.
        const attemptId = `pea-${randomUUID()}`;
        const authFp = authorizationFingerprintOf(expected);
        await tx.$executeRaw`
          INSERT INTO "ProviderExecutionAttempt" ("id","jobId","workspaceId","userId","stage","provider","model","executionMode","state",
            "sendAuthorizedAt","inFlightUntil","authorizationFingerprint","pricingSnapshotJson","estimatedCeilingMicroUsd",
            "limitConfigFingerprint","limitConfigJson","globalDayKey","userDayKey","userMonthKey","createdAt","updatedAt")
          VALUES (${attemptId}, ${job.id}, ${quote.workspaceId}, ${job.userId}, ${job.stage}, ${expected.provider}, ${expected.model}, ${expected.executionMode},
            'SEND_AUTHORIZED'::"ProviderExecutionAttemptState", ${now.tText}::timestamp,
            ${now.tText}::timestamp + (${requiredWindowMs}::int * interval '1 millisecond'), ${authFp},
            ${JSON.stringify(toJsonSafe(expected.pricing))}::jsonb, ${ceiling}::bigint, ${configFp}, ${configJson}::jsonb,
            ${now.dayKey}, ${now.dayKey}, ${now.dayKey.slice(0, 7)}, ${now.tText}::timestamp, ${now.tText}::timestamp)`;

        const until = await tx.$queryRaw<{ t: string }[]>`
          SELECT to_char(${now.tText}::timestamp + (${requiredWindowMs}::int * interval '1 millisecond'), 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "t"`;
        return {
          ticketAttemptId: attemptId,
          attempt: {
            attemptId,
            jobId: job.id,
            sendAuthorizedAt: now.tText,
            inFlightUntil: until[0]!.t,
            globalDayKey: now.dayKey,
            userMonthKey: now.dayKey.slice(0, 7),
            estimatedCeilingMicroUsd: ceiling.toString(10),
            authorizationFingerprint: authFp,
            limitConfigFingerprint: configFp,
          },
        };
      }, TX_OPTIONS);
      // Committed: only now may the authorization be used. The ticket is bound to this attempt, job and fingerprint.
      return {
        status: "ACQUIRED",
        attempt: out.attempt,
        ticket: issueTicket(
          { attemptId: out.ticketAttemptId, jobId: out.attempt.jobId, authorizationFingerprint: out.attempt.authorizationFingerprint },
          { sendAuthorizedAt: out.attempt.sendAuthorizedAt, inFlightUntil: out.attempt.inFlightUntil },
        ),
      };
    } catch (e) {
      if (e instanceof Denied) {
        if (e.code === "COUNTER_INTEGRITY_VIOLATION" && e.detail)
          emit({
            kind: "COUNTER_INTEGRITY_VIOLATION",
            jobId: input.jobId,
            code: e.code,
            scope: String(e.detail.scope),
            periodKey: String(e.detail.periodKey),
            expectedReservedMicroUsd: String(e.detail.expectedReservedMicroUsd),
            expectedSettledMicroUsd: String(e.detail.expectedSettledMicroUsd),
          });
        if (e.detail && "limitMicroUsd" in e.detail)
          emit({
            kind: "LIMIT_DENIED",
            jobId: input.jobId,
            code: e.code,
            scope: String(e.detail.scope),
            limitMicroUsd: String(e.detail.limitMicroUsd),
            currentMicroUsd: String(e.detail.currentMicroUsd),
            requestedMicroUsd: String(e.detail.requestedMicroUsd),
          });
        return { status: "DENIED", code: e.code, retryable: e.retryable, ...(e.detail ? { detail: e.detail } : {}) };
      }
      if (e instanceof ProviderSpendInternalError) throw e;
      if (isUniqueJobViolation(e)) return { status: "DENIED", code: "ATTEMPT_ALREADY_EXISTS", retryable: false };
      const st = sqlStateOf(e);
      if (st === "22003") throw new ProviderSpendInternalError("ARITHMETIC_OVERFLOW", st); // rolled back; never a silent wrap
      if (st === "55P03") return { status: "DENIED", code: "LOCK_TIMEOUT", retryable: true };
      if (st === "40P01") return { status: "DENIED", code: "DEADLOCK_DETECTED", retryable: true };
      if (prismaCodeOf(e) === "P2028") return { status: "DENIED", code: "TRANSACTION_TIMEOUT", retryable: true };
      throw new ProviderSpendInternalError("DATABASE_ERROR", st || undefined);
    }
  }

  // ================================================================================================ settlement
  interface AttemptImmutables {
    id: string;
    jobId: string;
    userId: string;
    provider: string;
    model: string;
    authorizationFingerprint: string;
    pricing: unknown;
    ceiling: bigint;
    globalDayKey: string;
    userDayKey: string;
    userMonthKey: string;
  }
  async function readImmutables(attemptId: string, exec: Pick<Tx, "$queryRaw"> = db): Promise<AttemptImmutables | null> {
    if (typeof attemptId !== "string" || attemptId.length === 0) return null;
    const r = await exec.$queryRaw<AttemptImmutables[]>`
      SELECT "id", "jobId", "userId", "provider", "model", "authorizationFingerprint", "pricingSnapshotJson" AS "pricing",
             "estimatedCeilingMicroUsd" AS "ceiling", "globalDayKey", "userDayKey", "userMonthKey"
        FROM "ProviderExecutionAttempt" WHERE "id" = ${attemptId}`;
    return r[0] ?? null;
  }

  /**
   * Atomically moves an attempt out of `from` and applies EVERY counter change in ONE transaction, in lock order. The SAME body runs in its own
   * transaction (`transition`) or inside a caller's already-open transaction (`settleAttemptInTransaction`): there is exactly one accounting implementation.
   */
  async function transitionBody(tx: Tx, a: AttemptImmutables, from: "SEND_AUTHORIZED" | "UNKNOWN_COST", n: NormalizedSettlement): Promise<SettleResult> {
        await setLockTimeout(tx);
        const now = await readNow(tx);
        const u = n.usage;
        const r = n.reconciliation;
        let updated: { ceiling: bigint }[];
        if (from === "SEND_AUTHORIZED" && n.to === "UNKNOWN_COST") {
          updated = await tx.$queryRaw<{ ceiling: bigint }[]>`
            UPDATE "ProviderExecutionAttempt" SET "state" = 'UNKNOWN_COST'::"ProviderExecutionAttemptState", "unknownRecordedAt" = ${now.tText}::timestamp,
                   "errorCategory" = ${n.metadata.errorCategory}, "httpStatus" = ${n.metadata.httpStatus}::int, "updatedAt" = ${now.tText}::timestamp
             WHERE "id" = ${a.id} AND "state" = 'SEND_AUTHORIZED'::"ProviderExecutionAttemptState"
            RETURNING "estimatedCeilingMicroUsd" AS "ceiling"`;
        } else if (r === null) {
          updated = await tx.$queryRaw<{ ceiling: bigint }[]>`
            UPDATE "ProviderExecutionAttempt" SET "state" = ${n.to}::"ProviderExecutionAttemptState", "finishedAt" = ${now.tText}::timestamp,
                   "actualProviderCostMicroUsd" = ${n.actualCostMicroUsd}::bigint,
                   "inputTokens" = ${u?.inputTokens ?? null}::int, "outputTokens" = ${u?.outputTokens ?? null}::int,
                   "cacheCreationInputTokens" = ${u?.cacheCreationInputTokens ?? null}::int, "cacheReadInputTokens" = ${u?.cacheReadInputTokens ?? null}::int,
                   "providerRequestId" = ${n.metadata.providerRequestId}, "errorCategory" = ${n.metadata.errorCategory}, "httpStatus" = ${n.metadata.httpStatus}::int,
                   "updatedAt" = ${now.tText}::timestamp
             WHERE "id" = ${a.id} AND "state" = 'SEND_AUTHORIZED'::"ProviderExecutionAttemptState"
            RETURNING "estimatedCeilingMicroUsd" AS "ceiling"`;
        } else {
          updated = await tx.$queryRaw<{ ceiling: bigint }[]>`
            UPDATE "ProviderExecutionAttempt" SET "state" = ${n.to}::"ProviderExecutionAttemptState", "finishedAt" = ${now.tText}::timestamp,
                   "actualProviderCostMicroUsd" = ${n.actualCostMicroUsd}::bigint,
                   "inputTokens" = ${u?.inputTokens ?? null}::int, "outputTokens" = ${u?.outputTokens ?? null}::int,
                   "cacheCreationInputTokens" = ${u?.cacheCreationInputTokens ?? null}::int, "cacheReadInputTokens" = ${u?.cacheReadInputTokens ?? null}::int,
                   "providerRequestId" = ${n.metadata.providerRequestId}, "errorCategory" = ${n.metadata.errorCategory}, "httpStatus" = ${n.metadata.httpStatus}::int,
                   "reconciliationSource" = ${r.source}::"ProviderCostReconciliationSource", "reconciledAt" = ${now.tText}::timestamp,
                   "reconciledBy" = ${r.reconciledBy}, "reconciliationReason" = ${r.reason}, "updatedAt" = ${now.tText}::timestamp
             WHERE "id" = ${a.id} AND "state" = 'UNKNOWN_COST'::"ProviderExecutionAttemptState"
            RETURNING "estimatedCeilingMicroUsd" AS "ceiling"`;
        }
        // Affected-row count FIRST: a replay, a lost race or a sweeper that got there first changes nothing else.
        if (updated.length === 0) {
          const cur = await tx.$queryRaw<{ state: string }[]>`SELECT "state"::text AS "state" FROM "ProviderExecutionAttempt" WHERE "id" = ${a.id}`;
          return { status: "NOT_APPLIED", attemptId: a.id, currentState: (cur[0]?.state as AttemptState | undefined) ?? "NOT_FOUND" };
        }
        // Counter changes: same transaction, the documented order, one statement per row, exact row-count checks.
        const base = { userId: a.userId, globalDayKey: a.globalDayKey, userDayKey: a.userDayKey, userMonthKey: a.userMonthKey };
        for (const scope of COUNTER_SCOPES_IN_LOCK_ORDER) {
          const d = transitionDelta(scope, from, n.to as AttemptState, a.ceiling, n.actualCostMicroUsd);
          if (d.reserved === 0n && d.settled === 0n) continue;
          const id = counterIdentityFor(scope, base);
          const cnt = await tx.$executeRaw`
            UPDATE "ProviderSpendCounter" SET "reservedMicroUsd" = "reservedMicroUsd" + ${d.reserved}::bigint,
                   "settledMicroUsd" = "settledMicroUsd" + ${d.settled}::bigint, "updatedAt" = ${now.tText}::timestamp
             WHERE "scope" = ${id.scope}::"ProviderSpendCounterScope" AND "scopeKey" = ${id.scopeKey} AND "periodKey" = ${id.periodKey}`;
          if (cnt !== 1) throw new ProviderSpendInternalError("COUNTER_ROW_MISSING");
        }
        const overrun =
          n.actualCostMicroUsd !== null && n.actualCostMicroUsd > a.ceiling ? n.actualCostMicroUsd - a.ceiling : null;
        return {
          status: "APPLIED",
          attemptId: a.id,
          state: n.to as AttemptState,
          actualCostMicroUsd: n.actualCostMicroUsd === null ? null : n.actualCostMicroUsd.toString(10),
          overrunMicroUsd: overrun === null ? null : overrun.toString(10),
        };
  }

  function mapTransitionError(e: unknown, a: AttemptImmutables): never {
      if (e instanceof ProviderSpendInternalError) {
        if (e.code === "COUNTER_ROW_MISSING")
          emit({ kind: "COUNTER_INTEGRITY_VIOLATION", attemptId: a.id, jobId: a.jobId, code: e.code });
        throw e;
      }
      const st = sqlStateOf(e);
      if (st === "22003") throw new ProviderSpendInternalError("ARITHMETIC_OVERFLOW", st); // aggregate not representable: rolled back
      if (st === "55P03") throw new ProviderSpendInternalError("LOCK_TIMEOUT", st);
      if (st === "40P01") throw new ProviderSpendInternalError("DEADLOCK_DETECTED", st);
      if (prismaCodeOf(e) === "P2028") throw new ProviderSpendInternalError("TRANSACTION_TIMEOUT");
      if (st === "23514") {
        // A CHECK or trigger refused the change (for example a counter that would go negative = drift). The transaction rolled back.
        throw new ProviderSpendInternalError(/ProviderSpendCounter_nonnegative/.test(`${(e as Error).message}`) ? "COUNTER_INVARIANT_VIOLATION" : "STATE_REJECTED_BY_DATABASE", st);
      }
      throw new ProviderSpendInternalError("DATABASE_ERROR", st || undefined);
  }

  async function transition(a: AttemptImmutables, from: "SEND_AUTHORIZED" | "UNKNOWN_COST", n: NormalizedSettlement): Promise<SettleResult> {
    try {
      const result = await db.$transaction((tx) => transitionBody(tx, a, from, n), TX_OPTIONS);
      if (result.status === "APPLIED") {
        if (result.overrunMicroUsd !== null)
          emit({ kind: "COST_OVERRUN", attemptId: a.id, jobId: a.jobId, ceilingMicroUsd: a.ceiling.toString(), actualMicroUsd: result.actualCostMicroUsd ?? undefined, overrunMicroUsd: result.overrunMicroUsd });
        if (result.state === "UNKNOWN_COST")
          emit({ kind: "UNKNOWN_COST_RECORDED", attemptId: a.id, jobId: a.jobId, ceilingMicroUsd: a.ceiling.toString() });
      }
      return result;
    } catch (e) {
      return mapTransitionError(e, a);
    }
  }

  /** First settlement of a SEND_AUTHORIZED attempt: known cost, unknown cost, or proven not sent. */
  async function settleAttempt(input: { attemptId: string; settlement: FirstSettlementInput }): Promise<SettleResult> {
    const a = await readImmutables(input?.attemptId);
    if (!a) return { status: "NOT_APPLIED", attemptId: String(input?.attemptId ?? ""), currentState: "NOT_FOUND" };
    const px = parseFrozenTokenPricing(a.pricing, { provider: a.provider, modelId: a.model }); // stored snapshot ONLY; no fallback
    if (!px) return { status: "REJECTED", code: "PRICING_SNAPSHOT_INVALID", field: "pricingSnapshotJson" };
    const n = normalizeFirstSettlement({ attemptId: a.id, jobId: a.jobId, authorizationFingerprint: a.authorizationFingerprint }, px, input.settlement);
    if (!n.ok) return { status: "REJECTED", code: n.code, ...(n.field ? { field: n.field } : {}) };
    return transition(a, "SEND_AUTHORIZED", n.value);
  }

  /**
   * SAME first settlement as `settleAttempt`, executed inside the CALLER'S already-open interactive transaction (R3-4C.5B.3, approved shared-transaction publication).
   * No nested transaction is opened and nothing is committed here: the caller's commit or rollback decides. The input is still ONLY genuine sealed settlement
   * evidence (verified by `normalizeFirstSettlement` against the attempt's immutable bindings and stored pricing snapshot), so this is not a general financial
   * mutation path. Lock order inside the caller's transaction: (the caller's job row), THIS attempt row, then the counters in the documented order.
   * Observers are NOT notified from here (they only run after a commit that this function cannot observe).
   */
  async function settleAttemptInTransaction(tx: Tx, input: { attemptId: string; settlement: FirstSettlementInput }): Promise<SettleResult> {
    const a = await readImmutables(input?.attemptId, tx);
    if (!a) return { status: "NOT_APPLIED", attemptId: String(input?.attemptId ?? ""), currentState: "NOT_FOUND" };
    const px = parseFrozenTokenPricing(a.pricing, { provider: a.provider, modelId: a.model });
    if (!px) return { status: "REJECTED", code: "PRICING_SNAPSHOT_INVALID", field: "pricingSnapshotJson" };
    const n = normalizeFirstSettlement({ attemptId: a.id, jobId: a.jobId, authorizationFingerprint: a.authorizationFingerprint }, px, input.settlement);
    if (!n.ok) return { status: "REJECTED", code: n.code, ...(n.field ? { field: n.field } : {}) };
    try {
      return await transitionBody(tx, a, "SEND_AUTHORIZED", n.value);
    } catch (e) {
      return mapTransitionError(e, a);
    }
  }

  /** Resolves an UNKNOWN_COST attempt with trusted evidence. Never reopens the job, never touches credits, never re-sends. */
  async function reconcileAttempt(input: { attemptId: string; reconciliation: ReconciliationInput }): Promise<SettleResult> {
    const a = await readImmutables(input?.attemptId);
    if (!a) return { status: "NOT_APPLIED", attemptId: String(input?.attemptId ?? ""), currentState: "NOT_FOUND" };
    const px = parseFrozenTokenPricing(a.pricing, { provider: a.provider, modelId: a.model }); // stored snapshot ONLY; no fallback
    if (!px) return { status: "REJECTED", code: "PRICING_SNAPSHOT_INVALID", field: "pricingSnapshotJson" };
    const n = normalizeReconciliation({ attemptId: a.id, jobId: a.jobId, authorizationFingerprint: a.authorizationFingerprint }, px, input.reconciliation);
    if (!n.ok) return { status: "REJECTED", code: n.code, ...(n.field ? { field: n.field } : {}) };
    return transition(a, "UNKNOWN_COST", n.value);
  }

  // ================================================================================================ expiry
  /**
   * SEND_AUTHORIZED attempts whose in-flight lease has elapsed (database time) become UNKNOWN_COST. NEVER zero cost, NEVER a
   * release: their reserved exposure is unchanged, so no counter is touched. Bounded per call; no scheduler lives here.
   */
  async function expireInFlightAuthorizations(opts: { limit: number }): Promise<ExpireResult> {
    return runExpiry(db, config.timings.lockTimeoutMs, clock, emit, opts);
  }

  // ================================================================================================ reconstruction
  /**
   * READ-ONLY. Rebuilds the expected counters from durable attempts (the source of truth) with the SAME accounting rules as
   * the live service and compares them with the stored counters, inside one REPEATABLE READ snapshot. It never writes or
   * repairs anything. `monthKeys` limits the check to whole UTC months.
   */
  async function reconstructAndCompare(opts: { monthKeys?: string[] } = {}): Promise<ReconstructionReport> {
    const months = opts.monthKeys;
    if (months !== undefined && (months.length === 0 || months.some((m) => !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(m)))) throw new RangeError("invalid monthKeys");
    const monthFilter = months ? Prisma.sql`AND "userMonthKey" IN (${Prisma.join(months)})` : Prisma.empty;
    const counterFilter = months
      ? Prisma.sql`WHERE (CASE WHEN "scope" = 'USER_MONTHLY_SPEND' THEN "periodKey" ELSE left("periodKey", 7) END) IN (${Prisma.join(months)})`
      : Prisma.empty;
    const { rows, actual } = await db.$transaction(
      async (tx) => {
        const rows: AttemptAccountingRow[] = [];
        let last = "";
        for (;;) {
          const page = await tx.$queryRaw<
            { id: string; state: string; ceiling: bigint; cost: bigint | null; userId: string; globalDayKey: string; userDayKey: string; userMonthKey: string }[]
          >(Prisma.sql`
            SELECT "id", "state"::text AS "state", "estimatedCeilingMicroUsd" AS "ceiling", "actualProviderCostMicroUsd" AS "cost",
                   "userId", "globalDayKey", "userDayKey", "userMonthKey"
              FROM "ProviderExecutionAttempt" WHERE "id" > ${last} ${monthFilter} ORDER BY "id" ASC LIMIT 1000`);
          for (const p of page)
            rows.push({
              state: p.state as AttemptState,
              ceilingMicroUsd: p.ceiling,
              actualCostMicroUsd: p.cost,
              userId: p.userId,
              globalDayKey: p.globalDayKey,
              userDayKey: p.userDayKey,
              userMonthKey: p.userMonthKey,
            });
          if (page.length < 1000) break;
          last = page[page.length - 1]!.id;
        }
        const counters = await tx.$queryRaw<{ scope: string; scopeKey: string; periodKey: string; reserved: bigint; settled: bigint }[]>(Prisma.sql`
          SELECT "scope"::text AS "scope", "scopeKey", "periodKey", "reservedMicroUsd" AS "reserved", "settledMicroUsd" AS "settled"
            FROM "ProviderSpendCounter" ${counterFilter}`);
        const actual: ActualCounter[] = counters.map((c) => ({
          scope: c.scope as CounterScope,
          scopeKey: c.scopeKey,
          periodKey: c.periodKey,
          reserved: c.reserved,
          settled: c.settled,
        }));
        return { rows, actual };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000, maxWait: 5_000 },
    );
    const expected = reconstructExpectedCounters(rows);
    const diffs = compareCounters(expected, actual);
    const ser = (a: CounterAmounts | null) => (a === null ? null : { reservedMicroUsd: a.reserved.toString(10), settledMicroUsd: a.settled.toString(10) });
    if (diffs.length > 0) emit({ kind: "COUNTER_DISCREPANCY", count: diffs.length });
    return {
      scannedAttempts: rows.length,
      consistent: diffs.length === 0,
      discrepancies: diffs.map((d) => ({ kind: d.kind, scope: d.identity.scope, scopeKey: d.identity.scopeKey, periodKey: d.identity.periodKey, expected: ser(d.expected), actual: ser(d.actual) })),
      expectedCounters: expected.map((c) => ({ scope: c.scope, scopeKey: c.scopeKey, periodKey: c.periodKey, reservedMicroUsd: c.reserved.toString(10), settledMicroUsd: c.settled.toString(10) })),
    };
  }

  /**
   * R3-4C.5B (C1). READ-ONLY durable confirmation of an attempt's settlement. Returns persisted, sanitized facts only (no pricing,
   * no limit configuration, no content). Writes nothing, takes no lock, changes no counter; it is NOT an accounting path.
   * Null when the attempt does not exist or the identifier is invalid. A database failure propagates (the caller fails closed).
   */
  async function readAttemptSettlement(attemptId: string): Promise<AttemptSettlementView | null> {
    return readAttemptView(db, attemptId, false);
  }
  /**
   * R3-4C.5B.4. The SAME read inside the CALLER's open transaction, taking the attempt row lock (`FOR UPDATE`) so that the state read is coherent with the
   * settlement that follows in that transaction. The caller must already hold the job row lock (approved order: job, then attempt, then counters), so this
   * adds no reverse edge. It writes nothing and never commits.
   */
  async function readAttemptSettlementLocked(tx: unknown, attemptId: string): Promise<AttemptSettlementView | null> {
    return readAttemptView(tx as Tx, attemptId, true);
  }
  async function readAttemptView(exec: Tx | PrismaClient, attemptId: string, lock: boolean): Promise<AttemptSettlementView | null> {
    if (typeof attemptId !== "string" || attemptId.length === 0) return null;
    const r = await exec.$queryRaw<{
      id: string; jobId: string; authorizationFingerprint: string; state: string; actual: bigint | null;
      inputTokens: number | null; outputTokens: number | null; cacheCreationInputTokens: number | null; cacheReadInputTokens: number | null;
      errorCategory: string | null; httpStatus: number | null; reconciliationSource: string | null;
    }[]>`
      SELECT "id", "jobId", "authorizationFingerprint", "state"::text AS "state", "actualProviderCostMicroUsd" AS "actual",
             "inputTokens", "outputTokens", "cacheCreationInputTokens", "cacheReadInputTokens", "errorCategory", "httpStatus",
             "reconciliationSource"::text AS "reconciliationSource"
        FROM "ProviderExecutionAttempt" WHERE "id" = ${attemptId}${lock ? Prisma.sql` FOR UPDATE` : Prisma.empty}`;
    const a = r[0];
    if (!a) return null;
    return {
      attemptId: a.id,
      jobId: a.jobId,
      authorizationFingerprint: a.authorizationFingerprint,
      state: a.state as AttemptState,
      actualCostMicroUsd: a.actual === null ? null : a.actual.toString(10),
      inputTokens: a.inputTokens,
      outputTokens: a.outputTokens,
      cacheCreationInputTokens: a.cacheCreationInputTokens,
      cacheReadInputTokens: a.cacheReadInputTokens,
      errorCategory: a.errorCategory,
      httpStatus: a.httpStatus,
      reconciliationSource: a.reconciliationSource,
    };
  }

  return { acquireSend, settleAttempt, settleAttemptInTransaction, reconcileAttempt, expireInFlightAuthorizations, reconstructAndCompare, readAttemptSettlement, readAttemptSettlementLocked, config };
}

export type ProviderSpendService = ReturnType<typeof createProviderSpendService>;
