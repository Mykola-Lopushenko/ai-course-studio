import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PageContainer } from "@/components/layout/PageContainer";
import { PageHeader } from "@/components/layout/PageHeader";
import { LibraryCourseCard } from "@/components/library/LibraryCourseCard";
import { LibraryToolbar } from "@/components/library/LibraryToolbar";
import { LibraryEmpty, LibraryError, LibraryLoading, LibraryNoResults, LibraryRefreshWarning } from "@/components/library/LibraryStates";
import {
  buildListQuery,
  LIBRARY_CARD_GRID,
  libraryAnnouncement,
  SEARCH_DEBOUNCE_MS,
  type SortField,
  type StatusFilter,
} from "@/components/library/libraryData";
import { useDebouncedSearch, useFailureWithoutData } from "@/components/library/useLibraryControls";
import { IconPlus } from "@/components/icons";
import { buttonVariants } from "@/components/ui/button";
import { useCourseList } from "@/hooks/useCourses";
import { cn } from "@/lib/utils";

/**
 * Course Library (UX-2D.1).
 *
 * Data: the existing course list query (`GET /api/courses?status&search&sort&order`) through the existing
 * `useCourseList` hook and its `["courses", query]` key family; no new request, key, polling or per-course
 * lookup. Search is debounced (250 ms) before it reaches the query; status and sort apply at once. Filtering and
 * sorting stay on the server: the page never filters or sorts the returned courses itself.
 *
 * Caching: every distinct query is its own cache entry (the hook has staleTime 0 and no placeholder data), so a
 * new search/filter shows a skeleton until its response arrives, while a combination seen before shows its cached
 * courses at once and refreshes in the background. A response can only fill the entry of the query that asked for
 * it, so a slow answer to an older search can never replace the results of a newer one.
 */
export function CourseLibraryPage() {
  const search = useDebouncedSearch(SEARCH_DEBOUNCE_MS);
  const [status, setStatus] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<SortField>("updatedAt");

  const list = useCourseList(buildListQuery(search.applied, status, sort));
  const failed = useFailureWithoutData(list.isError, Boolean(list.data), `${search.applied}\u0000${status}\u0000${sort}`);

  // A retry never restarts a read that is already in flight. The rendered `isFetching` guard (and the Button's
  // loading state) only take effect after the observer-driven re-render, so they are not a synchronous lock:
  // `cancelRefetch: false` makes TanStack Query join the in-flight request instead of cancelling and restarting
  // it when cached data exists.
  const retry = () => {
    if (!list.isFetching) void list.refetch({ cancelRefetch: false });
  };

  const courses = list.data?.courses;
  const hasFilters = search.applied !== "" || status !== "all";
  const genuinelyEmpty = courses !== undefined && courses.length === 0 && !hasFilters;
  const loading = courses === undefined && !failed;
  const resetFilters = () => {
    search.clear();
    setStatus("all");
  };

  // The single live region is mounted empty and filled after mount, so assistive technology announces the change.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const announcement = !mounted
    ? ""
    : loading
      ? libraryAnnouncement("loading")
      : courses
        ? libraryAnnouncement("ready", courses.length)
        : libraryAnnouncement("other");

  return (
    <PageContainer className="flex flex-col gap-6 lg:gap-8">
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <PageHeader
        title="Course Library"
        description="Every course you've started, in one place."
        actions={
          genuinelyEmpty ? undefined : (
            <Link to="/app/courses/new" className={cn(buttonVariants({ size: "lg" }), "w-full gap-2 sm:w-auto")}>
              <IconPlus className="h-5 w-5" aria-hidden="true" />
              Create new course
            </Link>
          )
        }
      />

      <LibraryToolbar
        search={search.input}
        onSearchChange={search.setInput}
        onClearSearch={search.clear}
        status={status}
        onStatusChange={setStatus}
        sort={sort}
        onSortChange={setSort}
      />

      <section aria-labelledby="library-results-heading" className="flex flex-col gap-4">
        <h2 id="library-results-heading" className="sr-only">
          Courses
        </h2>
        {loading && <LibraryLoading />}
        {courses === undefined && failed && <LibraryError onRetry={retry} retrying={list.isFetching} />}
        {courses !== undefined && list.isRefetchError && <LibraryRefreshWarning onRetry={retry} retrying={list.isFetching} />}
        {genuinelyEmpty && <LibraryEmpty />}
        {courses !== undefined && courses.length === 0 && hasFilters && <LibraryNoResults onReset={resetFilters} />}
        {courses !== undefined && courses.length > 0 && (
          <ul className={LIBRARY_CARD_GRID}>
            {courses.map((course) => (
              <li key={course.id} className="min-w-0">
                <LibraryCourseCard course={course} showCreated={sort === "createdAt"} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </PageContainer>
  );
}
