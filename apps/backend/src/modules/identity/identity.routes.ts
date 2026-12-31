import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { createAuthRateLimiter } from "../../middleware/rateLimit";
import { listProviders, oauthStart, oauthCallback, logout, me } from "./identity.controller";

/**
 * A factory rather than a module-level router: see createAuthRateLimiter's
 * comment in middleware/rateLimit.ts for why - this router owns the
 * rate limiter instance attached to the OAuth start/callback routes, so it
 * needs to be built fresh alongside a fresh limiter. createApp() calls this
 * once per app instance, which in production (createApp() runs once at
 * process startup) is identical to the previous singleton wiring.
 */
export function createIdentityRouter() {
  const router = Router();
  const authRateLimiter = createAuthRateLimiter();

  router.get("/providers", asyncHandler(listProviders));
  router.get("/oauth/:provider/start", authRateLimiter, asyncHandler(oauthStart));
  router.get("/oauth/:provider/callback", authRateLimiter, asyncHandler(oauthCallback));
  router.post("/logout", asyncHandler(logout));
  router.get("/me", requireAuth, asyncHandler(me));

  return router;
}
