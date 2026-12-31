import { Link } from "react-router-dom";
import { IconSearch } from "@/components/icons";
import { buttonVariants } from "@/components/ui/button";
import { PageContainer } from "@/components/layout/PageContainer";
import { cn } from "@/lib/utils";

/**
 * 404 content. `public` is rendered inside PublicLayout (recovery: Home);
 * `app` is rendered inside the authenticated shell (recovery: Dashboard and
 * Courses). Both recovery targets are existing routes that can not themselves
 * resolve to this view, so recovery can never loop.
 */
export function NotFoundView({ audience }: { audience: "public" | "app" }) {
  return (
    <PageContainer variant="narrow" className={audience === "public" ? "px-gutter py-16 sm:py-24" : "py-6 sm:py-10"}>
      <div className="flex flex-col items-center gap-5 rounded-xl border border-border bg-surface p-8 text-center shadow-sm sm:p-12">
        <span
          aria-hidden="true"
          className="flex h-14 w-14 items-center justify-center rounded-full bg-selected text-selected-foreground"
        >
          <IconSearch className="h-7 w-7" />
        </span>
        <div>
          <h1 className="text-[28px] font-semibold leading-tight tracking-tight lg:text-[32px]">Page not found</h1>
          <p className="mx-auto mt-2 max-w-md text-[15px] leading-relaxed text-muted-foreground sm:text-base">
            We couldn&apos;t find that page. The link may be out of date or the address may be mistyped.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-3">
          {audience === "public" ? (
            <Link to="/" className={cn(buttonVariants({ size: "lg" }))}>
              Back to home
            </Link>
          ) : (
            <>
              <Link to="/app" className={cn(buttonVariants({ size: "lg" }))}>
                Go to Dashboard
              </Link>
              <Link to="/app/courses" className={cn(buttonVariants({ variant: "outline", size: "lg" }))}>
                View courses
              </Link>
            </>
          )}
        </div>
      </div>
    </PageContainer>
  );
}
