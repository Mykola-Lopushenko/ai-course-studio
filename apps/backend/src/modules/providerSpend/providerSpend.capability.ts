/**
 * A4-R3-4C.4C.1. Caller-identity ownership for take-once capabilities. PURE; no dependencies; no SDK.
 *
 * WHY: a take-once export alone does not prove that only the intended module acquires the capability: any module that imports the
 * taker first would win the race (forging tickets or evidence) or burn the capability (denying service to the owner). So every taker
 * calls `holderOfCaller` and is granted only to
 *   - "OWNER": the exact production module that is meant to hold the capability (an anchored file-name pattern), or
 *   - "TEST":  a file under a `tests/` directory (an offline test fixture; never a module of the production source tree) AND ONLY WHEN the
 *              process runs in exact test mode: `process.env.NODE_ENV === "test"` (R3-4C.4C.3). Production, development, staging, an unset,
 *              empty or unexpected NODE_ENV never grants a test capability, whatever the caller's path or the deployment path looks like.
 * Anybody else is refused WITHOUT consuming anything, so an unauthorized caller can neither acquire nor deny the capability. Each holder
 * class can take once, so the service and a test cannot starve each other.
 *
 * MECHANISM: V8 structured call sites (`Error.prepareStackTrace` restored in `finally`). Fail-closed: if the caller file cannot be
 * determined the answer is null (refused).
 *
 * LIMIT (stated, not hidden): this is a boundary against ORDINARY application code and mistakes. It is not a defence against hostile code
 * in the same process (which could replace `Error.prepareStackTrace`, patch built-ins, set NODE_ENV to "test" and write a file under a `tests/` directory).
 */
export type CapabilityHolder = "OWNER" | "TEST";

const TEST_FILE = /\/tests\/.+\.(?:ts|tsx|js|mjs|cjs)$/;
const normalize = (raw: string): string => raw.replace(/^file:\/+/i, "/").replace(/[?#].*$/, "").replace(/\\/g, "/");

function callerFileOfTaker(skipUntil: (...args: never[]) => unknown): string | null {
  const prepare = Error.prepareStackTrace;
  const limit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 8;
    Error.prepareStackTrace = (_e, sites) => sites;
    const holder: { stack?: unknown } = {};
    Error.captureStackTrace(holder, skipUntil); // frames above and including `skipUntil` (holderOfCaller) are omitted
    const sites = holder.stack;
    // sites[0] is the take function that called us; sites[1] is ITS caller.
    if (!Array.isArray(sites) || sites.length < 2) return null;
    const name = (sites[1] as { getFileName(): string | null | undefined }).getFileName();
    return typeof name === "string" && name.length > 0 ? normalize(name) : null;
  } catch {
    return null;
  } finally {
    Error.prepareStackTrace = prepare;
    Error.stackTraceLimit = limit;
  }
}

/**
 * Which holder class (if any) the caller of the TAKE function belongs to. Call it directly from the take function.
 * PRECEDENCE (R3-4C.4C.3): 1. the exact OWNER path wins regardless of environment or of a `tests/` ancestor in the deployment path (so a
 * deployment directory that happens to contain `tests/` cannot demote a legitimate owner); 2. only then, and only when
 * NODE_ENV is exactly "test", a file under `tests/` is a TEST holder; 3. everybody else is refused. NODE_ENV is read at call time.
 */
export function holderOfCaller(ownerFile: RegExp): CapabilityHolder | null {
  const file = callerFileOfTaker(holderOfCaller);
  if (file === null) return null;
  if (ownerFile.test(file)) return "OWNER";
  if (process.env.NODE_ENV === "test" && TEST_FILE.test(file)) return "TEST";
  return null;
}

/** Grants `make()` once per holder class; an unauthorized caller or a repeat throws and consumes nothing. */
export function grantOnce<T>(name: string, holder: CapabilityHolder | null, taken: Set<CapabilityHolder>, make: () => T): T {
  if (holder === null) throw new Error(`${name}: not available to this caller`);
  if (taken.has(holder)) throw new Error(`${name} has already been taken`);
  taken.add(holder);
  return make();
}
