import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";
import type { VersionSummary } from "./BriefVersionSwitcher";

export type PageVerdict = { ok: true } | { ok: false; reason: string };

/** The presentation facts that must be IDENTICAL when a supplemental (pinned) row reappears at its natural position. `revision` / `createdAt` are deliberately excluded: a save changes the revision without changing any rank or role. */
const SAME_ROW_KEYS = ["id", "version", "displayNumber", "status", "role", "discardedAt", "confirmedAt", "canRemoveFromHistory", "hasUnresolvedConflict", "seedSource"] as const;
const sameRow = (a: VersionSummary, b: VersionSummary) => SAME_ROW_KEYS.every((k) => a[k] === b[k]);

/**
 * R5.FIX5.D. An older history page is merged ONLY when it provably belongs to the same history snapshot as the pages already shown. Display numbers are computed by the server over the
 * COMPLETE visible history, so a page read after a removal would otherwise be stitched to a first page read before it (shifted, duplicated or missing numbers).
 *
 * The primary guard is the server's `historyToken` (a fingerprint of the whole visible history, independent of the page boundaries) plus `nextDraftDisplayNumber`. The structural checks
 * below are independent defence in depth - they would also catch a token collision or a server defect - and make the merge fail closed:
 *  - every version is older than the cursor and strictly descending; no id repeats inside the incoming page; an id that is already shown is accepted ONLY when it is one of the first
 *    page's explicit SUPPLEMENTAL (pinned) rows reappearing at its natural position with identical metadata - any other repeat, or a supplemental row whose facts differ, is rejected;
 *  - display numbers are contiguous and the first one is exactly (the rank of the cursor row) - 1. The cursor row is the last row of the previous NATURAL page (found by its persisted
 *    version), never the minimum rank of everything shown: supplemental rows are not part of the natural sequence;
 *  - the cursor advances to the last row of the page, or ends (null) exactly when the page is not truncated, and a page that ends the history ends at display number 1.
 */
export function validateOlderPage(args: {
  first: { historyToken: string; nextDraftDisplayNumber: number; supplementalVersionIds: readonly string[] };
  known: readonly VersionSummary[];
  cursor: number;
  page: CanonicalBriefVersionsResponse;
}): PageVerdict {
  const { first, known, cursor, page } = args;
  if (page.historyToken !== first.historyToken) return { ok: false, reason: "TOKEN" };
  if (page.nextDraftDisplayNumber !== first.nextDraftDisplayNumber) return { ok: false, reason: "COUNT" };
  const v = page.versions;
  if (v.length === 0) return { ok: false, reason: "EMPTY" };
  const supplemental = new Set(first.supplementalVersionIds);
  const knownById = new Map(known.map((k) => [k.id, k]));
  const inPage = new Set<string>();
  for (const row of v) {
    if (inPage.has(row.id)) return { ok: false, reason: "DUPLICATE" };
    inPage.add(row.id);
    const shownRow = knownById.get(row.id);
    if (shownRow) {
      if (!supplemental.has(row.id)) return { ok: false, reason: "DUPLICATE" };
      if (!sameRow(shownRow, row)) return { ok: false, reason: "CONFLICT" };
    }
    if (row.version >= cursor) return { ok: false, reason: "CURSOR" };
  }
  for (let i = 1; i < v.length; i += 1) {
    if (v[i]!.version >= v[i - 1]!.version) return { ok: false, reason: "ORDER" };
    if (v[i]!.displayNumber !== v[i - 1]!.displayNumber - 1) return { ok: false, reason: "RANKS" };
  }
  const cursorRow = known.find((k) => k.version === cursor);
  if (!cursorRow || v[0]!.displayNumber !== cursorRow.displayNumber - 1) return { ok: false, reason: "CONTINUITY" };
  const last = v[v.length - 1]!;
  if (page.truncated ? page.nextBefore !== last.version : page.nextBefore !== null) return { ok: false, reason: "NEXT_CURSOR" };
  if (!page.truncated && last.displayNumber !== 1) return { ok: false, reason: "END" };
  if (last.displayNumber < 1) return { ok: false, reason: "RANKS" };
  return { ok: true };
}
