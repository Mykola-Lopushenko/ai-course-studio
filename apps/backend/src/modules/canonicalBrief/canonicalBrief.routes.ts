import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import {
  getCurrent,
  getFreshness,
  decideRecommendationHandler,
  answerQuestionHandler,
  confirm,
  getVersions,
  getVersion,
  saveOutcomes,
  discardDraft,
  hideFromHistory,
  resolveConflict,
} from "./canonicalBrief.controller";

export const canonicalBriefRouter = Router();

// requireAuth is applied per-route, not via a blanket router.use() - see
// sources.routes.ts's comment for why: this router is mounted at the bare
// "/api" prefix, and a blanket router.use(requireAuth) would 401 an
// unrelated unmatched path (e.g. GET /api/does-not-exist) instead of
// letting it fall through to the shared 404 handler.

canonicalBriefRouter.get("/courses/:courseId/canonical-brief/current", requireAuth, asyncHandler(getCurrent));
// Advisory, read-only (A.4A.2b-Fix1). No csrfProtection: GET, no side effects.
canonicalBriefRouter.get("/courses/:courseId/canonical-brief/freshness", requireAuth, asyncHandler(getFreshness));
canonicalBriefRouter.patch(
  "/courses/:courseId/canonical-brief/:versionId/recommendations/:decisionId",
  requireAuth,
  csrfProtection,
  asyncHandler(decideRecommendationHandler),
);
canonicalBriefRouter.patch(
  "/courses/:courseId/canonical-brief/:versionId/questions/:questionId",
  requireAuth,
  csrfProtection,
  asyncHandler(answerQuestionHandler),
);
canonicalBriefRouter.post(
  "/courses/:courseId/canonical-brief/:versionId/confirm",
  requireAuth,
  csrfProtection,
  asyncHandler(confirm),
);

// UX-3C.5C/5D. Version history (read-only, no csrf: GET, no side effects) and the non-paid draft lifecycle (csrf-protected, Course-locked in the service).
canonicalBriefRouter.get("/courses/:courseId/canonical-brief/versions", requireAuth, asyncHandler(getVersions));
canonicalBriefRouter.get("/courses/:courseId/canonical-brief/versions/:versionId", requireAuth, asyncHandler(getVersion));
canonicalBriefRouter.put("/courses/:courseId/canonical-brief/outcomes", requireAuth, csrfProtection, asyncHandler(saveOutcomes));
canonicalBriefRouter.post("/courses/:courseId/canonical-brief/:versionId/discard", requireAuth, csrfProtection, asyncHandler(discardDraft));
canonicalBriefRouter.post("/courses/:courseId/canonical-brief/:versionId/hide-from-history", requireAuth, csrfProtection, asyncHandler(hideFromHistory));
canonicalBriefRouter.post(
  "/courses/:courseId/canonical-brief/:versionId/outcomes-conflict/resolution",
  requireAuth,
  csrfProtection,
  asyncHandler(resolveConflict),
);
