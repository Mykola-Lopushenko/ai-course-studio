import * as React from "react";
import { Link } from "react-router-dom";
import { IconAlertTriangle } from "@/components/icons";
import { Button, buttonVariants } from "@/components/ui/button";
import { PageContainer } from "@/components/layout/PageContainer";
import { cn } from "@/lib/utils";

export interface RouteErrorBoundaryProps {
  children: React.ReactNode;
  /** Changing this value (the pathname) clears a caught error, so navigating away always recovers. */
  resetKey: string;
  /** Safe recovery destination; must be a route that can not itself fail to load. */
  recovery: { to: string; label: string };
}

interface RouteErrorBoundaryState {
  hasError: boolean;
  resetKey: string;
}

/**
 * Catches errors thrown while RENDERING the routed page (and in its lifecycle
 * methods). It does not catch asynchronous failures (rejected requests are
 * handled by each query/mutation's own error state), errors in event handlers,
 * or errors in the surrounding shell. It never retries anything on its own:
 * "Try again" only re-renders the page on the user's explicit action, and it
 * shows no error text or stack to the user.
 */
export class RouteErrorBoundary extends React.Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  state: RouteErrorBoundaryState = { hasError: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<RouteErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: RouteErrorBoundaryProps,
    state: RouteErrorBoundaryState,
  ): Partial<RouteErrorBoundaryState> | null {
    if (props.resetKey !== state.resetKey) return { hasError: false, resetKey: props.resetKey };
    return null;
  }

  componentDidCatch(error: unknown): void {
    // Diagnostics for developers only; nothing from the error is rendered.
    console.error("Route render error", error);
  }

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    const { recovery } = this.props;
    return (
      <PageContainer variant="narrow" className="py-6 sm:py-10">
        <div
          role="alert"
          className="flex flex-col items-center gap-5 rounded-xl border border-border bg-surface p-8 text-center shadow-sm sm:p-12"
        >
          <span
            aria-hidden="true"
            className="flex h-14 w-14 items-center justify-center rounded-full bg-danger/10 text-danger"
          >
            <IconAlertTriangle className="h-7 w-7" />
          </span>
          <div>
            <h1 className="text-[28px] font-semibold leading-tight tracking-tight lg:text-[32px]">
              Something went wrong
            </h1>
            <p className="mx-auto mt-2 max-w-md text-[15px] leading-relaxed text-muted-foreground sm:text-base">
              This page couldn&apos;t be displayed. The rest of the app is still available, and nothing is retried
              automatically.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <Button size="lg" onClick={() => this.setState({ hasError: false })}>
              Try again
            </Button>
            <Link to={recovery.to} className={cn(buttonVariants({ variant: "outline", size: "lg" }))}>
              {recovery.label}
            </Link>
          </div>
        </div>
      </PageContainer>
    );
  }
}
