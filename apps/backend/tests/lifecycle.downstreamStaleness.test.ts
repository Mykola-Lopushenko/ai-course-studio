import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { prisma, resetFakeDb, db } = await import("./helpers/fake-prisma");
const lifecycle = await import("../src/modules/lifecycle/downstreamStaleness");
const { staleScriptsForOutlineVersions } = await import("../src/modules/outline/outline.service");
const slidesService = await import("../src/modules/slides/slides.service");
const voiceService = await import("../src/modules/voice/voice.service");
const videoService = await import("../src/modules/video/video.service");

type Status = "IN_REVIEW" | "APPROVED" | "WAIVED" | "STALE";
const T0 = new Date("2026-01-01T00:00:00Z");

/** One lesson's chain: script -> deck + audio -> video(deck, audio). Every id is derived from `k` so two chains never share a row. */
function chain(k: string, courseId: string, o: { outline?: string; script?: Status; deck?: Status; audio?: Status; video?: Status } = {}) {
  const ids = { lesson: `L-${k}`, script: `S-${k}`, deck: `D-${k}`, audio: `A-${k}`, video: `V-${k}` };
  db.lessons.push({ id: ids.lesson, courseId, moduleId: `M-${k}`, order: 1, title: k, objective: null, duration: null, metadataJson: null, reviewStatus: "PENDING", forkedFromId: null, approvedScriptVersionId: ids.script, approvedSlideDeckVersionId: ids.deck, approvedAudioVersionId: ids.audio, approvedVideoVersionId: ids.video, currentScriptVersionId: ids.script, lastScriptVersionNumber: 1 } as never);
  db.scriptVersions.push({ id: ids.script, lessonId: ids.lesson, courseId, outlineVersionId: o.outline ?? "O1", generationJobId: null, version: 1, contentJson: { keep: k }, instructions: null, status: o.script ?? "APPROVED", wordCount: null, durationSeconds: null, approvedAt: null, createdAt: T0, updatedAt: T0 } as never);
  db.slideDeckVersions.push({ id: ids.deck, lessonId: ids.lesson, courseId, scriptVersionId: ids.script, generationJobId: null, version: 1, slideJson: { slides: [k] }, instructions: null, status: o.deck ?? "APPROVED", pptxArtifactId: `pptx-${k}`, pptxMimeType: "x", pptxFileSize: 1, pptxRenderedAt: T0, approvedAt: null, createdAt: T0, updatedAt: T0 } as never);
  db.audioVersions.push({ id: ids.audio, lessonId: ids.lesson, courseId, scriptVersionId: ids.script, generationJobId: null, version: 1, voiceId: null, voiceSettingsJson: null, instructions: null, durationSeconds: 1, audioArtifactId: `aud-${k}`, audioMimeType: "audio/mpeg", audioFileSize: 1, audioGeneratedAt: T0, status: o.audio ?? "APPROVED", approvedAt: null, createdAt: T0, updatedAt: T0 } as never);
  db.videoVersions.push({ id: ids.video, lessonId: ids.lesson, courseId, deckVersionId: ids.deck, audioVersionId: ids.audio, generationJobId: null, version: 1, settingsJson: null, durationSeconds: 1, videoArtifactId: `vid-${k}`, videoMimeType: "video/mp4", videoFileSize: 1, videoGeneratedAt: T0, status: o.video ?? "APPROVED", approvedAt: null, createdAt: T0, updatedAt: T0 } as never);
  for (const a of [`pptx-${k}`, `aud-${k}`, `vid-${k}`]) db.artifacts.push({ id: a, workspaceId: "w", type: "t", storageKey: a, size: 1, mimeType: "x", checksum: "c", status: "active", createdAt: T0 } as never);
  return ids;
}
const statusOf = (rows: { id: string; status: string }[], id: string) => rows.find((r) => r.id === id)!.status;
const states = (k: string) => ({
  script: statusOf(db.scriptVersions as never, `S-${k}`),
  deck: statusOf(db.slideDeckVersions as never, `D-${k}`),
  audio: statusOf(db.audioVersions as never, `A-${k}`),
  video: statusOf(db.videoVersions as never, `V-${k}`),
});

describe("A.4B.2 downstream stale cascade (fake-backed: proves the cascade rules and transaction-client usage, NOT PostgreSQL locking)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  it("Script -> Audio -> Video: staling a script stales its audio AND the video pinned to that audio; the deck is untouched by the audio helper", async () => {
    chain("1", "c1");
    await lifecycle.staleAudioVersionsForScriptVersions(prisma as never, "c1", ["S-1"]);
    expect(states("1")).toEqual({ script: "APPROVED", deck: "APPROVED", audio: "STALE", video: "STALE" });
  });

  it("Script -> Deck -> Video: staling a script's decks stales the video pinned to that deck; the audio is untouched by the deck helper", async () => {
    chain("1", "c1");
    await lifecycle.staleSlideDecksForScriptVersions(prisma as never, "c1", ["S-1"]);
    expect(states("1")).toEqual({ script: "APPROVED", deck: "STALE", audio: "APPROVED", video: "STALE" });
  });

  it("Audio -> Video: a superseded audio stales only the videos pinned to that exact audio id", async () => {
    chain("1", "c1");
    chain("2", "c1");
    await lifecycle.staleVideosForAudioVersions(prisma as never, "c1", ["A-1"]);
    expect(states("1").video).toBe("STALE");
    expect(states("2").video).toBe("APPROVED");
    expect(states("1").audio).toBe("APPROVED");
  });

  it("Deck -> Video: a superseded deck stales only the videos pinned to that exact deck id", async () => {
    chain("1", "c1");
    chain("2", "c1");
    await lifecycle.staleVideosForDeckVersions(prisma as never, "c1", ["D-1"]);
    expect(states("1").video).toBe("STALE");
    expect(states("2").video).toBe("APPROVED");
  });

  it("IN_REVIEW, APPROVED and WAIVED dependents are all staled; an already-STALE dependent is NOT rewritten (updatedAt unchanged)", async () => {
    chain("a", "c1", { deck: "IN_REVIEW", audio: "WAIVED", video: "APPROVED" });
    chain("b", "c1", { deck: "STALE", audio: "STALE", video: "WAIVED" });
    await lifecycle.staleDependentsForScriptVersions(prisma as never, "c1", ["S-a", "S-b"]);
    expect(states("a")).toMatchObject({ deck: "STALE", audio: "STALE", video: "STALE" });
    const alreadyStale = (db.slideDeckVersions as never as { id: string; updatedAt: Date }[]).find((r) => r.id === "D-b")!;
    expect(alreadyStale.updatedAt).toEqual(T0);
    // Documented non-goal: a video that is still live on a deck/audio that was ALREADY stale before this change is not repaired (no backfill).
    expect(states("b").video).toBe("WAIVED");
  });

  it("full cascade: Outline -> Script -> Deck/Audio -> Video for every lesson of the superseded outline; a different outline and a different course are untouched", async () => {
    chain("1", "c1", { outline: "O1" });
    chain("2", "c1", { outline: "O1" });
    chain("keep", "c1", { outline: "O2" });
    chain("other", "c2", { outline: "O1" });
    await staleScriptsForOutlineVersions(prisma as never, "c1", ["O1"]);
    for (const k of ["1", "2"]) expect(states(k)).toEqual({ script: "STALE", deck: "STALE", audio: "STALE", video: "STALE" });
    expect(states("keep")).toEqual({ script: "APPROVED", deck: "APPROVED", audio: "APPROVED", video: "APPROVED" });
    expect(states("other")).toEqual({ script: "APPROVED", deck: "APPROVED", audio: "APPROVED", video: "APPROVED" });
  });

  it("is idempotent: a second run changes nothing (state and updatedAt identical)", async () => {
    chain("1", "c1");
    chain("2", "c1");
    await staleScriptsForOutlineVersions(prisma as never, "c1", ["O1"]);
    const afterFirst = structuredClone({ s: db.scriptVersions, d: db.slideDeckVersions, a: db.audioVersions, v: db.videoVersions });
    await staleScriptsForOutlineVersions(prisma as never, "c1", ["O1"]);
    await lifecycle.staleDependentsForScriptVersions(prisma as never, "c1", ["S-1", "S-2"]);
    expect(structuredClone({ s: db.scriptVersions, d: db.slideDeckVersions, a: db.audioVersions, v: db.videoVersions })).toEqual(afterFirst);
  });

  it("empty id lists are a no-op and issue no query", async () => {
    chain("1", "c1");
    const spy = vi.spyOn(prisma.slideDeckVersion, "findMany");
    await lifecycle.staleDependentsForScriptVersions(prisma as never, "c1", []);
    expect(spy).not.toHaveBeenCalled();
    expect(states("1")).toEqual({ script: "APPROVED", deck: "APPROVED", audio: "APPROVED", video: "APPROVED" });
  });

  it("is atomic with the caller's transaction: a failure after the cascade rolls the whole cascade back", async () => {
    chain("1", "c1");
    const before = structuredClone({ d: db.slideDeckVersions, a: db.audioVersions, v: db.videoVersions });
    await expect(
      prisma.$transaction(async (tx: never) => {
        await lifecycle.staleDependentsForScriptVersions(tx, "c1", ["S-1"]);
        expect(states("1")).toMatchObject({ deck: "STALE", audio: "STALE", video: "STALE" });
        throw new Error("boom after cascade");
      }),
    ).rejects.toThrow("boom after cascade");
    expect(structuredClone({ d: db.slideDeckVersions, a: db.audioVersions, v: db.videoVersions })).toEqual(before);
  });

  it("preserves historical content, media artifacts, approval pointers and every financial row (only `status` changes)", async () => {
    chain("1", "c1");
    db.generationJobs.push({ id: "j", courseId: "c1", stage: "slides", status: "SUCCEEDED", inputSnapshot: { x: 1 } } as never);
    db.creditLedgerEntries.push({ id: "l", workspaceId: "w", type: "CHARGE", amount: 3, jobId: "j" } as never);
    db.workspaceCreditBalances.push({ workspaceId: "w", balance: 1, reserved: 0 } as never);
    const before = structuredClone({ art: db.artifacts, lessons: db.lessons, jobs: db.generationJobs, ledger: db.creditLedgerEntries, bal: db.workspaceCreditBalances });
    const contentBefore = structuredClone({ deck: (db.slideDeckVersions[0] as never as { slideJson: unknown }).slideJson, script: (db.scriptVersions[0] as never as { contentJson: unknown }).contentJson });
    await lifecycle.staleDependentsForScriptVersions(prisma as never, "c1", ["S-1"]);
    expect(structuredClone({ art: db.artifacts, lessons: db.lessons, jobs: db.generationJobs, ledger: db.creditLedgerEntries, bal: db.workspaceCreditBalances })).toEqual(before);
    expect({ deck: (db.slideDeckVersions[0] as never as { slideJson: unknown }).slideJson, script: (db.scriptVersions[0] as never as { contentJson: unknown }).contentJson }).toEqual(contentBefore);
    expect(db.slideDeckVersions).toHaveLength(1);
    expect(db.videoVersions).toHaveLength(1);
    expect((db.videoVersions[0] as never as { videoArtifactId: string }).videoArtifactId).toBe("vid-1");
  });

  it("the historical exported names in slides/voice/video are the same functions as the shared helpers (one implementation)", () => {
    expect(slidesService.staleSlideDecksForScriptVersions).toBe(lifecycle.staleSlideDecksForScriptVersions);
    expect(voiceService.staleAudioVersionsForScriptVersions).toBe(lifecycle.staleAudioVersionsForScriptVersions);
    expect(videoService.staleVideosForDeckVersions).toBe(lifecycle.staleVideosForDeckVersions);
    expect(videoService.staleVideosForAudioVersions).toBe(lifecycle.staleVideosForAudioVersions);
  });

  it("approveScriptVersion: the downstream cascade now runs BEFORE the Lesson pointer update, and still stales deck, audio and video of the superseded script", async () => {
    const { approveScriptVersion } = await import("../src/modules/scripts/scripts.service");
    db.courses.push({ id: "c1", workspaceId: "w1", title: "t", status: "IN_PROGRESS", archivedAt: null } as never);
    chain("old", "c1");
    // A newer, not-yet-approved script version for the same lesson.
    db.scriptVersions.push({ id: "S-new", lessonId: "L-old", courseId: "c1", outlineVersionId: "O1", generationJobId: null, version: 2, contentJson: {}, instructions: null, status: "IN_REVIEW", wordCount: null, durationSeconds: null, approvedAt: null, createdAt: T0, updatedAt: T0 } as never);
    const order: string[] = [];
    const wrap = (obj: Record<string, (...a: never[]) => unknown>, key: string, label: string) => {
      const original = obj[key]!;
      vi.spyOn(obj as never, key as never).mockImplementation(((...args: never[]) => {
        order.push(label);
        return original(...args);
      }) as never);
    };
    wrap(prisma.lesson as never, "updateMany", "lesson.update"); // A.4B.2-Fix1: the pointer move is now a compare-and-set updateMany
    wrap(prisma.slideDeckVersion as never, "updateMany", "deck.updateMany");
    wrap(prisma.audioVersion as never, "updateMany", "audio.updateMany");
    wrap(prisma.videoVersion as never, "updateMany", "video.updateMany");
    await approveScriptVersion("w1", "c1", "L-old", "S-new");
    expect(order.indexOf("deck.updateMany")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("audio.updateMany")).toBeGreaterThan(order.indexOf("deck.updateMany"));
    expect(order.indexOf("video.updateMany")).toBeGreaterThan(order.indexOf("deck.updateMany"));
    expect(order.indexOf("lesson.update")).toBeGreaterThan(order.lastIndexOf("video.updateMany"));
    expect(states("old")).toMatchObject({ deck: "STALE", audio: "STALE", video: "STALE" });
    expect(db.lessons.find((l) => l.id === "L-old")!.approvedScriptVersionId).toBe("S-new");
  });
});
