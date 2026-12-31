import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { useWorkspaceBalance } from "@/hooks/useBilling";
import type { UseStartGenerationExtras, UseStartGenerationPending, UseStartGenerationResult } from "@/hooks/useGeneration";
import { PendingAcceptanceNotice } from "./PendingAcceptanceNotice";

/**
 * UX-3C.5C/5D (section 9). The explicit paid confirmation for brief analysis (first run and re-run). It is deliberately isolated from the Outline dialog so Outline semantics are
 * unchanged. It never starts anything on its own: the estimate is requested by the caller's explicit click, the job is created ONLY by "Confirm and start", cancelling reserves
 * nothing, and after a failure a NEW estimate needs another explicit click here.
 *
 * Wording is limited to what the settlement contract guarantees: the estimate is the amount RESERVED; the final charge is the actual usage, capped at the reservation; the rest is
 * returned. A fixed price is never promised.
 */
export function BriefAnalysisConfirm({
  generation,
  kind,
  onClose,
  onRequestNewEstimate,
}: {
  generation: UseStartGenerationResult & UseStartGenerationExtras & Partial<UseStartGenerationPending>;
  kind: "initial" | "rerun";
  onClose: () => void;
  onRequestNewEstimate: () => void;
}) {
  const quote = generation.quote;
  const balance = useWorkspaceBalance(true);
  const available = balance.data?.balance?.availableCredits;
  const confirmingRef = useRef(false);
  const expired = quote !== null && new Date(quote.expiresAt).getTime() <= Date.now();
  const insufficient = typeof available === "number" && quote !== null && available < quote.estimatedCredits;

  async function confirm() {
    // Synchronous guard: a double-click in the same tick must not even call the hook twice (the stable per-quote key would replay it anyway).
    if (confirmingRef.current) return;
    confirmingRef.current = true;
    try {
      await generation.confirmQuote();
    } finally {
      confirmingRef.current = false;
    }
  }

  if (generation.isQuoting) {
    return (
      <p role="status" className="text-base text-foreground-secondary">
        Preparing your estimate…
      </p>
    );
  }

  const unresolved = generation.pendingAcceptance?.phase === "unresolved" || generation.pendingAcceptance?.phase === "checking";
  if (!quote && unresolved) {
    // After a reload / re-authentication the estimate is gone but the acceptance may not be: show ITS state (never a fresh paid attempt).
    return (
      <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4">
        <PendingAcceptanceNotice pending={generation} />
      </div>
    );
  }

  if (!quote) {
    return (
      <div role="alert" className="flex flex-col gap-3 rounded-lg border border-border bg-muted/40 p-4">
        <p className="text-base">{generation.error ?? "We couldn't prepare an estimate."} Nothing was reserved or charged.</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={onRequestNewEstimate}>
            Try again
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div role="group" aria-labelledby="analysis-confirm-title" className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4">
      <h3 id="analysis-confirm-title" className="text-base font-semibold">
        {kind === "rerun" ? "Re-run the brief analysis?" : "Start the brief analysis?"}
      </h3>
      <p className="text-base text-foreground-secondary">
        Up to <strong className="text-foreground">{quote.estimatedCredits}</strong> credits will be reserved while it runs. You're charged for the actual usage - never more than that
        - and unused credits are returned.
        {typeof available === "number" && (
          <>
            {" "}
            Your available balance is <strong className="text-foreground">{available}</strong> credits.
          </>
        )}
      </p>
      {kind === "rerun" && (
        <p className="text-sm text-foreground-secondary">
          The result is a new draft. Your confirmed brief stays in effect, and nothing downstream changes, until you review and confirm the draft.
        </p>
      )}
      {expired && (
        <p role="alert" className="text-sm text-danger">
          This estimate expired. Request a new one to continue.
        </p>
      )}
      {insufficient && (
        <p role="alert" className="text-sm text-danger">
          Your balance is lower than the amount that would be reserved.
        </p>
      )}
      {unresolved ? (
        <PendingAcceptanceNotice pending={generation} />
      ) : (
        <>
          <PendingAcceptanceNotice pending={generation} />
          {generation.error && !generation.pendingAcceptance?.lastDefinitive && (
            <p role="alert" className="text-sm text-danger">
              {generation.error} If you were charged nothing yet, you can confirm again - the same request is never started twice.
            </p>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={generation.isStarting || expired || insufficient} onClick={() => void confirm()}>
          {generation.isStarting ? "Starting…" : "Confirm and start"}
        </Button>
        {expired && (
          <Button size="sm" variant="outline" onClick={onRequestNewEstimate}>
            New estimate
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={generation.isStarting} onClick={onClose}>
          Cancel
        </Button>
      </div>
      <p className="text-xs text-foreground-secondary">Cancelling here reserves nothing.</p>
    </div>
  );
}
