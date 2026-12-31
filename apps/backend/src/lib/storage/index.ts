import path from "node:path";
import { env } from "../../config/env";
import { LocalFilesystemStorageAdapter } from "./LocalFilesystemStorageAdapter";
import type { StorageAdapter } from "./StorageAdapter";

export type { StorageAdapter } from "./StorageAdapter";

/**
 * Single process-wide instance, following the same "one concrete
 * implementation, selected here" pattern as providers/ai/registry.ts.
 * Swapping to a cloud adapter later is a new class implementing
 * StorageAdapter plus a change to this one export - nothing else in the
 * codebase references LocalFilesystemStorageAdapter directly.
 */
export const storageAdapter: StorageAdapter = new LocalFilesystemStorageAdapter(
  path.resolve(env.UPLOAD_STORAGE_DIR),
);
