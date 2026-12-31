import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import { env } from "./config/env";
import { errorHandler } from "./middleware/errorHandler";
import { notFoundHandler } from "./middleware/notFound";
import { healthRouter } from "./modules/health/health.routes";
import { createIdentityRouter } from "./modules/identity/identity.routes";
import { coursesRouter } from "./modules/courses/courses.routes";
import { generationRouter } from "./modules/generation/generation.routes";
import { billingRouter } from "./modules/billing/billing.routes";
import { stripeWebhookHandler } from "./modules/billing/billing.controller";
import { asyncHandler } from "./lib/asyncHandler";
import { sourcesRouter } from "./modules/sources/sources.routes";
import { canonicalBriefRouter } from "./modules/canonicalBrief/canonicalBrief.routes";
import { researchRouter } from "./modules/research/research.routes";
import { strategyRouter } from "./modules/strategy/strategy.routes";
import { outlineRouter } from "./modules/outline/outline.routes";
import { scriptsRouter } from "./modules/scripts/scripts.routes";
import { slidesRouter } from "./modules/slides/slides.routes";
import { slidePlansRouter } from "./modules/lessonPlans/slidePlans.routes";
import { voiceRouter } from "./modules/voice/voice.routes";
import { videoRouter } from "./modules/video/video.routes";

/**
 * Express app assembly, separated from src/index.ts (which owns the actual
 * `.listen()` call) so the app instance can be imported directly into tests
 * (see tests/health.test.ts) without opening a real network port.
 */
export function createApp() {
  const app = express();

  // credentials: true is required for the browser to send/receive the
  // session and CSRF cookies on cross-origin requests from the Vite dev
  // server (localhost:5173) to the API (localhost:4000). CORS_ORIGIN must
  // be an exact origin (not "*") for this to work per the Fetch spec.
  app.use(cors({ origin: env.CORS_ORIGIN, credentials: true }));

  // TASK 13B (Credit Packages + Stripe Checkout). Registered BEFORE the
  // global express.json() below, at this one exact path, so Express's
  // linear middleware-chain registration order lets this route fully
  // handle (and respond to) a Stripe webhook request using express.raw()
  // (the untouched raw body bytes, required for signature verification -
  // see stripe.client.ts's verifyAndConstructEvent) before the global JSON
  // parser ever touches it. Every other route, including the rest of
  // billingRouter mounted later at /api/billing, is unaffected and
  // continues to receive normally-parsed JSON bodies. No session/CSRF
  // middleware here - Stripe is the caller, authenticated by the
  // signature this handler itself verifies, not a session cookie.
  app.post("/api/billing/webhook", express.raw({ type: "application/json" }), asyncHandler(stripeWebhookHandler));

  // Task 3B. Raised from Express's 100kb default to accommodate the sources
  // module's MVP upload transport (see sources.controller.ts) - a base64-
  // encoded file inside a JSON body runs ~4/3 its raw size, plus a little
  // JSON overhead. 35mb comfortably covers MAX_UPLOAD_SIZE_BYTES (25MB raw,
  // see packages/shared/src/schemas/sources.ts) with headroom. Every other
  // route's bodies are tiny by comparison, so a single shared limit is fine.
  app.use(express.json({ limit: "35mb" }));
  app.use(cookieParser());

  app.use("/api/health", healthRouter);
  // createIdentityRouter() builds a fresh router (and fresh rate limiter)
  // per createApp() call - see identity.routes.ts and middleware/rateLimit.ts.
  // In production createApp() runs once at startup, so this is one router
  // and one limiter for the process's lifetime, same as before.
  app.use("/api/identity", createIdentityRouter());
  app.use("/api/courses", coursesRouter);
  // Task 3A/3B. Mounted as their own top-level prefixes rather than nested
  // under /api/courses, so there is no dependency on Express's
  // router-fallthrough order between coursesRouter and these routers for
  // overlapping path shapes (all have routes under ".../courses/:id/...").
  app.use("/api/generation", generationRouter);
  app.use("/api/billing", billingRouter);
  app.use("/api", sourcesRouter);
  app.use("/api", canonicalBriefRouter);
  app.use("/api", researchRouter);
  app.use("/api", strategyRouter);
  app.use("/api", outlineRouter);
  app.use("/api", scriptsRouter);
  app.use("/api", slidesRouter);
  app.use("/api", slidePlansRouter);
  app.use("/api", voiceRouter);
  app.use("/api", videoRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
