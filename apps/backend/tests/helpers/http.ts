import request from "supertest";
import type { Express } from "express";

export function getCookie(res: request.Response, name: string): string | undefined {
  const raw = res.headers["set-cookie"] as unknown as string[] | undefined;
  const found = raw?.find((c) => c.startsWith(`${name}=`));
  return found?.split(";")[0];
}

export interface AuthedContext {
  /** Value for the Cookie header on subsequent requests. */
  cookieHeader: string;
  /** Value to echo back as X-CSRF-Token on mutating requests. */
  csrfToken: string;
}

/** Signs in via the dev-only mock provider and returns cookies/CSRF token for follow-up requests. */
export async function signInAsMock(app: Express, email: string, name = "Test User"): Promise<AuthedContext> {
  const res = await request(app).get("/api/identity/oauth/mock/start").query({ email, name });
  const sessionCookie = getCookie(res, "session_token");
  const csrfCookie = getCookie(res, "csrf_token");
  if (!sessionCookie || !csrfCookie) {
    throw new Error("Mock sign-in did not set the expected cookies - is the mock provider registered?");
  }
  const csrfToken = decodeURIComponent(csrfCookie.split("=")[1]);
  return { cookieHeader: `${sessionCookie}; ${csrfCookie}`, csrfToken };
}
