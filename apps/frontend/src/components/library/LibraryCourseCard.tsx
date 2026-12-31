import { Link } from "react-router-dom";
import type { CourseSummary } from "@ai-course-builder/shared";
import { Badge } from "@/components/ui/badge";
import { IconArrowRight, IconLayers } from "@/components/icons";
import { cn } from "@/lib/utils";
import {
  COVER_VARIANTS,
  coverVariant,
  formatDate,
  intakeLabel,
  libraryCourseLabel,
  STATUS_LABEL,
  STATUS_VARIANT,
} from "./libraryData";

/**
 * Decorative cover: a stable gradient (chosen from the course id, never from the title) and a faint Lucide mark.
 * Pure CSS, no image request, hidden from assistive technology and from pointer/keyboard interaction.
 * Archived courses are muted so they read as set aside.
 */
function CourseCover({ id, archived }: { id: string; archived: boolean }) {
  const variant = coverVariant(id);
  return (
    <div
      aria-hidden="true"
      data-testid="course-cover"
      data-cover={variant}
      className={cn(
        "pointer-events-none relative h-24 shrink-0 overflow-hidden bg-gradient-to-br",
        COVER_VARIANTS[variant],
        archived && "opacity-60 saturate-50",
      )}
    >
      <IconLayers className="absolute -bottom-4 right-4 h-24 w-24 text-primary/20" />
    </div>
  );
}

/**
 * Library course card. The whole card is ONE link (no nested interactive controls, no competing targets) to the
 * existing course detail route. Everything shown is real course data: no progress, lesson counts, stages or
 * categories are invented, and the course id is only used in the href.
 */
export function LibraryCourseCard({ course, showCreated }: { course: CourseSummary; showCreated: boolean }) {
  const updated = formatDate("Updated", course.updatedAt);
  const created = showCreated ? formatDate("Created", course.createdAt) : "";
  const archived = course.status === "archived";
  return (
    <Link
      to={`/app/courses/${course.id}`}
      aria-label={libraryCourseLabel(course)}
      className="group flex h-full min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-sm transition duration-base ease-standard hover:-translate-y-0.5 hover:border-border-strong hover:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none motion-reduce:hover:translate-y-0"
    >
      <CourseCover id={course.id} archived={archived} />
      <div className="flex min-w-0 flex-1 flex-col gap-3 p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={STATUS_VARIANT[course.status]}>{STATUS_LABEL[course.status]}</Badge>
        </div>
        <h3 className="text-lg font-semibold leading-snug [overflow-wrap:anywhere]">{course.title}</h3>
        {course.description && (
          <p className="line-clamp-2 text-[15px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            {course.description}
          </p>
        )}
        <div className="mt-auto flex flex-col gap-1 border-t border-border/60 pt-3 text-[13px] text-muted-foreground">
          <p className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span>{intakeLabel(course)}</span>
            {updated && <span>{updated}</span>}
          </p>
          {created && <p>{created}</p>}
        </div>
        <span
          aria-hidden="true"
          className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-primary"
        >
          Open course
          <IconArrowRight className="h-4 w-4 transition-transform duration-base ease-standard group-hover:translate-x-0.5 motion-reduce:transition-none motion-reduce:group-hover:translate-x-0" />
        </span>
      </div>
    </Link>
  );
}
