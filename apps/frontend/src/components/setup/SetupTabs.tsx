import { Link } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { buttonVariants } from "@/components/ui/button";
import { IconAlertTriangle } from "@/components/icons";
import { CourseDetailsSummary } from "@/components/setup/CourseDetailsSummary";
import { LegacyReferences } from "@/components/setup/LegacyReferences";
import { SourcesPanel } from "@/components/workspace/SourcesPanel";
import { cn } from "@/lib/utils";
import type { CourseDetail } from "@ai-course-builder/shared";

const TRIGGER_CLASS =
  "flex min-h-11 flex-1 items-center justify-center border-b-2 border-transparent px-3 py-2 text-center text-[15px] font-medium leading-tight " +
  "text-muted-foreground transition-colors hover:text-foreground sm:flex-none sm:px-5 " +
  "aria-selected:border-primary aria-selected:text-foreground " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 rounded-t-md";

/** Shown instead of the Sources panel until intake is complete: it mounts nothing and requests nothing. */
function SourcesLocked({ courseId }: { courseId: string }) {
  return (
    <div className="flex flex-col items-start gap-4 rounded-lg border border-dashed border-border p-6">
      <IconAlertTriangle aria-hidden="true" className="h-6 w-6 text-muted-foreground" />
      <div className="flex flex-col gap-1.5">
        <h2 className="text-[22px] font-semibold leading-snug">Finish intake to add sources</h2>
        <p className="text-[16px] leading-relaxed text-foreground-secondary">
          Sources are used when the AI analyzes your brief, so they open up once your intake is complete.
        </p>
      </div>
      <Link to={`/app/courses/${courseId}/intake`} className={cn(buttonVariants({ variant: "outline" }), "w-full sm:w-auto")}>
        Continue intake
      </Link>
    </div>
  );
}

/**
 * The Setup page body: "Course details" (initial) and "Sources & materials".
 *
 * Both panels stay mounted once available (the inactive one is `hidden`), so switching tabs never remounts, refetches or
 * loses typed text. The Sources panel - and its request - exists only when intake is complete; before that the second tab
 * explains why it is unavailable. Switching tabs is purely a view change.
 */
export function SetupTabs({ course }: { course: CourseDetail }) {
  const intakeComplete = Boolean(course.intakeCompletedAt);
  return (
    <Tabs defaultValue="details" className="flex w-full max-w-4xl flex-col gap-6">
      <TabsList aria-label="Setup sections" className="flex border-b border-border">
        <TabsTrigger value="details" className={TRIGGER_CLASS}>
          Course details
        </TabsTrigger>
        <TabsTrigger value="sources" className={TRIGGER_CLASS}>
          Sources &amp; materials
        </TabsTrigger>
      </TabsList>
      <TabsContent value="details">
        <CourseDetailsSummary course={course} />
      </TabsContent>
      <TabsContent value="sources">
        {intakeComplete ? (
          <div className="flex flex-col gap-8">
            <SourcesPanel courseId={course.id} />
            <LegacyReferences course={course} />
          </div>
        ) : (
          <SourcesLocked courseId={course.id} />
        )}
      </TabsContent>
    </Tabs>
  );
}
