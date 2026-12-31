import { dbError } from "../providerSpendPgTestKit";

/**
 * UX-3C.5A.4B.5.5-Fix3 (F70 / D61). TEST-ONLY sanitized error diagnostics for the real-PostgreSQL concurrency suites.
 *
 * A generic failed publication proves nothing: the publication service deliberately translates every non-typed error into PERSISTENCE_FAILED, which hides a PostgreSQL deadlock
 * (40P01), a lock timeout (55P03) and a Prisma transaction timeout behind one code. These helpers classify an error into a FIXED vocabulary, and the suites capture the ORIGINAL error
 * at the transaction-client boundary (before production translation) without changing any production error contract.
 *
 * PRIVACY. Only the fixed label below is ever stored or printed: never the message, SQL text, parameter values, URLs, credentials, user content or provider payloads.
 */
export type ErrorLabel =
  | "PG_40P01_DEADLOCK"
  | "PG_55P03_LOCK_TIMEOUT"
  | "PG_OTHER_SQLSTATE"
  | "PRISMA_TRANSACTION_TIMEOUT"
  | "COURSE_LOCK_TIMEOUT_CLASSIFIED"
  | "COURSE_UNAVAILABLE"
  | "LOCK_CONTRACT_VIOLATION"
  | "APP_SNAPSHOT_CHANGED"
  | "APP_PERSISTENCE_FAILED"
  | "APP_OWNERSHIP_LOST"
  | "APP_TYPED_REFUSAL"
  | "UNEXPECTED";

export function classifyError(e: unknown): ErrorLabel {
  const err = e as { name?: unknown; code?: unknown; errorCode?: unknown; message?: unknown } | null;
  const { code: sqlstate } = dbError(e);
  if (sqlstate === "40P01") return "PG_40P01_DEADLOCK";
  if (sqlstate === "55P03") return "PG_55P03_LOCK_TIMEOUT";
  if (sqlstate) return "PG_OTHER_SQLSTATE";
  if (err?.code === "P2028") return "PRISMA_TRANSACTION_TIMEOUT";
  switch (err?.name) {
    case "SlidePlanCourseLockTimeoutError":
      return "COURSE_LOCK_TIMEOUT_CLASSIFIED";
    case "SlidePlanCourseUnavailableError":
      return "COURSE_UNAVAILABLE";
    case "SlidePlanPublicationLockContractError":
      return "LOCK_CONTRACT_VIOLATION";
    default:
  }
  const app = String(err?.code ?? err?.errorCode ?? "");
  if (app === "SNAPSHOT_CHANGED" || app === "SLIDE_PLAN_SCRIPT_CHANGED") return "APP_SNAPSHOT_CHANGED";
  if (app === "PERSISTENCE_FAILED" || app === "SLIDE_PLAN_PERSISTENCE_FAILED") return "APP_PERSISTENCE_FAILED";
  if (app === "OWNERSHIP_LOST") return "APP_OWNERSHIP_LOST";
  if (/^[A-Z][A-Z0-9_]+$/.test(app) && app.length > 0) return "APP_TYPED_REFUSAL";
  return "UNEXPECTED";
}

/** A per-test recorder of ORIGINAL errors, keyed by a fixed session label. Only labels are kept. */
export class DiagnosticLog {
  private readonly entries: { session: string; where: "raw" | "transaction" | "operation"; label: ErrorLabel }[] = [];
  record(session: string, where: "raw" | "transaction" | "operation", e: unknown): ErrorLabel {
    const label = classifyError(e);
    this.entries.push({ session, where, label });
    return label;
  }
  labels(): ErrorLabel[] {
    return this.entries.map((x) => x.label);
  }
  has(label: ErrorLabel): boolean {
    return this.entries.some((x) => x.label === label);
  }
  /** Sanitized summary for assertion messages. */
  summary(): string {
    return this.entries.map((x) => `${x.session}/${x.where}:${x.label}`).join(", ") || "(none)";
  }
}

/**
 * Wraps a (possibly already wrapped) client so every error thrown by a raw statement on the transaction client, and every rejection of an interactive transaction, is recorded
 * with its ORIGINAL classification and then re-thrown unchanged.
 */
export function recordingClient<C extends object>(real: C, log: DiagnosticLog, session: string): C {
  const bindIf = (v: unknown, t: object) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v);
  const wrapTx = (tx: object): object =>
    new Proxy(tx, {
      get: (t, k) => {
        const v = (t as Record<string | symbol, unknown>)[k];
        if (k !== "$queryRaw") return bindIf(v, t);
        return async (...args: unknown[]) => {
          try {
            return await (v as (...a: unknown[]) => Promise<unknown>).apply(t, args);
          } catch (e) {
            log.record(session, "raw", e);
            throw e;
          }
        };
      },
    });
  return new Proxy(real, {
    get: (target, key) => {
      if (key === "$transaction") {
        return async (fn: (tx: object) => Promise<unknown>, opts?: unknown) => {
          try {
            return await (target as unknown as { $transaction: (f: unknown, p?: unknown) => Promise<unknown> }).$transaction((tx: object) => fn(wrapTx(tx)), opts);
          } catch (e) {
            log.record(session, "transaction", e);
            throw e;
          }
        };
      }
      return bindIf((target as unknown as Record<string | symbol, unknown>)[key], target);
    },
  }) as C;
}
