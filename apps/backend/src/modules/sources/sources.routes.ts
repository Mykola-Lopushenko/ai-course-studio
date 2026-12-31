import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import { list, upload, addLink, addNote, remove } from "./sources.controller";

export const sourcesRouter = Router();

// requireAuth is applied per-route (not via a blanket router.use()) because
// this router is mounted at the bare "/api" prefix in app.ts (its own
// routes already start with "/courses/:courseId/...", so there is no
// narrower prefix like "/api/generation" to mount it under instead). A
// blanket router.use(requireAuth) would run on every request under "/api"
// that reaches this router - including ones matching no route at all, like
// GET /api/does-not-exist - rejecting them with 401 before Express ever
// gets a chance to fall through to the shared 404 handler. Per-route
// middleware only runs once Express has already matched that route's exact
// method+path, so a request matching nothing here now correctly falls
// through instead.

sourcesRouter.get("/courses/:courseId/sources", requireAuth, asyncHandler(list));
sourcesRouter.post("/courses/:courseId/sources/upload", requireAuth, csrfProtection, asyncHandler(upload));
sourcesRouter.post("/courses/:courseId/sources/link", requireAuth, csrfProtection, asyncHandler(addLink));
sourcesRouter.post("/courses/:courseId/sources/note", requireAuth, csrfProtection, asyncHandler(addNote));
sourcesRouter.delete("/courses/:courseId/sources/:sourceId", requireAuth, csrfProtection, asyncHandler(remove));
