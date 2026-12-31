import { z } from "zod";
import {
  audienceExpertiseLevelSchema,
  courseDetailSchema,
  courseIntakeInSyncMetaSchema,
  destinationPlatformSchema,
  type AudienceExpertiseLevel,
  type DestinationPlatform,
} from "./course";

/**
 * UX-3C.5A.3. Completed-course intake persistence contract (shared, PURE: no I/O, no Node APIs).
 *
 * Everything here is deterministic and synchronous so the backend (authoritative) and any later client can share it. The revision HASH is computed
 * by the backend only (it needs node:crypto); this module defines the exact canonical serialization the hash is taken over.
 *
 * Vocabulary
 *   - state:      the strict, normalized, FULL editable state a client sends (all 19 fields explicit; optional scalars are `null`, lists are arrays).
 *   - projection: the same 19 fields read leniently from stored data (Course columns + intakeDraft, or a CourseBriefVersion.dataJson snapshot).
 *                 Required fields may be `null` in a projection (a legacy row may lack them), but a field of the WRONG TYPE makes the whole
 *                 projection UNREADABLE (never repaired, never coerced).
 *   - snapshot:   the existing STRUCTURED four-section CourseBriefVersion.dataJson (basics / audienceAndGoals / styleAndConstraints / researchAndSources).
 */

// ---------------------------------------------------------------------------------------------------------------------
// Revision token
// ---------------------------------------------------------------------------------------------------------------------

export const COMPLETED_INTAKE_REVISION_MAX_LENGTH = 160;
export const COMPLETED_INTAKE_REVISION_VERSION = "v1";
/** Structure only: version digits, snapshot identity segment (or "-"), 64 lowercase hex characters. */
const REVISION_STRUCTURE = /^v([0-9]{1,4})\.([A-Za-z0-9_-]{1,64})\.([0-9a-f]{64})$/;

export type ParsedCompletedIntakeRevision =
  | { kind: "v1"; snapshotId: string | null; hash: string }
  | { kind: "unsupported"; version: string }
  | { kind: "malformed" };

/**
 * Distinguishes (never conflates) a malformed token from a structurally valid token of a version this server does not know.
 *   malformed   -> 400 at the request boundary.
 *   unsupported -> 409 INTAKE_REVISION_CONFLICT in the service (never a stale-equal "unchanged").
 */
export function parseCompletedIntakeRevision(token: string): ParsedCompletedIntakeRevision {
  if (typeof token !== "string" || token.length === 0 || token.length > COMPLETED_INTAKE_REVISION_MAX_LENGTH) return { kind: "malformed" };
  const m = REVISION_STRUCTURE.exec(token);
  if (!m) return { kind: "malformed" };
  const [, version, snapshot, hash] = m as unknown as [string, string, string, string];
  if (version !== "1") return { kind: "unsupported", version };
  return { kind: "v1", snapshotId: snapshot === "-" ? null : snapshot, hash };
}

/** Builds the token text from its parts. The hash is supplied by the backend (SHA-256 of {@link canonicalizeCompletedIntakeProjection}). */
export function formatCompletedIntakeRevision(snapshotId: string | null, sha256Hex: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256Hex)) throw new Error("revision hash must be 64 lowercase hex characters");
  if (snapshotId !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(snapshotId)) throw new Error("snapshot identity is not representable in a revision token");
  return `${COMPLETED_INTAKE_REVISION_VERSION}.${snapshotId ?? "-"}.${sha256Hex}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Strict state schema (request body). Every key explicit; optional scalars nullable; lists complete. Unknown keys rejected at every level.
// Limits are EXACTLY the existing step-schema limits (course.ts intake*StepSchema); no stricter completion requirement is introduced.
// ---------------------------------------------------------------------------------------------------------------------

const requiredText = (max: number, message: string) => z.string({ required_error: message, invalid_type_error: message }).trim().min(1, message).max(max);
/** Optional text: null, "" and whitespace-only all normalize to null. Never accepts a non-string. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v === null || v === "" ? null : v));

const basicsStateSchema = z
  .object({
    title: requiredText(200, "Title is required"),
    language: requiredText(50, "Language is required"),
    estimatedLengthHours: z.number({ invalid_type_error: "Enter an estimated length", required_error: "Enter an estimated length" }).int().positive("Enter an estimated length greater than 0"),
    destinationPlatform: destinationPlatformSchema,
    destinationPlatformOther: optionalText(200),
    format: optionalText(200),
    description: requiredText(5000, "Description is required"),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.destinationPlatform === "other" && data.destinationPlatformOther === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["destinationPlatformOther"], message: "Tell us which platform" });
    }
  })
  // The inactive "other" text never affects the normalized state while another platform is selected.
  .transform((b) => ({ ...b, destinationPlatformOther: b.destinationPlatform === "other" ? b.destinationPlatformOther : null }));

const audienceStateSchema = z
  .object({
    targetAudience: requiredText(2000, "Target audience is required"),
    audienceExpertiseLevel: audienceExpertiseLevelSchema,
    learningOutcomes: z.array(z.string().trim().min(1, "Learning outcomes cannot be empty")).min(1, "Add at least one learning outcome"),
    commercialGoal: optionalText(1000),
  })
  .strict();

const styleStateSchema = z
  .object({
    teachingStyle: requiredText(200, "Choose or describe a teaching style"),
    constraints: optionalText(2000),
    prohibitedContent: optionalText(2000),
    knownCompetitors: z.array(z.string().trim().min(1, "Competitors cannot be empty")),
    userInstructions: optionalText(2000),
  })
  .strict();

const researchStateSchema = z
  .object({
    includeMarketResearch: z.boolean().nullable(),
    sourceLinks: z.array(z.string().trim().url("Enter a valid URL")),
    sourceNotes: optionalText(2000),
  })
  .strict();

export const completedIntakeStateSchema = z
  .object({
    basics: basicsStateSchema,
    audienceAndGoals: audienceStateSchema,
    styleAndConstraints: styleStateSchema,
    researchAndSources: researchStateSchema,
  })
  .strict();
export type CompletedIntakeState = z.output<typeof completedIntakeStateSchema>;

export const completedIntakeModeSchema = z.enum(["save", "reconcile"]);
export type CompletedIntakeMode = z.infer<typeof completedIntakeModeSchema>;

export const completedIntakeRequestSchema = z
  .object({
    baseRevision: z
      .string()
      .max(COMPLETED_INTAKE_REVISION_MAX_LENGTH, "Revision token is too long")
      .superRefine((value, ctx) => {
        if (parseCompletedIntakeRevision(value).kind === "malformed") {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Malformed revision token" });
        }
      }),
    mode: completedIntakeModeSchema,
    state: completedIntakeStateSchema,
  })
  .strict();
export type CompletedIntakeRequest = z.output<typeof completedIntakeRequestSchema>;

export const completedIntakeOutcomeSchema = z.enum(["saved", "reconciled", "unchanged"]);
export type CompletedIntakeOutcome = z.infer<typeof completedIntakeOutcomeSchema>;

export const completedIntakeResponseSchema = z.object({
  outcome: completedIntakeOutcomeSchema,
  course: courseDetailSchema,
  intake: courseIntakeInSyncMetaSchema,
});
export type CompletedIntakeResponse = z.infer<typeof completedIntakeResponseSchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Projection (lenient reader of STORED data)
// ---------------------------------------------------------------------------------------------------------------------

export interface CompletedIntakeProjection {
  basics: {
    title: string | null;
    language: string | null;
    estimatedLengthHours: number | null;
    destinationPlatform: DestinationPlatform | null;
    destinationPlatformOther: string | null;
    format: string | null;
    description: string | null;
  };
  audienceAndGoals: {
    targetAudience: string | null;
    audienceExpertiseLevel: AudienceExpertiseLevel | null;
    learningOutcomes: string[];
    commercialGoal: string | null;
  };
  styleAndConstraints: {
    teachingStyle: string | null;
    constraints: string | null;
    prohibitedContent: string | null;
    knownCompetitors: string[];
    userInstructions: string | null;
  };
  researchAndSources: {
    includeMarketResearch: boolean | null;
    sourceLinks: string[];
    sourceNotes: string | null;
  };
}

export type ProjectionRead = { ok: true; value: CompletedIntakeProjection } | { ok: false };

/** The Course columns that back the intake (the authoritative source for column-backed fields). */
export interface LiveIntakeSource {
  title: string;
  language: string;
  format: string | null;
  description: string | null;
  targetAudience: string | null;
  estimatedLengthHours: number | null;
  destinationPlatform: string | null;
  intakeDraft: unknown;
}

class Unreadable extends Error {}
const unreadable = (): never => {
  throw new Unreadable("unreadable");
};

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function readText(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return unreadable();
  const t = v.trim();
  return t === "" ? null : t;
}
function readInt(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v)) return unreadable();
  return v;
}
function readBool(v: unknown): boolean | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "boolean") return unreadable();
  return v;
}
function readList(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return unreadable();
  return v.map((item) => (typeof item === "string" ? item.trim() : unreadable()));
}
function readEnum<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) return unreadable();
  return v as T;
}
/** A section of the stored structure: absent/null is an empty section for a draft, malformed (non-object) is unreadable. */
function readSection(parent: Record<string, unknown>, key: string, required: boolean): Record<string, unknown> {
  const s = parent[key];
  if (s === undefined || s === null) return required ? unreadable() : {};
  return isPlainRecord(s) ? s : unreadable();
}

const PLATFORMS = destinationPlatformSchema.options;
const LEVELS = audienceExpertiseLevelSchema.options;

function buildProjection(
  basics: Record<string, unknown>,
  audience: Record<string, unknown>,
  style: Record<string, unknown>,
  research: Record<string, unknown>,
  columnBacked: {
    title: unknown;
    language: unknown;
    estimatedLengthHours: unknown;
    destinationPlatform: unknown;
    format: unknown;
    description: unknown;
    targetAudience: unknown;
  },
): CompletedIntakeProjection {
  const destinationPlatform = readEnum(columnBacked.destinationPlatform, PLATFORMS);
  return {
    basics: {
      title: readText(columnBacked.title),
      language: readText(columnBacked.language),
      estimatedLengthHours: readInt(columnBacked.estimatedLengthHours),
      destinationPlatform,
      // Inactive conditional value is excluded from the projection (and never type-checked) unless the platform is "other".
      destinationPlatformOther: destinationPlatform === "other" ? readText(basics.destinationPlatformOther) : null,
      format: readText(columnBacked.format),
      description: readText(columnBacked.description),
    },
    audienceAndGoals: {
      targetAudience: readText(columnBacked.targetAudience),
      audienceExpertiseLevel: readEnum(audience.audienceExpertiseLevel, LEVELS),
      learningOutcomes: readList(audience.learningOutcomes),
      commercialGoal: readText(audience.commercialGoal),
    },
    styleAndConstraints: {
      teachingStyle: readText(style.teachingStyle),
      constraints: readText(style.constraints),
      prohibitedContent: readText(style.prohibitedContent),
      knownCompetitors: readList(style.knownCompetitors),
      userInstructions: readText(style.userInstructions),
    },
    researchAndSources: {
      includeMarketResearch: readBool(research.includeMarketResearch),
      sourceLinks: readList(research.sourceLinks),
      sourceNotes: readText(research.sourceNotes),
    },
  };
}

/**
 * LIVE projection: Course columns are authoritative for the seven column-backed fields; intakeDraft supplies the remaining twelve.
 * A draft duplicate of a column-backed value never overrides the column. Unknown draft keys are ignored (they cannot affect the revision).
 */
export function projectLiveIntake(source: LiveIntakeSource): ProjectionRead {
  try {
    const draftRaw = source.intakeDraft;
    if (draftRaw !== undefined && draftRaw !== null && !isPlainRecord(draftRaw)) return { ok: false };
    const draft: Record<string, unknown> = isPlainRecord(draftRaw) ? draftRaw : {};
    return {
      ok: true,
      value: buildProjection(
        readSection(draft, "basics", false),
        readSection(draft, "audienceAndGoals", false),
        readSection(draft, "styleAndConstraints", false),
        readSection(draft, "researchAndSources", false),
        source,
      ),
    };
  } catch (e) {
    if (e instanceof Unreadable) return { ok: false };
    throw e;
  }
}

/** SNAPSHOT projection: reads the existing structured four-section CourseBriefVersion.dataJson. All four sections must be objects. */
export function projectSnapshotData(data: unknown): ProjectionRead {
  try {
    if (!isPlainRecord(data)) return { ok: false };
    const basics = readSection(data, "basics", true);
    const audience = readSection(data, "audienceAndGoals", true);
    const style = readSection(data, "styleAndConstraints", true);
    const research = readSection(data, "researchAndSources", true);
    return {
      ok: true,
      value: buildProjection(basics, audience, style, research, {
        title: basics.title,
        language: basics.language,
        estimatedLengthHours: basics.estimatedLengthHours,
        destinationPlatform: basics.destinationPlatform,
        format: basics.format,
        description: basics.description,
        targetAudience: audience.targetAudience,
      }),
    };
  } catch (e) {
    if (e instanceof Unreadable) return { ok: false };
    throw e;
  }
}

/** Fixed section and field order, explicit null for absent scalars, explicit arrays, order and duplicates preserved, UTF-8 JSON without whitespace. */
export function canonicalizeCompletedIntakeProjection(p: CompletedIntakeProjection): string {
  return JSON.stringify({
    basics: {
      title: p.basics.title,
      language: p.basics.language,
      estimatedLengthHours: p.basics.estimatedLengthHours,
      destinationPlatform: p.basics.destinationPlatform,
      destinationPlatformOther: p.basics.destinationPlatformOther,
      format: p.basics.format,
      description: p.basics.description,
    },
    audienceAndGoals: {
      targetAudience: p.audienceAndGoals.targetAudience,
      audienceExpertiseLevel: p.audienceAndGoals.audienceExpertiseLevel,
      learningOutcomes: [...p.audienceAndGoals.learningOutcomes],
      commercialGoal: p.audienceAndGoals.commercialGoal,
    },
    styleAndConstraints: {
      teachingStyle: p.styleAndConstraints.teachingStyle,
      constraints: p.styleAndConstraints.constraints,
      prohibitedContent: p.styleAndConstraints.prohibitedContent,
      knownCompetitors: [...p.styleAndConstraints.knownCompetitors],
      userInstructions: p.styleAndConstraints.userInstructions,
    },
    researchAndSources: {
      includeMarketResearch: p.researchAndSources.includeMarketResearch,
      sourceLinks: [...p.researchAndSources.sourceLinks],
      sourceNotes: p.researchAndSources.sourceNotes,
    },
  });
}

export function completedIntakeProjectionsEqual(a: CompletedIntakeProjection, b: CompletedIntakeProjection): boolean {
  return canonicalizeCompletedIntakeProjection(a) === canonicalizeCompletedIntakeProjection(b);
}

// ---------------------------------------------------------------------------------------------------------------------
// Synchronization
// ---------------------------------------------------------------------------------------------------------------------

export const INTAKE_SYNC_STATES = ["in_sync", "diverged", "no_snapshot", "snapshot_unreadable", "live_unreadable"] as const;
export type IntakeSyncState = (typeof INTAKE_SYNC_STATES)[number];

/** `snapshot` is `null` when the course has NO snapshot at all (distinct from an unreadable one). */
export function classifyIntakeSync(live: ProjectionRead, snapshot: ProjectionRead | null): IntakeSyncState {
  if (!live.ok) return "live_unreadable";
  if (snapshot === null) return "no_snapshot";
  if (!snapshot.ok) return "snapshot_unreadable";
  return completedIntakeProjectionsEqual(live.value, snapshot.value) ? "in_sync" : "diverged";
}

// ---------------------------------------------------------------------------------------------------------------------
// Structured snapshot serialization and unknown-data preservation (C3)
// ---------------------------------------------------------------------------------------------------------------------

export const INTAKE_SECTION_KEYS = ["basics", "audienceAndGoals", "styleAndConstraints", "researchAndSources"] as const;
export type IntakeSectionKey = (typeof INTAKE_SECTION_KEYS)[number];

/** Every field name the structured snapshot (and therefore the editor) owns, per section. Anything else in a section is "unknown". */
const SNAPSHOT_KNOWN_FIELDS: Record<IntakeSectionKey, readonly string[]> = {
  basics: ["title", "language", "estimatedLengthHours", "destinationPlatform", "destinationPlatformOther", "format", "description"],
  audienceAndGoals: ["targetAudience", "audienceExpertiseLevel", "learningOutcomes", "commercialGoal"],
  styleAndConstraints: ["teachingStyle", "constraints", "prohibitedContent", "knownCompetitors", "userInstructions"],
  researchAndSources: ["includeMarketResearch", "sourceLinks", "sourceNotes"],
};
/** Fields of each section that live in intakeDraft (the remaining ones are Course columns). */
const DRAFT_BACKED_FIELDS: Record<IntakeSectionKey, readonly string[]> = {
  basics: ["destinationPlatformOther"],
  audienceAndGoals: ["audienceExpertiseLevel", "learningOutcomes", "commercialGoal"],
  styleAndConstraints: ["teachingStyle", "constraints", "prohibitedContent", "knownCompetitors", "userInstructions"],
  researchAndSources: ["includeMarketResearch", "sourceLinks", "sourceNotes"],
};
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PRESERVED_DEPTH = 4;
const MAX_PRESERVED_STRING = 10_000;

const isPlainPrototype = (v: object): boolean => {
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
};

/** Plain JSON only (no undefined, functions, NaN/Infinity, class instances), bounded in depth and string size. */
export function isPreservableJson(v: unknown, depth = 0): boolean {
  if (depth > MAX_PRESERVED_DEPTH) return false;
  if (v === null || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "string") return v.length <= MAX_PRESERVED_STRING;
  if (Array.isArray(v)) return v.every((x) => isPreservableJson(x, depth + 1));
  if (isPlainRecord(v) && isPlainPrototype(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (RESERVED_KEYS.has(k) || !isPreservableJson(x, depth + 1)) return false;
    }
    return true;
  }
  return false;
}
const cloneJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export type PreservedSnapshotExtras = Record<IntakeSectionKey, Record<string, unknown>>;

/**
 * Unknown INTAKE data carried forward into a NEWLY created snapshot (approved decision D2). The ONLY provenance is the PREVIOUS structured snapshot:
 * an unknown key inside one of the four known sections of that snapshot is copied to the SAME path, verbatim.
 * An unknown key that exists only in Course.intakeDraft is NEVER promoted (it stays in the draft); when both have the same unknown key, the
 * HISTORICAL snapshot value is the one carried forward, because the draft is not an input of this function at all.
 * Never copied: unknown top-level snapshot keys (no place in the four-section structure), known-field names (a stale duplicate can never shadow the
 * authoritative value), reserved keys, and any value that is not plain bounded JSON (malformed structures are not copied merely to preserve them).
 * Canonical Brief content is never an input. The caller must pass `null` when the previous snapshot is missing or unreadable (see the service).
 */
export function collectPreservedSnapshotExtras(previousSnapshotData: unknown): PreservedSnapshotExtras {
  const extras: PreservedSnapshotExtras = { basics: {}, audienceAndGoals: {}, styleAndConstraints: {}, researchAndSources: {} };
  if (!isPlainRecord(previousSnapshotData)) return extras;
  for (const section of INTAKE_SECTION_KEYS) {
    const s = previousSnapshotData[section];
    if (!isPlainRecord(s)) continue;
    for (const [key, value] of Object.entries(s)) {
      if (RESERVED_KEYS.has(key) || SNAPSHOT_KNOWN_FIELDS[section].includes(key)) continue;
      if (!isPreservableJson(value)) continue;
      extras[section][key] = cloneJson(value);
    }
  }
  return extras;
}

/** The structured four-section snapshot, shaped like the legacy completion snapshot: absent optionals are OMITTED; `false` and 0 are kept. */
export function serializeCompletedIntakeSnapshot(state: CompletedIntakeState, extras?: PreservedSnapshotExtras): Record<string, unknown> {
  const e = extras ?? { basics: {}, audienceAndGoals: {}, styleAndConstraints: {}, researchAndSources: {} };
  const b = state.basics;
  const a = state.audienceAndGoals;
  const s = state.styleAndConstraints;
  const r = state.researchAndSources;
  return {
    basics: {
      ...e.basics,
      title: b.title,
      language: b.language,
      estimatedLengthHours: b.estimatedLengthHours,
      destinationPlatform: b.destinationPlatform,
      ...(b.destinationPlatform === "other" && b.destinationPlatformOther !== null ? { destinationPlatformOther: b.destinationPlatformOther } : {}),
      ...(b.format !== null ? { format: b.format } : {}),
      description: b.description,
    },
    audienceAndGoals: {
      ...e.audienceAndGoals,
      targetAudience: a.targetAudience,
      audienceExpertiseLevel: a.audienceExpertiseLevel,
      learningOutcomes: [...a.learningOutcomes],
      ...(a.commercialGoal !== null ? { commercialGoal: a.commercialGoal } : {}),
    },
    styleAndConstraints: {
      ...e.styleAndConstraints,
      teachingStyle: s.teachingStyle,
      ...(s.constraints !== null ? { constraints: s.constraints } : {}),
      ...(s.prohibitedContent !== null ? { prohibitedContent: s.prohibitedContent } : {}),
      ...(s.knownCompetitors.length > 0 ? { knownCompetitors: [...s.knownCompetitors] } : {}),
      ...(s.userInstructions !== null ? { userInstructions: s.userInstructions } : {}),
    },
    researchAndSources: {
      ...e.researchAndSources,
      ...(r.includeMarketResearch !== null ? { includeMarketResearch: r.includeMarketResearch } : {}),
      ...(r.sourceLinks.length > 0 ? { sourceLinks: [...r.sourceLinks] } : {}),
      ...(r.sourceNotes !== null ? { sourceNotes: r.sourceNotes } : {}),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Persisted intakeDraft (key-level replace/preserve; never a deep merge)
// ---------------------------------------------------------------------------------------------------------------------

/** Deterministic JSON with sorted object keys (used only to decide whether a stored JSON value would actually change). */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (isPlainRecord(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * Applies the editable state to the stored intakeDraft with KEY-LEVEL rules:
 *   - every unknown top-level key and every unknown key inside a section is preserved untouched;
 *   - each known draft-backed field is SET when the state has a value and DELETED when the state is null / an empty list (an explicit clear is never
 *     retained through a merge); lists are replaced whole;
 *   - `destinationPlatformOther` is written only while the platform is "other"; otherwise the stored value is left as it is (retained in the draft,
 *     excluded from projections and new snapshots);
 *   - column-backed fields are never written into the draft.
 * `existing` must already be known readable (an object or null).
 */
export function buildPersistedIntakeDraft(existing: unknown, state: CompletedIntakeState): Record<string, unknown> {
  const draft: Record<string, unknown> = isPlainRecord(existing) ? cloneJson(existing) : {};
  const sectionOf = (key: IntakeSectionKey): Record<string, unknown> => {
    const current = draft[key];
    const section = isPlainRecord(current) ? current : {};
    draft[key] = section;
    return section;
  };
  const put = (section: Record<string, unknown>, key: string, value: unknown, absent: boolean) => {
    if (absent) delete section[key];
    else section[key] = value;
  };

  const basics = sectionOf("basics");
  if (state.basics.destinationPlatform === "other") basics.destinationPlatformOther = state.basics.destinationPlatformOther;

  const audience = sectionOf("audienceAndGoals");
  audience.audienceExpertiseLevel = state.audienceAndGoals.audienceExpertiseLevel;
  audience.learningOutcomes = [...state.audienceAndGoals.learningOutcomes];
  put(audience, "commercialGoal", state.audienceAndGoals.commercialGoal, state.audienceAndGoals.commercialGoal === null);

  const style = sectionOf("styleAndConstraints");
  style.teachingStyle = state.styleAndConstraints.teachingStyle;
  put(style, "constraints", state.styleAndConstraints.constraints, state.styleAndConstraints.constraints === null);
  put(style, "prohibitedContent", state.styleAndConstraints.prohibitedContent, state.styleAndConstraints.prohibitedContent === null);
  put(style, "knownCompetitors", [...state.styleAndConstraints.knownCompetitors], state.styleAndConstraints.knownCompetitors.length === 0);
  put(style, "userInstructions", state.styleAndConstraints.userInstructions, state.styleAndConstraints.userInstructions === null);

  const research = sectionOf("researchAndSources");
  put(research, "includeMarketResearch", state.researchAndSources.includeMarketResearch, state.researchAndSources.includeMarketResearch === null);
  put(research, "sourceLinks", [...state.researchAndSources.sourceLinks], state.researchAndSources.sourceLinks.length === 0);
  put(research, "sourceNotes", state.researchAndSources.sourceNotes, state.researchAndSources.sourceNotes === null);

  // Sections that stayed empty AND did not exist before are not introduced.
  for (const key of INTAKE_SECTION_KEYS) {
    const section = draft[key];
    const existedBefore = isPlainRecord(existing) && isPlainRecord((existing as Record<string, unknown>)[key]);
    if (isPlainRecord(section) && Object.keys(section).length === 0 && !existedBefore) delete draft[key];
  }
  return draft;
}

/** The names of the 19 editable fields, section by section (used by tests and documentation of the mapping). */
export const COMPLETED_INTAKE_EDITABLE_FIELDS: Record<IntakeSectionKey, readonly string[]> = SNAPSHOT_KNOWN_FIELDS;
/** Fields that live in intakeDraft rather than in Course columns. */
export const COMPLETED_INTAKE_DRAFT_BACKED_FIELDS = DRAFT_BACKED_FIELDS;
