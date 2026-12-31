import { useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { CourseIntakeWizard } from "@/components/CourseIntakeWizard";
import { CompletedIntakeBlocked } from "@/components/intake/CompletedIntakeBlocked";
import { resolveCompletedEditSession } from "@/components/intake/completedIntakeModel";
import { Skeleton } from "@/components/ui/skeleton";
import { CourseLoadError } from "@/components/feedback/CourseLoadError";
import { useCourse } from "@/hooks/useCourses";

/**
 * One wizard, two entry points: continuing an incomplete intake and editing a completed course's brief fields both land
 * here.
 *
 * Editing a completed course (UX-3C.5A.5B) is revision-checked, so the editor opens only on FRESH data: while the course is
 * being refreshed on entry it shows a skeleton, and a refresh that fails fails closed. Once the editor is open, later
 * refetches never replace it (it is frozen at mount); only the explicit "Reload latest" remounts it with a newer course.
 * Archived courses and unreadable intake data get a safe notice instead of an editor.
 */
export function CourseIntakeWizardPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, refetch, isFetching } = useCourse(id);
  const [editSession, setEditSession] = useState(0);
  const editorOpened = useRef(false);

  // Shaped like the page it stands in for (header, step rail, panel), so nothing jumps when the editor arrives.
  const skeleton = (
    <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-8 lg:gap-10">
      <div className="flex flex-col gap-3">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-10 w-3/4 max-w-lg sm:h-12" />
      </div>
      <div className="grid grid-cols-1 rounded-3xl border border-border bg-surface shadow-raised lg:grid-cols-[272px_minmax(0,1fr)]">
        <div className="flex flex-col gap-3 rounded-t-3xl border-b border-border bg-muted/40 px-5 py-4 lg:rounded-l-3xl lg:rounded-tr-none lg:border-b-0 lg:border-r lg:px-6 lg:py-6">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="hidden h-10 w-full lg:block" />
          <Skeleton className="hidden h-10 w-full lg:block" />
          <Skeleton className="hidden h-10 w-full lg:block" />
          <Skeleton className="hidden h-10 w-full lg:block" />
        </div>
        <div className="flex min-w-0 flex-col gap-6 px-5 py-7 sm:px-10 sm:py-10">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-8 w-56" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      </div>
    </div>
  );

  if (isLoading) return skeleton;

  // Only a missing course is an error. A refresh starts after every save, and one that fails must not replace a wizard that
  // is holding answers the user has not saved yet.
  if (!data) {
    return <CourseLoadError error={error} onRetry={() => void refetch()} retrying={isFetching} />;
  }

  const course = data.course;
  if (course.intakeCompletedAt) {
    if (!editorOpened.current) {
      // Entering the editor: cached data may predate a change elsewhere, so wait for the refresh, and fail closed if it fails.
      if (isFetching) return skeleton;
      if (error) return <CourseLoadError error={error} onRetry={() => void refetch()} retrying={isFetching} />;
    }
    const session = resolveCompletedEditSession(course);
    if (session.status !== "ready") {
      return <CompletedIntakeBlocked session={session} courseId={course.id} onRetry={() => void refetch()} retrying={isFetching} />;
    }
    editorOpened.current = true;
    return (
      <CourseIntakeWizard
        key={`${course.id}:${editSession}`}
        course={course}
        onReloadLatest={async () => {
          const result = await refetch();
          if (result.isError || !result.data) return false;
          setEditSession((value) => value + 1);
          return true;
        }}
      />
    );
  }

  // One wizard per course: its form state is read from the course once, so a different course must start a fresh one.
  return <CourseIntakeWizard key={course.id} course={course} />;
}
