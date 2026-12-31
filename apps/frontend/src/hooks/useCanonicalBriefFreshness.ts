import { useEffect } from "react";
import { focusManager, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { canonicalBriefFreshnessResponseSchema, type CanonicalBriefFreshness } from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";
import { canonicalBriefKey } from "@/hooks/useCanonicalBrief";

/**
 * UX-3C.5A.6. The ADVISORY freshness of the course's canonical Brief (GET /api/courses/:courseId/canonical-brief/freshness).
 *
 * The key EXTENDS `canonicalBriefKey(courseId)`, so every existing refresh of the Brief (decision / answer / confirm / research adoption /
 * analysis success / completed-intake save) already refreshes freshness by prefix match - no second invalidation list to keep in step. The key
 * carries the course id, so one course's answer is never shown for another. The response is parsed with the SHARED schema; an unparseable response is
 * an error (never treated as "fresh"). Nothing here gates an action: the backend's own guards stay authoritative.
 */
export const canonicalBriefFreshnessKey = (courseId: string) => [...canonicalBriefKey(courseId), "freshness"] as const;

/** While the backend reports UPDATING the answer is polled, bounded: it stops after this many successful reads of the entry. */
export const FRESHNESS_UPDATING_POLL_MS = 5_000;
export const FRESHNESS_UPDATING_MAX_READS = 60;

/** The poll interval for the next read, or false. Pure so the bound is testable: only UPDATING polls, and only for a fixed number of reads. */
export function nextFreshnessPollMs(status: CanonicalBriefFreshness["status"] | undefined, successfulReads: number): number | false {
  return status === "UPDATING" && successfulReads < FRESHNESS_UPDATING_MAX_READS ? FRESHNESS_UPDATING_POLL_MS : false;
}

/**
 * The structural part of a TanStack `Query` the poll decision reads. The decision is per QUERY ENTRY (one entry per course key, shared by every mounted
 * consumer), so consumers neither multiply the request loop nor each get their own budget.
 */
export interface FreshnessPollQuery {
  state: { data: CanonicalBriefFreshness | undefined; status: "pending" | "error" | "success"; dataUpdateCount: number };
}

/** Per entry: the `dataUpdateCount` at which the CURRENT UPDATING episode began. Weakly held, so it disappears with the entry. */
const episodeStart = new WeakMap<object, number>();

/**
 * The `refetchInterval` decision. The read budget is counted per UPDATING EPISODE, not over the entry's lifetime: ordinary invalidation reads never use it up,
 * a later analysis gets a fresh budget once the answer has left UPDATING, and re-evaluating (every render, every response) cannot reset it mid-episode. Polling also
 * stops as soon as the entry is in error: a failed read neither advances the data count nor proves anything, so continuing to poll through an outage would be unbounded.
 */
export function freshnessRefetchInterval(query: FreshnessPollQuery): number | false {
  const { data, status, dataUpdateCount } = query.state;
  if (status === "error" || data?.status !== "UPDATING") {
    episodeStart.delete(query);
    return false;
  }
  if (!episodeStart.has(query)) episodeStart.set(query, dataUpdateCount);
  return nextFreshnessPollMs("UPDATING", dataUpdateCount - (episodeStart.get(query) ?? dataUpdateCount));
}

/** Read-only: has the CURRENT UPDATING episode used up its read budget? (No episode recorded yet = not exhausted.) */
export function freshnessPollingExhausted(query: FreshnessPollQuery): boolean {
  if (query.state.status === "error" || query.state.data?.status !== "UPDATING") return false;
  const start = episodeStart.get(query);
  return start !== undefined && query.state.dataUpdateCount - start >= FRESHNESS_UPDATING_MAX_READS;
}

/**
 * ONE poll timer per (QueryClient, course), however many components observe the answer.
 *
 * Why not `refetchInterval`: TanStack Query gives EVERY observer its own interval timer (queryObserver.ts `#updateRefetchInterval`), and each tick starts a
 * fetch unless one is already in flight. The navigation (once or twice), the Overview, the Lessons page and the Brief panel would each poll, staggered by their mount
 * times, multiplying the request rate and spending the per-episode read budget several times faster. The request itself is shared by the one query entry; the
 * schedule is what this module shares: observers register, the first one's registration owns the single timer, and the last one's removal clears it.
 */
export interface FreshnessScheduler {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}
const realScheduler: FreshnessScheduler = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface PollerEntry {
  users: number;
  handle: unknown;
  scheduler: FreshnessScheduler;
}
const pollers = new WeakMap<QueryClient, Map<string, PollerEntry>>();

function findEntry(client: QueryClient, courseId: string): PollerEntry | undefined {
  return pollers.get(client)?.get(courseId);
}

/** Idempotent: schedules the next read only if none is scheduled and the entry's own state (UPDATING, no error, budget left) calls for one. */
export function armFreshnessPolling(client: QueryClient, courseId: string): void {
  const entry = findEntry(client, courseId);
  if (!entry || entry.handle !== undefined) return;
  const query = client.getQueryCache().find({ queryKey: canonicalBriefFreshnessKey(courseId), exact: true });
  if (!query) return;
  const ms = freshnessRefetchInterval(query as unknown as FreshnessPollQuery);
  if (ms === false) return;
  entry.handle = entry.scheduler.set(() => {
    entry.handle = undefined;
    // Like the library's own interval: nothing is requested while the page is in the background; the timer simply re-arms.
    if (!focusManager.isFocused()) {
      armFreshnessPolling(client, courseId);
      return;
    }
    void client
      .refetchQueries({ queryKey: canonicalBriefFreshnessKey(courseId), exact: true })
      .catch(() => undefined)
      .finally(() => armFreshnessPolling(client, courseId));
  }, ms);
}

/** Registers one observer; returns its release. The last release clears the timer and forgets the course. */
export function acquireFreshnessPolling(client: QueryClient, courseId: string, scheduler: FreshnessScheduler = realScheduler): () => void {
  let byCourse = pollers.get(client);
  if (!byCourse) pollers.set(client, (byCourse = new Map()));
  const entry = byCourse.get(courseId) ?? { users: 0, handle: undefined, scheduler };
  entry.users += 1;
  byCourse.set(courseId, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.users -= 1;
    if (entry.users > 0) return;
    if (entry.handle !== undefined) entry.scheduler.clear(entry.handle);
    entry.handle = undefined;
    if (byCourse?.get(courseId) === entry) byCourse.delete(courseId);
  };
}

/** The explicit "check again" control a freshness notice may show (see the hook's `refresh`). */
export interface FreshnessRefresh {
  show: boolean;
  pending: boolean;
  onRefresh: () => void;
}

export class FreshnessResponseError extends Error {
  constructor() {
    super("The freshness response did not match its contract.");
  }
}

export function useCanonicalBriefFreshness(courseId: string, enabled: boolean) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: canonicalBriefFreshnessKey(courseId),
    enabled,
    queryFn: async (): Promise<CanonicalBriefFreshness> => {
      const parsed = canonicalBriefFreshnessResponseSchema.safeParse(await apiFetch<unknown>(`/api/courses/${courseId}/canonical-brief/freshness`));
      if (!parsed.success) throw new FreshnessResponseError();
      return parsed.data.freshness;
    },
  });

  // Observe a running analysis finishing (possibly started elsewhere): ONE shared, bounded timer per course (see acquireFreshnessPolling) that exists
  // only while the backend says UPDATING, ends after a fixed number of reads per episode, and stops on error.
  useEffect(() => {
    if (!enabled) return undefined;
    return acquireFreshnessPolling(client, courseId);
  }, [client, courseId, enabled]);
  const status = query.data?.status;
  useEffect(() => {
    if (enabled) armFreshnessPolling(client, courseId);
  }, [client, courseId, enabled, status, query.dataUpdatedAt, query.isError]);

  const raw = client.getQueryCache().find({ queryKey: canonicalBriefFreshnessKey(courseId), exact: true });
  const exhausted = raw ? freshnessPollingExhausted(raw as unknown as FreshnessPollQuery) : false;
  const { refetch } = query;
  return {
    ...query,
    /**
     * An explicit "check again", shown only when the automatic observation cannot be relied on: the last check failed, or the bounded polling ended while the
     * backend still said UPDATING. It is a plain read of the authoritative answer: it starts nothing and does NOT restart the exhausted polling.
     */
    refresh: { show: !query.isPending && (query.isError || (status === "UPDATING" && exhausted)), pending: query.isFetching, onRefresh: () => void refetch() },
  };
}
