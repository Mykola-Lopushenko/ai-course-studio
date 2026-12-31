/**
 * A4-R3-4C.2.2. THE ONE shared, test-only disposable-database URL guard (A4-R3-4C.1 hardening, unchanged in strength).
 * Used by the R3-4C.1 foundation suite, the R3-4C.2 hardening suite and the R3-4C.2 multi-session suite. Pure and offline:
 * no connection is made, and no reason text ever echoes the URL (it may contain a password).
 *
 * Rules: PostgreSQL protocol only; explicit loopback host only (localhost, 127.0.0.1, [::1]); no host/hostaddr/service
 * override parameters; exactly one database whose name has a clearly DELIMITED test/scratch/disposable component. Multi-host
 * lists and userinfo tricks do not parse to a loopback host and are rejected.
 *
 * The COMMITTED-FIXTURE multi-session suite additionally requires the dedicated provider-spend naming convention
 * (`provider_spend_r<digits>_test` plus optional `_<suffix>` words), so `slideplan_r3_test` is never accepted by it.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DISPOSABLE_WORDS = new Set(["test", "scratch", "disposable"]);
export const DEDICATED_PROVIDER_SPEND_DB = /^provider_spend_r\d+_test(_[a-z0-9]+)*$/;

export function isDisposableDbName(name: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(name) && name.split(/[_-]/).some((w) => DISPOSABLE_WORDS.has(w.toLowerCase()));
}
export function isDedicatedProviderSpendDbName(name: string): boolean {
  return DEDICATED_PROVIDER_SPEND_DB.test(name);
}

export type GuardResult = { ok: true; db: string } | { ok: false; reason: string };

export function checkDisposableDbUrl(raw: string): GuardResult {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: "not a parseable URL" };
  }
  if (u.protocol !== "postgresql:" && u.protocol !== "postgres:")
    return { ok: false, reason: "protocol is not postgresql:// or postgres://" };
  if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase()))
    return { ok: false, reason: "host is not an explicit loopback host (localhost, 127.0.0.1 or [::1])" };
  // Parameters that can redirect the connection to another server, socket or database (compared case-insensitively).
  const ROUTING_PARAMS = new Set(["host", "hostaddr", "service", "socket", "dbname", "database", "port"]);
  for (const k of u.searchParams.keys())
    if (ROUTING_PARAMS.has(k.toLowerCase())) return { ok: false, reason: `connection parameter "${k.toLowerCase()}" can override the connection target` };
  const segments = u.pathname.split("/").slice(1);
  if (segments.length !== 1 || segments[0] === "") return { ok: false, reason: "URL must name exactly one database" };
  let db: string;
  try {
    db = decodeURIComponent(segments[0]!);
  } catch {
    return { ok: false, reason: "database name is not valid URL encoding" };
  }
  if (!isDisposableDbName(db))
    return { ok: false, reason: "database name has no delimited test, scratch or disposable component" };
  return { ok: true, db };
}

/** Stricter rule for suites that COMMIT fixtures: the generic guard AND the dedicated provider-spend database name. */
export function checkDedicatedProviderSpendDbUrl(raw: string): GuardResult {
  const g = checkDisposableDbUrl(raw);
  if (!g.ok) return g;
  if (!isDedicatedProviderSpendDbName(g.db))
    return { ok: false, reason: "this suite commits fixtures and requires a dedicated database named provider_spend_r<N>_test[_suffix]" };
  return g;
}

/**
 * A4-R3-4C.3.4. Dedicated database for the slide-plan generation and offline-execution suites (committed, left-behind fixtures):
 * `slideplan_r<N>_c<M>_test` plus optional `_<suffix>` words, e.g. slideplan_r3_c3_test. Deliberately disjoint from the
 * provider-spend policy (neither accepts the other's names) and it REFUSES the historic `slideplan_r3_test` (no milestone
 * segment), `ai_course_builder` and every generic "...test..." name. Every generic rule (loopback, no overrides) still applies.
 */
export const DEDICATED_SLIDE_PLAN_DB = /^slideplan_r\d+_c\d+_test(_[a-z0-9]+)*$/;
export function isDedicatedSlidePlanDbName(name: string): boolean {
  return DEDICATED_SLIDE_PLAN_DB.test(name);
}
export function checkDedicatedSlidePlanDbUrl(raw: string): GuardResult {
  const g = checkDisposableDbUrl(raw);
  if (!g.ok) return g;
  if (!isDedicatedSlidePlanDbName(g.db))
    return { ok: false, reason: "this suite requires a dedicated database named slideplan_r<N>_c<M>_test[_suffix]" };
  return g;
}

export interface OptIn {
  /** True only when a URL was supplied AND accepted. An unset variable is not "supplied" (the suite is skipped). */
  enabled: boolean;
  /** True when a URL was supplied but rejected: the caller must fail visibly (no connection is ever attempted). */
  rejected: boolean;
  reason: string;
  url: string;
  dbName: string;
}
export function evaluateOptIn(raw: string | undefined, check: (u: string) => GuardResult = checkDisposableDbUrl): OptIn {
  const supplied = raw !== undefined && raw.trim() !== "";
  if (!supplied) return { enabled: false, rejected: false, reason: "", url: "", dbName: "" };
  const g = check(raw!);
  return g.ok
    ? { enabled: true, rejected: false, reason: "", url: raw!, dbName: g.db }
    : { enabled: false, rejected: true, reason: g.reason, url: "", dbName: "" };
}
