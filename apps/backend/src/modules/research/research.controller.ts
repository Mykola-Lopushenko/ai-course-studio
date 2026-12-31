import type { Request, Response } from "express";
import { decideClaimSchema, adoptClaimsSchema } from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import { listResearchRuns, getResearchRun, decideClaim, adoptClaims } from "./research.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const runs = await listResearchRuns(workspaceId, req.params.courseId);
  res.json({ runs });
}

export async function get(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const run = await getResearchRun(workspaceId, req.params.courseId, req.params.runId);
  res.json({ run });
}

export async function decideClaimHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = decideClaimSchema.parse(req.body);
  const claim = await decideClaim(
    workspaceId,
    req.params.courseId,
    req.params.runId,
    req.params.claimId,
    input.reviewStatus,
  );
  res.json({ claim });
}

export async function adoptClaimsHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = adoptClaimsSchema.parse(req.body);
  const run = await adoptClaims(workspaceId, req.params.courseId, req.params.runId, input.claimIds);
  res.json({ run });
}
