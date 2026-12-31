import type { Request, Response } from "express";
import { editScriptInputSchema } from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  listScriptVersions,
  getScriptVersion,
  getCurrentScript,
  editScriptVersion,
  approveScriptVersion,
  restoreScriptVersion,
  deleteScriptVersion,
} from "./scripts.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const { versions, approvedVersionId } = await listScriptVersions(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
  );
  res.json({ versions, approvedVersionId });
}

export async function get(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await getScriptVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json({ version });
}

export async function current(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const script = await getCurrentScript(workspaceId, req.params.courseId, req.params.lessonId);
  res.json({ script });
}

// No POST/generate route here - generating a script goes through the
// existing generic generation-quote/generation-job endpoints (POST
// /api/generation/courses/:courseId/quotes and .../jobs with stage:
// "script", stageInput: { lessonId, instructions? }), exactly like
// research/strategy/outline. See scripts.service.ts's
// buildScriptInputSnapshot and generation.service.ts's
// estimateCreditsForStage.

export async function editHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = editScriptInputSchema.parse(req.body);
  const version = await editScriptVersion(workspaceId, req.params.courseId, req.params.lessonId, input);
  res.json({ version });
}

export async function approveHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await approveScriptVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json({ version });
}

export async function restoreHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await restoreScriptVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json({ version });
}

// TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 13: the smallest
// appropriate response shape for a successful delete - just the id, which
// is all a frontend needs to drop the row and re-trigger its existing
// React Query list invalidation (same `{ ...": ...}` + invalidate pattern
// useDeleteOutlineTopic already uses one stage up the pipeline).
export async function deleteHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const result = await deleteScriptVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json(result);
}
