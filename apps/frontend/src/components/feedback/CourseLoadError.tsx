import { Link } from "react-router-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import { NotFoundView } from "@/components/feedback/NotFoundView";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";

/**
 * The one presentation for "this course could not be loaded" (UX-3C.5A.5A).
 *
 * - A confirmed 404, and an authorization refusal (403), both show the existing authenticated 404. Showing the same view
 *   for both avoids revealing whether a course exists for someone who may not see it.
 * - Anything else (network failure, 5xx, an unexpected 401) is shown as a retryable problem with a safe way out. It never
 *   redirects, so it cannot loop, and it never touches the sign-in/re-authentication handling.
 */
export function CourseLoadError({ error, onRetry, retrying = false }: { error: unknown; onRetry: () => void; retrying?: boolean }) {
  if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
    return <NotFoundView audience="app" />;
  }
  return (
    <div role="alert" className="flex max-w-xl flex-col gap-3 rounded-xl border border-border bg-surface p-6">
      <p className="text-[15px] font-medium text-danger">Could not load this course.</p>
      <p className="text-sm text-muted-foreground">Check your connection and try again. Nothing has been changed.</p>
      <div className="flex flex-wrap gap-3">
        <Button variant="outline" loading={retrying} onClick={onRetry}>
          {retrying ? "Trying again…" : "Try again"}
        </Button>
        <Link to="/app/courses" className={cn(buttonVariants({ variant: "outline" }))}>
          View all courses
        </Link>
      </div>
    </div>
  );
}
