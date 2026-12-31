import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import {
  list,
  get,
  current,
  editHandler,
  approveHandler,
  restoreHandler,
  renderHandler,
  renderCurrentHandler,
  downloadHandler,
  downloadCurrentHandler,
} from "./slides.controller";

export const slidesRouter = Router();

// requireAuth is applied per-route, not via a blanket router.use() - see
// sources.routes.ts's comment for why: this router is mounted at the bare
// "/api" prefix, and a blanket router.use(requireAuth) would 401 an
// unrelated unmatched path (e.g. GET /api/does-not-exist) instead of
// letting it fall through to the shared 404 handler.
//
// No POST .../generate route here - generating a lesson slide deck goes
// through the existing generic generation-quote/generation-job endpoints
// (stage: "slides"), exactly like research/strategy/outline/scripts.
// "/current" is registered before "/:versionId" so it isn't swallowed as a
// version id.

slidesRouter.get(
  "/courses/:courseId/lessons/:lessonId/slides",
  requireAuth,
  asyncHandler(list),
);
slidesRouter.get(
  "/courses/:courseId/lessons/:lessonId/slides/current",
  requireAuth,
  asyncHandler(current),
);
slidesRouter.get(
  "/courses/:courseId/lessons/:lessonId/slides/:versionId",
  requireAuth,
  asyncHandler(get),
);
slidesRouter.patch(
  "/courses/:courseId/lessons/:lessonId/slides/current",
  requireAuth,
  csrfProtection,
  asyncHandler(editHandler),
);
slidesRouter.post(
  "/courses/:courseId/lessons/:lessonId/slides/:versionId/approve",
  requireAuth,
  csrfProtection,
  asyncHandler(approveHandler),
);
slidesRouter.post(
  "/courses/:courseId/lessons/:lessonId/slides/:versionId/restore",
  requireAuth,
  csrfProtection,
  asyncHandler(restoreHandler),
);

// Task 7. Rendering an existing, already-validated SlideDeckVersion into a
// .pptx is a deterministic, non-AI transformation - it does not go through
// the generation quote/job pipeline (see slides.service.ts's
// renderSlideDeckVersion for why), so it is a plain authenticated+CSRF-
// protected POST, consistent with approve/restore above. "current" variants
// are registered before the ":versionId" ones for the same reason the GET
// routes above do - so "current" is never swallowed as a version id.
slidesRouter.post(
  "/courses/:courseId/lessons/:lessonId/slides/current/render",
  requireAuth,
  csrfProtection,
  asyncHandler(renderCurrentHandler),
);
slidesRouter.post(
  "/courses/:courseId/lessons/:lessonId/slides/:versionId/render",
  requireAuth,
  csrfProtection,
  asyncHandler(renderHandler),
);

// Downloads are a plain authenticated GET (no CSRF token - this is a
// same-origin-cookie-authenticated file read, not a state-changing
// request), mirroring the other GET routes above.
slidesRouter.get(
  "/courses/:courseId/lessons/:lessonId/slides/current/download",
  requireAuth,
  asyncHandler(downloadCurrentHandler),
);
slidesRouter.get(
  "/courses/:courseId/lessons/:lessonId/slides/:versionId/download",
  requireAuth,
  asyncHandler(downloadHandler),
);
