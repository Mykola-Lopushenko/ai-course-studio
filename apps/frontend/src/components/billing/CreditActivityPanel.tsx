import type { CreditLedgerEntry } from "@ai-course-builder/shared";
import { creditTransactionDisplay, creditTransactionLabel } from "@ai-course-builder/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { IconAlertTriangle, IconChevronDown, IconChevronUp, IconClock } from "@/components/icons";
import { useFailureWithoutData } from "@/components/library/useLibraryControls";
import type { useCreditHistory } from "@/hooks/useBilling";

type HistoryQuery = ReturnType<typeof useCreditHistory>;

/**
 * "Credit activity": the existing ledger feed behind a disclosure. The query
 * itself is gated on `expanded` by BillingPage, so nothing is fetched until the
 * user opens the section. Every label, sign and amount comes from the shared
 * `creditTransactionDisplay` / `creditTransactionLabel` helpers; this file never
 * derives a price, a purchase or a balance from ledger entries.
 */
export function CreditActivityPanel({
  history,
  expanded,
  onToggle,
}: {
  history: HistoryQuery;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <section aria-labelledby="activity-heading" className="rounded-2xl border border-border bg-surface p-5 shadow-sm sm:p-7">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 id="activity-heading" className="text-xl font-semibold">
            Credit activity
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">Keep track of credits added, reserved, and used.</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="shrink-0 self-start"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls="credit-activity-panel"
        >
          {expanded ? "Hide credit history" : "View credit history"}
          {expanded ? <IconChevronUp aria-hidden="true" className="h-4 w-4" /> : <IconChevronDown aria-hidden="true" className="h-4 w-4" />}
        </Button>
      </div>

      {expanded && (
        <div id="credit-activity-panel" className="mt-5">
          <CreditActivityList history={history} />
        </div>
      )}
    </section>
  );
}

function InlineRetry({ onRetry, retrying, label, subject }: { onRetry: () => void; retrying: boolean; label: string; subject: string }) {
  return (
    <Button variant="outline" size="sm" loading={retrying} onClick={onRetry}>
      {retrying ? "Retrying…" : label}
      <span className="sr-only"> {subject}</span>
    </Button>
  );
}

function CreditActivityList({ history }: { history: HistoryQuery }) {
  const hasData = Boolean(history.data);
  const failed = useFailureWithoutData(history.isError, hasData, "credit-history");
  const entries = history.data?.pages.flatMap((page) => page.entries) ?? [];

  const retryInitial = () => {
    if (!history.isFetching) void history.refetch({ cancelRefetch: false });
  };
  const retryNextPage = () => {
    if (!history.isFetching) void history.fetchNextPage();
  };

  if (!hasData && failed) {
    return (
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
        <IconAlertTriangle aria-hidden="true" className="h-5 w-5 shrink-0 text-danger" />
        <p role="alert" className="text-sm text-danger">Could not load your credit activity.</p>
        <InlineRetry onRetry={retryInitial} retrying={history.isFetching} label="Retry" subject="loading credit activity" />
      </div>
    );
  }

  if (!hasData) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-14 w-full" />
        ))}
      </div>
    );
  }

  if (entries.length === 0 && !history.hasNextPage) {
    return (
      <div className="rounded-xl border border-dashed border-border p-8 text-center">
        <p className="text-sm font-medium">No activity yet</p>
        <p className="mt-1 text-sm text-muted-foreground">Credit grants, generations, and reservations will show up here.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <ul className="divide-y divide-border-subtle">
        {entries.map((entry) => (
          <CreditActivityRow key={entry.id} entry={entry} />
        ))}
      </ul>

      {/* Loaded entries are always kept; failures are reported beside them. */}
      {history.isFetchNextPageError && (
        <div className="mt-4 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-center">
          <p role="alert" className="text-sm text-danger">Could not load more activity.</p>
          <InlineRetry onRetry={retryNextPage} retrying={history.isFetchingNextPage} label="Try again" subject="loading more activity" />
        </div>
      )}
      {history.isRefetchError && (
        <div className="mt-4 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-center">
          <p role="status" className="text-sm text-muted-foreground">We couldn&apos;t refresh your activity. Showing what was already loaded.</p>
          <InlineRetry onRetry={retryInitial} retrying={history.isFetching} label="Retry" subject="refreshing activity" />
        </div>
      )}

      {history.hasNextPage && !history.isFetchNextPageError && (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" size="sm" loading={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
            {history.isFetchingNextPage ? "Loading more…" : "Load more"}
          </Button>
        </div>
      )}
    </div>
  );
}

function CreditActivityRow({ entry }: { entry: CreditLedgerEntry }) {
  const { kind, sign } = creditTransactionDisplay(entry.type);
  const label = creditTransactionLabel(entry);
  const date = new Date(entry.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

  const text = (
    <div className="min-w-0">
      <p className="text-sm font-medium [overflow-wrap:anywhere]">{label}</p>
      <p className="text-xs text-muted-foreground">
        <time dateTime={entry.createdAt}>{date}</time>
      </p>
    </div>
  );

  // RESERVE is a temporary hold, not a settled gain or loss: a distinct "held"
  // treatment, never the +/- used for settled movements.
  if (kind === "reservation") {
    return (
      <li className="flex items-center justify-between gap-3 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <IconClock aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          {text}
        </div>
        <Badge variant="muted" className="shrink-0">
          {entry.amount.toLocaleString()} held
        </Badge>
      </li>
    );
  }

  // ADJUSTMENT has no confirmed direction, so it is an unsigned amount.
  if (kind === "neutral") {
    return (
      <li className="flex items-center justify-between gap-3 py-3">
        {text}
        <span className="shrink-0 font-medium text-muted-foreground">
          {entry.amount.toLocaleString()} {entry.amount === 1 ? "credit" : "credits"}
        </span>
      </li>
    );
  }

  const amountText = `${sign > 0 ? "+" : "-"}${entry.amount.toLocaleString()}`;
  return (
    <li className="flex items-center justify-between gap-3 py-3">
      {text}
      <span className={sign > 0 ? "shrink-0 font-medium text-success" : "shrink-0 font-medium text-danger"}>{amountText}</span>
    </li>
  );
}
