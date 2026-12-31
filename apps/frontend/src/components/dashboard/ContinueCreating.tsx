import { Link } from "react-router-dom";
import type { CourseSummary } from "@ai-course-builder/shared";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { IconArrowRight, IconLayers } from "@/components/icons";
import { cn } from "@/lib/utils";
import { continuePath } from "@/lib/courseStages";
import { formatUpdated, intakeLabel, STATUS_LABEL, STATUS_VARIANT } from "./dashboardData";

/** Most recently updated non-archived course, as one prominent card with a single "Continue course" link. */
export function ContinueCard({ course }: { course: CourseSummary }) {
  const updated = formatUpdated(course);
  return (
    <Card
      surface="raised"
      className="relative isolate overflow-hidden p-5 sm:p-6 lg:p-8"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-16 -top-16 -z-10 h-56 w-56 rounded-full bg-accent/10 blur-2xl sm:h-72 sm:w-72"
      />
      <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:gap-6">
        <span
          aria-hidden="true"
          className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-inset ring-primary/20 sm:h-16 sm:w-16"
        >
          <IconLayers className="h-7 w-7 sm:h-8 sm:w-8" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={STATUS_VARIANT[course.status]}>{STATUS_LABEL[course.status]}</Badge>
            <span className="text-[13px] text-muted-foreground">{intakeLabel(course)}</span>
          </div>
          <h3 className="mt-3 text-xl font-semibold leading-snug tracking-tight [overflow-wrap:anywhere] sm:text-2xl">
            {course.title}
          </h3>
          {course.description && (
            <p className="mt-2 line-clamp-3 max-w-prose text-[15px] leading-relaxed text-muted-foreground sm:text-base">
              {course.description}
            </p>
          )}
          {updated && <p className="mt-3 text-[13px] text-muted-foreground sm:text-sm">{updated}</p>}
          <Link
            to={continuePath(course.id)}
            aria-label={`Continue course: ${course.title}`}
            className={cn(buttonVariants({ size: "lg" }), "mt-5 w-full gap-2 sm:w-auto")}
          >
            Continue course
            <IconArrowRight aria-hidden="true" className="h-5 w-5" />
          </Link>
        </div>
      </div>
    </Card>
  );
}

const LIBRARY_LINK =
  "inline-flex min-h-11 items-center rounded-md text-[15px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

export function LibraryLink({ children = "View all courses" }: { children?: string }) {
  return (
    <Link to="/app/courses" className={LIBRARY_LINK}>
      {children}
    </Link>
  );
}

/** Verified-empty account: points at the real intake flow; the single create action stays in the hero. */
export function FirstCourseOnboarding() {
  const steps = ["Basics", "Audience & Goals", "Style & Constraints", "Research & Sources", "Review"];
  return (
    <Card className="border-dashed p-6 sm:p-8">
      <span aria-hidden="true" className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
        <IconLayers className="h-6 w-6" />
      </span>
      <h3 className="mt-4 text-xl font-semibold leading-snug">Start your first course</h3>
      <p className="mt-2 max-w-prose text-[15px] leading-relaxed text-muted-foreground sm:text-base">
        Use “Create new course” above. The intake wizard then guides you through five short steps:
      </p>
      <ol className="mt-4 flex flex-wrap gap-2">
        {steps.map((step, index) => (
          <li
            key={step}
            className="inline-flex items-center gap-2 rounded-full border border-border bg-interactive px-3 py-1.5 text-[13px] font-medium text-foreground-secondary sm:text-sm"
          >
            <span aria-hidden="true" className="tabular-nums text-muted-foreground">
              {index + 1}
            </span>
            {step}
          </li>
        ))}
      </ol>
    </Card>
  );
}

/** Only archived courses exist: distinct from a genuinely empty account, and archived courses stay reachable. */
export function ArchivedOnly({ archived }: { archived: number }) {
  return (
    <Card className="p-6 sm:p-8">
      <h3 className="text-xl font-semibold leading-snug">No active courses</h3>
      <p className="mt-2 max-w-prose text-[15px] leading-relaxed text-muted-foreground sm:text-base">
        {archived === 1
          ? "Your only course is archived. It is still available in the Course Library."
          : `All ${archived.toLocaleString()} of your courses are archived. They are still available in the Course Library.`}
      </p>
      <div className="mt-3">
        <LibraryLink>Open Course Library</LibraryLink>
      </div>
    </Card>
  );
}
