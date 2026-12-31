import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";

/**
 * Covers:
 *  (3) env.ts's AI_PROVIDER=anthropic startup gate on ANTHROPIC_API_KEY -
 *      all three cases (mock/no-key ok, anthropic/no-key throws,
 *      anthropic/key ok).
 *  (2) The explicit "mock stays the safe default" regression: with no
 *      AI_PROVIDER env var set at all, env.AI_PROVIDER is "mock" and
 *      getAiProvider("mock") resolves to the mock provider.
 *  (1) Provider selection reaching an actual created generation job:
 *      AI_PROVIDER=mock -> job.provider "mock"; AI_PROVIDER=anthropic ->
 *      job.provider "anthropic" + job.model === env.ANTHROPIC_MODEL.
 *
 * Because env.ts validates (and can throw) at MODULE LOAD time, every case
 * that varies AI_PROVIDER/ANTHROPIC_API_KEY uses vi.resetModules() followed
 * by a dynamic re-import, so each case gets its own fresh module evaluation
 * of config/env.ts (and everything that statically imports it) against the
 * process.env values set for that case - never a cached instance from an
 * earlier case in this file.
 *
 * None of this ever calls the Anthropic SDK or makes a network request:
 * the "anthropic" job-creation case below only exercises job-creation-time
 * provider/model bookkeeping (generation.service.ts's createGenerationJob)
 * - it never runs the worker/poller, so ClaudeProvider.generate() is never
 * invoked and ANTHROPIC_API_KEY is never actually used for a request.
 */

describe("env.ts - Anthropic provider startup validation", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("AI_PROVIDER=mock (default) with no ANTHROPIC_API_KEY does not throw at import time", async () => {
    delete process.env.AI_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;

    const { env } = await import("../src/config/env");
    expect(env.AI_PROVIDER).toBe("mock");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("AI_PROVIDER=anthropic with no ANTHROPIC_API_KEY throws a clear startup error", async () => {
    process.env.AI_PROVIDER = "anthropic";
    delete process.env.ANTHROPIC_API_KEY;

    await expect(import("../src/config/env")).rejects.toThrow(
      /ANTHROPIC_API_KEY is required when AI_PROVIDER=anthropic/,
    );
  });

  it("AI_PROVIDER=anthropic with ANTHROPIC_API_KEY set does not throw", async () => {
    process.env.AI_PROVIDER = "anthropic";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-configured-key";

    const { env } = await import("../src/config/env");
    expect(env.AI_PROVIDER).toBe("anthropic");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-test-configured-key");
  });
});

describe("mock provider stays the safe default (regression)", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("with no AI_PROVIDER env var set at all, env.AI_PROVIDER is 'mock' and getAiProvider('mock') resolves the mock provider", async () => {
    delete process.env.AI_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;

    const { env } = await import("../src/config/env");
    expect(env.AI_PROVIDER).toBe("mock");

    const { getAiProvider } = await import("../src/providers/ai/registry");
    const provider = getAiProvider(env.AI_PROVIDER);
    // provider.name is a cosmetic/internal label on the AiProvider
    // object (unchanged since Task 3A - see mockProvider.ts), separate
    // from the registry KEY used here and persisted to
    // GenerationJob.provider (see generation.service.ts's
    // createGenerationJob, which writes env.AI_PROVIDER verbatim, never
    // provider.name). The actual "resolves the mock provider" regression
    // this test guards is that the registry key lookup succeeds and
    // returns the real mock provider instance, not a particular '.name'
    // string.
    expect(provider.name).toBe("mock-ai-provider");
  });
});

describe("env.ts - TARGET_GROSS_MARGIN / USD_PER_CREDIT validation (design decision 2)", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("defaults to the documented example margin (50%) and $0.01 per credit when unset", async () => {
    delete process.env.TARGET_GROSS_MARGIN;
    delete process.env.USD_PER_CREDIT;

    const { env } = await import("../src/config/env");
    expect(env.TARGET_GROSS_MARGIN).toBe(0.5);
    expect(env.USD_PER_CREDIT).toBe(0.01);
  });

  it("accepts an explicitly configured gross margin and USD-per-credit value", async () => {
    process.env.TARGET_GROSS_MARGIN = "0.35";
    process.env.USD_PER_CREDIT = "0.02";

    const { env } = await import("../src/config/env");
    expect(env.TARGET_GROSS_MARGIN).toBe(0.35);
    expect(env.USD_PER_CREDIT).toBe(0.02);
  });

  it("rejects a negative TARGET_GROSS_MARGIN with a clear error", async () => {
    process.env.TARGET_GROSS_MARGIN = "-0.1";

    await expect(import("../src/config/env")).rejects.toThrow(/Environment validation failed/);
  });

  it("rejects a TARGET_GROSS_MARGIN of 1 or more (would imply infinite/undefined price)", async () => {
    process.env.TARGET_GROSS_MARGIN = "1";

    await expect(import("../src/config/env")).rejects.toThrow(/Environment validation failed/);
  });

  it("rejects a zero or negative USD_PER_CREDIT with a clear error", async () => {
    process.env.USD_PER_CREDIT = "0";

    await expect(import("../src/config/env")).rejects.toThrow(/Environment validation failed/);
  });
});

describe("provider selection reaches a created generation job", () => {
  const ORIGINAL_ENV = { ...process.env };

  // Fresh module graph per case (so it picks up the env vars set just
  // before calling this), mirroring tests/generation.test.ts's harness
  // (fake Prisma + the real Express app), but built via dynamic import
  // since env.ts's singleton must be re-evaluated per case here.
  async function setupAppWithFakePrisma() {
    vi.doMock("../src/lib/prisma", async () => {
      const fake = await import("./helpers/fake-prisma");
      return { prisma: fake.prisma };
    });
    const { createApp } = await import("../src/app");
    const fakePrisma = await import("./helpers/fake-prisma");
    const http = await import("./helpers/http");
    const billing = await import("../src/modules/billing/billing.service");
    fakePrisma.resetFakeDb();
    return {
      app: createApp(),
      db: fakePrisma.db,
      signInAsMock: http.signInAsMock,
      grantCredits: billing.grantCredits,
    };
  }

  // Unlike every other describe block in this file (which only re-imports
  // tiny, shallow modules - config/env.ts, providers/ai/registry.ts),
  // this block's setupAppWithFakePrisma() dynamically re-imports the
  // *entire* app module graph (every routes/controller/service module
  // app.ts pulls in transitively - courses, generation, billing,
  // identity, sources, canonicalBrief, research, strategy, outline,
  // scripts, slides - several dozen files) from scratch, under a brand
  // new vi.resetModules() generation, via vi.doMock + dynamic import - a
  // pattern no other test file in this suite uses (they all use a
  // hoisted, file-level vi.mock + a single top-level await import(),
  // paid once for the whole file, because they never need to vary
  // AI_PROVIDER per test the way this file does).
  //
  // Whichever test first triggers that full-graph import inside this
  // describe block pays a real, one-off cost completely unrelated to the
  // behavior under test: parsing/transforming every one of those files
  // for the first time this test runner has ever needed them, which is
  // dominated by disk I/O (and, per the bug report, antivirus/real-time
  // scanning overhead on the user's Windows machine) rather than any
  // actual async business logic. vi.resetModules() only clears the
  // *evaluated module instance* registry between tests in this block -
  // it does not clear the underlying transform cache - so paying this
  // cost exactly once, here, before either timed test runs, is what
  // keeps it from landing inside whichever test happens to run first's
  // own 5s test timeout. The two tests below remain untouched: same
  // assertions, same (default) per-test timeout - this hook carries its
  // own, explicitly longer timeout because "transform every file the
  // app imports, for the first time" is strictly a tooling/cold-start
  // cost, not part of what either test is verifying.
  beforeAll(async () => {
    // Root-cause fix (regression introduced by the adjacent "TARGET_GROSS_MARGIN
    // / USD_PER_CREDIT validation" describe block above): that block's last
    // few tests deliberately make config/env.ts's module evaluation THROW
    // (invalid TARGET_GROSS_MARGIN/USD_PER_CREDIT, to prove fail-fast
    // validation), each immediately followed by its own `afterEach`
    // restoring `process.env` to valid values. But restoring `process.env`
    // does NOT clear vitest/vite-node's dynamic-import MODULE cache: a
    // module whose top-level evaluation threw is cached as permanently
    // rejected for that resolved id until `vi.resetModules()` runs again -
    // an ESM module-record semantic, independent of `process.env`'s
    // current contents. This beforeAll previously called
    // `setupAppWithFakePrisma()` (which transitively imports config/env.ts
    // via ../src/app) BEFORE resetting modules, so its first import here
    // replayed that stale rejection even though `process.env` was already
    // back to a valid state - "Environment validation failed" despite a
    // clean, valid environment at the time of the call. Resetting modules
    // FIRST, unconditionally, makes this beforeAll correct regardless of
    // what any earlier describe block left cached, rather than relying on
    // every preceding block to end with a successful import.
    vi.resetModules();
    await setupAppWithFakePrisma();
    vi.resetModules();
  }, 30000);

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("job created with AI_PROVIDER=mock (default) is recorded with provider 'mock'", async () => {
    delete process.env.AI_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;

    const request = (await import("supertest")).default;
    const { app, db, signInAsMock, grantCredits } = await setupAppWithFakePrisma();

    const auth = await signInAsMock(app, "provsel-mock@example.com");
    const user = db.users.find((u: { id: string; email: string }) => u.email === "provsel-mock@example.com");
    const workspace = db.workspaces.find((w: { id: string; ownerId: string }) => w.ownerId === user?.id);
    await grantCredits(workspace!.id, 1000);

    const courseRes = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Provider Selection Course (mock)" });
    const courseId = courseRes.body.course.id as string;

    const quoteRes = await request(app)
      .post(`/api/generation/courses/${courseId}/quotes`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ stage: "generic_infra_test_stage" });
    const quote = quoteRes.body.quote as { id: string };

    const jobRes = await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ quoteId: quote.id, idempotencyKey: "provsel-mock-key" });

    expect(jobRes.status).toBe(201);
    const jobRow = db.generationJobs.find((j: { id: string }) => j.id === jobRes.body.job.id) as
      | { provider: string; model: string }
      | undefined;
    expect(jobRow?.provider).toBe("mock");
    expect(jobRow?.model).toBe("mock");
  });

  it("job created with AI_PROVIDER=anthropic is recorded with provider 'anthropic' and the configured model", async () => {
    process.env.AI_PROVIDER = "anthropic";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-provider-selection";

    const request = (await import("supertest")).default;
    const { app, db, signInAsMock, grantCredits } = await setupAppWithFakePrisma();
    const { env } = await import("../src/config/env");

    const auth = await signInAsMock(app, "provsel-anthropic@example.com");
    const user = db.users.find((u: { id: string; email: string }) => u.email === "provsel-anthropic@example.com");
    const workspace = db.workspaces.find((w: { id: string; ownerId: string }) => w.ownerId === user?.id);
    await grantCredits(workspace!.id, 1000);

    const courseRes = await request(app)
      .post("/api/courses")
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ title: "Provider Selection Course (anthropic)" });
    const courseId = courseRes.body.course.id as string;

    const quoteRes = await request(app)
      .post(`/api/generation/courses/${courseId}/quotes`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ stage: "generic_infra_test_stage" });
    const quote = quoteRes.body.quote as { id: string };

    const jobRes = await request(app)
      .post(`/api/generation/courses/${courseId}/jobs`)
      .set("Cookie", auth.cookieHeader)
      .set("X-CSRF-Token", auth.csrfToken)
      .send({ quoteId: quote.id, idempotencyKey: "provsel-anthropic-key" });

    expect(jobRes.status).toBe(201);
    const jobRow = db.generationJobs.find((j: { id: string }) => j.id === jobRes.body.job.id) as
      | { provider: string; model: string }
      | undefined;
    expect(jobRow?.provider).toBe("anthropic");
    expect(jobRow?.model).toBe(env.ANTHROPIC_MODEL);

    // No worker poll is run in this test - only job-creation-time
    // provider/model selection is exercised, so ClaudeProvider.generate()
    // is never invoked and no network call / API key use occurs.
  });

  it(
    "real-provider quote gets a conservative token-based ceiling (not the flat rate), and the job's actualCreditsUsed is persisted and exposed on the wire after success (design decisions 6/8)",
    async () => {
      process.env.AI_PROVIDER = "anthropic";
      process.env.ANTHROPIC_API_KEY = "sk-ant-test-real-pricing";

      // claudeProvider.ts dynamically imports "@anthropic-ai/sdk" only
      // inside getClient(), the first time generate() actually runs - so
      // mocking it here, before that call happens below, fully replaces
      // the SDK with an in-memory fake. No real network request is ever
      // made in this test (verified implicitly: the fake client has no
      // transport at all).
      const mockCreate = vi.fn().mockResolvedValue({
        model: "claude-sonnet-5-5",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              recommendations: [],
              clarificationQuestions: [],
            }),
          },
        ],
        usage: { input_tokens: 500, output_tokens: 200 },
      });
      class MockAnthropic {
        messages = { create: mockCreate };
        constructor(_opts: unknown) {}
      }
      vi.doMock("@anthropic-ai/sdk", () => ({ default: MockAnthropic }));

      const request = (await import("supertest")).default;
      const { app, db, signInAsMock, grantCredits } = await setupAppWithFakePrisma();
      const { pollOnce } = await import("../src/modules/generation/generation.worker");
      const pricing = await import("../src/providers/ai/pricing");

      const auth = await signInAsMock(app, "real-pricing@example.com");
      const user = db.users.find((u: { id: string; email: string }) => u.email === "real-pricing@example.com");
      const workspace = db.workspaces.find((w: { id: string; ownerId: string }) => w.ownerId === user?.id);
      await grantCredits(workspace!.id, 1000);

      const courseRes = await request(app)
        .post("/api/courses")
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ title: "Real Pricing Course" });
      const courseId = courseRes.body.course.id as string;

      await request(app)
        .patch(`/api/courses/${courseId}/intake`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({
          estimatedLengthHours: 10,
          destinationPlatform: "udemy",
          targetAudience: "Beginner developers learning to code",
          description: "A friendly introduction to programming fundamentals.",
          intakeDraft: {
            audienceAndGoals: {
              audienceExpertiseLevel: "beginner",
              learningOutcomes: ["Understand the basics of the language"],
            },
            styleAndConstraints: { teachingStyle: "Conversational and hands-on" },
          },
        });
      const completeRes = await request(app)
        .post(`/api/courses/${courseId}/intake/complete`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({});
      expect(completeRes.status).toBe(200);

      // --- Item J: quote/reservation calculation -----------------------
      const quoteRes = await request(app)
        .post(`/api/generation/courses/${courseId}/quotes`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ stage: "brief_analysis" });
      expect(quoteRes.status).toBe(201);
      const quote = quoteRes.body.quote as {
        id: string;
        estimatedCredits: number;
        costDriversJson: Record<string, unknown>;
      };

      // Not the Task 3A flat rate - a real, auditable ceiling computed from
      // an assumed-worst-case token pair (see generation.service.ts).
      expect(quote.estimatedCredits).not.toBe(100);
      expect(quote.estimatedCredits).toBeGreaterThan(0);
      expect(quote.costDriversJson.pricingModel).toBe("real-usage-ceiling-v1");
      expect(quote.costDriversJson.model).toBe("anthropic:claude-sonnet-5-5");
      expect(quote.costDriversJson.maxOutputTokens).toBe(4096);
      expect(typeof quote.costDriversJson.estimatedInputTokens).toBe("number");
      expect(quote.costDriversJson.estimatedInputTokens as number).toBeGreaterThan(0);
      expect(typeof quote.costDriversJson.providerUsdCost).toBe("number");
      expect(quote.costDriversJson.targetGrossMargin).toBe(0.5);
      expect(quote.costDriversJson.usdPerCredit).toBe(0.01);

      // --- Item M: actualCreditsUsed persistence + wire exposure -------
      const jobRes = await request(app)
        .post(`/api/generation/courses/${courseId}/jobs`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ quoteId: quote.id, idempotencyKey: "real-pricing-key" });
      expect(jobRes.status).toBe(201);
      const jobId = jobRes.body.job.id as string;

      // Before the worker runs, actualCreditsUsed is null on both the DB
      // row and the wire payload (job result not yet known).
      expect(jobRes.body.job.actualCreditsUsed).toBeNull();

      const worked = await pollOnce("test-worker-real-pricing");
      expect(worked).toBe(true);

      const jobRow = db.generationJobs.find((j: { id: string }) => j.id === jobId) as
        | { status: string; actualCreditsUsed: number | null }
        | undefined;
      expect(jobRow?.status).toBe("SUCCEEDED");

      // Real usage from the mocked response: 500 input + 200 output tokens.
      const expectedCredits = pricing.usageToCredits("anthropic", "claude-sonnet-5-5", {
        inputTokens: 500,
        outputTokens: 200,
      });
      expect(jobRow?.actualCreditsUsed).toBe(expectedCredits);
      expect(expectedCredits).toBeLessThanOrEqual(quote.estimatedCredits); // the ceiling held

      const jobAfterRes = await request(app)
        .get(`/api/generation/jobs/${jobId}`)
        .set("Cookie", auth.cookieHeader);
      expect(jobAfterRes.status).toBe(200);
      expect(jobAfterRes.body.job.actualCreditsUsed).toBe(expectedCredits);
      expect(jobAfterRes.body.job.status).toBe("succeeded");
    },
    15000,
  );

  // TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS",
  // item D (and the task's CRITICAL requirement): the script-stage quote's
  // `maxOutputTokens` ceiling and the real ClaudeProvider request's actual
  // `max_tokens` must come from the exact same calculation - never two
  // independently-maintained numbers that could drift apart (e.g. a quote
  // reserving for 4096 output tokens while the provider is actually
  // allowed to generate more).
  it(
    "the script stage's quote maxOutputTokens matches the actual max_tokens ClaudeProvider sends for the SAME input (quote/provider budget parity)",
    async () => {
      process.env.AI_PROVIDER = "anthropic";
      process.env.ANTHROPIC_API_KEY = "sk-ant-test-script-budget-parity";

      const create = vi.fn().mockResolvedValue({
        model: "claude-sonnet-5-5",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              lessonTitle: "Variables",
              objectives: ["Understand variables"],
              // TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE":
              // scriptAiOutputSchema no longer accepts a standalone
              // `content` field - `sections` is required/non-empty.
              sections: [{ heading: "Introduction", content: "Full script content." }],
            }),
          },
        ],
        usage: { input_tokens: 50, output_tokens: 60 },
      });
      class MockAnthropic {
        messages = { create };
        constructor(_opts: unknown) {}
      }
      vi.doMock("@anthropic-ai/sdk", () => ({ default: MockAnthropic }));

      const request = (await import("supertest")).default;
      const { app, db, signInAsMock, grantCredits } = await setupAppWithFakePrisma();
      const { pollOnce } = await import("../src/modules/generation/generation.worker");
      const { computeScriptMaxOutputTokens } = await import("../src/providers/ai/claudeProvider");

      const auth = await signInAsMock(app, "script-budget-parity@example.com");
      const user = db.users.find((u: { id: string; email: string }) => u.email === "script-budget-parity@example.com");
      const workspace = db.workspaces.find((w: { id: string; ownerId: string }) => w.ownerId === user?.id);
      await grantCredits(workspace!.id, 1000);

      const courseRes = await request(app)
        .post("/api/courses")
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ title: "Script Budget Parity Course" });
      const courseId = courseRes.body.course.id as string;

      // Seed the minimum approved-upstream-artifact chain scripts.service.ts's
      // buildScriptInputSnapshot requires, with a 20-minute lesson duration.
      const briefId = `cbv-${courseId}-v1`;
      db.canonicalBriefVersions.push({
        id: briefId,
        courseId,
        version: 1,
        basisBriefVersionId: null,
        contentJson: {},
        aiAnalysisJson: null,
        status: "APPROVED",
        confirmedAt: new Date(),
        createdAt: new Date(),
      });
      const strategyId = `sv-${courseId}-v1`;
      db.strategyVersions.push({
        id: strategyId,
        courseId,
        canonicalBriefVersionId: briefId,
        researchRunId: null,
        generationJobId: null,
        version: 1,
        inputsJson: null,
        strategyJson: {},
        approvalStatus: "APPROVED",
        selectedOptionId: null,
        approvedAt: new Date(),
        createdAt: new Date(),
      });
      const outlineVersionId = `ov-${courseId}-v1`;
      db.outlineVersions.push({
        id: outlineVersionId,
        courseId,
        canonicalBriefVersionId: briefId,
        researchRunId: null,
        strategyVersionId: strategyId,
        generationJobId: null,
        version: 1,
        title: "Outline v1",
        summary: null,
        status: "APPROVED",
        totalDuration: 20,
        createdAt: new Date(),
      });
      const moduleId = `mod-${courseId}-v1`;
      db.modules.push({
        id: moduleId,
        courseId,
        outlineVersionId,
        order: 1,
        title: "Module 1",
        objective: "Module objective",
        duration: 20,
      });
      const lessonId = `lesson-${courseId}-v1`;
      db.lessons.push({
        id: lessonId,
        courseId,
        moduleId,
        order: 1,
        title: "Variables",
        objective: "Understand variables",
        duration: 20,
        metadataJson: null,
        approvedScriptVersionId: null,
      });
      const course = db.courses.find((c: { id: string }) => c.id === courseId)!;
      (course as { approvedStrategyVersionId: string | null }).approvedStrategyVersionId = strategyId;
      (course as { approvedOutlineVersionId: string | null }).approvedOutlineVersionId = outlineVersionId;

      const quoteRes = await request(app)
        .post(`/api/generation/courses/${courseId}/quotes`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ stage: "script", stageInput: { lessonId } });
      expect(quoteRes.status).toBe(201);
      const quote = quoteRes.body.quote as { id: string; costDriversJson: Record<string, unknown> };

      // 20 minutes * 150 words/minute = 3000 words -> the SAME formula the
      // provider itself will use below.
      const expectedMaxOutputTokens = computeScriptMaxOutputTokens(3000);
      expect(quote.costDriversJson.maxOutputTokens).toBe(expectedMaxOutputTokens);
      // Confirms this task's fix actually changed something observable for
      // script specifically (not just re-asserting the untouched default).
      expect(quote.costDriversJson.maxOutputTokens).not.toBe(4096);

      const jobRes = await request(app)
        .post(`/api/generation/courses/${courseId}/jobs`)
        .set("Cookie", auth.cookieHeader)
        .set("X-CSRF-Token", auth.csrfToken)
        .send({ quoteId: quote.id, idempotencyKey: "script-budget-parity-key" });
      expect(jobRes.status).toBe(201);

      const worked = await pollOnce("test-worker-script-budget-parity");
      expect(worked).toBe(true);

      const sentRequest = create.mock.calls[0][0] as { max_tokens: number };
      expect(sentRequest.max_tokens).toBe(expectedMaxOutputTokens);
    },
    15000,
  );
});

describe("resolveProviderForStage - slides is never routed to a real LLM provider", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  // Unit-tests generation.service.ts's resolveProviderForStage directly
  // (rather than through the full quote/job HTTP flow), since driving the
  // "slides" stage through that flow for real requires an approved script
  // version on an actual lesson - orthogonal plumbing this guard doesn't
  // need in order to be exercised. This is the exact function
  // createGenerationJob calls to decide what to write onto
  // GenerationJob.provider/model.
  it("resolves 'slides' to provider/model 'mock' even when AI_PROVIDER=anthropic", async () => {
    process.env.AI_PROVIDER = "anthropic";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-slides-guard";

    const { resolveProviderForStage } = await import("../src/modules/generation/generation.service");

    expect(resolveProviderForStage("slides")).toEqual({ provider: "mock", model: "mock" });
  });

  it("resolves every other stage to env.AI_PROVIDER/env.ANTHROPIC_MODEL when AI_PROVIDER=anthropic", async () => {
    process.env.AI_PROVIDER = "anthropic";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-slides-guard";

    const { env } = await import("../src/config/env");
    const { resolveProviderForStage } = await import("../src/modules/generation/generation.service");

    for (const stage of ["brief_analysis", "research", "strategy", "outline", "script"]) {
      expect(resolveProviderForStage(stage)).toEqual({ provider: "anthropic", model: env.ANTHROPIC_MODEL });
    }
  });

  it("resolves every stage (including 'slides') to 'mock'/'mock' when AI_PROVIDER=mock", async () => {
    delete process.env.AI_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;

    const { resolveProviderForStage } = await import("../src/modules/generation/generation.service");

    for (const stage of ["brief_analysis", "research", "strategy", "outline", "script", "slides"]) {
      expect(resolveProviderForStage(stage)).toEqual({ provider: "mock", model: "mock" });
    }
  });
});
