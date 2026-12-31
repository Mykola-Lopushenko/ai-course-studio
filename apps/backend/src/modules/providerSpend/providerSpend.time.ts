/**
 * A4-R3-4C.2. UTC accounting periods and ownership-window arithmetic. PURE: no clock, no database, no time zone.
 *
 * Accounting periods are UTC calendar days and months. The service reads authoritative time from PostgreSQL
 * (`clock_timestamp() AT TIME ZONE 'UTC'`, independent of the session TimeZone and of the application host) and derives
 * the same keys in SQL; this module is the pure mirror used for validation, reconstruction and tests.
 */

export interface UtcAccountingPeriods {
  /** UTC day `YYYY-MM-DD` of the global daily spend and failed-cost counters. */
  globalDayKey: string;
  /** Always equal to `globalDayKey` (the user's daily counter uses the same UTC day). */
  userDayKey: string;
  /** UTC month `YYYY-MM` of the user's monthly counter. */
  userMonthKey: string;
}

const DAY_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const MONTH_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const pad = (n: number, w: number) => String(n).padStart(w, "0");

export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** True only for a REAL calendar day (month lengths and leap years included), not merely a well-shaped string. */
export function isValidDayKey(key: unknown): key is string {
  if (typeof key !== "string" || !DAY_RE.test(key)) return false;
  return Number(key.slice(8, 10)) <= daysInMonth(Number(key.slice(0, 4)), Number(key.slice(5, 7)));
}

export function isValidMonthKey(key: unknown): key is string {
  return typeof key === "string" && MONTH_RE.test(key);
}

/** The UTC accounting periods that contain `instant`. Independent of the host time zone. */
export function deriveUtcAccountingPeriods(instant: Date): UtcAccountingPeriods {
  if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) throw new RangeError("invalid instant");
  const y = instant.getUTCFullYear();
  if (y < 0 || y > 9999) throw new RangeError("year is outside the four-digit range of the period keys");
  const day = `${pad(y, 4)}-${pad(instant.getUTCMonth() + 1, 2)}-${pad(instant.getUTCDate(), 2)}`;
  return { globalDayKey: day, userDayKey: day, userMonthKey: day.slice(0, 7) };
}

/** Internal consistency of a set of period keys (the same rule the database enforces). */
export function periodsAreConsistent(p: UtcAccountingPeriods): boolean {
  return (
    isValidDayKey(p.globalDayKey) &&
    p.userDayKey === p.globalDayKey &&
    isValidMonthKey(p.userMonthKey) &&
    p.userMonthKey === p.globalDayKey.slice(0, 7)
  );
}

export interface SendWindowTimings {
  wholeCallDeadlineMs: number;
  persistenceBudgetMs: number;
  safetyMarginMs: number;
}

/** Time the owner must still hold the job after authorization: the whole call, the persistence step and the margin. */
export function requiredSendWindowMs(t: SendWindowTimings): number {
  return t.wholeCallDeadlineMs + t.persistenceBudgetMs + t.safetyMarginMs;
}

/**
 * Time left before stale recovery may terminate the job. Stale recovery fails a RUNNING job once
 * `claimedAt < now - staleTimeout`, so the ownership window closes at `claimedAt + staleTimeout`.
 */
export function remainingOwnershipWindowMs(claimedAtMs: number, nowMs: number, staleTimeoutMs: number): number {
  return claimedAtMs + staleTimeoutMs - nowMs;
}

export function evaluateOwnershipWindow(
  claimedAtMs: number,
  nowMs: number,
  staleTimeoutMs: number,
  timings: SendWindowTimings,
): { sufficient: boolean; remainingMs: number; requiredMs: number } {
  const remainingMs = remainingOwnershipWindowMs(claimedAtMs, nowMs, staleTimeoutMs);
  const requiredMs = requiredSendWindowMs(timings);
  return { sufficient: remainingMs >= requiredMs, remainingMs, requiredMs };
}
