import * as React from "react";
import { cn } from "@/lib/utils";
import { fieldClassName } from "@/components/ui/input";

/** Keeps its flexible height (`min-h-24`, user-resizable) - no fixed 44px height. */
export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea ref={ref} className={cn("flex min-h-24 py-2.5 leading-normal", fieldClassName, className)} {...props} />
));
Textarea.displayName = "Textarea";
