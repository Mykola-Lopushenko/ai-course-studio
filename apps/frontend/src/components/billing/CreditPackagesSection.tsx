import type { CreditPackage } from "@ai-course-builder/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { IconAlertTriangle, IconCoins } from "@/components/icons";
import { useFailureWithoutData } from "@/components/library/useLibraryControls";
import { useCreditCatalog } from "@/hooks/useBilling";
import { formatCredits, formatUsd } from "./billingFormat";
import type { CheckoutGuard } from "./useCheckoutGuard";

/** Course packages: 1 column on narrow screens, at most 3 where the content width allows it. */
const PACKAGE_GRID =
  "grid gap-4 grid-cols-[repeat(auto-fill,minmax(max(min(100%,15rem),calc((100%_-_2rem)_/_3_-_1px)),1fr))]";

/**
 * One purchase control. While a checkout is being started, the clicked one is
 * `loading` (busy, aria-disabled, keeps keyboard focus) and every other one is
 * natively disabled. The visible label stays the start of the accessible name;
 * the package name is appended for screen-reader users.
 */
function BuyButton({ pkg, guard }: { pkg: CreditPackage; guard: CheckoutGuard }) {
  const active = guard.locked && guard.activeId === pkg.id;
  const label = active ? (guard.phase === "redirecting" ? "Redirecting…" : "Starting checkout…") : "Buy credits";
  return (
    <Button
      className="w-full sm:w-auto"
      loading={active}
      disabled={guard.locked && !active}
      onClick={() => void guard.start(pkg.id)}
    >
      {label}
      <span className="sr-only"> for {pkg.name}</span>
    </Button>
  );
}

function PackageCard({ pkg, guard }: { pkg: CreditPackage; guard: CheckoutGuard }) {
  const headingId = `package-${pkg.id}`;
  return (
    <article
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-surface p-5 shadow-sm sm:p-6"
    >
      <span aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
        <IconCoins className="h-5 w-5" />
      </span>
      <div className="min-w-0">
        <h4 id={headingId} className="text-lg font-semibold leading-snug [overflow-wrap:anywhere]">
          {pkg.name}
        </h4>
        <p className="mt-1 text-sm text-muted-foreground">{pkg.description}</p>
      </div>
      <div className="mt-auto">
        <p className="text-3xl font-semibold tracking-tight">{formatUsd(pkg.priceUsdCents)}</p>
        <p className="text-sm text-muted-foreground">{formatCredits(pkg.credits)} credits</p>
      </div>
      <BuyButton pkg={pkg} guard={guard} />
    </article>
  );
}

function TopupRow({ pkg, guard }: { pkg: CreditPackage; guard: CheckoutGuard }) {
  return (
    <li className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:p-5">
      <div className="min-w-0">
        <h4 className="font-medium [overflow-wrap:anywhere]">{pkg.name}</h4>
        <p className="text-sm text-muted-foreground">{pkg.description}</p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 sm:flex-nowrap sm:justify-end">
        <div className="sm:text-right">
          <p className="text-xl font-semibold tracking-tight">{formatUsd(pkg.priceUsdCents)}</p>
          <p className="text-sm text-muted-foreground">{formatCredits(pkg.credits)} credits</p>
        </div>
        <BuyButton pkg={pkg} guard={guard} />
      </div>
    </li>
  );
}

/**
 * Renders the real server catalog (GET /api/billing/catalog) in the order the
 * server returned it, grouped by the catalog's own `kind` field. Nothing about
 * names, prices or quantities is hardcoded, and no per-credit rate, saving or
 * recommendation is shown.
 */
export function CreditPackagesSection({ guard }: { guard: CheckoutGuard }) {
  const catalog = useCreditCatalog();
  const packages = catalog.data?.packages ?? [];
  const failed = useFailureWithoutData(catalog.isError, Boolean(catalog.data), "credit-catalog");
  const retry = () => {
    if (!catalog.isFetching) void catalog.refetch({ cancelRefetch: false });
  };

  const coursePackages = packages.filter((p) => p.kind === "package");
  const topups = packages.filter((p) => p.kind === "topup");
  const nameOf = (id: string | null) => packages.find((p) => p.id === id)?.name ?? "this package";

  // One status region, always mounted so its text changes are announced.
  const status =
    guard.phase === "pending"
      ? `Starting checkout for ${nameOf(guard.activeId)}…`
      : guard.phase === "redirecting"
        ? `Redirecting to secure checkout for ${nameOf(guard.activeId)}…`
        : "";

  return (
    <section id="credit-packages" aria-labelledby="packages-heading" className="flex scroll-mt-24 flex-col gap-6">
      <div>
        <h2 id="packages-heading" className="text-xl font-semibold">
          Add credits
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          One-time purchases. Credits never expire and there&apos;s no subscription.
        </p>
      </div>

      <p role="status" className={status ? "text-sm text-muted-foreground" : "sr-only"}>
        {status}
      </p>

      {guard.failedId && (
        <p role="alert" className="flex items-start gap-2 text-sm text-danger">
          <IconAlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <span>Could not start checkout for {nameOf(guard.failedId)}. Please try again.</span>
        </p>
      )}

      {!catalog.data && !failed && (
        <div className={PACKAGE_GRID}>
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-56 w-full" />
          ))}
        </div>
      )}

      {!catalog.data && failed && (
        <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
          <p role="alert" className="text-sm text-danger">Could not load available packages.</p>
          <Button variant="outline" size="sm" loading={catalog.isFetching} onClick={retry}>
            {catalog.isFetching ? "Retrying…" : "Retry"}
            <span className="sr-only"> loading packages</span>
          </Button>
        </div>
      )}

      {catalog.data && packages.length === 0 && (
        <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          No credit packages are available right now.
        </p>
      )}

      {coursePackages.length > 0 && (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-medium text-foreground-secondary">Course packages</h3>
          <div className={PACKAGE_GRID}>
            {coursePackages.map((pkg) => (
              <PackageCard key={pkg.id} pkg={pkg} guard={guard} />
            ))}
          </div>
        </div>
      )}

      {topups.length > 0 && (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-medium text-foreground-secondary">Additional credits</h3>
          <ul className="divide-y divide-border-subtle rounded-xl border border-border bg-surface shadow-sm">
            {topups.map((pkg) => (
              <TopupRow key={pkg.id} pkg={pkg} guard={guard} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
