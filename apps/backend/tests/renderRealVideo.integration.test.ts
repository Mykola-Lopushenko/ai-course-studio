import { describe, expect, it, vi } from "vitest";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, mkdtemp, rm, mkdir, copyFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Slide, ScriptSection } from "@ai-course-builder/shared";
import { runProcess } from "../src/lib/process/processRunner";
import { checkAllVideoTools } from "../src/lib/video/binaryCheck";
import { renderRealVideo } from "../src/lib/video/renderRealVideo";
import { resolveSofficeExecutable, buildLibreOfficeArgs } from "../src/lib/video/libreOfficeConvert";
import { computeSlideTimingPlan, computeSlideWeightsFromScript } from "../src/lib/video/slideTimingPlan";
import { pptxGenJsPresentationProvider } from "../src/providers/presentation/pptxgenjsProvider";
import { storageAdapter } from "../src/lib/storage";
import { env } from "../src/config/env";

/**
 * Workspace tracking (TASK 15B.5B, full-suite isolation fix). The cleanup
 * assertion below used to scan the WHOLE system temp directory for any
 * `ai-course-builder-video-*` entry. Under a full parallel backend run
 * that is not isolated: other test files (assembleMp4.integration,
 * rasterizePptx.integration, probeAudioDuration.integration,
 * renderRealVideo.test, ...) run in other Vitest workers and create their
 * own legitimate workspaces in the same temp root, and a directory left by
 * an earlier crashed run would also match. So this wraps the REAL
 * `withTempWorkspace` (unchanged behavior, including its cleanup) purely
 * to record the root of each workspace created inside THIS file's module
 * graph (vi.mock is per test file, so other files are unaffected), letting
 * the test assert on exactly the workspace its own call created.
 */
const createdWorkspaceRoots = vi.hoisted(() => [] as string[]);
vi.mock("../src/lib/video/tempWorkspace", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/video/tempWorkspace")>("../src/lib/video/tempWorkspace");
  return {
    ...actual,
    withTempWorkspace: ((fn: Parameters<typeof actual.withTempWorkspace>[0]) =>
      actual.withTempWorkspace((workspace) => {
        createdWorkspaceRoots.push(workspace.root);
        return fn(workspace);
      })) as typeof actual.withTempWorkspace,
  };
});

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * TEMPORARY DIAGNOSTIC (TASK 15B.5B - Investigate Persistent Windows
 * LibreOffice Crash, exit code 3221226505 / 0xC0000409). Opt-in only -
 * does nothing at all unless `RENDER_DEBUG_PRESERVE_DIR` is set in the
 * environment, so this has zero effect on a normal test run and exposes
 * nothing by default. When set, copies the exact PPTX/audio fixtures
 * this test generated (BEFORE `renderRealVideo` runs, so they survive
 * even if the real conversion crashes and the normal temp workspace gets
 * cleaned up) into that directory, alongside a `repro.txt` containing the
 * EXACT `soffice` executable + argument array the real pipeline would
 * use against them (built from the SAME exported production functions -
 * `resolveSofficeExecutable`/`buildLibreOfficeArgs` - so this is never a
 * hand-reconstructed approximation of the real invocation) plus a small
 * environment-size snapshot, so a manual, outside-of-vitest reproduction
 * can be run against the identical file with the identical arguments.
 * See this task's report for exactly how to interpret each result and
 * how to remove this block afterward (delete the
 * `preserveFixturesForDiagnosis` function and its one call site below -
 * nothing else in this file depends on it).
 */
async function preserveFixturesForDiagnosis(pptxPath: string, audioPath: string): Promise<void> {
  const preserveDir = process.env.RENDER_DEBUG_PRESERVE_DIR;
  if (!preserveDir || preserveDir.trim().length === 0) return;

  await mkdir(preserveDir, { recursive: true });
  const preservedPptxPath = path.join(preserveDir, "deck.pptx");
  const preservedAudioPath = path.join(preserveDir, "narration.mp3");
  await copyFile(pptxPath, preservedPptxPath);
  await copyFile(audioPath, preservedAudioPath);

  // A throwaway profile/output dir UNDER the preserve dir (never cleaned
  // up by this diagnostic - the point is for it to still be there for a
  // manual rerun) so the printed command is directly copy-pasteable.
  const profileDir = path.join(preserveDir, "repro-profile");
  const outputDir = path.join(preserveDir, "repro-output");
  await mkdir(profileDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });

  const executable = resolveSofficeExecutable();
  const args = buildLibreOfficeArgs(preservedPptxPath, outputDir, profileDir);

  // Environment-size snapshot - a crude but concrete way to compare the
  // environment this vitest worker inherited against whatever a manual,
  // standalone `node script.js` invocation inherits. Windows' combined
  // environment block has historically been a source of fixed-buffer
  // overruns in third-party native code when it is unusually large - see
  // this task's report for why this is a candidate, not a confirmed
  // cause.
  const envEntries = Object.entries(process.env);
  const totalEnvBytes = envEntries.reduce((sum, [k, v]) => sum + k.length + (v?.length ?? 0) + 2, 0);
  const pathVar = process.env.PATH ?? process.env.Path ?? "";

  const reproLines = [
    "TASK 15B.5B diagnostic - exact soffice reproduction command",
    "",
    `executable: ${executable}`,
    `args:`,
    ...args.map((a, i) => `  [${i}] ${a}`),
    "",
    "Run manually (PowerShell/cmd), exactly as written, from any directory:",
    `  "${executable}" ${args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}`,
    "",
    "--- environment snapshot (this vitest worker process) ---",
    `env var count: ${envEntries.length}`,
    `approx total env block size (bytes): ${totalEnvBytes}`,
    `PATH length (bytes): ${pathVar.length}`,
    `PATH entry count: ${pathVar.split(path.delimiter).filter(Boolean).length}`,
  ];
  await writeFile(path.join(preserveDir, "repro.txt"), reproLines.join("\n") + "\n", "utf-8");

  // eslint-disable-next-line no-console
  console.warn(
    `[renderRealVideo.integration.test] RENDER_DEBUG_PRESERVE_DIR set - preserved fixtures and repro command at: ${preserveDir}`,
  );
}

/**
 * TASK 15B.5B (Real Video Pipeline Integration). MANDATORY real-media
 * integration test for the actual new engineering this task adds -
 * `lib/video/renderRealVideo.ts` - mirroring
 * assembleMp4.integration.test.ts/rasterizePptx.integration.test.ts's own
 * real-media discipline: a real .pptx (via the existing, unmodified
 * pptxgenjs PresentationProvider), a real synthetic narration .mp3 (via
 * real ffmpeg lavfi), real headless LibreOffice + Poppler rasterization,
 * real ffprobe audio-duration probing, and real ffmpeg assembly - no
 * subprocess mocking anywhere in this file. If any required binary is
 * unavailable, every test below reports BLOCKED (an explicit `it.skip`
 * plus a console warning) rather than a false PASS.
 *
 * This exact scenario (3 slides, a real pptxgenjs-rendered deck, a real
 * 9-second synthetic narration track, a real script-weighted timing
 * plan) was independently confirmed working end-to-end against this
 * environment's real ffmpeg 4.4.2/LibreOffice/Poppler via a standalone
 * compiled-JS harness during this task's own implementation (vitest
 * itself could not be started in that same sandbox - see this task's
 * final report) - this file is the proper, checked-in vitest version of
 * that same scenario.
 */

async function generateAudioFixture(destinationPath: string, durationSeconds: number): Promise<void> {
  await runProcess({
    executable: "ffmpeg",
    args: [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${durationSeconds}`,
      "-codec:a",
      "libmp3lame",
      destinationPath,
    ],
    timeoutMs: 30_000,
  });
}

function buildFixtureSlides(): Slide[] {
  const svId = "sv-fixture-15b5b";
  return [
    { id: "s1", order: 1, title: "Intro", subtitle: "Welcome", layout: "title", mapping: { scriptVersionId: svId, scriptSectionId: "sec-1", excerpt: "x" } },
    {
      id: "s2",
      order: 2,
      title: "Key Point",
      layout: "title_bullets",
      bullets: ["This is a somewhat longer middle section with more words in it.", "Second bullet for good measure."],
      mapping: { scriptVersionId: svId, scriptSectionId: "sec-2", excerpt: "x" },
    },
    { id: "s3", order: 3, title: "Wrap up", layout: "title", mapping: { scriptVersionId: svId, scriptSectionId: "sec-3", excerpt: "x" } },
  ];
}

function buildFixtureSections(): ScriptSection[] {
  return [
    { id: "sec-1", content: "short intro" } as ScriptSection,
    { id: "sec-2", content: "a longer middle section with considerably more words in it than the others" } as ScriptSection,
    { id: "sec-3", content: "short wrap" } as ScriptSection,
  ];
}

describe("renderRealVideo - real media integration", async () => {
  const prereqs = await checkAllVideoTools();

  if (!prereqs.allAvailable) {
    const missing = prereqs.results.filter((r) => !r.available).map((r) => r.tool);
    it.skip(`BLOCKED: required video tool(s) unavailable in this environment: ${missing.join(", ")}`, () => {});
    // eslint-disable-next-line no-console
    console.warn(
      `[renderRealVideo.integration.test] BLOCKED - missing: ${missing.join(", ")}. Real-media integration tests were not executed.`,
    );
    return;
  }

  it("renders a real, valid, durably-stored MP4 from a real pptxgenjs deck and a real narration track, uploading before the temp workspace is cleaned up", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "render-real-video-it-"));
    try {
      const slides = buildFixtureSlides();
      const sections = buildFixtureSections();

      const pptxResult = await pptxGenJsPresentationProvider.renderPresentation({
        lessonTitle: "15B.5B Integration",
        courseTitle: "Course",
        slides,
      });
      const pptxPath = path.join(workDir, "deck.pptx");
      await new Promise<void>((resolve, reject) => {
        const ws = createWriteStream(pptxPath);
        ws.on("finish", () => resolve());
        ws.on("error", reject);
        ws.end(pptxResult.buffer);
      });

      const audioPath = path.join(workDir, "narration.mp3");
      await generateAudioFixture(audioPath, 9);

      // TEMPORARY DIAGNOSTIC - see preserveFixturesForDiagnosis's own doc
      // comment above. No-op unless RENDER_DEBUG_PRESERVE_DIR is set.
      await preserveFixturesForDiagnosis(pptxPath, audioPath);

      const result = await renderRealVideo({
        pptxStream: createReadStream(pptxPath),
        audioStream: createReadStream(audioPath),
        expectedSlideCount: slides.length,
        buildTimingPlan: (audioDurationSeconds) => {
          const weighted = computeSlideWeightsFromScript(slides, sections);
          return computeSlideTimingPlan(weighted, audioDurationSeconds);
        },
      });

      expect(result.mimeType).toBe("video/mp4");
      expect(result.size).toBeGreaterThan(0);
      expect(result.checksum).toMatch(/^[0-9a-f]{64}$/);
      // Real narration was ~9s; the assembled container's real,
      // ffprobe-measured duration must be close to it (never the exact
      // float - see probeVideoOutput's own tolerance conventions).
      expect(result.durationSeconds).toBeGreaterThan(8);
      expect(result.durationSeconds).toBeLessThan(10);

      // Storage-upload-before-cleanup guarantee (Task 15B.5B section 3):
      // by the time renderRealVideo's promise has resolved (i.e. right
      // here), the file must already be durably readable back out of
      // storage - not merely "written to a temp path that may already
      // be gone".
      const stream = await storageAdapter.get(result.storageKey);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      const stored = Buffer.concat(chunks);
      expect(stored.length).toBe(result.size);

      await storageAdapter.delete(result.storageKey);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("throws and leaves no orphaned storage object when the slide count does not match the real rasterized output, and cleans up its temp workspace", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "render-real-video-fail-"));
    try {
      const slides = [buildFixtureSlides()[0]]; // only 1 real slide
      const pptxResult = await pptxGenJsPresentationProvider.renderPresentation({
        lessonTitle: "15B.5B Integration Failure",
        courseTitle: "Course",
        slides,
      });
      const pptxPath = path.join(workDir, "deck.pptx");
      await new Promise<void>((resolve, reject) => {
        const ws = createWriteStream(pptxPath);
        ws.on("finish", () => resolve());
        ws.on("error", reject);
        ws.end(pptxResult.buffer);
      });
      const audioPath = path.join(workDir, "narration.mp3");
      await generateAudioFixture(audioPath, 3);

      const uploadsBefore = new Set(await readdir(path.resolve(env.UPLOAD_STORAGE_DIR)).catch(() => [] as string[]));
      const workspacesBefore = createdWorkspaceRoots.length;

      await expect(
        renderRealVideo({
          pptxStream: createReadStream(pptxPath),
          audioStream: createReadStream(audioPath),
          // Deliberately wrong - the real deck has 1 slide.
          expectedSlideCount: 5,
          buildTimingPlan: (audioDurationSeconds) =>
            computeSlideTimingPlan(computeSlideWeightsFromScript(slides, buildFixtureSections()), audioDurationSeconds),
        }),
      ).rejects.toThrow();

      const uploadsAfter = new Set(await readdir(path.resolve(env.UPLOAD_STORAGE_DIR)).catch(() => [] as string[]));
      const newFiles = [...uploadsAfter].filter((f) => !uploadsBefore.has(f));
      expect(newFiles).toEqual([]);

      // The temp workspace THIS call created must be gone too. Checked by
      // the exact root recorded for this invocation (never a scan of the
      // shared system temp directory - see the tracking note at the top
      // of this file).
      const ownWorkspaces = createdWorkspaceRoots.slice(workspacesBefore);
      expect(ownWorkspaces).toHaveLength(1); // proves the check isn't vacuous
      expect(path.basename(ownWorkspaces[0])).toMatch(/^ai-course-builder-video-/);
      expect(await pathExists(ownWorkspaces[0])).toBe(false);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }, 60_000);
});
