import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildExperimentPacket,
  CONSUMED_EXPERIMENT_IDS,
  expectedExperimentId,
  type ExperimentPacket,
} from "../src/lib/slides/liveExperiment/experimentPacket";
import {
  authorizationTemplate,
  toExperimentalAuthorization,
  type LiveAuthorizationArtifact,
} from "../src/lib/slides/liveExperiment/liveAuthorization";
import {
  createOneShotLedger,
  OneShotAlreadyConsumedError,
} from "../src/lib/slides/liveExperiment/oneShotLedger";
import { runLiveExperiment } from "../src/lib/slides/liveExperiment/liveExperimentRunner";
import {
  createLiveAnthropicClient,
  MissingApiKeyError,
} from "../src/lib/slides/liveExperiment/anthropicLiveClient";
import { main as cliMain } from "../src/lib/slides/liveExperiment/liveExperimentCli";
import {
  createClaudeMessagesTransport,
  type ClaudeMessagesClient,
} from "../src/lib/slides/planner/claudeMessagesTransport";
import {
  draftWireSchemaFingerprint,
  wireSchemaFingerprint,
} from "../src/lib/slides/planner/wireSchemaFingerprint";
import {
  AUTHORIZATION_PHRASE,
  checkAuthorization,
} from "../src/lib/slides/planner/realPlannerConfig";
import { PROPOSED_FIRST_RUN_CONFIG } from "../src/lib/slides/experiments/realPlanningDryRun";
import { buildScenario } from "../src/lib/slides/experiments/mockClaudeResponses";
import { draftWireJsonSchema } from "../src/lib/slides/planner/slidePlanDraftSchema";
import { renderSlidePlanV2 } from "../src/lib/slides/render/renderSlidePlanV2";
import { runGatedPlanning } from "../src/lib/slides/planner/realPlanningPipeline";
import {
  CONFIG,
  FIX,
  authFor,
  context,
  countNetworkCalls,
  fakeTransport,
  okResponse,
} from "./slideRealPlannerHelpers";

const thr = (fn: () => unknown): boolean => {
  try {
    fn();
  } catch {
    return true;
  }
  return false;
};

/** Everything here is offline: a fake client, temp directories outside the repo, a network spy. No key, no SDK call. */
interface Fake extends ClaudeMessagesClient {
  calls: { params: Record<string, unknown>; options: { maxRetries: number; timeout: number } }[];
  built: number;
  factory: () => ClaudeMessagesClient;
}
function fake(results: unknown[]): Fake {
  const f: Fake = {
    calls: [],
    built: 0,
    messages: {
      async create(params, options) {
        f.calls.push({ params, options });
        const r = results[f.calls.length - 1];
        if (r instanceof Error) throw r;
        return r;
      },
    },
    factory: () => {
      f.built++;
      return f;
    },
  };
  return f;
}
const message = (text: string, over: Record<string, unknown> = {}) => ({
  model: "claude-sonnet-5-5",
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  usage: { input_tokens: 9000, output_tokens: 3000 },
  ...over,
});
const planText = (name: "A" | "B" | "D") => buildScenario(name, context().index).plan;

let packetCache: { packet: ExperimentPacket; markdown: string } | null = null;
async function getPacket() {
  packetCache ??= await buildExperimentPacket();
  return packetCache;
}

function consent(a: LiveAuthorizationArtifact): LiveAuthorizationArtifact {
  return { ...a, confirmation: AUTHORIZATION_PHRASE, authorizedBy: "test-user" };
}

async function setup(
  over: {
    packet?: (p: ExperimentPacket) => unknown;
    auth?: (a: LiveAuthorizationArtifact) => unknown;
    noAuth?: boolean;
    mode?: string;
    responses?: unknown[];
    root?: string;
    noFactory?: boolean;
  } = {},
) {
  const { packet } = await getPacket();
  const root = over.root ?? mkdtempSync(join(tmpdir(), "p3b2b1-"));
  const f = fake(over.responses ?? [message(planText("A"))]);
  const base = consent(authorizationTemplate(packet));
  const run = (o: { out?: string; mode?: string; factory?: () => ClaudeMessagesClient } = {}) =>
    runLiveExperiment({
      mode: o.mode ?? over.mode ?? "LIVE",
      packet: over.packet ? over.packet(packet) : packet,
      authorization: over.noAuth ? null : over.auth ? over.auth(base) : base,
      stateDir: join(root, "state"),
      outputDir: join(root, o.out ?? "out"),
      ...(over.noFactory ? {} : { clientFactory: o.factory ?? f.factory }),
    });
  return { run, f, root, packet, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const noState = (root: string) =>
  !existsSync(join(root, "state")) || readdirSync(join(root, "state")).length === 0;

describe("P3B-2B.1 packet and canonical inputs", () => {
  it("recomputes the fingerprints from the real fixture and carries no consent", async () => {
    const { packet, markdown } = await getPacket();
    expect(packet.scriptFingerprint).toBe(
      "02f1f5b692b2148909a76626222a0c5602262549bb2d9fc9066b5c415f367d2c",
    );
    // A4-R3-1 changed the prompt: the fingerprint is recomputed, never the pre-R3-1 value, and the version moved on.
    expect(packet.promptFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(packet.promptFingerprint).not.toBe(
      "6753542216a12eba2c4bb415bfda5aed084fd9996ec5ef1c16970ec3123aeff2",
    );
    expect(packet.promptVersion).toBe("r3-1-slide-plan-prompt-1");
    expect(packet.modelId).toBe("claude-sonnet-5-5");
    expect(packet.executionStatus).toBe("NOT_EXECUTED");
    expect(packet.maxCalls).toBe(1);
    expect(packet.repairAllowed).toBe(false);
    expect(packet.compatibility.liveModelStructuredOutputs).toContain("UNVERIFIED");
    expect(packet.compatibility.adaptiveThinking).toContain("UNRESOLVED");
    expect(packet.estimatedMaxCostMicroUsd).toBeLessThanOrEqual(
      packet.authorizedSpendCeilingMicroUsd,
    );
    expect(/sk-ant|api[_-]?key/i.test(markdown + JSON.stringify(packet))).toBe(false);
    expect(markdown).toContain(FIX.script.sections[0]!.content);
  });

  it("the authorization template has BLANK consent and cannot be used as is", async () => {
    const { packet } = await getPacket();
    const t = authorizationTemplate(packet);
    expect(t.confirmation).toBe("");
    expect(t.authorizedBy).toBe("");
    expect(thr(() => toExperimentalAuthorization(t))).toBe(true);
  });
});

describe("P3B-2B.1 runner: every failure before dispatch means zero SDK requests", () => {
  const cases: [string, Parameters<typeof setup>[0], number][] = [
    ["missing authorization", { noAuth: true }, 6],
    ["invalid authorization (structure)", { auth: () => ({ nope: 1 }) }, 6],
    ["wrong confirmation phrase", { auth: (a) => ({ ...a, confirmation: "yes" }) }, 6],
    ["no named authorizer", { auth: (a) => ({ ...a, authorizedBy: " " }) }, 6],
    [
      "wrong model",
      { auth: (a) => ({ ...a, scope: { ...a.scope, modelId: "claude-opus-5-5" } }) },
      6,
    ],
    [
      "wrong script fingerprint",
      { auth: (a) => ({ ...a, scope: { ...a.scope, scriptFingerprint: "0".repeat(64) } }) },
      6,
    ],
    [
      "wrong prompt fingerprint",
      { auth: (a) => ({ ...a, scope: { ...a.scope, promptFingerprint: "0".repeat(64) } }) },
      6,
    ],
    ["wrong prompt version", { auth: (a) => ({ ...a, promptVersion: "other" }) }, 6],
    [
      "wrong output-token limit",
      { auth: (a) => ({ ...a, maxOutputTokens: a.maxOutputTokens - 1 }) },
      6,
    ],
    [
      "smaller spending ceiling",
      {
        auth: (a) => ({
          ...a,
          scope: { ...a.scope, maxEstimatedCostMicroUsd: a.scope.maxEstimatedCostMicroUsd - 1 },
        }),
      },
      6,
    ],
    [
      "larger spending ceiling",
      {
        auth: (a) => ({
          ...a,
          scope: { ...a.scope, maxEstimatedCostMicroUsd: a.scope.maxEstimatedCostMicroUsd + 1 },
        }),
      },
      6,
    ],
    ["wrong experiment id", { auth: (a) => ({ ...a, experimentId: "exp-0000000000000000" }) }, 6],
    ["repair authorized", { auth: (a) => ({ ...a, repairAuthorized: true }) }, 6],
    ["two calls authorized", { auth: (a) => ({ ...a, scope: { ...a.scope, maxCalls: 2 } }) }, 6],
    ["extra unknown field", { auth: (a) => ({ ...a, approvedByEnv: true }) }, 6],
    [
      "tampered packet fingerprint",
      { packet: (p) => ({ ...p, promptFingerprint: "f".repeat(64) }) },
      3,
    ],
    ["unknown fixture", { packet: (p) => ({ ...p, fixtureName: "real-customer-lesson" }) }, 2],
    ["unapproved model in packet", { packet: (p) => ({ ...p, modelId: "claude-opus-5-5" }) }, 4],
    ["unsupported packet model", { packet: (p) => ({ ...p, modelId: "claude-unknown" }) }, 4],
    ["token limit above hard ceiling", { packet: (p) => ({ ...p, maxOutputTokens: 16_001 }) }, 5],
    ["invalid token estimate", { packet: (p) => ({ ...p, maxOutputTokens: 0 }) }, 1],
    ["fractional token limit", { packet: (p) => ({ ...p, maxOutputTokens: 1.5 }) }, 1],
    [
      "spending ceiling above hard ceiling",
      { packet: (p) => ({ ...p, authorizedSpendCeilingMicroUsd: 500_001 }) },
      5,
    ],
    [
      "invalid spending ceiling",
      { packet: (p) => ({ ...p, authorizedSpendCeilingMicroUsd: -5 }) },
      1,
    ],
    ["packet with repair allowed", { packet: (p) => ({ ...p, repairAllowed: true }) }, 1],
    [
      "packet already marked executed",
      { packet: (p) => ({ ...p, executionStatus: "EXECUTED" }) },
      1,
    ],
    ["no client factory", { noFactory: true }, 10],
  ];
  for (const [name, over, step] of cases) {
    it(`refuses: ${name}`, async () => {
      const s = await setup(over);
      try {
        const net = await countNetworkCalls(async () => {
          const r = await s.run();
          expect(r.status).toBe("REFUSED_BEFORE_DISPATCH");
          expect(r.refusal?.step).toBe(step);
          expect(r.dispatchAttempted).toBe(false);
          expect(r.sdkRequestCount).toBe(0);
        });
        expect(net).toBe(0);
        expect(s.f.calls).toHaveLength(0);
        expect(s.f.built).toBe(0);
        expect(noState(s.root)).toBe(true);
      } finally {
        s.cleanup();
      }
    });
  }

  it("refuses when the estimated cost exceeds the ceiling (budget)", async () => {
    const base = (await getPacket()).packet;
    const tight: ExperimentPacket = { ...base, authorizedSpendCeilingMicroUsd: 1000 };
    tight.experimentId = expectedExperimentId({
      scriptFingerprint: tight.scriptFingerprint,
      promptFingerprint: tight.promptFingerprint,
      wireSchemaFingerprint: tight.wireSchemaFingerprint,
      promptVersion: tight.promptVersion,
      modelId: tight.modelId,
      maxOutputTokens: tight.maxOutputTokens,
      maxCalls: tight.maxCalls,
      maxEstimatedCostMicroUsd: 1000,
    });
    const s = await setup({
      packet: () => tight,
      auth: () => consent(authorizationTemplate(tight)),
    });
    try {
      const r = await s.run();
      expect(r.refusal?.step).toBe(8);
      expect(r.refusal?.code).toBe("budget");
      expect(s.f.built).toBe(0);
      expect(noState(s.root)).toBe(true);
    } finally {
      s.cleanup();
    }
  });

  it("unsafe state and output directories are refused", async () => {
    const s = await setup();
    try {
      const r1 = await runLiveExperiment({
        mode: "LIVE",
        packet: s.packet,
        authorization: consent(authorizationTemplate(s.packet)),
        stateDir: "relative/state",
        outputDir: join(s.root, "o2"),
        clientFactory: s.f.factory,
      });
      expect(r1.refusal?.code).toBe("unsafe-path");
      const r2 = await runLiveExperiment({
        mode: "LIVE",
        packet: s.packet,
        authorization: consent(authorizationTemplate(s.packet)),
        stateDir: join(s.root, "state"),
        outputDir: join(process.cwd(), "storage", "x"),
        clientFactory: s.f.factory,
      });
      expect(r2.refusal?.code).toBe("unsafe-path");
      expect(s.f.built).toBe(0);
    } finally {
      s.cleanup();
    }
  });
});

describe("P3B-2B.1 modes: offline and dry-run never construct a client", () => {
  it("only the exact string LIVE can dispatch", async () => {
    for (const mode of ["DRY_RUN", "OFFLINE", "live", "LIVE ", "", "true"]) {
      const s = await setup({ mode });
      try {
        const net = await countNetworkCalls(async () => {
          const r = await s.run();
          expect(r.status).toBe("READINESS_OK_NOT_DISPATCHED");
          expect(r.dispatchAttempted).toBe(false);
        });
        expect(net).toBe(0);
        expect(s.f.built).toBe(0);
        expect(s.f.calls).toHaveLength(0);
        expect(noState(s.root)).toBe(true);
      } finally {
        s.cleanup();
      }
    }
  });
});

describe("P3B-2B.1 runner: a valid authorization dispatches exactly one request", () => {
  it("sends the approved request once, then reports estimate and actual separately", async () => {
    const s = await setup();
    try {
      const net = await countNetworkCalls(async () => {
        const r = await s.run();
        expect(r.status).toBe("DISPATCHED");
        expect(r.pipelineStatus).toBe("PLAN_READY");
        expect(r.sdkRequestCount).toBe(1);
        expect(r.steps.map((x) => x.step)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15]);
        const sum = r.summary!;
        expect(sum.estimatedMaxCostMicroUsd).toBeGreaterThan(sum.actualCalculatedCostMicroUsd);
        expect(sum.actualCalculatedCostMicroUsd).toBe(48_000);
        expect(sum.actualExceededEstimate).toBe(false);
        expect(sum.humanApprovalEstablished).toBe(false);
        expect(sum.billingCaveat).toContain("not an invoice");
      });
      expect(net).toBe(0);
      expect(s.f.calls).toHaveLength(1);
      const { params, options } = s.f.calls[0]!;
      const { prompt } = context();
      expect(params.model).toBe("claude-sonnet-5-5");
      expect(params.max_tokens).toBe(PROPOSED_FIRST_RUN_CONFIG.maxOutputTokens);
      expect(params.system).toBe(prompt.system);
      expect(params.messages).toEqual([{ role: "user", content: prompt.user }]);
      expect(params.output_config).toEqual({
        format: { type: "json_schema", schema: draftWireJsonSchema() },
      });
      for (const k of ["temperature", "top_p", "top_k", "tools", "stream", "thinking"])
        expect(k in params).toBe(false);
      expect(options.maxRetries).toBe(0);
      expect(options.timeout).toBeGreaterThan(0);
      expect(existsSync(join(s.root, "state", `${s.packet.experimentId}.consumed.json`))).toBe(
        true,
      );
    } finally {
      s.cleanup();
    }
  });

  it("safe diagnostics hold no prompt, lesson text or secrets; sensitive content is in its own folder", async () => {
    const s = await setup();
    try {
      await s.run();
      const out = join(s.root, "out");
      const summary = readFileSync(join(out, "experiment-summary.json"), "utf8");
      expect(summary.includes(FIX.script.sections[1]!.content.slice(0, 40))).toBe(false);
      expect(summary.includes("sentence_index")).toBe(false);
      expect(/sk-ant|api[_-]?key|authorization|bearer/i.test(summary)).toBe(false);
      expect(readdirSync(join(out, "sensitive")).sort()).toEqual([
        "RETENTION.txt",
        "claude-response.txt",
        "review-packet.json",
      ]);
      const consumed = readFileSync(
        join(s.root, "state", `${s.packet.experimentId}.consumed.json`),
        "utf8",
      );
      expect(consumed).toContain("DISPATCH_ATTEMPTED");
      expect(/sk-ant|api[_-]?key/i.test(consumed)).toBe(false);
    } finally {
      s.cleanup();
    }
  });
});

describe("P3B-2B.1 durable one-shot protection", () => {
  it("a second run in a fresh 'process' (new ledger, same state dir) is refused with zero requests", async () => {
    const s = await setup();
    try {
      expect((await s.run({ out: "o1" })).status).toBe("DISPATCHED");
      const second = fake([message(planText("A"))]);
      const r = await s.run({ out: "o2", factory: second.factory });
      expect(r.status).toBe("REFUSED_BEFORE_DISPATCH");
      expect(r.refusal?.code).toBe("already-consumed");
      expect(r.refusal?.step).toBe(9);
      expect(second.built).toBe(0);
      expect(second.calls).toHaveLength(0);
      expect(s.f.calls).toHaveLength(1);
    } finally {
      s.cleanup();
    }
  });

  it("a timeout is NOT a reset: the attempt stays consumed and cannot be repeated", async () => {
    const timeout = Object.assign(new Error("slow"), { name: "APIConnectionTimeoutError" });
    const s = await setup({ responses: [timeout, message(planText("A"))] });
    try {
      const r = await s.run({ out: "o1" });
      expect(r.status).toBe("DISPATCHED");
      expect(r.pipelineStatus).toBe("TRANSPORT_ERROR");
      expect(r.dispatchAttempted).toBe(true);
      expect(s.f.calls).toHaveLength(1); // no retry
      const again = await s.run({ out: "o2" });
      expect(again.refusal?.code).toBe("already-consumed");
      expect(s.f.calls).toHaveLength(1);
    } finally {
      s.cleanup();
    }
  });

  it("concurrent consumption of the same experiment: exactly one winner", () => {
    const root = mkdtempSync(join(tmpdir(), "p3b2b1-race-"));
    try {
      const b = {
        modelId: "m",
        scriptFingerprint: "s",
        promptFingerprint: "p",
        wireSchemaFingerprint: "w",
        promptVersion: "v",
        maxOutputTokens: 1,
        maxEstimatedCostMicroUsd: 1,
        maxCalls: 1,
      };
      const ledgers = Array.from({ length: 8 }, () => createOneShotLedger(join(root, "state")));
      const wins = ledgers.filter((l) => {
        try {
          l.consume("exp-0123456789abcdef", b, "t");
          return true;
        } catch (e) {
          expect(e instanceof OneShotAlreadyConsumedError).toBe(true);
          return false;
        }
      });
      expect(wins).toHaveLength(1);
      expect(thr(() => createOneShotLedger(join(root, "state")).recordPath("../evil"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("losing the atomic race at dispatch time sends nothing", async () => {
    const s = await setup();
    try {
      const rival = createOneShotLedger(join(s.root, "state"));
      const r = await s.run({
        factory: () => {
          // another process consumes the experiment between the check and the dispatch
          rival.consume(
            s.packet.experimentId,
            {
              modelId: "m",
              scriptFingerprint: "s",
              promptFingerprint: "p",
              wireSchemaFingerprint: "w",
              promptVersion: "v",
              maxOutputTokens: 1,
              maxEstimatedCostMicroUsd: 1,
              maxCalls: 1,
            },
            "t",
          );
          return s.f.factory();
        },
      });
      expect(r.status).toBe("REFUSED_BEFORE_DISPATCH");
      expect(r.refusal?.code).toBe("already-consumed");
      expect(r.dispatchAttempted).toBe(false);
      expect(s.f.calls).toHaveLength(0);
    } finally {
      s.cleanup();
    }
  });

  it("a missing API key (client cannot be built) sends nothing and does not consume the experiment", async () => {
    const s = await setup();
    try {
      const r = await s.run({
        factory: () => {
          throw new MissingApiKeyError();
        },
      });
      expect(r.refusal?.code).toBe("client-unavailable");
      expect(r.dispatchAttempted).toBe(false);
      expect(noState(s.root)).toBe(true);
    } finally {
      s.cleanup();
    }
  });
});

describe("P3B-2B.1 failures after dispatch: one request, no retry, no repair, no fallback", () => {
  const err = (name: string, status?: number) =>
    Object.assign(new Error("secret sk-ant-XYZ headers prompt"), { name, status });
  const table: [string, unknown][] = [
    ["authentication", err("AuthenticationError", 401)],
    ["rate-limit", err("RateLimitError", 429)],
    ["overloaded", err("InternalServerError", 529)],
    ["network", err("APIConnectionError")],
    ["timeout", err("APIConnectionTimeoutError")],
  ];
  for (const [category, e] of table) {
    it(`${category}: stops after one request with a sanitized error`, async () => {
      const s = await setup({ responses: [e, message(planText("A"))] });
      try {
        const r = await s.run();
        expect(r.pipelineStatus).toBe("TRANSPORT_ERROR");
        expect(s.f.calls).toHaveLength(1);
        const text = JSON.stringify(r);
        expect(text).toContain(category);
        for (const x of ["sk-ant", "XYZ", "headers prompt"]) expect(text.includes(x)).toBe(false);
      } finally {
        s.cleanup();
      }
    });
  }

  it("refusal and truncation stop with usage still recorded; missing usage is never a zero-cost success", async () => {
    for (const [res, code, cost] of [
      [message("", { stop_reason: "refusal" }), "response-truncated", 48_000],
      [message('{"x":', { stop_reason: "max_tokens" }), "response-truncated", 48_000],
      [message("{}", { usage: undefined }), "response-usage-missing", 0],
      [message("{}", { content: [{ type: "tool_use" }] }), "response-empty", 48_000],
    ] as [unknown, string, number][]) {
      const s = await setup({ responses: [res, message(planText("A"))] });
      try {
        const r = await s.run();
        expect(r.pipelineStatus).toBe("RESPONSE_REJECTED");
        expect(r.summary!.diagnostics.some((d) => d.code === code)).toBe(true);
        expect(r.summary!.actualCalculatedCostMicroUsd).toBe(cost);
        expect(r.summary!.strictRenderAllowed).toBe(false);
        expect(s.f.calls).toHaveLength(1);
      } finally {
        s.cleanup();
      }
    }
  });

  it("usage far above the estimate is flagged, not hidden", async () => {
    const s = await setup({
      responses: [
        message(planText("A"), { usage: { input_tokens: 5_000_000, output_tokens: 3000 } }),
      ],
    });
    try {
      const r = await s.run();
      expect(r.summary!.actualCalculatedCostMicroUsd).toBeGreaterThan(
        r.summary!.estimatedMaxCostMicroUsd!,
      );
      expect(r.summary!.actualExceededEstimate).toBe(true);
    } finally {
      s.cleanup();
    }
  });
});

describe("P3B-2B.1 keeps P1/P2 gating (mock responses only)", () => {
  it("invalid JSON and schema-invalid JSON stop with no repair", async () => {
    for (const text of ["not json", '{"draftVersion":"p3a-draft-1"}']) {
      const s = await setup({ responses: [message(text), message(planText("A"))] });
      try {
        const r = await s.run();
        expect(r.pipelineStatus).toBe("STOPPED_INVALID_DRAFT");
        expect(s.f.calls).toHaveLength(1);
      } finally {
        s.cleanup();
      }
    }
  });

  it("P1 FAIL blocks; a valid plan reaches P1; review-required plans stay pending and refuse strict rendering", async () => {
    const fail = await setup({ responses: [message(planText("D"))] });
    const rev = await setup({ responses: [message(planText("B"))] });
    try {
      const rf = await fail.run();
      expect(rf.pipelineStatus).toBe("STOPPED_P1_FAIL");
      expect(rf.summary!.strictRenderAllowed).toBe(false);
      const rr = await rev.run();
      expect(rr.pipelineStatus).toBe("PLAN_READY");
      expect(rr.summary!.validationReadiness).toBe("PENDING_REVIEW_DECISIONS");
      expect(rr.summary!.strictRenderAllowed).toBe(false);
      const review = JSON.parse(
        readFileSync(join(rev.root, "out", "sensitive", "review-packet.json"), "utf8"),
      );
      expect(review).toBeDefined();
    } finally {
      fail.cleanup();
      rev.cleanup();
    }
  });

  it("P1 INCONCLUSIVE and stale-shaped approvals cannot unlock strict P2 rendering", async () => {
    const { index } = context();
    // INCONCLUSIVE needs a deck mixing in a legacy slide; the real validator + strict renderer must refuse it.
    const out = await runGatedPlanning({
      script: FIX.script,
      config: CONFIG,
      transport: fakeTransport([okResponse(buildScenario("B", index).plan)]),
      authorization: authFor(CONFIG),
    });
    const slides = out.planning!.accepted!.slides;
    const legacy = {
      ...structuredClone(slides[0]!),
      order: slides.length + 1,
      id: "legacy-slide",
    } as Record<string, unknown>;
    delete legacy.plan;
    const mixed = await renderSlidePlanV2({
      slides: [...slides, legacy],
      approvedScript: FIX.script,
      mode: "strict",
    });
    expect(mixed.success).toBe(false);
    expect(mixed.validationState).toBe("INCONCLUSIVE");
    const stale = await renderSlidePlanV2({
      slides,
      approvedScript: FIX.script,
      mode: "strict",
      reviewDecisions: [{ reviewItemId: "x", fingerprint: "stale", decision: "approved" }],
    });
    expect(stale.success).toBe(false);
    expect(stale.approvalEstablished).toBe(false);
  });
});

describe("P3B-2B.1 live client factory (constructs, never sends)", () => {
  it("does nothing at import, and a constructed client uses maxRetries 0 with zero network calls", async () => {
    const n = await countNetworkCalls(async () => {
      const c = createLiveAnthropicClient({
        timeoutMs: 1000,
        readApiKey: () => "test-key-not-real",
      });
      expect(c.configuredMaxRetries).toBe(0);
    });
    expect(n).toBe(0);
  });

  it("a missing or blank key fails closed without touching the network", async () => {
    for (const k of [undefined, "", "   "]) {
      const n = await countNetworkCalls(async () => {
        expect(thr(() => createLiveAnthropicClient({ timeoutMs: 1000, readApiKey: () => k }))).toBe(
          true,
        );
      });
      expect(n).toBe(0);
    }
  });
});

describe("P3B-2B.1 CLI never defaults to live", () => {
  it("help, packet and the template make zero network calls; run needs the explicit mode", async () => {
    const lines: string[] = [];
    const out = (s: string) => lines.push(s);
    const n = await countNetworkCalls(async () => {
      expect(await cliMain(["help"], out)).toBe(0);
      expect(await cliMain([], out)).toBe(0);
      expect(await cliMain(["packet"], out)).toBe(0);
      expect(await cliMain(["run"], out)).toBe(2);
      expect(await cliMain(["run", "--mode", "live"], out)).toBe(2);
      expect(await cliMain(["run", "--mode", "LIVE"], out)).toBe(2); // refuses: no inputs
      expect(await cliMain(["bogus"], out)).toBe(2);
    });
    expect(n).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("NOT_EXECUTED");
    expect(text.includes("sk-ant")).toBe(false);
  });
});

describe("P3B-2B.2A summary keeps sanitized provider diagnostics", () => {
  it("an HTTP 400 puts allowlisted fields in the summary and no secret, header, body or prompt text", async () => {
    const err = Object.assign(new Error("400 raw sk-ant-api03-LEAKLEAKLEAK Bearer LEAKTOKEN"), {
      name: "BadRequestError",
      status: 400,
      error: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "output_config.format.schema is not supported",
        },
      },
      request_id: "req_011CTESTrequestid03",
      headers: { authorization: "Bearer LEAKTOKEN", "x-api-key": "sk-ant-LEAK" },
    });
    const s = await setup({ responses: [err] });
    try {
      const r = await s.run({ out: "o400" });
      expect(r.pipelineStatus).toBe("TRANSPORT_ERROR");
      expect(r.summary!.transportErrorCategory).toBe("invalid-request");
      expect(r.summary!.providerError).toEqual({
        httpStatus: 400,
        errorType: "invalid_request_error",
        requestId: "req_011CTESTrequestid03",
        message: "output_config.format.schema is not supported",
      });
      const onDisk = readFileSync(join(s.root, "o400", "experiment-summary.json"), "utf8");
      const printed = JSON.stringify(r);
      // The printed result lists a step literally named "authorization", so only the on-disk summary gets that word.
      expect(/authorization/i.test(onDisk)).toBe(false);
      for (const text of [onDisk, printed]) {
        expect(/LEAK|sk-ant|bearer|x-api-key/i.test(text)).toBe(false);
        expect(text.includes(FIX.script.sections[1]!.content.slice(0, 40))).toBe(false);
        expect(text.includes("sentence_index")).toBe(false);
      }
      expect(s.f.calls).toHaveLength(1);
    } finally {
      s.cleanup();
    }
  });

  it("a failure with no provider body records only the HTTP status; success records null", async () => {
    const bare = Object.assign(new Error("x"), { name: "BadRequestError", status: 400 });
    const s = await setup({ responses: [bare] });
    try {
      const r = await s.run({ out: "obare" });
      expect(r.summary!.providerError).toEqual({ httpStatus: 400 });
    } finally {
      s.cleanup();
    }
    const ok = await setup();
    try {
      const r = await ok.run({ out: "ook" });
      expect(r.summary!.providerError).toBeNull();
    } finally {
      ok.cleanup();
    }
  });
});

describe("P3B-2B.2B wire schema fingerprint and experiment identity", () => {
  const HISTORICAL_ID = "exp-944d6ddfd42df18e";
  const HISTORICAL_PROMPT_FP = "6753542216a12eba2c4bb415bfda5aed084fd9996ec5ef1c16970ec3123aeff2";

  it("identical schemas fingerprint identically, any change changes it, key order does not matter", () => {
    const wire = draftWireJsonSchema();
    const fp = wireSchemaFingerprint(wire);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(wireSchemaFingerprint(JSON.parse(JSON.stringify(wire)))).toBe(fp);
    expect(draftWireSchemaFingerprint()).toBe(fp);
    const reordered = Object.fromEntries(Object.entries(wire).reverse());
    expect(wireSchemaFingerprint(reordered)).toBe(fp);
    const mutate = (f: (s: Record<string, unknown>) => void) => {
      const copy = JSON.parse(JSON.stringify(wire)) as Record<string, unknown>;
      f(copy);
      return wireSchemaFingerprint(copy);
    };
    const props = (s: Record<string, unknown>) => s.properties as Record<string, unknown>;
    const changed = [
      mutate((s) => {
        s.additionalProperties = true;
      }),
      mutate((s) => {
        (s.required as string[]).pop();
      }),
      mutate((s) => {
        s.description = "x";
      }),
      mutate((s) => {
        delete props(s)[Object.keys(props(s))[0]!];
      }),
      mutate((s) => {
        (s.required as string[]).reverse(); // array order is meaningful and is hashed
      }),
    ];
    for (const c of changed) expect(c).not.toBe(fp);
    expect(new Set([fp, ...changed]).size).toBe(changed.length + 1);
  });

  it("the packet carries the verified fingerprint, the new version and a new experiment id", async () => {
    const { packet, markdown } = await getPacket();
    expect(packet.packetVersion).toBe("p3b2b2-experiment-packet-2");
    expect(packet.wireSchemaFingerprint).toBe(draftWireSchemaFingerprint());
    expect(packet.experimentId).not.toBe(HISTORICAL_ID);
    expect(CONSUMED_EXPERIMENT_IDS).toContain(HISTORICAL_ID);
    expect(CONSUMED_EXPERIMENT_IDS.includes(packet.experimentId)).toBe(false);
    expect(packet.promptFingerprint).not.toBe(HISTORICAL_PROMPT_FP); // A4-R3-1 changed the prompt; the old fingerprint must not carry over
    expect(packet.compatibility.previousAttempt).toContain("UNCONFIRMED");
    expect(markdown).toContain(packet.wireSchemaFingerprint);
    expect(packet.experimentId).toBe(
      expectedExperimentId({
        scriptFingerprint: packet.scriptFingerprint,
        promptFingerprint: packet.promptFingerprint,
        wireSchemaFingerprint: packet.wireSchemaFingerprint,
        promptVersion: packet.promptVersion,
        modelId: packet.modelId,
        maxOutputTokens: packet.maxOutputTokens,
        maxCalls: packet.maxCalls,
        maxEstimatedCostMicroUsd: packet.authorizedSpendCeilingMicroUsd,
      }),
    );
  });

  it("the experiment id changes when the schema fingerprint changes (and when the packet version would)", async () => {
    const { packet } = await getPacket();
    const parts = {
      scriptFingerprint: packet.scriptFingerprint,
      promptFingerprint: packet.promptFingerprint,
      wireSchemaFingerprint: packet.wireSchemaFingerprint,
      promptVersion: packet.promptVersion,
      modelId: packet.modelId,
      maxOutputTokens: packet.maxOutputTokens,
      maxCalls: packet.maxCalls,
      maxEstimatedCostMicroUsd: packet.authorizedSpendCeilingMicroUsd,
    };
    const id = expectedExperimentId(parts);
    expect(id).toBe(packet.experimentId);
    expect(expectedExperimentId({ ...parts, wireSchemaFingerprint: "0".repeat(64) })).not.toBe(id);
    // the old identity formula (no schema term) cannot reproduce the new id either
    const { wireSchemaFingerprint: _omit, ...legacy } = parts;
    void _omit;
    expect(expectedExperimentId(legacy as typeof parts)).not.toBe(id);
  });

  it("a packet with an incorrect or missing fingerprint is refused before dispatch, with zero requests", async () => {
    for (const [name, mut] of [
      [
        "wrong fingerprint",
        (p: ExperimentPacket) => ({ ...p, wireSchemaFingerprint: "a".repeat(64) }),
      ],
      ["empty fingerprint", (p: ExperimentPacket) => ({ ...p, wireSchemaFingerprint: "" })],
      [
        "missing fingerprint",
        (p: ExperimentPacket) => {
          const { wireSchemaFingerprint: _w, ...rest } = p;
          void _w;
          return rest;
        },
      ],
      [
        "old packet version",
        (p: ExperimentPacket) => ({ ...p, packetVersion: "p3b2b1-experiment-packet-1" }),
      ],
    ] as const) {
      const s = await setup({ packet: mut });
      try {
        const r = await s.run({ out: "o" });
        expect(r.status, name).toBe("REFUSED_BEFORE_DISPATCH");
        expect(r.dispatchAttempted, name).toBe(false);
        expect(s.f.built, name).toBe(0);
        expect(s.f.calls, name).toHaveLength(0);
        expect(noState(s.root), name).toBe(true);
      } finally {
        s.cleanup();
      }
    }
  });

  it("a packet whose id was recomputed around a forged fingerprint still fails the runner's own recomputation", async () => {
    const { packet } = await getPacket();
    const forged: ExperimentPacket = { ...packet, wireSchemaFingerprint: "b".repeat(64) };
    forged.experimentId = expectedExperimentId({
      scriptFingerprint: forged.scriptFingerprint,
      promptFingerprint: forged.promptFingerprint,
      wireSchemaFingerprint: forged.wireSchemaFingerprint,
      promptVersion: forged.promptVersion,
      modelId: forged.modelId,
      maxOutputTokens: forged.maxOutputTokens,
      maxCalls: forged.maxCalls,
      maxEstimatedCostMicroUsd: forged.authorizedSpendCeilingMicroUsd,
    });
    const s = await setup({
      packet: () => forged,
      auth: () => consent(authorizationTemplate(forged)),
    });
    try {
      const r = await s.run({ out: "o" });
      expect(r.refusal?.code).toBe("wire-schema-mismatch");
      expect(r.dispatchAttempted).toBe(false);
      expect(s.f.calls).toHaveLength(0);
      expect(noState(s.root)).toBe(true);
    } finally {
      s.cleanup();
    }
  });

  it("the blank template binds the packet's schema fingerprint; consent is still never pre-filled", async () => {
    const { packet } = await getPacket();
    const t = authorizationTemplate(packet);
    expect(t.artifactVersion).toBe("p3b2b2-live-authorization-2");
    expect(t.scope.wireSchemaFingerprint).toBe(packet.wireSchemaFingerprint);
    expect(t.confirmation).toBe("");
    expect(t.authorizedBy).toBe("");
  });

  it("an authorization for another schema, with no schema, or from the old format is refused with zero requests", async () => {
    for (const [name, auth, code] of [
      [
        "other schema",
        (a: LiveAuthorizationArtifact) => ({
          ...a,
          scope: { ...a.scope, wireSchemaFingerprint: "c".repeat(64) },
        }),
        "authorization-mismatch",
      ],
      [
        "no schema field",
        (a: LiveAuthorizationArtifact) => {
          const { wireSchemaFingerprint: _w, ...scope } = a.scope;
          void _w;
          return { ...a, scope };
        },
        "authorization-invalid",
      ],
      [
        "old artifact version",
        (a: LiveAuthorizationArtifact) => ({
          ...a,
          artifactVersion: "p3b2b1-live-authorization-1",
        }),
        "authorization-invalid",
      ],
    ] as const) {
      const s = await setup({ auth });
      try {
        const r = await s.run({ out: "o" });
        expect(r.status, name).toBe("REFUSED_BEFORE_DISPATCH");
        expect(r.refusal?.step, name).toBe(6);
        expect(r.refusal?.code, name).toBe(code);
        expect(s.f.built, name).toBe(0);
        expect(s.f.calls, name).toHaveLength(0);
        expect(noState(s.root), name).toBe(true);
      } finally {
        s.cleanup();
      }
    }
  });

  it("the P3B-1 gate itself rejects a schema fingerprint that differs from the binding", async () => {
    const c = context();
    const cfg = { ...PROPOSED_FIRST_RUN_CONFIG };
    const auth = authFor(cfg);
    const good = {
      modelId: cfg.modelId,
      promptFingerprint: c.prompt.fingerprint,
      scriptFingerprint: c.fp,
      wireSchemaFingerprint: c.wireFp,
    };
    expect(checkAuthorization(auth, cfg, good, "plan").ok).toBe(true);
    const bad = checkAuthorization(
      auth,
      cfg,
      { ...good, wireSchemaFingerprint: "d".repeat(64) },
      "plan",
    );
    expect(bad.ok).toBe(false);
  });

  it("the transport refuses to send a schema that is not the authorized one, before building any client", async () => {
    const c = context();
    const f = fake([message("{}")]);
    const t = createClaudeMessagesTransport({
      config: PROPOSED_FIRST_RUN_CONFIG,
      authorization: authFor(PROPOSED_FIRST_RUN_CONFIG),
      bindings: {
        modelId: PROPOSED_FIRST_RUN_CONFIG.modelId,
        promptFingerprint: c.prompt.fingerprint,
        scriptFingerprint: c.fp,
        wireSchemaFingerprint: c.wireFp,
      },
      clientFactory: f.factory,
    });
    const tampered = { ...draftWireJsonSchema(), description: "tampered" };
    const err = await t
      .send({
        model: PROPOSED_FIRST_RUN_CONFIG.modelId,
        maxTokens: PROPOSED_FIRST_RUN_CONFIG.maxOutputTokens,
        system: "s",
        user: "u",
        outputSchema: tampered,
      })
      .catch((x: unknown) => x);
    expect(err instanceof Error && err.name.includes("gate")).toBe(true);
    expect(f.built).toBe(0);
    expect(f.calls).toHaveLength(0);
  });

  it("the original consumed experiment stays consumed and cannot be revived by the new identity", async () => {
    const s = await setup();
    try {
      // a record for the historical id, written the way the old runner wrote it
      const ledger = createOneShotLedger(join(s.root, "state"));
      ledger.consume(
        HISTORICAL_ID,
        {
          modelId: "claude-sonnet-5-5",
          scriptFingerprint: "s",
          promptFingerprint: "p",
          wireSchemaFingerprint: "w",
          promptVersion: "v",
          maxOutputTokens: 1,
          maxEstimatedCostMicroUsd: 1,
          maxCalls: 1,
        },
        "t",
      );
      const before = readFileSync(ledger.recordPath(HISTORICAL_ID), "utf8");
      // the new packet is a different experiment: it is not blocked by the old record and does not touch it
      const r = await s.run({ out: "o" });
      expect(r.status).toBe("DISPATCHED");
      expect(s.f.calls).toHaveLength(1);
      expect(readFileSync(ledger.recordPath(HISTORICAL_ID), "utf8")).toBe(before);
      expect(ledger.isConsumed(HISTORICAL_ID)).toBe(true);
      expect(ledger.isConsumed(s.packet.experimentId)).toBe(true);
      // and the old id itself can never be consumed again
      expect(() =>
        ledger.consume(
          HISTORICAL_ID,
          {
            modelId: "m",
            scriptFingerprint: "s",
            promptFingerprint: "p",
            wireSchemaFingerprint: "w",
            promptVersion: "v",
            maxOutputTokens: 1,
            maxEstimatedCostMicroUsd: 1,
            maxCalls: 1,
          },
          "t2",
        ),
      ).toThrow();
    } finally {
      s.cleanup();
    }
  });

  it("the summary records the schema fingerprint that was actually dispatched", async () => {
    const s = await setup();
    try {
      const r = await s.run({ out: "o" });
      expect(r.summary!.wireSchemaFingerprint).toBe(draftWireSchemaFingerprint());
      const sent = s.f.calls[0]!.params.output_config as { format: { schema: unknown } };
      expect(wireSchemaFingerprint(sent.format.schema)).toBe(r.summary!.wireSchemaFingerprint);
    } finally {
      s.cleanup();
    }
  });
});
