import { createHash } from "node:crypto";
import {
  CANONICAL_SEED_ALGORITHM,
  canonicalSeedPredecessorSchema,
  canonicalSeedProvenanceSchema,
  outcomesEqual,
  readCanonicalOutcomes,
  withCanonicalOutcomes,
  type CanonicalSeedConflict,
  type CanonicalSeedOutcomesDecision,
  type CanonicalSeedPredecessor,
  type CanonicalSeedProvenance,
} from "@ai-course-builder/shared";

/**
 * UX-3C.5C/5D (D5). THE ONE deterministic, PURE function that decides the content and provenance of a NEW canonical Brief draft produced by an analysis.
 * Both publication paths (the legacy handler `handleBriefAnalysisSuccess` and the durable checkpoint publication `publishOnce`) call it, so identical accepted inputs
 * produce byte-identical content on either path. Nothing here reads a database, a clock or a random source: every input is passed in.
 *
 * Field ownership (verified against `completedIntakeStateSchema` and the three content write sites):
 *   A. Intake-owned: all 19 snapshot fields and any unknown keys the Intake layer itself preserved in the snapshot. ALWAYS taken from the analysed snapshot.
 *   B. Brief-authored: only `audienceAndGoals.learningOutcomes`, and only once a user edited it in the Brief. Reconciled by the single-field rule below.
 *   C/D. `adoptedRecommendations` / `clarificationAnswers`: written only by confirmation from THAT draft's own decisions; never seeded from an earlier version.
 *   F. Unknown or legacy keys of an OLDER canonical content: never resurrected (the previous rule copied them wholesale).
 *
 * This is NOT a generic recursive merge: exactly one field is reconciled, with three values (A = the predecessor's analysed Intake outcomes, B = the predecessor's
 * canonical outcomes, C = the newly analysed Intake outcomes).
 */

export interface SeedAnalysedBasis {
  readonly id: string;
  readonly dataJson: unknown;
}

/** The predecessor row as read under the Course lock, plus the immutable Intake snapshot it was analysed from (null when that row is missing). */
export interface SeedPredecessorRow {
  readonly id: string;
  readonly version: number;
  readonly status: "IN_REVIEW" | "APPROVED" | "WAIVED";
  readonly revision: number;
  readonly contentJson: unknown;
  readonly basisBriefVersionId: string;
  readonly basisDataJson: unknown | null;
}

/**
 * What the accepted job froze at quote time. `undefined` = the job carries no evidence at all (accepted before this contract existed); `null` = "there was no
 * predecessor"; an object = the exact predecessor the job was bound to.
 */
export type FrozenSeedPredecessor = CanonicalSeedPredecessor | null | undefined;

export interface SeedResult {
  readonly contentJson: Record<string, unknown>;
  readonly provenance: CanonicalSeedProvenance;
  /** true when the frozen predecessor evidence no longer matches: the draft is still created (the provider was paid) but is born STALE, never authoritative. */
  readonly bornStale: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Deterministic fingerprints
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** JSON with sorted object keys and no whitespace. Deterministic for any JSON value; `undefined` object members are skipped like JSON.stringify does. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item === undefined ? null : item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

const CONTENT_DOMAIN = "ai-course-builder/canonical-brief/content/v1\n";
const OUTCOMES_DOMAIN = "ai-course-builder/canonical-brief/outcomes/v1\n";

export function contentSha256(content: unknown): string {
  return createHash("sha256").update(CONTENT_DOMAIN + stableStringify(content ?? null)).digest("hex");
}

export function outcomesSha256(outcomes: readonly string[]): string {
  return createHash("sha256").update(OUTCOMES_DOMAIN + stableStringify([...outcomes])).digest("hex");
}

export function predecessorEvidence(row: Pick<SeedPredecessorRow, "id" | "version" | "status" | "revision" | "contentJson" | "basisBriefVersionId">): CanonicalSeedPredecessor {
  return {
    id: row.id,
    version: row.version,
    status: row.status.toLowerCase() as CanonicalSeedPredecessor["status"],
    revision: row.revision,
    contentSha256: contentSha256(row.contentJson),
    basisBriefVersionId: row.basisBriefVersionId,
  };
}

function evidenceMatches(frozen: CanonicalSeedPredecessor, current: CanonicalSeedPredecessor): boolean {
  return (
    frozen.id === current.id &&
    frozen.version === current.version &&
    frozen.status === current.status &&
    frozen.revision === current.revision &&
    frozen.contentSha256 === current.contentSha256 &&
    frozen.basisBriefVersionId === current.basisBriefVersionId
  );
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The seeding function
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

interface OutcomesRuling {
  readonly decision: CanonicalSeedOutcomesDecision;
  readonly outcomes: string[] | null;
  readonly conflict: CanonicalSeedConflict | null;
}

function ruleOutcomes(setup: string[] | null, predecessor: SeedPredecessorRow): OutcomesRuling {
  const brief = readCanonicalOutcomes(predecessor.contentJson); // B
  const basisOutcomes = predecessor.basisDataJson === null ? null : readCanonicalOutcomes(predecessor.basisDataJson); // A
  if (setup === null) return { decision: "adopt_setup", outcomes: null, conflict: null }; // nothing readable to reconcile: the snapshot stays as it is
  if (brief === null) return { decision: "canonical_unreadable", outcomes: setup, conflict: null };
  if (basisOutcomes === null) {
    if (outcomesEqual(brief, setup)) return { decision: "same_value", outcomes: setup, conflict: null };
    // Ownership is uncertain (the predecessor's own basis is missing or unreadable): never guess which side the user meant.
    return {
      decision: "conflict",
      outcomes: setup,
      conflict: { reason: predecessor.basisDataJson === null ? "BASIS_MISSING" : "BASIS_UNREADABLE", setupOutcomes: [...setup], briefOutcomes: [...brief] },
    };
  }
  if (outcomesEqual(brief, basisOutcomes)) return { decision: "adopt_setup", outcomes: setup, conflict: null }; // B == A: the Brief never diverged from Setup
  if (outcomesEqual(setup, basisOutcomes)) return { decision: "preserve_brief", outcomes: brief, conflict: null }; // C == A: Setup unchanged, the Brief authorship survives
  if (outcomesEqual(brief, setup)) return { decision: "same_value", outcomes: setup, conflict: null };
  return { decision: "conflict", outcomes: setup, conflict: { reason: "BOTH_CHANGED", setupOutcomes: [...setup], briefOutcomes: [...brief] } };
}

export function seedCanonicalDraft(input: {
  analysedBasis: SeedAnalysedBasis;
  /** The predecessor as it is NOW (read under the Course lock), or null when none exists. */
  currentPredecessor: SeedPredecessorRow | null;
  /** The predecessor evidence the accepted job froze. */
  frozenPredecessor: FrozenSeedPredecessor;
}): SeedResult {
  const { analysedBasis, currentPredecessor, frozenPredecessor } = input;
  const base = analysedBasis.dataJson;
  const content: Record<string, unknown> =
    typeof base === "object" && base !== null && !Array.isArray(base) ? clone(base as Record<string, unknown>) : {};

  const current = currentPredecessor ? predecessorEvidence(currentPredecessor) : null;
  let predecessorCheck: CanonicalSeedProvenance["predecessorCheck"];
  let recorded: CanonicalSeedPredecessor | null;
  let bornStale = false;
  let usablePredecessor: SeedPredecessorRow | null = null;

  if (frozenPredecessor === undefined) {
    // Accepted before the contract existed: no evidence to verify and none is invented. Intake-owned fields come from the snapshot; nothing is preserved.
    predecessorCheck = "unverified_legacy_job";
    recorded = null;
  } else if (frozenPredecessor === null) {
    if (current === null) {
      predecessorCheck = "verified";
      recorded = null;
    } else {
      predecessorCheck = "mismatch"; // a predecessor appeared after acceptance
      recorded = null;
      bornStale = true;
    }
  } else if (current !== null && evidenceMatches(frozenPredecessor, current)) {
    predecessorCheck = "verified";
    recorded = frozenPredecessor;
    usablePredecessor = currentPredecessor;
  } else {
    predecessorCheck = "mismatch"; // the predecessor changed, was replaced or disappeared: never silently pick a different one
    recorded = frozenPredecessor;
    bornStale = true;
  }

  let decision: CanonicalSeedOutcomesDecision;
  let conflict: CanonicalSeedConflict | null = null;
  let contentOut = content;

  if (bornStale) {
    decision = "predecessor_changed";
  } else if (usablePredecessor === null) {
    decision = "no_predecessor";
  } else {
    const ruling = ruleOutcomes(readCanonicalOutcomes(content), usablePredecessor);
    decision = ruling.decision;
    conflict = ruling.conflict;
    if (ruling.outcomes !== null) contentOut = withCanonicalOutcomes(content, ruling.outcomes);
  }

  const provenance = canonicalSeedProvenanceSchema.parse({
    v: 1,
    algorithm: CANONICAL_SEED_ALGORITHM,
    source: "analysis",
    analysedBasisId: analysedBasis.id,
    predecessor: recorded,
    predecessorCheck,
    outcomes: { decision, conflict, resolution: null },
  });
  return { contentJson: contentOut, provenance, bornStale };
}

/** The provenance of a draft forked from a confirmed version by a manual Outcomes edit. The content is the confirmed content with only the outcomes path replaced. */
export function seedManualFork(input: { confirmed: SeedPredecessorRow; outcomes: readonly string[] }): { contentJson: Record<string, unknown>; provenance: CanonicalSeedProvenance } {
  const { confirmed, outcomes } = input;
  const provenance = canonicalSeedProvenanceSchema.parse({
    v: 1,
    algorithm: CANONICAL_SEED_ALGORITHM,
    source: "manual_fork",
    analysedBasisId: confirmed.basisBriefVersionId,
    predecessor: predecessorEvidence(confirmed),
    predecessorCheck: "verified",
    outcomes: { decision: "manual_fork", conflict: null, resolution: null },
  });
  return { contentJson: withCanonicalOutcomes(clone(confirmed.contentJson), outcomes), provenance };
}

/** Reads the frozen predecessor evidence out of an accepted job's `inputSnapshot.stageInput.seedPredecessor`. undefined = absent (legacy); an invalid shape fails closed to undefined too. */
export function readFrozenSeedPredecessor(inputSnapshot: unknown): FrozenSeedPredecessor {
  if (typeof inputSnapshot !== "object" || inputSnapshot === null || Array.isArray(inputSnapshot)) return undefined;
  const stageInput = (inputSnapshot as { stageInput?: unknown }).stageInput;
  if (typeof stageInput !== "object" || stageInput === null || Array.isArray(stageInput)) return undefined;
  if (!("seedPredecessor" in (stageInput as Record<string, unknown>))) return undefined;
  const raw = (stageInput as { seedPredecessor?: unknown }).seedPredecessor;
  if (raw === null) return null;
  const parsed = canonicalSeedPredecessorSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
