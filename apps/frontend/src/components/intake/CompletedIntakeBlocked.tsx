import { Link } from "react-router-dom";
import { IconAlertTriangle, IconArrowRight } from "@/components/icons";
import { Button, buttonVariants } from "@/components/ui/button";
import { coursePath } from "@/lib/courseStages";
import { cn } from "@/lib/utils";
import type { CompletedEditSession } from "./completedIntakeModel";

/**
 * Shown INSTEAD of the editor when a completed course cannot be edited safely (UX-3C.5A.5B): an archived course (restore it
 * from the existing Overview first) or intake data that is missing, unreadable or in an unknown state (fail closed). It makes
 * no request and shows no technical detail.
 */
export function CompletedIntakeBlocked({
  session,
  courseId,
  onRetry,
  retrying = false,
}: {
  session: Exclude<CompletedEditSession, { status: "ready" }>;
  courseId: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const archived = session.status === "archived";
  return (
    <div className="mx-auto flex w-full max-w-[720px] flex-col items-start gap-6 rounded-3xl border border-border bg-surface px-6 py-8 shadow-raised sm:px-10 sm:py-12">
      <span
        aria-hidden="true"
        className={cn("flex h-12 w-12 items-center justify-center rounded-2xl border border-border-control", archived ? "bg-primary/15 text-foreground-secondary" : "bg-warning/15 text-warning")}
      >
        <IconAlertTriangle className="h-5 w-5" />
      </span>
      <div className="flex flex-col gap-2">
        <h1 className="break-words text-[28px] font-semibold leading-[1.15] tracking-[-0.02em] sm:text-[34px]">
          {archived ? "Restore this course to edit it" : "These course details can't be edited right now"}
        </h1>
        <p role={archived ? undefined : "alert"} className="max-w-[60ch] text-[16px] leading-[1.7] text-foreground-secondary">
          {archived
            ? "Archived courses can't be edited. Restore this course from its Overview, then come back to change its details."
            : "We couldn't read this course's saved details safely, so nothing was changed. Try again, and contact support if it keeps happening."}
        </p>
      </div>
      <div className="flex flex-wrap gap-3 border-t border-border-subtle pt-6 w-full">
        {!archived && onRetry && (
          <Button variant="outline" loading={retrying} onClick={onRetry}>
            Try again
          </Button>
        )}
        <Link to={coursePath(courseId)} className={cn(buttonVariants({ variant: archived ? "default" : "outline" }))}>
          Go to course Overview
          <IconArrowRight aria-hidden="true" className="h-4 w-4" />
        </Link>
      </div>
    </div>
  );
}
