import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanUpAfterUnfencedPublicationError,
  cleanUpOrphanedStageFile,
  cleanUpUnreferencedAfterCommit,
  decideOrphanCleanup,
  decideUnfencedOrphanCleanup,
  deleteStorageKeyIfUnreferenced,
  errorTag,
  storageRef,
  type BodyResult,
  type FailureFence,
  type PublicationPhase,
} from "../src/modules/generation/storageCleanup";

// UX-3C.5A.4B.5.2 (F45): pure decision table + executor with injected dependencies. No database, no filesystem.

const PHASES: PublicationPhase[] = ["NOT_ENTERED", "IN_BODY", "BODY_THREW", "BODY_COMPLETED"];
const FENCES: FailureFence[] = ["NOT_RUN", "CLAIMED", "OWNERSHIP_LOST", "UNCONFIRMED"];

describe("decideOrphanCleanup (decision table)", () => {
  it("a body that returned ownership-lost wrote nothing: deletion may be verified, whatever the fence", () => {
    for (const fence of FENCES) {
      expect(decideOrphanCleanup({ phase: "BODY_COMPLETED", bodyResult: "NO_WRITES_OWNERSHIP_LOST", fence })).toEqual({
        action: "VERIFY_THEN_DELETE",
        basis: "NO_PUBLICATION_WRITES",
      });
    }
  });

  it("an unconfirmed or never-run failure fence always preserves (unless the body provably wrote nothing)", () => {
    for (const phase of PHASES) {
      for (const fence of ["NOT_RUN", "UNCONFIRMED"] as const) {
        const v = decideOrphanCleanup({ phase, bodyResult: "WROTE" as BodyResult, fence });
        expect(v).toEqual({ action: "PRESERVE", reason: "FAILURE_FENCE_UNCONFIRMED" });
      }
    }
  });

  it("a thrown (rolled-back) body or a body that never started permits verified deletion once the fence is resolved", () => {
    for (const phase of ["NOT_ENTERED", "BODY_THREW"] as const) {
      for (const fence of ["CLAIMED", "OWNERSHIP_LOST"] as const) {
        expect(decideOrphanCleanup({ phase, bodyResult: "NONE", fence }).action).toBe("VERIFY_THEN_DELETE");
      }
    }
  });

  it("a completed body whose commit outcome is unknown deletes ONLY when the failure fence claimed the job", () => {
    expect(decideOrphanCleanup({ phase: "BODY_COMPLETED", bodyResult: "WROTE", fence: "CLAIMED" })).toEqual({
      action: "VERIFY_THEN_DELETE",
      basis: "FAILURE_FENCE_CLAIMED",
    });
    expect(decideOrphanCleanup({ phase: "BODY_COMPLETED", bodyResult: "WROTE", fence: "OWNERSHIP_LOST" })).toEqual({
      action: "PRESERVE",
      reason: "OWNERSHIP_LOST_OUTCOME_UNPROVEN",
    });
  });

  it("a cut-off body (IN_BODY) with a lost fence is preserved", () => {
    expect(decideOrphanCleanup({ phase: "IN_BODY", bodyResult: "NONE", fence: "OWNERSHIP_LOST" }).action).toBe("PRESERVE");
  });
});

function deps(over: { findFirst?: () => Promise<unknown>; remove?: () => Promise<void> } = {}) {
  const findFirst = vi.fn(over.findFirst ?? (async () => null));
  const remove = vi.fn(over.remove ?? (async () => undefined));
  return { findFirst, remove, d: { db: { artifact: { findFirst } } as never, storage: { delete: remove } as never } };
}
const subject = { context: "voice_audio", jobId: "job-1", stage: "voice", storageKey: "11111111-2222-3333-4444-555555555555.mp3" };

describe("deleteStorageKeyIfUnreferenced / cleanUpOrphanedStageFile", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("deletes an unreferenced file after a successful verification read", async () => {
    const { d, remove, findFirst } = deps();
    expect(await deleteStorageKeyIfUnreferenced(d, subject)).toBe("DELETED");
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst.mock.calls[0][0].where).toEqual({ storageKey: subject.storageKey });
    expect(remove).toHaveBeenCalledWith(subject.storageKey);
  });

  it("a committed Artifact reference prevents deletion (also covers a shared / reused key)", async () => {
    const { d, remove } = deps({ findFirst: async () => ({ id: "a-1" }) });
    expect(await deleteStorageKeyIfUnreferenced(d, subject)).toBe("PRESERVED");
    expect(remove).not.toHaveBeenCalled();
  });

  it("a verification-read failure preserves the file and never throws", async () => {
    const { d, remove } = deps({ findFirst: async () => { throw new Error("db down"); } });
    await expect(deleteStorageKeyIfUnreferenced(d, subject)).resolves.toBe("PRESERVED");
    expect(remove).not.toHaveBeenCalled();
  });

  it("a storage deletion failure is reported, never thrown", async () => {
    const { d } = deps({ remove: async () => { throw new Error("disk"); } });
    await expect(deleteStorageKeyIfUnreferenced(d, subject)).resolves.toBe("DELETE_FAILED");
  });

  it("a PRESERVE verdict performs neither a read nor a delete and emits a bounded diagnostic", async () => {
    const { d, remove, findFirst } = deps();
    const warn = vi.spyOn(console, "warn");
    await cleanUpOrphanedStageFile(d, subject, { action: "PRESERVE", reason: "PUBLICATION_OUTCOME_AMBIGUOUS" });
    expect(remove).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("logs never contain the raw storage key, secrets or signed URLs - only a hashed reference", async () => {
    const { d } = deps({ findFirst: async () => ({ id: "a-1" }) });
    const warn = vi.spyOn(console, "warn");
    const info = vi.spyOn(console, "info");
    await deleteStorageKeyIfUnreferenced(d, subject);
    await cleanUpOrphanedStageFile(d, subject, { action: "PRESERVE", reason: "VERIFICATION_FAILED" });
    const logged = JSON.stringify([...warn.mock.calls, ...info.mock.calls]);
    expect(logged).not.toContain(subject.storageKey);
    expect(logged).toContain(storageRef(subject.storageKey));
    expect(storageRef(subject.storageKey)).toMatch(/^sha256:[0-9a-f]{12}$/);
  });

  it("errorTag is bounded and carries no message text", () => {
    expect(errorTag(new Error("secret=abc https://signed.example/x?sig=1")).length).toBeLessThan(60);
    expect(errorTag(new Error("secret=abc"))).not.toContain("secret");
  });
});

// UX-3C.5A.4B.5.2-Fix1 (F50): fence-less decision used by the slide-deck and Slide Plan render paths.
describe("decideUnfencedOrphanCleanup / cleanUpAfterUnfencedPublicationError / cleanUpUnreferencedAfterCommit", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("only a body that never started or threw is treated as rolled back; a completed or cut-off body is ambiguous", () => {
    expect(decideUnfencedOrphanCleanup("NOT_ENTERED").action).toBe("VERIFY_THEN_DELETE");
    expect(decideUnfencedOrphanCleanup("BODY_THREW").action).toBe("VERIFY_THEN_DELETE");
    expect(decideUnfencedOrphanCleanup("BODY_COMPLETED")).toEqual({ action: "PRESERVE", reason: "PUBLICATION_OUTCOME_AMBIGUOUS" });
    expect(decideUnfencedOrphanCleanup("IN_BODY")).toEqual({ action: "PRESERVE", reason: "PUBLICATION_OUTCOME_AMBIGUOUS" });
  });

  it("an absent Artifact reference is NOT sufficient while the outcome is unresolved: no verification read, no delete", async () => {
    const { d, remove, findFirst } = deps(); // findFirst would report "no reference"
    expect(await cleanUpAfterUnfencedPublicationError(d, subject, "BODY_COMPLETED")).toBe("PRESERVED");
    expect(findFirst).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("a rolled-back body is deleted only after a verification read, and a reference still prevents it", async () => {
    const free = deps();
    expect(await cleanUpAfterUnfencedPublicationError(free.d, subject, "BODY_THREW")).toBe("DELETED");
    const held = deps({ findFirst: async () => ({ id: "a-1" }) });
    expect(await cleanUpAfterUnfencedPublicationError(held.d, subject, "NOT_ENTERED")).toBe("PRESERVED");
    expect(held.remove).not.toHaveBeenCalled();
  });

  it("neither wrapper ever throws, even if the logger itself throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("logger broke");
    });
    const { d } = deps({ findFirst: async () => ({ id: "a-1" }) });
    await expect(cleanUpAfterUnfencedPublicationError(d, subject, "BODY_THREW")).resolves.toBe("PRESERVED");
    await expect(cleanUpUnreferencedAfterCommit(d, subject)).resolves.toBe("PRESERVED");
  });

  it("after a committed result, an unreferenced own key is removed and a referenced one is kept", async () => {
    expect(await cleanUpUnreferencedAfterCommit(deps().d, subject)).toBe("DELETED");
    const held = deps({ findFirst: async () => ({ id: "a-1" }) });
    expect(await cleanUpUnreferencedAfterCommit(held.d, subject)).toBe("PRESERVED");
    expect(held.remove).not.toHaveBeenCalled();
  });
});
