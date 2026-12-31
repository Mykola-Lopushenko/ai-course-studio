import type { Request, Response } from "express";
import { createGenerationQuoteInputSchema, createGenerationJobInputSchema } from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import { createGenerationQuote, createGenerationJob, getGenerationJob, cancelGenerationJob, listCourseStageJobs } from "./generation.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function createQuote(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = createGenerationQuoteInputSchema.parse(req.body);
  const quote = await createGenerationQuote(workspaceId, req.params.courseId, input.stage, input.stageInput);
  res.status(201).json({ quote });
}

export async function createJob(req: Request, res: Response) {
  const userId = requireUserId(req);
  const workspaceId = await getPrimaryWorkspaceId(userId);
  const input = createGenerationJobInputSchema.parse(req.body);
  const job = await createGenerationJob(workspaceId, userId, req.params.courseId, input);
  // 201 even on an idempotent replay of an existing job - the resource
  // being "created" from the client's point of view is the same either way,
  // and this avoids leaking whether a request was a genuine first attempt
  // or a recognized retry.
  res.status(201).json({ job });
}

export async function getJob(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const job = await getGenerationJob(workspaceId, req.params.jobId);
  res.json({ job });
}

/** GET /courses/:courseId/jobs?stage=&limit= - bounded owner-scoped recovery list (read-only). The stage is mandatory: there is no unscoped job listing. */
export async function listJobs(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const stage = typeof req.query.stage === "string" ? req.query.stage : "";
  if (stage.length < 1 || stage.length > 64) throw new HttpError(400, "A stage is required");
  const limit = typeof req.query.limit === "string" ? Number.parseInt(req.query.limit, 10) : 10;
  const quoteId = typeof req.query.quoteId === "string" && req.query.quoteId.length > 0 ? req.query.quoteId : undefined;
  if (quoteId !== undefined && quoteId.length > 128) throw new HttpError(400, "Invalid quote id");
  const jobs = await listCourseStageJobs(workspaceId, req.params.courseId, stage, Number.isFinite(limit) ? limit : 10, quoteId, requireUserId(req)); // FIX2: only the requester's own jobs - a pending operation of another user is never exposed
  res.json({ jobs });
}

export async function cancelJob(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const job = await cancelGenerationJob(workspaceId, req.params.jobId);
  res.json({ job });
}
