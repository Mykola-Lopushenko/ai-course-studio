import { useEffect, useMemo, useState } from "react";
import { PageContainer } from "@/components/layout/PageContainer";
import { ArchivedOnly, ContinueCard, FirstCourseOnboarding, LibraryLink } from "@/components/dashboard/ContinueCreating";
import { deriveDashboardCourses } from "@/components/dashboard/dashboardData";
import { CoursesError, CoursesLoading, CoursesRefreshWarning } from "@/components/dashboard/DashboardNotices";
import { DashboardHero } from "@/components/dashboard/DashboardHero";
import { OverviewCards, type Availability, type CourseCounts, type CreditsOverview } from "@/components/dashboard/OverviewCards";
import { RecentCourseGrid } from "@/components/dashboard/RecentCourses";
import { useAuth } from "@/lib/auth-context";
import { useWorkspaceBalance } from "@/hooks/useBilling";
import { useCourseList } from "@/hooks/useCourses";

/**
 * Remembers that a query FAILED while it still has no data.
 *
 * TanStack Query resets a query that has no data back to `status: "pending"` (and clears `isError`) the moment a
 * refetch starts (query-core `query.js`, reducer case "fetch"), so `isError` alone would swap the error view for a
 * loading skeleton on Retry: the Retry button would unmount, focus would be lost and the pending wording could
 * never show. The latch keeps the failure view until data arrives (adjust-state-during-render, no effect, no loop).
 * It is dropped as soon as data exists, so a recovered failure never lingers; background-refresh failures of
 * cached data are a different case (data exists) and are handled with `isRefetchError`.
 */
function useFailureWithoutData(isError: boolean, hasData: boolean): boolean {
  const [failed, setFailed] = useState(false);
  if (hasData) {
    if (failed) setFailed(false);
  } else if (isError && !failed) {
    setFailed(true);
  }
  return !hasData && (isError || failed);
}

/** One announcement for whichever independent reads are still loading ("" when none are). */
function loadingAnnouncement(coursesLoading: boolean, creditsLoading: boolean): string {
  if (coursesLoading && creditsLoading) return "Loading your courses and credit balance…";
  if (coursesLoading) return "Loading your courses…";
  if (creditsLoading) return "Loading your credit balance…";
  return "";
}

/**
 * Dashboard (UX-2C.1): welcome hero, three account overview cards, "Continue
 * creating" and recent courses.
 *
 * Data: the existing course list query (`GET /api/courses`, which returns
 * every course of the workspace, archived included) and the existing
 * workspace balance query. No new request, key, polling or per-course
 * lookup. The Course Library remains the full searchable collection.
 */
export function DashboardPage() {
  const { user } = useAuth();
  const courses = useCourseList({ sort: "updatedAt", order: "desc" });
  const balance = useWorkspaceBalance(true);

  const derived = useMemo(
    () => (courses.data ? deriveDashboardCourses(courses.data.courses) : null),
    [courses.data],
  );

  // A retry never restarts a read that is already in flight. The rendered `isFetching` guard (and the Button's
  // loading state) only take effect after the observer-driven re-render, so they are not a synchronous lock:
  // `cancelRefetch: false` makes TanStack Query join the in-flight request instead of cancelling and restarting
  // it when cached data exists (query-core `Query.fetch`).
  const retryCourses = () => {
    if (!courses.isFetching) void courses.refetch({ cancelRefetch: false });
  };
  const retryBalance = () => {
    if (!balance.isFetching) void balance.refetch({ cancelRefetch: false });
  };

  const coursesFailed = useFailureWithoutData(courses.isError, Boolean(courses.data));
  const balanceFailed = useFailureWithoutData(balance.isError, Boolean(balance.data));

  const credits: Availability<CreditsOverview> = balance.data
    ? {
        state: "ready",
        value: {
          available: balance.data.balance.availableCredits,
          reserved: balance.data.balance.reservedCredits,
          refreshFailed: balance.isRefetchError,
        },
      }
    : balanceFailed
      ? { state: "error", retry: retryBalance, retrying: balance.isFetching }
      : { state: "loading" };

  const counts: Availability<CourseCounts> = derived
    ? { state: "ready", value: { inProgress: derived.inProgress, drafts: derived.drafts } }
    : coursesFailed
      ? { state: "error" }
      : { state: "loading" };

  // The single live region is mounted empty and filled after mount, so assistive technology announces the change.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const announcement = mounted ? loadingAnnouncement(counts.state === "loading", credits.state === "loading") : "";

  return (
    <PageContainer className="flex flex-col gap-8 lg:gap-10">
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <DashboardHero name={user?.name} />
      <OverviewCards credits={credits} counts={counts} />

      <section aria-labelledby="dashboard-continue-heading" className="flex flex-col gap-4">
        <h2 id="dashboard-continue-heading" className="text-xl font-semibold tracking-tight sm:text-2xl">
          Continue creating
        </h2>
        {!derived && !coursesFailed && <CoursesLoading />}
        {!derived && coursesFailed && <CoursesError onRetry={retryCourses} retrying={courses.isFetching} />}
        {derived && courses.isRefetchError && (
          <CoursesRefreshWarning onRetry={retryCourses} retrying={courses.isFetching} />
        )}
        {derived && derived.continueCourse && <ContinueCard course={derived.continueCourse} />}
        {derived && !derived.continueCourse && derived.total === 0 && <FirstCourseOnboarding />}
        {derived && !derived.continueCourse && derived.total > 0 && <ArchivedOnly archived={derived.archived} />}
        {derived && derived.continueCourse && derived.recent.length === 0 && (
          <div>
            <LibraryLink />
          </div>
        )}
      </section>

      {derived && derived.recent.length > 0 && (
        <section aria-labelledby="dashboard-recent-heading" className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <h2 id="dashboard-recent-heading" className="text-xl font-semibold tracking-tight sm:text-2xl">
              Recent courses
            </h2>
            <LibraryLink />
          </div>
          <RecentCourseGrid courses={derived.recent} />
        </section>
      )}
    </PageContainer>
  );
}
