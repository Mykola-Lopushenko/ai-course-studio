import type { ComponentType } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  IconAlertTriangle,
  IconArrowRight,
  IconCheckCircle,
  IconFileText,
  IconLayers,
  IconLayout,
  IconListNumbered,
  IconSearch,
  IconSliders,
  IconSparkles,
  type IconProps,
} from "@/components/icons";
import { useCourse } from "@/hooks/useCourses";
import { useWorkspaceStages, type StageInfo, type StageState } from "@/components/workspace/StageProgress";
import { cn } from "@/lib/utils";
import { coursePath, matchCourseRoute, SECTION_LABEL, STUDIO_SECTIONS, type StudioSection } from "@/lib/courseStages";
import type { CourseDetail } from "@ai-course-builder/shared";

const SECTION_ICON: Record<StudioSection, ComponentType<IconProps>> = {
  overview: IconLayout,
  setup: IconSliders,
  brief: IconFileText,
  research: IconSearch,
  strategy: IconSparkles,
  outline: IconListNumbered,
  script: IconLayers,
};

type StatusMap = Partial<Record<StudioSection, StageInfo>>;

/** A state marker that never relies on colour alone: an icon or a numbered ring, plus the status text beside it. */
function StateMarker({ state, unavailable }: { state: StageState; unavailable?: boolean }) {
  if (unavailable) return <IconAlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />;
  if (state === "done") return <IconCheckCircle aria-hidden="true" className="h-4 w-4 shrink-0 text-success" />;
  if (state === "attention") return <IconAlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0 text-warning" />;
  return (
    <span
      aria-hidden="true"
      className={cn("h-3 w-3 shrink-0 rounded-full border-2", state === "active" ? "border-primary bg-primary/30" : "border-muted-foreground/60")}
    />
  );
}

function StudioNavItem({
  courseId,
  section,
  status,
  collapsed,
  onNavigate,
}: {
  courseId: string;
  section: StudioSection;
  status?: StageInfo;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const { pathname } = useLocation();
  // Selection is derived from the URL only: there is no separate selected-stage state.
  const active = matchCourseRoute(pathname)?.section === section;
  const Icon = SECTION_ICON[section];
  const label = SECTION_LABEL[section];
  // UX-3C.5A.6: the advisory Brief-freshness label rides beside the status; it never replaces it or changes the link.
  const advisory = status?.advisory ?? null;
  const accessibleName = status ? `${label}: ${status.compactStatus}${advisory ? `, ${advisory.toLowerCase()}` : ""}` : label;
  return (
    <Link
      to={coursePath(courseId, section)}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      aria-label={collapsed ? accessibleName : undefined}
      title={collapsed ? accessibleName : undefined}
      className={cn(
        "group relative flex min-h-12 items-center gap-3 rounded-lg px-3 py-2 text-[15px] font-medium",
        "transition-colors duration-fast",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
        collapsed && "justify-center px-0",
        active ? "bg-selected text-selected-foreground" : "text-foreground-secondary hover:bg-interactive hover:text-foreground",
      )}
    >
      {active && <span aria-hidden="true" className="absolute inset-y-2.5 left-0 w-1 rounded-r-full bg-primary" />}
      <Icon aria-hidden="true" className="h-5 w-5 shrink-0" />
      {!collapsed && (
        <>
          <span className="min-w-0 flex-1">
            <span className="block">{label}</span>
            {status && <span className="block text-[13px] font-normal text-muted-foreground">{status.compactStatus}</span>}
            {advisory && (
              <span data-testid={`nav-advisory-${section}`} className="block text-[12px] font-medium text-warning">
                {advisory}
              </span>
            )}
          </span>
          {status && <StateMarker state={status.state} unavailable={status.unavailable} />}
        </>
      )}
    </Link>
  );
}

function StudioNavBody({
  courseId,
  title,
  statuses,
  collapsed,
  onNavigate,
}: {
  courseId: string;
  title: string | null;
  statuses: StatusMap;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        <Link
          to="/app/courses"
          onClick={onNavigate}
          aria-label={collapsed ? "Back to all courses" : undefined}
          title={collapsed ? "Back to all courses" : undefined}
          className={cn(
            "flex h-11 items-center gap-2 rounded-lg px-3 text-[15px] font-medium text-foreground-secondary transition-colors duration-fast hover:bg-interactive hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
            collapsed && "justify-center px-0",
          )}
        >
          <IconArrowRight aria-hidden="true" className="h-5 w-5 shrink-0 rotate-180" />
          {!collapsed && <span>Back to all courses</span>}
        </Link>
        {!collapsed && (
          <div className="px-3">
            <p className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Course</p>
            {/* The full title: it wraps instead of truncating. */}
            <p className="mt-1 break-words text-[18px] font-semibold leading-snug">{title ?? "Loading course…"}</p>
          </div>
        )}
      </div>
      <nav aria-label="Course stages">
        <ul className="flex flex-col gap-1">
          {STUDIO_SECTIONS.map((section) => (
            <li key={section}>
              <StudioNavItem courseId={courseId} section={section} status={statuses[section]} collapsed={collapsed} onNavigate={onNavigate} />
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

function LoadedStudioNav({ course, collapsed, onNavigate }: { course: CourseDetail; collapsed: boolean; onNavigate?: () => void }) {
  // The same hook (and query keys) the stage pages use: statuses are persisted backend data, never a second workflow state.
  const { stages } = useWorkspaceStages(course);
  const statuses: StatusMap = {};
  for (const stage of stages) statuses[stage.key] = stage;
  return <StudioNavBody courseId={course.id} title={course.title} statuses={statuses} collapsed={collapsed} onNavigate={onNavigate} />;
}

/**
 * Contextual course navigation (UX-3B.3): back link, course identity and the Overview + stage links with their existing
 * states. Rendered by the shell (so it survives stage navigation) in the persistent sidebar and inside the one drawer.
 */
export function CourseStudioNav({ courseId, collapsed = false, onNavigate }: { courseId: string; collapsed?: boolean; onNavigate?: () => void }) {
  const { data } = useCourse(courseId);
  const course = data?.course;
  // Until the course has loaded (or when it could not be loaded) the links still work; only the status text is missing.
  if (!course) return <StudioNavBody courseId={courseId} title={null} statuses={{}} collapsed={collapsed} onNavigate={onNavigate} />;
  return <LoadedStudioNav course={course} collapsed={collapsed} onNavigate={onNavigate} />;
}

/** Header context for a course route: the page name, with the full course title beside it where there is room. */
export function CourseHeaderContext({ courseId, section }: { courseId: string; section: StudioSection }) {
  const { data } = useCourse(courseId);
  const title = data?.course?.title;
  return (
    <p className="flex min-w-0 items-baseline gap-2 text-base font-medium" data-testid="studio-header-context">
      <span className="min-w-0 truncate">{SECTION_LABEL[section]}</span>
      {title && (
        <span className="hidden min-w-0 truncate text-[15px] font-normal text-muted-foreground md:inline" title={title}>
          {title}
        </span>
      )}
    </p>
  );
}
