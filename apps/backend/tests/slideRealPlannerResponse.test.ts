import { describe, expect, it } from "vitest";
import {
  createRealClaudeAdapter,
  rawResponseLimit,
} from "../src/lib/slides/planner/realClaudeAdapter";
import { runGatedPlanning } from "../src/lib/slides/planner/realPlanningPipeline";
import { draftWireJsonSchema } from "../src/lib/slides/planner/slidePlanDraftSchema";
import {
  buildScenario,
  forgedMetadataRaw,
  validExactQuoteDraft,
} from "../src/lib/slides/experiments/mockClaudeResponses";
import {
  CONFIG,
  FIX,
  authFor,
  context,
  fakeTransport,
  okResponse,
} from "./slideRealPlannerHelpers";

const go = (res: ReturnType<typeof okResponse>) =>
  runGatedPlanning({
    script: FIX.script,
    config: CONFIG,
    transport: fakeTransport([res]),
    authorization: authFor(CONFIG),
  });

/** Replaces every `sentenceIds` array's first id in a draft (for forged / foreign id tests). */
function mutate(draft: unknown, fn: (o: Record<string, unknown>) => void): string {
  const copy = JSON.parse(JSON.stringify(draft)) as unknown;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      fn(v as Record<string, unknown>);
      Object.values(v as Record<string, unknown>).forEach(walk);
    }
  };
  walk(copy);
  return JSON.stringify(copy);
}

describe("P3B-1 response handling (all output is untrusted)", () => {
  it("a valid draft is accepted only as untrusted data, never as approval", async () => {
    const { index } = context();
    const out = await go(okResponse(buildScenario("A", index).plan));
    expect(out.status).toBe("PLAN_READY");
    expect(out.planning?.accepted).not.toBeNull();
    expect(out.approval?.status).not.toBe(undefined);
    // the adapter marks the text untrusted and creates no authoritative fields itself
    const a = createRealClaudeAdapter({
      config: CONFIG,
      transport: fakeTransport([okResponse("{}")]),
      authorization: authFor(CONFIG),
      bindings: {
        modelId: CONFIG.modelId,
        promptFingerprint: context().prompt.fingerprint,
        scriptFingerprint: context().fp,
        wireSchemaFingerprint: context().wireFp,
      },
      outputSchema: draftWireJsonSchema(),
    });
    const r = await a.call({ kind: "plan", system: "s", user: "u" });
    expect(r.status).toBe("completed");
    if (r.status === "completed") {
      expect(r.untrusted).toBe(true);
      expect(Object.keys(r).sort()).toEqual([
        "actual",
        "kind",
        "rawText",
        "status",
        "stopReason",
        "untrusted",
      ]);
    }
  });

  it("rejects invalid JSON without repair or retry", async () => {
    const out = await go(okResponse("not json {"));
    expect(out.status).toBe("STOPPED_INVALID_DRAFT");
    expect(out.requestCount).toBe(1);
    expect(out.diagnostics.some((d) => d.code === "draft-json-invalid")).toBe(true);
  });

  it("rejects an oversized raw response", async () => {
    const out = await go(okResponse("x".repeat(rawResponseLimit(CONFIG.maxOutputTokens) + 1)));
    expect(out.status).toBe("RESPONSE_REJECTED");
    expect(out.diagnostics.some((d) => d.code === "response-oversized")).toBe(true);
    expect(out.planning).toBeNull();
  });

  it("blocks a truncated or incomplete response (max_tokens, null, other stop reasons)", async () => {
    const { index } = context();
    const valid = buildScenario("A", index).plan;
    for (const stopReason of ["max_tokens", null, "refusal", "tool_use", "pause_turn"]) {
      const out = await go(okResponse(valid, { stopReason }));
      expect(out.status).toBe("RESPONSE_REJECTED");
      expect(out.diagnostics.some((d) => d.code === "response-truncated")).toBe(true);
      expect(out.planning).toBeNull();
    }
  });

  it("blocks a different answering model, missing usage and an empty body", async () => {
    const { index } = context();
    const valid = buildScenario("A", index).plan;
    const m = await go(okResponse(valid, { model: "claude-other" }));
    expect(m.diagnostics.some((d) => d.code === "response-model-mismatch")).toBe(true);
    const u = await go(okResponse(valid, { usage: undefined }));
    expect(u.diagnostics.some((d) => d.code === "response-usage-missing")).toBe(true);
    const e = await go(okResponse("  "));
    expect(e.status).toBe("RESPONSE_REJECTED");
    expect([m.status, u.status]).toEqual(["RESPONSE_REJECTED", "RESPONSE_REJECTED"]);
  });

  it("rejects forged authoritative metadata and does not strip it", async () => {
    const { index } = context();
    const out = await go(okResponse(forgedMetadataRaw(index)));
    expect(out.status).toBe("STOPPED_INVALID_DRAFT");
    expect(out.diagnostics.some((d) => d.code === "forbidden-key")).toBe(true);
    expect(out.planning?.accepted ?? null).toBeNull();
  });

  it("rejects unknown, foreign and malformed sentence ids", async () => {
    const { index } = context();
    const draft = validExactQuoteDraft(index);
    for (const forged of ["zzzzzzzz-S999", "00000000-S001", "S001", ""]) {
      let done = false;
      const raw = mutate(draft, (o) => {
        if (!done && Array.isArray(o.sentenceIds) && o.sentenceIds.length > 0) {
          o.sentenceIds = [forged];
          done = true;
        }
      });
      const out = await go(okResponse(raw));
      expect(out.status).not.toBe("PLAN_READY");
      expect(out.planning?.accepted ?? null).toBeNull();
    }
  });

  it("rejects duplicate sentence ids inside one selection", async () => {
    const { index } = context();
    let done = false;
    const raw = mutate(validExactQuoteDraft(index), (o) => {
      if (!done && Array.isArray(o.sentenceIds) && o.sentenceIds.length > 0) {
        o.sentenceIds = [o.sentenceIds[0], o.sentenceIds[0]];
        done = true;
      }
    });
    const out = await go(okResponse(raw));
    expect(out.status).not.toBe("PLAN_READY");
  });

  it("rejects reordered narration (never silently sorted)", async () => {
    const { index } = context();
    const out = await go(okResponse(buildScenario("G", index).plan));
    expect(out.status).not.toBe("PLAN_READY");
    expect(out.diagnostics.some((d) => d.code === "out-of-order-selection")).toBe(true);
  });

  it("rejects an unsupported layout", async () => {
    const { index } = context();
    const raw = mutate(validExactQuoteDraft(index), (o) => {
      if (typeof o.layoutIntent === "string") o.layoutIntent = "hero-banner";
    });
    const out = await go(okResponse(raw));
    expect(out.status).toBe("STOPPED_INVALID_DRAFT");
    expect(out.planning?.accepted ?? null).toBeNull();
  });

  it("rejects unexpected provenance values", async () => {
    const { index } = context();
    const raw = mutate(validExactQuoteDraft(index), (o) => {
      if (o.provenance === "exact-quote") o.provenance = "user-approved-addition";
    });
    const out = await go(okResponse(raw));
    expect(out.status).not.toBe("PLAN_READY");
  });
});
