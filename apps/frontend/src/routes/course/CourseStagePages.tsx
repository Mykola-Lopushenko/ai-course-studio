import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SetupTabs } from "@/components/setup/SetupTabs";
import { CanonicalBriefPanel } from "@/components/workspace/CanonicalBriefPanel";
import { ResearchPanel } from "@/components/workspace/ResearchPanel";
import { StrategyPanel } from "@/components/workspace/StrategyPanel";
import { OutlineVersionPanel } from "@/components/workspace/OutlineVersionPanel";
import { useCourseStudio } from "./CourseStudioLayout";
import type { CourseDetail } from "@ai-course-builder/shared";

/** The page heading of a stage page: the page's single `h1` and the route-focus target. */
export function StagePageHeading({ children }: { children: ReactNode }) {
  return <h1 className="text-[26px] font-semibold leading-tight tracking-tight lg:text-[28px]">{children}</h1>;
}

/** Existing prerequisite card, unchanged: Brief, Research, Strategy and Outline stay locked until intake is complete. */
export function IntakeRequiredCard({ course }: { course: CourseDetail }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Finish intake to unlock production</CardTitle>
        <CardDescription>
          Complete the intake questionnaire before starting the Brief, Research, and Strategy stages.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Link to={`/app/courses/${course.id}/intake`}>
          <Button>Continue intake</Button>
        </Link>
      </CardContent>
    </Card>
  );
}

function StagePage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex w-full flex-col gap-6">
      <StagePageHeading>{title}</StagePageHeading>
      {children}
    </div>
  );
}

/** `/app/courses/:id/setup`: Course details + Sources & materials (see components/setup/SetupTabs.tsx). */
export function CourseSetupPage() {
  const { course } = useCourseStudio();
  return (
    <StagePage title="Setup">
      <SetupTabs course={course} />
    </StagePage>
  );
}

/** `/app/courses/:id/brief` */
export function CourseBriefPage() {
  const { course } = useCourseStudio();
  return (
    <StagePage title="Course brief">
      {course.intakeCompletedAt ? <CanonicalBriefPanel courseId={course.id} archived={course.status === "archived"} /> : <IntakeRequiredCard course={course} />}
    </StagePage>
  );
}

/** `/app/courses/:id/research` */
export function CourseResearchPage() {
  const { course } = useCourseStudio();
  return (
    <StagePage title="Research">
      {course.intakeCompletedAt ? <ResearchPanel courseId={course.id} /> : <IntakeRequiredCard course={course} />}
    </StagePage>
  );
}

/** `/app/courses/:id/strategy` */
export function CourseStrategyPage() {
  const { course } = useCourseStudio();
  return (
    <StagePage title="Strategy">
      {course.intakeCompletedAt ? <StrategyPanel courseId={course.id} /> : <IntakeRequiredCard course={course} />}
    </StagePage>
  );
}

/** `/app/courses/:id/outline` */
export function CourseOutlinePage() {
  const { course } = useCourseStudio();
  return (
    <StagePage title="Outline">
      {course.intakeCompletedAt ? <OutlineVersionPanel courseId={course.id} /> : <IntakeRequiredCard course={course} />}
    </StagePage>
  );
}
