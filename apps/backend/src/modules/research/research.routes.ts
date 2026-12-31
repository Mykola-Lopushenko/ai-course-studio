import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import { list, get, decideClaimHandler, adoptClaimsHandler } from "./research.controller";

export const researchRouter = Router();

// requireAuth is applied per-route, not via a blanket router.use() - see
// sources.routes.ts's comment for why: this router is mounted at the bare
// "/api" prefix, and a blanket router.use(requireAuth) would 401 an
// unrelated unmatched path (e.g. GET /api/does-not-exist) instead of
// letting it fall through to the shared 404 handler.

researchRouter.get("/courses/:courseId/research-runs", requireAuth, asyncHandler(list));
researchRouter.get("/courses/:courseId/research-runs/:runId", requireAuth, asyncHandler(get));
researchRouter.patch(
  "/courses/:courseId/research-runs/:runId/claims/:claimId",
  requireAuth,
  csrfProtection,
  asyncHandler(decideClaimHandler),
);
researchRouter.post(
  "/courses/:courseId/research-runs/:runId/adopt",
  requireAuth,
  csrfProtection,
  asyncHandler(adoptClaimsHandler),
);
