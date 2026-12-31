import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useFailureWithoutData } from "@/components/library/useLibraryControls";
import { useEnabledProviders } from "@/hooks/useEnabledProviders";
import { useAuth } from "@/lib/auth-context";
import { KNOWN_PROVIDERS, SIGN_IN_COPY, type KnownProvider } from "./signInMessages";

function RetryButton({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  return (
    <Button variant="outline" loading={retrying} onClick={onRetry} className="w-full sm:w-auto">
      {retrying ? "Retrying…" : "Retry"}
    </Button>
  );
}

/** Non-blocking notice that the cached provider list could not be refreshed, with an explicit Retry (outside the status). */
function RefreshFailure({ onRetry, retrying, separated }: { onRetry: () => void; retrying: boolean; separated: boolean }) {
  return (
    <div className={separated ? "flex flex-col gap-3 border-t border-border-subtle pt-4" : "flex flex-col gap-3"}>
      <p role="status" className="text-sm text-muted-foreground">
        {SIGN_IN_COPY.refreshFailed}
      </p>
      <RetryButton onRetry={onRetry} retrying={retrying} />
    </div>
  );
}

/**
 * Provider discovery and the provider controls. Mounted only when the visitor
 * is not confirmed signed in, so the discovery request is not made needlessly.
 *
 * States (from the TanStack Query result of `useEnabledProviders`):
 * - loading        no data yet and no failure      -> skeleton + status, no empty message
 * - failed         no data after a failed read      -> alert + explicit Retry (a sibling, outside the alert)
 * - empty          data arrived with no usable ids  -> "No sign-in providers are configured."
 * - ready          data with at least one known id  -> the provider controls, exactly as before
 * - refreshing     data present, refetch running    -> controls stay (no skeleton)
 * - refresh failed data present, refetch failed     -> controls stay + a non-blocking warning and Retry
 *                  (also when the cached list is empty or has no supported id: the stale empty message
 *                  is never shown without the warning and a way to retry)
 * TanStack resets a data-less query to "pending" the moment a retry starts, so a latch
 * (`useFailureWithoutData`, the shared pattern) keeps the failure view and its Retry mounted meanwhile.
 */
export function SignInProviders() {
  const { signInWithProvider } = useAuth();
  const query = useEnabledProviders();
  const [mockEmail, setMockEmail] = useState("dev@example.com");
  const [mockName, setMockName] = useState("Dev User");

  const hasData = query.data !== undefined;
  const failed = useFailureWithoutData(query.isError, hasData, "identity-providers");
  const rawProviders: unknown = query.data?.providers;
  const listed: readonly unknown[] = Array.isArray(rawProviders) ? rawProviders : [];
  const providers = KNOWN_PROVIDERS.filter((name): name is KnownProvider => listed.includes(name));

  const retry = () => {
    // One retry at a time: refetch() would otherwise cancel and restart an in-flight read.
    if (!query.isFetching) void query.refetch();
  };

  if (!hasData && failed) {
    return (
      <div className="flex flex-col gap-4">
        <p role="alert" className="text-sm text-danger">
          {SIGN_IN_COPY.discoveryFailed}
        </p>
        <RetryButton onRetry={retry} retrying={query.isFetching} />
      </div>
    );
  }

  if (!hasData) {
    return (
      <div className="flex flex-col gap-3">
        <p role="status" className="text-sm text-muted-foreground">
          {SIGN_IN_COPY.checking}
        </p>
        <Skeleton aria-hidden="true" className="h-12 w-full" />
      </div>
    );
  }

  if (providers.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">{SIGN_IN_COPY.noProviders}</p>
        {query.isRefetchError && <RefreshFailure onRetry={retry} retrying={query.isFetching} separated={false} />}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {providers.includes("google") && (
        <Button className="w-full" size="lg" onClick={() => signInWithProvider("google")}>
          Continue with Google
        </Button>
      )}

      {providers.includes("mock") && (
        <div className="flex flex-col gap-3 rounded-lg border border-dashed border-border bg-muted/20 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Dev sign-in (mock provider - never available in production)
          </p>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mock-email">Email</Label>
            <Input id="mock-email" value={mockEmail} onChange={(e) => setMockEmail(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mock-name">Name</Label>
            <Input id="mock-name" value={mockName} onChange={(e) => setMockName(e.target.value)} />
          </div>
          <Button variant="outline" onClick={() => signInWithProvider("mock", { email: mockEmail, name: mockName })}>
            Sign in as this email
          </Button>
        </div>
      )}

      {query.isRefetchError && <RefreshFailure onRetry={retry} retrying={query.isFetching} separated />}
    </div>
  );
}
