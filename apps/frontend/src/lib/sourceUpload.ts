import { ALLOWED_UPLOAD_MIME_TYPES, MAX_UPLOAD_SIZE_BYTES } from "@ai-course-builder/shared";

/**
 * Client-side pre-checks for a source upload. They only spare the user a pointless upload: the server stays
 * authoritative (it validates size, emptiness and the file's magic bytes and may still refuse a file this accepts).
 *
 * A file is rejected here only when it is DEFINITIVELY invalid: over the shared size limit, empty, a file name the
 * endpoint cannot accept, or a browser-declared type that is present, specific and not on the shared allow-list. An
 * empty or generic (`application/octet-stream`) declared type is ambiguous, not invalid - browsers commonly report no
 * type for .docx / .txt files - so it is resolved from the file extension, and an unknown extension is left to the server.
 */

/** Shared upload constants, re-exported so the UI and its tests read one source. */
export { MAX_UPLOAD_SIZE_BYTES };
export const SUPPORTED_UPLOAD_MIME_TYPES: readonly string[] = ALLOWED_UPLOAD_MIME_TYPES;

/** The endpoint's file-name limit (`uploadSourceSchema.fileName`, max 255). */
export const MAX_UPLOAD_FILE_NAME_LENGTH = 255;

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

/** For the file picker's `accept`: extensions first (reliable across browsers) plus the shared MIME types. */
export const UPLOAD_ACCEPT = [...Object.keys(MIME_BY_EXTENSION).map((extension) => `.${extension}`), ...SUPPORTED_UPLOAD_MIME_TYPES].join(",");

/** User-facing summary of what can be uploaded (kept in step with the extension list above). */
export const SUPPORTED_FORMATS_TEXT = "PDF, DOCX, PPTX, TXT, PNG or JPEG";
export const MAX_UPLOAD_SIZE_TEXT = `${MAX_UPLOAD_SIZE_BYTES / (1024 * 1024)} MB`;

export function formatBytes(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function extensionOf(fileName: string): string | null {
  const dot = fileName.lastIndexOf(".");
  return dot === -1 || dot === fileName.length - 1 ? null : fileName.slice(dot + 1).toLowerCase();
}

export type UploadCheck = { ok: true; mimeType: string } | { ok: false; message: string };

/** Accepts or definitively rejects a picked file; on success returns the MIME type to send with it. */
export function checkUploadFile(file: { name: string; size: number; type: string }): UploadCheck {
  if (file.size === 0) {
    return { ok: false, message: `"${file.name}" is empty. Choose a file that has content.` };
  }
  if (file.size > MAX_UPLOAD_SIZE_BYTES) {
    return {
      ok: false,
      message: `"${file.name}" is ${formatBytes(file.size)}. Files can be up to ${MAX_UPLOAD_SIZE_TEXT}.`,
    };
  }
  if (file.name.length > MAX_UPLOAD_FILE_NAME_LENGTH) {
    return { ok: false, message: `That file name is too long. Rename it to ${MAX_UPLOAD_FILE_NAME_LENGTH} characters or fewer.` };
  }

  const declared = file.type.trim().toLowerCase();
  const ambiguous = declared === "" || declared === "application/octet-stream";
  if (!ambiguous) {
    if (SUPPORTED_UPLOAD_MIME_TYPES.includes(declared)) return { ok: true, mimeType: declared };
    return {
      ok: false,
      message: `"${file.name}" isn't a supported file type. Upload a ${SUPPORTED_FORMATS_TEXT} file.`,
    };
  }

  // Ambiguous declared type: resolve it from the extension. An unknown extension is not "definitively invalid" (the server
  // checks the content), so it is sent with the generic type and the server decides.
  const extension = extensionOf(file.name);
  const fromExtension = extension ? MIME_BY_EXTENSION[extension] : undefined;
  return { ok: true, mimeType: fromExtension ?? "application/octet-stream" };
}
