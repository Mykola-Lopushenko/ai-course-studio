import { Router, type NextFunction, type Request, type Response } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import { notFoundHandler } from "../../middleware/notFound";
import {
  list,
  activeJob,
  get,
  decide,
  approve,
  render,
  renderStatus,
  downloadRender,
  renderPreview,
  renderPreviewSlide,
  createDevFixture,
} from "./slidePlans.controller";
import { isDevFixturesEnabled } from "./slidePlanSourcePolicy";

export const slidePlansRouter = Router();

// requireAuth is applied per-route, not via a blanket router.use() - see slides.routes.ts for why (this router is
// mounted at the bare "/api" prefix and must let unmatched paths fall through to the shared 404 handler).
//
// P3B-2B.10C-A3b: read, review-decision and approval.
//
// A4-R1: ONE render route (approved, current plans only; the service enforces everything).
// A4-R2: render status (GET), PPTX download and slide preview (all GET, authenticated, ownership-checked per render).
//
// P3B-2B.10C-A3c: the ONE creation route below is a DEVELOPMENT-ONLY fixture (a deterministic MOCK deck built from the
// lesson's approved script). It exists only when the runtime is not production AND SLIDE_PLAN_DEV_FIXTURES=true;
// otherwise this gate answers with exactly the shared 404 an unmatched route gets, BEFORE authentication, so it
// discloses nothing. It is evaluated per request so production can never expose it, even if the flag is set by mistake.
const devFixtureGate = (req: Request, res: Response, next: NextFunction) =>
  isDevFixturesEnabled() ? next() : notFoundHandler(req, res);
const base = "/courses/:courseId/lessons/:lessonId/slide-plans";

slidePlansRouter.get(base, requireAuth, asyncHandler(list));
// A4-M1-D2: registered BEFORE `/:planId` so the literal segment is never captured as a plan id. Read-only; GET needs no CSRF.
slidePlansRouter.get(`${base}/active-job`, requireAuth, asyncHandler(activeJob));
slidePlansRouter.get(`${base}/:planId`, requireAuth, asyncHandler(get));
slidePlansRouter.post(
  `${base}/:planId/decisions`,
  requireAuth,
  csrfProtection,
  asyncHandler(decide),
);
slidePlansRouter.post(
  `${base}/:planId/approve`,
  requireAuth,
  csrfProtection,
  asyncHandler(approve),
);
slidePlansRouter.post(`${base}/:planId/render`, requireAuth, csrfProtection, asyncHandler(render));
slidePlansRouter.get(`${base}/:planId/render`, requireAuth, asyncHandler(renderStatus));
slidePlansRouter.get(
  `${base}/:planId/renders/:renderId/download`,
  requireAuth,
  asyncHandler(downloadRender),
);
slidePlansRouter.get(
  `${base}/:planId/renders/:renderId/preview`,
  requireAuth,
  asyncHandler(renderPreview),
);
slidePlansRouter.get(
  `${base}/:planId/renders/:renderId/preview/slides/:index`,
  requireAuth,
  asyncHandler(renderPreviewSlide),
);
slidePlansRouter.post(
  base,
  devFixtureGate,
  requireAuth,
  csrfProtection,
  asyncHandler(createDevFixture),
);
