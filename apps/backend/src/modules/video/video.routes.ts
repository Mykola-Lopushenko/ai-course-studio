import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import {
  list,
  get,
  current,
  approveHandler,
  downloadHandler,
  downloadCurrentHandler,
} from "./video.controller";

export const videoRouter = Router();

// requireAuth applied per-route, same reasoning as slides.routes.ts's/
// voice.routes.ts's own comment (mounted at the bare "/api" prefix). No
// POST .../generate route here - generating lesson video goes through the
// existing generic generation-quote/generation-job endpoints (stage:
// "video"), exactly like slides/voice. "/current" is registered before
// "/:versionId" so it isn't swallowed as a version id.

videoRouter.get(
  "/courses/:courseId/lessons/:lessonId/video",
  requireAuth,
  asyncHandler(list),
);
videoRouter.get(
  "/courses/:courseId/lessons/:lessonId/video/current",
  requireAuth,
  asyncHandler(current),
);
videoRouter.get(
  "/courses/:courseId/lessons/:lessonId/video/:versionId",
  requireAuth,
  asyncHandler(get),
);
videoRouter.post(
  "/courses/:courseId/lessons/:lessonId/video/:versionId/approve",
  requireAuth,
  csrfProtection,
  asyncHandler(approveHandler),
);

// Downloads are a plain authenticated GET (no CSRF token), mirroring
// slides.routes.ts's/voice.routes.ts's own download routes.
videoRouter.get(
  "/courses/:courseId/lessons/:lessonId/video/current/download",
  requireAuth,
  asyncHandler(downloadCurrentHandler),
);
videoRouter.get(
  "/courses/:courseId/lessons/:lessonId/video/:versionId/download",
  requireAuth,
  asyncHandler(downloadHandler),
);
