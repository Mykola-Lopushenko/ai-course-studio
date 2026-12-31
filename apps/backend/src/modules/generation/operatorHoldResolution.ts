import type { Prisma, PrismaClient } from "@prisma/client";
import { ReservedBalanceGuardError, releaseValidatedReservation } from "../billing/billing.service";

/**
 * UX-3C.5A.4B.5.4-Fix2B / D41 / D44. CONTROLLED RESOLUTION of a job held in OPERATOR_HOLD.
 *
 * THE ONLY OUTCOME. OPERATOR_HOLD -> FAILED_VALIDATION with ONE full, validated release of the existing reservation and NO charge. Nothing else is permitted here: no CHARGE, no publication, no
 * provider call, no regeneration, no repair of ledger or balance data. A resolution never "fixes" evidence; if the reservation or ledger evidence is inconsistent it REFUSES and the hold stays.
 *
 * TRANSACTION (one interactive transaction; every failure rolls ALL of it back, so a refusal leaves the job held and untouched):
 *   1. the status FENCE: `UPDATE ... SET status = FAILED_VALIDATION, completedAt = now WHERE id AND status = OPERATOR_HOLD`. It is the job row lock AND the idempotency guard: a repeated or
 *      concurrent resolution matches nothing (count 0) and returns NOT_HELD without touching money. Original claim identity, heldAt and the hold reason (errorCode) are retained.
 *   2. exact identity: the quote exists, belongs to the job's course and stage, and its workspace is the course's workspace.
 *   3. exact reservation evidence: the job has exactly ONE ledger entry, a RESERVE, in that workspace, for that quote, with amount === the quote's estimatedCredits (> 0). Any other entry (a
 *      prior CHARGE / RELEASE / REFUND, a duplicate RESERVE) is "prior conflicting settlement" and refuses.
 *   4. the guarded release (billing.releaseValidatedReservation): one RELEASE ledger entry and ONE conditional balance UPDATE (reservedCredits >= amount). A balance that does not hold the
 *      reservation refuses (BALANCE_INCONSISTENT). The RELEASE entry carries the audit metadata below.
 * Concurrency: the balance row lock is taken last, exactly as in stale recovery (job row -> ledger insert -> balance), so no new lock order exists. No Course lock is taken (no domain row is read
 * or written).
 *
 * AUTHORIZATION. The service never accepts an operator NAME as authority. It requires a ResolutionAuthority object issued by `issueHostAuthority`, which only the protected administrative CLI
 * (scripts/operator-hold.ts) calls. The real trust boundary is the infrastructure one: the ability to execute that script on a host that holds the database credentials. There is no HTTP route.
 * The authority records WHO (declared operator reference) and WHERE (OS user and host) for the audit trail.
 */

const AUTHORITIES = new WeakSet<object>();
export interface ResolutionAuthority {
  readonly operatorRef: string;
  readonly hostUser: string;
  readonly hostName: string;
  readonly boundary: "HOST_CLI";
}
/** Issued ONLY by the administrative CLI entry point after it has enforced its own execution rules. Not exposed through any route. */
export function issueHostAuthority(input: { operatorRef: string; hostUser: string; hostName: string }): ResolutionAuthority {
  const operatorRef = input.operatorRef.trim();
  if (!/^[A-Za-z0-9._@+-]{2,80}$/.test(operatorRef)) throw new ResolutionUnauthorizedError("OPERATOR_REF_INVALID");
  const authority: ResolutionAuthority = Object.freeze({ operatorRef, hostUser: input.hostUser.slice(0, 80), hostName: input.hostName.slice(0, 120), boundary: "HOST_CLI" as const });
  AUTHORITIES.add(authority);
  return authority;
}
export class ResolutionUnauthorizedError extends Error {
  constructor(readonly reason: string) {
    super(`RESOLUTION_UNAUTHORIZED:${reason}`);
    this.name = "ResolutionUnauthorizedError";
  }
}
/** A refusal decided inside the transaction: it rolls everything back (the hold is preserved) and is reported with a fixed reason code. */
class ResolutionRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ResolutionRefusal";
  }
}

export type ResolutionRefusalReason =
  | "QUOTE_MISSING"
  | "IDENTITY_MISMATCH"
  | "LEDGER_RESERVE_MISSING"
  | "LEDGER_NOT_EXACT"
  | "LEDGER_RESERVE_MISMATCH"
  | "BALANCE_INCONSISTENT";

export type ResolveResult =
  | { kind: "RESOLVED"; jobId: string; releasedAmount: number }
  | { kind: "DRY_RUN_OK"; jobId: string; releasableAmount: number }
  | { kind: "NOT_HELD"; jobId: string; status: string | null; alreadyResolvedByOperator: boolean }
  | { kind: "REFUSED"; jobId: string; reason: ResolutionRefusalReason };

export const RESOLUTION_REASON_MIN = 8;
export const RESOLUTION_REASON_MAX = 500;
export const OPERATOR_RESOLUTION_AUDIT_KIND = "OPERATOR_HOLD_RESOLUTION";

/** A resolution reason is required, bounded printable text (it is stored in the audit trail). */
export function normalizeResolutionReason(raw: unknown): string {
  const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  // eslint-disable-next-line no-control-regex
  if (text.length < RESOLUTION_REASON_MIN || text.length > RESOLUTION_REASON_MAX || /[\u0000-\u001f\u007f]/.test(text)) throw new ResolutionUnauthorizedError("REASON_INVALID");
  return text;
}

function requireAuthority(authority: unknown): ResolutionAuthority {
  if (typeof authority !== "object" || authority === null || !AUTHORITIES.has(authority)) throw new ResolutionUnauthorizedError("NO_AUTHORITY");
  return authority as ResolutionAuthority;
}

type Db = Pick<PrismaClient, "$transaction" | "generationJob" | "generationQuote" | "creditLedgerEntry" | "course">;
type Reader = Pick<Prisma.TransactionClient, "generationJob" | "generationQuote" | "creditLedgerEntry" | "course">;

/** Shared, READ-ONLY validation of exact identity and reservation evidence. Returns the amount that may be released, or throws a ResolutionRefusal. */
async function validateReservation(db: Reader, job: { id: string; courseId: string; stage: string; quoteId: string }): Promise<{ workspaceId: string; quoteId: string; amount: number }> {
  const quote = await db.generationQuote.findUnique({ where: { id: job.quoteId } });
  if (!quote) throw new ResolutionRefusal("QUOTE_MISSING");
  const course = await db.course.findUnique({ where: { id: job.courseId }, select: { workspaceId: true } });
  if (quote.courseId !== job.courseId || quote.stage !== job.stage || !course || course.workspaceId !== quote.workspaceId) throw new ResolutionRefusal("IDENTITY_MISMATCH");
  const entries = await db.creditLedgerEntry.findMany({ where: { jobId: job.id } });
  if (entries.length === 0) throw new ResolutionRefusal("LEDGER_RESERVE_MISSING");
  const only = entries[0]!;
  if (entries.length !== 1 || only.type !== "RESERVE") throw new ResolutionRefusal("LEDGER_NOT_EXACT");
  if (only.workspaceId !== quote.workspaceId || (only.quoteId ?? null) !== quote.id || only.amount !== quote.estimatedCredits || !Number.isSafeInteger(only.amount) || only.amount <= 0) {
    throw new ResolutionRefusal("LEDGER_RESERVE_MISMATCH");
  }
  return { workspaceId: quote.workspaceId, quoteId: quote.id, amount: only.amount };
}

export interface HeldJobSummary {
  jobId: string;
  courseId: string;
  stage: string;
  status: string;
  heldAt: Date | null;
  holdReason: string | null;
  reservedAmount: number | null;
}

/** Read-only listing of held jobs. Fixed fields only: never a snapshot, provider payload, usage metadata or customer content. */
export async function listHeldJobs(db: Pick<PrismaClient, "generationJob" | "generationQuote">, limit = 100): Promise<HeldJobSummary[]> {
  const jobs = await db.generationJob.findMany({ where: { status: "OPERATOR_HOLD" }, orderBy: [{ heldAt: "asc" }, { id: "asc" }], take: Math.min(Math.max(1, limit), 500) });
  const out: HeldJobSummary[] = [];
  for (const j of jobs) {
    const quote = await db.generationQuote.findUnique({ where: { id: j.quoteId } });
    out.push({ jobId: j.id, courseId: j.courseId, stage: j.stage, status: j.status, heldAt: j.heldAt, holdReason: j.errorCode, reservedAmount: quote?.estimatedCredits ?? null });
  }
  return out;
}

/** Read-only inspection of one job plus the outcome of the SAME validation a resolution would perform (no writes). */
export async function inspectHeldJob(db: Db, jobId: string): Promise<{ summary: HeldJobSummary | null; validation: { ok: true; releasableAmount: number } | { ok: false; reason: ResolutionRefusalReason } | null }> {
  const job = await db.generationJob.findUnique({ where: { id: jobId } });
  if (!job) return { summary: null, validation: null };
  const quote = await db.generationQuote.findUnique({ where: { id: job.quoteId } });
  const summary: HeldJobSummary = { jobId: job.id, courseId: job.courseId, stage: job.stage, status: job.status, heldAt: job.heldAt, holdReason: job.errorCode, reservedAmount: quote?.estimatedCredits ?? null };
  if (job.status !== "OPERATOR_HOLD") return { summary, validation: null };
  try {
    const v = await validateReservation(db, job);
    return { summary, validation: { ok: true, releasableAmount: v.amount } };
  } catch (e) {
    if (e instanceof ResolutionRefusal) return { summary, validation: { ok: false, reason: e.reason as ResolutionRefusalReason } };
    throw e;
  }
}

/**
 * Resolves ONE identified held job. `dryRun` performs the same validation with no write at all. A repeated, concurrent or post-ambiguous-commit call is safe: the fence matches nothing and
 * NOT_HELD reports the job's current status and whether an operator resolution RELEASE already exists (so a lost acknowledgement can be told apart from "never resolved").
 */
export async function resolveHeldJob(db: Db, input: { jobId: string; reason: string; authority: ResolutionAuthority; dryRun: boolean }): Promise<ResolveResult> {
  const authority = requireAuthority(input.authority);
  const reason = normalizeResolutionReason(input.reason);
  const { jobId } = input;

  if (input.dryRun) {
    const job = await db.generationJob.findUnique({ where: { id: jobId } });
    if (!job || job.status !== "OPERATOR_HOLD") return { kind: "NOT_HELD", jobId, status: job?.status ?? null, alreadyResolvedByOperator: false };
    try {
      const v = await validateReservation(db, job);
      return { kind: "DRY_RUN_OK", jobId, releasableAmount: v.amount };
    } catch (e) {
      if (e instanceof ResolutionRefusal) return { kind: "REFUSED", jobId, reason: e.reason as ResolutionRefusalReason };
      throw e;
    }
  }

  try {
    return await db.$transaction(async (tx): Promise<ResolveResult> => {
      const now = new Date();
      const fence = await tx.generationJob.updateMany({ where: { id: jobId, status: "OPERATOR_HOLD" }, data: { status: "FAILED_VALIDATION", completedAt: now } });
      if (fence.count === 0) {
        const current = await tx.generationJob.findUnique({ where: { id: jobId } });
        const prior = current
          ? (await tx.creditLedgerEntry.findMany({ where: { jobId, type: "RELEASE" } })).some((e) => (e.metadataJson as { kind?: unknown } | null)?.kind === OPERATOR_RESOLUTION_AUDIT_KIND)
          : false;
        return { kind: "NOT_HELD", jobId, status: current?.status ?? null, alreadyResolvedByOperator: prior };
      }
      const job = await tx.generationJob.findUniqueOrThrow({ where: { id: jobId } });
      const v = await validateReservation(tx, job);
      try {
        await releaseValidatedReservation(tx, {
          workspaceId: v.workspaceId,
          jobId,
          quoteId: v.quoteId,
          amount: v.amount,
          metadataJson: {
            kind: OPERATOR_RESOLUTION_AUDIT_KIND,
            outcome: "FULL_RELEASE_NO_CHARGE",
            operator: authority.operatorRef,
            boundary: authority.boundary,
            hostUser: authority.hostUser,
            hostName: authority.hostName,
            reason,
            holdReason: job.errorCode,
            heldAt: job.heldAt ? job.heldAt.toISOString() : null,
            resolvedAt: now.toISOString(),
          },
        });
      } catch (e) {
        if (e instanceof ReservedBalanceGuardError) throw new ResolutionRefusal("BALANCE_INCONSISTENT");
        throw e;
      }
      return { kind: "RESOLVED", jobId, releasedAmount: v.amount };
    });
  } catch (e) {
    if (e instanceof ResolutionRefusal) return { kind: "REFUSED", jobId, reason: e.reason as ResolutionRefusalReason };
    throw e; // an unknown outcome (rollback or lost acknowledgement): the caller re-runs; the fence makes that safe
  }
}
