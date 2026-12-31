import { buildSentenceIndex, scriptFingerprint } from "../src/lib/slides/planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../src/lib/slides/planner/slidePlanPrompt";
import {
  createExperimentalAuthorization,
  AUTHORIZATION_PHRASE,
  type ExperimentalAuthorization,
  type RealPlannerConfig,
} from "../src/lib/slides/planner/realPlannerConfig";
import type {
  PlannerTransport,
  TransportRequest,
  TransportResponse,
} from "../src/lib/slides/planner/realClaudeAdapter";
import { PROPOSED_FIRST_RUN_CONFIG } from "../src/lib/slides/experiments/realPlanningDryRun";
import { draftWireSchemaFingerprint } from "../src/lib/slides/planner/wireSchemaFingerprint";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";

/** Shared helpers for the P3B-1 tests. Everything here is a fake: no network, no SDK, no key. */
export const FIX = getFixture("synthetic-customer-support");
export const CONFIG: RealPlannerConfig = { ...PROPOSED_FIRST_RUN_CONFIG };
export const REPAIR_CONFIG: RealPlannerConfig = {
  ...PROPOSED_FIRST_RUN_CONFIG,
  maxCalls: 2,
  allowRepair: true,
  maxEstimatedCostMicroUsd: 1_000_000,
};

export function context() {
  const index = buildSentenceIndex(FIX.script);
  const prompt = buildSlidePlanPrompt({ index, script: FIX.script });
  return { index, prompt, fp: scriptFingerprint(FIX.script), wireFp: draftWireSchemaFingerprint() };
}

export function authFor(
  config: RealPlannerConfig,
  opts: { repair?: boolean; promptFingerprint?: string } = {},
): ExperimentalAuthorization {
  const c = context();
  return createExperimentalAuthorization({
    confirmation: AUTHORIZATION_PHRASE,
    authorizedBy: "test-user",
    repairAuthorized: opts.repair === true,
    scope: {
      modelId: config.modelId,
      promptFingerprint: opts.promptFingerprint ?? c.prompt.fingerprint,
      scriptFingerprint: c.fp,
      wireSchemaFingerprint: c.wireFp,
      maxCalls: config.maxCalls,
      maxEstimatedCostMicroUsd: config.maxEstimatedCostMicroUsd,
    },
  });
}

export const okResponse = (
  rawText: string,
  over: Partial<TransportResponse> = {},
): TransportResponse => ({
  rawText,
  stopReason: "end_turn",
  model: "claude-sonnet-5-5",
  usage: { input_tokens: 9000, output_tokens: 3000 },
  ...over,
});

export interface FakeTransport extends PlannerTransport {
  requests: TransportRequest[];
}

/** A fake transport: replays the given responses in order; an Error entry is thrown. No real I/O. */
export function fakeTransport(responses: (TransportResponse | Error)[]): FakeTransport {
  const requests: TransportRequest[] = [];
  return {
    requests,
    async send(req) {
      requests.push(req);
      const next = responses[requests.length - 1];
      if (!next) throw new Error("fake transport: no scripted response");
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

/** Runs `fn` while a global network entry point is replaced by a spy; returns how often it was called. */
export async function countNetworkCalls(fn: () => Promise<unknown>): Promise<number> {
  const g = globalThis as { fetch?: unknown };
  const original = g.fetch;
  let n = 0;
  g.fetch = () => {
    n++;
    throw new Error("network spy: a real network call was attempted");
  };
  try {
    await fn();
  } finally {
    g.fetch = original;
  }
  return n;
}

export async function throwsAsync(fn: () => unknown): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  return null;
}
