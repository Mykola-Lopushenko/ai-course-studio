import { CANONICAL_HIDE_REFUSAL_CODES } from "@ai-course-builder/shared";
import { ApiError } from "@/lib/api-client";

/**
 * R5.FIX5.D. What a "remove from history" attempt PROVED. There are exactly three outcomes and nothing else may be claimed:
 *  - removed:    the server confirmed it (a successful response, or the coded "removed from history" answer of the detail read). Removal is monotonic (nothing restores a version), so
 *                this stays true.
 *  - refused:    the server, under the Course lock, refused the request with one of OUR application error codes. Nothing was written.
 *  - unresolved: anything else. The request may still be queued behind the Course lock (up to 3 s of lock wait plus a 10 s transaction) and COMMIT LATER, so neither a failed transport, a
 *                timeout, 408, 429, a 5xx, an uncoded 4xx (a proxy can produce those) nor a detail read that still shows the version proves that nothing happened.
 */
export type RemovalOutcome = { kind: "removed" } | { kind: "refused"; message: string } | { kind: "unresolved"; message: string };

export const UNRESOLVED_MESSAGE = "We couldn't confirm whether this version was removed. The request may still complete. Check again or retry safely.";

const REFUSAL_COPY: Readonly<Record<(typeof CANONICAL_HIDE_REFUSAL_CODES)[number], string>> = {
  CANONICAL_HIDE_CURRENT_CONFIRMED: "This version became the current brief, so it can't be removed from history.",
  CANONICAL_HIDE_ACTIVE_DRAFT: "This version is an active draft, so it can't be removed from history. Discard the draft instead.",
  CANONICAL_HIDE_NOT_HISTORICAL: "This version can't be removed from history.",
  COURSE_ARCHIVED: "This course is archived, so its history can't be changed.",
};

/** Classifies the failure of the removal POST. Only a coded application refusal is definitive; everything else is unresolved. */
export function classifyRemovalFailure(err: unknown): RemovalOutcome {
  if (err instanceof ApiError && err.code === "CANONICAL_VERSION_REMOVED_FROM_HISTORY") return { kind: "removed" };
  if (err instanceof ApiError && err.code !== null && (CANONICAL_HIDE_REFUSAL_CODES as readonly string[]).includes(err.code)) {
    return { kind: "refused", message: REFUSAL_COPY[err.code as (typeof CANONICAL_HIDE_REFUSAL_CODES)[number]] };
  }
  return { kind: "unresolved", message: UNRESOLVED_MESSAGE };
}

/** Classifies the authoritative detail read made to resolve an unresolved removal: ONLY the coded removed answer is conclusive. */
export function classifyReconciliationRead(result: { ok: true } | { ok: false; error: unknown }): RemovalOutcome {
  if (!result.ok && result.error instanceof ApiError && result.error.code === "CANONICAL_VERSION_REMOVED_FROM_HISTORY") return { kind: "removed" };
  return { kind: "unresolved", message: UNRESOLVED_MESSAGE };
}

/**
 * R5.FIX5.F (D4). The latest retry was refused by the server, but an EARLIER request for the same version was unresolved and may still have completed (for example the course was archived
 * after it committed). The refusal describes the retry only, so the earlier uncertainty is preserved and stated.
 */
export function unresolvedAfterRefusal(refusal: string): RemovalOutcome {
  return { kind: "unresolved", message: `${refusal} An earlier request for this version may still have completed, so we couldn't confirm the result. Check again or retry safely.` };
}

/**
 * R5.FIX5.F (D6). How long the client waits for ONE removal request or status read. The server's own limits are a 3 s Course-lock wait plus a 10 s transaction, so a healthy request ends
 * well inside this. It bounds only the CLIENT'S wait; it is not a server timeout and changes no backend or global API behaviour.
 */
export const REMOVAL_WAIT_MS = 15_000;

type Settled<T> = { status: "ok"; value: T } | { status: "failed"; error: unknown };
export type TimedResult<T> = Settled<T> | { status: "timeout"; late: Promise<Settled<T>> };

/**
 * Runs `start` and waits at most `ms`. On timeout the wait is abandoned (the request is aborted CLIENT-SIDE, which does not cancel the server operation) and the result is "timeout" - never
 * a definitive failure - with `late` settling whenever the request eventually does. `cleanups` lets the owner stop every pending timer and request on unmount.
 */
export async function runWithWaitLimit<T>(start: (signal: AbortSignal) => Promise<T>, ms: number, cleanups: Set<() => void>): Promise<TimedResult<T>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  };
  cleanups.add(cleanup);
  const settled: Promise<Settled<T>> = start(controller.signal).then(
    (value) => ({ status: "ok" as const, value }),
    (error: unknown) => ({ status: "failed" as const, error }),
  );
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  const first = await Promise.race([settled, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  cleanups.delete(cleanup);
  if (first === "timeout") {
    controller.abort();
    return { status: "timeout", late: settled };
  }
  return first;
}
