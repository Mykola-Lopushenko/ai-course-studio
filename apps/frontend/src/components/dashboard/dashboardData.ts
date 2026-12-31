import type { CourseSummary } from "@ai-course-builder/shared";

/**
 * Pure Dashboard derivations (UX-2C.1). Everything here is computed from the
 * one existing course list (`GET /api/courses`, which returns EVERY course of
 * the workspace - it has no pagination or limit - including archived ones when
 * no status filter is sent). Nothing is inferred from `currentStage` (no
 * backend code ever writes it) and nothing is invented: no progress, lesson
 * counts or completion figures.
 */

export type CourseStatus = CourseSummary["status"];

export const RECENT_COURSE_LIMIT = 6;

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

export interface DashboardCourses {
  /** Every course the list returned (all statuses). */
  total: number;
  /** Courses whose status is `in_progress`. */
  inProgress: number;
  /** Courses whose status is `draft`. */
  drafts: number;
  /** Courses with status `archived` (never counted as active). */
  archived: number;
  /** Most recently updated non-archived course, or null. */
  continueCourse: CourseSummary | null;
  /** Up to RECENT_COURSE_LIMIT other non-archived courses, most recently updated first. */
  recent: CourseSummary[];
}

function updatedTime(course: CourseSummary): number {
  const time = Date.parse(course.updatedAt);
  return Number.isNaN(time) ? 0 : time;
}

/** Newest first; ties fall back to the id so the order is deterministic. Never mutates its input. */
export function sortByUpdatedDesc(courses: readonly CourseSummary[]): CourseSummary[] {
  return [...courses].sort((a, b) => updatedTime(b) - updatedTime(a) || a.id.localeCompare(b.id));
}

export function deriveDashboardCourses(courses: readonly CourseSummary[]): DashboardCourses {
  const active = sortByUpdatedDesc(courses.filter((course) => course.status !== "archived"));
  const [continueCourse = null, ...rest] = active;
  return {
    total: courses.length,
    inProgress: courses.filter((course) => course.status === "in_progress").length,
    drafts: courses.filter((course) => course.status === "draft").length,
    archived: courses.filter((course) => course.status === "archived").length,
    continueCourse,
    recent: rest.slice(0, RECENT_COURSE_LIMIT),
  };
}

/** First word of a non-blank name, or null (never "undefined", never an invented name). */
export function firstNameOf(name: string | null | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0];
  return first ? first : null;
}

/**
 * Real intake state from `intakeCompletedAt`; `currentStage` is deliberately not used (see above). When the
 * timestamp is absent the contract cannot tell "never started" from "started, not finished", so the neutral
 * "Intake not completed" is used instead of claiming the intake is under way.
 */
export function intakeLabel(course: CourseSummary): string {
  return course.intakeCompletedAt ? "Intake complete" : "Intake not completed";
}

export function formatUpdated(course: CourseSummary): string {
  const date = new Date(course.updatedAt);
  return Number.isNaN(date.getTime()) ? "" : `Updated ${date.toLocaleDateString()}`;
}

/**
 * Card grid that follows the AVAILABLE CONTENT WIDTH (not the viewport), so it stays right whether or not the
 * 264px sidebar is showing. Pure CSS: no plugin, observer or listener.
 *
 * Track minimum = max( min(100%, 16rem), (100% - 2 gaps) / 3 - 1px ):
 * - `min(100%, 16rem)` never lets a track exceed the container (no overflow on a very narrow screen) and keeps
 *   cards at least 16rem wide, so columns drop away before cards get cramped;
 * - `(100% - 2.5rem) / 3 - 1px` makes four tracks impossible at any width (so never more than 3 columns); the
 *   1px keeps exactly three tracks fitting despite rounding;
 * - `auto-fill` (not `auto-fit`) keeps empty tracks, so one or two cards stay one column wide instead of
 *   stretching across the row, and a partial last row keeps the same card width.
 * The gap is 1.25rem (`gap-5`) everywhere, matching the 2.5rem (= 2 gaps) in the formula.
 */
export const RESPONSIVE_CARD_GRID =
  "grid gap-5 grid-cols-[repeat(auto-fill,minmax(max(min(100%,16rem),calc((100%_-_2.5rem)_/_3_-_1px)),1fr))]";

/**
 * Accessible name of a recent-course link: the visible title, status, intake state and updated date (no
 * description, no internal id). Courses that share all four remain indistinguishable by name.
 */
export function courseLinkLabel(course: CourseSummary): string {
  return [course.title, STATUS_LABEL[course.status], intakeLabel(course), formatUpdated(course)]
    .filter((part) => part !== "")
    .join(", ");
}
