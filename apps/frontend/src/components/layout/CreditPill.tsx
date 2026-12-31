import { Link } from "react-router-dom";
import { IconAlertTriangle, IconCoins } from "@/components/icons";
import { useWorkspaceBalance } from "@/hooks/useBilling";
import { cn } from "@/lib/utils";

const PILL =
  "inline-flex h-11 min-w-0 items-center gap-2 rounded-lg border border-border bg-surface px-3 text-[15px] " +
  "transition-colors duration-fast hover:bg-interactive " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1";

/**
 * Compact credit balance linking to Billing. Reads the existing
 * `useWorkspaceBalance` query (same key, same cache as Billing and the
 * outline regenerate dialog): no new endpoint, no polling, no optimistic
 * update, no animated counting.
 *
 * It never shows a number it did not receive: while the first read is in
 * flight it shows a skeleton, and when the read failed with no data it shows
 * "Unavailable". If a later background refresh fails but a previous real
 * balance exists, that last real balance stays visible together with a
 * compact "may be out of date" warning (icon + text, never colour alone). The
 * warning reflects an actual failed refresh (`isRefetchError`), not ordinary
 * cache ageing past `staleTime`, and clears as soon as a refresh succeeds.
 */
export function CreditPill({ className }: { className?: string }) {
  const query = useWorkspaceBalance(true);
  const balance = query.data?.balance;

  if (!balance) {
    const failed = query.isError;
    return (
      <Link
        to="/app/billing"
        data-state={failed ? "error" : "loading"}
        aria-busy={failed ? undefined : true}
        className={cn(PILL, className)}
      >
        <IconCoins className="h-5 w-5 shrink-0 text-muted-foreground" />
        <span className="sr-only">{failed ? "Credits unavailable. Open billing." : "Credits loading. Open billing."}</span>
        {failed ? (
          <span aria-hidden="true" className="truncate text-muted-foreground">
            Unavailable
          </span>
        ) : (
          <span aria-hidden="true" className="h-4 w-12 animate-pulse rounded bg-interactive" />
        )}
      </Link>
    );
  }

  const available = balance.availableCredits.toLocaleString();
  const reserved = balance.reservedCredits;
  const refreshFailed = query.isRefetchError;
  return (
    <Link
      to="/app/billing"
      data-state="ready"
      data-refresh={refreshFailed ? "failed" : undefined}
      className={cn(PILL, className)}
    >
      <IconCoins className="h-5 w-5 shrink-0 text-primary" />
      <span className="sr-only">
        {`Credits: ${available} available${reserved > 0 ? `, ${reserved.toLocaleString()} reserved` : ""}.${
          refreshFailed ? " Balance may be out of date: the latest refresh failed." : ""
        } Open billing.`}
      </span>
      <span aria-hidden="true" className="flex min-w-0 items-baseline gap-1.5 truncate">
        <span className="font-semibold tabular-nums">{available}</span>
        <span className="hidden text-muted-foreground sm:inline">credits</span>
        {reserved > 0 && (
          <span className="text-[13px] text-muted-foreground">· {reserved.toLocaleString()} reserved</span>
        )}
      </span>
      {refreshFailed && (
        <span aria-hidden="true" data-testid="credit-refresh-warning" className="flex shrink-0 items-center gap-1 text-[13px] text-warning">
          <IconAlertTriangle className="h-4 w-4" />
          <span className="hidden sm:inline">Out of date</span>
        </span>
      )}
    </Link>
  );
}
