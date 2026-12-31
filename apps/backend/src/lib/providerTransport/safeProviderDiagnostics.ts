/**
 * Pre-15C Milestone P3B-2B.2A (OFFLINE). Allowlisted, sanitized diagnostics extracted from a provider HTTP error.
 *
 * Why: the first live experiment failed with HTTP 400 and the transport kept only `{category, status}`, so the cause
 * could not be recovered. This keeps a SMALL structured subset that is safe to store in a summary:
 *  - `errorType`: only a value from a fixed allowlist of Anthropic error types (anything else is dropped);
 *  - `requestId`: only when it matches the provider's `req_...` shape;
 *  - `message`: the provider's error message, kept ONLY if it passes every rule below, otherwise omitted.
 *
 * Message rules (omit, never "best effort"): secrets are redacted (keys, bearer tokens, auth headers, emails, long
 * opaque tokens, URLs); control characters are removed; the text is capped; and the whole message is DROPPED if it
 * shares any 24-character run with the request text (a provider that echoes the prompt or lesson content must never
 * reach a summary), or if it is empty/too long after cleaning.
 *
 * This file is SDK-free and env-free. It never reads headers other than the request id and never keeps the body.
 */
export const PROVIDER_ERROR_TYPES: ReadonlySet<string> = new Set([
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "timeout_error",
  "api_error",
  "overloaded_error",
]);

export const MAX_PROVIDER_MESSAGE_CHARS = 300;
const MAX_RAW_MESSAGE_CHARS = 2000;
const ECHO_WINDOW = 24;

export interface SafeProviderDiagnostics {
  httpStatus?: number;
  errorType?: string;
  requestId?: string;
  message?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const REDACTIONS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{6,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:x-api-key|api[-_ ]?key|authorization|proxy-authorization|cookie|set-cookie)\b\s*[:=]\s*\S+/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\bhttps?:\/\/\S+/gi,
  /\b[A-Za-z0-9+/_=-]{32,}\b/g,
];

function echoesRequest(message: string, requestTexts: readonly string[]): boolean {
  if (message.length < ECHO_WINDOW) return false;
  const windows = new Set<string>();
  for (let i = 0; i + ECHO_WINDOW <= message.length; i++)
    windows.add(message.slice(i, i + ECHO_WINDOW));
  for (const t of requestTexts)
    for (let i = 0; i + ECHO_WINDOW <= t.length; i++)
      if (windows.has(t.slice(i, i + ECHO_WINDOW))) return true;
  return false;
}

/** Returns a cleaned message, or undefined when it cannot be guaranteed safe. Exported for tests. */
export function sanitizeProviderMessage(
  raw: unknown,
  requestTexts: readonly string[] = [],
  extraSecrets: readonly string[] = [],
): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_RAW_MESSAGE_CHARS)
    return undefined;
  // Echo check runs on the RAW text, before redaction could hide a shared run.
  if (echoesRequest(raw, requestTexts)) return undefined;
  let s = raw;
  for (const secret of extraSecrets) if (secret.length >= 6) s = s.split(secret).join("[redacted]");
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
  for (const re of REDACTIONS) s = s.replace(re, "[redacted]");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length === 0) return undefined;
  return s.length > MAX_PROVIDER_MESSAGE_CHARS ? `${s.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}...` : s;
}

/**
 * Reads the Anthropic SDK error shape defensively: `err.error` is the parsed JSON body, normally
 * `{type:"error", error:{type, message}}`; a flat `{type, message}` is also accepted. Never throws.
 */
export function extractSafeProviderDiagnostics(
  err: unknown,
  opts: { requestTexts?: readonly string[]; secrets?: readonly string[] } = {},
): SafeProviderDiagnostics {
  const out: SafeProviderDiagnostics = {};
  try {
    if (!isRecord(err)) return out;
    const body = err.error;
    const inner =
      isRecord(body) && isRecord(body.error) ? body.error : isRecord(body) ? body : null;
    if (inner) {
      if (typeof inner.type === "string" && PROVIDER_ERROR_TYPES.has(inner.type))
        out.errorType = inner.type;
      const msg = sanitizeProviderMessage(inner.message, opts.requestTexts, opts.secrets);
      if (msg !== undefined) out.message = msg;
    }
    let rid: unknown = err.request_id;
    if (rid === undefined && isRecord(err.headers)) rid = err.headers["request-id"];
    if (typeof rid === "string" && /^req_[A-Za-z0-9]{8,64}$/.test(rid)) out.requestId = rid;
  } catch {
    return {};
  }
  return out;
}
