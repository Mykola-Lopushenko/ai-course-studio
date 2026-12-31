import type { CourseDetail } from "@ai-course-builder/shared";
import type { StageInfo, StageKey } from "@/components/workspace/StageProgress";

/**
 * UX-3B.3: pure route/stage rules for the Course Studio. No React, no data fetching: the URL is the only source of "which
 * stage is selected", and the stage STATES still come from `useWorkspaceStages` (persisted backend data). Nothing here
 * invents a backend stage: "overview" is a frontend page, and the existing "script" stage is presented as "Lessons".
 */

/** A studio page: the Overview or one of the existing workspace stages. */
export type StudioSection = "overview" | StageKey;

/** URL segment of every dedicated stage page. The existing "script" stage is the `/lessons` page. */
export const STAGE_SEGMENT: Readonly<Record<StageKey, string>> = {
  setup: "setup",
  brief: "brief",
  research: "research",
  strategy: "strategy",
  outline: "outline",
  script: "lessons",
};

/** Studio navigation order (Overview first, then the stages in workflow order). */
export const STUDIO_SECTIONS: readonly StudioSection[] = ["overview", "setup", "brief", "research", "strategy", "outline", "script"];

export const SECTION_LABEL: Readonly<Record<StudioSection, string>> = {
  overview: "Overview",
  setup: "Setup",
  brief: "Brief",
  research: "Research",
  strategy: "Strategy",
  outline: "Outline",
  script: "Lessons",
};

/** Path of a studio page. The course id is encoded; it is never lower-cased or otherwise rewritten. */
export function coursePath(courseId: string, section: StudioSection = "overview"): string {
  const base = `/app/courses/${encodeURIComponent(courseId)}`;
  return section === "overview" ? base : `${base}/${STAGE_SEGMENT[section]}`;
}

/**
 * Explicit "continue my workflow" entry (UX-3B.3-B). The Dashboard's Continue course link carries it; the Overview then resolves
 * the actionable stage with the SAME stage computation as its own Continue button and replaces itself with that page. An
 * ordinary visit to `/app/courses/:id` (Library, bookmarks, Back) has no parameter and is never redirected.
 */
export const CONTINUE_PARAM = "continue";

/** `/app/courses/:id?continue=1`: opens the course at the stage that needs attention next. */
export function continuePath(courseId: string): string {
  return `${coursePath(courseId)}?${CONTINUE_PARAM}=1`;
}

export interface CourseRouteMatch {
  courseId: string;
  /** The studio page the pathname shows (intake is part of Setup; a lesson is part of Lessons). */
  section: StudioSection;
  /** Present on `/lessons/:lessonId`. */
  lessonId?: string;
}

/**
 * Which course (and studio page) a pathname belongs to, or null outside the course workspace (including `/app/courses`
 * and `/app/courses/new`). Segment names compare case-insensitively (React Router matches paths case-insensitively);
 * ids are returned exactly as written. Unknown sub-paths return null so the authenticated 404 stays the only owner of them.
 */
export function matchCourseRoute(pathname: string): CourseRouteMatch | null {
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 3) return null;
  if (segments[0].toLowerCase() !== "app" || segments[1].toLowerCase() !== "courses") return null;
  let courseId: string;
  try {
    courseId = decodeURIComponent(segments[2]);
  } catch {
    return null;
  }
  if (courseId.toLowerCase() === "new") return null;
  const rest = segments.slice(3).map((segment) => segment.toLowerCase());
  if (rest.length === 0) return { courseId, section: "overview" };
  if (rest.length === 1) {
    if (rest[0] === "intake") return { courseId, section: "setup" };
    const section = (Object.keys(STAGE_SEGMENT) as StageKey[]).find((key) => STAGE_SEGMENT[key] === rest[0]);
    return section ? { courseId, section } : null;
  }
  if (rest.length === 2 && rest[0] === "lessons") return { courseId, section: "script", lessonId: decodeURIComponentSafe(segments[4]) };
  return null;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The stage that most needs the student's attention next, derived purely from the same stage states the workspace already
 * computes (moved unchanged from the former CourseDetailPage; it never returns "script").
 */
export function computeDefaultStage(course: CourseDetail, stages: StageInfo[]): StageKey {
  const get = (key: StageKey) => stages.find((s) => s.key === key)!;

  if (!course.intakeCompletedAt) return "setup";
  if (get("brief").state !== "done") return "brief";
  if (get("strategy").state !== "done") return "strategy";
  if (get("outline").state !== "not_started") return "outline";

  const order: StageKey[] = ["outline", "strategy", "research", "brief", "setup"];
  for (const key of order) {
    if (get(key).state !== "not_started") return key;
  }
  return "setup";
}

/**
 * Target of the Overview's Continue action: `computeDefaultStage`, except that an outline which is already script-ready
 * (approved or waived, i.e. the outline stage is "done") continues into Lessons, the only stage that still has work to do.
 * Uses stage states only; it adds no workflow state.
 */
export function computeContinueStage(course: CourseDetail, stages: StageInfo[]): StageKey {
  const stage = computeDefaultStage(course, stages);
  if (stage === "outline" && stages.find((s) => s.key === "outline")?.state === "done") return "script";
  return stage;
}
