import { createHash } from "node:crypto";
import type { BriefAnalysisResultCheckpoint as CheckpointRow, Prisma, PrismaClient } from "@prisma/client";
import { briefAnalysisAiOutputSchema, type BriefAnalysisAiOutput } from "@ai-course-builder/shared";

/**
 * UX-3C.5A.4A.P2.1. Durable result CHECKPOINT FOUNDATION for the `brief_analysis` stage ONLY.
 *
 * WHAT THIS MODULE IS: persistence, validation, hashing and ownership-fenced creation of one checkpoint row per job - the already-obtained, already
 * validated provider result - so a later authorized step (P2.2 publication / recovery) can publish it locally without another provider request.
 *
 * WHAT THIS MODULE IS NOT (and must stay): nothing here calls an AI provider, reserves / charges / releases credits, publishes a Canonical Brief, touches
 * downstream stage state, changes a job's status, schedules recovery or settles a permanent failure. It is NOT imported by generation.worker.ts or any
 * other production file in P2.1 - it is inert until P2.2 wires it. Do not add a feature flag that half-activates it.
 *
 * ---------------------------------------------------------------------------------------------------------------------------------------------------------
 * CANONICAL SERIALIZATION (schema version 1) - `canonicalSerialize`
 *   - null -> "null"; true/false -> "true"/"false".
 *   - number: must be finite (NaN / +-Infinity are REJECTED, never turned into null); rendered by JSON.stringify (so -0 -> "0", which is the same JSON value).
 *   - string: JSON.stringify of the exact string, no Unicode normalization or trimming. A string or object key containing U+0000 is REJECTED (PostgreSQL jsonb
 *     cannot store it, so accepting it would fail only later, at insert time).
 *   - array: element order preserved; sparse arrays and `undefined` elements REJECTED.
 *   - object: only plain objects (prototype Object.prototype or null) are accepted; keys sorted by UTF-16 code-unit order (the default Array#sort);
 *     an `undefined` property value is REJECTED (it is never silently dropped, so it cannot alter a hash unnoticed); symbol keys REJECTED.
 *   - undefined, function, symbol, bigint, Date, Map, Set, class instances: REJECTED. Cycles and depth > 64: REJECTED.
 *   JSON null and a missing field therefore never collide: a missing field is simply absent from the object, null is rendered as "null".
 *
 * HASHES (lowercase hex SHA-256 over the UTF-8 bytes of a domain-prefixed string)
 *   inputSnapshotSha256 = sha256("ai-course-builder/brief-analysis-checkpoint/input/v1\n" + canonical(job.inputSnapshot))
 *   resultSha256 = sha256("ai-course-builder/brief-analysis-checkpoint/result/v1\n" + canonical({
 *       v: 1, stage: "brief_analysis", jobId, inputSnapshotSha256, result, actualCreditsUsed,
 *       usage: usageMetadata === undefined ? { present: false } : { present: true, value: usageMetadata } }))
 *   Recovery counters, nextPublishAt, lastErrorCode and every timestamp are NOT part of the identity.
 * ---------------------------------------------------------------------------------------------------------------------------------------------------------
 * OWNERSHIP FENCE CONTRACT (F1) - see `BriefAnalysisOwnershipToken`
 *   A checkpoint may be created only inside a transaction whose FIRST data statement locks the GenerationJob row (FOR UPDATE) and, under that lock, finds
 *   exact job id, stage = brief_analysis, status RUNNING, lockedBy equal to the token's and claimedAt equal (to the millisecond) to the token's.
 *   CURRENT LIMITATION (documented, NOT changed here): claimNextJob sets lockedBy to a process-level worker id that defaults to the constant "worker-1", so
 *   two claim EPISODES of the same job can share lockedBy and differ only by claimedAt (ms precision). That is why the fence compares BOTH fields, and why
 *   a P2.2 claim change is REQUIRED before this contract is considered strong: every claim / takeover must write a lockedBy that is unique per claim episode
 *   (for example `<workerId>:<random uuid>`) and a takeover must change claimedAt. The checkpoint side already requires only "exact lockedBy + exact claimedAt"
 *   and therefore works unchanged once the worker supplies episode-unique values. P2.1 does not touch claim behavior or any other stage.
 *
 * LOCK ORDER (F5): GenerationJob row -> checkpoint row. This module never takes the Course lock; the future publication path (Course -> job -> checkpoint ->
 *   Brief rows -> settlement resources) is NOT implemented here, and no global deadlock-freedom claim is made.
 *
 * PAYLOAD SIZE LIMITS (P2-D4 / F9) - two INDEPENDENT limits in two DIFFERENT representations; there is NO guaranteed conversion ratio between them.
 *   Runtime (this module): UTF-8 byte length of canonicalSerialize(value): result <= 524288 (512 KiB), usage metadata <= 8192 (8 KiB).
 *   Database (migration CHECKs): octet_length(jsonb::text): result <= 1048576 (1 MiB), usage metadata <= 16384 (16 KiB).
 *   jsonb text is PostgreSQL's own rendering (it adds a space after ':' and ',', normalizes numbers - for example 1e+300 is rendered as 301 digits - and may
 *   re-escape strings), so a payload that passes the runtime limit can in principle exceed the database limit. That case is NOT retryable contention: the
 *   insert fails with SQLSTATE 23514 on a known checkpoint constraint and is reported as CHECKPOINT_CONSTRAINT_VIOLATION (confirmed, permanent for this
 *   payload). Payloads are never truncated and the limits are not raised here.
 *
 * USAGE EVIDENCE AND PUBLICATION ELIGIBILITY (P2-D1, clarified by V1-D1 / V1-D2) - see `assessUsageEvidence` / `requirePublicationEligibility`
 *   Durable checkpoint persistence is SEPARATE from publication eligibility. A valid Brief result is preserved whatever its usage evidence; only COMPLETE and
 *   VERIFIED_ZERO evidence makes it publishable. FUTURE CALLER REQUIREMENT (P2.2, not implemented here): when requirePublicationEligibility reports
 *   ineligible and reliable usage cannot be established without another paid provider request, the caller applies the approved P-D1 terminal policy in ONE
 *   transaction - job FAILED, the existing reservation released exactly once, checkpoint ABANDONED (abandonedAt set, payload retained 30 days), no Brief,
 *   no charge - and NEVER retries the provider or publishes. Temporary failures and unresolved database outcomes preserve checkpoint and reservation.
 *   PROVIDER-COMPATIBLE FIELDS (V1-D1). Source facts: the Anthropic SDK Usage type requires input_tokens / output_tokens and types the two cache counts
 *   `number | null`; claudeProvider.ts writes an absent count as null; pricing.ts and the provider-spend pricing both price an absent cache count as 0.
 *     model                                          required non-empty string
 *     inputTokens, outputTokens                      required non-negative safe integers; absent / null -> INCOMPLETE (never read as zero)
 *     cacheCreationInputTokens, cacheReadInputTokens absent or null = ZERO FOR EVIDENCE ASSESSMENT ONLY. The stored original keeps null / absent exactly as
 *                                                    supplied (it is persisted and hashed verbatim, never rewritten to 0). A PRESENT invalid cache count
 *                                                    (negative, fractional, non-finite, unsafe-integer, string - nothing is coerced) is MALFORMED.
 *   MALFORMED takes precedence over INCOMPLETE. VERIFIED_ZERO requires a valid model, EXPLICIT inputTokens = 0 and outputTokens = 0, both effective cache counts
 *   0, and actualCreditsUsed = 0. Entirely missing usage is MISSING. The credit/usage contradiction rule (non-zero effective counts with 0 credits, or all-zero
 *   counts with positive credits -> MALFORMED) rests on the CURRENTLY CONFIGURED pricing behavior: every configured rate is positive and usdCostToCredits
 *   rounds up, so any positive usage costs at least 1 credit and zero usage costs 0. A future zero-rate pricing entry requires an explicit review of this
 *   rule. Nothing is priced or recomputed here; pricing.ts, providers and MockProvider are untouched. MockProvider returns no usage metadata, so its results
 *   assess as MISSING: its compatibility is an explicit P2.2 prerequisite and NO bypass or fabricated evidence exists here.
 *   MALFORMED SENTINEL (V1-D2). Usage that cannot be stored safely (JSON null, non-object, non-canonical JSON, over the runtime size limit, or carrying the
 *   reserved key "unstorable" in any shape other than the exact sentinel) is replaced by the sanitized, immutable object
 *   {"unstorable":"USAGE_EVIDENCE_NOT_STORABLE"} in usageMetadataJson (the existing jsonb-object column and CHECKs accept it; no schema change). The sentinel
 *   holds NO raw usage, is hashed like any other usage value (so it differs from SQL NULL = "no usage"), ALWAYS assesses as MALFORMED, is never publishable and
 *   does not depend on the mutable lastErrorCode. All unstorable inputs share this one representation (documented, intended); an external caller that
 *   supplies the exact sentinel simply gets the same ineligible checkpoint. Replaying "no usage" against a stored sentinel (or the reverse) hashes differently
 *   and is reported as CONFLICT, never as equivalence; an existing checkpoint is never overwritten. Storable-but-invalid usage (for example a negative count)
 *   is still kept verbatim as evidence and assesses as MALFORMED.
 *
 * ATTEMPT LIMITS (P2-D4 / F11): publishAttempts has a database CHECK of 0..1000. 1000 is ONLY a database integrity ceiling. The approved APPLICATION
 *   limits (exported below) are 20 total publication attempts, 3 per episode, 120 s lease, 30 min maximum backoff, 24 h deadline, 0 extra provider requests.
 *   P2.2 must never begin a 21st publication attempt, must increment publishAttempts atomically under the job-row ownership fence, and must keep
 *   checkpoint-RESOLUTION attempts (this module, at most 3, never written to the row) separate from PUBLICATION attempts. Neither loop exists in this module.
 *
 * CALLER CONTRACT FOR AMBIGUOUS OUTCOMES (F2 / V1-D3): see `persistBriefAnalysisCheckpoint`. UNRESOLVED_COMMIT_OUTCOME must NEVER be routed into the generic
 *   worker failure path (no FAILED, no reservation release, no checkpoint delete or overwrite). The provider-response -> checkpoint-commit interval is NOT made
 *   crash-safe by this module. A deterministic outcome returned by a RESOLUTION attempt (ownership lost, conflict, corrupt / terminal existing checkpoint, ...)
 *   carries `afterAmbiguity: true`: the ORIGINAL commit may have succeeded, so such an outcome NEVER implies confirmed absence
 *   (classifyCheckpointOutcome reports confirmedNotPersistedByThisCall = false and originalCommitAmbiguous = true). The marker is evidence of context, NOT
 *   proof that the ambiguity was resolved. Only CREATED / EXISTING_EQUIVALENT carry a `resolution` that establishes the original outcome: P2.2 must treat
 *   everything else after an ambiguous original as "a checkpoint for this job may exist" (read it with the fenced validated read before acting).
 */

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export const BRIEF_ANALYSIS_STAGE = "brief_analysis";
export const CHECKPOINT_SCHEMA_VERSION = 1;

/** Runtime ceilings on the UTF-8 byte length of the CANONICAL JSON text. Independent of (and, by choice, below) the database ceilings, which measure jsonb::text. */
export const RESULT_MAX_CANONICAL_BYTES = 524_288;
export const USAGE_MAX_CANONICAL_BYTES = 8_192;
/** Database ceilings: octet_length of the jsonb::text rendering, mirrored from the migration for tests and documentation. NOT derivable from the runtime ceilings. */
export const DB_RESULT_MAX_BYTES = 1_048_576;
export const DB_USAGE_MAX_BYTES = 16_384;
/** GenerationJob.actualCreditsUsed / the checkpoint column are 32-bit INTEGER. */
export const MAX_ACTUAL_CREDITS = 2_147_483_647;
export const MAX_CANONICAL_DEPTH = 64;
export const MAX_OWNER_ID_LENGTH = 256;

export const CHECKPOINT_LOCK_TIMEOUT = "3000ms";
/** Same shape as the A.3 / financial transactions: explicit READ COMMITTED (the post-lock reads must be fresh statement snapshots), bounded wait and runtime. */
export const CHECKPOINT_TRANSACTION_OPTIONS = { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 10_000 } as const;
/**
 * P2-D3: after ONE initial persistence attempt whose outcome is ambiguous, at most THREE additional checkpoint-RESOLUTION attempts (idempotent, job-lock-first,
 * ownership-fenced re-runs). Independent of publication attempts; never written to publishAttempts. Never repeats a provider request.
 */
export const MAX_RESOLUTION_ATTEMPTS = 3;
/** Approved APPLICATION recovery limits (P-D3 / P2-D4). Exported as the single source for P2.2; NOT used by any loop in this module. */
export const APPLICATION_MAX_TOTAL_PUBLISH_ATTEMPTS = 20;
export const APPLICATION_MAX_PUBLISH_ATTEMPTS_PER_EPISODE = 3;
export const RECOVERY_LEASE_SECONDS = 120;
export const RECOVERY_MAX_BACKOFF_MINUTES = 30;
export const RECOVERY_DEADLINE_HOURS = 24;
/** Database integrity ceiling of publishAttempts (CHECK 0..1000). NOT a recovery limit. */
export const DB_PUBLISH_ATTEMPTS_CEILING = 1000;
/** lastErrorCode written at creation when the provider's usage metadata could not be stored (not JSON / not an object / oversize). Recovery bookkeeping may later overwrite it. */
/** Value of the reserved sentinel (V1-D2). No longer a mutable lastErrorCode marker: the classification lives in the immutable usageMetadataJson. */
export const USAGE_NOT_STORABLE_CODE = "USAGE_EVIDENCE_NOT_STORABLE";
/** The single reserved key of the sentinel object. */
export const UNSTORABLE_USAGE_KEY = "unstorable";

const HASH_DOMAIN_INPUT = "ai-course-builder/brief-analysis-checkpoint/input/v1\n";
const HASH_DOMAIN_RESULT = "ai-course-builder/brief-analysis-checkpoint/result/v1\n";
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ERROR_CODE_SHAPE = /^[A-Z][A-Z0-9_]{0,63}$/;
const STATES = ["PENDING_PUBLICATION", "PUBLISHED", "ABANDONED"] as const;
export type CheckpointState = (typeof STATES)[number];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Canonical serialization and hashing
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type CanonicalizationErrorCode =
  | "UNDEFINED_VALUE"
  | "NON_FINITE_NUMBER"
  | "UNSUPPORTED_TYPE"
  | "NOT_PLAIN_OBJECT"
  | "SPARSE_ARRAY"
  | "NUL_CHARACTER"
  | "CYCLE_OR_TOO_DEEP";

/** Carries ONLY a code - never the offending value, key or path - so it can be logged safely. */
export class CheckpointCanonicalizationError extends Error {
  constructor(readonly code: CanonicalizationErrorCode) {
    super(code);
    this.name = "CheckpointCanonicalizationError";
  }
}

function serialize(value: unknown, depth: number, ancestors: Set<object>): string {
  if (depth > MAX_CANONICAL_DEPTH) throw new CheckpointCanonicalizationError("CYCLE_OR_TOO_DEEP");
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new CheckpointCanonicalizationError("NON_FINITE_NUMBER");
      return JSON.stringify(value);
    case "string":
      if (value.includes("\u0000")) throw new CheckpointCanonicalizationError("NUL_CHARACTER");
      return JSON.stringify(value);
    case "undefined":
      throw new CheckpointCanonicalizationError("UNDEFINED_VALUE");
    case "object":
      break;
    default:
      throw new CheckpointCanonicalizationError("UNSUPPORTED_TYPE");
  }
  const obj = value as object;
  if (ancestors.has(obj)) throw new CheckpointCanonicalizationError("CYCLE_OR_TOO_DEEP");
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) throw new CheckpointCanonicalizationError("SPARSE_ARRAY");
        parts.push(serialize(obj[i], depth + 1, ancestors));
      }
      return `[${parts.join(",")}]`;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) throw new CheckpointCanonicalizationError("NOT_PLAIN_OBJECT");
    if (Object.getOwnPropertySymbols(obj).length > 0) throw new CheckpointCanonicalizationError("UNSUPPORTED_TYPE");
    const record = obj as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      if (key.includes("\u0000")) throw new CheckpointCanonicalizationError("NUL_CHARACTER");
      parts.push(`${JSON.stringify(key)}:${serialize(record[key], depth + 1, ancestors)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    ancestors.delete(obj);
  }
}

/** Deterministic canonical JSON text of `value` (rules in the module header). Throws `CheckpointCanonicalizationError` for anything unsupported. */
export function canonicalSerialize(value: unknown): string {
  return serialize(value, 0, new Set());
}

const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** Hash binding a checkpoint to the immutable job input. The snapshot must be a plain JSON object. */
export function computeInputSnapshotSha256(inputSnapshot: unknown): string {
  if (!isPlainObject(inputSnapshot)) throw new CheckpointCanonicalizationError("NOT_PLAIN_OBJECT");
  return sha256Hex(HASH_DOMAIN_INPUT + canonicalSerialize(inputSnapshot));
}

export interface ResultIdentityInput {
  jobId: string;
  inputSnapshotSha256: string;
  result: BriefAnalysisAiOutput;
  actualCreditsUsed: number;
  /** `undefined` = the provider returned no usage metadata (SQL NULL). Never use `null`. */
  usageMetadata: Record<string, unknown> | undefined;
}

/** Immutable result identity hash. Excludes every mutable recovery / scheduling / timestamp field. */
export function computeResultSha256(i: ResultIdentityInput): string {
  return sha256Hex(
    HASH_DOMAIN_RESULT +
      canonicalSerialize({
        v: CHECKPOINT_SCHEMA_VERSION,
        stage: BRIEF_ANALYSIS_STAGE,
        jobId: i.jobId,
        inputSnapshotSha256: i.inputSnapshotSha256,
        result: i.result,
        actualCreditsUsed: i.actualCreditsUsed,
        usage: i.usageMetadata === undefined ? { present: false } : { present: true, value: i.usageMetadata },
      }),
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Payload validation (shared by the write path and the read path)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type PayloadErrorCode =
  | "RESULT_NOT_OBJECT"
  | "RESULT_SCHEMA_INVALID"
  | "RESULT_NOT_CANONICAL_JSON"
  | "RESULT_HAS_UNKNOWN_FIELDS"
  | "RESULT_TOO_LARGE"
  | "CREDITS_MISSING"
  | "CREDITS_INVALID"
  | "USAGE_JSON_NULL"
  | "USAGE_NOT_OBJECT"
  | "USAGE_NOT_CANONICAL_JSON"
  | "USAGE_TOO_LARGE"
  | "USAGE_RESERVED_KEY";

type Validation<T> = { ok: true; value: T } | { ok: false; code: PayloadErrorCode };

/**
 * Validates a Brief-analysis result with the EXISTING shared schema (`briefAnalysisAiOutputSchema`, the same one claudeProvider.ts applies). A result the schema
 * would silently normalize (strip unknown fields) is REJECTED rather than stored in altered form: what is persisted is exactly what was validated.
 */
export function validateBriefAnalysisResult(output: unknown): Validation<BriefAnalysisAiOutput> {
  if (!isPlainObject(output)) return { ok: false, code: "RESULT_NOT_OBJECT" };
  let before: string;
  try {
    before = canonicalSerialize(output);
  } catch {
    return { ok: false, code: "RESULT_NOT_CANONICAL_JSON" };
  }
  const parsed = briefAnalysisAiOutputSchema.safeParse(output);
  if (!parsed.success) return { ok: false, code: "RESULT_SCHEMA_INVALID" };
  let after: string;
  try {
    after = canonicalSerialize(parsed.data);
  } catch {
    return { ok: false, code: "RESULT_NOT_CANONICAL_JSON" };
  }
  if (after !== before) return { ok: false, code: "RESULT_HAS_UNKNOWN_FIELDS" };
  if (utf8Bytes(before) > RESULT_MAX_CANONICAL_BYTES) return { ok: false, code: "RESULT_TOO_LARGE" };
  return { ok: true, value: parsed.data };
}

/** The provider's whole-credit figure, taken VERBATIM. 0 is valid (existing contract); missing / fractional / negative / non-finite / > INT max is not. */
export function validateActualCreditsUsed(v: unknown): Validation<number> {
  if (v === undefined || v === null) return { ok: false, code: "CREDITS_MISSING" };
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > MAX_ACTUAL_CREDITS) return { ok: false, code: "CREDITS_INVALID" };
  return { ok: true, value: v };
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** A fresh copy of the sanitized sentinel {"unstorable":"USAGE_EVIDENCE_NOT_STORABLE"}. It contains no raw usage and no diagnostics. */
export function unstorableUsageSentinel(): Record<string, unknown> {
  return { [UNSTORABLE_USAGE_KEY]: USAGE_NOT_STORABLE_CODE };
}

/** True ONLY for the exact sentinel: a plain object whose single own key is "unstorable" with the exact reserved value. */
export function isUnstorableUsageSentinel(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && keys[0] === UNSTORABLE_USAGE_KEY && v[UNSTORABLE_USAGE_KEY] === USAGE_NOT_STORABLE_CODE;
}

/**
 * `undefined` = no usage metadata (valid, SQL NULL). JSON null is rejected. The reserved key "unstorable" is reserved for the sentinel: the EXACT sentinel is
 * accepted (and always assesses as MALFORMED); an object carrying the key in any other shape is rejected with USAGE_RESERVED_KEY, so a crafted object can neither
 * pose as the sentinel nor smuggle the key into stored usage. On the write path a rejected value is replaced by the sentinel; on the read path it is corruption.
 */
export function validateUsageMetadata(v: unknown): Validation<Record<string, unknown> | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null) return { ok: false, code: "USAGE_JSON_NULL" };
  if (!isPlainObject(v)) return { ok: false, code: "USAGE_NOT_OBJECT" };
  if (hasOwn(v, UNSTORABLE_USAGE_KEY)) return isUnstorableUsageSentinel(v) ? { ok: true, value: unstorableUsageSentinel() } : { ok: false, code: "USAGE_RESERVED_KEY" };
  let text: string;
  try {
    text = canonicalSerialize(v);
  } catch {
    return { ok: false, code: "USAGE_NOT_CANONICAL_JSON" };
  }
  if (utf8Bytes(text) > USAGE_MAX_CANONICAL_BYTES) return { ok: false, code: "USAGE_TOO_LARGE" };
  return { ok: true, value: v };
}

export type UsageEvidenceStatus = "COMPLETE" | "VERIFIED_ZERO" | "MISSING" | "INCOMPLETE" | "MALFORMED";
export type UsageEvidenceReason =
  | "OK"
  | "NO_USAGE_METADATA"
  | "USAGE_NOT_STORABLE"
  | "MODEL_MISSING"
  | "TOKEN_COUNT_MISSING"
  | "MODEL_INVALID"
  | "TOKEN_COUNT_INVALID"
  | "CREDITS_CONTRADICT_USAGE";

export interface UsageEvidenceAssessment {
  status: UsageEvidenceStatus;
  reason: UsageEvidenceReason;
  /** True ONLY for COMPLETE and VERIFIED_ZERO. Every other status fails closed. */
  publicationEligible: boolean;
}

/**
 * Evidence contract (V1-D1; see the module header for the source facts). `usage` is whatever is STORED (or was supplied); it is never modified.
 *
 *   - usage absent                                                 -> MISSING     (not eligible)
 *   - the sentinel, or any object carrying the reserved key        -> MALFORMED   (not eligible)
 *   - invalid model, or any PRESENT count that is not a non-negative safe integer (strings are never coerced) -> MALFORMED (not eligible)
 *   - model, inputTokens or outputTokens absent / null              -> INCOMPLETE  (not eligible); MALFORMED wins over INCOMPLETE
 *   - cacheCreationInputTokens / cacheReadInputTokens absent / null -> effective 0 FOR THIS ASSESSMENT ONLY (the stored original is untouched)
 *   - credits 0 with any non-zero effective count, or credits > 0 with all effective counts 0 -> MALFORMED/CREDITS_CONTRADICT_USAGE. This rests on the currently
 *     configured positive pricing rates and the round-up rule of usdCostToCredits (positive usage costs >= 1 credit, zero usage costs 0); a future zero-rate
 *     configuration requires explicit review. No price is read and nothing is recomputed.
 *   - explicit input 0 and output 0, both effective cache counts 0, credits 0 -> VERIFIED_ZERO (eligible)
 *   - otherwise                                                     -> COMPLETE    (eligible)
 * A calculated actualCreditsUsed = 0 on its own is never proof of legitimate zero cost. Pure: no pricing, no I/O, no mutation.
 */
export function assessUsageEvidence(actualCreditsUsed: number, usage: unknown): UsageEvidenceAssessment {
  const result = (status: UsageEvidenceStatus, reason: UsageEvidenceReason): UsageEvidenceAssessment => ({ status, reason, publicationEligible: status === "COMPLETE" || status === "VERIFIED_ZERO" });
  if (usage === undefined) return result("MISSING", "NO_USAGE_METADATA");
  if (!isPlainObject(usage)) return result("MALFORMED", "USAGE_NOT_STORABLE");
  if (hasOwn(usage, UNSTORABLE_USAGE_KEY)) return result("MALFORMED", "USAGE_NOT_STORABLE");

  const model = usage.model;
  const modelInvalid = model !== undefined && model !== null && (typeof model !== "string" || model.trim().length === 0);
  let countInvalid = false;
  let mandatoryMissing = false;
  let sum = 0;
  const isValidCount = (c: unknown): c is number => typeof c === "number" && Number.isSafeInteger(c) && c >= 0;
  for (const field of ["inputTokens", "outputTokens"] as const) {
    const c = usage[field];
    if (c === undefined || c === null) mandatoryMissing = true;
    else if (isValidCount(c)) sum += c;
    else countInvalid = true;
  }
  for (const field of ["cacheCreationInputTokens", "cacheReadInputTokens"] as const) {
    const c = usage[field];
    if (c === undefined || c === null) continue; // effective zero, assessment only
    if (isValidCount(c)) sum += c;
    else countInvalid = true;
  }
  if (modelInvalid) return result("MALFORMED", "MODEL_INVALID");
  if (countInvalid) return result("MALFORMED", "TOKEN_COUNT_INVALID");
  if (model === undefined || model === null) return result("INCOMPLETE", "MODEL_MISSING");
  if (mandatoryMissing) return result("INCOMPLETE", "TOKEN_COUNT_MISSING");
  if ((sum === 0) !== (actualCreditsUsed === 0)) return result("MALFORMED", "CREDITS_CONTRADICT_USAGE");
  return result(sum === 0 ? "VERIFIED_ZERO" : "COMPLETE", "OK");
}

export type PublicationEligibility =
  | { eligible: true; status: "COMPLETE" | "VERIFIED_ZERO" }
  /** The checkpoint stays durable. The caller must apply the approved P-D1 terminal policy (module header) - this module does not. */
  | { eligible: false; status: Exclude<UsageEvidenceStatus, "COMPLETE" | "VERIFIED_ZERO">; reason: UsageEvidenceReason };

/** Explicit fail-closed gate for a VALIDATED pending checkpoint. A future publication path MUST call this and publish only when `eligible` is true. */
export function requirePublicationEligibility(c: Pick<ValidatedPendingCheckpoint, "usageEvidence">): PublicationEligibility {
  const e = c.usageEvidence;
  if (e.publicationEligible && (e.status === "COMPLETE" || e.status === "VERIFIED_ZERO")) return { eligible: true, status: e.status };
  return { eligible: false, status: e.status as Exclude<UsageEvidenceStatus, "COMPLETE" | "VERIFIED_ZERO">, reason: e.reason };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Ownership token and checkpoint creation input
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** The claim EPISODE the caller believes it owns. Both fields come from the job row the worker claimed (`lockedBy`, `claimedAt`). */
export interface BriefAnalysisOwnershipToken {
  jobId: string;
  lockedBy: string;
  claimedAt: Date;
}

/** What the provider path already holds in memory. `output` is validated here against the shared schema. Nothing about pricing is recomputed. */
export interface BriefAnalysisCheckpointInput {
  token: BriefAnalysisOwnershipToken;
  output: unknown;
  actualCreditsUsed: unknown;
  usageMetadata?: unknown;
}

export type InvalidInputCode =
  | PayloadErrorCode
  | "TOKEN_INVALID"
  | "INPUT_SNAPSHOT_INVALID";

interface ValidatedCreate {
  token: BriefAnalysisOwnershipToken;
  result: BriefAnalysisAiOutput;
  actualCreditsUsed: number;
  /** `undefined` = genuinely no usage (SQL NULL). Unstorable usage has ALREADY been replaced by the sanitized sentinel (V1-D2); the original is not retained. */
  usageMetadata: Record<string, unknown> | undefined;
}

function validateToken(t: unknown): t is BriefAnalysisOwnershipToken {
  if (typeof t !== "object" || t === null) return false;
  const o = t as Partial<BriefAnalysisOwnershipToken>;
  return (
    typeof o.jobId === "string" && o.jobId.length > 0 && o.jobId.length <= MAX_OWNER_ID_LENGTH &&
    typeof o.lockedBy === "string" && o.lockedBy.length > 0 && o.lockedBy.length <= MAX_OWNER_ID_LENGTH &&
    o.claimedAt instanceof Date && Number.isFinite(o.claimedAt.getTime())
  );
}

function validateCreateInput(input: BriefAnalysisCheckpointInput): { ok: true; value: ValidatedCreate } | { ok: false; code: InvalidInputCode } {
  if (!validateToken(input?.token)) return { ok: false, code: "TOKEN_INVALID" };
  const r = validateBriefAnalysisResult(input.output);
  if (!r.ok) return r;
  const c = validateActualCreditsUsed(input.actualCreditsUsed);
  if (!c.ok) return c;
  // P2-D1 / V1-D2: unusable usage evidence must NOT lose an otherwise valid result. Storable usage (any small plain JSON object, even an invalid one) is kept
  // verbatim as immutable evidence; unstorable usage (null, non-object, non-JSON, oversize, reserved-key shapes) is replaced by the sanitized sentinel - the
  // original is NOT retained, truncated or logged. Both are judged by assessUsageEvidence and are never publishable.
  const u = validateUsageMetadata(input.usageMetadata);
  return { ok: true, value: { token: input.token, result: r.value, actualCreditsUsed: c.value, usageMetadata: u.ok ? u.value : unstorableUsageSentinel() } };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Persisted-row validation (read path)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type CorruptCode =
  | "STATE_INVALID"
  | "HASH_FORMAT_INVALID"
  | "CREDITS_INVALID"
  | "BOOKKEEPING_INVALID"
  | "LIFECYCLE_INVALID"
  | "PAYLOAD_MISSING"
  | "PAYLOAD_INVALID"
  | "USAGE_INVALID"
  | "RESULT_HASH_MISMATCH";

export interface ValidatedPendingCheckpoint {
  id: string;
  jobId: string;
  state: "PENDING_PUBLICATION";
  result: BriefAnalysisAiOutput;
  actualCreditsUsed: number;
  usageMetadata: Record<string, unknown> | undefined;
  inputSnapshotSha256: string;
  resultSha256: string;
  publishAttempts: number;
  nextPublishAt: Date | null;
  lastErrorCode: string | null;
  /** P2-D1: evidence assessed on READ as well as on creation. Publication requires requirePublicationEligibility(...).eligible. */
  usageEvidence: UsageEvidenceAssessment;
}

export type CheckpointRowValidation =
  | { kind: "VALID_PENDING"; checkpoint: ValidatedPendingCheckpoint }
  | { kind: "VALID_TERMINAL"; state: "PUBLISHED" | "ABANDONED"; resultSha256: string; inputSnapshotSha256: string; payloadPresent: boolean }
  | { kind: "UNSUPPORTED_SCHEMA_VERSION" }
  | { kind: "CORRUPT"; code: CorruptCode };

const nz = (d: Date | null | undefined): boolean => d !== null && d !== undefined;

/**
 * Pure validation of a persisted row. Never repairs, never mutates, never touches counters. Order: schema version first (an unknown version is not
 * "corrupt", it is unsupported and must fail closed), then structure, lifecycle, payload, and finally the recomputed result hash.
 */
export function validateCheckpointRow(row: CheckpointRow): CheckpointRowValidation {
  if (row.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) return { kind: "UNSUPPORTED_SCHEMA_VERSION" };
  if (!(STATES as readonly string[]).includes(row.state)) return { kind: "CORRUPT", code: "STATE_INVALID" };
  if (!SHA256_HEX.test(row.inputSnapshotSha256) || !SHA256_HEX.test(row.resultSha256)) return { kind: "CORRUPT", code: "HASH_FORMAT_INVALID" };
  if (!Number.isSafeInteger(row.actualCreditsUsed) || row.actualCreditsUsed < 0 || row.actualCreditsUsed > MAX_ACTUAL_CREDITS) return { kind: "CORRUPT", code: "CREDITS_INVALID" };
  if (!Number.isSafeInteger(row.publishAttempts) || row.publishAttempts < 0 || row.publishAttempts > 1000 || (row.lastErrorCode !== null && !ERROR_CODE_SHAPE.test(row.lastErrorCode))) {
    return { kind: "CORRUPT", code: "BOOKKEEPING_INVALID" };
  }
  const hasPayload = row.resultJson !== null && row.resultJson !== undefined;
  const state = row.state as CheckpointState;
  if (state === "PENDING_PUBLICATION") {
    if (nz(row.publishedAt) || nz(row.abandonedAt) || nz(row.payloadPurgedAt)) return { kind: "CORRUPT", code: "LIFECYCLE_INVALID" };
    if (!hasPayload) return { kind: "CORRUPT", code: "PAYLOAD_MISSING" };
  } else if (state === "PUBLISHED") {
    if (hasPayload || !nz(row.publishedAt) || nz(row.abandonedAt) || nz(row.payloadPurgedAt) || nz(row.nextPublishAt)) return { kind: "CORRUPT", code: "LIFECYCLE_INVALID" };
  } else {
    if (!nz(row.abandonedAt) || nz(row.publishedAt) || nz(row.nextPublishAt) || hasPayload === nz(row.payloadPurgedAt)) return { kind: "CORRUPT", code: "LIFECYCLE_INVALID" };
  }
  const usageStored = row.usageMetadataJson !== null && row.usageMetadataJson !== undefined;
  const usage = usageStored ? validateUsageMetadata(row.usageMetadataJson) : ({ ok: true, value: undefined } as const);
  if (!usage.ok) return { kind: "CORRUPT", code: "USAGE_INVALID" };
  if (!hasPayload) {
    return { kind: "VALID_TERMINAL", state: state as "PUBLISHED" | "ABANDONED", resultSha256: row.resultSha256, inputSnapshotSha256: row.inputSnapshotSha256, payloadPresent: false };
  }
  const result = validateBriefAnalysisResult(row.resultJson);
  if (!result.ok) return { kind: "CORRUPT", code: "PAYLOAD_INVALID" };
  const recomputed = computeResultSha256({
    jobId: row.jobId,
    inputSnapshotSha256: row.inputSnapshotSha256,
    result: result.value,
    actualCreditsUsed: row.actualCreditsUsed,
    usageMetadata: usage.value,
  });
  if (recomputed !== row.resultSha256) return { kind: "CORRUPT", code: "RESULT_HASH_MISMATCH" };
  if (state !== "PENDING_PUBLICATION") {
    return { kind: "VALID_TERMINAL", state: state as "PUBLISHED" | "ABANDONED", resultSha256: row.resultSha256, inputSnapshotSha256: row.inputSnapshotSha256, payloadPresent: true };
  }
  return {
    kind: "VALID_PENDING",
    checkpoint: {
      id: row.id,
      jobId: row.jobId,
      state: "PENDING_PUBLICATION",
      result: result.value,
      actualCreditsUsed: row.actualCreditsUsed,
      usageMetadata: usage.value,
      inputSnapshotSha256: row.inputSnapshotSha256,
      resultSha256: row.resultSha256,
      publishAttempts: row.publishAttempts,
      nextPublishAt: row.nextPublishAt,
      lastErrorCode: row.lastErrorCode,
      usageEvidence: assessUsageEvidence(row.actualCreditsUsed, usage.value),
    },
  };
}

export type LoadOutcome =
  | { kind: "NOT_FOUND" }
  | { kind: "VALID_PENDING"; checkpoint: ValidatedPendingCheckpoint }
  | { kind: "VALID_TERMINAL"; state: "PUBLISHED" | "ABANDONED"; payloadPresent: boolean }
  | { kind: "UNSUPPORTED_SCHEMA_VERSION" }
  | { kind: "CORRUPT"; code: CorruptCode };

type Tx = Prisma.TransactionClient;
export type CheckpointDb = Pick<PrismaClient, "$transaction">;

/**
 * Validated read by unique job id. Read-only: it never mutates counters, never repairs a row and never calls a provider. It judges the row's OWN integrity
 * (schema version, lifecycle, payload, recomputed result hash). The binding to the job's actual input snapshot is verified by the creation path (under the
 * job row lock), which reports INPUT_PROVENANCE_MISMATCH; a future publication path must repeat that comparison under its own lock.
 */
export async function loadValidatedBriefAnalysisCheckpoint(tx: Tx, jobId: string): Promise<LoadOutcome> {
  const row = await tx.briefAnalysisResultCheckpoint.findUnique({ where: { jobId } });
  if (!row) return { kind: "NOT_FOUND" };
  const v = validateCheckpointRow(row);
  if (v.kind === "VALID_TERMINAL") return { kind: "VALID_TERMINAL", state: v.state, payloadPresent: v.payloadPresent };
  return v;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type OwnershipLostReason = "JOB_NOT_FOUND" | "JOB_NOT_RUNNING" | "OWNER_MISMATCH" | "EPOCH_MISMATCH";

/** How a CONFIRMED outcome was reached. NONE = the first transaction acknowledged normally. */
export type ResolutionPath = "NONE" | "COMMIT_CONFIRMED_AFTER_AMBIGUITY" | "ABSENCE_CONFIRMED_THEN_PERSISTED";

export type CheckpointOutcome =
  /** `usageEvidence` / `publicationEligible` (P2-D1): the checkpoint is durable either way; only eligible ones may ever be published. */
  | { kind: "CREATED"; resolution: ResolutionPath; resultSha256: string; usageEvidence: UsageEvidenceStatus; publicationEligible: boolean }
  | { kind: "EXISTING_EQUIVALENT"; resolution: ResolutionPath; resultSha256: string; usageEvidence: UsageEvidenceStatus; publicationEligible: boolean }
  /**
   * The deterministic outcomes below carry `afterAmbiguity: true` when they were returned by a RESOLUTION attempt: the ORIGINAL commit may have succeeded, so they
   * never imply confirmed absence. The marker is context, not proof that the ambiguity was resolved.
   */
  | { kind: "OWNERSHIP_LOST"; reason: OwnershipLostReason; afterAmbiguity?: true }
  | { kind: "WRONG_STAGE"; afterAmbiguity?: true }
  | { kind: "INVALID_INPUT"; code: InvalidInputCode; afterAmbiguity?: true }
  | { kind: "INPUT_PROVENANCE_MISMATCH"; afterAmbiguity?: true }
  | { kind: "CONFLICT"; existingResultSha256: string; attemptedResultSha256: string; afterAmbiguity?: true }
  | { kind: "CORRUPT_EXISTING"; code: CorruptCode; afterAmbiguity?: true }
  | { kind: "UNSUPPORTED_SCHEMA_VERSION"; afterAmbiguity?: true }
  | { kind: "EXISTING_TERMINAL"; state: "PUBLISHED" | "ABANDONED"; afterAmbiguity?: true }
  /** The transaction did NOT commit (the error occurred before COMMIT was issued) and the failure is a recognized transient or connection condition. Not result loss. */
  | { kind: "TRANSIENT_DB_FAILURE"; errorCode: string }
  /** The database rejected THIS payload on a known checkpoint CHECK constraint (SQLSTATE 23514), for example the jsonb size ceiling. Deterministic: NOT retryable contention. */
  | { kind: "CHECKPOINT_CONSTRAINT_VIOLATION"; constraint: CheckpointConstraint; errorCode: string }
  /** The transaction did NOT commit, but the error is not a recognized transient condition. NOT proof that the content is bad. */
  | { kind: "UNEXPECTED_FAILURE"; errorCode: string }
  /**
   * The ORIGINAL attempt's commit outcome could not be determined within the resolution budget (1 initial attempt + at most MAX_RESOLUTION_ATTEMPTS resolution
   * attempts). NOT a failure: the checkpoint may or may not exist. No resolution-attempt error (of any class) can turn this into a confirmed failure.
   */
  | { kind: "UNRESOLVED_COMMIT_OUTCOME"; resolutionAttempts: number; lastErrorCode: string };

export type OutcomeCategory =
  | "CONFIRMED_PERSISTED"
  | "OWNERSHIP_LOST"
  | "CONFLICT"
  | "CORRUPT"
  | "UNSUPPORTED_VERSION"
  | "INVALID_INPUT"
  | "PROVENANCE_MISMATCH"
  | "TERMINAL"
  | "CONSTRAINT"
  | "TRANSIENT"
  | "UNRESOLVED"
  | "UNEXPECTED";

export interface OutcomePolicy {
  category: OutcomeCategory;
  /** A confirmed, content-based permanent validation failure (the caller may eventually apply the approved terminal policy - NOT done here). */
  permanentValidationFailure: boolean;
  /** A later local retry of the SAME immutable result is reasonable. */
  retryable: boolean;
  /** The caller may treat this as proof that no checkpoint was committed by THIS call. NEVER true once the original commit was ambiguous (V1-D3). */
  confirmedNotPersistedByThisCall: boolean;
  /** The original commit outcome was ambiguous (acknowledgement lost): any confirmed fact must come from the outcome's own `resolution`, not from this flag. */
  originalCommitAmbiguous: boolean;
}

/**
 * Static classification for future integration. Pure; never inspects payloads. `afterAmbiguity` / `resolution` / UNRESOLVED_COMMIT_OUTCOME make
 * `originalCommitAmbiguous` true. A deterministic non-persisting outcome (ownership lost, conflict, corrupt or terminal existing checkpoint, ...) that was reached
 * AFTER an ambiguous original commit is deliberately NOT reported as confirmed absence: conflict / corrupt / terminal states in particular cannot establish what the
 * original transaction did, and ownership loss does not erase the ambiguity.
 */
export function classifyCheckpointOutcome(o: CheckpointOutcome): OutcomePolicy {
  const ambiguous = o.kind === "UNRESOLVED_COMMIT_OUTCOME" || ("afterAmbiguity" in o && o.afterAmbiguity === true) || ("resolution" in o && o.resolution !== "NONE");
  const deterministic = (category: OutcomeCategory, permanentValidationFailure: boolean): OutcomePolicy => ({
    category,
    permanentValidationFailure,
    retryable: false,
    confirmedNotPersistedByThisCall: !ambiguous,
    originalCommitAmbiguous: ambiguous,
  });
  switch (o.kind) {
    case "CREATED":
    case "EXISTING_EQUIVALENT":
      return { category: "CONFIRMED_PERSISTED", permanentValidationFailure: false, retryable: false, confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: ambiguous };
    case "OWNERSHIP_LOST":
    case "WRONG_STAGE":
      return deterministic("OWNERSHIP_LOST", false);
    case "CONFLICT":
      return deterministic("CONFLICT", false);
    case "CORRUPT_EXISTING":
      return deterministic("CORRUPT", true);
    case "UNSUPPORTED_SCHEMA_VERSION":
      return deterministic("UNSUPPORTED_VERSION", true);
    case "INVALID_INPUT":
      return deterministic("INVALID_INPUT", true);
    case "INPUT_PROVENANCE_MISMATCH":
      return deterministic("PROVENANCE_MISMATCH", true);
    case "EXISTING_TERMINAL":
      return deterministic("TERMINAL", false);
    case "CHECKPOINT_CONSTRAINT_VIOLATION": {
      // Only the INITIAL attempt can produce this (a resolution attempt's error never confirms anything), so the original commit is never ambiguous here.
      const payload = o.constraint === "RESULT_PAYLOAD" || o.constraint === "USAGE_PAYLOAD";
      return { category: "CONSTRAINT", permanentValidationFailure: payload, retryable: false, confirmedNotPersistedByThisCall: true, originalCommitAmbiguous: false };
    }
    case "TRANSIENT_DB_FAILURE":
      return { category: "TRANSIENT", permanentValidationFailure: false, retryable: true, confirmedNotPersistedByThisCall: true, originalCommitAmbiguous: false };
    case "UNEXPECTED_FAILURE":
      return { category: "UNEXPECTED", permanentValidationFailure: false, retryable: true, confirmedNotPersistedByThisCall: true, originalCommitAmbiguous: false };
    case "UNRESOLVED_COMMIT_OUTCOME":
      return { category: "UNRESOLVED", permanentValidationFailure: false, retryable: true, confirmedNotPersistedByThisCall: false, originalCommitAmbiguous: true };
  }
}

/** Safe-to-log projection: kind and codes only - never payloads, hashes of payloads, snapshots, credit amounts or error message text. */
export function toSanitizedCheckpointDiagnostic(jobId: string, o: CheckpointOutcome): Record<string, string | number> {
  const d: Record<string, string | number> = { event: "brief_analysis_checkpoint", jobId, kind: o.kind };
  if ("code" in o) d.code = o.code;
  if ("reason" in o) d.reason = o.reason;
  if ("state" in o) d.state = o.state;
  if ("errorCode" in o) d.errorCode = o.errorCode;
  if ("resolution" in o) d.resolution = o.resolution;
  if ("constraint" in o) d.constraint = o.constraint;
  if ("usageEvidence" in o) d.usageEvidence = o.usageEvidence;
  if ("afterAmbiguity" in o && o.afterAmbiguity === true) d.afterAmbiguity = "true";
  if (o.kind === "UNRESOLVED_COMMIT_OUTCOME") {
    d.resolutionAttempts = o.resolutionAttempts;
    d.errorCode = o.lastErrorCode;
  }
  return d;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Database error classification
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type DbErrorClass = "TRANSIENT" | "CONNECTION" | "CONSTRAINT" | "UNKNOWN";
export type CheckpointConstraint = "RESULT_PAYLOAD" | "USAGE_PAYLOAD" | "OTHER_CHECKPOINT_CHECK";
export interface DbErrorClassification {
  cls: DbErrorClass;
  /** Short sanitized code - never message text, SQL, payload or metadata. */
  code: string;
  constraint?: CheckpointConstraint;
}

/**
 * SUPPORTED ERROR SHAPES (each with its source; nothing else is interpreted):
 *  1. Prisma 5.22 `PrismaClientKnownRequestError { code: "P…", meta? }` (node_modules/@prisma/client/runtime/library.d.ts:2322). For a failed RAW statement the
 *     engine reports code P2010 and the PostgreSQL SQLSTATE in `meta.code`; the repo reads exactly that (providerSpend.service.ts `sqlStateOf`,
 *     courses.intakeLock.ts `isLockTimeoutError`, tests/providerSpendPgTestKit.ts `dbError`). STRUCTURED evidence (`meta.code`, `meta.message`, `code`,
 *     `errorCode`) is read from any error object, whatever its name.
 *  2. `PrismaClientInitializationError { errorCode?: string, retryable?: boolean }` (library.d.ts:2314) - the Prisma code is in `errorCode`, NOT `code`.
 *  3. `PrismaClientUnknownRequestError` has no code or meta (library.d.ts:2394).
 *  MESSAGE FALLBACK (V1-D4, extended by Fix3 with the RUNTIME-CONFIRMED create() shape): SQLSTATE and the constraint name are read from the message ONLY of
 *  errors whose `name` is exactly PrismaClientKnownRequestError or PrismaClientUnknownRequestError (set by the installed runtime's constructors). An arbitrary
 *  object or plain Error whose message merely contains SQLSTATE-like text is NOT treated as a database error. Two message forms are supported:
 *    a. raw statements: "... Code: `XXXXX`. Message: `...`" (repo fallback; no meta on an Unknown error);
 *    b. model create() (CONFIRMED against Prisma 5.22.0 + PostgreSQL in R3: PrismaClientUnknownRequestError, no code, no meta):
 *       the engine's Debug rendering after "Error occurred during query execution:". The two confirmed fragments are `code: "23514"` and
 *       `check constraint \"BriefAnalysisResultCheckpoint_<suffix>\"` (the database message's quotes arrive backslash-escaped); the unescaped form is accepted
 *       too. The failing-row echo follows later, after `detail: Some(`.
 *  FAILING-ROW SAFETY: the failing-row detail echoes payload content, so classification reads ONLY the text BEFORE the first `detail: Some(` marker and AFTER the
 *  engine marker "Error occurred during query execution:" when present (this also skips the echoed source snippet at the head). The FIRST match wins. The
 *  constraint must be the exact text `check constraint [\]"BriefAnalysisResultCheckpoint_<one of the ten suffixes>"[\]` with the closing quote: no substring,
 *  prefix or arbitrary-message matching. Raw messages, SQL and failing-row details are never returned.
 * Prisma codes (Prisma error reference, not verified against the installed runtime): P2028 transaction API error (timeout / expired), P2034 write conflict or
 * deadlock -> TRANSIENT. P1001 cannot reach server, P1002 timed out reaching server, P1008 operation timed out, P1017 server closed the connection, P2024
 * connection pool timeout -> CONNECTION. SQLSTATE 55P03 lock_not_available, 40P01 deadlock_detected, 40001 serialization_failure -> TRANSIENT; class 08
 * (connection_exception) and 57P01 / 57P02 / 57P03 (admin shutdown, crash shutdown, cannot connect now) -> CONNECTION. SQLSTATE 23514 (check_violation) naming one
 * of THIS table's constraints -> CONSTRAINT. Everything else -> UNKNOWN: neither "retry blindly" nor "permanent". A connection failure is never evidence that a
 * result was lost. The classification never returns message text, SQL, payload content or metadata. Runtime-confirmed (R3, Prisma 5.22.0): the create() CHECK
 * violation shape in (b) above. NOT runtime-confirmed: the message layout of other create() failures (for example lock timeouts or deadlocks inside model
 * queries), which keep classifying as UNKNOWN unless they carry the structured or raw-query evidence above.
 */
const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set(["55P03", "40P01", "40001"]);
const CONNECTION_SQLSTATES: ReadonlySet<string> = new Set(["57P01", "57P02", "57P03"]);
const TRANSIENT_PRISMA_CODES: ReadonlySet<string> = new Set(["P2028", "P2034"]);
const CONNECTION_PRISMA_CODES: ReadonlySet<string> = new Set(["P1001", "P1002", "P1008", "P1017", "P2024"]);
const CHECK_SUFFIXES: readonly string[] = [
  "schema_version", "credits_nonnegative", "attempts_range", "error_code_shape", "hash_format", "result_payload", "usage_payload", "pending_shape", "published_shape", "abandoned_shape",
];
// Optional backslashes: the engine renders the database message with Debug escaping, so the quotes arrive as \" (confirmed in R3); a plain " is also accepted.
const CHECKPOINT_CONSTRAINT_TEXT = new RegExp(String.raw`check constraint \\?"BriefAnalysisResultCheckpoint_(${CHECK_SUFFIXES.join("|")})\\?"`);
const ENGINE_MARKER = "Error occurred during query execution:";
const DETAIL_MARKER = "detail: Some(";
const PRISMA_REQUEST_ERROR_NAMES: ReadonlySet<string> = new Set(["PrismaClientKnownRequestError", "PrismaClientUnknownRequestError"]);

interface PrismaLike {
  name?: unknown;
  code?: unknown;
  errorCode?: unknown;
  message?: unknown;
  meta?: { code?: unknown; message?: unknown } | undefined;
}

const isPrismaRequestError = (e: PrismaLike): boolean => typeof e.name === "string" && PRISMA_REQUEST_ERROR_NAMES.has(e.name);

/**
 * The part of a RECOGNIZED Prisma request error's message that classification may read: after the engine marker (when present) and strictly BEFORE the first
 * `detail: Some(` (the failing-row echo, which contains payload content and must never influence classification). Undefined for any other error shape.
 */
function classifiableMessage(e: PrismaLike): string | undefined {
  if (!isPrismaRequestError(e) || typeof e.message !== "string") return undefined;
  let t = e.message;
  const engine = t.indexOf(ENGINE_MARKER);
  if (engine >= 0) t = t.slice(engine + ENGINE_MARKER.length);
  const detail = t.indexOf(DETAIL_MARKER);
  return detail >= 0 ? t.slice(0, detail) : t;
}

function sqlStateOf(e: PrismaLike): string {
  if (typeof e.meta?.code === "string" && /^[0-9A-Z]{5}$/.test(e.meta.code)) return e.meta.code; // structured evidence: any error shape
  const t = classifiableMessage(e);
  if (t === undefined) return "";
  return /Code: `([0-9A-Z]{5})`/.exec(t)?.[1] ?? /\bcode: "([0-9A-Z]{5})"/.exec(t)?.[1] ?? ""; // raw-query form, then the confirmed engine Debug form
}

function checkpointConstraintOf(e: PrismaLike): CheckpointConstraint | undefined {
  const texts: string[] = [];
  const engineText = classifiableMessage(e);
  if (engineText !== undefined) texts.push(engineText);
  if (typeof e.meta?.message === "string") texts.push(e.meta.message);
  for (const t of texts) {
    const m = CHECKPOINT_CONSTRAINT_TEXT.exec(t);
    if (m) return m[1] === "result_payload" ? "RESULT_PAYLOAD" : m[1] === "usage_payload" ? "USAGE_PAYLOAD" : "OTHER_CHECKPOINT_CHECK";
  }
  return undefined;
}

export function classifyDbError(err: unknown): DbErrorClassification {
  if (typeof err !== "object" || err === null) return { cls: "UNKNOWN", code: "NON_ERROR_THROWN" };
  const e = err as PrismaLike;
  const sqlstate = sqlStateOf(e);
  if (TRANSIENT_SQLSTATES.has(sqlstate)) return { cls: "TRANSIENT", code: `SQLSTATE_${sqlstate}` };
  if (sqlstate.startsWith("08") || CONNECTION_SQLSTATES.has(sqlstate)) return { cls: "CONNECTION", code: `SQLSTATE_${sqlstate}` };
  if (sqlstate === "23514") {
    const constraint = checkpointConstraintOf(e);
    if (constraint) return { cls: "CONSTRAINT", code: "SQLSTATE_23514", constraint };
  }
  const prismaCode = typeof e.code === "string" && /^P\d{4}$/.test(e.code) ? e.code : typeof e.errorCode === "string" && /^P\d{4}$/.test(e.errorCode) ? e.errorCode : "";
  if (TRANSIENT_PRISMA_CODES.has(prismaCode)) return { cls: "TRANSIENT", code: `PRISMA_${prismaCode}` };
  if (CONNECTION_PRISMA_CODES.has(prismaCode)) return { cls: "CONNECTION", code: `PRISMA_${prismaCode}` };
  if (sqlstate) return { cls: "UNKNOWN", code: `SQLSTATE_${sqlstate}` };
  if (prismaCode) return { cls: "UNKNOWN", code: `PRISMA_${prismaCode}` };
  if (typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name)) return { cls: "UNKNOWN", code: `ERROR_${e.name.toUpperCase().slice(0, 40)}` };
  return { cls: "UNKNOWN", code: "UNCLASSIFIED" };
}

/** Outcome for an error thrown BEFORE COMMIT of the INITIAL attempt (so this attempt provably committed nothing). Never used for resolution attempts. */
function outcomeFromPreCommitError(err: unknown): CheckpointOutcome {
  const c = classifyDbError(err);
  if (c.cls === "CONSTRAINT") return { kind: "CHECKPOINT_CONSTRAINT_VIOLATION", constraint: c.constraint!, errorCode: c.code };
  if (c.cls === "TRANSIENT" || c.cls === "CONNECTION") return { kind: "TRANSIENT_DB_FAILURE", errorCode: c.code };
  return { kind: "UNEXPECTED_FAILURE", errorCode: c.code };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Fenced creation
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

interface LockedJobRow {
  id: string;
  stage: string;
  status: string;
  lockedBy: string | null;
  claimedAt: Date | null;
  inputSnapshot: unknown;
}

/**
 * The transaction body. Order is the F1/F5 contract: lock timeout -> job row FOR UPDATE (parameterized) -> re-validate identity / stage / status / owner /
 * epoch under the lock -> verify the real immutable input snapshot -> read the checkpoint by unique job id -> insert only when absent. Returns a final outcome
 * for every deterministic situation; a thrown error means the transaction must be considered rolled back (it did not commit).
 */
async function persistInsideTransaction(tx: Tx, v: ValidatedCreate): Promise<CheckpointOutcome> {
  const { token } = v;
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${CHECKPOINT_LOCK_TIMEOUT}, true)`;
  const rows = await tx.$queryRaw<LockedJobRow[]>`
    SELECT "id", "stage", "status"::text AS "status", "lockedBy", "claimedAt", "inputSnapshot"
    FROM "GenerationJob" WHERE "id" = ${token.jobId} FOR UPDATE`;
  const job = rows[0];
  if (!job) return { kind: "OWNERSHIP_LOST", reason: "JOB_NOT_FOUND" };
  if (job.stage !== BRIEF_ANALYSIS_STAGE) return { kind: "WRONG_STAGE" };
  if (job.status !== "RUNNING") return { kind: "OWNERSHIP_LOST", reason: "JOB_NOT_RUNNING" };
  if (job.lockedBy !== token.lockedBy) return { kind: "OWNERSHIP_LOST", reason: "OWNER_MISMATCH" };
  if (!(job.claimedAt instanceof Date) || job.claimedAt.getTime() !== token.claimedAt.getTime()) return { kind: "OWNERSHIP_LOST", reason: "EPOCH_MISMATCH" };

  let inputSnapshotSha256: string;
  try {
    inputSnapshotSha256 = computeInputSnapshotSha256(job.inputSnapshot);
  } catch {
    return { kind: "INVALID_INPUT", code: "INPUT_SNAPSHOT_INVALID" };
  }
  const resultSha256 = computeResultSha256({
    jobId: token.jobId,
    inputSnapshotSha256,
    result: v.result,
    actualCreditsUsed: v.actualCreditsUsed,
    usageMetadata: v.usageMetadata,
  });

  const existing = await tx.briefAnalysisResultCheckpoint.findUnique({ where: { jobId: token.jobId } });
  if (existing) {
    // An equal hash is NOT sufficient: the existing row must itself pass schema / state / integrity validation first.
    const check = validateCheckpointRow(existing);
    if (check.kind === "UNSUPPORTED_SCHEMA_VERSION") return { kind: "UNSUPPORTED_SCHEMA_VERSION" };
    if (check.kind === "CORRUPT") return { kind: "CORRUPT_EXISTING", code: check.code };
    if (check.kind === "VALID_TERMINAL") return { kind: "EXISTING_TERMINAL", state: check.state };
    if (check.checkpoint.inputSnapshotSha256 !== inputSnapshotSha256) return { kind: "INPUT_PROVENANCE_MISMATCH" };
    if (check.checkpoint.resultSha256 === resultSha256) {
      const ev = check.checkpoint.usageEvidence;
      return { kind: "EXISTING_EQUIVALENT", resolution: "NONE", resultSha256, usageEvidence: ev.status, publicationEligible: ev.publicationEligible };
    }
    return { kind: "CONFLICT", existingResultSha256: check.checkpoint.resultSha256, attemptedResultSha256: resultSha256 };
  }

  await tx.briefAnalysisResultCheckpoint.create({
    data: {
      jobId: token.jobId,
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      state: "PENDING_PUBLICATION",
      resultJson: v.result as unknown as Prisma.InputJsonValue,
      actualCreditsUsed: v.actualCreditsUsed,
      usageMetadataJson: v.usageMetadata === undefined ? undefined : (v.usageMetadata as Prisma.InputJsonValue),
      inputSnapshotSha256,
      resultSha256,
    },
  });
  const ev = assessUsageEvidence(v.actualCreditsUsed, v.usageMetadata);
  return { kind: "CREATED", resolution: "NONE", resultSha256, usageEvidence: ev.status, publicationEligible: ev.publicationEligible };
}

type AttemptResult =
  | { status: "done"; outcome: CheckpointOutcome }
  /** The error was thrown while the callback was still running: COMMIT was never issued, so this attempt cannot have committed anything. */
  | { status: "precommit_error"; error: unknown }
  /** The callback returned (COMMIT was or may have been issued) and the transaction call still rejected: the commit outcome is unknown. */
  | { status: "ambiguous"; error: unknown };

/** Tags a deterministic outcome returned by a RESOLUTION attempt (V1-D3). Persisted / created outcomes carry their own `resolution` and are not tagged. */
function markAfterAmbiguity(o: CheckpointOutcome): CheckpointOutcome {
  switch (o.kind) {
    case "OWNERSHIP_LOST":
    case "WRONG_STAGE":
    case "INVALID_INPUT":
    case "INPUT_PROVENANCE_MISMATCH":
    case "CONFLICT":
    case "CORRUPT_EXISTING":
    case "UNSUPPORTED_SCHEMA_VERSION":
    case "EXISTING_TERMINAL":
      return { ...o, afterAmbiguity: true as const };
    default:
      return o;
  }
}

async function attemptOnce(db: CheckpointDb, v: ValidatedCreate): Promise<AttemptResult> {
  let callbackFinished = false;
  try {
    const outcome = await db.$transaction(async (tx) => {
      const o = await persistInsideTransaction(tx, v);
      callbackFinished = true;
      return o;
    }, CHECKPOINT_TRANSACTION_OPTIONS);
    return { status: "done", outcome };
  } catch (error) {
    return callbackFinished ? { status: "ambiguous", error } : { status: "precommit_error", error };
  }
}

/**
 * Creates (or idempotently recognizes) the checkpoint for a job. One short transaction: job row lock FIRST, then checkpoint access. Produces NO side effect
 * other than the checkpoint row: no Brief publication, no job status change, no reservation / charge / release, no provider call.
 *
 * AMBIGUOUS COMMIT (F2). When the transaction callback finished but the transaction call rejected (acknowledgement lost, connection dropped during COMMIT),
 * COMMIT may have succeeded. This function then re-runs the SAME idempotent, ownership-fenced transaction up to MAX_RESOLUTION_ATTEMPTS (3) additional times, independent of publication attempts. Re-running IS
 * the reliable observation: the new transaction must acquire the job row lock FOR UPDATE, which the original transaction held until it committed or aborted,
 * so by the time the lock is granted the original is finished and the read that follows is authoritative (a plain unfenced read could miss a still in-flight
 * commit). Results:
 *   - matching valid checkpoint found      -> EXISTING_EQUIVALENT, resolution COMMIT_CONFIRMED_AFTER_AMBIGUITY
 *   - confirmed absent, ownership intact   -> the same immutable result is inserted (bounded local retry), resolution ABSENCE_CONFIRMED_THEN_PERSISTED
 *   - different checkpoint / ownership lost / terminal / corrupt -> the corresponding outcome (never an overwrite), tagged `afterAmbiguity: true`: the ORIGINAL
 *     commit may have succeeded, so these outcomes are NOT confirmed absence (classifyCheckpointOutcome: confirmedNotPersistedByThisCall = false)
 *   - still ambiguous after the bound / database unreachable -> UNRESOLVED_COMMIT_OUTCOME
 *
 * CALLER CONTRACT (P2.2 must honor): only CREATED / EXISTING_EQUIVALENT mean "the result is durable". UNRESOLVED_COMMIT_OUTCOME, TRANSIENT_DB_FAILURE and
 * UNEXPECTED_FAILURE must NEVER be routed into the generic failure handler: no FAILED status, no reservation release, no deletion or overwrite of a possible
 * checkpoint, and no provider re-execution. The caller keeps the in-memory result and calls this function again (it is idempotent) or leaves the job to the
 * recovery protocol. This function never retries the provider and never classifies a database error as proof the content is invalid.
 */
export async function persistBriefAnalysisCheckpoint(db: CheckpointDb, input: BriefAnalysisCheckpointInput): Promise<CheckpointOutcome> {
  const validated = validateCreateInput(input);
  if (!validated.ok) return { kind: "INVALID_INPUT", code: validated.code };
  const v = validated.value;

  const first = await attemptOnce(db, v);
  if (first.status === "done") return first.outcome;
  if (first.status === "precommit_error") return outcomeFromPreCommitError(first.error); // COMMIT was never issued: this attempt committed nothing

  // The ORIGINAL attempt is AMBIGUOUS: its callback finished, so COMMIT may have succeeded. From here on the ORIGINAL stays unresolved until a resolution
  // attempt obtains RELIABLE, job-row-lock-synchronized evidence (a "done" result). A resolution attempt that fails - whether before its own callback completes,
  // after it, or because the database is unreachable - says NOTHING about whether the original committed, so it is never mapped to a confirmed failure:
  // the loop just consumes budget. Budget: this one initial attempt + at most MAX_RESOLUTION_ATTEMPTS resolution attempts (never a fourth). No row is written,
  // so publishAttempts is never touched.
  let lastCode = classifyDbError(first.error).code;
  let resolutionAttempts = 0;
  while (resolutionAttempts < MAX_RESOLUTION_ATTEMPTS) {
    resolutionAttempts++;
    const r = await attemptOnce(db, v);
    if (r.status === "done") {
      const o = r.outcome;
      if (o.kind === "EXISTING_EQUIVALENT") return { ...o, resolution: "COMMIT_CONFIRMED_AFTER_AMBIGUITY" };
      if (o.kind === "CREATED") return { ...o, resolution: "ABSENCE_CONFIRMED_THEN_PERSISTED" };
      return markAfterAmbiguity(o); // deterministic, but the ORIGINAL commit may have succeeded: never confirmed absence
    }
    lastCode = classifyDbError(r.error).code;
  }
  return { kind: "UNRESOLVED_COMMIT_OUTCOME", resolutionAttempts, lastErrorCode: lastCode };
}
