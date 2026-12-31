import type { Artifact, PrismaClient, SourceMaterial as PrismaSourceMaterial } from "@prisma/client";
import { createHash } from "node:crypto";
import type { AddSourceLinkInput, AddSourceNoteInput, SourceMaterial } from "@ai-course-builder/shared";
import { MAX_UPLOAD_SIZE_BYTES } from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { lockAndReadOwnedCourse, withIntakeTransaction, type IntakeTransactionRunner } from "../courses/courses.intakeLock";
import { storageAdapter } from "../../lib/storage";

/**
 * Task 3B. Server-side, content-based (not client-declared-MIME-based) file
 * type validation - checks the first bytes against a small allow-list of
 * magic-byte signatures, per the approved plan's "validate by file
 * signature/magic bytes, never trust the browser's declared MIME type"
 * requirement. Plain text has no reliable signature, so it is accepted
 * whenever the declared type is text/plain - the worst a mislabeled text
 * file can do here is be stored and later read as text, which is safe.
 */
const MAGIC_BYTES: { mimeType: string; signature: Buffer }[] = [
  { mimeType: "application/pdf", signature: Buffer.from("%PDF") },
  { mimeType: "image/png", signature: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  { mimeType: "image/jpeg", signature: Buffer.from([0xff, 0xd8, 0xff]) },
  // DOCX/PPTX are zip containers - both share the same PK signature; we
  // don't attempt to distinguish them further for Task 3B (both are on the
  // allow-list either way).
  { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", signature: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
  { mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", signature: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
];

function detectAllowedType(buffer: Buffer, declaredMimeType: string): string | null {
  if (declaredMimeType === "text/plain") return "text/plain";
  for (const candidate of MAGIC_BYTES) {
    if (buffer.subarray(0, candidate.signature.length).equals(candidate.signature)) {
      return candidate.mimeType;
    }
  }
  return null;
}

export function toWireSourceMaterial(
  row: PrismaSourceMaterial,
  artifact: Artifact | null,
): SourceMaterial {
  return {
    id: row.id,
    courseId: row.courseId,
    kind: row.kind.toLowerCase() as SourceMaterial["kind"],
    artifactId: row.artifactId,
    url: row.url,
    noteText: row.noteText,
    title: row.title,
    status: row.status.toLowerCase() as SourceMaterial["status"],
    failureReason: row.failureReason,
    // The display filename is the original name the user uploaded (stored
    // on SourceMaterial.title at creation), not the opaque StorageAdapter
    // key - see LocalFilesystemStorageAdapter, whose keys are random UUIDs
    // by design and carry no meaning of their own.
    fileName: artifact ? row.title : undefined,
    fileSize: artifact?.size ?? undefined,
    mimeType: artifact?.mimeType ?? undefined,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listSourceMaterials(workspaceId: string, courseId: string): Promise<SourceMaterial[]> {
  await getOwnedCourse(workspaceId, courseId);
  const rows = await prisma.sourceMaterial.findMany({
    where: { courseId },
    include: { artifact: true },
    orderBy: { createdAt: "desc" },
  });
  return rows.map((r) => toWireSourceMaterial(r, r.artifact));
}

/**
 * UX-3C.5A.4B.2 (C2 / D6 / F7). Every SourceMaterial writer below changes the READY-source set that later quotes freeze (brief_analysis `sourceMaterialIds`, script
 * `sourceMaterialKeys`), so each one now takes the shared Course lock FIRST (courses.intakeLock.ts, the same protocol every other Course-locked writer uses) and re-reads
 * ownership AFTER it. A lock timeout is the existing 503 INTAKE_BUSY. Nothing here validates or invalidates a quote: source-set enforcement at quote-to-job time is A.4B.3.
 *
 * Archived courses: the existing contract is unchanged (these writers never rejected an archived course; the D7 archive guard for paid quotes/jobs is A.4B.3).
 * No lock is held across the file store, a file delete or any external call: storage I/O happens strictly before or after the short transaction.
 */
export type SourcesDb = IntakeTransactionRunner & Pick<PrismaClient, "artifact" | "sourceMaterial">;

/**
 * A.4B.2-Fix1 (F13). Classification is by the PHASE of the transaction, never by the error's class or code:
 *   NOT_ENTERED    - the transaction body never ran (transaction could not start, maxWait, connection failure before BEGIN): nothing was executed, so nothing can have committed.
 *   IN_BODY        - the error left the body (an ownership 404, a lock timeout, a statement failure, an expired transaction): the body never completed, COMMIT was never issued, so
 *                    the interactive transaction was aborted. Definitely NOT committed.
 *   BODY_COMPLETED - the body returned and COMMIT was issued (or was in flight): whatever error follows (a lost acknowledgement, a dropped connection, even a database-looking
 *                    error code) is AMBIGUOUS - the commit may have happened.
 */
type TxPhase = "NOT_ENTERED" | "IN_BODY" | "BODY_COMPLETED";

/** A short, non-reversible reference for logs. Raw storage keys (they carry a file extension), file names, file content and driver error text are never logged. */
function storageRef(storageKey: string): string {
  return `sha256:${createHash("sha256").update(storageKey).digest("hex").slice(0, 12)}`;
}
const errorTag = (err: unknown): string => {
  const e = err as { name?: unknown; code?: unknown } | null;
  return `${typeof e?.name === "string" ? e.name : "Error"}${typeof e?.code === "string" ? `/${e.code}` : ""}`;
};

/**
 * Upload flow, per the approved plan's decision 10 - explicitly NOT one atomic transaction spanning the filesystem and Postgres (the two are different systems with no
 * shared transaction coordinator):
 *  1. Validate (size, content-based type).
 *  2. Store the bytes via the StorageAdapter (no database lock held) - durable once this returns, under a fresh unique key (a random UUID) owned only by this request.
 *  3. In ONE short Course-locked transaction: re-read ownership, create Artifact + SourceMaterial. The created rows are RETURNED from the transaction (no post-commit read
 *     that could itself fail).
 *  4. If step 3 fails, by PHASE (TxPhase above):
 *     - NOT_ENTERED / IN_BODY (definitely not committed): delete ONLY this request's file, and only after confirming no Artifact row references that key. A cleanup failure
 *       is logged as a failure (never as success) and the original error is rethrown.
 *     - BODY_COMPLETED (the COMMIT may have happened): NEVER delete. Look the Artifact + SourceMaterial up by storageKey; if both exist the upload DID commit and is returned as
 *       a success; if not (or the lookup fails) a single absent read is NOT proof of rollback, so the file is kept and logged as an unresolved orphan candidate and the
 *       original error is rethrown.
 */
export async function addUploadSourceMaterial(
  workspaceId: string,
  courseId: string,
  input: { fileName: string; declaredMimeType: string; buffer: Buffer },
  /** Test seam: an explicit client (one database session). Production callers never pass it. */
  db: SourcesDb = prisma,
): Promise<SourceMaterial> {
  await getOwnedCourse(workspaceId, courseId);

  if (input.buffer.length === 0) {
    throw new HttpError(400, "Uploaded file is empty");
  }
  if (input.buffer.length > MAX_UPLOAD_SIZE_BYTES) {
    throw new HttpError(400, `File exceeds the ${MAX_UPLOAD_SIZE_BYTES} byte limit`);
  }
  const detectedMimeType = detectAllowedType(input.buffer, input.declaredMimeType);
  if (!detectedMimeType) {
    throw new HttpError(400, "Unsupported or unrecognized file type");
  }

  const checksum = createHash("sha256").update(input.buffer).digest("hex");

  const storageKey = await storageAdapter.put(input.buffer, input.fileName);

  // A mutable state object, not a bare `let`: TypeScript does not track assignments made inside the async transaction callback, so a `let` would stay narrowed to its
  // initial literal at the catch block (TS2367). A property of a declared object type is not narrowed by the declaration, so the catch sees the full TxPhase union.
  const state: { phase: TxPhase } = { phase: "NOT_ENTERED" };
  try {
    const created = await withIntakeTransaction(db, async (tx) => {
      state.phase = "IN_BODY";
      await lockAndReadOwnedCourse(tx, workspaceId, courseId);
      const artifact = await tx.artifact.create({
        data: {
          workspaceId,
          type: "source_upload",
          storageKey,
          size: input.buffer.length,
          mimeType: detectedMimeType,
          checksum,
          status: "active",
        },
      });
      const sourceMaterial = await tx.sourceMaterial.create({
        data: {
          courseId,
          kind: "UPLOAD",
          artifactId: artifact.id,
          title: input.fileName,
          status: "READY",
        },
      });
      state.phase = "BODY_COMPLETED";
      return { sourceMaterial, artifact };
    });
    return toWireSourceMaterial(created.sourceMaterial, created.artifact);
  } catch (err) {
    if (state.phase !== "BODY_COMPLETED") {
      await cleanUpUnreferencedUpload(db, storageKey);
      throw err;
    }
    // AMBIGUOUS: establish the outcome before touching the file.
    try {
      const artifact = await db.artifact.findFirst({ where: { storageKey } });
      const committed = artifact ? await db.sourceMaterial.findFirst({ where: { artifactId: artifact.id } }) : null;
      if (artifact && committed) return toWireSourceMaterial(committed, artifact);
    } catch {
      console.error(`[sources] upload outcome UNKNOWN (commit ambiguous, lookup failed [${errorTag(err)}]); file kept: ${storageRef(storageKey)}`);
      throw err;
    }
    console.error(`[sources] upload outcome NOT PROVEN after an ambiguous commit [${errorTag(err)}]; file kept as an unresolved orphan candidate: ${storageRef(storageKey)}`);
    throw err;
  }
}

/** Deletes the just-stored file of a request that definitely did not commit, only when no Artifact references it. Never throws; never reports a failed cleanup as success. */
async function cleanUpUnreferencedUpload(db: SourcesDb, storageKey: string): Promise<void> {
  try {
    if (await db.artifact.findFirst({ where: { storageKey } })) {
      console.error(`[sources] cleanup skipped: an Artifact row references ${storageRef(storageKey)}`);
      return;
    }
  } catch {
    console.error(`[sources] cleanup skipped (could not verify the key is unreferenced); file kept: ${storageRef(storageKey)}`);
    return;
  }
  try {
    await storageAdapter.delete(storageKey);
  } catch {
    console.error(`[sources] cleanup FAILED; orphaned upload remains after rollback: ${storageRef(storageKey)}`);
  }
}

export async function addLinkSourceMaterial(
  workspaceId: string,
  courseId: string,
  input: AddSourceLinkInput,
  db: SourcesDb = prisma,
): Promise<SourceMaterial> {
  await getOwnedCourse(workspaceId, courseId);
  const row = await withIntakeTransaction(db, async (tx) => {
    await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    return tx.sourceMaterial.create({
      data: { courseId, kind: "LINK", url: input.url, title: input.title ?? input.url, status: "READY" },
    });
  });
  return toWireSourceMaterial(row, null);
}

export async function addNoteSourceMaterial(
  workspaceId: string,
  courseId: string,
  input: AddSourceNoteInput,
  db: SourcesDb = prisma,
): Promise<SourceMaterial> {
  await getOwnedCourse(workspaceId, courseId);
  const row = await withIntakeTransaction(db, async (tx) => {
    await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    return tx.sourceMaterial.create({
      data: {
        courseId,
        kind: "NOTE",
        noteText: input.noteText,
        title: input.title ?? "Note",
        status: "READY",
      },
    });
  });
  return toWireSourceMaterial(row, null);
}

/**
 * The SourceMaterial row is deleted in a short Course-locked transaction. File and Artifact-row cleanup runs only AFTER that transaction definitely returned (an ambiguous
 * or failed transaction deletes nothing). Accepted jobs are unaffected: they freeze source ids and text/metadata summaries in their own immutable snapshot, and no code path
 * reads an uploaded source file back from storage (verified: no storageAdapter.get/getRange for source_upload artifacts). The stored file is removed only if its Artifact row
 * was removed first, so no remaining row ever points at a deleted file.
 */
export async function deleteSourceMaterial(
  workspaceId: string,
  courseId: string,
  sourceMaterialId: string,
  db: SourcesDb = prisma,
): Promise<void> {
  await getOwnedCourse(workspaceId, courseId);
  const artifact = await withIntakeTransaction(db, async (tx) => {
    await lockAndReadOwnedCourse(tx, workspaceId, courseId);
    const row = await tx.sourceMaterial.findFirst({ where: { id: sourceMaterialId, courseId } });
    if (!row) {
      throw new HttpError(404, "Source not found");
    }
    const owned = row.artifactId ? await tx.artifact.findUnique({ where: { id: row.artifactId } }) : null;
    await tx.sourceMaterial.delete({ where: { id: row.id } });
    return owned;
  });
  if (!artifact) return;
  try {
    await db.artifact.delete({ where: { id: artifact.id } });
  } catch {
    // Non-fatal: the SourceMaterial row (the user-visible record) is already gone. The file is KEPT so the surviving Artifact row never points at a deleted file.
    console.error(`[sources] failed to delete artifact row ${artifact.id}; stored file kept`);
    return;
  }
  // Another committed Artifact row sharing this key (never created by this code, but never assumed away) means the file is still needed: keep it. A failed check keeps it too.
  try {
    if (await db.artifact.findFirst({ where: { storageKey: artifact.storageKey } })) {
      console.error(`[sources] stored file kept: another Artifact row references ${storageRef(artifact.storageKey)}`);
      return;
    }
  } catch {
    console.error(`[sources] stored file kept (could not verify it is unreferenced): ${storageRef(artifact.storageKey)}`);
    return;
  }
  await storageAdapter.delete(artifact.storageKey).catch(() => {
    console.error(`[sources] failed to delete stored file for artifact ${artifact.id}`);
  });
}

/**
 * Loads the text content of a SourceMaterial for AI analysis input.
 * Task 3B deliberately does no real document parsing (PDF/DOCX text
 * extraction) - per the approved plan's "do not overbuild a document-
 * processing platform if MVP doesn't require it," an uploaded file's
 * content is represented to the mock provider as its stored metadata
 * (filename/type) rather than its extracted text. Link/note sources pass
 * their URL/note text directly, which is real content.
 */
export async function resolveSourceMaterialsForAi(
  courseId: string,
): Promise<{ id: string; kind: string; title: string | null; content: string }[]> {
  const rows = await prisma.sourceMaterial.findMany({
    where: { courseId, status: "READY" },
    include: { artifact: true },
  });
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    content:
      row.kind === "NOTE"
        ? row.noteText ?? ""
        : row.kind === "LINK"
          ? row.url ?? ""
          : `[uploaded file: ${row.title ?? "untitled"}, ${row.artifact?.mimeType ?? "unknown type"}]`,
  }));
}
