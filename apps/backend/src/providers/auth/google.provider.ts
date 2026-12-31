import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import type { Request, Response } from "express";
import { env } from "../../config/env";
import { HttpError } from "../../middleware/errorHandler";
import { completeOAuthLogin, redirectWithOAuthError } from "../../modules/identity/oauth.service";
import {
  setOAuthHandshakeCookies,
  readAndClearOAuthHandshakeCookies,
} from "../../modules/identity/oauth-state";
import type { AuthProviderHandlers, AuthProfile } from "./types";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";

function base64url(input: Buffer): string {
  return input.toString("base64url");
}

function generatePkcePair() {
  const codeVerifier = base64url(crypto.randomBytes(32));
  const codeChallenge = base64url(crypto.createHash("sha256").update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

function getClient(): OAuth2Client {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_OAUTH_REDIRECT_URI) {
    throw new HttpError(
      503,
      "Google sign-in is not configured on this server (missing GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/GOOGLE_OAUTH_REDIRECT_URI).",
    );
  }
  return new OAuth2Client(
    env.GOOGLE_CLIENT_ID,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_OAUTH_REDIRECT_URI,
  );
}

async function start(_req: Request, res: Response): Promise<void> {
  const state = base64url(crypto.randomBytes(24));
  const nonce = base64url(crypto.randomBytes(24));
  const { codeVerifier, codeChallenge } = generatePkcePair();

  setOAuthHandshakeCookies(res, { provider: "google", state, nonce, codeVerifier });

  // Built by hand against Google's documented authorization endpoint
  // (rather than relying on google-auth-library's generateAuthUrl to pass
  // through non-standard-typed fields) so the standard OIDC + PKCE query
  // parameters are guaranteed to be present exactly as specified.
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID!);
  url.searchParams.set("redirect_uri", env.GOOGLE_OAUTH_REDIRECT_URI!);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "online");
  url.searchParams.set("prompt", "select_account");

  res.redirect(url.toString());
}

async function callback(req: Request, res: Response): Promise<void> {
  const handshake = readAndClearOAuthHandshakeCookies(req, res, "google");

  if (req.query.error) {
    // e.g. the user clicked "Cancel" on Google's consent screen.
    return redirectWithOAuthError(res, "access_denied");
  }

  const returnedState = typeof req.query.state === "string" ? req.query.state : null;
  const code = typeof req.query.code === "string" ? req.query.code : null;

  if (!handshake || !returnedState || !code || returnedState !== handshake.state) {
    return redirectWithOAuthError(res, "state_mismatch");
  }

  const client = getClient();

  let idTokenPayload;
  try {
    const { tokens } = await client.getToken({
      code,
      codeVerifier: handshake.codeVerifier,
    });
    if (!tokens.id_token) {
      throw new Error("No id_token in token response");
    }
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: env.GOOGLE_CLIENT_ID!,
    });
    idTokenPayload = ticket.getPayload();
  } catch (err) {
    console.error("Google token exchange/verification failed:", err);
    return redirectWithOAuthError(res, "provider_error");
  }

  if (!idTokenPayload || !idTokenPayload.sub || !idTokenPayload.email) {
    return redirectWithOAuthError(res, "provider_error");
  }

  if (idTokenPayload.nonce !== handshake.nonce) {
    return redirectWithOAuthError(res, "nonce_mismatch");
  }

  const profile: AuthProfile = {
    provider: "google",
    providerAccountId: idTokenPayload.sub,
    email: idTokenPayload.email,
    emailVerified: Boolean(idTokenPayload.email_verified),
    name: idTokenPayload.name,
  };

  await completeOAuthLogin(profile, res);
}

export const googleAuthProvider: AuthProviderHandlers = { start, callback };
