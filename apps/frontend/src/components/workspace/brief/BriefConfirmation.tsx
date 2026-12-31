import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { useKeepFocusClear } from "@/lib/useKeepFocusClear";
import type { ReviewCounts } from "./briefModel";

/** Confirmation: the real remaining count, why confirming is (un)available, and the existing action. Progress lives in the review header. */
export function BriefConfirmation({
  counts,
  canConfirm,
  isConfirming,
  blockedReason,
  error,
  onConfirm,
}: {
  counts: ReviewCounts;
  canConfirm: boolean;
  isConfirming: boolean;
  /** Why confirming is unsafe or misleading right now although the review may be complete (unsaved edits, a conflict, another operation...), in plain words; null when nothing blocks it. */
  blockedReason: string | null;
  error: string | null;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLElement | null>(null);
  useKeepFocusClear(ref);
  return (
    <section
      ref={ref}
      id="brief-section-confirm"
      aria-labelledby="brief-confirm-title"
      data-testid="brief-confirm-bar"
      className="sticky bottom-0 z-10 -mx-4 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-border bg-background/95 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur sm:-mx-6 sm:px-6 [@media(max-height:520px)]:static"
    >
      <h2 id="brief-confirm-title" className="sr-only">
        Confirm brief
      </h2>
      <p className="min-w-0 flex-1 text-sm text-foreground-secondary">
        {blockedReason !== null
          ? blockedReason
          : canConfirm
            ? "Everything is resolved. You can confirm this brief."
            : `${counts.remaining} ${counts.remaining === 1 ? "item still needs" : "items still need"} a decision before you can confirm.`}
      </p>
      {error && (
        <p role="alert" className="basis-full text-sm text-danger">
          {error}
        </p>
      )}
      <Button onClick={onConfirm} disabled={!canConfirm || isConfirming || blockedReason !== null} className="w-fit">
        {isConfirming ? "Confirming..." : "Confirm brief"}
      </Button>
    </section>
  );
}
