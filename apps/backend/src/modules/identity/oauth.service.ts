import type { Response } from "express";
import type { OAuthErrorCode } from "@ai-course-builder/shared";
import { env } from "../../config/env";
import { createSession, generateCsrfToken, SESSION_COOKIE_NAME, CSRF_COOKIE_NAME } from "./session.service";
import { resolveOrCreateUserForProfile, OAuthEmailCollisionError } from "./identity.service";
import type { AuthProfile } from "../../providers/auth/types";

const isProduction = env.NODE_ENV === "production";

function setAuthCookies(res: Response, rawToken: string, expiresAt: Date) {
  const csrfToken = generateCsrfToken();

  res.cookie(SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    expires: expiresAt,
    path: "/",
  });

  // Deliberately not httpOnly - client JS reads this to echo it back as the
  // X-CSRF-Token header on state-changing requests (double-submit pattern).
  res.cookie(CSRF_COOKIE_NAME, csrfToken, {
    httpOnly: false,
    secure: isProduction,
    sameSite: "lax",
    expires: expiresAt,
    path: "/",
  });
}

export function redirectWithOAuthError(res: Response, code: OAuthErrorCode): void {
  const url = new URL("/sign-in", env.CORS_ORIGIN);
  url.searchParams.set("error", code);
  res.redirect(url.toString());
}

/**
 * Shared final step for every provider: resolve/create the user, start a
 * session, set cookies, and redirect into the app. Every provider adapter
 * (google, mock, and any future one) ends its own flow by calling this, so
 * account resolution and session issuance are implemented exactly once.
 */
export async function completeOAuthLogin(profile: AuthProfile, res: Response): Promise<void> {
  try {
    const user = await resolveOrCreateUserForProfile(profile);
    const { rawToken, expiresAt } = await createSession(user.id);
    setAuthCookies(res, rawToken, expiresAt);

    const url = new URL("/app", env.CORS_ORIGIN);
    res.redirect(url.toString());
  } catch (err) {
    if (err instanceof OAuthEmailCollisionError) {
      return redirectWithOAuthError(res, "email_collision");
    }
    console.error("OAuth login completion failed:", err);
    return redirectWithOAuthError(res, "provider_error");
  }
}
