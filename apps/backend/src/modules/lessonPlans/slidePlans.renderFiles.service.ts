import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { prisma } from "../../lib/prisma";
import { storageAdapter, type StorageAdapter } from "../../lib/storage";
import { RasterizationError } from "../../lib/video/rasterizationErrors";
import { HttpError } from "../../middleware/errorHandler";
import { defaultPreviewCache, type PreviewCache } from "./slidePlanPreviewCache";
import {
  artifactUsable,
  assertOwned,
  PPTX_MIME_TYPE,
  type SlidePlanRenderContext,
} from "./slidePlans.render.service";

/**
 * A4-R2. Download and visual preview of a PERSISTED Slide Plan v2 render. This module never renders, never regenerates a
 * presentation and never reads the plan's JSON to draw anything: every byte served is the stored PPTX or an image
 * rasterised from exactly those bytes (existing LibreOffice -> PDF -> PNG chain, via PreviewCache).
 *
 * AUTHORITY. The caller's workspace comes from the session. The course, lesson, plan, render and artifact must all belong
 * together and to that workspace; missing and foreign ids give identical 404s. A client never supplies a path, key or
 * checksum. Storage keys are read from the Artifact row and never leave this module.
 *
 * INTEGRITY. The stored bytes are read once, their size and sha-256 are compared with the Artifact's record, and ONLY
 * those verified bytes are returned, so what is served is exactly what was verified. A missing or corrupt file is a
 * 410 with a generic message (no keys, no paths) and the render row is left untouched: a preview or download failure
 * never invalidates the render.
 */

const MAX_PPTX_BYTES = 100 * 1024 * 1024;

export interface SlidePlanRenderFilesDeps {
  db?: typeof prisma;
  storage?: StorageAdapter;
  previewCache?: PreviewCache;
}

export interface RenderDownload {
  fileName: string;
  mimeType: string;
  size: number;
  checksum: string;
  bytes: Buffer;
}

export interface RenderPreview {
  renderId: string;
  planId: string;
  slideCount: number;
  width: number;
  height: number;
  slides: Array<{ index: number }>;
}

const GONE_MESSAGE =
  "The rendered presentation file is no longer available. Render the presentation again.";

function safeBaseName(title: string): string {
  const safe = title
    .replace(/[^a-zA-Z0-9-_ ]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 80);
  return safe || "presentation";
}

async function loadRender(
  db: typeof prisma,
  ctx: SlidePlanRenderContext,
  planId: string,
  renderId: string,
) {
  const lesson = await assertOwned(db, ctx, planId);
  const row = await db.slidePlanRender.findFirst({
    where: { id: renderId, slidePlanVersionId: planId, mode: "STRICT" },
    include: { artifact: true },
  });
  if (!row || !row.artifact || row.artifact.workspaceId !== ctx.workspaceId)
    throw new HttpError(404, "Rendered presentation not found");
  if (!artifactUsable(row.artifact, ctx.workspaceId) || row.artifact.size! > MAX_PPTX_BYTES)
    throw new HttpError(410, GONE_MESSAGE);
  const plan = await db.slidePlanVersion.findUnique({
    where: { id: planId },
    select: { planJson: true },
  });
  const slideCount = Array.isArray(plan?.planJson) ? plan.planJson.length : 0;
  return { lesson, row, artifact: row.artifact, slideCount };
}

/** Reads the stored file and returns its bytes only if size and sha-256 match the Artifact's record. */
async function readVerified(
  storage: StorageAdapter,
  artifact: { id: string; storageKey: string; size: number | null; checksum: string | null },
): Promise<Buffer> {
  try {
    const chunks: Buffer[] = [];
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of await storage.get(artifact.storageKey)) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buf.length;
      if (size > MAX_PPTX_BYTES) throw new Error("file too large");
      hash.update(buf);
      chunks.push(buf);
    }
    if (size !== artifact.size || hash.digest("hex") !== artifact.checksum)
      throw new Error("integrity mismatch");
    return Buffer.concat(chunks);
  } catch (e) {
    console.error(
      `[slide-plan-render-files] artifact ${artifact.id} unavailable: ${(e as Error).message}`,
    );
    throw new HttpError(410, GONE_MESSAGE);
  }
}

/** The exact persisted PPTX of one render, verified. */
export async function getSlidePlanRenderDownload(
  ctx: SlidePlanRenderContext,
  planId: string,
  renderId: string,
  deps: SlidePlanRenderFilesDeps = {},
): Promise<RenderDownload> {
  const db = deps.db ?? prisma;
  const storage = deps.storage ?? storageAdapter;
  const { lesson, artifact } = await loadRender(db, ctx, planId, renderId);
  const bytes = await readVerified(storage, artifact);
  return {
    fileName: `${safeBaseName(lesson.title)}-slides.pptx`,
    mimeType: PPTX_MIME_TYPE,
    size: bytes.length,
    checksum: artifact.checksum as string,
    bytes,
  };
}

function previewFailure(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof RasterizationError) {
    console.error(`[slide-plan-preview] rasterisation failed: ${e.code} ${e.diagnostics ?? ""}`);
    if (e.code === "missing_libreoffice" || e.code === "missing_poppler")
      return new HttpError(503, "Slide previews are not available on this server right now.");
    return new HttpError(
      500,
      "The slide preview could not be generated. The presentation file is unaffected.",
    );
  }
  console.error(`[slide-plan-preview] preview failed: ${(e as Error).message}`);
  return new HttpError(
    500,
    "The slide preview could not be generated. The presentation file is unaffected.",
  );
}

async function ensurePreview(
  ctx: SlidePlanRenderContext,
  planId: string,
  renderId: string,
  deps: SlidePlanRenderFilesDeps,
) {
  const db = deps.db ?? prisma;
  const storage = deps.storage ?? storageAdapter;
  const cache = deps.previewCache ?? defaultPreviewCache;
  const { artifact, slideCount } = await loadRender(db, ctx, planId, renderId);
  if (slideCount < 1)
    throw new HttpError(
      500,
      "The slide preview could not be generated. The presentation file is unaffected.",
    );
  const checksum = artifact.checksum as string;
  try {
    const entry = await cache.ensure(checksum, slideCount, () => readVerified(storage, artifact));
    return entry;
  } catch (e) {
    throw previewFailure(e);
  }
}

/** Slide list for one render's preview, generating the images from the persisted PPTX on first use. */
export async function getSlidePlanRenderPreview(
  ctx: SlidePlanRenderContext,
  planId: string,
  renderId: string,
  deps: SlidePlanRenderFilesDeps = {},
): Promise<RenderPreview> {
  const entry = await ensurePreview(ctx, planId, renderId, deps);
  return {
    renderId,
    planId,
    slideCount: entry.slideCount,
    width: entry.width,
    height: entry.height,
    slides: Array.from({ length: entry.slideCount }, (_, i) => ({ index: i + 1 })),
  };
}

/** PNG bytes of one slide (1-based index) of a render's preview. */
export async function getSlidePlanRenderPreviewSlide(
  ctx: SlidePlanRenderContext,
  planId: string,
  renderId: string,
  index: number,
  deps: SlidePlanRenderFilesDeps = {},
): Promise<Buffer> {
  const entry = await ensurePreview(ctx, planId, renderId, deps);
  if (!Number.isInteger(index) || index < 1 || index > entry.slideCount)
    throw new HttpError(404, "Slide not found");
  try {
    return await readFile(entry.slidePath(index));
  } catch (e) {
    throw previewFailure(e);
  }
}
