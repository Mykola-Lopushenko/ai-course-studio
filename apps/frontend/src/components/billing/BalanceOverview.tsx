import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { IconAlertTriangle, IconArrowRight, IconClock, IconSparkles } from "@/components/icons";
import { useFailureWithoutData } from "@/components/library/useLibraryControls";
import type { useWorkspaceBalance } from "@/hooks/useBilling";
import { formatCredits } from "./billingFormat";

type BalanceQuery = ReturnType<typeof useWorkspaceBalance>;

function RetryButton({ onRetry, retrying, subject }: { onRetry: () => void; retrying: boolean; subject: string }) {
  return (
    <Button variant="outline" size="sm" loading={retrying} onClick={onRetry}>
      {retrying ? "Retrying…" : "Retry"}
      <span className="sr-only"> {subject}</span>
    </Button>
  );
}

/**
 * The balance overview. Every number comes from the shared workspace balance
 * query (the same cache entry the header credit pill reads). When there is no
 * data the numbers are never replaced by zero: the section shows a skeleton
 * while loading and one error with Retry after a failure.
 */
export function BalanceOverview({ balance }: { balance: BalanceQuery }) {
  const data = balance.data?.balance;
  const failed = useFailureWithoutData(balance.isError, Boolean(data), "workspace-balance");
  const retry = () => {
    // Join an in-flight request instead of cancelling and restarting it.
    if (!balance.isFetching) void balance.refetch({ cancelRefetch: false });
  };

  return (
    <section
      aria-labelledby="balance-heading"
      className="relative overflow-hidden rounded-2xl border border-border bg-surface bg-gradient-to-br from-primary/15 via-surface to-glow/10 p-6 shadow-sm sm:p-8"
    >
      <h2 id="balance-heading" className="text-sm font-medium text-foreground-secondary">
        Credit balance
      </h2>

      {!data && failed && (
        <div className="mt-4 flex flex-col items-start gap-4 sm:flex-row sm:items-center">
          <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-danger/10 text-danger">
            <IconAlertTriangle className="h-5 w-5" />
          </span>
          <p role="alert" className="min-w-0 flex-1 text-[15px] text-danger">Could not load your balance.</p>
          <RetryButton onRetry={retry} retrying={balance.isFetching} subject="loading your balance" />
        </div>
      )}

      {!data && !failed && (
        <div className="mt-4 grid gap-6 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <Skeleton className="h-16 w-40" />
          <Skeleton className="h-16 w-32" />
        </div>
      )}

      {data && (
        <div className="mt-4 grid gap-6 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] sm:gap-8">
          <div className="min-w-0">
            <p className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <IconSparkles aria-hidden="true" className="h-4 w-4 text-primary" />
              Available credits
            </p>
            <p className="mt-2 break-words text-5xl font-semibold tracking-tight">
              {formatCredits(data.availableCredits)}
            </p>
            <a
              href="#credit-packages"
              className="mt-3 inline-flex items-center gap-1.5 rounded-sm text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              Add credits
              <IconArrowRight aria-hidden="true" className="h-4 w-4" />
            </a>
          </div>
          <div className="min-w-0 border-t border-border-subtle pt-5 sm:border-l sm:border-t-0 sm:pl-8 sm:pt-0">
            <p className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <IconClock aria-hidden="true" className="h-4 w-4" />
              Reserved credits
            </p>
            <p className="mt-2 break-words text-3xl font-semibold tracking-tight text-foreground-secondary">
              {formatCredits(data.reservedCredits)}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">Temporarily held for generations in progress.</p>
          </div>
        </div>
      )}

      {data && balance.isRefetchError && (
        <div className="mt-5 flex flex-col items-start gap-3 border-t border-border-subtle pt-4 sm:flex-row sm:items-center">
          <p role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
            We couldn&apos;t refresh your balance. These are the last values we loaded.
          </p>
          <RetryButton onRetry={retry} retrying={balance.isFetching} subject="refreshing your balance" />
        </div>
      )}
    </section>
  );
}
