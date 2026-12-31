import { cn } from "@/lib/utils";

/** Uses the `interactive` surface: `muted` was nearly invisible (1.05-1.26:1 on the app surfaces). */
export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("animate-pulse rounded-md bg-interactive", className)} {...props} />;
}
