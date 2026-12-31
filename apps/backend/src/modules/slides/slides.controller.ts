import type { Request, Response } from "express";
import { editSlideDeckInputSchema } from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  listSlideDeckVersions,
  getSlideDeckVersion,
  getCurrentSlideDeck,
  editSlideDeckVersion,
  approveSlideDeckVersion,
  restoreSlideDeckVersion,
  renderSlideDeckVersion,
  renderCurrentSlideDeckVersion,
  getSlideDeckPptxDownload,
  getCurrentSlideDeckPptxDownload,
  type SlideDeckPptxDownload,
} from "./slides.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const { versions, approvedVersionId } = await listSlideDeckVersions(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
  );
  res.json({ versions, approvedVersionId });
}

export async function get(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await getSlideDeckVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json({ version });
}

export async function current(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const deck = await getCurrentSlideDeck(workspaceId, req.params.courseId, req.params.lessonId);
  res.json({ deck });
}

// No POST/generate route here - generating a slide deck goes through the
// existing generic generation-quote/generation-job endpoints (POST
// /api/generation/courses/:courseId/quotes and .../jobs with stage:
// "slides", stageInput: { lessonId, instructions? }), exactly like
// research/strategy/outline/scripts. See slides.service.ts's
// buildSlideDeckInputSnapshot and generation.service.ts's
// estimateCreditsForStage.

export async function editHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = editSlideDeckInputSchema.parse(req.body);
  const version = await editSlideDeckVersion(workspaceId, req.params.courseId, req.params.lessonId, input);
  res.json({ version });
}

export async function approveHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await approveSlideDeckVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json({ version });
}

export async function restoreHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await restoreSlideDeckVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json({ version });
}

export async function renderHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await renderSlideDeckVersion(workspaceId, req.params.courseId, req.params.lessonId, req.params.versionId);
  res.json({ version });
}

export async function renderCurrentHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await renderCurrentSlideDeckVersion(workspaceId, req.params.courseId, req.params.lessonId);
  res.json({ version });
}

function sendPptxDownload(res: Response, download: SlideDeckPptxDownload) {
  res.setHeader("Content-Type", download.mimeType);
  res.setHeader("Content-Disposition", `attachment; filename="${download.fileName}"`);
  if (download.size != null) {
    res.setHeader("Content-Length", String(download.size));
  }
  download.stream.on("error", () => {
    // The stream may already be mid-flight to the client by the time a
    // read error happens; errorHandler.ts can't format a response once
    // headers are sent, so just end the connection rather than throwing
    // into an already-started response.
    res.destroy();
  });
  download.stream.pipe(res);
}

export async function downloadHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const download = await getSlideDeckPptxDownload(workspaceId, req.params.courseId, req.params.lessonId, req.params.versionId);
  sendPptxDownload(res, download);
}

export async function downloadCurrentHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const download = await getCurrentSlideDeckPptxDownload(workspaceId, req.params.courseId, req.params.lessonId);
  sendPptxDownload(res, download);
}
