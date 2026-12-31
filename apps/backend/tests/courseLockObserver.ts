import type { PrismaClient } from "@prisma/client";

/**
 * R5.FIX5.Q. Deterministic, bounded observation of operations queued behind a held Course row lock (real PostgreSQL suites only).
 *
 * WHY THE OLD OBSERVER COULD NOT SUCCEED. It counted backends whose `pg_blocking_pids(pid)` CONTAINED the holder. With TWO waiters on the same row lock that count is 1, never 2:
 * PostgreSQL's row-lock protocol (heap_lock_tuple) makes the FIRST waiter take the heavyweight "tuple" lock and then wait for the holder's transaction id, while every LATER waiter
 * queues on the first waiter's tuple lock. `pg_blocking_pids(second)` is therefore `[first]` (a transitive blocker), and only `pg_blocking_pids(first)` is `[holder]`.
 * The queued set is therefore the TRANSITIVE closure of "is blocked by", rooted at the holder, restricted to backends that are waiting on a Lock.
 *
 * Nothing here weakens a guarantee: both operations must be observed, each running the REAL Course-lock statement (`SELECT ... FROM "Course" ... FOR NO KEY UPDATE`, the statement
 * `lockCourseForWrite` issues), each transitively blocked by the holder, before the caller may release the holder.
 */

export interface ActivityRow {
  pid: number;
  state: string | null;
  waitEventType: string | null;
  waitEvent: string | null;
  /** pg_blocking_pids(pid): the DIRECT blockers (hard holders and soft, queue-ahead blockers). */
  blockers: number[];
  /** Statement text with every quoted literal masked and truncated; Prisma sends values as bind parameters, so no parameter value is ever present. */
  query: string;
  xactAgeMs: number | null;
}

export interface WaitingLockRow {
  pid: number;
  locktype: string;
  mode: string;
  relation: string | null;
}

/** The statement `lockCourseForWrite` issues. Matched on the whitespace-normalised text of pg_stat_activity.query. */
export const COURSE_LOCK_STATEMENT = /FROM\s+"Course"\s+WHERE[\s\S]*FOR\s+NO\s+KEY\s+UPDATE/i;

/** True when `pid` is (transitively, through other rows' direct blockers) blocked by `holderPid`. Cycle-safe. */
export function isTransitivelyBlockedBy(rows: readonly ActivityRow[], pid: number, holderPid: number): boolean {
  const byPid = new Map(rows.map((r) => [r.pid, r] as const));
  const seen = new Set<number>([pid]);
  const stack = [pid];
  while (stack.length > 0) {
    const current = byPid.get(stack.pop()!);
    if (!current) continue;
    for (const blocker of current.blockers) {
      if (blocker === holderPid) return true;
      if (!seen.has(blocker)) {
        seen.add(blocker);
        stack.push(blocker);
      }
    }
  }
  return false;
}

/**
 * Pids of backends that are (a) waiting on a heavyweight Lock, (b) executing the Course-lock statement and (c) transitively blocked by `holderPid`. The holder itself is never counted.
 * Requirement (b) is what ties a waiter to the INTENDED lock: an unrelated waiter (or the holder's own statements) cannot satisfy the observer.
 */
export function courseLockWaiters(rows: readonly ActivityRow[], holderPid: number): number[] {
  return rows
    .filter((r) => r.pid !== holderPid && r.waitEventType === "Lock" && COURSE_LOCK_STATEMENT.test(r.query) && isTransitivelyBlockedBy(rows, r.pid, holderPid))
    .map((r) => r.pid)
    .sort((a, b) => a - b);
}

export async function readActivity(probe: PrismaClient): Promise<ActivityRow[]> {
  return probe.$queryRaw<ActivityRow[]>`
    SELECT a.pid::int AS "pid", a.state AS "state", a.wait_event_type AS "waitEventType", a.wait_event AS "waitEvent",
           pg_blocking_pids(a.pid) AS "blockers",
           left(regexp_replace(regexp_replace(a.query, '''[^'']*''', '''?''', 'g'), '\\s+', ' ', 'g'), 160) AS "query",
           (extract(epoch FROM (clock_timestamp() - a.xact_start)) * 1000)::int AS "xactAgeMs"
    FROM pg_stat_activity a
    WHERE a.datname = current_database() AND a.backend_type = 'client backend' AND a.pid <> pg_backend_pid()
    ORDER BY a.pid`;
}

export async function readWaitingLocks(probe: PrismaClient): Promise<WaitingLockRow[]> {
  return probe.$queryRaw<WaitingLockRow[]>`
    SELECT l.pid::int AS "pid", l.locktype AS "locktype", l.mode AS "mode", l.relation::regclass::text AS "relation"
    FROM pg_locks l WHERE NOT l.granted AND l.pid <> pg_backend_pid() ORDER BY l.pid`;
}

export function formatDiagnostics(holderPid: number, rows: readonly ActivityRow[], locks: readonly WaitingLockRow[], extra: string[] = []): string {
  const lines = rows
    .filter((r) => r.pid === holderPid || r.waitEventType === "Lock" || r.blockers.length > 0 || r.state === "idle in transaction" || r.state === "active")
    .map((r) => `  pid ${r.pid}${r.pid === holderPid ? " (HOLDER)" : ""}: state=${r.state ?? "-"} wait=${r.waitEventType ?? "-"}/${r.waitEvent ?? "-"} blockedBy=[${r.blockers.join(",")}] xactAgeMs=${r.xactAgeMs ?? "-"} query=${JSON.stringify(r.query)}`);
  const lockLines = locks.map((l) => `  pid ${l.pid} waits ${l.locktype}/${l.mode}${l.relation ? ` on ${l.relation}` : ""}`);
  return [`holder pid ${holderPid}; courseLockWaiters=[${courseLockWaiters(rows, holderPid).join(",")}]`, ...lines, ...(lockLines.length > 0 ? ["ungranted locks:", ...lockLines] : []), ...extra].join("\n");
}

export class LockObservationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockObservationError";
  }
}

export interface ObserveOptions {
  probe: PrismaClient;
  holderPid: number;
  /** Number of DISTINCT operation sessions that must be observed queued. */
  required: number;
  what: string;
  timeoutMs: number;
  pollMs?: number;
  /** Descriptions of every operation that has ALREADY settled. Any entry fails the observation at once: the production lock_timeout is 3 s, so an operation that settles before the holder is released was rejected (503 INTAKE_BUSY) or never reached the lock. */
  earlySettlement: () => string[];
}

/** Polls until `required` distinct sessions are observed queued on the Course lock behind the holder, or fails with bounded diagnostics (never waits out the timeout when an operation settled first). */
export async function observeQueuedOnCourseLock(o: ObserveOptions): Promise<number[]> {
  const started = Date.now();
  const poll = o.pollMs ?? 20;
  for (;;) {
    const rows = await readActivity(o.probe);
    const waiters = courseLockWaiters(rows, o.holderPid);
    const early = o.earlySettlement();
    if (early.length > 0) {
      throw new LockObservationError(`an operation settled before both were observed queued (${o.what}): ${early.join("; ")}\n${formatDiagnostics(o.holderPid, rows, await readWaitingLocks(o.probe))}`);
    }
    if (waiters.length >= o.required) return waiters;
    if (Date.now() - started > o.timeoutMs) {
      throw new LockObservationError(`timed out after ${o.timeoutMs} ms waiting for ${o.required} sessions queued on the Course lock behind holder ${o.holderPid} (${o.what}); observed ${waiters.length}\n${formatDiagnostics(o.holderPid, rows, await readWaitingLocks(o.probe))}`);
    }
    await new Promise<void>((r) => setTimeout(r, poll));
  }
}
