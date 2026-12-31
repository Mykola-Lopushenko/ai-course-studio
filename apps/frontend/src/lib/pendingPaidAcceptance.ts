import { ApiError } from "@/lib/api-client";

/**
 * UX-3C.5CD.FIX1 (F5). A paid acceptance (quote -> job) whose outcome is NOT yet known must survive a reload or re-authentication: otherwise a lost response could be followed by a
 * brand-new quote and a SECOND paid attempt. This is NOT a draft or reauthentication architecture: it is one tiny per-(course, stage) record, held in localStorage, that stores ONLY
 * the quote id and its idempotency key (no content, no credentials, no amounts). It is written before the request is sent, kept through any AMBIGUOUS outcome, and removed as soon as the
 * outcome is known (a job exists, or the server definitively refused).
 *
 * Every storage access is guarded: when storage is unavailable the key degrades to component memory (the previous behaviour) and nothing throws.
 */
export interface PendingAcceptance {
  quoteId: string;
  idempotencyKey: string;
  startedAt: number;
}

/**
 * FIX2 (item 2). The record is scoped to the AUTHENTICATED USER (`owner`, from the session) as well as course + stage, lives in localStorage so it survives a reload, a closed tab and
 * a re-authentication of the SAME user, and expires after PENDING_TTL_MS. With no known owner it is held in memory only (never written under a shared key). It is only a POINTER: the
 * truth is the server's owner-scoped job-by-quote lookup, which also refuses another user's jobs. Another user on the same browser has a different key and can never read it.
 */
export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const PREFIX = "acb.pendingAcceptance.v2";
const memory = new Map<string, PendingAcceptance>();
const slot = (owner: string | null, courseId: string, stage: string) => `${PREFIX}.${owner ?? "memory-only"}.${courseId}.${stage}`;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readPendingAcceptance(owner: string | null, courseId: string, stage: string): PendingAcceptance | null {
  const key = slot(owner, courseId, stage);
  try {
    const raw = owner === null ? null : storage()?.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PendingAcceptance> & { owner?: string };
      if (parsed.owner !== owner) return null; // a record written for another user is never honoured
      if (typeof parsed.startedAt === "number" && Date.now() - parsed.startedAt > PENDING_TTL_MS) {
        storage()?.removeItem(key);
        return null;
      }
      if (typeof parsed.quoteId === "string" && parsed.quoteId.length > 0 && typeof parsed.idempotencyKey === "string" && parsed.idempotencyKey.length > 0) {
        return { quoteId: parsed.quoteId, idempotencyKey: parsed.idempotencyKey, startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0 };
      }
      return null; // unreadable content is ignored, never trusted
    }
  } catch {
    /* fall through to memory */
  }
  return memory.get(key) ?? null;
}

export function writePendingAcceptance(owner: string | null, courseId: string, stage: string, value: PendingAcceptance): void {
  const key = slot(owner, courseId, stage);
  memory.set(key, value);
  try {
    if (owner !== null) storage()?.setItem(key, JSON.stringify({ ...value, owner }));
  } catch {
    /* memory copy remains */
  }
}

/** Test seam: forgets the in-memory copies (what a closed tab loses). */
export function resetPendingAcceptanceMemoryForTests(): void {
  memory.clear();
}

export function clearPendingAcceptance(owner: string | null, courseId: string, stage: string): void {
  const key = slot(owner, courseId, stage);
  memory.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {
    /* nothing to do */
  }
}

/**
 * Stages whose panels render the unresolved-acceptance recovery notice (Check again / Retry the same confirmation). Only these may BLOCK a new estimate while an acceptance is
 * unresolved: blocking a stage that has no recovery control would strand the user with a message and no way forward. Other stages keep their existing behaviour (the active-job
 * invariants / quote contracts of those stages apply).
 */
const RECOVERABLE_ACCEPTANCE_STAGES: ReadonlySet<string> = new Set(["brief_analysis", "learning_outcomes_edit"]);
export const hasAcceptanceRecoveryUi = (stage: string): boolean => RECOVERABLE_ACCEPTANCE_STAGES.has(stage);

/** The idempotency key for a quote: the persisted one when this very quote is already pending (a retry or a reload), otherwise a NEW key that is persisted before it is used. */
export function keyForQuote(owner: string | null, courseId: string, stage: string, quoteId: string): string {
  const existing = readPendingAcceptance(owner, courseId, stage);
  if (existing && existing.quoteId === quoteId) return existing.idempotencyKey;
  const idempotencyKey = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  writePendingAcceptance(owner, courseId, stage, { quoteId, idempotencyKey, startedAt: Date.now() });
  return idempotencyKey;
}

export type AcceptanceOutcomeKind =
  | "ambiguous" // the response was lost / unreadable / 5xx: a job MAY exist. Never shown as a definitive failure; the pending record is kept.
  | "expired" // the quote expired before acceptance (definitive; a new, explicit estimate is needed)
  | "insufficient_credits"
  | "superseded" // the source / basis the estimate was bound to changed
  | "unavailable" // AI / execution is not available (gate)
  | "archived"
  | "key_conflict" // the key was used with a different quote (never expected: keys are per quote)
  | "rejected"; // any other definitive refusal

const SUPERSEDED = new Set(["QUOTE_BASIS_SUPERSEDED", "LEARNING_OUTCOMES_BASE_CHANGED", "LEARNING_OUTCOMES_BASE_NOT_EDITABLE", "CANONICAL_VERSION_STALE", "CANONICAL_VERSION_SUPERSEDED", "CANONICAL_BASIS_OUTDATED"]);

/**
 * Pure classifier of a failed acceptance. A response that did not arrive (no status), is unreadable, or is a server error is AMBIGUOUS: the reservation and job may exist. Only a 4xx
 * the server actually sent is definitive.
 */
export function classifyAcceptanceFailure(err: unknown): AcceptanceOutcomeKind {
  if (!(err instanceof ApiError)) return "ambiguous";
  const status = typeof err.status === "number" ? err.status : null;
  if (status === null || status === 0 || status >= 500) return "ambiguous";
  const code = err.code;
  if (status === 409 && code === null) return "ambiguous"; // an unclassified conflict proves nothing about whether a job exists (same rule as the financial reconciler)
  if (code === "COURSE_ARCHIVED") return "archived";
  if (code === "IDEMPOTENCY_KEY_CONFLICT") return "key_conflict";
  if (code === "LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE") return "unavailable";
  if (code !== null && SUPERSEDED.has(code)) return "superseded";
  if (status === 402 || code === "INSUFFICIENT_CREDITS") return "insufficient_credits";
  if (status === 400 && /expired/i.test(err.message)) return "expired";
  return "rejected";
}

/** A definitive refusal ends the pending acceptance (nothing was accepted); an ambiguous outcome keeps it. */
export const isDefinitiveAcceptanceOutcome = (kind: AcceptanceOutcomeKind): boolean => kind !== "ambiguous";
