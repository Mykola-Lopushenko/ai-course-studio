import type { CourseSummary, ListCoursesQuery } from "@ai-course-builder/shared";

/**
 * Pure Course Library helpers (UX-2D.1). The library reads the one existing course list
 * (`GET /api/courses?status&search&sort&order`): the server filters by status, matches `search` against the
 * course TITLE only (case-insensitive "contains"), and sorts. Nothing here filters or sorts on the client, and
 * nothing is inferred from titles or from `currentStage` (no backend code ever writes it).
 */

export type CourseStatus = CourseSummary["status"];
export type StatusFilter = CourseStatus | "all";
export type SortField = NonNullable<ListCoursesQuery["sort"]>;

/** Debounce applied to the server search query; the input itself always reflects typing immediately. */
export const SEARCH_DEBOUNCE_MS = 250;

/** The previous library always requested newest-first; the backend default is also "desc". Kept as is. */
export const LIBRARY_ORDER = "desc" as const;

/** "all" sends no status filter, so archived courses are included (existing behaviour). */
export const STATUS_FILTERS: ReadonlyArray<{ label: string; value: StatusFilter }> = [
  { label: "All", value: "all" },
  { label: "Draft", value: "draft" },
  { label: "In progress", value: "in_progress" },
  { label: "Completed", value: "completed" },
  { label: "Archived", value: "archived" },
];

/** Supported sort fields. The order is always descending, so "title" reads Z to A (labelled honestly). */
export const SORT_OPTIONS: ReadonlyArray<{ value: SortField; label: string }> = [
  { value: "updatedAt", label: "Last updated" },
  { value: "createdAt", label: "Date created" },
  { value: "title", label: "Title (Z to A)" },
];

export const STATUS_LABEL: Record<CourseStatus, string> = {
  draft: "Draft",
  in_progress: "In progress",
  completed: "Completed",
  archived: "Archived",
};

export const STATUS_VARIANT: Record<CourseStatus, "muted" | "default" | "success"> = {
  draft: "muted",
  in_progress: "default",
  completed: "success",
  archived: "muted",
};

/** The query exactly as the library has always built it: empty search and "all" send no parameter. */
export function buildListQuery(search: string, status: StatusFilter, sort: SortField): ListCoursesQuery {
  return {
    search: search || undefined,
    status: status === "all" ? undefined : status,
    sort,
    order: LIBRARY_ORDER,
  };
}

/** Real intake state from `intakeCompletedAt` only. */
export function intakeLabel(course: CourseSummary): string {
  return course.intakeCompletedAt ? "Intake complete" : "Intake not completed";
}

/** "Updated 3/5/2026"; empty when the timestamp cannot be parsed. */
export function formatDate(prefix: "Updated" | "Created", iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : `${prefix} ${date.toLocaleDateString()}`;
}

/**
 * Accessible name of a course link: the visible title, status, intake state and updated date. No description
 * and no internal id. Courses sharing all four remain indistinguishable by name.
 */
export function libraryCourseLabel(course: CourseSummary): string {
  return [course.title, STATUS_LABEL[course.status], intakeLabel(course), formatDate("Updated", course.updatedAt)]
    .filter((part) => part !== "")
    .join(", ");
}

/**
 * Decorative cover gradients (static class strings so Tailwind can see them). The variant is a pure function of
 * the course id (FNV-1a), so a course keeps the same cover on every render and visit. It is NOT derived from the
 * title, status or any inferred subject, and the id itself is never rendered.
 */
export const COVER_VARIANTS: readonly string[] = [
  "from-primary/25 via-accent/10 to-glow/20",
  "from-glow/25 via-primary/10 to-accent/20",
  "from-accent/25 via-glow/10 to-primary/20",
  "from-primary/15 via-glow/15 to-accent/25",
];

export function coverVariant(id: string): number {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % COVER_VARIANTS.length;
}

/**
 * Card grid that follows the AVAILABLE CONTENT WIDTH (not the viewport), so it stays right with or without the
 * 264px sidebar. Pure CSS. Track minimum = max( min(100%, 16rem), (100% - 2 gaps) / 3 - 1px ):
 * - min(100%, 16rem) never lets a track exceed the container (no overflow at 320px) and keeps cards at least
 *   16rem wide, so columns drop away before cards get cramped;
 * - (100% - 2.5rem) / 3 - 1px makes four tracks impossible at any width (never more than 3 columns);
 * - auto-fill (not auto-fit) keeps empty tracks, so one or two cards stay one column wide and a partial last
 *   row keeps the same card width.
 * The gap is 1.25rem (gap-5), matching the 2.5rem (= 2 gaps) in the formula.
 */
export const LIBRARY_CARD_GRID =
  "grid gap-5 grid-cols-[repeat(auto-fill,minmax(max(min(100%,16rem),calc((100%_-_2.5rem)_/_3_-_1px)),1fr))]";

/** The page's single polite live region text. */
export function libraryAnnouncement(state: "loading" | "ready" | "other", count = 0): string {
  if (state === "loading") return "Loading courses…";
  if (state === "ready") return `${count} ${count === 1 ? "course" : "courses"} shown`;
  return "";
}
