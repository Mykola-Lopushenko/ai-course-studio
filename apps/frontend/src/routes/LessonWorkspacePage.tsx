import { Link, useNavigate, useParams } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { CourseLoadError } from "@/components/feedback/CourseLoadError";
import { IconArrowRight } from "@/components/icons";
import { useCourse } from "@/hooks/useCourses";
import { useCurrentOutlineVersion } from "@/hooks/useOutline";
import { LessonScriptPanel } from "@/components/workspace/LessonScriptPanel";
import { LessonSlideDeckPanel } from "@/components/workspace/LessonSlideDeckPanel";
import { LessonSlidePlanV2Panel } from "@/components/workspace/LessonSlidePlanV2Panel";
import { LessonAudioPanel } from "@/components/workspace/LessonAudioPanel";
import { flattenLessons } from "@/lib/outline-lessons";

function BlockedState({
  courseId,
  title,
  description,
}: {
  courseId: string;
  title: string;
  description: string;
}) {
  return (
    <Card className="mx-auto w-full max-w-2xl">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <Link to={`/app/courses/${courseId}`}>
          <Button variant="outline">Back to course workspace</Button>
        </Link>
      </CardContent>
    </Card>
  );
}

export function LessonWorkspacePage() {
  const { courseId, lessonId } = useParams<{ courseId: string; lessonId: string }>();
  const navigate = useNavigate();
  const {
    data: courseData,
    isLoading: isCourseLoading,
    isError: isCourseError,
    error: courseError,
    refetch: refetchCourse,
    isFetching: isCourseFetching,
  } = useCourse(courseId);
  const { data: outlineData, isLoading: isOutlineLoading, isError: isOutlineError } = useCurrentOutlineVersion(
    courseId ?? "",
  );

  if (!courseId || !lessonId) {
    return <p className="text-sm text-danger">Missing course or lesson id.</p>;
  }

  if (isCourseLoading || isOutlineLoading) {
    return (
      <div className="flex w-full flex-col gap-6">
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (isCourseError || !courseData) {
    return <CourseLoadError error={courseError} onRetry={() => void refetchCourse()} retrying={isCourseFetching} />;
  }
  if (isOutlineError) {
    return <p className="text-sm text-danger">Could not load this course's outline.</p>;
  }

  const course = courseData.course;
  const outline = outlineData?.outline ?? null;

  if (!outline) {
    return (
      <BlockedState
        courseId={courseId}
        title="No outline yet"
        description="Generate and approve an outline for this course before working on lesson scripts and slides."
      />
    );
  }

  const outlineReady = outline.status === "approved" || outline.status === "waived";
  if (!outlineReady) {
    return (
      <BlockedState
        courseId={courseId}
        title="Approve the outline first"
        description="This lesson's script can't be generated until the course outline is approved (or its staleness is waived)."
      />
    );
  }

  const flatLessons = flattenLessons(outline);
  const currentIndex = flatLessons.findIndex((f) => f.lesson.id === lessonId);

  if (currentIndex === -1) {
    return (
      <BlockedState
        courseId={courseId}
        title="Lesson not found"
        description="This lesson doesn't exist in the course's current outline. It may have been removed by a newer outline version."
      />
    );
  }

  const current = flatLessons[currentIndex];
  const previous = flatLessons[currentIndex - 1];
  const next = flatLessons[currentIndex + 1];

  return (
    <div className="flex w-full flex-col gap-6">
      <div className="rounded-2xl border border-border bg-surface p-6">
        <nav className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
          <Link to={`/app/courses/${courseId}`} className="hover:text-foreground hover:underline">
            {course.title}
          </Link>
          <IconArrowRight className="h-3.5 w-3.5" />
          <span>{current.module.title}</span>
          <IconArrowRight className="h-3.5 w-3.5" />
          <span className="font-medium text-foreground">{current.lesson.title}</span>
        </nav>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{current.lesson.title}</h1>
            {/*
             * Lesson numbering fix (Task: Lesson Script Workspace UX):
             * course-level Scripts/Outline use the module-scoped "N.M" form
             * (e.g. "1.1", "1.2", "2.1" - see ScriptsPanel/OutlineVersionPanel),
             * but this header previously showed only the global flat index
             * ("Lesson 1 of 30"), which didn't match. Now leads with the
             * module-scoped number + duration (the preferred presentation),
             * and keeps the global position as a light trailing detail in
             * the same muted line rather than dropping it - still a single
             * text node (no extra element), so it stays easy to query and
             * can't be mistaken for two separate pieces of metadata.
             */}
            <p className="mt-1 text-sm text-muted-foreground">
              Lesson {current.moduleNumber}.{current.lessonNumberInModule}
              {current.lesson.duration != null && ` · ${current.lesson.duration} min`}
              {` · ${currentIndex + 1} of ${flatLessons.length}`}
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              variant="outline"
              disabled={!previous}
              onClick={() => previous && navigate(`/app/courses/${courseId}/lessons/${previous.lesson.id}`)}
            >
              Previous lesson
            </Button>
            <Button
              variant="outline"
              disabled={!next}
              onClick={() => next && navigate(`/app/courses/${courseId}/lessons/${next.lesson.id}`)}
            >
              Next lesson
            </Button>
          </div>
        </div>
        {current.lesson.objective && (
          <p className="mt-3 text-sm text-muted-foreground">{current.lesson.objective}</p>
        )}
      </div>

      {/*
       * UX-3C.5A.5A (G5): this route element is the same instance for every :lessonId, so without a key the panels'
       * local state (an open script editor and its draft, a generation job being followed, dialogs) would carry over
       * from one lesson to the next. The key makes each panel's state belong to exactly one lesson. Leaving a lesson
       * with an unsaved script edit is held by the navigation guard first, and accepted generation jobs are
       * server-owned, so remounting never alters them.
       */}
      <LessonScriptPanel key={`script-${lessonId}`} courseId={courseId} lessonId={lessonId} />
      <LessonSlideDeckPanel key={`deck-${lessonId}`} courseId={courseId} lessonId={lessonId} />
      <LessonSlidePlanV2Panel key={`plan-${lessonId}`} courseId={courseId} lessonId={lessonId} />
      <LessonAudioPanel key={`audio-${lessonId}`} courseId={courseId} lessonId={lessonId} />
    </div>
  );
}
