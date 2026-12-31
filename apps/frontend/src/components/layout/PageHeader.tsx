import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Page heading block: the page's single `h1`, an optional description and an
 * optional actions area that wraps under the title on narrow screens. Only
 * use it where the page has no `h1` of its own.
 */
export function PageHeader({
  title,
  description,
  actions,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between", className)}>
      <div className="min-w-0">
        <h1 className="text-[28px] font-semibold leading-tight tracking-tight lg:text-[32px]">{title}</h1>
        {description && (
          <p className="mt-2 max-w-prose text-[15px] leading-relaxed text-muted-foreground sm:text-base">{description}</p>
        )}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-3">{actions}</div>}
    </div>
  );
}
