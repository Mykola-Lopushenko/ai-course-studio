import { useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { BriefFreshnessNotice } from "@/components/workspace/BriefFreshnessNotice";
import { describeBriefFreshness } from "@/lib/canonicalBriefFreshness";
import { INTAKE_SAVE_MESSAGE, intakeSaveOutcomeFromState } from "@/components/intake/completedIntakeModel";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { IconArrowRight } from "@/components/icons";
import { CourseActionsMenu } from "@/components/studio/CourseActionsMenu";
import { CourseMetaList, courseMetadata } from "@/components/studio/CourseMeta";
import { AttentionRegion, BriefPreview, CourseJourney } from "@/components/studio/CourseJourney";
import { useArchiveCourse, useDeleteCourse, useRestoreCourse } from "@/hooks/useCourses";
import { useCurrentOutlineVersion } from "@/hooks/useOutline";
import { useCurrentScriptsForLessons } from "@/hooks/useScripts";
import { useWorkspaceStages } from "@/components/workspace/StageProgress";
import { CONTINUE_PARAM, coursePath, computeContinueStage, SECTION_LABEL } from "@/lib/courseStages";
import { groupLessonsByModule } from "@/lib/outline-lessons";
import { cn } from "@/lib/utils";
import { LESSONS_MODULE_PARAM } from "./course/CourseLessonsPage";
import { useCourseStudio } from "./course/CourseStudioLayout";
import type { CourseDetail } from "@ai-course-builder/shared";

const STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  in_progress: "In progress",
  completed: "Completed",
  archived: "Archived",
};

/** One fact of the course's facts strip: a quiet label over a value. No box - the strip is divided by hairlines, so the Overview no longer reads as a dashboard of tiles. */
function StatTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 py-3 sm:px-5 sm:first:pl-0">
      <dt className="text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold leading-tight tabular-nums">{value}</dd>
      {hint && <p className="text-[13px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * `/app/courses/:id` - the Course Overview (UX-3B.3). Everything shown is existing authoritative data: the course record,
 * the current outline and, only once scripts are unlocked, the real script statuses. No completion percentage, production
 * progress or video readiness is shown because none exists in the data.
 */
export function CourseDetailPage() {
  const { course } = useCourseStudio();
  const [params] = useSearchParams();
  // Only the explicit `?continue=1` entry (the Dashboard's Continue course link) skips the Overview.
  if (params.get(CONTINUE_PARAM) === "1") return <ContinueRedirect course={course} />;
  return <CourseOverview course={course} />;
}

/**
 * Resolves `?continue=1` with the same `computeContinueStage` the Overview's Continue button uses, once the stage queries have
 * settled, and REPLACES the entry so Back returns to where the user came from rather than bouncing through this URL. It reads
 * only the four stage queries (no scripts, no writes).
 */
function ContinueRedirect({ course }: { course: CourseDetail }) {
  const { stages, isLoading, isUnavailable } = useWorkspaceStages(course);
  if (isLoading) {
    return (
      <div role="status" aria-label="Opening your course" className="flex w-full flex-col gap-6">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  // UX-3C.5A.5A: with any stage status unavailable the next stage cannot be determined, and a failed read must never be
  // treated as "not started". The Overview is the safe landing: it drops the ?continue parameter (no loop) and says
  // that the stage information could not be loaded.
  if (isUnavailable) return <Navigate to={coursePath(course.id, "overview")} replace />;
  return <Navigate to={coursePath(course.id, computeContinueStage(course, stages))} replace />;
}

function CourseOverview({ course }: { course: CourseDetail }) {
  const navigate = useNavigate();
  const archiveCourse = useArchiveCourse(course.id);
  const restoreCourse = useRestoreCourse(course.id);
  const deleteCourse = useDeleteCourse(course.id);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const { stages, isLoading: stagesLoading, isUnavailable: stagesUnavailable, retry: retryStages, isRetrying, freshness } = useWorkspaceStages(course);
  const outlineQuery = useCurrentOutlineVersion(course.id);
  const outline = outlineQuery.data?.outline ?? null;
  const groups = outline ? groupLessonsByModule(outline) : [];
  const lessonIds = groups.flatMap((group) => group.lessons.map((lesson) => lesson.id));
  const lessonCount = lessonIds.length;

  // Scripts are readable once the outline stage is "done" (approved or waived) - the same rule the Lessons page applies.
  const scriptsReady = stages.find((stage) => stage.key === "outline")?.state === "done";
  const scriptQueries = useCurrentScriptsForLessons(course.id, scriptsReady ? lessonIds : []);
  const scriptsSettled = scriptsReady && scriptQueries.every((query) => !query.isLoading);
  const approvedByLesson = new Map<string, boolean>();
  lessonIds.forEach((lessonId, index) => {
    if (scriptsReady) approvedByLesson.set(lessonId, scriptQueries[index]?.data?.script?.status === "approved");
  });
  const approvedTotal = [...approvedByLesson.values()].filter(Boolean).length;

  const continueStage = computeContinueStage(course, stages);
  const metadata = courseMetadata(course);
  const hasOutline = outline !== null && groups.length > 0;

  const saveOutcome = intakeSaveOutcomeFromState(useLocation().state);
  const freshnessView = describeBriefFreshness(freshness, { archived: course.status === "archived", canRerun: false });

  return (
    <div className="flex w-full flex-col gap-8">
      {saveOutcome && (
        <p role="status" className="rounded-md border border-border bg-surface px-4 py-3 text-[15px] text-foreground">
          {INTAKE_SAVE_MESSAGE[saveOutcome]}
        </p>
      )}
      <BriefFreshnessNotice view={freshnessView} courseId={course.id} compact refresh={freshness.refresh} />
      <section aria-labelledby="course-title" className="border-b border-border pb-8">
        <Link
          to="/app/courses"
          className="mb-6 inline-flex h-11 items-center gap-2 rounded-lg pr-3 text-[15px] font-medium text-foreground-secondary transition-colors duration-fast hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        >
          <IconArrowRight aria-hidden="true" className="h-5 w-5 rotate-180" />
          Back to all courses
        </Link>
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs font-medium uppercase tracking-[0.14em] text-muted-foreground">Course</p>
            <Badge variant={course.status === "completed" ? "success" : "muted"} className="text-[13px]">
              {STATUS_LABEL[course.status] ?? course.status.replace("_", " ")}
            </Badge>
          </div>
          <h1 id="course-title" className="max-w-4xl break-words text-[clamp(2rem,5vw,3.25rem)] font-semibold leading-[1.08] tracking-tight">
            {course.title}
          </h1>
          {course.description && (
            <p className="line-clamp-3 max-w-prose text-lg leading-relaxed text-foreground-secondary">{course.description}</p>
          )}
          <CourseMetaList items={metadata} />
        </div>
        <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
          {stagesLoading ? (
            <Button size="lg" disabled loading className="w-full sm:w-auto">
              Loading…
            </Button>
          ) : stagesUnavailable ? (
            // The next stage cannot be derived from data that failed to load; never guess it.
            <div role="alert" className="flex flex-wrap items-center gap-3">
              <p className="text-sm text-muted-foreground">Some stage statuses could not be loaded, so the next step is unknown.</p>
              <Button variant="outline" loading={isRetrying} onClick={retryStages}>
                Try again
              </Button>
            </div>
          ) : (
            <Link
              to={coursePath(course.id, continueStage)}
              className={cn(buttonVariants({ size: "lg" }), "w-full gap-2 sm:w-auto")}
            >
              Continue to {SECTION_LABEL[continueStage]}
              <IconArrowRight aria-hidden="true" className="h-5 w-5" />
            </Link>
          )}
          <CourseActionsMenu
            course={course}
            onArchive={() => archiveCourse.mutate()}
            onRestore={() => restoreCourse.mutate()}
            onRequestDelete={() => setConfirmDelete(true)}
          />
        </div>
      </section>

      {!stagesLoading && (
        <div className="grid grid-cols-1 gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="flex min-w-0 flex-col gap-8">
            <AttentionRegion course={course} stages={stages} />
            <CourseJourney course={course} stages={stages} />
          </div>
          <BriefPreview course={course} />
        </div>
      )}

      <section aria-label="Course statistics">
        <dl className="grid grid-cols-2 divide-border border-y border-border sm:divide-x lg:grid-cols-4">
          <StatTile label="Modules" value={hasOutline ? String(groups.length) : "—"} />
          <StatTile label="Lessons" value={hasOutline ? String(lessonCount) : "—"} />
          <StatTile
            label="Target duration"
            value={course.estimatedLengthHours ? `${course.estimatedLengthHours} h` : "Not set"}
            hint="Planned length, not generated media"
          />
          <StatTile
            label="Approved scripts"
            value={scriptsReady && hasOutline ? (scriptsSettled ? `${approvedTotal} / ${lessonCount}` : "…") : "—"}
            hint={scriptsReady ? undefined : "Available once the outline is approved"}
          />
        </dl>
      </section>

      <section aria-labelledby="structure-heading" className="flex flex-col gap-4">
        <h2 id="structure-heading" className="text-[22px] font-semibold tracking-tight">
          Course structure
        </h2>
        {outlineQuery.isLoading ? (
          <Skeleton className="h-40 w-full" />
        ) : outlineQuery.isError && !outline ? (
          // A failed read is not "no outline": say so instead of presenting an empty course.
          <p role="alert" className="text-sm text-danger">
            Could not load the course structure.
          </p>
        ) : !hasOutline ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-[18px]">{outline ? "The outline has no modules yet" : "No outline yet"}</CardTitle>
              <CardDescription className="text-[15px]">
                {course.intakeCompletedAt
                  ? "Modules and lessons appear here once an outline has been generated."
                  : "Finish the intake questionnaire to start building the course."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Link to={coursePath(course.id, course.intakeCompletedAt ? "outline" : "setup")}>
                <Button variant="outline">{course.intakeCompletedAt ? "Go to Outline" : "Go to Setup"}</Button>
              </Link>
            </CardContent>
          </Card>
        ) : (
          <ul className="flex flex-col divide-y divide-border border-y border-border">
            {groups.map((group, index) => {
              const approvedInModule = group.lessons.filter((lesson) => approvedByLesson.get(lesson.id)).length;
              const target = scriptsReady
                ? `${coursePath(course.id, "script")}?${LESSONS_MODULE_PARAM}=${encodeURIComponent(group.module.id)}`
                : coursePath(course.id, "outline");
              const title = group.module.title || `Module ${index + 1}`;
              return (
                <li key={group.module.id} className="flex">
                  <article className="grid w-full grid-cols-1 items-center gap-x-8 gap-y-3 py-5 sm:grid-cols-[minmax(0,1fr)_auto]">
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <p className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Module {index + 1}</p>
                      <h3 className="break-words text-[18px] font-semibold leading-snug lg:text-[20px]">{title}</h3>
                      <div className="flex flex-wrap items-center gap-2 text-[14px] text-muted-foreground">
                      <span>
                        {group.lessons.length} {group.lessons.length === 1 ? "lesson" : "lessons"}
                      </span>
                      {scriptsReady && scriptsSettled && group.lessons.length > 0 && (
                        <span>
                          · {approvedInModule} / {group.lessons.length} scripts approved
                        </span>
                      )}
                      {group.module.reviewStatus === "approved" && (
                        <Badge variant="success" className="text-[13px]">
                          Module approved
                        </Badge>
                      )}
                      </div>
                    </div>
                    <Link
                      to={target}
                      aria-label={`${scriptsReady ? "View lessons in" : "Review in outline:"} module ${index + 1}: ${title}`}
                      className={cn(buttonVariants({ variant: "outline" }), "w-full justify-between sm:w-auto")}
                    >
                      {scriptsReady ? "View lessons" : "Review in outline"}
                      <IconArrowRight aria-hidden="true" className="h-4 w-4" />
                    </Link>
                  </article>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <AlertDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this course?"
        description="This permanently deletes the course and its intake data. This cannot be undone."
        confirmLabel="Delete"
        destructive
        isConfirming={deleteCourse.isPending}
        onConfirm={async () => {
          await deleteCourse.mutateAsync();
          navigate("/app/courses");
        }}
      />
    </div>
  );
}
