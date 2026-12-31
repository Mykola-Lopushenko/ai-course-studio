import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { PageContainer } from "@/components/layout/PageContainer";
import { PageHeader } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/button";
import { BalanceOverview } from "@/components/billing/BalanceOverview";
import { CreditActivityPanel } from "@/components/billing/CreditActivityPanel";
import { CreditPackagesSection } from "@/components/billing/CreditPackagesSection";
import { useCheckoutGuard } from "@/components/billing/useCheckoutGuard";
import { creditHistoryKey, useCreditHistory, useWorkspaceBalance, workspaceBalanceKey } from "@/hooks/useBilling";

/**
 * Billing: credit balance, one-time credit packages and credit activity. Every
 * number comes from the backend (balance, catalog, ledger); nothing here
 * computes a balance, a price or a charge.
 *
 * The checkout guard is owned here, not in the packages section: BillingPage
 * stays mounted while the catalog loads, refreshes or errors, so none of those
 * transitions can reset an in-progress checkout.
 */
export function BillingPage() {
  const balance = useWorkspaceBalance(true);
  // "Credit activity" is collapsed by default and its query is gated on that
  // state, so opening Billing never fetches a ledger entry.
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const history = useCreditHistory(historyExpanded);
  const guard = useCheckoutGuard();

  const [searchParams, setSearchParams] = useSearchParams();
  const checkoutResult = searchParams.get("checkout"); // "success" | "cancel" | null
  const queryClient = useQueryClient();

  // Returning from the payment page is NOT proof the webhook has run: the
  // webhook and the redirect are independent, unordered deliveries. Re-read the
  // authoritative balance/history instead of assuming either outcome.
  useEffect(() => {
    if (checkoutResult === "success" || checkoutResult === "cancel") {
      queryClient.invalidateQueries({ queryKey: workspaceBalanceKey });
      queryClient.invalidateQueries({ queryKey: creditHistoryKey });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkoutResult]);

  function dismissCheckoutBanner() {
    const next = new URLSearchParams(searchParams);
    next.delete("checkout");
    setSearchParams(next, { replace: true });
  }

  return (
    <PageContainer className="flex flex-col gap-8 lg:gap-10">
      <PageHeader
        title="Billing"
        description="See your credit balance, add credits with a one-time purchase, and review recent credit activity."
      />

      {checkoutResult === "success" && (
        <div role="status" className="flex flex-col items-start gap-3 rounded-xl border border-primary/30 bg-primary/10 p-4 text-sm sm:p-5">
          <div>
            <p className="font-medium">Returned from checkout</p>
            <p className="mt-1 text-foreground-secondary">
              Credits are added only once payment is confirmed, which usually takes a few seconds. Your balance shows
              confirmed credits only.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={dismissCheckoutBanner}>
            Dismiss
          </Button>
        </div>
      )}
      {checkoutResult === "cancel" && (
        <div role="status" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-muted p-4 text-sm sm:p-5">
          <div>
            <p className="font-medium">Checkout cancelled.</p>
            <p className="mt-1 text-foreground-secondary">No charge was made and your balance is unchanged.</p>
          </div>
          <Button variant="outline" size="sm" onClick={dismissCheckoutBanner}>
            Dismiss
          </Button>
        </div>
      )}

      <BalanceOverview balance={balance} />
      <CreditPackagesSection guard={guard} />
      <CreditActivityPanel history={history} expanded={historyExpanded} onToggle={() => setHistoryExpanded((v) => !v)} />
    </PageContainer>
  );
}
