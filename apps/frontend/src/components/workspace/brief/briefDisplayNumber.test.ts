import { describe, expect, it } from "vitest";
import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";
import { confirmedBriefNote, displayNumberOf } from "./briefDisplayNumber";

/** UX-3C.5CD.R5.FIX6 (B). The one reader of a Brief version's USER-FACING number. */
type Rows = Pick<CanonicalBriefVersionsResponse, "versions">;
const row = (id: string, version: number, displayNumber: number) => ({ id, version, displayNumber }) as unknown as Rows["versions"][number];

describe("displayNumberOf", () => {
  it("reads the server's display number by IMMUTABLE id - the persisted version is never used (persisted 7 shows 1)", () => {
    expect(displayNumberOf({ versions: [row("c7", 7, 1)] }, "c7")).toBe(1);
  });

  it("a PINNED confirmed row outside the natural first page keeps its server-computed rank (not its array index, the loaded row count or its version)", () => {
    // The first page holds the newest natural rows (ranks 12, 11); the confirmed version (persisted 7, rank 3) is a supplemental row appended after them.
    const history = { versions: [row("draft", 20, 12), row("v19", 19, 11), row("confirmed", 7, 3)] };
    expect(displayNumberOf(history, "confirmed")).toBe(3);
    expect(displayNumberOf(history, "draft")).toBe(12);
    expect(displayNumberOf({ versions: [...history.versions].reverse() }, "confirmed")).toBe(3); // order does not matter
  });

  it("has NO number for a version the history does not list, an unreadable history, a missing id, or a malformed rank - never a fallback", () => {
    const history = { versions: [row("a", 5, 2)] };
    expect(displayNumberOf(history, "removed-elsewhere")).toBeNull();
    expect(displayNumberOf(null, "a")).toBeNull();
    expect(displayNumberOf(undefined, "a")).toBeNull();
    expect(displayNumberOf(history, null)).toBeNull();
    expect(displayNumberOf(history, undefined)).toBeNull();
    expect(displayNumberOf({ versions: [row("a", 5, 0)] }, "a")).toBeNull();
    expect(displayNumberOf({ versions: [row("a", 5, 1.5)] }, "a")).toBeNull();
    expect(displayNumberOf({ versions: [{ id: "a", version: 5 } as never] }, "a")).toBeNull(); // no displayNumber: the persisted 5 is NOT substituted
  });

  it("after a removal and refetch the same id has its NEW number (numbers are re-read, never cached by position)", () => {
    expect(displayNumberOf({ versions: [row("c", 7, 3)] }, "c")).toBe(3);
    expect(displayNumberOf({ versions: [row("c", 7, 1)] }, "c")).toBe(1);
  });
});

describe("confirmedBriefNote", () => {
  it("names the number when known, in the existing wording", () => {
    expect(confirmedBriefNote(1, false)).toBe("Confirmed (v1)");
    expect(confirmedBriefNote(1, true)).toBe("Confirmed (v1) - draft pending");
  });
  it("is number-free (not 'v0', not 'vnull') when no authoritative number exists", () => {
    expect(confirmedBriefNote(null, false)).toBe("Confirmed");
    expect(confirmedBriefNote(null, true)).toBe("Confirmed - draft pending");
  });
});
