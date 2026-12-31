import { randomUUID } from "node:crypto";
import type { GenerationJob } from "@prisma/client";
import { MAX_OWNER_ID_LENGTH } from "./briefAnalysisCheckpoint";

/**
 * UX-3C.5A.4A.P2.2 - unique OWNERSHIP EPISODES for checkpoint-managed brief_analysis jobs.
 *
 * Existing fields only (no schema change; the provider-reference column is not used):
 *   lockedBy  = "bacp1:" + <worker identity> + ":" + <random UUID>   - unique per claim episode; the "bacp1:" prefix is also the durable marker that the job
 *               is checkpoint-managed, so it can never fall back to the legacy provider path.
 *   claimedAt = the episode timestamp. The FIRST claim sets it to "now"; every later claim is STRICTLY later than the previous value (previous + 1 ms at
 *               minimum), so (lockedBy, claimedAt) identifies exactly one episode even when two claims land in the same millisecond.
 *   startedAt = the immutable first-claim timestamp: equal to claimedAt on the first claim and never rewritten afterwards. startedAt === claimedAt therefore
 *               means "this is the first episode"; any other managed episode is a RECLAIM and must never execute the provider.
 */
export const EPISODE_LOCKED_BY_PREFIX = "bacp1:";
const WORKER_ID_MAX = 64;

export function newEpisodeLockedBy(workerId: string): string {
  const id = `${EPISODE_LOCKED_BY_PREFIX}${workerId.slice(0, WORKER_ID_MAX)}:${randomUUID()}`;
  if (id.length > MAX_OWNER_ID_LENGTH) throw new RangeError("episode owner id too long");
  return id;
}

export function isEpisodeOwner(lockedBy: string | null | undefined): boolean {
  return typeof lockedBy === "string" && lockedBy.startsWith(EPISODE_LOCKED_BY_PREFIX);
}

/** Strictly later than `previous` (when there is one) and never earlier than `now`. */
export function nextEpisodeClaimedAt(previous: Date | null | undefined, now: Date): Date {
  if (!previous) return now;
  return new Date(Math.max(now.getTime(), previous.getTime() + 1));
}

/** True when the job row shows the FIRST episode of a managed job (startedAt equals claimedAt). */
export function isFirstEpisode(job: Pick<GenerationJob, "startedAt" | "claimedAt">): boolean {
  return job.startedAt !== null && job.claimedAt !== null && job.startedAt.getTime() === job.claimedAt.getTime();
}

export type BriefAnalysisClaimKind = "LEGACY" | "MANAGED_FIRST" | "MANAGED_RECLAIM";

/**
 * Decides how a QUEUED brief_analysis candidate is claimed.
 *  - Already managed (episode owner marker OR an existing checkpoint): ALWAYS managed, whatever the gate says. startedAt === null with a checkpoint is an anomaly
 *    that is still handled as a reclaim (never a provider call).
 *  - Not managed: a never-started job becomes a managed first claim ONLY when the gate is open; otherwise the legacy claim is used unchanged.
 */
export function decideBriefAnalysisClaim(
  candidate: Pick<GenerationJob, "lockedBy" | "startedAt">,
  hasCheckpoint: boolean,
  gateReady: boolean,
): BriefAnalysisClaimKind {
  if (isEpisodeOwner(candidate.lockedBy) || hasCheckpoint) return "MANAGED_RECLAIM";
  if (gateReady && candidate.startedAt === null) return "MANAGED_FIRST";
  return "LEGACY";
}

/** In-process duplicate-entry guard: the same ownership episode can run the managed path at most once per process. Episodes are random-UUID unique, so no other process can hold the same key. */
const enteredEpisodes = new Set<string>();
const ENTERED_EPISODES_MAX = 50_000;

export function enterEpisodeOnce(job: Pick<GenerationJob, "id" | "lockedBy" | "claimedAt">): boolean {
  const key = `${job.id}|${job.lockedBy ?? ""}|${job.claimedAt?.getTime() ?? 0}`;
  if (enteredEpisodes.has(key)) return false;
  if (enteredEpisodes.size >= ENTERED_EPISODES_MAX) {
    const oldest = enteredEpisodes.values().next().value;
    if (oldest !== undefined) enteredEpisodes.delete(oldest);
  }
  enteredEpisodes.add(key);
  return true;
}

/** Test hook. */
export function resetEnteredEpisodesForTests(): void {
  enteredEpisodes.clear();
}
