import { describe, expect, it } from "vitest";
import {
  AUTHORIZATION_PHRASE,
  createExperimentalAuthorization,
} from "../src/lib/slides/planner/realPlannerConfig";
import { createRealClaudeAdapter } from "../src/lib/slides/planner/realClaudeAdapter";
import { runGatedPlanning } from "../src/lib/slides/planner/realPlanningPipeline";
import { draftWireJsonSchema } from "../src/lib/slides/planner/slidePlanDraftSchema";
import { buildScenario } from "../src/lib/slides/experiments/mockClaudeResponses";
import { forgedMetadataRaw } from "../src/lib/slides/experiments/mockClaudeResponses";
import {
  CONFIG,
  FIX,
  REPAIR_CONFIG,
  authFor,
  context,
  countNetworkCalls,
  fakeTransport,
  okResponse,
  throwsAsync,
} from "./slideRealPlannerHelpers";

const run = (over: Partial<Parameters<typeof runGatedPlanning>[0]> = {}) =>
  runGatedPlanning({
    script: FIX.script,
    config: CONFIG,
    transport: fakeTransport([]),
    authorization: null,
    ...over,
  });

describe("P3B-1 authorization gates", () => {
  it("is disabled by default: no authorization means no request", async () => {
    const t = fakeTransport([okResponse("{}")]);
    const out = await run({ transport: t });
    expect(out.status).toBe("BLOCKED_BEFORE_REQUEST");
    expect(t.requests).toHaveLength(0);
    expect(out.requestCount).toBe(0);
    expect(out.diagnostics.some((d) => d.code === "gate-not-authorized")).toBe(true);
    expect(out.planning).toBeNull();
  });

  it("makes no network call on import, in the gated flow, or when blocked", async () => {
    const n = await countNetworkCalls(async () => {
      await run();
      await run({ authorization: authFor(CONFIG), transport: fakeTransport([okResponse("{}")]) });
    });
    expect(n).toBe(0);
  });

  it("does not fall back from a failed/blocked call to any mock or other source", async () => {
    const { index } = context();
    const out = await run({
      transport: fakeTransport([new Error("boom")]),
      authorization: authFor(CONFIG),
    });
    expect(out.status).toBe("TRANSPORT_ERROR");
    expect(out.planning).toBeNull();
    // the mock scenario text exists but is never substituted
    expect(buildScenario("A", index).plan.length).toBeGreaterThan(0);
    expect(out.strictRenderAllowed).toBe(false);
  });

  it("requires the exact confirmation phrase and an attributable name", async () => {
    const c = context();
    const scope = {
      modelId: CONFIG.modelId,
      promptFingerprint: c.prompt.fingerprint,
      scriptFingerprint: c.fp,
      wireSchemaFingerprint: c.wireFp,
      maxCalls: 1,
      maxEstimatedCostMicroUsd: CONFIG.maxEstimatedCostMicroUsd,
    };
    const e1 = await throwsAsync(() =>
      createExperimentalAuthorization({ confirmation: "yes", authorizedBy: "a", scope }),
    );
    const e2 = await throwsAsync(() =>
      createExperimentalAuthorization({
        confirmation: AUTHORIZATION_PHRASE,
        authorizedBy: " ",
        scope,
      }),
    );
    expect(e1).not.toBeNull();
    expect(e2).not.toBeNull();
  });

  it("rejects an authorization for a different prompt, model, or smaller scope", async () => {
    const t = fakeTransport([okResponse("{}")]);
    const wrongPrompt = await run({
      transport: t,
      authorization: authFor(CONFIG, { promptFingerprint: "0".repeat(64) }),
    });
    expect(wrongPrompt.status).toBe("BLOCKED_BEFORE_REQUEST");
    expect(wrongPrompt.diagnostics.some((d) => d.code === "gate-authorization-mismatch")).toBe(
      true,
    );
    // an authorization minted for a 1-call/low-cap scope cannot cover a bigger config
    const small = authFor({ ...CONFIG, maxEstimatedCostMicroUsd: 100_000 });
    const bigger = await run({ transport: t, authorization: small });
    expect(bigger.status).toBe("BLOCKED_BEFORE_REQUEST");
    expect(t.requests).toHaveLength(0);
  });

  it("an unsupported model fails closed even with an authorization", async () => {
    const cfg = { ...CONFIG, modelId: "claude-unknown-9" };
    const t = fakeTransport([okResponse("{}")]);
    const out = await run({ config: cfg, transport: t, authorization: authFor(cfg) });
    expect(out.status).toBe("BLOCKED_BEFORE_REQUEST");
    expect(t.requests).toHaveLength(0);
  });

  it("with a valid authorization exactly ONE request is made for the first-run policy", async () => {
    const { index } = context();
    const t = fakeTransport([okResponse(buildScenario("A", index).plan)]);
    const out = await run({ transport: t, authorization: authFor(CONFIG) });
    expect(out.status).toBe("PLAN_READY");
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]?.model).toBe("claude-sonnet-5-5");
    expect(t.requests[0]?.maxTokens).toBe(CONFIG.maxOutputTokens);
  });

  it("never repairs automatically, even after an invalid response", async () => {
    const { index } = context();
    const t = fakeTransport([
      okResponse(forgedMetadataRaw(index)),
      okResponse(buildScenario("A", index).plan),
    ]);
    const out = await run({ transport: t, authorization: authFor(CONFIG) });
    expect(out.status).toBe("STOPPED_INVALID_DRAFT");
    expect(t.requests).toHaveLength(1);
  });

  it("a repair needs BOTH the config switch and a separate authorization", async () => {
    const { index } = context();
    const bad = okResponse(forgedMetadataRaw(index));
    const good = okResponse(buildScenario("A", index).plan);
    // requested, config allows, but the authorization does not cover repair
    const t1 = fakeTransport([bad, good]);
    const o1 = await run({
      config: REPAIR_CONFIG,
      transport: t1,
      authorization: authFor(REPAIR_CONFIG, { repair: false }),
      requestRepair: true,
    });
    expect(o1.repairBlocked).toBe(true);
    expect(t1.requests).toHaveLength(1);
    expect(o1.diagnostics.some((d) => d.code === "gate-repair-not-authorized")).toBe(true);
    // requested but the config forbids it (first-run policy)
    const t2 = fakeTransport([bad, good]);
    const o2 = await run({
      transport: t2,
      authorization: authFor(CONFIG, { repair: true }),
      requestRepair: true,
    });
    expect(o2.repairBlocked).toBe(true);
    expect(t2.requests).toHaveLength(1);
    // fully authorized: exactly one repair
    const t3 = fakeTransport([bad, good, good]);
    const o3 = await run({
      config: REPAIR_CONFIG,
      transport: t3,
      authorization: authFor(REPAIR_CONFIG, { repair: true }),
      requestRepair: true,
    });
    expect(o3.status).toBe("PLAN_READY");
    expect(t3.requests).toHaveLength(2);
    expect(o3.requestCount).toBe(2);
  });

  it("does not retry on a transport error, rate limit or timeout", async () => {
    for (const status of [429, 529, undefined]) {
      const err = Object.assign(new Error("secret sk-ant-XYZ x-api-key: abc"), { status });
      const t = fakeTransport([err, okResponse("{}")]);
      const out = await run({ transport: t, authorization: authFor(CONFIG) });
      expect(out.status).toBe("TRANSPORT_ERROR");
      expect(t.requests).toHaveLength(1);
      const text = JSON.stringify(out.diagnostics);
      expect(text.includes("sk-ant")).toBe(false);
      expect(text.includes("x-api-key")).toBe(false);
    }
  });

  it("the adapter allows one plan call only and never a repair before a plan", async () => {
    const t = fakeTransport([okResponse("{}"), okResponse("{}")]);
    const a = createRealClaudeAdapter({
      config: REPAIR_CONFIG,
      transport: t,
      authorization: authFor(REPAIR_CONFIG, { repair: true }),
      bindings: {
        modelId: REPAIR_CONFIG.modelId,
        promptFingerprint: context().prompt.fingerprint,
        scriptFingerprint: context().fp,
        wireSchemaFingerprint: context().wireFp,
      },
      outputSchema: draftWireJsonSchema(),
    });
    const early = await a.call({ kind: "repair", system: "s", user: "u" });
    expect(early.status).toBe("blocked-before-request");
    const first = await a.call({ kind: "plan", system: "s", user: "u" });
    expect(first.status).toBe("completed");
    const second = await a.call({ kind: "plan", system: "s", user: "u" });
    expect(second.status).toBe("blocked-before-request");
    expect(a.requestCount()).toBe(1);
  });
});
