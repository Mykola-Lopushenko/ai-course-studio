import type { Request, Response } from "express";
import { editStrategyOptionSchema, selectStrategyOptionSchema } from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  listStrategyVersions,
  getStrategyVersion,
  editStrategyOption,
  selectStrategyOption,
  approveStrategyVersion,
  waiveStrategyVersion,
} from "./strategy.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const versions = await listStrategyVersions(workspaceId, req.params.courseId);
  res.json({ versions });
}

export async function get(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await getStrategyVersion(workspaceId, req.params.courseId, req.params.versionId);
  res.json({ version });
}

export async function editOptionHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = editStrategyOptionSchema.parse(req.body);
  const option = await editStrategyOption(
    workspaceId,
    req.params.courseId,
    req.params.versionId,
    req.params.optionId,
    input,
  );
  res.json({ option });
}

export async function selectOptionHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = selectStrategyOptionSchema.parse(req.body);
  const version = await selectStrategyOption(workspaceId, req.params.courseId, req.params.versionId, input.optionId);
  res.json({ version });
}

export async function approveHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await approveStrategyVersion(workspaceId, req.params.courseId, req.params.versionId);
  res.json({ version });
}

export async function waiveHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await waiveStrategyVersion(workspaceId, req.params.courseId, req.params.versionId);
  res.json({ version });
}
