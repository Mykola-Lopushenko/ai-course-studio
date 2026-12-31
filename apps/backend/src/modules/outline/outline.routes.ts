import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import {
  list,
  get,
  current,
  approveHandler,
  waiveHandler,
  restoreHandler,
  qualityWarningsHandler,
  editModuleHandler,
  addModuleHandler,
  deleteModuleHandler,
  reorderModulesHandler,
  moduleReviewHandler,
  moduleImpactHandler,
  editLessonHandler,
  addLessonHandler,
  deleteLessonHandler,
  reorderLessonsHandler,
  lessonReviewHandler,
  lessonImpactHandler,
  editTopicHandler,
  addTopicHandler,
  deleteTopicHandler,
  reorderTopicsHandler,
} from "./outline.controller";

export const outlineRouter = Router();

// requireAuth is applied per-route, not via a blanket router.use() - see
// sources.routes.ts's comment for why: this router is mounted at the bare
// "/api" prefix, and a blanket router.use(requireAuth) would 401 an
// unrelated unmatched path (e.g. GET /api/does-not-exist) instead of
// letting it fall through to the shared 404 handler.
//
// No POST/start route here - generating an outline (whole-course or
// targeted module/lesson regeneration) goes through the existing generic
// generation-quote/generation-job endpoints (POST
// /api/generation/courses/:courseId/quotes and .../jobs with stage:
// "outline" / "outline_module" / "outline_lesson"), exactly like research
// and strategy. "/current" is registered before "/:versionId" so it isn't
// swallowed as a version id.

outlineRouter.get("/courses/:courseId/outline-versions", requireAuth, asyncHandler(list));
outlineRouter.get("/courses/:courseId/outline-versions/current", requireAuth, asyncHandler(current));
outlineRouter.get("/courses/:courseId/outline-versions/:versionId", requireAuth, asyncHandler(get));
outlineRouter.get(
  "/courses/:courseId/outline-versions/:versionId/quality-warnings",
  requireAuth,
  asyncHandler(qualityWarningsHandler),
);
// Task 5: approve/waive, mirroring strategy-versions' own approve/waive
// routes exactly - needed now because Script generation requires an
// APPROVED (or WAIVED) outline (see isScriptGenerationReady). Task 10: now
// also writes an Approval record (see outline.controller.ts).
outlineRouter.post(
  "/courses/:courseId/outline-versions/:versionId/approve",
  requireAuth,
  csrfProtection,
  asyncHandler(approveHandler),
);
outlineRouter.post(
  "/courses/:courseId/outline-versions/:versionId/waive",
  requireAuth,
  csrfProtection,
  asyncHandler(waiveHandler),
);
// Task 10 (Outline Workspace), decision 11/15: restore, mirroring
// scripts.routes.ts's own .../:versionId/restore convention exactly.
outlineRouter.post(
  "/courses/:courseId/outline-versions/:versionId/restore",
  requireAuth,
  csrfProtection,
  asyncHandler(restoreHandler),
);

// Task 10 (Outline Workspace), decision 15: module CRUD/reorder/review -
// always operate on the course's current editable draft (forking one from
// the approved version if needed - see outline.service.ts's
// resolveDraftForEditing). Consumes no AI credits (decision 5); never
// touches the generation/quote/job pipeline.
outlineRouter.post(
  "/courses/:courseId/outline/modules",
  requireAuth,
  csrfProtection,
  asyncHandler(addModuleHandler),
);
outlineRouter.patch(
  "/courses/:courseId/outline/modules/:moduleId",
  requireAuth,
  csrfProtection,
  asyncHandler(editModuleHandler),
);
outlineRouter.delete(
  "/courses/:courseId/outline/modules/:moduleId",
  requireAuth,
  csrfProtection,
  asyncHandler(deleteModuleHandler),
);
outlineRouter.post(
  "/courses/:courseId/outline/modules/reorder",
  requireAuth,
  csrfProtection,
  asyncHandler(reorderModulesHandler),
);
outlineRouter.post(
  "/courses/:courseId/outline/modules/:moduleId/review",
  requireAuth,
  csrfProtection,
  asyncHandler(moduleReviewHandler),
);
outlineRouter.get(
  "/courses/:courseId/outline/modules/:moduleId/impact",
  requireAuth,
  asyncHandler(moduleImpactHandler),
);

// Lesson CRUD/reorder/review - same pattern, one level down.
outlineRouter.post(
  "/courses/:courseId/outline/modules/:moduleId/lessons",
  requireAuth,
  csrfProtection,
  asyncHandler(addLessonHandler),
);
outlineRouter.patch(
  "/courses/:courseId/outline/lessons/:lessonId",
  requireAuth,
  csrfProtection,
  asyncHandler(editLessonHandler),
);
outlineRouter.delete(
  "/courses/:courseId/outline/lessons/:lessonId",
  requireAuth,
  csrfProtection,
  asyncHandler(deleteLessonHandler),
);
outlineRouter.post(
  "/courses/:courseId/outline/modules/:moduleId/lessons/reorder",
  requireAuth,
  csrfProtection,
  asyncHandler(reorderLessonsHandler),
);
outlineRouter.post(
  "/courses/:courseId/outline/lessons/:lessonId/review",
  requireAuth,
  csrfProtection,
  asyncHandler(lessonReviewHandler),
);
outlineRouter.get(
  "/courses/:courseId/outline/lessons/:lessonId/impact",
  requireAuth,
  asyncHandler(lessonImpactHandler),
);

// Topic CRUD/reorder - manual-only (decision 8: no AI regeneration for
// topics in this task).
outlineRouter.post(
  "/courses/:courseId/outline/lessons/:lessonId/topics",
  requireAuth,
  csrfProtection,
  asyncHandler(addTopicHandler),
);
outlineRouter.patch(
  "/courses/:courseId/outline/topics/:topicId",
  requireAuth,
  csrfProtection,
  asyncHandler(editTopicHandler),
);
outlineRouter.delete(
  "/courses/:courseId/outline/topics/:topicId",
  requireAuth,
  csrfProtection,
  asyncHandler(deleteTopicHandler),
);
outlineRouter.post(
  "/courses/:courseId/outline/lessons/:lessonId/topics/reorder",
  requireAuth,
  csrfProtection,
  asyncHandler(reorderTopicsHandler),
);
