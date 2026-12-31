import type { Request, Response } from "express";
import { completeOAuthLogin } from "../../modules/identity/oauth.service";
import type { AuthProviderHandlers, AuthProfile } from "./types";

/**
 * Development/test-only provider: skips any external redirect and logs the
 * caller straight in as an email of their choosing, so local dev and CI
 * aren't blocked on real Google Cloud credentials. This module is only ever
 * registered by the registry in tests, or in development with an explicit
 * opt-in (see registry.ts) - that check is the actual safety boundary, not this file,
 * so no request-time check is duplicated here.
 *
 * providerAccountId is derived deterministically from the email so the
 * same "Sign in as ..." email always maps to the same account across runs,
 * exercising the same "returning user" path a real provider would.
 */
async function start(req: Request, res: Response): Promise<void> {
  const email =
    typeof req.query.email === "string" && req.query.email.length > 0
      ? req.query.email
      : "dev@example.com";
  const name = typeof req.query.name === "string" ? req.query.name : "Dev User";

  const profile: AuthProfile = {
    provider: "mock",
    providerAccountId: `mock-${email}`,
    email,
    emailVerified: true,
    name,
  };

  await completeOAuthLogin(profile, res);
}

export const mockAuthProvider: AuthProviderHandlers = { start };
