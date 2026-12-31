import type { ReactNode } from "react";

/**
 * UX-3C.5B. The page composition of Course Intake, a guided two-pane workspace: a header (eyebrow + a two-tone title), then ONE bordered workspace whose
 * left pane is the onboarding timeline with a progress summary and whose right pane is the step itself (the wizard puts its sticky action bar last in
 * it). From 1024px the panes sit side by side and the left pane sticks below the app header while the page scrolls; below that the timeline sits above the
 * step. Purely presentational: it owns no state and calls nothing.
 */
export function IntakeLayout({
  title,
  courseTitle,
  stepper,
  progress,
  children,
}: {
  title: string;
  /** The SAVED course title, shown beside the eyebrow when there is one. */
  courseTitle?: string | null;
  stepper: ReactNode;
  /** How many of the answer steps are complete (the same state that drives the stepper); omitted when unknown. */
  progress?: { done: number; total: number };
  children: ReactNode;
}) {
  const saved = courseTitle?.trim() ?? "";
  // The last word of the title takes the accent colour (the h1's text, and so its accessible name, is unchanged).
  const cut = title.lastIndexOf(" ");
  const head = cut > 0 ? title.slice(0, cut + 1) : "";
  const tail = cut > 0 ? title.slice(cut + 1) : title;
  const percent = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  return (
    <div className="relative isolate mx-auto flex w-full max-w-[1120px] flex-col gap-8 lg:gap-10">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 -top-24 -z-10 h-80 bg-[radial-gradient(45%_55%_at_30%_50%,hsl(var(--primary)/0.15),transparent_100%),radial-gradient(35%_45%_at_80%_45%,hsl(var(--accent)/0.09),transparent_100%)] [mask-image:radial-gradient(closest-side,black_35%,transparent)] [-webkit-mask-image:radial-gradient(closest-side,black_35%,transparent)]"
      />
      <header className="flex min-w-0 flex-col gap-3">
        <p data-testid="intake-eyebrow" className="flex min-w-0 items-center gap-2 text-[14px] font-medium text-muted-foreground">
          <span className="shrink-0 text-[13px] font-semibold uppercase tracking-[0.12em] text-primary">Course setup</span>
          {saved !== "" && (
            <>
              <span aria-hidden="true">·</span>
              <span className="min-w-0 truncate" title={saved}>
                {saved}
              </span>
            </>
          )}
        </p>
        <h1 className="break-words text-[34px] font-semibold leading-[1.1] tracking-[-0.02em] sm:text-[44px]">
          {head}
          <span className="text-primary">{tail}</span>
        </h1>
      </header>
      <div className="grid grid-cols-1 rounded-3xl border border-border bg-surface shadow-raised lg:grid-cols-[272px_minmax(0,1fr)]">
        <aside className="min-w-0 rounded-t-3xl border-b border-border bg-muted/40 px-3 py-4 sm:px-5 lg:rounded-l-3xl lg:rounded-tr-none lg:border-b-0 lg:border-r lg:px-4 lg:py-6">
          <div className="flex flex-col gap-6 lg:sticky lg:top-24">
            {stepper}
            {progress && (
              <div className="flex flex-col gap-2 px-1 lg:px-2.5">
                <div className="flex items-baseline justify-between gap-3 text-[13px] text-muted-foreground">
                  <span id="intake-progress-label">
                    {progress.done} of {progress.total} sections complete
                  </span>
                  <span className="tabular-nums font-medium text-foreground-secondary">{percent}%</span>
                </div>
                <div
                  role="progressbar"
                  aria-labelledby="intake-progress-label"
                  aria-valuemin={0}
                  aria-valuemax={progress.total}
                  aria-valuenow={progress.done}
                  className="h-1.5 overflow-hidden rounded-full bg-interactive"
                >
                  <div className="h-full rounded-full bg-primary transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${percent}%` }} />
                </div>
              </div>
            )}
          </div>
        </aside>
        <div className="min-w-0">{children}</div>
      </div>
    </div>
  );
}
