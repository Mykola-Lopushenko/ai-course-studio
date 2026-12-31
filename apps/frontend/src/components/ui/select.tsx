import * as React from "react";
import { cn } from "@/lib/utils";
import { fieldClassName } from "@/components/ui/input";

/**
 * A plain native <select>, styled to match Input/Textarea. Task 2 only
 * needs a handful of small closed-choice fields (destination platform,
 * audience expertise level) - a full custom listbox component is a
 * speculative abstraction the product specification doesn't call for yet, so
 * this wraps the native element rather than introducing one.
 */
export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, children, ...props }, ref) => (
    <select ref={ref} className={cn("flex h-11 py-2", fieldClassName, className)} {...props}>
      {children}
    </select>
  ),
);
Select.displayName = "Select";
