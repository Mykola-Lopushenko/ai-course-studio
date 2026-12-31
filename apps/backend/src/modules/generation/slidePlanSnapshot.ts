import { z } from "zod";
import { SLIDE_PLAN_GENERATION_STAGE } from "@ai-course-builder/shared";
import { SLIDE_PLAN_GENERATION_SETTINGS } from "./slidePlanGenerationSettings";

/**
 * A4-R3-4C.3 (D-C3.2). NEUTRAL Slide Plan execution-snapshot parser, extracted verbatim from `slidePlanExecution.ts` (which
 * re-exports it for compatibility). It is a pure validator: the only imports are zod, the shared stage constant and the
 * pure generation settings. It imports no environment, Prisma, billing, worker, offline runtime, planner, transport or SDK
 * code and has no side effects, so production spend bindings can verify a frozen job snapshot without loading any of them.
 *
 * What stays OUTSIDE the parser on purpose (security boundary): the job/quote/target/reservation cross-checks that need
 * database rows (`deriveSlidePlanSendBindings`, the worker's snapshot verification) and the server-side script
 * re-resolution. The parser validates the snapshot's own internal consistency only.
 */

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const posInt = z.number().int().positive();
const generationConfigSchema = z
  .object({
    modelId: z.string().min(1),
    maxInputTokens: posInt,
    maxOutputTokens: posInt,
    maxCalls: z.literal(1),
    maxEstimatedCostMicroUsd: posInt,
    safetyMarginPercent: posInt,
    allowRepair: z.literal(false),
  })
  .strict();
const versionsSchema = z
  .object({
    adapterVersion: z.string().min(1),
    promptVersion: z.string().min(1),
    promptFingerprint: hex64,
    draftSchemaVersion: z.string().min(1),
    wireSchemaFingerprint: hex64,
    sentenceIndexVersion: z.string().min(1),
    modelId: z.string().min(1),
    scriptVersionId: z.string().min(1),
    scriptFingerprint: hex64,
  })
  .strict();
const ceilingSchema = z
  .object({
    reservedCredits: posInt,
    maxProviderCostMicroUsd: posInt,
    targetGrossMarginPpm: z.number().int().min(0).max(999_999),
    microUsdPerCredit: posInt,
  })
  .passthrough();
// ---- versions and execution modes (R3-4D.4; the AUTHORITATIVE location of these constants) ---------------------------------

/** V1: the historical contract. It carries NO execution mode: it stays readable and settleable but can never authorize new execution. */
export const SLIDE_PLAN_SNAPSHOT_VERSION_V1 = "r3-4a-slide-plan-job-snapshot-1" as const;
/** V2: the current contract. It carries a mandatory frozen `executionMode`. */
export const SLIDE_PLAN_SNAPSHOT_VERSION_V2 = "r3-4a-slide-plan-job-snapshot-2" as const;
/** The execution-mode vocabulary (identical, as a set, to `STAGE_EXECUTION_MODES` of the stage adapter; a test pins that). */
export const SLIDE_PLAN_EXECUTION_MODES = ["production", "offline_test"] as const;
export type SlidePlanSnapshotExecutionMode = (typeof SLIDE_PLAN_EXECUTION_MODES)[number];
export const isSlidePlanExecutionMode = (v: unknown): v is SlidePlanSnapshotExecutionMode =>
  typeof v === "string" && (SLIDE_PLAN_EXECUTION_MODES as readonly string[]).includes(v);

/** The nested contract shared by V1 and V2 (every rule unchanged). */
const snapshotBodyShape = {
  stage: z.literal(SLIDE_PLAN_GENERATION_STAGE),
  lessonId: z.string().min(1),
  reservedCredits: posInt,
  stageInput: z
    .object({
      lessonId: z.string().min(1),
      scriptVersionId: z.string().min(1),
      scriptFingerprint: hex64,
    })
    .strict(),
  generationConfig: generationConfigSchema,
  quoteSettings: z
    .object({ targetGrossMargin: z.number().min(0).lt(1), usdPerCredit: z.number().positive() })
    .strict(),
  versions: versionsSchema,
  ceiling: ceilingSchema,
};

/** The full R3-4A quote/job snapshot, V1. Extra top-level keys (the ceiling's cost drivers) are tolerated; named ones are strict. */
export const slidePlanExecutionSnapshotSchema = z
  .object({
    snapshotVersion: z.literal(SLIDE_PLAN_SNAPSHOT_VERSION_V1),
    ...snapshotBodyShape,
  })
  .passthrough();
export type SlidePlanExecutionSnapshot = z.infer<typeof slidePlanExecutionSnapshotSchema>;

/** V2: the same body plus the mandatory frozen execution mode. */
export const slidePlanExecutionSnapshotV2Schema = z
  .object({
    snapshotVersion: z.literal(SLIDE_PLAN_SNAPSHOT_VERSION_V2),
    executionMode: z.enum(SLIDE_PLAN_EXECUTION_MODES),
    ...snapshotBodyShape,
  })
  .passthrough();
export type SlidePlanSnapshotV2 = z.infer<typeof slidePlanExecutionSnapshotV2Schema>;

/** The cross-field checks both versions share, unchanged from the pre-V2 parser. */
function passesSnapshotCrossChecks(s: Pick<SlidePlanExecutionSnapshot, "lessonId" | "reservedCredits" | "stageInput" | "generationConfig" | "versions" | "ceiling">): boolean {
  const { modelId: _m, ...settings } = s.generationConfig;
  void _m;
  const frozen = SLIDE_PLAN_GENERATION_SETTINGS as Record<string, unknown>;
  const settingsMatch = Object.keys(frozen).every(
    (k) => (settings as Record<string, unknown>)[k] === frozen[k],
  );
  return !(
    s.lessonId !== s.stageInput.lessonId ||
    s.reservedCredits !== s.ceiling.reservedCredits ||
    s.versions.scriptVersionId !== s.stageInput.scriptVersionId ||
    s.versions.scriptFingerprint !== s.stageInput.scriptFingerprint ||
    s.versions.modelId !== s.generationConfig.modelId ||
    !settingsMatch
  );
}

/**
 * Parses and cross-checks a V1 snapshot (HISTORICAL contract). Returns null for anything malformed, missing or inconsistent, and for every
 * other version (V2 included). Observable behavior is unchanged since R3-4C.3; the differential test pins it.
 */
export function parseSlidePlanExecutionSnapshot(raw: unknown): SlidePlanExecutionSnapshot | null {
  const p = slidePlanExecutionSnapshotSchema.safeParse(raw);
  if (!p.success) return null;
  return passesSnapshotCrossChecks(p.data) ? p.data : null;
}

/** Parses and cross-checks a V2 snapshot. A missing, null, unknown or wrongly typed `executionMode` returns null; it never falls back to V1. */
export function parseSlidePlanSnapshotV2(raw: unknown): SlidePlanSnapshotV2 | null {
  const p = slidePlanExecutionSnapshotV2Schema.safeParse(raw);
  if (!p.success) return null;
  return passesSnapshotCrossChecks(p.data) ? p.data : null;
}

export type SlidePlanSnapshotClass = { kind: "v1" } | { kind: "v2" } | { kind: "unsupported" };
/**
 * Classifies by the RAW `snapshotVersion` only, never by whether a parser happened to succeed, so a malformed V2 snapshot can never be
 * reinterpreted as V1 (or the reverse). Anything that is not exactly a known version literal is unsupported.
 */
export function classifySlidePlanSnapshot(raw: unknown): SlidePlanSnapshotClass {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { kind: "unsupported" };
  const v = (raw as { snapshotVersion?: unknown }).snapshotVersion;
  if (v === SLIDE_PLAN_SNAPSHOT_VERSION_V1) return { kind: "v1" };
  if (v === SLIDE_PLAN_SNAPSHOT_VERSION_V2) return { kind: "v2" };
  return { kind: "unsupported" };
}

/**
 * New-job eligibility of a QUOTE snapshot (cheap and narrow by design): the raw version is exactly V2 and the frozen mode is a known value.
 * It deliberately does not re-run the full structural parse, so established quote error classifications are not replaced by an early check;
 * the worker admission performs the full validation of both records.
 */
export function isSlidePlanQuoteEligibleForNewJob(raw: unknown): boolean {
  return classifySlidePlanSnapshot(raw).kind === "v2" && isSlidePlanExecutionMode((raw as { executionMode?: unknown }).executionMode);
}

/** HISTORICAL settlement reader (publication): accepts a valid V1 or a valid V2 snapshot. It is NOT an execution-eligibility check. */
export function parseSlidePlanSettlementSnapshot(
  raw: unknown,
): { version: 1; snap: SlidePlanExecutionSnapshot } | { version: 2; snap: SlidePlanSnapshotV2 } | null {
  const c = classifySlidePlanSnapshot(raw);
  if (c.kind === "v1") {
    const snap = parseSlidePlanExecutionSnapshot(raw);
    return snap ? { version: 1, snap } : null;
  }
  if (c.kind === "v2") {
    const snap = parseSlidePlanSnapshotV2(raw);
    return snap ? { version: 2, snap } : null;
  }
  return null;
}

export type SlidePlanAdmission =
  | { kind: "eligible"; mode: SlidePlanSnapshotExecutionMode; snap: SlidePlanSnapshotV2 }
  /** A valid, consistently linked V1 job/quote pair: historical, never eligible for new execution. */
  | { kind: "legacy_v1" }
  /** Malformed, unsupported or inconsistent (mixed-version, mode-mismatch) job/quote pair. */
  | { kind: "invalid"; reason: "job" | "quote" | "version" | "mode" };

/**
 * NEW-EXECUTION admission of a job snapshot together with its quote snapshot (R3-4D.4). Both sides are classified first, so a legacy pair is
 * recognized only when BOTH are valid V1; a mixed pair, a malformed record or an unsupported version is `invalid`. An eligible pair is two valid
 * V2 snapshots with the SAME frozen mode. Only version and mode are compared across the records (every other field keeps its existing check).
 * Pure: no environment, database or runtime state participates.
 */
export function admitSlidePlanSnapshots(jobRaw: unknown, quoteRaw: unknown): SlidePlanAdmission {
  const jc = classifySlidePlanSnapshot(jobRaw);
  const qc = classifySlidePlanSnapshot(quoteRaw);
  if (jc.kind === "unsupported") return { kind: "invalid", reason: "job" };
  if (qc.kind === "unsupported") return { kind: "invalid", reason: "quote" };
  if (jc.kind !== qc.kind) return { kind: "invalid", reason: "version" };
  if (jc.kind === "v1") {
    if (!parseSlidePlanExecutionSnapshot(jobRaw)) return { kind: "invalid", reason: "job" };
    if (!parseSlidePlanExecutionSnapshot(quoteRaw)) return { kind: "invalid", reason: "quote" };
    return { kind: "legacy_v1" };
  }
  const job = parseSlidePlanSnapshotV2(jobRaw);
  if (!job) return { kind: "invalid", reason: "job" };
  const quote = parseSlidePlanSnapshotV2(quoteRaw);
  if (!quote) return { kind: "invalid", reason: "quote" };
  if (job.executionMode !== quote.executionMode) return { kind: "invalid", reason: "mode" };
  return { kind: "eligible", mode: job.executionMode, snap: job };
}
