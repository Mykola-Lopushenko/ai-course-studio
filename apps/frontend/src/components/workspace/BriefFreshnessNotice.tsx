import { Link } from "react-router-dom";
import { IconAlertTriangle } from "@/components/icons";
import { Button, buttonVariants } from "@/components/ui/button";
import { coursePath } from "@/lib/courseStages";
import { cn } from "@/lib/utils";
import type { FreshnessRefresh } from "@/hooks/useCanonicalBriefFreshness";
import type { FreshnessView } from "@/lib/canonicalBriefFreshness";

/**
 * UX-3C.5A.6. A compact, advisory line for the Brief's freshness (see lib/canonicalBriefFreshness.ts). It has no handlers that start work:
 * its only actions are links to existing screens. `compact` is the Overview variant (links to the Brief stage instead of repeating the detail).
 */
export function BriefFreshnessNotice({
  view,
  courseId,
  compact = false,
  refresh,
}: {
  view: FreshnessView;
  courseId: string;
  compact?: boolean;
  /** An explicit "check again" read, offered only when automatic observation cannot be relied on (a failed check, or bounded polling that ended while still UPDATING). */
  refresh?: FreshnessRefresh;
}) {
  const refreshButton = refresh?.show ? (
    <Button variant="outline" size="sm" className="w-fit" disabled={refresh.pending} onClick={refresh.onRefresh}>
      {refresh.pending ? "Checking..." : "Check again"}
    </Button>
  ) : null;
  if (view.kind === "none") return null;
  if (view.kind === "unavailable") {
    return (
      <p data-testid="brief-freshness" className="rounded-md border border-border bg-muted/40 px-4 py-3 text-[14px] text-muted-foreground">
        {view.message}
        {refreshButton && <span className="mt-2 block">{refreshButton}</span>}
      </p>
    );
  }
  const link =
    view.action === "edit_details" ? { to: `/app/courses/${courseId}/intake`, label: "Review course details" } : compact ? { to: coursePath(courseId, "brief"), label: "Open Brief" } : null;
  return (
    <div
      data-testid="brief-freshness"
      data-status={view.status}
      role="status"
      className={cn("flex flex-col gap-2 rounded-md border px-4 py-3", view.status === "STALE" ? "border-warning/40 bg-warning/10" : "border-border bg-muted/40")}
    >
      <p className="flex items-center gap-2 text-[15px] font-medium">
        {view.status === "STALE" && <IconAlertTriangle className="h-4 w-4 text-warning" aria-hidden="true" />}
        {view.title}
      </p>
      <p className="text-[14px] leading-relaxed text-foreground-secondary">
        {view.message}
        {view.cached && " This was the last result we could get; the latest check failed."}
      </p>
      {link && (
        <Link to={link.to} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "w-fit")}>
          {link.label}
        </Link>
      )}
      {refreshButton}
    </div>
  );
}
