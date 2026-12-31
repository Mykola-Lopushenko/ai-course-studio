import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { IconAlertTriangle } from "@/components/icons";
import { RESPONSIVE_CARD_GRID } from "./dashboardData";

/**
 * Skeleton shaped like the final continue card + recent grid. It is purely visual: hidden from assistive
 * technology, with the announcement made by the page's single live region (see DashboardPage).
 */
export function CoursesLoading() {
  return (
    <div aria-hidden="true" data-state="loading" className="flex flex-col gap-6">
      <Skeleton className="h-56 w-full rounded-lg sm:h-48" />
      <div className={RESPONSIVE_CARD_GRID}>
        {Array.from({ length: 3 }).map((_, index) => (
          <Skeleton key={index} className="h-44 w-full rounded-lg" />
        ))}
      </div>
    </div>
  );
}

/**
 * Course-list failure with no data: never presented as an empty account, no server detail shown. The same
 * Retry button stays mounted (and focused) while the retry is pending; `retrying` only changes its wording
 * and makes the Button ignore further activation.
 */
export function CoursesError({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-4 rounded-lg border border-border bg-surface p-6 sm:p-8">
      <span aria-hidden="true" className="flex h-11 w-11 items-center justify-center rounded-full bg-danger/10 text-danger">
        <IconAlertTriangle className="h-5 w-5" />
      </span>
      <div>
        <h3 className="text-xl font-semibold leading-snug">We couldn&apos;t load your courses</h3>
        <p className="mt-2 max-w-prose text-[15px] leading-relaxed text-muted-foreground sm:text-base">
          Your courses are safe. Check your connection and try again.
        </p>
      </div>
      <Button
        type="button"
        loading={retrying}
        onClick={onRetry}
        aria-label={retrying ? "Trying again… loading your courses" : "Try again to load your courses"}
        className="min-h-11 w-full sm:w-auto"
      >
        {retrying ? "Trying again…" : "Try again"}
      </Button>
    </div>
  );
}

/** Previously loaded courses are still shown, but the latest background refresh failed. */
export function CoursesRefreshWarning({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-lg border border-border bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="flex items-start gap-2 text-[15px] text-foreground-secondary">
        <IconAlertTriangle aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
        <span>Your courses may be out of date: the latest refresh failed.</span>
      </p>
      <Button
        type="button"
        variant="outline"
        loading={retrying}
        onClick={onRetry}
        aria-label={retrying ? "Retrying… course refresh" : "Retry refreshing courses"}
        className="min-h-11 self-start sm:self-auto"
      >
        {retrying ? "Retrying…" : "Retry"}
      </Button>
    </div>
  );
}
