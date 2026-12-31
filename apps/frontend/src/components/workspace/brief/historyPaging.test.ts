import { describe, expect, it } from "vitest";
import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";
import { validateOlderPage } from "./historyPaging";

/** UX-3C.5CD R5.FIX5.D. PREPARED, NOT RUN by the implementer. Pure page-merge validation (the structural defence in depth behind the server's historyToken). */
type V = CanonicalBriefVersionsResponse["versions"][number];
const row = (version: number, displayNumber: number, id = `v${version}`) => ({ id, version, displayNumber }) as unknown as V;
const page = (versions: V[], over: Partial<CanonicalBriefVersionsResponse> = {}) => ({ historyToken: "t", nextDraftDisplayNumber: 6, truncated: false, nextBefore: null, versions, ...over }) as unknown as CanonicalBriefVersionsResponse;
const first = { historyToken: "t", nextDraftDisplayNumber: 6, supplementalVersionIds: [] as string[] };
const known = [row(5, 5), row(4, 4)];
const check = (p: CanonicalBriefVersionsResponse, o: { known?: V[]; cursor?: number } = {}) => validateOlderPage({ first, known: o.known ?? known, cursor: o.cursor ?? 4, page: p });

describe("validateOlderPage", () => {
  it("accepts a contiguous, same-snapshot page that ends the history at display number 1", () => {
    expect(check(page([row(3, 3), row(2, 2), row(1, 1)]))).toEqual({ ok: true });
  });
  it("accepts a truncated page whose cursor advances to its last row", () => {
    expect(check(page([row(3, 3), row(2, 2)], { truncated: true, nextBefore: 2 }))).toEqual({ ok: true });
  });
  it("accepts persisted numbers with gaps (hidden rows) as long as the display ranks are contiguous", () => {
    expect(check(page([row(5, 3), row(2, 2), row(1, 1)]), { known: [row(9, 5), row(7, 4)], cursor: 7 })).toEqual({ ok: true });
  });
  it.each([
    ["a different token", page([row(3, 3)], { historyToken: "other" }), "TOKEN"],
    ["a different count", page([row(3, 3)], { nextDraftDisplayNumber: 5 }), "COUNT"],
    ["an empty page", page([]), "EMPTY"],
    ["a duplicate of a shown id", page([row(4, 3, "v4")]), "DUPLICATE"],
    ["a row not older than the cursor", page([row(4, 3, "z")]), "CURSOR"],
    ["ascending versions", page([row(2, 3), row(3, 2)]), "ORDER"],
    ["a rank gap inside the page", page([row(3, 3), row(2, 1)]), "RANKS"],
    ["a first rank that does not follow the cursor row", page([row(3, 2), row(2, 1)]), "CONTINUITY"],
    ["a truncated page with a wrong next cursor", page([row(3, 3), row(2, 2)], { truncated: true, nextBefore: 9 }), "NEXT_CURSOR"],
    ["a final page that still has a cursor", page([row(3, 3), row(2, 2), row(1, 1)], { nextBefore: 1 }), "NEXT_CURSOR"],
    ["a final page that does not reach display number 1", page([row(3, 3), row(2, 2)]), "END"],
  ])("rejects %s", (_n, p, reason) => {
    expect(check(p)).toEqual({ ok: false, reason });
  });
  it("rejects a page when the cursor row is not among the pages already shown", () => {
    expect(check(page([row(3, 3)]), { cursor: 99 })).toMatchObject({ ok: false });
  });
});

describe("validateOlderPage: supplemental (pinned) rows", () => {
  const withMeta = (version: number, displayNumber: number, id: string, extra: Record<string, unknown> = {}) => ({ ...row(version, displayNumber, id), status: "approved", role: "current_confirmed", discardedAt: null, canRemoveFromHistory: false, ...extra }) as unknown as V;
  // natural first page: v9, v8 (cursor 8); pinned older rows delivered with it: v5 and v2 (their ranks are NOT contiguous with the natural rows)
  const known = [row(9, 9), row(8, 8), withMeta(5, 5, "v5"), withMeta(2, 2, "v2")];
  const first = { historyToken: "t", nextDraftDisplayNumber: 10, supplementalVersionIds: ["v5", "v2"] };
  const next = (versions: V[], over: Partial<CanonicalBriefVersionsResponse> = {}) => ({ historyToken: "t", nextDraftDisplayNumber: 10, truncated: false, nextBefore: null, versions, ...over }) as unknown as CanonicalBriefVersionsResponse;
  const natural = [row(7, 7), row(6, 6), withMeta(5, 5, "v5"), row(4, 4), row(3, 3), withMeta(2, 2, "v2"), row(1, 1)];

  it("accepts pinned rows reappearing at their natural position with identical metadata, using the NATURAL cursor row (not the minimum shown rank, which is 2)", () => {
    expect(validateOlderPage({ first, known, cursor: 8, page: next(natural) })).toEqual({ ok: true });
  });

  it("a supplemental row whose facts differ is a CONFLICT", () => {
    const conflicting = natural.map((r) => (r.id === "v5" ? withMeta(5, 5, "v5", { status: "stale", role: "superseded", canRemoveFromHistory: true }) : r));
    expect(validateOlderPage({ first, known, cursor: 8, page: next(conflicting) })).toEqual({ ok: false, reason: "CONFLICT" });
  });

  it("the same row is a DUPLICATE when it was not supplemental, and a duplicate inside the incoming page is always rejected", () => {
    expect(validateOlderPage({ first: { ...first, supplementalVersionIds: ["v2"] }, known, cursor: 8, page: next(natural) })).toEqual({ ok: false, reason: "DUPLICATE" });
    expect(validateOlderPage({ first, known, cursor: 8, page: next([row(7, 7), row(6, 6, "v7"), row(5, 5, "v7")]) })).toMatchObject({ ok: false });
    expect(validateOlderPage({ first, known: [row(9, 9), row(8, 8)], cursor: 8, page: next([row(7, 7, "dup"), row(6, 6, "dup")]) })).toEqual({ ok: false, reason: "DUPLICATE" });
  });
});
