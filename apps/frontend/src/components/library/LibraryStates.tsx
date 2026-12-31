import { Link } from "react-router-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { IconAlertTriangle, IconLayers, IconPlus, IconSearch } from "@/components/icons";
import { cn } from "@/lib/utils";
import { LIBRARY_CARD_GRID } from "./libraryData";

/**
 * Skeleton shaped like the final card grid. Purely visual: hidden from assistive technology, with the single
 * announcement made by the page's one live region.
 */
export function LibraryLoading() {
  return (
    <div aria-hidden="true" data-state="loading" className={LIBRARY_CARD_GRID}>
      {Array.from({ length: 6 }).map((_, index) => (
        <Skeleton key={index} className="h-64 w-full rounded-lg" />
      ))}
    </div>
  );
}

/**
 * The course list failed and there is no data to show: never presented as an empty library, no server detail.
 * The same Retry button stays mounted (and focused) while the retry is pending; `retrying` only changes its
 * wording and makes the Button ignore further activation. The pending accessible name contains the visible text.
 */
export function LibraryError({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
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
export function LibraryRefreshWarning({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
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

/** A genuinely empty library (no filters applied). Its create action replaces the header's, never duplicates it. */
export function LibraryEmpty() {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border bg-hero-gradient px-6 py-12 text-center sm:py-16">
      <span aria-hidden="true" className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
        <IconLayers className="h-6 w-6" />
      </span>
      <h3 className="text-xl font-semibold leading-snug">No courses yet</h3>
      <p className="max-w-sm text-[15px] leading-relaxed text-muted-foreground sm:text-base">
        Start your first course and the intake wizard will walk you through the rest.
      </p>
      <Link to="/app/courses/new" className={cn(buttonVariants({ size: "lg" }), "mt-2 w-full gap-2 sm:w-auto")}>
        <IconPlus className="h-5 w-5" aria-hidden="true" />
        Create new course
      </Link>
    </div>
  );
}

/** The server returned nothing for the active search and/or status. Reset clears those two only (never the sort). */
export function LibraryNoResults({ onReset }: { onReset: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border px-6 py-10 text-center">
      <span aria-hidden="true" className="flex h-11 w-11 items-center justify-center rounded-full bg-primary/10 text-primary">
        <IconSearch className="h-5 w-5" />
      </span>
      <h3 className="text-lg font-semibold leading-snug">No courses match your filters</h3>
      <p className="max-w-sm text-[15px] leading-relaxed text-muted-foreground">
        Try a different search term or status, or clear them to see every course.
      </p>
      <Button type="button" variant="outline" onClick={onReset} className="min-h-11">
        Clear search and filters
      </Button>
    </div>
  );
}
