import type { SafeProviderDiagnostics } from "../../lib/providerTransport/safeProviderDiagnostics";

/**
 * A4-R3-4C.4B. Pure, SDK-free mapping of an already-sanitized failure to the settlement `errorCategory` / `httpStatus` vocabulary
 * (`^[a-z][a-z0-9-]{0,39}$`). It never sees a raw error object, never logs, and never decides cost. An ambiguous or unknown failure
 * after invocation is UNKNOWN_COST regardless of category.
 */
export type ClaudeFailureCategory = "timeout" | "network" | "authentication" | "permission" | "rate-limit" | "overloaded" | "server-error" | "invalid-request" | "unknown";

export function classifyFailure(input: { name?: string; httpStatus?: number; diagnostics?: SafeProviderDiagnostics }): { errorCategory: ClaudeFailureCategory; httpStatus?: number } {
  const status = input.httpStatus ?? input.diagnostics?.httpStatus;
  const st = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  const withStatus = (errorCategory: ClaudeFailureCategory) => (st === undefined ? { errorCategory } : { errorCategory, httpStatus: st });
  const name = typeof input.name === "string" ? input.name : "";
  if (/timeout/i.test(name)) return { errorCategory: "timeout" };
  if (st === undefined) return { errorCategory: /connection|network|fetch|abort/i.test(name) ? "network" : "unknown" };
  if (st === 401) return withStatus("authentication");
  if (st === 403) return withStatus("permission");
  if (st === 429) return withStatus("rate-limit");
  if (st === 529 || st === 503) return withStatus("overloaded");
  if (st >= 500) return withStatus("server-error");
  if (st >= 400) return withStatus("invalid-request");
  return withStatus("unknown");
}
