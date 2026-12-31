import { isEnglishCourseLanguage, type CourseDetail } from "@ai-course-builder/shared";

/**
 * Deterministic presentation model for the Setup "Course details" tab, built ONLY from `CourseDetail` (its columns and
 * its `intakeDraft` JSON). No request, no AI-generated text, no derived completion figure.
 *
 * `intakeDraft` is persisted JSON that may be `null`, partial (saved with "continue later") or historical, so every read
 * is defensive: a missing section, a value of an unexpected type or a blank string is simply "not provided", and nothing
 * here can throw. An explicit `false` is kept distinct from an absent value.
 */

export type SummaryValue =
  | { kind: "text"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "flag"; label: string };

export interface SummaryRow {
  key: string;
  label: string;
  /** `null` = not provided. */
  value: SummaryValue | null;
  /** Long free text / lists: rendered across the full width instead of in a short-value column. */
  wide: boolean;
}

export type SummaryGroupKey = "basics" | "audience" | "teaching" | "research";

export interface SummaryGroup {
  key: SummaryGroupKey;
  title: string;
  rows: SummaryRow[];
  /** Essential groups are always visible; secondary ones are disclosed on demand. */
  essential: boolean;
}

export interface LegacyReferences {
  links: string[];
  notes: string | null;
}

export interface CourseSummaryModel {
  title: string;
  description: string | null;
  intakeComplete: boolean;
  groups: SummaryGroup[];
  /** Reference links / notes typed into the intake form (NOT source records). */
  legacyReferences: LegacyReferences;
}

const PLATFORM_LABELS: Record<string, string> = {
  udemy: "Udemy",
  skillshare: "Skillshare",
  teachable: "Teachable",
  thinkific: "Thinkific",
  kajabi: "Kajabi",
  corporate_lms: "Corporate LMS",
  youtube_courses: "YouTube Courses",
  other: "Other",
};

const EXPERTISE_LABELS: Record<string, string> = {
  beginner: "Beginner",
  intermediate: "Intermediate",
  advanced: "Advanced",
  mixed: "Mixed",
};

/** "corporate_lms" -> "Corporate lms" for a value this build does not know (historical data). */
function humanize(value: string): string {
  const spaced = value.replace(/_/g, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A non-blank string, kept exactly as stored (never trimmed or truncated); anything else is "not provided". */
function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function listOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

const text = (value: string | null): SummaryValue | null => (value === null ? null : { kind: "text", text: value });
const list = (items: string[]): SummaryValue | null => (items.length === 0 ? null : { kind: "list", items });

function row(key: string, label: string, value: SummaryValue | null, wide = false): SummaryRow {
  return { key, label, value, wide };
}

export function formatDuration(hours: number): string {
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

export function buildCourseSummary(course: CourseDetail): CourseSummaryModel {
  const draft: Record<string, unknown> = isRecord(course.intakeDraft) ? course.intakeDraft : {};
  const basics = isRecord(draft.basics) ? draft.basics : {};
  const audience = isRecord(draft.audienceAndGoals) ? draft.audienceAndGoals : {};
  const style = isRecord(draft.styleAndConstraints) ? draft.styleAndConstraints : {};
  const research = isRecord(draft.researchAndSources) ? draft.researchAndSources : {};

  const platform = textOf(course.destinationPlatform);
  const platformRows: SummaryRow[] = [
    row("destinationPlatform", "Destination platform", text(platform === null ? null : (PLATFORM_LABELS[platform] ?? humanize(platform)))),
  ];
  if (platform === "other") {
    platformRows.push(row("destinationPlatformOther", "Custom platform", text(textOf(basics.destinationPlatformOther))));
  }

  const expertise = textOf(audience.audienceExpertiseLevel);

  const marketResearch = research.includeMarketResearch;

  const legacyReferences: LegacyReferences = {
    links: listOf(research.sourceLinks),
    notes: textOf(research.sourceNotes),
  };
  const legacyParts: string[] = [];
  if (legacyReferences.links.length > 0) {
    legacyParts.push(`${legacyReferences.links.length} ${legacyReferences.links.length === 1 ? "link" : "links"}`);
  }
  if (legacyReferences.notes !== null) legacyParts.push("notes");

  return {
    title: course.title,
    description: textOf(course.description),
    intakeComplete: course.intakeCompletedAt !== null && course.intakeCompletedAt !== undefined,
    groups: [
      {
        key: "basics",
        title: "Basics",
        essential: true,
        rows: [
          row("language", "Language", text(isEnglishCourseLanguage(course.language) ? "English" : textOf(course.language))),
          ...platformRows,
          row(
            "estimatedLengthHours",
            "Target duration",
            typeof course.estimatedLengthHours === "number" ? { kind: "text", text: formatDuration(course.estimatedLengthHours) } : null,
          ),
          row("format", "Course format", text(textOf(course.format))),
        ],
      },
      {
        key: "audience",
        title: "Audience & goals",
        essential: true,
        rows: [
          row("targetAudience", "Target audience", text(textOf(course.targetAudience)), true),
          row("audienceExpertiseLevel", "Expertise level", text(expertise === null ? null : (EXPERTISE_LABELS[expertise] ?? humanize(expertise)))),
          row("learningOutcomes", "Learning outcomes", list(listOf(audience.learningOutcomes)), true),
          row("commercialGoal", "Commercial goal", text(textOf(audience.commercialGoal)), true),
        ],
      },
      {
        key: "teaching",
        title: "Teaching approach",
        essential: false,
        rows: [
          row("teachingStyle", "Teaching style", text(textOf(style.teachingStyle))),
          row("constraints", "Constraints", text(textOf(style.constraints)), true),
          row("prohibitedContent", "Prohibited content", text(textOf(style.prohibitedContent)), true),
          row("userInstructions", "Additional instructions", text(textOf(style.userInstructions)), true),
        ],
      },
      {
        key: "research",
        title: "Research preferences",
        essential: false,
        rows: [
          row(
            "includeMarketResearch",
            "Market & competitor research",
            typeof marketResearch === "boolean" ? { kind: "flag", label: marketResearch ? "Included" : "Not included" } : null,
          ),
          row("knownCompetitors", "Known competitors", list(listOf(style.knownCompetitors)), true),
          row(
            "legacyReferences",
            "Saved reference links & notes",
            legacyParts.length > 0 ? { kind: "text", text: `${legacyParts.join(" and ")} saved in course details` } : null,
            true,
          ),
        ],
      },
    ],
    legacyReferences,
  };
}
