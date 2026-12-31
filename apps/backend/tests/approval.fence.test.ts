import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { prisma, resetFakeDb, db } = await import("./helpers/fake-prisma");
const fx = await import("./helpers/lifecycleFixtures");
const { approveScriptVersion } = await import("../src/modules/scripts/scripts.service");
const { approveSlideDeckVersion } = await import("../src/modules/slides/slides.service");
const { approveAudioVersion } = await import("../src/modules/voice/voice.service");
const { approveVideoVersion } = await import("../src/modules/video/video.service");
const fence = await import("../src/modules/lifecycle/approvalFence");
const lifecycle = await import("../src/modules/lifecycle/downstreamStaleness");

type Kind = "script" | "deck" | "audio" | "video";
const approve: Record<Kind, (ws: string, c: string, l: string, v: string) => Promise<unknown>> = {
  script: approveScriptVersion,
  deck: approveSlideDeckVersion,
  audio: approveAudioVersion,
  video: approveVideoVersion,
};
const statusOfKind = (k: Kind, id: string) => ({ script: fx.statusOfScript, deck: fx.statusOfDeck, audio: fx.statusOfAudio, video: fx.statusOfVideo })[k](id);
const snapshot = () => structuredClone({ s: db.scriptVersions, d: db.slideDeckVersions, a: db.audioVersions, v: db.videoVersions, l: db.lessons });

/** Runs `before()` once, right before the NEXT transaction body starts: i.e. AFTER the approval request's initial (pre-transaction) read. */
function beforeNextTransaction(before: () => void) {
  const real = prisma.$transaction;
  let fired = false;
  vi.spyOn(prisma, "$transaction").mockImplementation(((arg: never) => {
    if (!fired) {
      fired = true;
      before();
    }
    return (real as (a: never) => unknown)(arg);
  }) as never);
}


/**
 * Simulates a COMPETING approval that commits a pointer change between this transaction's pointer read and its compare-and-set. The fake rolls back by restoring a snapshot taken
 * at transaction start, so the externally committed pointer is re-applied at the start of the retry attempt - exactly what a committed competitor would look like to it.
 */
function competingPointerMove(lessonId: string, field: "approvedSlideDeckVersionId" | "approvedAudioVersionId", to: string) {
  const apply = () => void ((db.lessons as unknown as Record<string, string>[]).find((l) => l.id === lessonId)![field] = to);
  const realUpdateMany = prisma.lesson.updateMany;
  let injected = false;
  vi.spyOn(prisma.lesson, "updateMany").mockImplementation(((arg: never) => {
    if (!injected) {
      injected = true;
      apply();
    }
    return (realUpdateMany as (a: never) => unknown)(arg);
  }) as never);
  const realTx = prisma.$transaction;
  let calls = 0;
  vi.spyOn(prisma, "$transaction").mockImplementation(((arg: never) => {
    calls += 1;
    if (calls === 2) apply();
    return (realTx as (a: never) => unknown)(arg);
  }) as never);
}

describe("A.4B.2-Fix1 / F11: status-fenced approvals (fake-backed: proves the transaction logic, NOT PostgreSQL row locking)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
    fx.seedCourse();
  });

  describe.each(["script", "deck", "audio", "video"] as Kind[])("%s approval", (kind) => {
    const setup = () => {
      const base = fx.chain("1", "c1");
      const cand = fx.extra(kind, `${kind}-cand`, base, "c1", "IN_REVIEW");
      return { base, cand };
    };

    it("a STALE transition committed after the request's initial read is NOT overwritten: 409, status stays STALE, pointers and dependents unchanged", async () => {
      const { base, cand } = setup();
      const before = snapshot();
      beforeNextTransaction(() => {
        ((({ script: db.scriptVersions, deck: db.slideDeckVersions, audio: db.audioVersions, video: db.videoVersions }) as Record<Kind, { id: string; status: string }[]>)[kind].find((r) => r.id === cand)!).status = "STALE";
      });
      await expect(approve[kind]("w1", "c1", base.lesson, cand)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/stale and cannot be approved/) });
      expect(statusOfKind(kind, cand)).toBe("STALE");
      const after = snapshot();
      expect(after.l).toEqual(before.l); // Lesson pointers unchanged
      // Nothing downstream of the previous pointer was invalidated by the rejected approval.
      expect(fx.statusOfDeck(base.deck)).toBe("APPROVED");
      expect(fx.statusOfAudio(base.audio)).toBe("APPROVED");
      expect(fx.statusOfVideo(base.video)).toBe("APPROVED");
    });

    it("a legitimate approval still works: status APPROVED, pointer moved, pointer of the other stages untouched", async () => {
      const { base, cand } = setup();
      await approve[kind]("w1", "c1", base.lesson, cand);
      expect(statusOfKind(kind, cand)).toBe("APPROVED");
      expect(fx.pointers(base.lesson)[kind]).toBe(cand);
    });

    it("idempotent replay: re-approving the already approved pointer succeeds and changes no pointer", async () => {
      const { base } = setup();
      const id = { script: base.script, deck: base.deck, audio: base.audio, video: base.video }[kind];
      const before = fx.pointers(base.lesson);
      await approve[kind]("w1", "c1", base.lesson, id);
      expect(statusOfKind(kind, id)).toBe("APPROVED");
      expect(fx.pointers(base.lesson)).toEqual(before);
    });

    it("the existing pre-transaction contract is preserved: a version of another lesson is 404 and an already-STALE version is 409", async () => {
      const { base } = setup();
      const other = fx.chain("2", "c1");
      const otherId = { script: other.script, deck: other.deck, audio: other.audio, video: other.video }[kind];
      await expect(approve[kind]("w1", "c1", base.lesson, otherId)).rejects.toMatchObject({ status: 404 });
      const stale = fx.extra(kind, `${kind}-stale`, base, "c1", "STALE");
      await expect(approve[kind]("w1", "c1", base.lesson, stale)).rejects.toMatchObject({ status: 409 });
    });
  });

  it("fencedApprove re-validates identity INSIDE the transaction: a row of another lesson or course is 404 and nothing changes", async () => {
    const a = fx.chain("1", "c1");
    const b = fx.chain("2", "c1");
    const before = snapshot();
    await expect(prisma.$transaction((tx: never) => fence.fencedApprove(tx, "deck", { id: b.deck, lessonId: a.lesson, courseId: "c1" }))).rejects.toMatchObject({ status: 404 });
    await expect(prisma.$transaction((tx: never) => fence.fencedApprove(tx, "deck", { id: b.deck, lessonId: b.lesson, courseId: "another-course" }))).rejects.toMatchObject({ status: 404 });
    expect(snapshot()).toEqual(before);
  });

  it("script approval whose version went STALE in the race leaves the previous script's decks, audio and videos APPROVED (no cascade from a rejected approval)", async () => {
    const base = fx.chain("1", "c1");
    const cand = fx.extra("script", "S-new", base, "c1", "IN_REVIEW");
    beforeNextTransaction(() => {
      (db.scriptVersions as { id: string; status: string }[]).find((r) => r.id === cand)!.status = "STALE";
    });
    await expect(approveScriptVersion("w1", "c1", base.lesson, cand)).rejects.toMatchObject({ status: 409 });
    expect([fx.statusOfDeck(base.deck), fx.statusOfAudio(base.audio), fx.statusOfVideo(base.video)]).toEqual(["APPROVED", "APPROVED", "APPROVED"]);
    expect(fx.pointers(base.lesson).script).toBe(base.script);
  });

  it("approval commits FIRST, then the cascade correctly invalidates it (the pointer keeps naming the now-stale version, as the existing outline cascade does)", async () => {
    const base = fx.chain("1", "c1");
    const cand = fx.extra("deck", "D-new", base, "c1", "IN_REVIEW");
    await approveSlideDeckVersion("w1", "c1", base.lesson, cand);
    await prisma.$transaction((tx: never) => lifecycle.staleDependentsForScriptVersions(tx, "c1", [base.script]));
    expect(fx.statusOfDeck(cand)).toBe("STALE");
    expect(fx.statusOfVideo(base.video)).toBe("STALE");
  });

  it("concurrent deck approvals: a pointer moved by a competing approval makes the compare-and-set lose, the whole transaction retries, and the SECOND attempt invalidates the intermediate deck's videos", async () => {
    const base = fx.chain("1", "c1");
    const d2 = fx.extra("deck", "D-2", base, "c1", "APPROVED");
    const d3 = fx.extra("deck", "D-3", base, "c1", "IN_REVIEW");
    const v2 = fx.extra("video", "V-2", base, "c1", "APPROVED", { deck: d2 });
    competingPointerMove(base.lesson, "approvedSlideDeckVersionId", d2); // a competing approval of D-2 (pointer D-1 -> D-2) commits mid-flight
    await approveSlideDeckVersion("w1", "c1", base.lesson, d3);
    expect(fx.pointers(base.lesson).deck).toBe(d3);
    expect(fx.statusOfDeck(d3)).toBe("APPROVED");
    expect(fx.statusOfVideo(v2)).toBe("STALE"); // exactly as if the two approvals had run one after the other
    expect(fx.statusOfVideo(base.video)).toBe("APPROVED"); // pinned to D-1: the competing approval (not simulated here) is the one that stales it
  });

  it("concurrent audio approvals behave the same way (retry with a fresh in-transaction pointer read)", async () => {
    const base = fx.chain("1", "c1");
    const a2 = fx.extra("audio", "A-2", base, "c1", "APPROVED");
    const a3 = fx.extra("audio", "A-3", base, "c1", "IN_REVIEW");
    const v2 = fx.extra("video", "V-2", base, "c1", "APPROVED", { audio: a2 });
    competingPointerMove(base.lesson, "approvedAudioVersionId", a2);
    await approveAudioVersion("w1", "c1", base.lesson, a3);
    expect(fx.pointers(base.lesson).audio).toBe(a3);
    expect(fx.statusOfVideo(v2)).toBe("STALE");
  });

  it("deck approval then video approval: the video pinned to the SUPERSEDED deck was staled by the deck approval, so approving it is 409 and the video pointer is unchanged", async () => {
    const base = fx.chain("1", "c1");
    const d2 = fx.extra("deck", "D-2", base, "c1", "IN_REVIEW");
    await approveSlideDeckVersion("w1", "c1", base.lesson, d2);
    expect(fx.statusOfVideo(base.video)).toBe("STALE");
    await expect(approveVideoVersion("w1", "c1", base.lesson, base.video)).rejects.toMatchObject({ status: 409 });
    expect(fx.pointers(base.lesson).video).toBe(base.video);
  });

  it("audio approval then video approval: same, through the audio dependency", async () => {
    const base = fx.chain("1", "c1");
    const a2 = fx.extra("audio", "A-2", base, "c1", "IN_REVIEW");
    await approveAudioVersion("w1", "c1", base.lesson, a2);
    expect(fx.statusOfVideo(base.video)).toBe("STALE");
    await expect(approveVideoVersion("w1", "c1", base.lesson, base.video)).rejects.toMatchObject({ status: 409 });
  });

  it("retry is bounded: a pointer that keeps moving yields 409 after 3 whole-transaction attempts, with nothing changed", async () => {
    const base = fx.chain("1", "c1");
    const d2 = fx.extra("deck", "D-2", base, "c1", "IN_REVIEW");
    const txSpy = vi.spyOn(prisma, "$transaction");
    vi.spyOn(prisma.lesson, "updateMany").mockResolvedValue({ count: 0 } as never);
    const before = snapshot();
    await expect(approveSlideDeckVersion("w1", "c1", base.lesson, d2)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Another approval/) });
    expect(txSpy).toHaveBeenCalledTimes(3);
    expect(snapshot()).toEqual(before); // every attempt rolled back completely
  });

  it("atomic rollback: a failure after the cascade and fence leaves statuses, dependents and pointers exactly as they were (script approval)", async () => {
    const base = fx.chain("1", "c1");
    const cand = fx.extra("script", "S-new", base, "c1", "IN_REVIEW");
    vi.spyOn(prisma.lesson, "updateMany").mockRejectedValueOnce(new Error("boom at the pointer update"));
    const before = snapshot();
    await expect(approveScriptVersion("w1", "c1", base.lesson, cand)).rejects.toThrow("boom at the pointer update");
    expect(snapshot()).toEqual(before);
  });

  it("unrelated versions stay unchanged: another lesson's chain and the lesson's other stages are untouched by a script approval", async () => {
    const a = fx.chain("1", "c1");
    const other = fx.chain("2", "c1");
    const cand = fx.extra("script", "S-new", a, "c1", "IN_REVIEW");
    const otherBefore = structuredClone({ d: db.slideDeckVersions.find((r) => r.id === other.deck), au: db.audioVersions.find((r) => r.id === other.audio), v: db.videoVersions.find((r) => r.id === other.video) });
    await approveScriptVersion("w1", "c1", a.lesson, cand);
    expect(fx.statusOfDeck(a.deck)).toBe("STALE");
    expect(fx.statusOfAudio(a.audio)).toBe("STALE");
    expect(fx.statusOfVideo(a.video)).toBe("STALE");
    expect(structuredClone({ d: db.slideDeckVersions.find((r) => r.id === other.deck), au: db.audioVersions.find((r) => r.id === other.audio), v: db.videoVersions.find((r) => r.id === other.video) })).toEqual(otherBefore);
    expect(fx.pointers(other.lesson)).toEqual({ script: other.script, deck: other.deck, audio: other.audio, video: other.video });
  });

  it("lock order of every approval transaction ends at the Lesson update (own row -> dependents -> Lesson)", async () => {
    const base = fx.chain("1", "c1");
    const d2 = fx.extra("deck", "D-2", base, "c1", "IN_REVIEW");
    const order: string[] = [];
    const spyOn = (obj: object, key: string, label: string) => {
      const original = (obj as Record<string, (...a: never[]) => unknown>)[key]!;
      vi.spyOn(obj as never, key as never).mockImplementation(((...args: never[]) => {
        order.push(label);
        return original(...args);
      }) as never);
    };
    spyOn(prisma.slideDeckVersion, "updateMany", "deck.fence");
    spyOn(prisma.videoVersion, "updateMany", "video.stale");
    spyOn(prisma.lesson, "updateMany", "lesson.pointer");
    await approveSlideDeckVersion("w1", "c1", base.lesson, d2);
    expect(order).toEqual(["deck.fence", "video.stale", "lesson.pointer"]);
  });
});

describe("A.4B.2-Fix1 / F12: the cascade helper closes the in-transaction capture-then-update window", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.restoreAllMocks();
  });

  it("a dependent that COMMITS between the capture and the update is staled by the next bounded pass (with its video)", async () => {
    const base = fx.chain("1", "c1");
    const late = "D-late";
    const lateVideo = "V-late";
    const realUpdateMany = prisma.slideDeckVersion.updateMany;
    let injected = false;
    vi.spyOn(prisma.slideDeckVersion, "updateMany").mockImplementation(((arg: never) => {
      if (!injected) {
        injected = true;
        fx.extra("deck", late, base, "c1", "APPROVED");
        fx.extra("video", lateVideo, base, "c1", "APPROVED", { deck: late });
      }
      return (realUpdateMany as (a: never) => unknown)(arg);
    }) as never);
    await prisma.$transaction((tx: never) => lifecycle.staleSlideDecksForScriptVersions(tx, "c1", [base.script]));
    expect(fx.statusOfDeck(base.deck)).toBe("STALE");
    expect(fx.statusOfDeck(late)).toBe("STALE");
    expect(fx.statusOfVideo(lateVideo)).toBe("STALE");
  });
});
