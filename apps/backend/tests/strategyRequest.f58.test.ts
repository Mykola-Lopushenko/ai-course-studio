import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * UX-3C.5A.4B.5.4-Fix2C / F58. PREPARED, NOT RUN. Mocked transport only (the real "@anthropic-ai/sdk" is replaced; no network, no provider call).
 *
 * QUESTION. Can a FROZEN non-null strategy identifier in an accepted script / slides / script_edit snapshot change what the provider is asked, and therefore what is generated, when the
 * persisted outline records no strategy? The worker hands the WHOLE snapshot to `provider.generate({payload})`, so the proof must be made at the point where the request is serialized:
 * the exact arguments of `client.messages.create`. Two payloads that differ ONLY in the frozen strategy identifier (null vs a unique sentinel) must produce byte-identical requests, and the
 * sentinel must appear nowhere in the serialized request. voice / video never reach an AI provider; their runners are checked structurally.
 */
const { mockCreate, MockAnthropic } = vi.hoisted(() => {
  const mockCreate = vi.fn();
  class MockAnthropic {
    messages = { create: mockCreate };
    constructor(_opts: unknown) {}
  }
  return { mockCreate, MockAnthropic };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: MockAnthropic }));

const SENTINEL = "STRAT-FROZEN-7f3a9c1e-sentinel";

const canonicalBriefContent = { audience: "adults", goal: "learn" };
const stageInputs: Record<string, (strategy: string | null) => Record<string, unknown>> = {
  script: (strategy) => ({
    lessonId: "L1", moduleId: "M1", outlineVersionId: "O1", canonicalBriefVersionId: "CB1", strategyVersionId: strategy,
    lessonTitle: "Lesson", lessonObjective: "Objective", lessonTopics: ["a", "b"], lessonDurationMinutes: 5, lessonTargetWordCount: 700,
    moduleTitle: "Module", outlineTitle: "Outline", canonicalBriefContent, sourceMaterialKeys: [{ label: "src" }], instructions: "Be concise.",
  }),
  slides: (strategy) => ({
    lessonId: "L1", scriptVersionId: "S1", strategyVersionId: strategy, lessonTitle: "Lesson", scriptContent: "Narration.", canonicalBriefContent,
    scriptSections: [{ id: "section-1", heading: "H", content: "Body." }], instructions: null,
  }),
  script_edit: (strategy) => ({
    lessonId: "L1", scriptVersionId: "S1", strategyVersionId: strategy, lessonTitle: "Lesson", lessonObjective: "Objective", moduleTitle: "Module", outlineTitle: "Outline",
    canonicalBriefContent, command: "simplify", selectedText: "Selected passage.", surroundingContext: { blockText: "Block text." },
  }),
};

beforeEach(() => {
  vi.resetModules();
  mockCreate.mockReset();
  mockCreate.mockResolvedValue({ model: "claude-sonnet-5-5", content: [{ type: "text", text: "{}" }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "end_turn" });
  process.env.ANTHROPIC_API_KEY = "sk-ant-fake-test-key-never-sent";
});

async function requestFor(stage: string, strategy: string | null): Promise<string> {
  const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
  mockCreate.mockClear();
  // Exactly what the worker passes: the whole snapshot (stageInput inside) plus estimatedCredits. The reply is intentionally not valid output: only the REQUEST is under test.
  await claudeProvider.generate({ stage, payload: { stageInput: stageInputs[stage]!(strategy), estimatedCredits: 10 } } as never).catch(() => undefined);
  expect(mockCreate).toHaveBeenCalledTimes(1);
  return JSON.stringify(mockCreate.mock.calls[0]![0]);
}

describe("F58: a frozen strategy identifier never reaches the provider request", () => {
  for (const stage of ["script", "slides", "script_edit"]) {
    it(`[${stage}] the serialized request is byte-identical with and without a frozen strategy id, and the identifier appears nowhere in it`, async () => {
      const without = await requestFor(stage, null);
      const withFrozen = await requestFor(stage, SENTINEL);
      expect(withFrozen).toBe(without);
      expect(withFrozen).not.toContain(SENTINEL);
      expect(withFrozen).not.toMatch(/strategyVersionId/i);
    });
  }

  it("the request carries exactly the prompt builder's system and user text plus the fixed model, token budget and output format - no raw payload, no additional context", async () => {
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    await claudeProvider.generate({ stage: "script", payload: { stageInput: stageInputs.script!(SENTINEL), estimatedCredits: 10 } } as never).catch(() => undefined);
    const body = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "output_config", "system"]);
    expect((body.messages as { role: string }[]).map((m) => m.role)).toEqual(["user"]);
  });

  it("a changed NON-strategy input does change the request (the comparison above is capable of detecting a dependency)", async () => {
    const a = await requestFor("script", null);
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    mockCreate.mockClear();
    await claudeProvider.generate({ stage: "script", payload: { stageInput: { ...stageInputs.script!(null), lessonTitle: "Different lesson" }, estimatedCredits: 10 } } as never).catch(() => undefined);
    expect(JSON.stringify(mockCreate.mock.calls[0]![0])).not.toBe(a);
  });
});

describe("F58: the deterministic mock provider is likewise independent of the frozen strategy id", () => {
  for (const stage of ["script", "slides"]) {
    it(`[${stage}] identical output with and without a frozen strategy id`, async () => {
      const { mockAiProvider } = await import("../src/providers/ai/mockProvider");
      const run = (strategy: string | null) => mockAiProvider.generate({ stage, payload: { stageInput: stageInputs[stage]!(strategy), estimatedCredits: 10 } } as never);
      expect(JSON.stringify((await run(SENTINEL)).output)).toBe(JSON.stringify((await run(null)).output));
    });
  }
});

describe("F58: voice and video never load strategy content (structural, comment-stripped source)", () => {
  const code = (rel: string, fn: string) => {
    const src = readFileSync(resolve(__dirname, "..", rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const start = src.indexOf(`export async function ${fn}`);
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("\nexport ", start + 10);
    return src.slice(start, next === -1 ? undefined : next);
  };
  it("runVoiceGeneration and runVideoGeneration do not read or reference any strategy", () => {
    expect(code("src/modules/voice/voice.service.ts", "runVoiceGeneration")).not.toMatch(/strateg/i);
    expect(code("src/modules/video/video.service.ts", "runVideoGeneration")).not.toMatch(/strateg/i);
  });
});
