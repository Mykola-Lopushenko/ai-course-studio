import type { Request, Response } from "express";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import { listSlidePlanVersions, getSlidePlanVersion } from "./slidePlans.service";
import { getActiveSlidePlanJob } from "./slidePlans.activeJob.service";
import { submitSlidePlanReviewDecision } from "./slidePlans.decisions.service";
import { approveSlidePlanVersion } from "./slidePlans.approval.service";
import { getSlidePlanRenderStatus, renderApprovedSlidePlan } from "./slidePlans.render.service";
import {
  getSlidePlanRenderDownload,
  getSlidePlanRenderPreview,
  getSlidePlanRenderPreviewSlide,
} from "./slidePlans.renderFiles.service";
import { createDevFixtureSlidePlan } from "./slidePlans.devFixture.service";

/**
 * P3B-2B.10C-A3b. Thin HTTP layer over the Slide Plan v2 services. It owns exactly three things and nothing else:
 *  - identity: the user comes from the authenticated session (requireAuth) and the workspace from
 *    getPrimaryWorkspaceId(user) - the same resolution every v1 controller uses. Neither is ever read from the
 *    request, so a client cannot name a workspace, reviewer or approver;
 *  - routing parameters: course, lesson and plan ids come from the path and are ownership-checked by the services;
 *  - passing the raw body through to the services, whose strict schemas are the single source of validation
 *    (unknown fields, identity fields, timestamps, statuses and fingerprints are all rejected there).
 * Domain errors extend HttpError and are formatted by the shared errorHandler, which also keeps stack traces and
 * database details out of responses. A4-R1 adds the render handler; there is deliberately no download, preview or
 * creation handler here (creation is the separately gated dev fixture below).
 */
function requireUserId(req: Request): string {
  if (!req.user) throw new HttpError(401, "Not authenticated");
  return req.user.id;
}

async function lessonContext(req: Request) {
  const userId = requireUserId(req);
  const workspaceId = await getPrimaryWorkspaceId(userId);
  return {
    userId,
    scope: { workspaceId, courseId: req.params.courseId, lessonId: req.params.lessonId },
  };
}

export async function list(req: Request, res: Response) {
  const { scope } = await lessonContext(req);
  res.json(await listSlidePlanVersions(scope));
}

/** A4-M1-D2: read-only recovery of the lesson's active slide_plan job (`{ job }`, `job` null when there is none). */
export async function activeJob(req: Request, res: Response) {
  const { scope } = await lessonContext(req);
  res.json(await getActiveSlidePlanJob(scope));
}

export async function get(req: Request, res: Response) {
  const { scope } = await lessonContext(req);
  res.json(await getSlidePlanVersion(scope, req.params.planId));
}

/** 201 when a new decision was recorded, 200 for an idempotent replay of an already recorded request. */
export async function decide(req: Request, res: Response) {
  const { userId, scope } = await lessonContext(req);
  const out = await submitSlidePlanReviewDecision(
    { ...scope, reviewerId: userId },
    req.params.planId,
    req.body ?? {},
  );
  res.status(out.replayed ? 200 : 201).json(out);
}

export async function approve(req: Request, res: Response) {
  const { userId, scope } = await lessonContext(req);
  res.json(
    await approveSlidePlanVersion(
      { ...scope, approverId: userId },
      req.params.planId,
      req.body ?? {},
    ),
  );
}

/**
 * A4-R1. Renders the approved plan named in the path. The request body is validated (strict, empty) by the service, so
 * a client cannot supply plan JSON, a status, a fingerprint, a path or an identity. 201 when a new render was
 * persisted, 200 when an existing verified render was returned. Metadata only: no storage key and no file bytes.
 */
export async function render(req: Request, res: Response) {
  const { userId, scope } = await lessonContext(req);
  const out = await renderApprovedSlidePlan(
    { ...scope, userId },
    req.params.planId,
    req.body ?? {},
  );
  res.status(out.reused ? 200 : 201).json(out);
}

/** A4-R2. Render status and history for one plan (metadata only). */
export async function renderStatus(req: Request, res: Response) {
  const { userId, scope } = await lessonContext(req);
  res.json(await getSlidePlanRenderStatus({ ...scope, userId }, req.params.planId));
}

/** A4-R2. The exact persisted PPTX of a render, integrity-verified, as an attachment. Authenticated; no storage key. */
export async function downloadRender(req: Request, res: Response) {
  const { userId, scope } = await lessonContext(req);
  const file = await getSlidePlanRenderDownload(
    { ...scope, userId },
    req.params.planId,
    req.params.renderId,
  );
  res.setHeader("Content-Type", file.mimeType);
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.setHeader("Content-Length", String(file.size));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(file.bytes);
}

/** A4-R2. Slide list for the render's preview (images are generated from the persisted PPTX on first use). */
export async function renderPreview(req: Request, res: Response) {
  const { userId, scope } = await lessonContext(req);
  res.json(
    await getSlidePlanRenderPreview({ ...scope, userId }, req.params.planId, req.params.renderId),
  );
}

/** A4-R2. One slide image. The index is validated; it is never used to build a path. */
export async function renderPreviewSlide(req: Request, res: Response) {
  const { userId, scope } = await lessonContext(req);
  if (!/^[1-9]\d{0,3}$/.test(req.params.index)) throw new HttpError(400, "Invalid slide index");
  const png = await getSlidePlanRenderPreviewSlide(
    { ...scope, userId },
    req.params.planId,
    req.params.renderId,
    Number(req.params.index),
  );
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Content-Length", String(png.length));
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(png);
}

/** DEV ONLY (mounted behind the dev-fixtures gate). Takes no body fields; the plan is built from the approved script. */
export async function createDevFixture(req: Request, res: Response) {
  const { userId, scope } = await lessonContext(req);
  res.status(201).json(await createDevFixtureSlidePlan({ ...scope, userId }, req.body ?? {}));
}
