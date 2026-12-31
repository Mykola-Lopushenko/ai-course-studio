import type { ReactNode } from "react";
import { IconAlertTriangle } from "@/components/icons";
import { cn } from "@/lib/utils";

/**
 * UX-3C.5B. One consistent panel for the page's messages. Presentation only: the caller decides what is said and passes `role="alert"` for
 * a failure that must be announced. The tone changes the accent only, never the meaning of the text.
 */
export function IntakeNotice({
  tone,
  role,
  children,
  actions,
  className,
}: {
  tone: "info" | "warning" | "danger";
  role?: "alert" | "status";
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role={role}
      className={cn(
        "flex items-start gap-3 rounded-xl border px-4 py-3 text-[15px] leading-relaxed",
        tone === "info" && "border-border bg-muted/50 text-foreground-secondary",
        tone === "warning" && "border-warning/40 bg-warning/10 text-foreground",
        tone === "danger" && "border-danger/40 bg-danger/10 text-danger",
        className,
      )}
    >
      {tone !== "info" && <IconAlertTriangle aria-hidden="true" className={cn("mt-0.5 h-5 w-5 shrink-0", tone === "warning" && "text-warning")} />}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="min-w-0 break-words">{children}</div>
        {actions}
      </div>
    </div>
  );
}
