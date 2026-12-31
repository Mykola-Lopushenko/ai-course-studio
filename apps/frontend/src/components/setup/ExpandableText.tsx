import { useId, useState } from "react";
import { cn } from "@/lib/utils";

/** Texts longer than this get a "Show more" control; shorter ones are always shown whole. */
export const EXPANDABLE_TEXT_THRESHOLD = 280;

/**
 * Long free text with progressive disclosure. The COMPLETE text is always in the document (a CSS line clamp hides the
 * overflow visually), so nothing is truncated, changed or lost, and the toggle is a real button with `aria-expanded`.
 * Line breaks the user typed are preserved, and long unbroken strings (URLs, file names) wrap.
 */
export function ExpandableText({ text, className, clampClassName = "line-clamp-4" }: { text: string; className?: string; clampClassName?: string }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const long = text.length > EXPANDABLE_TEXT_THRESHOLD;

  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <p id={id} className={cn("w-full whitespace-pre-wrap break-words", long && !expanded && clampClassName, className)}>
        {text}
      </p>
      {long && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded((value) => !value)}
          className="inline-flex min-h-11 items-center rounded-md px-1 text-[14px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}
