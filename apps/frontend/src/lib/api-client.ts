/**
 * Single place that knows how to talk HTTP to the backend. Everything else
 * (hooks, components) goes through this - never calls fetch() directly -
 * so auth headers, base URL, credentials, and error handling change in one
 * place.
 */
import { getCsrfTokenFromCookie } from "./csrf";

// Exported so callers that must bypass apiFetch - e.g. a binary file
// download via a plain <a href> or window.open(), which cannot go
// through fetch()'s JSON handling - can still build a correct,
// same-origin-config URL instead of hardcoding the base URL a second
// time (see useSlides.ts's getSlideDeckDownloadUrl).
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4000";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export class ApiError extends Error {
  /**
   * A4-M1-D3. The backend's stable, machine-readable `error.code` (e.g. "SLIDE_PLAN_UNAVAILABLE", "ACTIVE_JOB_EXISTS"), or
   * `null` when the response carried none (most errors) or was not parseable JSON. Programmatic decisions use this (and `status`),
   * never the human-readable `message`. The third constructor argument is optional, so every existing `new ApiError(status, message)`
   * keeps working unchanged.
   */
  public code: string | null;
  constructor(
    public status: number,
    message: string,
    code?: string | null,
  ) {
    super(message);
    this.name = "ApiError";
    this.code = typeof code === "string" && code.length > 0 ? code : null;
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };

  // Double-submit CSRF: echo the readable csrf_token cookie back as a
  // header on every state-changing request. The backend's csrfProtection
  // middleware rejects the request if these don't match.
  if (!SAFE_METHODS.has(method)) {
    const csrfToken = getCsrfTokenFromCookie();
    if (csrfToken) {
      headers["X-CSRF-Token"] = csrfToken;
    }
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    // Required for the browser to send/receive the httpOnly session cookie
    // and the csrf_token cookie against the API's separate origin.
    credentials: "include",
    headers,
    ...init,
  });

  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const code: unknown = body?.error?.code;
    throw new ApiError(
      res.status,
      body?.error?.message ?? `Request to ${path} failed`,
      typeof code === "string" ? code : null,
    );
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return res.json() as Promise<T>;
}
