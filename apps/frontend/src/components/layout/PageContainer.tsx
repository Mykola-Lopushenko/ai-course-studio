import * as React from "react";
import { cn } from "@/lib/utils";

const WIDTHS = {
  /** Default content width. */
  default: "max-w-[1280px]",
  /** Forms and single-column pages. */
  narrow: "max-w-3xl",
  /** Up to the existing content cap (1440px). */
  wide: "max-w-content",
} as const;

export interface PageContainerProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: keyof typeof WIDTHS;
}

/**
 * Centred, width-capped page body. It adds no horizontal padding: the shell's
 * `main` already applies the responsive `--page-gutter` token.
 */
export function PageContainer({ variant = "default", className, ...props }: PageContainerProps) {
  return <div className={cn("mx-auto w-full", WIDTHS[variant], className)} {...props} />;
}
