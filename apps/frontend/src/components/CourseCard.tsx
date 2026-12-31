import { Link } from "react-router-dom";
import { motion } from "motion/react";
import type { CourseSummary } from "@ai-course-builder/shared";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

const STATUS_LABEL: Record<CourseSummary["status"], string> = {
  draft: "Draft",
  in_progress: "In progress",
  completed: "Completed",
  archived: "Archived",
};

const STATUS_VARIANT: Record<CourseSummary["status"], "muted" | "default" | "success" | "warning"> = {
  draft: "muted",
  in_progress: "default",
  completed: "success",
  archived: "muted",
};

const STATUS_ACCENT: Record<CourseSummary["status"], string> = {
  draft: "bg-border",
  in_progress: "bg-primary",
  completed: "bg-success",
  archived: "bg-border",
};

export function CourseCard({ course, index = 0 }: { course: CourseSummary; index?: number }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, delay: Math.min(index, 8) * 0.03 }}
      whileHover={{ y: -2 }}
    >
      <Link to={`/app/courses/${course.id}`}>
        <Card className="relative h-full overflow-hidden transition-shadow hover:shadow-md">
          <span className={`absolute inset-y-0 left-0 w-1 ${STATUS_ACCENT[course.status]}`} aria-hidden />
          <CardHeader>
            <div className="flex items-start justify-between gap-2">
              <CardTitle className="line-clamp-2 text-base">{course.title}</CardTitle>
              <Badge variant={STATUS_VARIANT[course.status]}>{STATUS_LABEL[course.status]}</Badge>
            </div>
            {course.description && (
              <CardDescription className="line-clamp-2">{course.description}</CardDescription>
            )}
          </CardHeader>
          <CardContent className="flex items-center justify-between border-t border-border/60 pt-3 text-xs text-muted-foreground">
            <span className="truncate">
              {course.currentStage ?? (course.intakeCompletedAt ? "Intake complete" : "Intake in progress")}
            </span>
            <span className="shrink-0">Updated {new Date(course.updatedAt).toLocaleDateString()}</span>
          </CardContent>
        </Card>
      </Link>
    </motion.div>
  );
}
