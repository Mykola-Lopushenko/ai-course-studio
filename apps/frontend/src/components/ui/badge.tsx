import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

/**
 * Status presentation (UX-1C.2).
 *
 * The five original variants (`default | muted | success | warning | danger`)
 * are unchanged. The additive status variants share one recipe: a 6% tint of
 * the semantic colour behind the same semantic colour as text, with an inset
 * hairline ring of that colour. 6% (not the original 10%) is what keeps every
 * one of them at >= 4.5:1 on all four surfaces they sit on (page, surface,
 * raised, muted) in BOTH themes - `info`, `cancelled` and `generating` drop
 * below 4.5:1 at 10% on at least one surface. `ai` is a solid fill with ink
 * text because the AI accent (Tangerine #FF8C00) is not usable as text on
 * light surfaces.
 *
 * SUPPORTED SURFACES for the tinted variants (every variant except `ai`): page
 * background, surface, raised surface and muted surface. They are NOT verified
 * on `selected` or `interactive` surfaces, where several tinted variants fall
 * below 4.5:1 (especially in Dark). Do not place a tinted badge on those
 * surfaces without first adding a verified variant for that surface.
 */
const STATUS_BASE = "ring-1 ring-inset";

export const badgeVariants = cva(
  "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
  {
    variants: {
      variant: {
        default: "bg-primary/10 text-primary",
        muted: "bg-muted text-muted-foreground",
        success: "bg-success/10 text-success",
        warning: "bg-warning/10 text-warning",
        danger: "bg-danger/10 text-danger",
        info: `${STATUS_BASE} bg-info/[0.06] text-info ring-info/30`,
        pending: `${STATUS_BASE} bg-status-pending/[0.06] text-status-pending ring-status-pending/30`,
        generating: `${STATUS_BASE} bg-status-generating/[0.06] text-status-generating ring-status-generating/30`,
        stale: `${STATUS_BASE} bg-status-stale/[0.06] text-status-stale ring-status-stale/30`,
        cancelled: `${STATUS_BASE} bg-status-cancelled/[0.06] text-status-cancelled ring-status-cancelled/30`,
        approved: `${STATUS_BASE} bg-success/[0.06] text-success ring-success/30`,
        "needs-review": `${STATUS_BASE} bg-warning/[0.06] text-warning ring-warning/30`,
        ai: "bg-ai text-ai-ink",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
