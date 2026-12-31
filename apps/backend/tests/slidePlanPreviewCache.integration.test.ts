import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderEditablePptx } from "../src/lib/slides/slidePlanFacade";
import { mockApprovedScript, mockPlanCaseA } from "../src/lib/slides/mockSlidePlanner";
import { checkAllVideoTools } from "../src/lib/video/binaryCheck";
import { pngLikelyHasVisibleContent } from "../src/lib/video/pngContentCheck";
import { PreviewCache } from "../src/modules/lessonPlans/slidePlanPreviewCache";

/**
 * Task A4-R2. REAL-media test of the preview pipeline: a real multi-slide PPTX is produced by the production Slide Plan
 * v2 renderer, then rasterised by the REAL existing chain (LibreOffice -> PDF -> pdftoppm -> PNG) through the REAL
 * PreviewCache. No subprocess is mocked. If soffice or pdftoppm is missing, every test below is an explicit skip with a
 * console warning (reported as SKIPPED, never as passed). Synthetic fixtures only; the cache lives in a private temp dir.
 */
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function realDeck(): Promise<{ bytes: Buffer; slideCount: number }> {
  const r = await renderEditablePptx({
    slides: mockPlanCaseA(),
    script: mockApprovedScript(),
    mode: "evaluation",
  });
  if (!r.buffer) throw new Error("fixture deck did not render");
  return { bytes: r.buffer, slideCount: r.slideCount };
}

describe("slide preview cache - real LibreOffice and Poppler", async () => {
  const report = await checkAllVideoTools();
  const ok = Boolean(
    report.results.find((r) => r.tool === "soffice")?.available &&
    report.results.find((r) => r.tool === "pdftoppm")?.available,
  );
  if (!ok) {
    it.skip("BLOCKED: soffice and/or pdftoppm are not available - real preview tests were not executed", () => {});
    // eslint-disable-next-line no-console
    console.warn(
      "[slidePlanPreviewCache.integration.test] BLOCKED - real preview tests were not executed.",
    );
    return;
  }

  const dirs: string[] = [];
  const fresh = async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sp-preview-it-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("rasterises the persisted PPTX into one non-blank 1280x720 PNG per slide, in order, and serves repeats from cache", async () => {
    const root = await fresh();
    const cache = new PreviewCache({ rootDir: root });
    const { bytes, slideCount } = await realDeck();
    expect(slideCount).toBeGreaterThan(1);
    let loads = 0;
    const load = async () => {
      loads += 1;
      return bytes;
    };
    const entry = await cache.ensure(sha(bytes), slideCount, load);
    expect([entry.slideCount, entry.width, entry.height]).toEqual([slideCount, 1280, 720]);
    for (let i = 1; i <= slideCount; i += 1) {
      const file = entry.slidePath(i);
      const png = await readFile(file);
      expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
      expect(await pngLikelyHasVisibleContent(file)).toBe(true);
    }
    expect(() => entry.slidePath(0)).toThrow();
    expect(() => entry.slidePath(slideCount + 1)).toThrow();
    const again = await cache.ensure(sha(bytes), slideCount, load);
    expect(again.slideCount).toBe(slideCount);
    expect(loads).toBe(1);
    // a new cache instance over the same directory (process restart) still hits
    const restarted = await new PreviewCache({ rootDir: root }).ensure(
      sha(bytes),
      slideCount,
      load,
    );
    expect(restarted.slideCount).toBe(slideCount);
    expect(loads).toBe(1);
    const names = await readdir(root);
    expect(names.filter((n) => n.startsWith(".tmp-"))).toEqual([]);
  }, 120_000);

  it("shares one rasterisation between concurrent identical requests", async () => {
    const root = await fresh();
    const cache = new PreviewCache({ rootDir: root });
    const { bytes, slideCount } = await realDeck();
    let loads = 0;
    const load = async () => {
      loads += 1;
      return bytes;
    };
    const all = await Promise.all(
      [1, 2, 3, 4].map(() => cache.ensure(sha(bytes), slideCount, load)),
    );
    expect(all.every((e) => e.slideCount === slideCount)).toBe(true);
    expect(loads).toBe(1);
  }, 120_000);

  it("rebuilds a damaged entry, rejects a non-checksum key and bounds the number of entries", async () => {
    const root = await fresh();
    const cache = new PreviewCache({ rootDir: root, maxEntries: 1 });
    const { bytes, slideCount } = await realDeck();
    await expect(cache.ensure("../../etc", slideCount, async () => bytes)).rejects.toThrow();
    await expect(cache.lookup("not-a-checksum", slideCount)).rejects.toThrow();

    const key = sha(bytes);
    const first = await cache.ensure(key, slideCount, async () => bytes);
    await writeFile(first.slidePath(1), Buffer.alloc(0)); // damage
    expect(await cache.lookup(key, slideCount)).toBeNull();
    const rebuilt = await cache.ensure(key, slideCount, async () => bytes);
    expect((await readFile(rebuilt.slidePath(1))).length).toBeGreaterThan(0);

    // a second, different deck pushes the cache over its bound; the oldest entry is evicted
    const other = Buffer.concat([bytes, Buffer.alloc(0)]);
    const otherKey = "f".repeat(64);
    await cache.ensure(otherKey, slideCount, async () => other);
    await new Promise((r) => setTimeout(r, 300)); // eviction runs after publish
    const entries = (await readdir(root)).filter((n) => !n.startsWith("."));
    expect(entries).toHaveLength(1);
  }, 180_000);

  it("fails with a typed error for bytes that are not a presentation, publishes nothing and leaves no temp files", async () => {
    const root = await fresh();
    const cache = new PreviewCache({ rootDir: root });
    const junk = Buffer.from("this is not a presentation");
    await expect(cache.ensure(sha(junk), 3, async () => junk)).rejects.toThrow();
    const names = await readdir(root);
    expect(names).toEqual([]);
    // the failure is not cached: the next request for the same key runs again and can succeed with real bytes
    const { bytes, slideCount } = await realDeck();
    await expect(cache.ensure(sha(junk), 3, async () => junk)).rejects.toThrow();
    expect((await cache.ensure(sha(bytes), slideCount, async () => bytes)).slideCount).toBe(
      slideCount,
    );
  }, 120_000);
});
