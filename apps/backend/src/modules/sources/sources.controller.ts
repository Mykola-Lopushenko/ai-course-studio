import type { Request, Response } from "express";
import { z } from "zod";
import { addSourceLinkSchema, addSourceNoteSchema } from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  addUploadSourceMaterial,
  addLinkSourceMaterial,
  addNoteSourceMaterial,
  listSourceMaterials,
  deleteSourceMaterial,
} from "./sources.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

/**
 * MVP upload transport: base64-encoded file content inside a regular JSON
 * body, not multipart/form-data. Deliberate simplification, disclosed here
 * rather than adding a multipart-parsing dependency for Task 3B - see
 * app.ts's json() size limit, sized to accommodate this. Swapping to real
 * multipart later only touches this one request-parsing step, not
 * sources.service.ts, the StorageAdapter, or the data model.
 */
const uploadSourceSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1),
  dataBase64: z.string().min(1),
});

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const sources = await listSourceMaterials(workspaceId, req.params.courseId);
  res.json({ sources });
}

export async function upload(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = uploadSourceSchema.parse(req.body);
  let buffer: Buffer;
  try {
    buffer = Buffer.from(input.dataBase64, "base64");
  } catch {
    throw new HttpError(400, "dataBase64 is not valid base64");
  }
  const source = await addUploadSourceMaterial(workspaceId, req.params.courseId, {
    fileName: input.fileName,
    declaredMimeType: input.mimeType,
    buffer,
  });
  res.status(201).json({ source });
}

export async function addLink(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = addSourceLinkSchema.parse(req.body);
  const source = await addLinkSourceMaterial(workspaceId, req.params.courseId, input);
  res.status(201).json({ source });
}

export async function addNote(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = addSourceNoteSchema.parse(req.body);
  const source = await addNoteSourceMaterial(workspaceId, req.params.courseId, input);
  res.status(201).json({ source });
}

export async function remove(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  await deleteSourceMaterial(workspaceId, req.params.courseId, req.params.sourceId);
  res.status(204).send();
}
