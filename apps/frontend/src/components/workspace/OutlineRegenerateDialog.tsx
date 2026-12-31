import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { IconAlertTriangle } from "@/components/icons";
import type { UseStartGenerationResult } from "@/hooks/useGeneration";
import { useWorkspaceBalance } from "@/hooks/useBilling";

/**
 * Task 10/11 (Outline Workspace), decision 8/9: targeted module/lesson
 * regeneration goes through the SAME generic generation-quote/job pipeline
 * as every other stage (outline.controller.ts's doc comment) - this dialog
 * is the confirmation step in front of it: show the
 * backend-computed quote (estimatedCredits) and the workspace's current
 * available balance BEFORE any credits are reserved, with an explicit
 * confirm. No price/cost is computed here - both numbers come straight
 * from the backend (GenerationQuote.estimatedCredits,
 * WorkspaceCreditBalance.availableCredits).
 */
export function OutlineRegenerateDialog({
  open,
  onOpenChange,
  title,
  targetLabel,
  generation,
  stageInput,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** e.g. "Regenerate module" / "Regenerate lesson" */
  title: string;
  /** e.g. the module/lesson's current title, shown for context. */
  targetLabel: string;
  generation: UseStartGenerationResult;
  /** Extra stageInput merged with `instructions` when requesting the quote (e.g. { moduleId }). */
  stageInput: Record<string, unknown>;
}) {
  const [instructions, setInstructions] = useState("");
  // Task 10/11 regression fix: gate on `open` so this never fetches (or
  // crashes on an incomplete mock/response) while the dialog isn't shown
  // - see useBilling.ts's useWorkspaceBalance for the full rationale.
  const balance = useWorkspaceBalance(open);
  const { quote, isQuoting, isStarting, error, requestQuote, confirmQuote, clearQuote } = generation;

  // Request a fresh quote each time the dialog opens; discard it if closed
  // without confirming, so a stale/expired quote never lingers.
  useEffect(() => {
    if (open && !quote && !isQuoting) {
      void requestQuote(instructions.trim() ? { ...stageInput, instructions: instructions.trim() } : stageInput);
    }
  }, [open]);

  function handleOpenChange(next: boolean) {
    if (!next) clearQuote();
    onOpenChange(next);
  }

  async function handleConfirm() {
    await confirmQuote();
    onOpenChange(false);
  }

  // Defensive optional-chain all the way through: `balance.data` being
  // present never guarantees `.balance` is - e.g. before this fix, any
  // caller/mock that didn't exactly match the real backend's
  // `{ balance: {...} } ` response shape (billing.controller.ts's
  // `res.json({ balance })`) could leave `.balance` undefined and throw
  // here. Missing/incomplete balance data should just mean "don't show an
  // insufficient-balance warning yet," never a crash.
  const available = balance.data?.balance?.availableCredits;
  const insufficient = typeof available === "number" && quote != null && available < quote.estimatedCredits;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          Regenerating "{targetLabel}" replaces its current content with an AI-revised version. Everything else in
          the outline is left untouched.
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Instructions (optional)
          </label>
          <Textarea
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="e.g. Make this more beginner-friendly"
            rows={2}
          />
        </div>

        <div className="rounded-md border border-border bg-muted/40 p-3 text-sm">
          {isQuoting && <p className="text-muted-foreground">Getting a quote...</p>}
          {!isQuoting && quote && (
            <div className="flex flex-col gap-1">
              {/* Design decision 10: "Estimated cost" previously implied
                  the reserved ceiling IS the final charge. It isn't - the
                  backend quotes a conservative worst-case ceiling, reserves exactly that many credits, then charges
                  only what the real generation actually used and releases
                  the rest (see GenerationJobStatus's post-success summary).
                  This copy makes all three of those facts explicit: how
                  much may be reserved, that the final charge may be lower,
                  and that unused reserved credits come back. */}
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Estimated maximum</span>
                <span className="font-medium">{quote.estimatedCredits} credits</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {quote.estimatedCredits} credits will be reserved. The final charge may be lower - unused credits
                are released back to your balance after generation.
              </p>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Your available balance</span>
                <span className="font-medium">
                  {balance.isLoading ? "..." : available != null ? `${available} credits` : "Unknown"}
                </span>
              </div>
            </div>
          )}
        </div>

        {insufficient && (
          <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
            <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>This would exceed your available credit balance. You can still try - the job will fail to start if credits are insufficient.</span>
          </div>
        )}

        {error && <p className="text-sm text-danger">{error}</p>}
      </div>

      <DialogFooter>
        <Button variant="outline" onClick={() => handleOpenChange(false)} disabled={isStarting}>
          Cancel
        </Button>
        <Button onClick={handleConfirm} disabled={!quote || isQuoting || isStarting}>
          {isStarting ? "Starting..." : "Confirm and regenerate"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
