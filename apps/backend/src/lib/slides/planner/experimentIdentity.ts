import { canonicalJson, sha256Hex } from "../reviewItems";

/**
 * Pre-15C Milestone P3B-2B.6. The experiment-identity formula, in ONE place. It is pure (no I/O, no SDK, no env) so both
 * the live-experiment packet and the offline saved-response replay derive the id the same way and cannot drift.
 * Moved verbatim from liveExperiment/experimentPacket.ts, which re-exports it: version, fields and output are unchanged.
 * (Historical note: the pre-A4-R3-1 packet yielded exp-df177c4672af543f. A4-R3-1 changed the prompt and draft schema, so
 * the current packet yields a different, computed id; the formula itself is untouched.)
 */
export const EXPERIMENT_PACKET_VERSION = "p3b2b2-experiment-packet-2";

export interface IdParts {
  scriptFingerprint: string;
  promptFingerprint: string;
  wireSchemaFingerprint: string;
  promptVersion: string;
  modelId: string;
  maxOutputTokens: number;
  maxCalls: number;
  maxEstimatedCostMicroUsd: number;
}

export function expectedExperimentId(p: IdParts): string {
  return `exp-${sha256Hex(canonicalJson({ v: EXPERIMENT_PACKET_VERSION, ...p })).slice(0, 16)}`;
}
