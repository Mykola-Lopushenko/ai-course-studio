import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ScriptsPanel } from "@/components/workspace/ScriptsPanel";
import { useWorkspaceStages } from "@/components/workspace/StageProgress";
import { coursePath } from "@/lib/courseStages";
import { IntakeRequiredCard, StagePageHeading } from "./CourseStagePages";
import { useCourseStudio } from "./CourseStudioLayout";

/** Query parameter that deep-links one module on the Lessons page (validated against the real outline by `ScriptsPanel`). */
export const LESSONS_MODULE_PARAM = "module";

/**
 * `/app/courses/:id/lessons` - the former Scripts stage on its own page. The unlock rule is unchanged: Lessons are available
 * once the outline stage is "done" (approved or waived) - the same stage state the sidebar and Overview use. Nothing here
 * generates anything: opening the page only reads existing script status.
 */
export function CourseLessonsPage() {
  const { course } = useCourseStudio();
  const [params] = useSearchParams();
  const { stages, isLoading, retry, isRetrying } = useWorkspaceStages(course);
  // Fail closed AND say why: when the outline status could not be loaded, approval is unknown - not missing.
  const outlineUnavailable = stages.find((stage) => stage.key === "outline")?.unavailable === true;
  const outlineApproved = stages.find((stage) => stage.key === "outline")?.state === "done";

  let body: ReactNode;
  if (!course.intakeCompletedAt) {
    body = <IntakeRequiredCard course={course} />;
  } else if (isLoading) {
    body = <Skeleton className="h-64 w-full" />;
  } else if (outlineUnavailable) {
    body = (
      <Card role="alert">
        <CardHeader>
          <CardTitle>Could not check the outline</CardTitle>
          <CardDescription>
            Lessons stay locked until the outline status can be loaded. Nothing has been changed.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" loading={isRetrying} onClick={retry}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  } else if (!outlineApproved) {
    body = (
      <Card>
        <CardHeader>
          <CardTitle>Approve the outline to unlock scripts</CardTitle>
          <CardDescription>
            Scripts are generated and reviewed one lesson at a time, once the course outline is approved (or its
            staleness is waived).
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Link to={coursePath(course.id, "outline")}>
            <Button variant="outline">Go to Outline</Button>
          </Link>
        </CardContent>
      </Card>
    );
  } else {
    body = <ScriptsPanel courseId={course.id} focusModuleId={params.get(LESSONS_MODULE_PARAM) ?? undefined} />;
  }

  return (
    <div className="flex w-full flex-col gap-6">
      <StagePageHeading>Lessons</StagePageHeading>
      {body}
    </div>
  );
}
