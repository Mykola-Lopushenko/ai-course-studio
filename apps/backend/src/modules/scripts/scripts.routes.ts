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
  deleteHandler,
} from "./scripts.controller";

export const scriptsRouter = Router();

// requireAuth is applied per-route, not via a blanket router.use() - see
// sources.routes.ts's comment for why: this router is mounted at the bare
// "/api" prefix, and a blanket router.use(requireAuth) would 401 an
// unrelated unmatched path (e.g. GET /api/does-not-exist) instead of
// letting it fall through to the shared 404 handler.
//
// No POST .../generate route here - generating a lesson script goes
// through the existing generic generation-quote/generation-job endpoints
// (stage: "script"), exactly like research/strategy/outline. "/current" is
// registered before "/:versionId" so it isn't swallowed as a version id.

scriptsRouter.get(
  "/courses/:courseId/lessons/:lessonId/scripts",
  requireAuth,
  asyncHandler(list),
);
scriptsRouter.get(
  "/courses/:courseId/lessons/:lessonId/scripts/current",
  requireAuth,
  asyncHandler(current),
);
scriptsRouter.get(
  "/courses/:courseId/lessons/:lessonId/scripts/:versionId",
  requireAuth,
  asyncHandler(get),
);
scriptsRouter.patch(
  "/courses/:courseId/lessons/:lessonId/scripts/current",
  requireAuth,
  csrfProtection,
  asyncHandler(editHandler),
);
scriptsRouter.post(
  "/courses/:courseId/lessons/:lessonId/scripts/:versionId/approve",
  requireAuth,
  csrfProtection,
  asyncHandler(approveHandler),
);
scriptsRouter.post(
  "/courses/:courseId/lessons/:lessonId/scripts/:versionId/restore",
  requireAuth,
  csrfProtection,
  asyncHandler(restoreHandler),
);
// TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 13: permanently
// deletes one eligible historical draft ScriptVersion. All eligibility
// rules (not current, not approved/waived, not the approved pointer, no
// downstream reference) are enforced in scripts.service.ts's
// deleteScriptVersion - never here, and never by the frontend alone.
scriptsRouter.delete(
  "/courses/:courseId/lessons/:lessonId/scripts/:versionId",
  requireAuth,
  csrfProtection,
  asyncHandler(deleteHandler),
);
