import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * TASK 15B.5B (Real Video Pipeline Integration), section 6. Isolated
 * unit coverage for `assertVideoRenderPrerequisitesAvailable`
 * (video.service.ts) - split out specifically so this one gate can be
 * tested without a database (see that function's own doc comment).
 * Does NOT exercise `checkAllVideoTools` itself (that is
 * binaryCheck.test.ts's job) - only that this function calls it exactly
 * once, surfaces a clear, actionable error naming every missing tool
 * when not all are available, and does nothing (no throw) when they are.
 */

const checkAllVideoToolsMock = vi.fn();

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});
vi.mock("../src/lib/video/binaryCheck", () => ({
  checkAllVideoTools: checkAllVideoToolsMock,
}));

const { assertVideoRenderPrerequisitesAvailable } = await import("../src/modules/video/video.service");
const { GenerationValidationError } = await import("../src/providers/ai/types");

describe("assertVideoRenderPrerequisitesAvailable", () => {
  beforeEach(() => {
    checkAllVideoToolsMock.mockReset();
  });

  it("does not throw when every required tool is available", async () => {
    checkAllVideoToolsMock.mockResolvedValue({
      platform: "linux",
      checkedAt: new Date().toISOString(),
      allAvailable: true,
      results: [
        { tool: "ffmpeg", executable: "ffmpeg", available: true },
        { tool: "ffprobe", executable: "ffprobe", available: true },
        { tool: "soffice", executable: "soffice", available: true },
        { tool: "pdftoppm", executable: "pdftoppm", available: true },
      ],
    });

    await expect(assertVideoRenderPrerequisitesAvailable()).resolves.toBeUndefined();
    expect(checkAllVideoToolsMock).toHaveBeenCalledTimes(1);
  });

  it("throws a GenerationValidationError naming every unavailable tool when one or more are missing", async () => {
    checkAllVideoToolsMock.mockResolvedValue({
      platform: "win32",
      checkedAt: new Date().toISOString(),
      allAvailable: false,
      results: [
        { tool: "ffmpeg", executable: "ffmpeg", available: true },
        { tool: "ffprobe", executable: "ffprobe", available: false, failureReason: "not_found" },
        { tool: "soffice", executable: "soffice", available: false, failureReason: "not_found" },
        { tool: "pdftoppm", executable: "pdftoppm", available: true },
      ],
    });

    let caught: unknown;
    try {
      await assertVideoRenderPrerequisitesAvailable();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GenerationValidationError);
    const message = (caught as Error).message;
    expect(message).toContain("ffprobe");
    expect(message).toContain("soffice");
    expect(message).not.toContain("pdftoppm,"); // only the two actually-missing tools are named
    expect(message).toContain("VIDEO_RENDERER=mock");
  });
});
