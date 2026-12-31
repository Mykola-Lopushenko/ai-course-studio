import type { Request, Response } from "express";
import { env } from "../../config/env";

const isProduction = env.NODE_ENV === "production";
const HANDSHAKE_COOKIE_PREFIX = "oauth_handshake_";
const HANDSHAKE_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes - just long enough for a consent screen

export interface OAuthHandshake {
  state: string;
  nonce: string;
  codeVerifier: string;
}

/**
 * The OAuth state/nonce/PKCE verifier are stored in a single short-lived
 * httpOnly cookie (JSON-encoded) scoped by provider, rather than a DB row -
 * this handshake is inherently transient (minutes) and self-contained, so a
 * cookie avoids needing a table (and a cleanup job) purely for a value that
 * only ever needs to survive one redirect round trip.
 *
 * SameSite=Lax (not Strict) is required here: Google's redirect back to our
 * callback is a top-level cross-site GET navigation, and Strict would drop
 * this cookie on exactly that request, breaking the flow.
 */
export function setOAuthHandshakeCookies(
  res: Response,
  handshake: OAuthHandshake & { provider: string },
): void {
  res.cookie(`${HANDSHAKE_COOKIE_PREFIX}${handshake.provider}`, JSON.stringify(handshake), {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    maxAge: HANDSHAKE_MAX_AGE_MS,
    path: "/",
  });
}

export function readAndClearOAuthHandshakeCookies(
  req: Request,
  res: Response,
  provider: string,
): OAuthHandshake | null {
  const cookieName = `${HANDSHAKE_COOKIE_PREFIX}${provider}`;
  const raw = req.cookies?.[cookieName];
  res.clearCookie(cookieName, { path: "/" });

  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.state === "string" &&
      typeof parsed?.nonce === "string" &&
      typeof parsed?.codeVerifier === "string"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}
