import {
  SLIDE_PLAN_SNAPSHOT_VERSION_V2,
  classifySlidePlanSnapshot,
  isSlidePlanExecutionMode,
  type SlidePlanSnapshotExecutionMode,
} from "../../src/modules/generation/slidePlanSnapshot";

/**
 * A4-R3-4D.4. TEST-ONLY, stateless fixture helper (Q2.5). It is imported by tests only; no production module imports it, and it installs nothing:
 * the offline runtime is still installed (and cleared) by each suite's own existing, `NODE_ENV=test`-guarded `installSlidePlanOfflineRuntimeForTests`.
 *
 * WHY IT EXISTS. Every ordinary slide-plan quote is production-required (server policy, no request field). The offline execution suites need a job
 * frozen as `offline_test`. Rather than a seam in the production quote builder, a suite calls the REAL `createGenerationQuote`, then this helper
 * rewrites ONLY the `executionMode` of that newly created, still-unconsumed V2 quote, and then the REAL `createGenerationJob` copies the matching quote
 * snapshot into the job (so quote and job stay consistent by construction, and reservation, worker and settlement run for real).
 *
 * WHAT IT REFUSES. A quote that is missing, not a valid V2 snapshot, without a valid frozen mode, or already consumed by a job (a historical or live
 * job is never touched). It never edits a job. It is test setup on a fresh quote, not a mutation of historical production data.
 */
export interface OfflineQuoteStore {
  /** The stored `costDriversJson` of the quote, or `undefined` when the quote does not exist. */
  readSnapshot(quoteId: string): Promise<unknown | undefined>;
  /** True when ANY job already references the quote. */
  isConsumed(quoteId: string): Promise<boolean>;
  /** Writes the complete replacement snapshot of the (unconsumed) quote. */
  writeSnapshot(quoteId: string, snapshot: Record<string, unknown>): Promise<void>;
}

/** Re-freezes a freshly created, unconsumed V2 quote as `mode` (default `offline_test`). Returns the quote id for chaining. */
export async function freezeQuoteExecutionModeForTests(
  store: OfflineQuoteStore,
  quoteId: string,
  mode: SlidePlanSnapshotExecutionMode = "offline_test",
): Promise<string> {
  if (!isSlidePlanExecutionMode(mode)) throw new Error("fixture: unknown execution mode");
  const snap = await store.readSnapshot(quoteId);
  if (snap === undefined) throw new Error("fixture: the quote does not exist");
  if (classifySlidePlanSnapshot(snap).kind !== "v2") throw new Error("fixture: only a newly created V2 quote can be re-frozen");
  if ((snap as { snapshotVersion?: unknown }).snapshotVersion !== SLIDE_PLAN_SNAPSHOT_VERSION_V2) throw new Error("fixture: unexpected version");
  if (!isSlidePlanExecutionMode((snap as { executionMode?: unknown }).executionMode)) throw new Error("fixture: the quote has no valid frozen mode");
  if (await store.isConsumed(quoteId)) throw new Error("fixture: the quote is already consumed by a job; a job is never modified");
  await store.writeSnapshot(quoteId, { ...(snap as Record<string, unknown>), executionMode: mode });
  return quoteId;
}

type Row = Record<string, unknown>;
/** The in-memory stand-in of `tests/helpers/slidePlanGenerationDb.ts` (`world.quotes` / `world.jobs`). */
export function worldQuoteStore(world: { quotes: Row[]; jobs: Row[] }): OfflineQuoteStore {
  const find = (id: string) => world.quotes.find((q) => q.id === id);
  return {
    async readSnapshot(id) {
      const q = find(id);
      return q ? JSON.parse(JSON.stringify(q.costDriversJson)) : undefined;
    },
    async isConsumed(id) {
      return world.jobs.some((j) => j.quoteId === id);
    },
    async writeSnapshot(id, snapshot) {
      const q = find(id);
      if (!q) throw new Error("fixture: the quote does not exist");
      q.costDriversJson = JSON.parse(JSON.stringify(snapshot));
    },
  };
}

/** A real PostgreSQL client (only the Prisma delegates used here). Executing this against a database is the manually run suite's job. */
export interface PrismaQuoteClientLike {
  generationQuote: {
    findUnique(args: { where: { id: string } }): Promise<{ costDriversJson: unknown } | null>;
    update(args: { where: { id: string }; data: { costDriversJson: never } }): Promise<unknown>;
  };
  generationJob: { findUnique(args: { where: { quoteId: string } }): Promise<unknown | null> };
}
export function prismaQuoteStore(client: PrismaQuoteClientLike): OfflineQuoteStore {
  return {
    async readSnapshot(id) {
      const q = await client.generationQuote.findUnique({ where: { id } });
      return q ? q.costDriversJson : undefined;
    },
    async isConsumed(id) {
      return (await client.generationJob.findUnique({ where: { quoteId: id } })) !== null;
    },
    async writeSnapshot(id, snapshot) {
      await client.generationQuote.update({ where: { id }, data: { costDriversJson: snapshot as never } });
    },
  };
}
