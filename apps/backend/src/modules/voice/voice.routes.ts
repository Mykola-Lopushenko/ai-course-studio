import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import {
  capabilityHandler,
  list,
  get,
  current,
  approveHandler,
  downloadHandler,
  downloadCurrentHandler,
  previewHandler,
} from "./voice.controller";

export const voiceRouter = Router();

// requireAuth applied per-route, same reasoning as slides.routes.ts's own
// comment (mounted at the bare "/api" prefix). No POST .../generate route
// here - generating lesson audio goes through the existing generic
// generation-quote/generation-job endpoints (stage: "voice"), exactly like
// slides. "/current" and "/capabilities" are registered before
// "/:versionId" so neither is swallowed as a version id.

voiceRouter.get("/voice/capabilities", requireAuth, asyncHandler(capabilityHandler));

// Task 14E (free voice preview): no course/lesson scoping - a voice
// belongs to the provider's catalog, not to any one lesson (same
// reasoning as /voice/capabilities above). Registered before any
// "/:versionId"-shaped route elsewhere in this file for the same
// "most-specific-first" reason capabilities/current are.
voiceRouter.get("/voice/voices/:voiceId/preview", requireAuth, asyncHandler(previewHandler));

voiceRouter.get(
  "/courses/:courseId/lessons/:lessonId/audio",
  requireAuth,
  asyncHandler(list),
);
voiceRouter.get(
  "/courses/:courseId/lessons/:lessonId/audio/current",
  requireAuth,
  asyncHandler(current),
);
voiceRouter.get(
  "/courses/:courseId/lessons/:lessonId/audio/:versionId",
  requireAuth,
  asyncHandler(get),
);
voiceRouter.post(
  "/courses/:courseId/lessons/:lessonId/audio/:versionId/approve",
  requireAuth,
  csrfProtection,
  asyncHandler(approveHandler),
);

// Downloads are a plain authenticated GET (no CSRF token), mirroring
// slides.routes.ts's own download routes.
voiceRouter.get(
  "/courses/:courseId/lessons/:lessonId/audio/current/download",
  requireAuth,
  asyncHandler(downloadCurrentHandler),
);
voiceRouter.get(
  "/courses/:courseId/lessons/:lessonId/audio/:versionId/download",
  requireAuth,
  asyncHandler(downloadHandler),
);
