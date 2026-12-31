import { Link } from "react-router-dom";
import type { CourseSummary } from "@ai-course-builder/shared";
import { Badge } from "@/components/ui/badge";
import { courseLinkLabel, formatUpdated, intakeLabel, RESPONSIVE_CARD_GRID, STATUS_LABEL, STATUS_VARIANT } from "./dashboardData";

/**
 * Dashboard-specific course card (the shared CourseCard is untouched, so the
 * Course Library is unaffected). The whole card is one link, so there are no
 * nested interactive controls. Hover lift is plain CSS and is removed for
 * reduced motion.
 */
export function RecentCourseCard({ course }: { course: CourseSummary }) {
  const updated = formatUpdated(course);
  return (
    <Link
      to={`/app/courses/${course.id}`}
      aria-label={courseLinkLabel(course)}
      className="group flex h-full min-w-0 flex-col gap-3 rounded-lg border border-border bg-surface p-5 shadow-sm transition duration-base ease-standard hover:-translate-y-0.5 hover:border-border-strong hover:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none motion-reduce:hover:translate-y-0 sm:p-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={STATUS_VARIANT[course.status]}>{STATUS_LABEL[course.status]}</Badge>
      </div>
      <h3 className="text-lg font-semibold leading-snug [overflow-wrap:anywhere]">{course.title}</h3>
      {course.description && (
        <p className="line-clamp-2 text-[15px] leading-relaxed text-muted-foreground">{course.description}</p>
      )}
      <p className="mt-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border/60 pt-3 text-[13px] text-muted-foreground">
        <span>{intakeLabel(course)}</span>
        {updated && <span>{updated}</span>}
      </p>
    </Link>
  );
}

export function RecentCourseGrid({ courses }: { courses: CourseSummary[] }) {
  return (
    <ul className={RESPONSIVE_CARD_GRID}>
      {courses.map((course) => (
        <li key={course.id} className="min-w-0">
          <RecentCourseCard course={course} />
        </li>
      ))}
    </ul>
  );
}
