import type { Request, Response } from "express";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  listVideoVersions,
  getVideoVersion,
  getCurrentVideoVersion,
  approveVideoVersion,
  getVideoDownload,
  getCurrentVideoDownload,
  RangeNotSatisfiableError,
} from "./video.service";
import { sendRangeableDownload, sendRangeNotSatisfiable } from "../../lib/http/rangeDownload";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

// TASK 15A (Video Generation Foundation): video-domain operations only -
// the generic generation routes (POST /api/generation/courses/:courseId/
// quotes and .../jobs with stage: "video") are reused for quote/start/
// status/cancel, exactly like slides.controller.ts's/voice.controller.ts's
// own doc comment on this (no duplicate video-specific job endpoints).

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const { versions, approvedVersionId } = await listVideoVersions(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
  );
  res.json({ versions, approvedVersionId });
}

export async function get(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await getVideoVersion(workspaceId, req.params.courseId, req.params.lessonId, req.params.versionId);
  res.json({ version });
}

export async function current(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await getCurrentVideoVersion(workspaceId, req.params.courseId, req.params.lessonId);
  res.json({ version });
}

// No POST /generate route here - generating a lesson video goes through
// the existing generic generation-quote/generation-job endpoints (stage:
// "video", stageInput: { lessonId }), exactly like slides/voice. See
// video.service.ts's buildVideoInputSnapshot and generation.service.ts's
// estimateCreditsForStage/resolveProviderForStage.

export async function approveHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await approveVideoVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json({ version });
}

export async function downloadHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  try {
    const download = await getVideoDownload(
      workspaceId,
      req.params.courseId,
      req.params.lessonId,
      req.params.versionId,
      req.headers.range,
    );
    sendRangeableDownload(res, download);
  } catch (err) {
    if (err instanceof RangeNotSatisfiableError) {
      sendRangeNotSatisfiable(res, err);
      return;
    }
    throw err;
  }
}

export async function downloadCurrentHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  try {
    const download = await getCurrentVideoDownload(workspaceId, req.params.courseId, req.params.lessonId, req.headers.range);
    sendRangeableDownload(res, download);
  } catch (err) {
    if (err instanceof RangeNotSatisfiableError) {
      sendRangeNotSatisfiable(res, err);
      return;
    }
    throw err;
  }
}
