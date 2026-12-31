import { useRef } from "react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useKeepFocusClear } from "@/lib/useKeepFocusClear";
import type { SaveStatus } from "./intakeSaveStatus";

/**
 * UX-3C.5B. The sticky action bar of the workspace: messages that must stay visible, a live status line, Back on the left, and the secondary and primary actions on the right.
 *
 * Safety (the bar must never hide what the user is working on):
 * - it is `sticky bottom-0` INSIDE the workspace, so at the end of the form it rests in the normal flow and covers nothing;
 * - on a short viewport (height <= 520px, e.g. a phone in landscape or with the keyboard open) it stops sticking and scrolls with the page;
 * - it sits below dialogs and the app header in the stacking order (z-10) and respects the bottom safe-area inset;
 * - the form carries a scroll margin (see the wizard) AND `useKeepFocusClear` scrolls a focused control clear of the bar and the header, so Tab and
 *   Shift+Tab can always reach a fully visible control (WCAG 2.4.11).
 *
 * `alerts` are the role="alert" panels. They live in the bar so a failure stays in view wherever the page is scrolled; the bar caps their height
 * (they scroll inside it only when unusually long) and nothing here moves focus.
 */
export function IntakeActionBar({
  status,
  alerts,
  back,
  secondary,
  primary,
  note,
}: {
  status: SaveStatus;
  alerts?: ReactNode;
  /** The Back action (left). */
  back?: ReactNode;
  /** Quieter actions beside the primary one: Save for later or Cancel. */
  secondary: ReactNode;
  primary: ReactNode;
  /** Context for the final action (what finishing does). */
  note?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useKeepFocusClear(ref);
  return (
    <div
      ref={ref}
      data-testid="intake-action-bar"
      className={cn(
        "sticky bottom-0 z-10 flex flex-col gap-3 rounded-b-3xl border-t border-border bg-surface px-5 py-4 shadow-[0_-12px_16px_-12px_hsl(var(--background)/0.55)] sm:px-8 lg:rounded-bl-none",
        "pb-[max(1rem,env(safe-area-inset-bottom))] [@media(max-height:520px)]:static",
      )}
    >
      {alerts && <div className="flex max-h-48 flex-col gap-2 overflow-y-auto overscroll-contain">{alerts}</div>}
      {note && <div className="text-[14px] leading-relaxed text-muted-foreground">{note}</div>}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col-reverse gap-3 sm:flex-row sm:items-center sm:gap-4">
          {back}
          <div role="status" aria-live="polite" className="flex min-h-5 min-w-0 flex-col gap-0.5 text-[14px]">
            {status.text !== "" && (
              <span
                data-status={status.kind}
                className={status.kind === "saved" ? "font-medium text-success" : status.kind === "unsaved" ? "font-medium text-foreground-secondary" : "text-muted-foreground"}
              >
                {status.text}
              </span>
            )}
            {status.failure && <span className="text-danger">{status.failure}</span>}
          </div>
        </div>
        <div className="order-first flex flex-col-reverse gap-3 sm:order-none sm:flex-row sm:items-center">
          {secondary}
          {primary}
        </div>
      </div>
    </div>
  );
}
