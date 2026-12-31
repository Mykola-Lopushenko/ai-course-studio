import { formatLanguage } from "@/components/intake/IntakeReview";
import type { AiRecommendation, ClarificationQuestion, RecommendationDecision } from "@ai-course-builder/shared";

/**
 * Presentation model for the canonical brief (UX-3C.4-B).
 *
 * `contentJson` is untyped on the wire (z.record(z.unknown())) and is written by
 * three different backend paths, so everything here reads defensively. A value is
 * only "consumed" by a dedicated surface (hero, blueprint card) when it has the
 * expected type; anything else is handed on to the additional-details section
 * so no stored content is silently dropped. Nothing here reads intake or course
 * data: the stored canonical content is the only source.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const FIELD_LABELS: Record<string, string> = {
  title: "Course topic",
  language: "Language",
  estimatedLengthHours: "Estimated length",
  destinationPlatform: "Destination platform",
  destinationPlatformOther: "Platform (other)",
  format: "Format",
  description: "Description",
  targetAudience: "Target audience",
  audienceExpertiseLevel: "Audience expertise level",
  learningOutcomes: "Learning objectives",
  commercialGoal: "Commercial goal",
  teachingStyle: "Teaching style",
  constraints: "Constraints",
  prohibitedContent: "Prohibited content",
  knownCompetitors: "Known competitors",
  userInstructions: "Additional instructions",
  includeMarketResearch: "Market research included",
  sourceLinks: "Source links",
  sourceNotes: "Source notes",
};

export function humanizeKey(key: string): string {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function humanizeEnumText(value: string): string {
  return value
    .replace(/_/g, " ")
    .split(" ")
    .map((word) => (word.length > 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(" ");
}

/** Known enum-ish string fields that read better humanized than verbatim. */
export const ENUM_FIELD_KEYS = new Set(["destinationPlatform", "audienceExpertiseLevel"]);

export function truncate(text: string, max = 90): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

export function formatHours(hours: number): string {
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

export interface FieldEntry {
  key: string;
  value: unknown;
}

function entriesOf(record: Record<string, unknown>, skip: ReadonlySet<string> = new Set()): FieldEntry[] {
  return Object.entries(record)
    .filter(([key, value]) => !skip.has(key) && value !== undefined)
    .map(([key, value]) => ({ key, value }));
}

/** An absent value: nothing to show and nothing to preserve. */
function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

/** Returns the trimmed string when `key` holds a usable string, marking it consumed (empty values are consumed silently). */
function takeString(record: Record<string, unknown>, key: string, used: Set<string>): string | null {
  const value = record[key];
  if (typeof value === "string" && value.trim() !== "") {
    used.add(key);
    return value.trim();
  }
  if (isEmpty(value)) used.add(key);
  return null;
}

export interface BriefVisionData {
  title: string | null;
  description: string | null;
  language: string | null;
  length: string | null;
  expertiseLevel: string | null;
}

export interface BriefSectionExtra {
  id: string;
  title: string;
  entries: FieldEntry[];
}

export interface BriefModel {
  vision: BriefVisionData;
  audience: string | null;
  outcomes: unknown[] | null;
  teaching: FieldEntry[];
  research: FieldEntry[];
  /** Everything not consumed above, grouped in a fixed order. */
  extras: BriefSectionExtra[];
  adoptedRecommendations: FieldEntry[];
  clarificationAnswers: unknown[] | null;
  adoptedResearchClaims: unknown[] | null;
  unknown: FieldEntry[];
}

const KNOWN_TOP_LEVEL = new Set([
  "basics",
  "audienceAndGoals",
  "styleAndConstraints",
  "researchAndSources",
  "adoptedRecommendations",
  "clarificationAnswers",
  "adoptedResearchClaims",
]);

/** Builds the presentation model from `contentJson` of any shape. Never throws. */
export function buildBriefModel(contentJson: unknown): BriefModel {
  const model: BriefModel = {
    vision: { title: null, description: null, language: null, length: null, expertiseLevel: null },
    audience: null,
    outcomes: null,
    teaching: [],
    research: [],
    extras: [],
    adoptedRecommendations: [],
    clarificationAnswers: null,
    adoptedResearchClaims: null,
    unknown: [],
  };
  if (contentJson === undefined || contentJson === null) return model;
  if (!isRecord(contentJson)) {
    model.unknown = [{ key: "content", value: contentJson }];
    return model;
  }
  const content = contentJson;

  // Sections that are present but not objects are preserved verbatim under their own label.
  const malformed: FieldEntry[] = [];
  const asSection = (key: string): Record<string, unknown> | null => {
    const value = content[key];
    if (isRecord(value)) return value;
    if (value !== undefined && !isEmpty(value)) malformed.push({ key, value });
    return null;
  };

  const basics = asSection("basics");
  if (basics) {
    const used = new Set<string>();
    model.vision.title = takeString(basics, "title", used);
    model.vision.description = takeString(basics, "description", used);
    const language = takeString(basics, "language", used);
    model.vision.language = language ? formatLanguage(language) : null;
    const hours = basics.estimatedLengthHours;
    if (typeof hours === "number" && Number.isFinite(hours)) {
      used.add("estimatedLengthHours");
      model.vision.length = formatHours(hours);
    } else if (isEmpty(hours)) {
      used.add("estimatedLengthHours");
    }
    const rest = entriesOf(basics, used);
    if (rest.length > 0) model.extras.push({ id: "basics", title: "Course basics", entries: rest });
  }

  const audienceAndGoals = asSection("audienceAndGoals");
  if (audienceAndGoals) {
    const used = new Set<string>();
    model.audience = takeString(audienceAndGoals, "targetAudience", used);
    const level = takeString(audienceAndGoals, "audienceExpertiseLevel", used);
    model.vision.expertiseLevel = level ? humanizeEnumText(level) : null;
    const outcomes = audienceAndGoals.learningOutcomes;
    if (Array.isArray(outcomes)) {
      // A recognized array is always consumed; an empty one simply has nothing to present or preserve.
      used.add("learningOutcomes");
      if (outcomes.length > 0) model.outcomes = outcomes;
    } else if (isEmpty(outcomes)) {
      used.add("learningOutcomes");
    }
    const rest = entriesOf(audienceAndGoals, used);
    if (rest.length > 0) model.extras.push({ id: "audience", title: "Audience & goals", entries: rest });
  }

  const style = asSection("styleAndConstraints");
  if (style) {
    const order = ["teachingStyle", "constraints", "prohibitedContent", "knownCompetitors", "userInstructions"];
    model.teaching = [
      ...order.filter((k) => style[k] !== undefined).map((key) => ({ key, value: style[key] })),
      ...entriesOf(style, new Set(order)),
    ];
  }

  const research = asSection("researchAndSources");
  if (research) {
    const order = ["includeMarketResearch", "sourceLinks", "sourceNotes"];
    model.research = [
      ...order.filter((k) => research[k] !== undefined).map((key) => ({ key, value: research[key] })),
      ...entriesOf(research, new Set(order)),
    ];
  }

  const adoptedRecommendations = content.adoptedRecommendations;
  if (isRecord(adoptedRecommendations)) model.adoptedRecommendations = entriesOf(adoptedRecommendations);
  else if (adoptedRecommendations !== undefined && !isEmpty(adoptedRecommendations)) {
    malformed.push({ key: "adoptedRecommendations", value: adoptedRecommendations });
  }
  const answers = content.clarificationAnswers;
  if (Array.isArray(answers)) model.clarificationAnswers = answers;
  else if (answers !== undefined && !isEmpty(answers)) malformed.push({ key: "clarificationAnswers", value: answers });
  const claims = content.adoptedResearchClaims;
  if (Array.isArray(claims)) model.adoptedResearchClaims = claims;
  else if (claims !== undefined && !isEmpty(claims)) malformed.push({ key: "adoptedResearchClaims", value: claims });

  model.unknown = [
    ...malformed,
    ...Object.keys(content)
      .filter((k) => !KNOWN_TOP_LEVEL.has(k) && content[k] !== undefined)
      .map((key) => ({ key, value: content[key] })),
  ];
  return model;
}

/**
 * Collapsed-card summary built from the stored values themselves: short strings and numbers are shown (truncated),
 * booleans as Yes/No, arrays as a count. Nothing is invented; the full value is always available in the expanded card.
 */
export function summarizeEntries(entries: FieldEntry[], max = 3): string {
  const parts = entries.map(({ key, value }) => {
    const label = humanizeKey(key);
    if (typeof value === "boolean") return `${label}: ${value ? "Yes" : "No"}`;
    if (typeof value === "number") return `${label}: ${value}`;
    if (typeof value === "string" && value.trim() !== "") return `${label}: ${truncate(value, 48)}`;
    if (Array.isArray(value)) return `${label} (${value.length})`;
    return label;
  });
  const extra = parts.length - max;
  return parts.slice(0, max).join(" · ") + (extra > 0 ? ` · +${extra} more` : "");
}

/** "3 outcomes", plus the first outcome when it is plain text. */
export function summarizeOutcomes(outcomes: unknown[]): string {
  const count = `${outcomes.length} ${outcomes.length === 1 ? "outcome" : "outcomes"}`;
  const first = outcomes[0];
  return typeof first === "string" && first.trim() !== "" ? `${count} · ${truncate(first, 60)}` : count;
}

// --- AI review --------------------------------------------------------------

export const KIND_LABELS: Record<string, string> = {
  recommendation: "Recommendation",
  missing_information: "Missing information",
  inconsistency: "Inconsistency",
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? humanizeEnumText(kind);
}

export type DecisionAction = "pending" | "accepted" | "edited" | "ignored";

export const ACTION_LABELS: Record<string, string> = {
  pending: "Needs decision",
  accepted: "Accepted",
  edited: "Edited",
  ignored: "Dismissed",
};

export const QUESTION_STATUS_LABELS: Record<string, string> = {
  pending: "Needs answer",
  answered: "Answered",
  skipped: "Skipped",
};

export interface ReviewCounts {
  recommendationsTotal: number;
  recommendationsPending: number;
  questionsTotal: number;
  questionsPending: number;
  total: number;
  remaining: number;
  resolved: number;
}

/** A recommendation without a persisted decision counts as pending - never as ignored. */
export function computeReviewCounts(
  recommendations: AiRecommendation[],
  decisionByKey: Map<string, RecommendationDecision>,
  questions: ClarificationQuestion[],
): ReviewCounts {
  const recommendationsPending = recommendations.filter((r) => (decisionByKey.get(r.key)?.action ?? "pending") === "pending").length;
  const questionsPending = questions.filter((q) => q.status === "pending").length;
  const total = recommendations.length + questions.length;
  const remaining = recommendationsPending + questionsPending;
  return {
    recommendationsTotal: recommendations.length,
    recommendationsPending,
    questionsTotal: questions.length,
    questionsPending,
    total,
    remaining,
    resolved: total - remaining,
  };
}

/** Whole-number percentage; 0 items → 100 so an empty review never divides by zero. */
export function progressPercent(counts: Pick<ReviewCounts, "total" | "resolved">): number {
  return counts.total === 0 ? 100 : Math.round((counts.resolved / counts.total) * 100);
}

/**
 * R5.FIX U1/U6: how a version is presented, from PERSISTED metadata only (never from its number). A discarded draft keeps whatever workflow status it had
 * when it was discarded (often "stale"), which would read "Out of date"; it is a discarded draft, so it says so. A superseded version is labelled as such.
 */
export function versionStatusLabel(
  status: string,
  meta: { discardedAt?: string | null; role?: "current_confirmed" | "active_draft" | "discarded_draft" | "superseded" | "other" | null } = {},
): { label: string; tone: "success" | "warning" | "muted" | "danger" | "info" } {
  if ((meta.discardedAt ?? null) !== null || meta.role === "discarded_draft") return { label: "Discarded draft", tone: "muted" };
  if (meta.role === "superseded") return { label: "Superseded", tone: "muted" };
  return briefStatusLabel(status);
}

/** The text that stands for an adopted-recommendation key. The recommendation's own summary when it is known; otherwise a numbered, human label (never "Rec-1"). */
export function adoptedRecommendationLabel(key: string, summaries: Readonly<Record<string, string>> | undefined, position: number): string {
  const summary = summaries?.[key]?.trim();
  if (summary) return summary;
  return /^rec[-_ ]?\d+$/i.test(key.trim()) ? `Accepted recommendation ${position}` : humanizeKey(key);
}

/** User-facing status for a canonical brief version; unknown statuses are humanized, never invented. */
export function briefStatusLabel(status: string): { label: string; tone: "success" | "warning" | "muted" | "danger" | "info" } {
  switch (status) {
    case "approved":
      return { label: "Confirmed", tone: "success" };
    case "in_review":
      return { label: "In review", tone: "warning" };
    case "changes_requested":
      return { label: "Changes requested", tone: "warning" };
    case "stale":
      return { label: "Out of date", tone: "warning" };
    case "waived":
      return { label: "Waived", tone: "muted" };
    case "failed":
    case "failed_qa":
      return { label: "Analysis failed", tone: "danger" };
    case "cancelled":
      return { label: "Cancelled", tone: "muted" };
    default:
      return { label: humanizeEnumText(status), tone: "info" };
  }
}
