import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildExperimentPacket,
  expectedExperimentId as packetExpectedId,
} from "../src/lib/slides/liveExperiment/experimentPacket";
import { expectedExperimentId } from "../src/lib/slides/planner/experimentIdentity";
import { buildSentenceIndex } from "../src/lib/slides/planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../src/lib/slides/planner/slidePlanPrompt";
import { createOfflineClaudeAdapter } from "../src/lib/slides/planner/offlineClaudeAdapter";
import { planOffline } from "../src/lib/slides/planner/offlinePlanningPipeline";
import { getFixture } from "../src/lib/slides/experiments/syntheticLesson";
import { buildScenario } from "../src/lib/slides/experiments/mockClaudeResponses";
import { buildReviewPacket } from "../src/lib/slides/experiments/reviewPacket";
import {
  replaySavedResponse,
  runOfflinePlanningExperiment,
  type ReplayOptions,
} from "../src/lib/slides/experiments/runOfflinePlanningExperiment";
import { inspectPptx } from "../scripts/inspect-pptx-editability";

// Synthetic fixtures only: the "saved response" is the scripted scenario text, never a real provider response.
interface Saved {
  root: string;
  packet: Record<string, unknown>;
  summary: Record<string, unknown>;
  reviewPacket: Record<string, unknown>;
  response: string;
  paths: { packet: string; summary: string; review: string; response: string };
}

async function makeSaved(scenario = "B"): Promise<Saved> {
  const root = mkdtempSync(join(tmpdir(), "p3b2b6-"));
  const { packet } = await buildExperimentPacket();
  const fixture = getFixture(packet.fixtureName);
  const index = buildSentenceIndex(fixture.script);
  const prompt = buildSlidePlanPrompt({ index, script: fixture.script });
  const sc = buildScenario(scenario as "B", index);
  const plan = await planOffline({
    script: fixture.script,
    index,
    prompt,
    adapter: createOfflineClaudeAdapter({ plan: sc.plan }),
    allowRepair: false,
  });
  const acc = plan.accepted!;
  const reviewPacket = JSON.parse(
    JSON.stringify(
      buildReviewPacket({
        experimentId: packet.experimentId,
        fixtureStatus: fixture.status,
        index,
        draft: acc.draft,
        slides: acc.slides,
        sourceMap: acc.sourceMap,
        validation: acc.validation,
      }),
    ),
  ) as Record<string, unknown>;
  const summary = {
    experimentId: packet.experimentId,
    model: packet.modelId,
    scriptFingerprint: packet.scriptFingerprint,
    promptFingerprint: packet.promptFingerprint,
    wireSchemaFingerprint: packet.wireSchemaFingerprint,
    promptVersion: packet.promptVersion,
    pipelineStatus: "PLAN_READY",
    sdkRequestCount: 1,
    diagnostics: [],
    providerError: null,
    strictRenderAllowed: false,
    humanApprovalEstablished: false,
  };
  const paths = {
    packet: join(root, "in", "packet.json"),
    summary: join(root, "live", "experiment-summary.json"),
    review: join(root, "live", "sensitive", "review-packet.json"),
    response: join(root, "live", "sensitive", "claude-response.txt"),
  };
  mkdirSync(join(root, "in"), { recursive: true });
  mkdirSync(join(root, "live", "sensitive"), { recursive: true });
  const save = (s: Saved) => {
    writeFileSync(paths.packet, JSON.stringify(s.packet));
    writeFileSync(paths.summary, JSON.stringify(s.summary));
    writeFileSync(paths.review, JSON.stringify(s.reviewPacket));
    writeFileSync(paths.response, s.response);
  };
  const saved: Saved = {
    root,
    packet: packet as unknown as Record<string, unknown>,
    summary,
    reviewPacket,
    response: sc.plan,
    paths,
  };
  save(saved);
  (saved as Saved & { save: () => void }).save = () => save(saved);
  return saved;
}

const resave = (s: Saved) => (s as Saved & { save: () => void }).save();
const opts = (s: Saved, out: string, extra: Partial<ReplayOptions> = {}): ReplayOptions => ({
  packetPath: s.paths.packet,
  responsePath: s.paths.response,
  reviewPacketPath: s.paths.review,
  summaryPath: s.paths.summary,
  outputDir: out,
  trustLocalResponse: true,
  ...extra,
});
const rejects = async (f: () => Promise<unknown>): Promise<boolean> => {
  try {
    await f();
    return false;
  } catch {
    return true;
  }
};
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const inputHashes = (s: Saved) => Object.values(s.paths).map(sha);

describe("P3B-2B.6 offline replay of a saved live response", () => {
  it("replays a valid saved response into an evaluation-only, editable PPTX", async () => {
    const s = await makeSaved();
    try {
      const before = inputHashes(s);
      const out = join(s.root, "out1");
      const r = await replaySavedResponse(opts(s, out));
      expect(r.failures).toEqual([]);
      expect(r.ok).toBe(true);
      const names = readdirSync(out);
      expect(names).toContain("EVALUATION-UNAPPROVED.pptx");
      expect(names).toContain("EVALUATION-ONLY-NOT-APPROVED.txt");
      expect(names).toContain("evaluation-report.md");
      expect(names).toContain("replay-verification.json");
      expect(names).not.toContain("presentation.pptx");
      // the response text is never copied into the output
      for (const n of names) {
        if (n.endsWith(".pptx")) continue;
        expect(readFileSync(join(out, n), "utf8").includes(s.response)).toBe(false);
      }
      // editable text objects, no flattened slides
      const ins = inspectPptx(readFileSync(join(out, "EVALUATION-UNAPPROVED.pptx")));
      expect(ins.slideCount).toBe(r.report!.slideCount);
      expect(ins.editableTextOnEverySlide).toBe(true);
      expect(ins.anyPictureOnSlide).toBe(false);
      expect(ins.corePropertiesText).toContain("EVALUATION RENDER");
      // inputs untouched
      expect(inputHashes(s)).toEqual(before);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("never approves: strict gate false, pending decisions stay pending, not publishable", async () => {
    const s = await makeSaved();
    try {
      const out = join(s.root, "out");
      const r = await replaySavedResponse(opts(s, out));
      const sum = r.run!.summary;
      expect(sum.approval!.experimentReadiness).toBe("PENDING_REVIEW_DECISIONS");
      expect(sum.approval!.reviewDecisionsSatisfied).toBe(false);
      expect(sum.render.strictGatePassed).toBe(false);
      expect(sum.render.mode).toBe("evaluation");
      expect(r.report!.humanApprovalEstablished).toBe(false);
      expect(r.report!.strictRenderAllowed).toBe(false);
      expect(r.report!.productionPublishingAllowed).toBe(false);
      const manifest = JSON.parse(readFileSync(join(out, "presentation.manifest.json"), "utf8"));
      expect(manifest.notApprovedProductionDeck).toBe(true);
      expect(manifest.approvalEstablished).toBe(false);
      expect(readFileSync(join(out, "EVALUATION-ONLY-NOT-APPROVED.txt"), "utf8")).toContain(
        "NOT AN APPROVED DECK",
      );
      // the replay path cannot run strict or take decisions
      expect(
        await rejects(() =>
          runOfflinePlanningExperiment({
            fixture: s.packet.fixtureName as string,
            scenario: "A",
            outputDir: join(s.root, "x"),
            mode: "strict",
            replay: { rawText: s.response, experimentId: "e", expectedReviewPacket: {} },
          }),
        ),
      ).toBe(true);
      // and ordinary strict rendering is still blocked while decisions are pending
      const strict = await runOfflinePlanningExperiment({
        fixture: s.packet.fixtureName as string,
        scenario: "B",
        outputDir: join(s.root, "strict"),
        mode: "strict",
      });
      expect(strict.summary.render.attempted).toBe(false);
      expect(strict.summary.blocked?.stage).toBe("approval");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("rejects a packet fingerprint mismatch and a wrong experiment id before creating any output", async () => {
    const s = await makeSaved();
    try {
      const out1 = join(s.root, "o1");
      s.packet.scriptFingerprint = "0".repeat(64);
      resave(s);
      const a = await replaySavedResponse(opts(s, out1));
      expect(a.ok).toBe(false);
      expect(a.failures.join(" ")).toContain("script-fingerprint");
      expect(existsSync(out1)).toBe(false);

      const s2 = await makeSaved();
      try {
        s2.packet.experimentId = "exp-0000000000000000";
        resave(s2);
        const out2 = join(s2.root, "o2");
        const b = await replaySavedResponse(opts(s2, out2));
        expect(b.ok).toBe(false);
        expect(b.failures.join(" ")).toContain("experiment-id");
        expect(existsSync(out2)).toBe(false);
      } finally {
        rmSync(s2.root, { recursive: true, force: true });
      }

      const s3 = await makeSaved();
      try {
        s3.summary.experimentId = "exp-1111111111111111";
        resave(s3);
        const c = await replaySavedResponse(opts(s3, join(s3.root, "o3")));
        expect(c.ok).toBe(false);
        expect(c.failures.join(" ")).toContain("saved-summary");
      } finally {
        rmSync(s3.root, { recursive: true, force: true });
      }
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("rejects malformed, empty and untrusted responses", async () => {
    const s = await makeSaved();
    try {
      s.response = "this is not a slide plan";
      resave(s);
      const a = await replaySavedResponse(opts(s, join(s.root, "m1")));
      expect(a.ok).toBe(false);
      expect(a.run?.artifactsWritten ?? []).not.toContain("EVALUATION-UNAPPROVED.pptx");

      s.response = "   ";
      resave(s);
      const b = await replaySavedResponse(opts(s, join(s.root, "m2")));
      expect(b.ok).toBe(false);
      expect(b.failures.join(" ")).toContain("response-text");
      expect(existsSync(join(s.root, "m2"))).toBe(false);

      const s2 = await makeSaved();
      try {
        const c = await replaySavedResponse(
          opts(s2, join(s2.root, "t"), { trustLocalResponse: false }),
        );
        expect(c.ok).toBe(false);
        expect(c.failures.join(" ")).toContain("response-provenance-trust");
        expect(existsSync(join(s2.root, "t"))).toBe(false);
      } finally {
        rmSync(s2.root, { recursive: true, force: true });
      }
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("rejects a review packet that differs from the rebuilt one", async () => {
    const s = await makeSaved();
    try {
      s.reviewPacket.slides = [];
      resave(s);
      const r = await replaySavedResponse(opts(s, join(s.root, "rp")));
      expect(r.ok).toBe(false);
      expect(r.run?.summary.blocked?.stage).toBe("replay");
      expect(r.report!.reviewPacketMatchesRebuilt).toBe(false);
      expect(r.report!.pptxFile).toBe(null);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("reports missing and malformed artifacts without creating output", async () => {
    const s = await makeSaved();
    try {
      const out = join(s.root, "miss");
      const a = await replaySavedResponse(opts(s, out, { responsePath: join(s.root, "nope.txt") }));
      expect(a.ok).toBe(false);
      expect(a.failures.join(" ")).toContain("missing-artifact: response");
      writeFileSync(s.paths.review, "{not json");
      const b = await replaySavedResponse(opts(s, out));
      expect(b.failures.join(" ")).toContain("malformed-artifact: review packet");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("makes no network call, constructs no SDK client, and writes no authorization or ledger record", async () => {
    const s = await makeSaved();
    const realFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls++;
      throw new Error("network is forbidden in an offline replay");
    }) as typeof fetch;
    try {
      const out = join(s.root, "net");
      const r = await replaySavedResponse(opts(s, out));
      expect(r.ok).toBe(true);
      expect(fetchCalls).toBe(0);
      const all = [...readdirSync(s.root, { recursive: true } as { recursive: true })].map(String);
      expect(all.some((n) => /consumed|authorization|ledger/i.test(n))).toBe(false);
      for (const f of ["experiment-summary.json", "replay-verification.json"])
        expect(/sdkRequestCount"\s*:\s*[1-9]/.test(readFileSync(join(out, f), "utf8"))).toBe(false);
      const src = [
        "../src/lib/slides/experiments/savedResponseVerification.ts",
        "../src/lib/slides/experiments/replayReport.ts",
      ].map((p) => readFileSync(join(__dirname, p), "utf8"));
      for (const code of src)
        expect(/@anthropic-ai\/sdk|process\.env|fetch\s*\(/.test(code)).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("is deterministic across two replays", async () => {
    const s = await makeSaved();
    try {
      const a = join(s.root, "d1");
      const b = join(s.root, "d2");
      await replaySavedResponse(opts(s, a));
      await replaySavedResponse(opts(s, b));
      for (const f of [
        "evaluation-report.json",
        "evaluation-report.md",
        "assembled-slide-plan.json",
        "presentation.manifest.json",
        "review-packet.json",
        "replay-verification.json",
      ])
        expect(readFileSync(join(a, f), "utf8"), f).toBe(readFileSync(join(b, f), "utf8"));
      const ia = inspectPptx(readFileSync(join(a, "EVALUATION-UNAPPROVED.pptx")));
      const ib = inspectPptx(readFileSync(join(b, "EVALUATION-UNAPPROVED.pptx")));
      expect(ia.slides).toEqual(ib.slides);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("isolates and protects the output directory", async () => {
    const s = await makeSaved();
    try {
      const out = join(s.root, "iso");
      expect((await replaySavedResponse(opts(s, out))).ok).toBe(true);
      // a second replay into the same directory must not overwrite
      expect(await rejects(() => replaySavedResponse(opts(s, out)))).toBe(true);
      // output inside the live experiment directory is refused before anything is created
      const inside = join(s.root, "live", "replay");
      const a = await replaySavedResponse(opts(s, inside));
      expect(a.ok).toBe(false);
      expect(a.failures.join(" ")).toContain("overlaps");
      expect(existsSync(inside)).toBe(false);
      // output inside a forbidden root (the repository, via the runner's test hook) is refused
      const forbidden = join(s.root, "forbidden");
      mkdirSync(forbidden);
      const bad = join(forbidden, "out");
      expect(
        await rejects(() =>
          replaySavedResponse(opts(s, bad, { extraForbiddenRoots: [forbidden] })),
        ),
      ).toBe(true);
      expect(existsSync(bad)).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("keeps a single experiment identity formula", async () => {
    const { packet } = await buildExperimentPacket();
    expect(packetExpectedId).toBe(expectedExperimentId);
    expect(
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
    ).toBe(packet.experimentId);
  });
});
