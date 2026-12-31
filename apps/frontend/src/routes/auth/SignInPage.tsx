import { Link, useSearchParams } from "react-router-dom";
import { useReducedMotion } from "motion/react";
import { IconArrowRight } from "@/components/icons";
import { SignInBrandPanel } from "@/components/auth/SignInBrandPanel";
import { SignInProviders } from "@/components/auth/SignInProviders";
import { oauthErrorMessage, SIGN_IN_COPY } from "@/components/auth/signInMessages";
import { Skeleton } from "@/components/ui/skeleton";
import { buttonVariants } from "@/components/ui/button";
import { useAuth } from "@/lib/auth-context";
import { cn } from "@/lib/utils";

const backLinkClass =
  "inline-flex min-h-11 items-center gap-2 rounded-md text-sm font-medium text-muted-foreground transition-colors hover:text-foreground " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

/**
 * Sign In (UX-2G). Authentication itself is unchanged: providers come from the
 * backend through `useEnabledProviders`, a click calls `signInWithProvider`
 * (a full-page navigation) and the backend still redirects to `/app` or back
 * here with `?error=<code>`. This page never starts OAuth by itself and never
 * redirects.
 *
 * What is shown follows the session, read from the existing AuthContext only:
 * - confirmed user      -> "Open workspace" instead of provider controls
 * - session unresolved  -> a status line (the visitor is NOT assumed signed out)
 * - confirmed signed out, or a failed session read with no cached user -> provider controls
 */
export function SignInPage() {
  const { user, isError } = useAuth();
  const reduceMotion = useReducedMotion() ?? false;
  const [searchParams] = useSearchParams();
  const errorMessage = oauthErrorMessage(searchParams.get("error"));

  const signedIn = Boolean(user);
  const resolving = user === undefined && !isError;

  return (
    <div className="flex flex-1 flex-col lg:flex-row">
      <SignInBrandPanel reduceMotion={reduceMotion} />

      <div className="flex flex-1 items-start justify-center px-gutter py-10 sm:py-16 lg:items-center">
        <div className="w-full max-w-md">
          <Link to="/" className={backLinkClass}>
            <IconArrowRight aria-hidden="true" className="h-4 w-4 rotate-180" />
            Back to home
          </Link>

          {signedIn ? (
            <div className="mt-6 flex flex-col gap-4">
              <h1 className="text-3xl font-semibold tracking-tight">{SIGN_IN_COPY.signedInHeading}</h1>
              <p className="text-base text-muted-foreground">{SIGN_IN_COPY.signedInBody}</p>
              <Link to="/app" className={cn(buttonVariants({ size: "lg" }), "w-full")}>
                Open workspace
              </Link>
            </div>
          ) : (
            <div className="mt-6 flex flex-col gap-6">
              <div>
                <h1 className="text-3xl font-semibold tracking-tight">{SIGN_IN_COPY.heading}</h1>
                <p className="mt-3 text-base text-muted-foreground">{SIGN_IN_COPY.description}</p>
              </div>

              {errorMessage && (
                <p role="alert" className="rounded-md bg-danger/10 px-3 py-2.5 text-sm text-danger">
                  {errorMessage}
                </p>
              )}

              {resolving ? (
                <div className="flex flex-col gap-3">
                  <p role="status" className="text-sm text-muted-foreground">
                    {SIGN_IN_COPY.checkingSession}
                  </p>
                  <Skeleton aria-hidden="true" className="h-12 w-full" />
                </div>
              ) : (
                <>
                  {isError && <p className="text-sm text-muted-foreground">{SIGN_IN_COPY.sessionNote}</p>}
                  <SignInProviders />
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
