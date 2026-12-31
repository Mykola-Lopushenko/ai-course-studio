import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { rasterizePptx, type RasterizationResult } from "../../lib/video/rasterizePptx";
import { withTempWorkspace, type VideoWorkspace } from "../../lib/video/tempWorkspace";

/**
 * A4-R2. Bounded on-disk cache of slide preview images derived from ONE persisted PPTX.
 *
 * The images are a pure function of the PPTX bytes, so entries are keyed by the artifact's sha-256 (plus the image size).
 * Nothing about a user, workspace, plan or path is in a key, and a key is validated as 64 hex characters before any path
 * is built from it. The cache holds no authority: callers authorise a render first and only then ask for its images.
 *
 *  - Not public: it lives under the OS temp directory (or SLIDE_PLAN_PREVIEW_CACHE_DIR), is never served statically, and
 *    images are returned only through the authenticated preview route by explicit slide index.
 *  - Atomic: an entry is built in a private `.tmp-*` directory and published with one rename, so a reader never sees a
 *    partial entry. A lost rename race keeps the winner's entry.
 *  - Concurrent identical requests share one rasterisation (in-process single flight); at most MAX_CONCURRENT_BUILDS run.
 *  - Bounded: after each publish the oldest entries beyond MAX_ENTRIES are removed, as are stale `.tmp-*` directories.
 *  - Disposable: deleting the directory loses nothing; the next request rebuilds from the persisted PPTX.
 * It never writes to the database or to the StorageAdapter, and never regenerates a presentation.
 */

export const PREVIEW_WIDTH_PX = 1280;
export const PREVIEW_HEIGHT_PX = 720;
const MANIFEST = "manifest.json";
const KEY_RE = /^[0-9a-f]{64}$/;
const MAX_ENTRIES = 40;
const MAX_CONCURRENT_BUILDS = 2;
const STALE_TMP_MS = 60 * 60 * 1000;
const LIBREOFFICE_TIMEOUT_MS = 90_000;
const POPPLER_TIMEOUT_MS = 60_000;

export interface PreviewEntry {
  slideCount: number;
  width: number;
  height: number;
  /** Absolute path of slide `index` (1-based, validated against slideCount). Internal: never sent to a client. */
  slidePath(index: number): string;
}

export type RasterizeFn = (
  pptxPath: string,
  workspace: VideoWorkspace,
  options: {
    expectedSlideCount: number;
    targetWidthPx: number;
    targetHeightPx: number;
    libreOfficeTimeoutMs: number;
    popplerTimeoutMs: number;
  },
) => Promise<RasterizationResult>;

export interface PreviewCacheOptions {
  rootDir?: string;
  maxEntries?: number;
  rasterize?: RasterizeFn;
}

export function defaultPreviewCacheDir(): string {
  const override = process.env.SLIDE_PLAN_PREVIEW_CACHE_DIR;
  return override && override.trim()
    ? override
    : path.join(os.tmpdir(), "ai-course-builder-slide-previews");
}

export class PreviewCache {
  private readonly rootDir: string;
  private readonly maxEntries: number;
  private readonly rasterize: RasterizeFn;
  private readonly inflight = new Map<string, Promise<PreviewEntry>>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(options: PreviewCacheOptions = {}) {
    this.rootDir = options.rootDir ?? defaultPreviewCacheDir();
    this.maxEntries = options.maxEntries ?? MAX_ENTRIES;
    this.rasterize = options.rasterize ?? (rasterizePptx as RasterizeFn);
  }

  private entryDir(checksum: string): string {
    if (!KEY_RE.test(checksum)) throw new Error("invalid preview cache key");
    return path.join(this.rootDir, `${checksum}-${PREVIEW_WIDTH_PX}x${PREVIEW_HEIGHT_PX}`);
  }

  /** The cached entry for a PPTX checksum, or null. A cached entry is valid only for the expected slide count. */
  async lookup(checksum: string, expectedSlideCount: number): Promise<PreviewEntry | null> {
    return this.read(this.entryDir(checksum), expectedSlideCount);
  }

  /**
   * Returns the entry for `checksum`, building it from the PPTX bytes `loadPptx` supplies on a miss. `loadPptx` MUST
   * return bytes already verified against `checksum` (the caller owns that check; it is only invoked on a miss).
   */
  async ensure(
    checksum: string,
    expectedSlideCount: number,
    loadPptx: () => Promise<Buffer>,
  ): Promise<PreviewEntry> {
    const dir = this.entryDir(checksum);
    const key = `${dir}:${expectedSlideCount}`;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = this.ensureUncached(dir, expectedSlideCount, loadPptx).finally(() =>
      this.inflight.delete(key),
    );
    this.inflight.set(key, p);
    return p;
  }

  private async ensureUncached(
    dir: string,
    expected: number,
    loadPptx: () => Promise<Buffer>,
  ): Promise<PreviewEntry> {
    const hit = await this.read(dir, expected);
    if (hit) return hit;
    await this.acquire();
    try {
      const again = await this.read(dir, expected);
      if (again) return again;
      const bytes = await loadPptx();
      return await this.build(dir, expected, bytes);
    } finally {
      this.release();
    }
  }

  private async build(dir: string, expected: number, pptx: Buffer): Promise<PreviewEntry> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const tmp = await mkdtemp(path.join(this.rootDir, ".tmp-"));
    try {
      const result = await withTempWorkspace(async (ws) => {
        const deck = ws.resolve("deck.pptx");
        await writeFile(deck, pptx);
        const r = await this.rasterize(deck, ws, {
          expectedSlideCount: expected,
          targetWidthPx: PREVIEW_WIDTH_PX,
          targetHeightPx: PREVIEW_HEIGHT_PX,
          libreOfficeTimeoutMs: LIBREOFFICE_TIMEOUT_MS,
          popplerTimeoutMs: POPPLER_TIMEOUT_MS,
        });
        const ordered = [...r.slides].sort((a, b) => a.slideIndex - b.slideIndex);
        if (ordered.length !== expected || ordered.some((s, i) => s.slideIndex !== i + 1))
          throw new Error("rasterisation did not produce exactly the expected slides");
        for (const s of ordered)
          await copyFile(s.imagePath, path.join(tmp, `slide-${s.slideIndex}.png`));
        return ordered;
      });
      const first = result[0];
      const manifest = {
        slideCount: expected,
        width: first?.width ?? PREVIEW_WIDTH_PX,
        height: first?.height ?? PREVIEW_HEIGHT_PX,
      };
      await writeFile(path.join(tmp, MANIFEST), JSON.stringify(manifest));
      try {
        await rename(tmp, dir);
      } catch (e) {
        // Lost a publish race (or a stale entry is in the way): keep a valid existing entry, otherwise replace it.
        const winner = await this.read(dir, expected);
        if (winner) return winner;
        await rm(dir, { recursive: true, force: true });
        await rename(tmp, dir).catch(() => {
          throw e;
        });
      }
      void this.evict(dir);
      const built = await this.read(dir, expected);
      if (!built) throw new Error("preview entry vanished after publish");
      return built;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async read(dir: string, expected: number): Promise<PreviewEntry | null> {
    try {
      const m = JSON.parse(await readFile(path.join(dir, MANIFEST), "utf8")) as Record<
        string,
        unknown
      >;
      const { slideCount, width, height } = m;
      if (
        slideCount !== expected ||
        typeof width !== "number" ||
        typeof height !== "number" ||
        !Number.isInteger(slideCount) ||
        slideCount < 1
      )
        return null;
      for (let i = 1; i <= slideCount; i += 1) {
        const st = await stat(path.join(dir, `slide-${i}.png`));
        if (!st.isFile() || st.size === 0) return null;
      }
      const now = new Date();
      await utimes(dir, now, now).catch(() => undefined);
      return {
        slideCount,
        width,
        height,
        slidePath: (index: number) => {
          if (!Number.isInteger(index) || index < 1 || index > slideCount)
            throw new Error("slide index out of range");
          return path.join(dir, `slide-${index}.png`);
        },
      };
    } catch {
      return null;
    }
  }

  private async evict(keep: string): Promise<void> {
    try {
      const names = await readdir(this.rootDir);
      const entries: Array<{ full: string; mtime: number }> = [];
      for (const name of names) {
        const full = path.join(this.rootDir, name);
        const st = await stat(full).catch(() => null);
        if (!st?.isDirectory()) continue;
        if (name.startsWith(".tmp-")) {
          if (Date.now() - st.mtimeMs > STALE_TMP_MS)
            await rm(full, { recursive: true, force: true });
          continue;
        }
        entries.push({ full, mtime: st.mtimeMs });
      }
      entries.sort((a, b) => a.mtime - b.mtime);
      let excess = entries.length - this.maxEntries;
      for (const e of entries) {
        if (excess <= 0) break;
        if (e.full === keep) continue;
        await rm(e.full, { recursive: true, force: true });
        excess -= 1;
      }
    } catch (err) {
      console.error("[slide-plan-preview] cache eviction failed:", (err as Error).message);
    }
  }

  private acquire(): Promise<void> {
    if (this.running < MAX_CONCURRENT_BUILDS) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) =>
      this.waiting.push(() => {
        this.running += 1;
        resolve();
      }),
    );
  }

  private release(): void {
    this.running -= 1;
    this.waiting.shift()?.();
  }
}

export const defaultPreviewCache = new PreviewCache();
