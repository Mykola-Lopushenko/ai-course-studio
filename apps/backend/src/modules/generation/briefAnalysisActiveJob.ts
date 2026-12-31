import type { Prisma } from "@prisma/client";
import { SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE } from "@ai-course-builder/shared";
import { CodedHttpError } from "../../middleware/errorHandler";

/**
 * UX-3C.5A.4B.4 (D1 / D2): at most ONE active `brief_analysis` GenerationJob per Course.
 *
 * Authority: the partial unique index `GenerationJob_active_brief_analysis_per_course_key` (migration 20261213200000_ux3c5a4b4_active_brief_analysis_job_unique) is the final
 * authority. The pre-check below, made under the Course lock that every generic job creation already takes first, only gives a friendly, deterministic refusal BEFORE any credit
 * is reserved; the index decides races with writers that do not take the Course lock.
 *
 * Wire contract: the established active-job conflict (HTTP 409, code "ACTIVE_JOB_EXISTS", the same stable machine code the Slide Plan D6 conflict uses) with a Brief-Analysis-specific
 * message. No new code is introduced and the shared package is untouched.
 */
export const BRIEF_ANALYSIS_STAGE = "brief_analysis" as const;
/** Name of the partial unique index created by the A.4B.4 migration. */
export const ACTIVE_BRIEF_ANALYSIS_JOB_INDEX = "GenerationJob_active_brief_analysis_per_course_key";
/** Exactly the statuses of the index predicate (identical to the Slide Plan list; terminal statuses SUCCEEDED / FAILED / FAILED_VALIDATION / CANCELLED are not active). */
export const BRIEF_ANALYSIS_ACTIVE_STATUSES = ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"] as const;
export const BRIEF_ANALYSIS_ACTIVE_JOB_EXISTS_CODE = SLIDE_PLAN_ACTIVE_JOB_EXISTS_CODE;

export const activeBriefAnalysisJobExists = (): CodedHttpError =>
  new CodedHttpError(409, BRIEF_ANALYSIS_ACTIVE_JOB_EXISTS_CODE, "A Brief Analysis is already in progress for this course");

/** The one read the pre-check makes: any active Brief Analysis job of this Course. Served by the partial index. Read-only; takes no lock of its own. */
export async function findActiveBriefAnalysisJob(db: Pick<Prisma.TransactionClient, "generationJob">, courseId: string): Promise<{ id: string } | null> {
  const rows = await db.generationJob.findMany({
    where: { courseId, stage: BRIEF_ANALYSIS_STAGE, status: { in: [...BRIEF_ANALYSIS_ACTIVE_STATUSES] } },
    select: { id: true },
    take: 1,
  });
  return rows[0] ?? null;
}

function uniqueTargets(err: unknown): string[] {
  const target = (err as { meta?: { target?: unknown } } | null)?.meta?.target;
  const list = Array.isArray(target) ? target : typeof target === "string" ? [target] : [];
  return list.map(String);
}

/**
 * True ONLY for a violation that is positively identified as the A.4B.4 partial unique index, raised by the `GenerationJob` INSERT of a brief_analysis job (the single call site
 * wraps exactly that statement; nothing else is ever classified here). EXACT INDEX EVIDENCE IS REQUIRED (A.4B.4-Fix1 / F34). Every condition must hold:
 *   - a Prisma unique-constraint error (code P2002), on the GenerationJob model when Prisma reports the model;
 *   - NOT a violation of the other two GenerationJob unique keys: any target naming `quoteId` or `idempotencyKey`;
 *   - and the evidence names THIS index: `GenerationJob_active_brief_analysis_per_course_key` is an element of (or equals) `meta.target`; or Prisma gives NO target at all and
 *     the error message contains the index name.
 * A target of `["courseId"]` (the indexed COLUMN) is deliberately NOT evidence: a column name does not identify which constraint failed, and "generic courseId uniqueness errors"
 * must never become ACTIVE_JOB_EXISTS. If Prisma 5.22.0 reports only the column for this index, a violation of it is NOT classified: it propagates unchanged as the original P2002
 * after the transaction (reservation, job and ledger) rolled back, which is financially safe; the Course-locked pre-check already refuses every request that goes through the
 * application. Whether column-only compatibility is ever needed is decided from the observed metadata of the real-PostgreSQL suite (briefAnalysis.activeJob.postgres.integration.test.ts),
 * not assumed here. Any other P2002 (another target, another model), any other error code and non-Prisma errors are NOT classified and keep propagating unchanged.
 */
export function isActiveBriefAnalysisIndexViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown; meta?: { modelName?: unknown } };
  if (e.code !== "P2002") return false;
  const model = e.meta?.modelName;
  if (model !== undefined && model !== "GenerationJob") return false;
  const targets = uniqueTargets(err);
  if (targets.includes("quoteId") || targets.includes("idempotencyKey")) return false;
  if (targets.includes(ACTIVE_BRIEF_ANALYSIS_JOB_INDEX)) return true;
  return targets.length === 0 && typeof e.message === "string" && e.message.includes(ACTIVE_BRIEF_ANALYSIS_JOB_INDEX);
}

/**
 * Raised INSIDE the creation transaction (so the reservation, job and ledger writes roll back together) for a classified index violation. It is deliberately NOT an HttpError: the
 * caller's outer handler first looks the idempotency key up again (a same-key request whose twin committed must be returned as a replay, never refused) and only then converts
 * this marker into the 409.
 */
export class ActiveBriefAnalysisIndexViolation extends Error {
  constructor(readonly original: unknown) {
    super("active brief_analysis job unique index violated");
    this.name = "ActiveBriefAnalysisIndexViolation";
  }
}
