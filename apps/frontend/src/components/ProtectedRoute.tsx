import { useState } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { IconAlertTriangle, IconLoader } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/layout/PageContainer";
import { useAuth } from "@/lib/auth-context";

function SessionLoading() {
  return (
    <div role="status" className="flex min-h-dvh items-center justify-center gap-3 px-gutter text-muted-foreground">
      <IconLoader className="h-5 w-5 animate-spin" />
      <span className="text-[15px]">Checking your session…</span>
    </div>
  );
}

function SessionCheckFailed({ retrying, onRetry }: { retrying: boolean; onRetry: () => void }) {
  return (
    <div className="flex min-h-dvh items-center px-gutter py-10">
      <PageContainer variant="narrow">
        <div
          role="alert"
          className="flex flex-col items-center gap-5 rounded-xl border border-border bg-surface p-8 text-center shadow-sm sm:p-12"
        >
          <span aria-hidden="true" className="flex h-14 w-14 items-center justify-center rounded-full bg-danger/10 text-danger">
            <IconAlertTriangle className="h-7 w-7" />
          </span>
          <div>
            <h1 className="text-[28px] font-semibold leading-tight tracking-tight lg:text-[32px]">
              We couldn&apos;t check your session
            </h1>
            <p className="mx-auto mt-2 max-w-md text-[15px] leading-relaxed text-muted-foreground sm:text-base">
              The service didn&apos;t respond as expected, so we can&apos;t tell whether you&apos;re signed in. You
              haven&apos;t been signed out. Check your connection and try again.
            </p>
          </div>
          <Button size="lg" loading={retrying} onClick={onRetry}>
            {retrying ? "Trying again…" : "Try again"}
          </Button>
        </div>
      </PageContainer>
    </div>
  );
}

/**
 * Gate for the authenticated app shell. Decision order (UX-2B):
 *
 * 1. A known user always renders the app - including when a later BACKGROUND
 *    refresh of `/me` failed (cached identity is kept; a transient non-401
 *    failure never logs the user out or redirects).
 * 2. `user === null` is a confirmed unauthenticated session (the only way
 *    `null` arises is a 401): redirect to Sign in, remembering the origin.
 * 3. Otherwise the identity is unresolved (`undefined`): a non-401 failure
 *    shows a retryable error view - protected content is never rendered -
 *    and anything else (first load, or a paused request) shows a loading view.
 *
 * A manual retry keeps the error view mounted. TanStack Query resets a query
 * that has no data back to `status: "pending"` (and clears `isError`) as soon
 * as it refetches, so `isError` alone would swap the view for the loading
 * state mid-retry. `sessionCheckFailed` remembers that the identity read
 * failed, and is dropped as soon as the identity resolves either way (a user,
 * or a confirmed 401), so a stale failure never outlives its cause.
 */
export function ProtectedRoute() {
  const { user, isError, isFetching, refetchUser } = useAuth();
  const location = useLocation();
  const [sessionCheckFailed, setSessionCheckFailed] = useState(false);

  // Adjusting state during render (React's documented pattern for derived state).
  if (user !== undefined) {
    if (sessionCheckFailed) setSessionCheckFailed(false);
  } else if (isError && !sessionCheckFailed) {
    setSessionCheckFailed(true);
  }

  if (user) {
    return <Outlet />;
  }

  if (user === null) {
    return <Navigate to="/sign-in" replace state={{ from: location.pathname }} />;
  }

  if (isError || sessionCheckFailed) {
    return (
      <SessionCheckFailed
        retrying={isFetching}
        onRetry={() => {
          // One retry at a time: refetch() would otherwise cancel and restart an in-flight read.
          if (!isFetching) void refetchUser();
        }}
      />
    );
  }

  return <SessionLoading />;
}
