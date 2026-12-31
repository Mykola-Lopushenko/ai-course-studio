import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.2 (F8). The ONE implementation of the downstream stale cascade below ScriptVersion:
 *
 *   ScriptVersion -> SlideDeckVersion (scriptVersionId)  -> VideoVersion (deckVersionId)
 *   ScriptVersion -> AudioVersion     (scriptVersionId)  -> VideoVersion (audioVersionId)
 *
 * It depends on NOTHING but the Prisma transaction client (no service imports), so slides / voice / video / scripts / outline can all use it without a module cycle; the
 * historical exported names in those services are thin re-exports of these functions.
 *
 * CONTRACT
 *  - Propagation follows EXACT immutable dependency ids. A deck/audio is staled only if it is live (IN_REVIEW / APPROVED / WAIVED) and pinned to one of the given ids; the
 *    videos staled are exactly those pinned (deckVersionId / audioVersionId) to the decks/audio rows THIS call just staled. Other lessons, courses and unrelated versions
 *    are never touched (every query is courseId-scoped and id-scoped).
 *  - IDEMPOTENT: a second run finds no live deck/audio rows for the ids, so it stages no further update. STALE rows are never revived, rewritten or deleted; content, media
 *    artifacts and approval pointers are untouched (a stale pointer stays readable/exportable, exactly like the existing deck/audio staling).
 *  - Nothing is regenerated, refunded, cancelled or settled; no GenerationJob / ledger / balance row is read or written.
 *  - Videos already live on a deck/audio that was staled BEFORE this change (historical gap) are NOT repaired here: no backfill (reported, not fabricated).
 *
 * LOCK ORDER (row locks taken by the UPDATEs, in this order): ScriptVersion (caller) -> SlideDeckVersion -> AudioVersion -> VideoVersion. The only callers that already hold a
 * Lesson lock (the approve transactions) take Lesson AFTER these rows; see scripts.service.ts approveScriptVersion. Never call these helpers while holding a GenerationJob,
 * balance or ledger row lock (the worker publication paths do not, and must not).
 */
const LIVE = ["IN_REVIEW", "APPROVED", "WAIVED"] as const;

export async function staleVideosForDeckVersions(tx: Tx, courseId: string, deckVersionIds: string[]): Promise<void> {
  if (deckVersionIds.length === 0) return;
  await tx.videoVersion.updateMany({
    where: { courseId, deckVersionId: { in: deckVersionIds }, status: { in: [...LIVE] } },
    data: { status: "STALE" },
  });
}

export async function staleVideosForAudioVersions(tx: Tx, courseId: string, audioVersionIds: string[]): Promise<void> {
  if (audioVersionIds.length === 0) return;
  await tx.videoVersion.updateMany({
    where: { courseId, audioVersionId: { in: audioVersionIds }, status: { in: [...LIVE] } },
    data: { status: "STALE" },
  });
}

/**
 * Bounded re-read passes. The capture (a SELECT) and the staling UPDATE are separate statements, so under READ COMMITTED a dependent that COMMITTED between them
 * would be missed by the id list. Each pass therefore re-reads the still-live dependents of the same scripts and stales any newcomer (and its videos); it stops as soon
 * as a pass finds none. This closes the in-transaction window deterministically; a dependent that commits AFTER the last statement is outside any transaction-local
 * protocol (it would need a lock on the parent in the worker publication path - deferred, see the Fix1 report, B2/D11).
 */
const MAX_PASSES = 3;

/** Stales live decks built from the given scripts, then the videos pinned to exactly those decks. */
export async function staleSlideDecksForScriptVersions(tx: Tx, courseId: string, scriptVersionIds: string[]): Promise<void> {
  if (scriptVersionIds.length === 0) return;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const decks = await tx.slideDeckVersion.findMany({
      where: { courseId, scriptVersionId: { in: scriptVersionIds }, status: { in: [...LIVE] } },
      select: { id: true },
    });
    if (decks.length === 0) return;
    const deckIds = decks.map((d) => d.id);
    await tx.slideDeckVersion.updateMany({
      where: { courseId, id: { in: deckIds }, status: { in: [...LIVE] } },
      data: { status: "STALE" },
    });
    await staleVideosForDeckVersions(tx, courseId, deckIds);
  }
}

/** Stales live audio built from the given scripts, then the videos pinned to exactly that audio. */
export async function staleAudioVersionsForScriptVersions(tx: Tx, courseId: string, scriptVersionIds: string[]): Promise<void> {
  if (scriptVersionIds.length === 0) return;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const audio = await tx.audioVersion.findMany({
      where: { courseId, scriptVersionId: { in: scriptVersionIds }, status: { in: [...LIVE] } },
      select: { id: true },
    });
    if (audio.length === 0) return;
    const audioIds = audio.map((a) => a.id);
    await tx.audioVersion.updateMany({
      where: { courseId, id: { in: audioIds }, status: { in: [...LIVE] } },
      data: { status: "STALE" },
    });
    await staleVideosForAudioVersions(tx, courseId, audioIds);
  }
}

/**
 * UX-3C.5A.4B.5.4-Fix1 / D31 (F54). Strategy REPLACEMENT cascade, called under the Course lock by the strategy approve / waive writers when the approved-strategy pointer moves from `replacedStrategyId`
 * to a DIFFERENT strategy. Follows the ONE authoritative persisted relation, OutlineVersion.strategyVersionId (never fork ancestry, never a JSON path): every live script whose own outline recorded
 * the replaced strategy is staled, then its decks / audio and their videos through the shared helper below (order script -> deck -> audio -> video, the established lock order).
 *  - EXPLICIT NULL IS EXEMPT: an outline that recorded no strategy matches no `strategyVersionId` filter, so its scripts and dependents are untouched;
 *  - only LIVE rows (IN_REVIEW / APPROVED / WAIVED) change; STALE rows, content, Artifacts, approval pointers, jobs, quotes, balances and ledger rows are untouched; nothing is cancelled or regenerated;
 *  - IDEMPOTENT: a second run finds no live script. Outline versions themselves are NOT staled here (a separate lifecycle decision, reported).
 */
export async function staleDependentsForReplacedStrategy(tx: Tx, courseId: string, replacedStrategyId: string): Promise<void> {
  const outlines = await tx.outlineVersion.findMany({ where: { courseId, strategyVersionId: replacedStrategyId }, select: { id: true } });
  if (outlines.length === 0) return;
  const outlineIds = outlines.map((o) => o.id);
  const scripts = await tx.scriptVersion.findMany({ where: { courseId, outlineVersionId: { in: outlineIds }, status: { in: [...LIVE] } }, select: { id: true } });
  if (scripts.length === 0) return;
  const scriptIds = scripts.map((x) => x.id);
  await tx.scriptVersion.updateMany({ where: { courseId, id: { in: scriptIds }, status: { in: [...LIVE] } }, data: { status: "STALE" } });
  await staleDependentsForScriptVersions(tx, courseId, scriptIds);
}

/** Both script-dependent branches in the fixed order deck -> audio (each followed by its videos). */
export async function staleDependentsForScriptVersions(tx: Tx, courseId: string, scriptVersionIds: string[]): Promise<void> {
  await staleSlideDecksForScriptVersions(tx, courseId, scriptVersionIds);
  await staleAudioVersionsForScriptVersions(tx, courseId, scriptVersionIds);
}
