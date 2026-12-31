import { z } from "zod";

/**
 * Task 3B. Wire format is lowercase snake_case, same convention as every
 * other Prisma-enum-backed wire type in this package - the backend maps
 * to/from Prisma's SCREAMING_CASE enums at the API boundary.
 */
export const sourceMaterialKindSchema = z.enum(["upload", "link", "note"]);
export type SourceMaterialKind = z.infer<typeof sourceMaterialKindSchema>;

export const sourceMaterialStatusSchema = z.enum(["pending", "ready", "failed"]);
export type SourceMaterialStatus = z.infer<typeof sourceMaterialStatusSchema>;

export const sourceMaterialSchema = z.object({
  id: z.string(),
  courseId: z.string(),
  kind: sourceMaterialKindSchema,
  artifactId: z.string().nullable(),
  url: z.string().nullable(),
  noteText: z.string().nullable(),
  title: z.string().nullable(),
  status: sourceMaterialStatusSchema,
  failureReason: z.string().nullable(),
  // Present only for kind = "upload" - convenience fields the frontend needs
  // to render an upload row (filename/size/mime) without a second request.
  fileName: z.string().nullable().optional(),
  fileSize: z.number().int().nonnegative().nullable().optional(),
  mimeType: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type SourceMaterial = z.infer<typeof sourceMaterialSchema>;

/**
 * Server-side allow-list for uploaded source files, validated by content
 * (magic bytes), never by the client-declared MIME type alone - see
 * sources.service.ts. Kept here so the frontend can pre-filter its file
 * picker without duplicating the list, while the backend remains the
 * authoritative check.
 */
export const ALLOWED_UPLOAD_MIME_TYPES = [
  "application/pdf",
  "text/plain",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "image/png",
  "image/jpeg",
] as const;

export const MAX_UPLOAD_SIZE_BYTES = 25 * 1024 * 1024; // 25MB

export const addSourceLinkSchema = z.object({
  url: z.string().url("Enter a valid URL"),
  title: z.string().max(200).optional(),
});
export type AddSourceLinkInput = z.infer<typeof addSourceLinkSchema>;

export const addSourceNoteSchema = z.object({
  noteText: z.string().min(1, "Note text is required").max(10000),
  title: z.string().max(200).optional(),
});
export type AddSourceNoteInput = z.infer<typeof addSourceNoteSchema>;
