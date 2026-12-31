import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { csrfProtection } from "../../middleware/csrf";
import { requireAuth } from "../../middleware/requireAuth";
import {
  createCheckoutHandler,
  getBalanceHandler,
  getCatalogHandler,
  getLedgerHandler,
} from "./billing.controller";

export const billingRouter = Router();

// All routes on this router require auth. Note: the Stripe webhook route
// (stripeWebhookHandler) is deliberately NOT part of this router - it has
// no user session (Stripe is the caller) and must not go through
// requireAuth/CSRF at all. It's mounted directly on `app` in app.ts, with
// its own raw-body middleware, ahead of the global JSON body parser.
billingRouter.use(requireAuth);
billingRouter.get("/balance", asyncHandler(getBalanceHandler));
billingRouter.get("/ledger", asyncHandler(getLedgerHandler));
// TASK 13B. Read-only catalog - no CSRF needed, same as the GET routes
// above.
billingRouter.get("/catalog", asyncHandler(getCatalogHandler));
// Mutating (creates a Purchase row + a real Stripe Checkout Session), so
// csrfProtection applies - same convention as courses.routes.ts's
// mutating routes. Must run after requireAuth (already applied via
// billingRouter.use above) and after cookie-parser (applied globally in
// app.ts before any router is mounted).
billingRouter.post("/checkout", csrfProtection, asyncHandler(createCheckoutHandler));
