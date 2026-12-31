import { Button } from "@/components/ui/button";
import type { UseStartGenerationPending } from "@/hooks/useGeneration";
import type { AcceptanceOutcomeKind } from "@/lib/pendingPaidAcceptance";

/**
 * UX-3C.5CD.FIX1 (F5). The honest state of a paid confirmation whose outcome is not (yet) known, or that was definitively refused. Shared by the brief-analysis confirmation and the AI
 * Learning Outcomes panel. Rules: an AMBIGUOUS acceptance is never worded as a definitive failure; nothing is started again automatically; "Check again" is a read-only lookup by quote
 * id; "Retry the same confirmation" re-sends the SAME persisted request (the server replays the accepted job or refuses - it can never open a second paid attempt).
 */
export const DEFINITIVE_ACCEPTANCE_MESSAGES: Record<Exclude<AcceptanceOutcomeKind, "ambiguous">, string> = {
  expired: "This estimate expired, so nothing was started or reserved. Request a new estimate to continue.",
  insufficient_credits: "Your available balance is lower than the amount that would be reserved, so nothing was started. Add credits, then request a new estimate.",
  superseded: "What this estimate was based on has changed, so nothing was started or reserved. Request a new estimate for the current version.",
  unavailable: "This isn't available right now, so nothing was started or reserved. You can keep working without it.",
  archived: "This course is archived, so nothing was started or reserved.",
  key_conflict: "This request no longer matches its estimate, so nothing was started. Request a new estimate.",
  rejected: "The request was refused, so nothing was started or reserved. You can request a new estimate.",
};

export function PendingAcceptanceNotice({ pending }: { pending: Partial<UseStartGenerationPending> | undefined }) {
  if (!pending || !pending.pendingAcceptance) return null;
  const { phase, lastDefinitive } = pending.pendingAcceptance;

  if (phase === "checking") {
    return (
      <p role="status" className="text-sm text-foreground-secondary">
        Checking whether your earlier confirmation went through…
      </p>
    );
  }

  if (phase === "unresolved") {
    return (
      <div role="alert" className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm" data-testid="pending-acceptance">
        <p>
          We couldn't confirm whether your request started. Credits may be reserved while we find out. <strong>Nothing will be started again automatically</strong>, and you
          won't be charged twice for the same confirmation.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => void pending.checkPendingAcceptance?.()}>
            Check again
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void pending.retryPendingAcceptance?.()}>
            Retry the same confirmation
          </Button>
        </div>
      </div>
    );
  }

  if (lastDefinitive && lastDefinitive !== "ambiguous") {
    return (
      <p role="alert" className="text-sm text-danger">
        {DEFINITIVE_ACCEPTANCE_MESSAGES[lastDefinitive]}
      </p>
    );
  }
  return null;
}
