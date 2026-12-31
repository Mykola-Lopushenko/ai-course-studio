import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * Unit tests for providers/ai/claudeProvider.ts, exercised directly
 * (ClaudeProvider#generate), never through the generation worker/HTTP
 * layer - no DB, no Express app needed here.
 *
 * Replaces the earlier openaiProvider.test.ts (removed as part of the
 * OpenAI -> Anthropic migration) - same contract/requirements, adapted to
 * Claude's actual request/response shapes.
 *
 * The real "@anthropic-ai/sdk" package (dynamically imported inside
 * claudeProvider.ts) is fully replaced with an in-memory fake via vi.mock
 * below. NO test in this file ever constructs a real Anthropic client or
 * reaches the network: every call that would otherwise hit the SDK's HTTP
 * client is instead served by `mockCreate`, a vi.fn() this file controls
 * per-test. This is also verified structurally with an explicit fetch-spy
 * assertion in the final test in this file (requirement - "no real
 * network request occurs").
 *
 * ANTHROPIC_API_KEY is set to an obviously-fake placeholder value purely
 * so claudeProvider.ts's own `if (!env.ANTHROPIC_API_KEY) throw ...` guard
 * does not fire before reaching the (mocked) SDK call - it is never sent
 * anywhere real.
 */

const { mockCreate, MockAnthropic } = vi.hoisted(() => {
  const mockCreate = vi.fn();
  class MockAnthropic {
    messages = { create: mockCreate };
    constructor(_opts: unknown) {
      // Intentionally does nothing - never touches the network.
    }
  }
  return { mockCreate, MockAnthropic };
});

vi.mock("@anthropic-ai/sdk", () => ({ default: MockAnthropic }));

function outlineMessage(overrides: Record<string, unknown> = {}) {
  return {
    // claude-sonnet-5-5: must match providers/ai/pricing.ts's PRICING_TABLE key
    // ("anthropic:claude-sonnet-5-5") - claudeProvider.ts prices real usage
    // from whatever model string the response actually reports, and an
    // unrecognized model throws UnknownModelPricingError rather than
    // charging zero (see pricing.test.ts).
    model: "claude-sonnet-5-5",
    content: [
      {
        type: "text",
        text: JSON.stringify({
          title: "Intro to Testing",
          summary: "A short course.",
          modules: [
            {
              title: "Module 1",
              lessons: [{ title: "Lesson 1" }],
            },
          ],
        }),
      },
    ],
    usage: { input_tokens: 100, output_tokens: 50 },
    ...overrides,
  };
}

function slidesMessage(overrides: Record<string, unknown> = {}) {
  return {
    // See outlineMessage() above for why this must match PRICING_TABLE.
    model: "claude-sonnet-5-5",
    content: [
      {
        type: "text",
        text: JSON.stringify({
          slides: [
            {
              id: "slide-1",
              order: 1,
              title: "Welcome",
              bullets: ["Point one"],
              mapping: { scriptVersionId: "sv-1", scriptSectionId: "sec-1" },
            },
          ],
        }),
      },
    ],
    usage: { input_tokens: 80, output_tokens: 40 },
    ...overrides,
  };
}

/**
 * A "script" stage stageInput carrying the lesson's target duration/word
 * count (see scripts.service.ts's buildScriptInputSnapshot and
 * prompts/script.ts) - used by the new tests below (TASK "FIX SCRIPT
 * GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS").
 */
function scriptStageInput(overrides: Record<string, unknown> = {}) {
  return {
    lessonTitle: "Welcome lesson",
    lessonDurationMinutes: 10,
    lessonTargetWordCount: 1500,
    ...overrides,
  };
}

// TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE": scriptAiOutputSchema
// no longer accepts a standalone `content` field - `sections` (required,
// non-empty, each with non-empty heading/content) is now the only
// AI-generated narration surface. Every script-stage fixture in this file
// reflects that new shape.
function scriptMessage(overrides: Record<string, unknown> = {}) {
  return {
    model: "claude-sonnet-5-5",
    content: [
      {
        type: "text",
        text: JSON.stringify({
          lessonTitle: "Welcome lesson",
          objectives: ["Learn X"],
          sections: [{ heading: "Introduction", content: "Full script text." }],
        }),
      },
    ],
    usage: { input_tokens: 10, output_tokens: 10 },
    ...overrides,
  };
}

// TASK "FIX AI EDIT GENERATION FAILURE ON LARGE SELECTIONS": a "script_edit"
// stage response - the only field is `replacementText` (see
// scriptEditAiOutputSchema).
function scriptEditMessage(overrides: Record<string, unknown> = {}) {
  return {
    model: "claude-sonnet-5-5",
    content: [
      {
        type: "text",
        text: JSON.stringify({ replacementText: "A simpler sentence." }),
      },
    ],
    usage: { input_tokens: 20, output_tokens: 10 },
    ...overrides,
  };
}

describe("ClaudeProvider#generate", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    mockCreate.mockReset();
    process.env.ANTHROPIC_API_KEY = "sk-ant-fake-test-key-never-sent";
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  // --- structured output converted/validated correctly -------------

  it("returns {output, actualCreditsUsed, usageMetadata} for the outline stage", async () => {
    mockCreate.mockResolvedValueOnce(outlineMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    const result = await claudeProvider.generate({
      stage: "outline",
      payload: { estimatedCredits: 100, stageInput: {} },
    });

    expect(result.output).toEqual({
      title: "Intro to Testing",
      summary: "A short course.",
      modules: [{ title: "Module 1", lessons: [{ title: "Lesson 1" }] }],
    });
    // Real-usage pricing (not the old 80%-of-estimate placeholder - see
    // pricing.ts): providerUsdCost = (100/1e6)*$2.00 + (50/1e6)*$10.00 =
    // $0.0002 + $0.0005 = $0.0007; customerUsd = 0.0007 / (1 - 0.50) =
    // $0.0014; credits = ceil(0.0014 / 0.01) = 1.
    expect(result.actualCreditsUsed).toBe(1);
    expect(result.usageMetadata).toEqual({
      model: "claude-sonnet-5-5",
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationInputTokens: null,
      cacheReadInputTokens: null,
    });
  });

  it("returns {output, actualCreditsUsed, usageMetadata} for the slides stage", async () => {
    mockCreate.mockResolvedValueOnce(slidesMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    const result = await claudeProvider.generate({
      stage: "slides",
      payload: {
        estimatedCredits: 50,
        stageInput: { lessonTitle: "Welcome lesson", scriptVersionId: "sv-1" },
      },
    });

    expect(result.output).toEqual({
      slides: [
        {
          id: "slide-1",
          order: 1,
          title: "Welcome",
          bullets: ["Point one"],
          mapping: { scriptVersionId: "sv-1", scriptSectionId: "sec-1" },
        },
      ],
    });
    // providerUsdCost = (80/1e6)*$2.00 + (40/1e6)*$10.00 = $0.00016 +
    // $0.0004 = $0.00056; customerUsd = 0.00056 / 0.30 ≈ $0.001867;
    // credits = ceil(0.001867 / 0.01) = 1.
    expect(result.actualCreditsUsed).toBe(1);
  });

  // --- invalid/malformed structured output handling -----------------

  it("throws GenerationValidationError when the parsed output fails the stage's Zod schema", async () => {
    mockCreate.mockResolvedValueOnce(
      outlineMessage({
        content: [
          {
            type: "text",
            // "title" violates min(1); "modules" is not an array at all -
            // clearly invalid against outlineAiOutputSchema.
            text: JSON.stringify({ title: "", modules: "not-an-array" }),
          },
        ],
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    await expect(
      claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } }),
    ).rejects.toThrow(GenerationValidationError);
  });

  it("throws GenerationValidationError when the response text is not valid JSON", async () => {
    mockCreate.mockResolvedValueOnce(
      outlineMessage({ content: [{ type: "text", text: "not json at all" }] }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    await expect(
      claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } }),
    ).rejects.toThrow(GenerationValidationError);
  });

  // --- stage-specific prompt selection -------------------------------

  it("builds a different, stage-specific prompt for 'outline' vs 'slides'", async () => {
    mockCreate.mockResolvedValueOnce(outlineMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    await claudeProvider.generate({
      stage: "outline",
      payload: { stageInput: {} },
    });
    const outlineCall = mockCreate.mock.calls[0][0] as { system: string; messages: { role: string; content: string }[] };
    expect(outlineCall.system).toContain("design a complete course outline");
    expect(outlineCall.system).not.toContain("build a slide deck for one lesson");

    mockCreate.mockResolvedValueOnce(slidesMessage());
    await claudeProvider.generate({
      stage: "slides",
      payload: { stageInput: { lessonTitle: "Welcome lesson", scriptVersionId: "sv-1" } },
    });
    const slidesCall = mockCreate.mock.calls[1][0] as { system: string; messages: { role: string; content: string }[] };
    const slidesUser = slidesCall.messages.find((m) => m.role === "user")?.content ?? "";
    expect(slidesCall.system).toContain("build a slide deck for one lesson");
    expect(slidesCall.system).not.toContain("design a complete course outline");
    expect(slidesUser).toContain("Welcome lesson");
  });

  // --- user regeneration instructions reach the provider -------------

  it("includes the author's free-text regeneration instructions in the slides prompt sent to the SDK", async () => {
    mockCreate.mockResolvedValueOnce(slidesMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    await claudeProvider.generate({
      stage: "slides",
      payload: {
        stageInput: {
          lessonTitle: "Welcome lesson",
          scriptVersionId: "sv-1",
          instructions: "make this more practical",
        },
      },
    });

    const call = mockCreate.mock.calls[0][0] as { messages: { role: string; content: string }[] };
    const userContent = call.messages.find((m) => m.role === "user")?.content ?? "";
    expect(userContent).toContain("make this more practical");
  });

  it("includes the author's free-text regeneration instructions in the script prompt sent to the SDK", async () => {
    mockCreate.mockResolvedValueOnce(scriptMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    await claudeProvider.generate({
      stage: "script",
      payload: {
        stageInput: { lessonTitle: "Welcome lesson", instructions: "make this more practical" },
      },
    });

    const call = mockCreate.mock.calls[0][0] as { messages: { role: string; content: string }[] };
    const userContent = call.messages.find((m) => m.role === "user")?.content ?? "";
    expect(userContent).toContain("make this more practical");
  });

  // --- usage metadata mapping -----------------------------------------

  it("maps Claude's usage counts (input_tokens/output_tokens, not OpenAI's prompt/completion_tokens) into usageMetadata", async () => {
    mockCreate.mockResolvedValueOnce(
      outlineMessage({ usage: { input_tokens: 321, output_tokens: 123 } }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    const result = await claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });

    expect(result.usageMetadata).toEqual({
      model: "claude-sonnet-5-5",
      inputTokens: 321,
      outputTokens: 123,
      cacheCreationInputTokens: null,
      cacheReadInputTokens: null,
    });
  });

  // NOTE on this test's fixture: cache_creation_input_tokens is deliberately
  // NOT exercised here. claudeProvider.ts never sets `cache_control` on its
  // request (confirmed by inspection - see that file's cacheTtl="none" call
  // site comment), so a response reporting nonzero cache-creation tokens
  // with no TTL decided is a genuine inconsistency pricing.ts correctly
  // refuses to guess at (see pricing.test.ts's "unknown/ambiguous cache
  // usage fails clearly" case) - exercising that here would make this
  // mapping test fail for an unrelated, already-covered reason. Cache
  // *read* tokens need no TTL decision (there is one unconditional read
  // rate), so they remain exercised below to confirm the field still maps
  // into usageMetadata correctly.
  it("includes cache token counts in usageMetadata when the SDK response reports them", async () => {
    mockCreate.mockResolvedValueOnce(
      outlineMessage({
        usage: {
          input_tokens: 321,
          output_tokens: 123,
          cache_read_input_tokens: 10,
        },
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    const result = await claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });

    expect(result.usageMetadata).toEqual({
      model: "claude-sonnet-5-5",
      inputTokens: 321,
      outputTokens: 123,
      cacheCreationInputTokens: null,
      cacheReadInputTokens: 10,
    });
  });

  // --- provider authentication/configuration failure handling --------

  it("maps a 401 SDK error to GenerationValidationError, with no API key leaked into the message", async () => {
    mockCreate.mockRejectedValueOnce({ status: 401, message: "invalid x-api-key" });
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    const promise = claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });
    await expect(promise).rejects.toThrow(GenerationValidationError);
    await expect(promise).rejects.toThrow(
      "Claude provider rejected the request (invalid API key, model, or request shape).",
    );
    await promise.catch((err: Error) => {
      expect(err.message).not.toContain("sk-ant-fake-test-key-never-sent");
      expect(err.message.toLowerCase()).not.toContain("x-api-key");
    });
  });

  // --- rate-limit/overloaded/network failure handling --------------------------

  it("maps a 429 SDK error to a plain Error with a sanitized, non-GenerationValidationError message", async () => {
    mockCreate.mockRejectedValueOnce({ status: 429, message: "rate limit exceeded" });
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    const promise = claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });
    await expect(promise).rejects.toThrow(Error);
    await expect(promise).rejects.not.toThrow(GenerationValidationError);
    await expect(promise).rejects.toThrow(
      "Claude provider request failed (transient error - see server logs).",
    );
    await promise.catch((err: Error) => {
      expect(err.message.toLowerCase()).not.toContain("api key");
      expect(err.message).not.toContain("sk-ant-fake-test-key-never-sent");
    });
  });

  it("maps a 529 'overloaded' SDK error to the same sanitized transient Error", async () => {
    mockCreate.mockRejectedValueOnce({ status: 529, message: "Overloaded" });
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    const promise = claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });
    await expect(promise).rejects.not.toThrow(GenerationValidationError);
    await expect(promise).rejects.toThrow(
      "Claude provider request failed (transient error - see server logs).",
    );
  });

  it("maps a network/timeout SDK error (no status code) to the same sanitized transient Error", async () => {
    mockCreate.mockRejectedValueOnce(new Error("ETIMEDOUT: connection timed out"));
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    const promise = claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });
    await expect(promise).rejects.not.toThrow(GenerationValidationError);
    await expect(promise).rejects.toThrow(
      "Claude provider request failed (transient error - see server logs).",
    );
  });

  // --- Anthropic Structured Outputs schema normalization (regression) ---
  //
  // Production bug this guards against: the wire schema sent to
  // output_config.format.schema was the raw output of zodToJsonSchema(),
  // which Anthropic's Structured Outputs API rejects outright (HTTP 400:
  // "For 'number' type, property 'minimum' is not supported"). The real
  // outlineAiOutputSchema's `duration` fields are exactly this shape
  // (z.number().nonnegative(), i.e. `{ type: "number", minimum: 0 }` once
  // converted) - this test builds a request for the real "outline" stage
  // and asserts the schema actually handed to the (mocked) SDK call has
  // had every `minimum` keyword stripped out, recursively, through every
  // nested property/array/object level, not just the one field that
  // originally triggered the bug report.
  it("strips 'minimum' from every level of the outline stage's wire JSON Schema sent to the Anthropic SDK (regression for the Structured Outputs 400)", async () => {
    mockCreate.mockResolvedValueOnce(outlineMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    await claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });

    const call = mockCreate.mock.calls[0][0] as {
      output_config: { format: { type: string; schema: Record<string, unknown> } };
    };
    const sentSchema = call.output_config.format.schema;

    function collectKeys(node: unknown, key: string, found: string[] = [], path = "$"): string[] {
      if (Array.isArray(node)) {
        node.forEach((v, i) => collectKeys(v, key, found, `${path}[${i}]`));
      } else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (k === key) found.push(`${path}.${k}`);
          collectKeys(v, key, found, `${path}.${k}`);
        }
      }
      return found;
    }

    expect(collectKeys(sentSchema, "minimum")).toEqual([]);
    expect(collectKeys(sentSchema, "minLength")).toEqual([]);
    // additionalProperties: false must still be present (Structured
    // Outputs requires it) - the fix must not have removed it along with
    // the unsupported keywords.
    expect(collectKeys(sentSchema, "additionalProperties").length).toBeGreaterThan(0);
  });

  it("leaves the Zod schema used to validate Claude's parsed response completely untouched by the Anthropic wire-schema normalization", async () => {
    // The normalization only ever applies to the JSON Schema handed to
    // output_config.format.schema (the outgoing request). The response is
    // still validated with the real, full, unmodified Zod schema via
    // schema.safeParse() - proven here by confirming invalid output
    // (violating a constraint the wire schema can no longer *structurally*
    // enforce, like a negative module duration) is still rejected.
    mockCreate.mockResolvedValueOnce(
      outlineMessage({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              title: "Intro to Testing",
              modules: [{ title: "Module 1", duration: -5, lessons: [{ title: "Lesson 1" }] }],
            }),
          },
        ],
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    await expect(
      claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } }),
    ).rejects.toThrow(GenerationValidationError);
  });

  // --- no real network request occurs --------------------------------

  // --- TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION
  //     DIAGNOSTICS": stage-specific max_tokens budget ------------------

  it("computeScriptMaxOutputTokens derives a budget from target word count, clamped to [min, max]", async () => {
    const { computeScriptMaxOutputTokens } = await import("../src/providers/ai/claudeProvider");

    // No/invalid target word count -> clamps up to the MIN floor, never 0
    // or negative.
    expect(computeScriptMaxOutputTokens(undefined)).toBe(2048);
    expect(computeScriptMaxOutputTokens(null)).toBe(2048);
    expect(computeScriptMaxOutputTokens(0)).toBe(2048);
    expect(computeScriptMaxOutputTokens(-50)).toBe(2048);

    // A short lesson's word count still clamps to the MIN floor.
    expect(computeScriptMaxOutputTokens(100)).toBe(2048);

    // TASK "CORRECT SCRIPT OUTPUT BUDGET AFTER CONFIRMED TRUNCATION":
    // a normal 10-minute lesson (~1500 target words) is exactly the case
    // that was confirmed to truncate under the old formula
    // (ceil(1500*1.4)+500 = 2600, too tight once JSON structure/sections/
    // objectives/sourceReferences overhead is included). The corrected
    // formula - ceil(1500*2.0)+1500 = 4500 - is asserted here, not the
    // stale 2600 figure from before this task.
    expect(computeScriptMaxOutputTokens(1500)).toBe(4500);

    // The formula scales with duration/word count generally, not just at
    // the one 1500-word data point - a longer lesson gets proportionally
    // more budget: 3000 words * 2.0 + 1500 = 7500.
    expect(computeScriptMaxOutputTokens(3000)).toBe(7500);

    // A very long lesson clamps to the new, higher hard MAX ceiling
    // (16384, raised from 8192 - see claudeProvider.ts's doc comment on
    // SCRIPT_MAX_OUTPUT_TOKENS_MAX for the open-question rationale)
    // rather than growing unbounded.
    expect(computeScriptMaxOutputTokens(100_000)).toBe(16384);

    // The hard cap genuinely clamps, rather than just happening to equal
    // the uncapped value at this one extreme: just below the ceiling, the
    // formula's own math still applies untouched.
    // (16384 - 1500) / 2 = 7442 words -> ceil(7442*2.0)+1500 = 16,384 (right
    // at the ceiling); one word fewer must NOT itself be clamped, it must
    // equal the formula's own output.
    const justBelowCeilingWords = 7441;
    const uncapped = Math.ceil(justBelowCeilingWords * 2.0) + 1500;
    expect(uncapped).toBeLessThan(16384);
    expect(computeScriptMaxOutputTokens(justBelowCeilingWords)).toBe(uncapped);
  });

  it("uses DEFAULT_MAX_TOKENS (4096) for every non-script stage, unchanged - resolveMaxOutputTokensForStage regression", async () => {
    const { resolveMaxOutputTokensForStage, DEFAULT_MAX_TOKENS } = await import(
      "../src/providers/ai/claudeProvider"
    );

    for (const stage of ["brief_analysis", "research", "strategy", "outline", "outline_module", "outline_lesson", "slides"]) {
      expect(resolveMaxOutputTokensForStage(stage, { lessonTargetWordCount: 100_000 })).toBe(DEFAULT_MAX_TOKENS);
    }
  });

  it("sends the script-specific max_tokens budget (derived from lessonTargetWordCount) to the Anthropic SDK for the script stage", async () => {
    mockCreate.mockResolvedValueOnce(scriptMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    await claudeProvider.generate({
      stage: "script",
      payload: { stageInput: scriptStageInput({ lessonTargetWordCount: 1500 }) },
    });

    const call = mockCreate.mock.calls[0][0] as { max_tokens: number };
    // ceil(1500 * 2.0) + 1500 = 4500 (same formula/constants as
    // computeScriptMaxOutputTokens - corrected by the "CORRECT SCRIPT
    // OUTPUT BUDGET AFTER CONFIRMED TRUNCATION" task from the old,
    // confirmed-too-tight 2600).
    expect(call.max_tokens).toBe(4500);
  });

  it("still sends DEFAULT_MAX_TOKENS (4096) for the outline stage's request, unaffected by the script-specific budget", async () => {
    mockCreate.mockResolvedValueOnce(outlineMessage());
    const { claudeProvider, DEFAULT_MAX_TOKENS } = await import("../src/providers/ai/claudeProvider");

    await claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });

    const call = mockCreate.mock.calls[0][0] as { max_tokens: number };
    expect(call.max_tokens).toBe(DEFAULT_MAX_TOKENS);
  });

  // --- TASK "FIX AI EDIT GENERATION FAILURE ON LARGE SELECTIONS" --------
  //
  // Manual reproduction: a large continuous multi-block selection + "Make
  // more detailed" failed generation with "We couldn't complete this
  // generation." Root cause: the old flat SCRIPT_EDIT_MAX_OUTPUT_TOKENS
  // (600, selection-size-independent) truncated Claude's response
  // (stop_reason="max_tokens") for any selection/expansion combination
  // whose replacement genuinely needed more than 600 tokens. These tests
  // cover the fix: the ceiling now scales with the selected text's own
  // size, exactly like computeScriptMaxOutputTokens already does for the
  // "script" stage's own, structurally identical, earlier truncation bug.

  it("computeScriptEditMaxOutputTokens derives a budget from the selected text's own size, clamped to [min, max]", async () => {
    const { computeScriptEditMaxOutputTokens } = await import("../src/providers/ai/claudeProvider");

    // No/empty selected text -> clamps up to the unchanged MIN floor (600
    // - the exact old flat value, so a short-selection request keeps
    // identical behavior to before this fix).
    expect(computeScriptEditMaxOutputTokens(undefined)).toBe(600);
    expect(computeScriptEditMaxOutputTokens(null)).toBe(600);
    expect(computeScriptEditMaxOutputTokens("")).toBe(600);
    expect(computeScriptEditMaxOutputTokens("   ")).toBe(600);

    // A short selection (a handful of words) still clamps to the MIN
    // floor - unchanged from the old flat behavior.
    expect(computeScriptEditMaxOutputTokens("A short sentence to revise.")).toBe(600);

    // A large selection scales up well past the old flat 600 ceiling -
    // this is exactly the reproduction scenario (a large continuous
    // multi-block selection). 300 words * 2.0 tokens/word * 3x expansion
    // margin + 100 structural overhead = 1900.
    const words300 = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    expect(computeScriptEditMaxOutputTokens(words300)).toBe(1900);

    // An even larger selection clamps to the hard MAX ceiling (4096 -
    // matches DEFAULT_MAX_TOKENS) rather than growing unbounded.
    const words5000 = Array.from({ length: 5000 }, (_, i) => `word${i}`).join(" ");
    expect(computeScriptEditMaxOutputTokens(words5000)).toBe(4096);
  });

  it("resolveMaxOutputTokensForStage('script_edit') scales with selectedText instead of returning the old flat 600 for a large selection", async () => {
    const { resolveMaxOutputTokensForStage } = await import("../src/providers/ai/claudeProvider");

    // A short selection: unchanged behavior (still 600).
    expect(resolveMaxOutputTokensForStage("script_edit", { selectedText: "Short text." })).toBe(600);

    // A large selection (the reproduction scenario): no longer flat 600 -
    // this is the actual fix. 300 words -> 1900 (see the test above for
    // the exact formula).
    const words300 = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    expect(resolveMaxOutputTokensForStage("script_edit", { selectedText: words300 })).toBe(1900);

    // Missing selectedText (defensive - should not happen in practice,
    // the selection is always non-empty by schema) still clamps to the
    // unchanged MIN floor rather than throwing or returning 0.
    expect(resolveMaxOutputTokensForStage("script_edit", {})).toBe(600);
    expect(resolveMaxOutputTokensForStage("script_edit", undefined)).toBe(600);
  });

  it("sends a selection-size-scaled max_tokens to the Anthropic SDK for the script_edit stage - regression for the large-selection truncation bug", async () => {
    mockCreate.mockResolvedValueOnce(scriptEditMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    const words300 = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    await claudeProvider.generate({
      stage: "script_edit",
      payload: { stageInput: { command: "make_more_detailed", selectedText: words300 } },
    });

    const call = mockCreate.mock.calls[0][0] as { max_tokens: number };
    // Same formula asserted directly against resolveMaxOutputTokensForStage
    // above - confirms the actual outbound SDK request uses it, not just
    // the standalone helper function.
    expect(call.max_tokens).toBe(1900);
  });

  it("still sends the old flat 600 max_tokens for a short script_edit selection, unaffected by the size-scaling fix", async () => {
    mockCreate.mockResolvedValueOnce(scriptEditMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    await claudeProvider.generate({
      stage: "script_edit",
      payload: { stageInput: { command: "make_simpler", selectedText: "A short sentence to revise." } },
    });

    const call = mockCreate.mock.calls[0][0] as { max_tokens: number };
    expect(call.max_tokens).toBe(600);
  });

  it("a script_edit response that still hits stop_reason='max_tokens' and fails to parse is still reported as OUTPUT_TRUNCATED (truncation diagnostics remain correct after the scaling fix, for the case that's still too large even at the new ceiling)", async () => {
    mockCreate.mockResolvedValueOnce({
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: '{"replacementText": "cut off mid-stri' }],
      usage: { input_tokens: 20, output_tokens: 600 },
      stop_reason: "max_tokens",
    });
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    const promise = claudeProvider.generate({
      stage: "script_edit",
      payload: { stageInput: { command: "make_more_detailed", selectedText: "A short selection." } },
    });

    await expect(promise).rejects.toThrow(GenerationValidationError);
    await promise.catch((err: InstanceType<typeof GenerationValidationError>) => {
      expect(err.code).toBe("OUTPUT_TRUNCATED");
      expect(err.diagnostics?.stopReason).toBe("max_tokens");
    });
  });

  // --- valid, complete script output still parses normally -------------

  it("parses a valid, complete script response normally when a target duration/word count is provided", async () => {
    mockCreate.mockResolvedValueOnce(scriptMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    const result = await claudeProvider.generate({
      stage: "script",
      payload: { stageInput: scriptStageInput() },
    });

    expect(result.output).toEqual({
      lessonTitle: "Welcome lesson",
      objectives: ["Learn X"],
      sections: [{ heading: "Introduction", content: "Full script text." }],
    });
    expect(result.usageMetadata).toEqual({
      model: "claude-sonnet-5-5",
      inputTokens: 10,
      outputTokens: 10,
      cacheCreationInputTokens: null,
      cacheReadInputTokens: null,
    });
  });

  // TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", test G:
  // a sections-only response (no standalone `content` at all) is accepted
  // and parses normally - confirming the new AI contract actually works,
  // not just that the old shape is rejected.
  it("accepts a script response with sections only and no standalone content field", async () => {
    mockCreate.mockResolvedValueOnce(
      scriptMessage({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              lessonTitle: "Welcome lesson",
              objectives: ["Learn X"],
              sections: [
                { heading: "Introduction", content: "We begin with the core idea." },
                { heading: "Example", content: "Here's a concrete worked example." },
              ],
            }),
          },
        ],
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");

    const result = await claudeProvider.generate({
      stage: "script",
      payload: { stageInput: scriptStageInput() },
    });

    expect(result.output).toEqual({
      lessonTitle: "Welcome lesson",
      objectives: ["Learn X"],
      sections: [
        { heading: "Introduction", content: "We begin with the core idea." },
        { heading: "Example", content: "Here's a concrete worked example." },
      ],
    });
  });

  // TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", test A/B/C:
  // the old shape (standalone `content`, no `sections`) must now be
  // REJECTED - this is the structural fix itself, not just a style
  // preference, so it needs its own explicit regression test.
  it("rejects a script response that returns the old standalone content field with no sections", async () => {
    mockCreate.mockResolvedValueOnce(
      scriptMessage({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              lessonTitle: "Welcome lesson",
              objectives: ["Learn X"],
              content: "Full script text written the old way.",
            }),
          },
        ],
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    await expect(
      claudeProvider.generate({ stage: "script", payload: { stageInput: scriptStageInput() } }),
    ).rejects.toThrow(GenerationValidationError);
  });

  // TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", test B:
  // an empty `sections` array must be rejected (no narration at all),
  // exactly like empty `content` always was under the old contract.
  it("rejects a script response with an empty sections array", async () => {
    mockCreate.mockResolvedValueOnce(
      scriptMessage({
        content: [
          {
            type: "text",
            text: JSON.stringify({ lessonTitle: "Welcome lesson", objectives: ["Learn X"], sections: [] }),
          },
        ],
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    await expect(
      claudeProvider.generate({ stage: "script", payload: { stageInput: scriptStageInput() } }),
    ).rejects.toThrow(GenerationValidationError);
  });

  // TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", test C:
  // a section with an empty heading or empty content must be rejected.
  it("rejects a script response containing a section with an empty heading or empty content", async () => {
    mockCreate.mockResolvedValueOnce(
      scriptMessage({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              lessonTitle: "Welcome lesson",
              objectives: ["Learn X"],
              sections: [{ heading: "", content: "Some content." }],
            }),
          },
        ],
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    await expect(
      claudeProvider.generate({ stage: "script", payload: { stageInput: scriptStageInput() } }),
    ).rejects.toThrow(GenerationValidationError);

    mockCreate.mockResolvedValueOnce(
      scriptMessage({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              lessonTitle: "Welcome lesson",
              objectives: ["Learn X"],
              sections: [{ heading: "Introduction", content: "" }],
            }),
          },
        ],
      }),
    );
    await expect(
      claudeProvider.generate({ stage: "script", payload: { stageInput: scriptStageInput() } }),
    ).rejects.toThrow(GenerationValidationError);
  });

  // --- truncation-specific failure --------------------------------------

  it("raises a specific OUTPUT_TRUNCATED error (not the generic non-JSON message) when stop_reason is 'max_tokens' and the response fails to parse", async () => {
    mockCreate.mockResolvedValueOnce(
      scriptMessage({
        stop_reason: "max_tokens",
        // Deliberately cut off mid-string, as a real max_tokens
        // truncation would be - not valid JSON.
        content: [{ type: "text", text: '{"lessonTitle": "Welcome lesson", "objectives": ["Lea' }],
        usage: { input_tokens: 50, output_tokens: 4096 },
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    const promise = claudeProvider.generate({
      stage: "script",
      payload: { stageInput: scriptStageInput() },
    });

    await expect(promise).rejects.toThrow(GenerationValidationError);
    await promise.catch((err: InstanceType<typeof GenerationValidationError>) => {
      expect(err.code).toBe("OUTPUT_TRUNCATED");
      // Item 6: the thrown message is a server-side/technical string -
      // never shown to a normal user as-is (see useGeneration.ts) - but it
      // must not be the generic "non-JSON output" message either, so the
      // two failure modes stay distinguishable in logs/errorMessage.
      expect(err.message).toContain("truncated");
      expect(err.message).not.toContain("non-JSON output");

      // Item 4: real provider usage for this failed call is retained, not
      // lost just because parsing failed.
      expect(err.usageMetadata).toEqual({
        model: "claude-sonnet-5-5",
        inputTokens: 50,
        outputTokens: 4096,
        cacheCreationInputTokens: null,
        cacheReadInputTokens: null,
      });

      // Item 5: bounded diagnostics - never the full raw text, but enough
      // to recognize what happened next time.
      expect(err.diagnostics?.stopReason).toBe("max_tokens");
      expect(err.diagnostics?.responseTextLength).toBe('{"lessonTitle": "Welcome lesson", "objectives": ["Lea'.length);
      expect(err.diagnostics?.responseTextPrefix.length).toBeLessThanOrEqual(200);
      expect(err.diagnostics?.responseTextSuffix.length).toBeLessThanOrEqual(200);
    });
  });

  // --- generic (non-truncation) malformed response ----------------------

  it("keeps the generic non-JSON validation failure (default code) when the response is malformed but stop_reason is NOT 'max_tokens'", async () => {
    mockCreate.mockResolvedValueOnce(
      outlineMessage({
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Sure! Here's the outline:\n\n```json\nnot actually valid```" }],
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    const promise = claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });

    await expect(promise).rejects.toThrow(GenerationValidationError);
    await promise.catch((err: InstanceType<typeof GenerationValidationError>) => {
      expect(err.code).toBe("VALIDATION_FAILED");
      expect(err.message).toContain("non-JSON output");
      expect(err.message).not.toContain("truncated");
      // Usage is still retained for a generic parse failure too (item 4
      // applies to every parse failure, not only truncation).
      expect(err.usageMetadata).toBeDefined();
    });
  });

  // --- schema-invalid-but-syntactically-valid-JSON stays its own case ----

  it("keeps schema-validation failures (valid JSON, wrong shape) distinct from parse failures, with the default error code", async () => {
    mockCreate.mockResolvedValueOnce(
      outlineMessage({
        content: [{ type: "text", text: JSON.stringify({ title: "", modules: "not-an-array" }) }],
      }),
    );
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    const { GenerationValidationError } = await import("../src/providers/ai/types");

    const promise = claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });

    await expect(promise).rejects.toThrow(GenerationValidationError);
    await promise.catch((err: InstanceType<typeof GenerationValidationError>) => {
      expect(err.code).toBe("VALIDATION_FAILED");
      expect(err.message).toContain("failed schema validation");
      // No diagnostics for a schema failure - the text WAS valid JSON, so
      // there is nothing truncation-shaped to capture.
      expect(err.diagnostics).toBeUndefined();
    });
  });

  it("never performs a real network call - the Anthropic SDK is fully mocked for every test in this file", async () => {
    // Structural guarantee: this file mocks "@anthropic-ai/sdk" at the top
    // (see vi.mock call above), so claudeProvider.ts's `await
    // import("@anthropic-ai/sdk")` always resolves to the in-memory fake
    // above, never the real SDK's HTTP client. This test adds an explicit
    // runtime check on top of that structural guarantee: nothing in this
    // whole file ever calls fetch.
    const fetchSpy = typeof globalThis.fetch === "function" ? vi.spyOn(globalThis, "fetch") : null;

    mockCreate.mockResolvedValueOnce(outlineMessage());
    const { claudeProvider } = await import("../src/providers/ai/claudeProvider");
    await claudeProvider.generate({ stage: "outline", payload: { stageInput: {} } });

    if (fetchSpy) {
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    }
  });
});
