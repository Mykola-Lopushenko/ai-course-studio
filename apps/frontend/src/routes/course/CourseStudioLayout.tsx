import { Outlet, useOutletContext, useParams } from "react-router-dom";
import { Skeleton } from "@/components/ui/skeleton";
import { CourseLoadError } from "@/components/feedback/CourseLoadError";
import { useCourse } from "@/hooks/useCourses";
import type { CourseDetail } from "@ai-course-builder/shared";

export interface CourseStudioContext {
  course: CourseDetail;
}

/** The loaded course for the current studio page (provided by `CourseStudioLayout`). */
export function useCourseStudio(): CourseStudioContext {
  return useOutletContext<CourseStudioContext>();
}

/**
 * Layout route of `/app/courses/:id/*` (UX-3B.3). It owns only what every studio page shares: loading the course and the
 * existing loading / error / not-found presentation. The navigation itself lives in the application shell (so it survives
 * stage changes), and the selected page is the URL, never component state.
 */
export function CourseStudioLayout() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, isError, error, refetch, isFetching } = useCourse(id);

  if (isLoading) {
    return (
      <div className="flex w-full flex-col gap-6">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (isError || !data) {
    return <CourseLoadError error={error} onRetry={() => void refetch()} retrying={isFetching} />;
  }

  return <Outlet context={{ course: data.course } satisfies CourseStudioContext} />;
}
