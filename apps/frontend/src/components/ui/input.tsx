import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Shared field recipe for Input / Select / Textarea (UX-1C.2): `input`
 * background, the form-control boundary token (>= 3:1 on every surface),
 * 15px text, readable muted placeholder, the semantic focus ring with the
 * page-coloured offset, a token-based disabled look and an `aria-invalid`
 * border. Validation behaviour itself is untouched.
 */
export const fieldClassName =
  "w-full rounded-md border border-border-control bg-input px-3.5 text-[15px] text-foreground " +
  "placeholder:text-muted-foreground " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 " +
  "aria-[invalid=true]:border-danger-text " +
  "disabled:cursor-not-allowed disabled:border-border disabled:bg-muted disabled:text-muted-foreground";

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type, ...props }, ref) => (
    <input type={type} ref={ref} className={cn("flex h-11 py-2", fieldClassName, className)} {...props} />
  ),
);
Input.displayName = "Input";
