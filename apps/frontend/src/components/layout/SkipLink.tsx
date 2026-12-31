import { cn } from "@/lib/utils";

/**
 * First focusable element of a page. Visually hidden until focused. The click
 * is handled in JS (focus the target) so the URL hash never changes and the
 * router is not involved; the `href` remains as the no-script fallback.
 */
export function SkipLink({ targetId = "main-content", className }: { targetId?: string; className?: string }) {
  return (
    <a
      href={`#${targetId}`}
      onClick={(event) => {
        const target = document.getElementById(targetId);
        if (!target) return;
        event.preventDefault();
        target.focus();
        target.scrollIntoView?.({ block: "start" });
      }}
      className={cn(
        "sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-md",
        "focus:bg-primary focus:px-4 focus:py-2.5 focus:text-[15px] focus:font-medium focus:text-primary-foreground",
        "focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2",
        className,
      )}
    >
      Skip to main content
    </a>
  );
}
