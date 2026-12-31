import { describe, expect, it } from "vitest";
import {
  categorizeError,
  ClaudeTransportError,
  createClaudeMessagesTransport,
  mapMessageResponse,
  type ClaudeMessagesClient,
} from "../src/lib/slides/planner/claudeMessagesTransport";
import { runGatedPlanning } from "../src/lib/slides/planner/realPlanningPipeline";
import { draftWireJsonSchema } from "../src/lib/slides/planner/slidePlanDraftSchema";
import {
  buildScenario,
  forgedMetadataRaw,
} from "../src/lib/slides/experiments/mockClaudeResponses";
import { runRealPlanningDryRun } from "../src/lib/slides/experiments/realPlanningDryRun";
import { planOffline } from "../src/lib/slides/planner/offlinePlanningPipeline";
import { createOfflineClaudeAdapter } from "../src/lib/slides/planner/offlineClaudeAdapter";
import {
  AUTHORIZATION_PHRASE,
  createExperimentalAuthorization,
} from "../src/lib/slides/planner/realPlannerConfig";
import { renderSlidePlanV2 } from "../src/lib/slides/render/renderSlidePlanV2";
import { CONFIG, FIX, authFor, context, countNetworkCalls } from "./slideRealPlannerHelpers";

interface FakeClient extends ClaudeMessagesClient {
  calls: { params: Record<string, unknown>; options: { maxRetries: number; timeout: number } }[];
  built: number;
}

/** A fake Anthropic client: replays results in order (an Error is thrown). No SDK, no network, no key. */
function fakeClient(results: unknown[]): { factory: () => FakeClient; client: FakeClient } {
  const client: FakeClient = {
    calls: [],
    built: 0,
    messages: {
      async create(params, options) {
        client.calls.push({ params, options });
        const r = results[client.calls.length - 1];
        if (r instanceof Error) throw r;
        return r;
      },
    },
  };
  return {
    client,
    factory: () => {
      client.built++;
      return client;
    },
  };
}

const message = (text: string, over: Record<string, unknown> = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5-5",
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  usage: { input_tokens: 9000, output_tokens: 3000 },
  ...over,
});

function setup(results: unknown[], over: { auth?: boolean; config?: typeof CONFIG } = {}) {
  const config = over.config ?? CONFIG;
  const c = context();
  const f = fakeClient(results);
  const transport = createClaudeMessagesTransport({
    config,
    authorization: over.auth === false ? null : authFor(config),
    bindings: {
      modelId: config.modelId,
      promptFingerprint: c.prompt.fingerprint,
      scriptFingerprint: c.fp,
      wireSchemaFingerprint: c.wireFp,
    },
    clientFactory: f.factory,
  });
  return { ...f, transport, config };
}

const run = (t: ReturnType<typeof setup>, auth = authFor(t.config)) =>
  runGatedPlanning({
    script: FIX.script,
    config: t.config,
    transport: t.transport,
    authorization: auth,
  });

const sendReq = (over: Record<string, unknown> = {}) => ({
  model: "claude-sonnet-5-5",
  maxTokens: CONFIG.maxOutputTokens,
  system: "SYSTEM",
  user: "USER",
  outputSchema: draftWireJsonSchema(),
  ...over,
});

describe("P3B-2A Claude Messages transport (offline, fake client)", () => {
  it("sends exactly one correctly shaped structured-output request", async () => {
    const s = setup([message("{}")]);
    await s.transport.send(sendReq());
    expect(s.client.calls).toHaveLength(1);
    const { params, options } = s.client.calls[0]!;
    expect(Object.keys(params).sort()).toEqual([
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "system",
    ]);
    expect(params.model).toBe("claude-sonnet-5-5");
    expect(params.max_tokens).toBe(CONFIG.maxOutputTokens);
    expect(params.system).toBe("SYSTEM");
    expect(params.messages).toEqual([{ role: "user", content: "USER" }]);
    expect(params.output_config).toEqual({
      format: { type: "json_schema", schema: draftWireJsonSchema() },
    });
    for (const k of ["temperature", "top_p", "top_k", "thinking", "tools", "stream"])
      expect(k in params).toBe(false);
    // SDK-level retries are disabled: they would be hidden extra paid requests
    expect(options.maxRetries).toBe(0);
    expect(options.timeout).toBeGreaterThan(0);
  });

  it("sends the real P3A prompts unmodified through the adapter", async () => {
    const { index, prompt } = context();
    const s = setup([message(buildScenario("A", index).plan)]);
    const out = await run(s);
    expect(out.status).toBe("PLAN_READY");
    expect(s.client.calls).toHaveLength(1);
    expect(s.client.calls[0]!.params.system).toBe(prompt.system);
    expect(s.client.calls[0]!.params.messages).toEqual([{ role: "user", content: prompt.user }]);
    expect(out.actualUsage).toEqual([{ inputTokens: 9000, outputTokens: 3000 }]);
    expect(out.actualCostMicroUsd).toBe(48_000);
  });

  it("maps text, usage, stop reason and model; ignores thinking blocks", () => {
    const r = mapMessageResponse({
      content: [
        { type: "thinking", thinking: "..." },
        { type: "text", text: '{"a":' },
        { type: "text", text: "1}" },
      ],
      stop_reason: "end_turn",
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3 },
    });
    expect(r.rawText).toBe('{"a":1}');
    expect(r.stopReason).toBe("end_turn");
    expect(r.model).toBe("claude-sonnet-5-5");
    expect(r.usage).toEqual({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3 });
  });

  it("malformed or unexpected content becomes empty text; usage is still passed through", () => {
    for (const bad of [
      { content: [], stop_reason: "end_turn" },
      { content: "text", stop_reason: "end_turn" },
      { content: [{ type: "tool_use", id: "x" }], stop_reason: "end_turn" },
      { content: [{ type: "text", text: 5 }], stop_reason: "end_turn" },
      { content: [null], stop_reason: "end_turn" },
    ]) {
      const r = mapMessageResponse({ ...bad, usage: { input_tokens: 5, output_tokens: 5 } });
      expect(r.rawText).toBe("");
      expect(r.usage).toEqual({ input_tokens: 5, output_tokens: 5 });
    }
    expect(mapMessageResponse(null).rawText).toBe("");
    expect(mapMessageResponse("x").usage).toBeUndefined();
  });

  it("refusal, truncation, empty content, wrong model and missing usage are rejected by the adapter (usage kept)", async () => {
    const cases: [unknown, string][] = [
      [message("", { stop_reason: "refusal" }), "response-truncated"],
      [message('{"x":', { stop_reason: "max_tokens" }), "response-truncated"],
      [message("", { content: [] }), "response-empty"],
      [message("{}", { content: [{ type: "tool_use" }] }), "response-empty"],
      [message("{}", { model: "claude-other" }), "response-model-mismatch"],
      [message("{}", { usage: undefined }), "response-usage-missing"],
    ];
    for (const [res, code] of cases) {
      const s = setup([res]);
      const out = await run(s);
      expect(out.status).toBe("RESPONSE_REJECTED");
      expect(out.diagnostics.some((d) => d.code === code)).toBe(true);
      expect(s.client.calls).toHaveLength(1);
    }
    // billed tokens are not hidden when the answer is refused
    const s = setup([message("", { stop_reason: "refusal" })]);
    const out = await run(s);
    expect(out.actualCostMicroUsd).toBe(48_000);
  });

  it("invalid JSON and schema-invalid JSON stop at the draft stage with no repair or retry", async () => {
    for (const text of ["not json", JSON.stringify({ draftVersion: "p3a-draft-1" })]) {
      const s = setup([message(text), message("{}")]);
      const out = await run(s);
      expect(out.status).toBe("STOPPED_INVALID_DRAFT");
      expect(s.client.calls).toHaveLength(1);
    }
  });

  it("classifies SDK failures without keeping messages, headers or bodies", async () => {
    const mk = (name: string, status?: number) =>
      Object.assign(new Error("boom sk-ant-SECRET x-api-key: abc prompt text"), { name, status });
    const table: [Error, string][] = [
      [mk("AuthenticationError", 401), "authentication"],
      [mk("PermissionDeniedError", 403), "permission"],
      [mk("RateLimitError", 429), "rate-limit"],
      [mk("InternalServerError", 529), "overloaded"],
      [mk("InternalServerError", 500), "server-error"],
      [mk("BadRequestError", 400), "invalid-request"],
      [mk("APIConnectionTimeoutError"), "timeout"],
      [mk("APIConnectionError"), "network"],
    ];
    for (const [err, category] of table) {
      expect(categorizeError(err).category).toBe(category);
      const s = setup([err, message("{}")]);
      const out = await run(s);
      expect(out.status).toBe("TRANSPORT_ERROR");
      expect(s.client.calls).toHaveLength(1); // no retry
      const text = JSON.stringify(out.diagnostics);
      expect(text).toContain(category);
      for (const secret of ["sk-ant", "SECRET", "x-api-key", "prompt text", "boom"])
        expect(text.includes(secret)).toBe(false);
    }
  });

  it("a gate error carries no provider text and no secrets", async () => {
    const s = setup([message("{}")], { auth: false });
    const e = (await s.transport.send(sendReq()).catch((x: unknown) => x)) as ClaudeTransportError;
    expect(e instanceof ClaudeTransportError).toBe(true);
    expect(e.category).toBe("gate");
    expect(/sk-ant|api[_-]?key/i.test(e.message)).toBe(false);
  });
});

describe("P3B-2A authorization boundary (zero SDK calls unless fully authorized)", () => {
  it("no authorization -> the client is never even constructed", async () => {
    const s = setup([message("{}")], { auth: false });
    const out = await runGatedPlanning({
      script: FIX.script,
      config: s.config,
      transport: s.transport,
      authorization: null,
    });
    expect(out.status).toBe("BLOCKED_BEFORE_REQUEST");
    expect(s.client.calls).toHaveLength(0);
    expect(s.client.built).toBe(0);
  });

  it("wrong model / prompt fingerprint / script fingerprint / smaller scope -> zero SDK calls", async () => {
    const c = context();
    const base = {
      modelId: CONFIG.modelId,
      promptFingerprint: c.prompt.fingerprint,
      scriptFingerprint: c.fp,
      wireSchemaFingerprint: c.wireFp,
      maxCalls: CONFIG.maxCalls,
      maxEstimatedCostMicroUsd: CONFIG.maxEstimatedCostMicroUsd,
    };
    for (const scope of [
      { ...base, modelId: "claude-opus-5-5" },
      { ...base, promptFingerprint: "0".repeat(64) },
      { ...base, scriptFingerprint: "1".repeat(64) },
      { ...base, maxEstimatedCostMicroUsd: CONFIG.maxEstimatedCostMicroUsd - 1 },
    ]) {
      const s = setup([message("{}")]);
      const auth = createExperimentalAuthorization({
        confirmation: AUTHORIZATION_PHRASE,
        authorizedBy: "t",
        scope,
      });
      const out = await run(s, auth);
      expect(out.status).toBe("BLOCKED_BEFORE_REQUEST");
      expect(s.client.calls).toHaveLength(0);
      expect(s.client.built).toBe(0);
    }
  });

  it("the transport re-verifies on its own: a direct send with a mismatched authorization is refused", async () => {
    const c = context();
    const f = fakeClient([message("{}")]);
    const t = createClaudeMessagesTransport({
      config: CONFIG,
      authorization: authFor(CONFIG, { promptFingerprint: "0".repeat(64) }),
      bindings: {
        modelId: CONFIG.modelId,
        promptFingerprint: c.prompt.fingerprint,
        scriptFingerprint: c.fp,
        wireSchemaFingerprint: c.wireFp,
      },
      clientFactory: f.factory,
    });
    const e = await t.send(sendReq()).catch((x: unknown) => x);
    expect(e instanceof ClaudeTransportError).toBe(true);
    expect(f.client.built).toBe(0);
    expect(f.client.calls).toHaveLength(0);
  });

  it("a request that differs from the authorized config (model, max tokens) is refused", async () => {
    for (const over of [
      { model: "claude-opus-5-5" },
      { maxTokens: CONFIG.maxOutputTokens + 1 },
      { outputSchema: {} },
    ]) {
      const s = setup([message("{}")]);
      const e = await s.transport.send(sendReq(over)).catch((x: unknown) => x);
      expect(e instanceof ClaudeTransportError).toBe(true);
      expect(s.client.calls).toHaveLength(0);
      expect(s.client.built).toBe(0);
    }
  });

  it("insufficient budget -> zero SDK calls", async () => {
    const cfg = { ...CONFIG, maxEstimatedCostMicroUsd: 1000 };
    const s = setup([message("{}")], { config: cfg });
    const out = await run(s);
    expect(out.status).toBe("BLOCKED_BEFORE_REQUEST");
    expect(s.client.calls).toHaveLength(0);
    expect(s.client.built).toBe(0);
  });

  it("offline pipeline and dry-run never reach the SDK or the network", async () => {
    const s = setup([message("{}")]);
    const { index, prompt } = context();
    const n = await countNetworkCalls(async () => {
      await planOffline({
        script: FIX.script,
        index,
        prompt,
        adapter: createOfflineClaudeAdapter({ plan: buildScenario("A", index).plan }),
        allowRepair: false,
      });
      await runRealPlanningDryRun();
    });
    expect(n).toBe(0);
    expect(s.client.calls).toHaveLength(0);
    expect(s.client.built).toBe(0);
  });

  it("valid authorization with the injected fake -> exactly one fake request", async () => {
    const { index } = context();
    const s = setup([message(buildScenario("A", index).plan), message("{}")]);
    const n = await countNetworkCalls(async () => {
      const out = await run(s);
      expect(out.status).toBe("PLAN_READY");
      expect(out.requestCount).toBe(1);
    });
    expect(n).toBe(0);
    expect(s.client.calls).toHaveLength(1);
    expect(s.client.built).toBe(1);
  });

  it("a second adapter-level call is refused (one-call default) even with a working fake", async () => {
    const { index } = context();
    const s = setup([message(forgedMetadataRaw(index)), message(buildScenario("A", index).plan)]);
    const out = await run(s);
    expect(out.status).toBe("STOPPED_INVALID_DRAFT");
    expect(s.client.calls).toHaveLength(1);
  });
});

describe("P3B-2A keeps P1/P2 behavior (mock responses only)", () => {
  it("Claude output stays untrusted; FAIL blocks; review items stay pending; strict render refused", async () => {
    const { index } = context();
    const fail = await run(setup([message(buildScenario("D", index).plan)]));
    expect(fail.status).toBe("STOPPED_P1_FAIL");
    expect(fail.strictRenderAllowed).toBe(false);
    const forged = await run(setup([message(forgedMetadataRaw(index))]));
    expect(forged.diagnostics.some((d) => d.code === "forbidden-key")).toBe(true);
    const rev = await run(setup([message(buildScenario("B", index).plan)]));
    expect(rev.readiness).toBe("PENDING_REVIEW_DECISIONS");
    const r = await renderSlidePlanV2({
      slides: rev.planning!.accepted!.slides,
      approvedScript: FIX.script,
      mode: "strict",
      reviewDecisions: [{ decision: "approved" }],
    });
    expect(r.success).toBe(false);
    expect(r.approvalEstablished).toBe(false);
  });

  it("reordered narration and unknown ids are rejected", async () => {
    const { index } = context();
    for (const name of ["G", "C"] as const) {
      const out = await run(setup([message(buildScenario(name, index).plan)]));
      expect(out.status).not.toBe("PLAN_READY");
    }
  });
});
