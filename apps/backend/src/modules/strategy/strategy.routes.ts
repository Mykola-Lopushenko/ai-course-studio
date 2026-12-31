import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import { list, get, editOptionHandler, selectOptionHandler, approveHandler, waiveHandler } from "./strategy.controller";

export const strategyRouter = Router();

// requireAuth is applied per-route, not via a blanket router.use() - see
// sources.routes.ts's comment for why: this router is mounted at the bare
// "/api" prefix, and a blanket router.use(requireAuth) would 401 an
// unrelated unmatched path (e.g. GET /api/does-not-exist) instead of
// letting it fall through to the shared 404 handler.

strategyRouter.get("/courses/:courseId/strategy-versions", requireAuth, asyncHandler(list));
strategyRouter.get("/courses/:courseId/strategy-versions/:versionId", requireAuth, asyncHandler(get));
strategyRouter.patch(
  "/courses/:courseId/strategy-versions/:versionId/options/:optionId",
  requireAuth,
  csrfProtection,
  asyncHandler(editOptionHandler),
);
strategyRouter.post(
  "/courses/:courseId/strategy-versions/:versionId/select",
  requireAuth,
  csrfProtection,
  asyncHandler(selectOptionHandler),
);
strategyRouter.post(
  "/courses/:courseId/strategy-versions/:versionId/approve",
  requireAuth,
  csrfProtection,
  asyncHandler(approveHandler),
);
strategyRouter.post(
  "/courses/:courseId/strategy-versions/:versionId/waive",
  requireAuth,
  csrfProtection,
  asyncHandler(waiveHandler),
);
