import { describe, expect, it } from "vitest";
import { writeFile, readFile } from "node:fs/promises";
import type { Slide } from "@ai-course-builder/shared";
import { pptxGenJsPresentationProvider } from "../src/providers/presentation/pptxgenjsProvider";
import { withTempWorkspace } from "../src/lib/video/tempWorkspace";
import { rasterizePptx } from "../src/lib/video/rasterizePptx";
import { pngLikelyHasVisibleContent } from "../src/lib/video/pngContentCheck";
import { checkAllVideoTools } from "../src/lib/video/binaryCheck";

/**
 * TASK 15B.2. MANDATORY real-media integration tests: a real .pptx is
 * produced by the EXISTING, unmodified pptxgenjs PresentationProvider
 * (never a second rendering engine), then converted by REAL headless
 * LibreOffice and REAL Poppler `pdftoppm` binaries - no subprocess
 * mocking anywhere in this file. If either binary is unavailable in the
 * environment these tests run in, every test below reports BLOCKED
 * (via an explicit skip + console warning) rather than a false PASS -
 * per this task's own "do not silently skip and then report complete"
 * instruction.
 *
 * These are real-media tests, not a lightweight smoke test - they
 * exercise the full PresentationProvider -> LibreOffice -> Poppler
 * chain against real binaries and real files on disk, for the specific
 * scenarios this task enumerates (10+ slide ordering, multi-layout
 * coverage, concurrency isolation, non-blank content, cleanup).
 */

function mapping(scriptVersionId: string, sectionId: string) {
  return { scriptVersionId, scriptSectionId: sectionId, excerpt: "excerpt" };
}

function buildFixtureSlides(): Slide[] {
  const svId = "sv-fixture-1";
  return [
    {
      id: "s1",
      order: 1,
      title: "Welcome to the Course",
      subtitle: "An introduction",
      layout: "title",
      mapping: mapping(svId, "sec-1"),
    },
    {
      id: "s2",
      order: 2,
      title: "Key Concepts",
      layout: "title_bullets",
      bullets: [
        "This is the first bullet point with a reasonable amount of text in it.",
        "A second bullet point that discusses another idea in the lesson.",
        "A third bullet point, so this slide has real, visible text content.",
        "A fourth bullet to make sure the slide is clearly non-blank when rasterized.",
      ],
      mapping: mapping(svId, "sec-2"),
    },
    {
      id: "s3",
      order: 3,
      title: "Two Perspectives",
      layout: "two_column",
      bullets: ["Left column point one", "Left column point two", "Right column point one", "Right column point two"],
      mapping: mapping(svId, "sec-3"),
    },
    {
      id: "s4",
      order: 4,
      title: "A Visual Idea",
      layout: "callout",
      bullets: ["The main takeaway for this section."],
      visual: { kind: "diagram", description: "A diagram showing the process flow." },
      mapping: mapping(svId, "sec-4"),
    },
  ];
}

function buildManySlides(count: number): Slide[] {
  const svId = "sv-fixture-many";
  const slides: Slide[] = [];
  for (let i = 1; i <= count; i++) {
    slides.push({
      id: `m${i}`,
      order: i,
      title: `Slide Number ${i}`,
      layout: "title_bullets",
      bullets: [`This is slide ${i} of ${count}.`, "A second line of content."],
      mapping: mapping(svId, `sec-${i}`),
    });
  }
  return slides;
}

async function renderFixturePptxToFile(slides: Slide[], workspacePath: string, fileLabel: string): Promise<string> {
  const rendered = await pptxGenJsPresentationProvider.renderPresentation({
    lessonTitle: `Rasterization Fixture (${fileLabel})`,
    courseTitle: "AI Course Builder Integration Tests",
    slides,
  });
  await writeFile(workspacePath, rendered.buffer);
  return workspacePath;
}

describe("rasterizePptx - real media integration", async () => {
  const report = await checkAllVideoTools();
  const soffice = report.results.find((r) => r.tool === "soffice");
  const pdftoppm = report.results.find((r) => r.tool === "pdftoppm");
  const binariesAvailable = Boolean(soffice?.available && pdftoppm?.available);

  if (!binariesAvailable) {
    it.skip("BLOCKED: soffice and/or pdftoppm are not available in this environment - real-media tests cannot run", () => {});
    // eslint-disable-next-line no-console
    console.warn(
      `[rasterizePptx.integration.test] BLOCKED - soffice available=${soffice?.available}, pdftoppm available=${pdftoppm?.available}. Real-media integration tests were not executed.`,
    );
    return;
  }

  it("converts a real multi-layout .pptx to PDF to one PNG per slide, in order", async () => {
    await withTempWorkspace(async (workspace) => {
      const slides = buildFixtureSlides();
      const pptxPath = await renderFixturePptxToFile(slides, workspace.resolve("fixture.pptx"), "multi-layout");
      const result = await rasterizePptx(pptxPath, workspace, { expectedSlideCount: slides.length });

      expect(result.slideCount).toBe(slides.length);
      expect(result.slides.map((s) => s.slideIndex)).toEqual([1, 2, 3, 4]);
      for (const slide of result.slides) {
        expect(slide.width).toBe(1920);
        expect(slide.height).toBe(1080);
        const stat = await import("node:fs/promises").then((m) => m.stat(slide.imagePath));
        expect(stat.size).toBeGreaterThan(0);
      }
    });
  }, 60_000);

  it("does not blank-out or corrupt a text-bearing slide's rasterized image", async () => {
    await withTempWorkspace(async (workspace) => {
      const slides = buildFixtureSlides();
      const pptxPath = await renderFixturePptxToFile(slides, workspace.resolve("fixture.pptx"), "content-check");
      const result = await rasterizePptx(pptxPath, workspace, { expectedSlideCount: slides.length });

      // Slide 2 is the deliberately text-heavy "Key Concepts" slide -
      // this is a basic pixel-content assertion only (see
      // pngContentCheck.ts's own doc comment); it does not establish
      // visual fidelity to PowerPoint, only that the image is not a
      // flat, blank frame.
      const textSlide = result.slides.find((s) => s.slideIndex === 2)!;
      expect(await pngLikelyHasVisibleContent(textSlide.imagePath)).toBe(true);
    });
  }, 60_000);

  it("preserves slide order for a 10+ slide presentation without reordering", async () => {
    await withTempWorkspace(async (workspace) => {
      const slideCount = 12;
      const slides = buildManySlides(slideCount);
      const pptxPath = await renderFixturePptxToFile(slides, workspace.resolve("many.pptx"), "ordering");
      const result = await rasterizePptx(pptxPath, workspace, { expectedSlideCount: slideCount });

      expect(result.slideCount).toBe(slideCount);
      expect(result.slides.map((s) => s.slideIndex)).toEqual(
        Array.from({ length: slideCount }, (_, i) => i + 1),
      );
    });
  }, 90_000);

  it("rejects when the expected slide count does not match a real rendered deck", async () => {
    await withTempWorkspace(async (workspace) => {
      const slides = buildFixtureSlides();
      const pptxPath = await renderFixturePptxToFile(slides, workspace.resolve("fixture.pptx"), "mismatch");
      await expect(
        rasterizePptx(pptxPath, workspace, { expectedSlideCount: slides.length + 5 }),
      ).rejects.toThrow();
    });
  }, 60_000);

  it("runs two concurrent rasterizations against different real decks without interference", async () => {
    await withTempWorkspace(async (workspaceA) => {
      await withTempWorkspace(async (workspaceB) => {
        const slidesA = buildFixtureSlides();
        const slidesB = buildManySlides(5);
        const [pptxA, pptxB] = await Promise.all([
          renderFixturePptxToFile(slidesA, workspaceA.resolve("a.pptx"), "concurrent-a"),
          renderFixturePptxToFile(slidesB, workspaceB.resolve("b.pptx"), "concurrent-b"),
        ]);
        const [resultA, resultB] = await Promise.all([
          rasterizePptx(pptxA, workspaceA, { expectedSlideCount: slidesA.length }),
          rasterizePptx(pptxB, workspaceB, { expectedSlideCount: slidesB.length }),
        ]);
        expect(resultA.slideCount).toBe(slidesA.length);
        expect(resultB.slideCount).toBe(slidesB.length);
        expect(resultA.slides.map((s) => s.slideIndex)).toEqual([1, 2, 3, 4]);
        expect(resultB.slides.map((s) => s.slideIndex)).toEqual([1, 2, 3, 4, 5]);
      });
    });
  }, 90_000);

  it("cleans up all intermediate files once the workspace is torn down", async () => {
    let capturedRoot = "";
    let capturedImagePath = "";
    await withTempWorkspace(async (workspace) => {
      capturedRoot = workspace.root;
      const slides = buildFixtureSlides();
      const pptxPath = await renderFixturePptxToFile(slides, workspace.resolve("fixture.pptx"), "cleanup");
      const result = await rasterizePptx(pptxPath, workspace, { expectedSlideCount: slides.length });
      capturedImagePath = result.slides[0].imagePath;
      await expect(readFile(capturedImagePath)).resolves.toBeInstanceOf(Buffer);
    });
    await expect(readFile(capturedImagePath)).rejects.toThrow();
    const { access } = await import("node:fs/promises");
    await expect(access(capturedRoot)).rejects.toThrow();
  }, 60_000);
});
