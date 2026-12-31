import type { ComponentType, ReactNode } from "react";
import { Link } from "react-router-dom";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { IconAlertTriangle, IconCoins, IconLayers, IconFileText, type IconProps } from "@/components/icons";
import { cn } from "@/lib/utils";
import { RESPONSIVE_CARD_GRID } from "./dashboardData";

type Availability<T> =
  | { state: "loading" }
  | { state: "error"; retry?: () => void; retrying?: boolean }
  | { state: "ready"; value: T };

const LINK_FOCUS =
  "inline-flex min-h-11 items-center rounded-md text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

function StatCard({
  icon: Icon,
  label,
  accent,
  children,
  footer,
}: {
  icon: ComponentType<IconProps>;
  label: string;
  accent: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <Card className="flex min-w-0 flex-col gap-4 p-5 sm:p-6">
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-lg", accent)}>
          <Icon className="h-5 w-5" />
        </span>
        <p className="text-[15px] font-medium text-foreground-secondary">{label}</p>
      </div>
      <div className="min-w-0 flex-1">{children}</div>
      {footer}
    </Card>
  );
}

function Value({ children }: { children: ReactNode }) {
  return (
    <p className="text-3xl font-semibold leading-none tracking-tight tabular-nums [overflow-wrap:anywhere] sm:text-[32px]">
      {children}
    </p>
  );
}

function Support({ children }: { children: ReactNode }) {
  return <p className="mt-2 text-[13px] leading-snug text-muted-foreground sm:text-sm">{children}</p>;
}

function Unavailable({
  what,
  retry,
  retrying,
  retryName,
}: {
  what: string;
  retry?: () => void;
  retrying?: boolean;
  /** Contextual accessible names for the Retry control (idle / pending). Both contain the visible wording. */
  retryName?: { idle: string; busy: string };
}) {
  return (
    <div data-state="error">
      <p className="text-lg font-semibold text-foreground-secondary">Unavailable</p>
      <Support>{`We couldn't load ${what} right now.`}</Support>
      {retry && (
        <Button
          type="button"
          variant="outline"
          loading={retrying}
          onClick={retry}
          aria-label={retryName ? (retrying ? retryName.busy : retryName.idle) : undefined}
          className="mt-3 min-h-11"
        >
          {retrying ? "Retrying…" : "Retry"}
        </Button>
      )}
    </div>
  );
}

/** Visual placeholder only: hidden from assistive technology; the page's single live region announces loading. */
function Loading() {
  return (
    <div aria-hidden="true" data-state="loading">
      <Skeleton className="h-8 w-24" />
      <Skeleton className="mt-3 h-4 w-36 max-w-full" />
    </div>
  );
}

export interface CreditsOverview {
  available: number;
  reserved: number;
  /** A background refresh failed while this (previously loaded) balance is shown. */
  refreshFailed: boolean;
}

export interface CourseCounts {
  inProgress: number;
  drafts: number;
}

/**
 * Three account overview cards. Every figure comes from existing data (the
 * workspace balance query and the course list); none is ever a stand-in zero
 * while that data is loading or unavailable.
 */
export function OverviewCards({
  credits,
  counts,
}: {
  credits: Availability<CreditsOverview>;
  counts: Availability<CourseCounts>;
}) {
  return (
    <section aria-labelledby="dashboard-overview-heading">
      <h2 id="dashboard-overview-heading" className="sr-only">
        Account overview
      </h2>
      <div className={RESPONSIVE_CARD_GRID}>
        <StatCard
          icon={IconCoins}
          label="Available credits"
          accent="bg-primary/10 text-primary"
          footer={
            <Link to="/app/billing" className={cn(LINK_FOCUS, "self-start")}>
              View billing
            </Link>
          }
        >
          {credits.state === "loading" && <Loading />}
          {credits.state === "error" && (
            <Unavailable
              what="your credit balance"
              retry={credits.retry}
              retrying={credits.retrying}
              retryName={{ idle: "Retry loading credit balance", busy: "Retrying… credit balance" }}
            />
          )}
          {credits.state === "ready" && (
            <>
              <Value>{credits.value.available.toLocaleString()}</Value>
              <Support>
                {credits.value.reserved > 0
                  ? `${credits.value.reserved.toLocaleString()} reserved for running work`
                  : "Ready to use on new generation"}
              </Support>
              {credits.value.refreshFailed && (
                <p className="mt-2 flex items-start gap-1.5 text-[13px] leading-snug text-warning">
                  <IconAlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>Balance may be out of date: the latest refresh failed.</span>
                </p>
              )}
            </>
          )}
        </StatCard>

        <StatCard icon={IconLayers} label="In progress" accent="bg-accent/15 text-primary">
          {counts.state === "loading" && <Loading />}
          {counts.state === "error" && <Unavailable what="your courses" />}
          {counts.state === "ready" && (
            <>
              <Value>{counts.value.inProgress.toLocaleString()}</Value>
              <Support>{counts.value.inProgress === 1 ? "Course underway" : "Courses underway"}</Support>
            </>
          )}
        </StatCard>

        <StatCard icon={IconFileText} label="Drafts" accent="bg-glow/15 text-primary">
          {counts.state === "loading" && <Loading />}
          {counts.state === "error" && <Unavailable what="your courses" />}
          {counts.state === "ready" && (
            <>
              <Value>{counts.value.drafts.toLocaleString()}</Value>
              <Support>{counts.value.drafts === 1 ? "course saved as a draft" : "courses saved as drafts"}</Support>
            </>
          )}
        </StatCard>
      </div>
    </section>
  );
}

export type { Availability };
