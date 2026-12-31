import { useMutation, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type {
  CreateCheckoutResponse,
  CreditLedgerEntry,
  CreditPackage,
  WorkspaceCreditBalance,
} from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";

export const workspaceBalanceKey = ["workspace-credit-balance"] as const;
export const creditHistoryKey = ["workspace-credit-history"] as const;
export const creditCatalogKey = ["credit-catalog"] as const;

/** Entries-per-page for the Billing page's "Credit activity" list (`GET /api/billing/ledger`'s existing {cursor, limit} convention). */
const CREDIT_HISTORY_PAGE_SIZE = 20;

/**
 * Task 10/11 (Outline Workspace): the backend-provided credit balance, read
 * before a targeted module/lesson regeneration so the user can see
 * "this will cost N credits, you have M available" BEFORE confirming -
 * never computed/estimated on the frontend (see
 * OutlineRegenerateDialog.tsx). Same GET /api/billing/balance endpoint
 * BillingPage will eventually read from; staleTime kept short (not 0) so
 * opening several regenerate dialogs in a row doesn't refetch needlessly,
 * while still picking up a balance change soon after one job completes.
 */
export function useWorkspaceBalance(enabled = true) {
  return useQuery({
    queryKey: workspaceBalanceKey,
    queryFn: () => apiFetch<{ balance: WorkspaceCreditBalance }>("/api/billing/balance"),
    staleTime: 10_000,
    // UX-3C.5CD.R5.FIX/FIX2 F4: the app-wide default is refetchOnWindowFocus:false, so a second tab kept showing a balance another tab had already changed. Only THIS query
    // opts in, and with "always": plain `true` honours staleTime, so returning to a tab within 10 s of its last read (the usual case right after a paid operation in the other tab)
    // would still show the old number. Returning to the tab (or the page becoming visible) re-reads GET /api/billing/balance - the server's answer for the CURRENT session, never
    // a value copied between tabs. TanStack dedupes while a read is in flight, so rapid tab switching cannot stack requests; there is no polling and nothing loops.
    // Logout clears the whole cache (auth-context), and `enabled` keeps a signed-out or not-ready session from reading at all.
    refetchOnWindowFocus: "always",
    // Task 10/11 regression fix: this query previously had no `enabled`
    // gate, so it fired as soon as OutlineRegenerateDialog mounted -
    // which, since the dialog component itself is always mounted (just
    // hidden) rather than conditionally rendered, meant it fired on every
    // Outline workspace render, whether or not the user ever opened a
    // regenerate dialog. Gating it on `open` (same `enabled: Boolean(...)`
    // convention already used by every other query hook in this file's
    // siblings - useCourses/useGeneration/useOutline/useScripts/etc.)
    // means the balance is only fetched when it's actually about to be
    // shown. Defaults to `true` for any future caller that wants it
    // unconditionally.
    enabled,
  });
}

/**
 * TASK 13A (Billing Foundation + User-Facing Credits): the authoritative,
 * server-derived credit activity feed for the Billing page's "Credit
 * activity" section - GET /api/billing/ledger's existing {cursor, limit}
 * pagination convention (billing.ts's listLedgerQuerySchema), read as an
 * infinite list rather than re-implemented client-side: nothing here
 * computes amounts, signs or labels - see packages/shared's
 * creditTransactionDisplay/creditTransactionLabel for that, applied at
 * render time in BillingPage.tsx. This is the first frontend consumer of
 * this cursor convention (no existing "Load more" pattern to match), so
 * `useInfiniteQuery` was chosen as the idiomatic React Query fit for a
 * `{cursor, limit}` -> `{entries, nextCursor}` API shape.
 *
 * TASK 13A (final UI polish): `enabled` defaults to `true` for any caller
 * that wants the first page eagerly, but BillingPage's "Credit activity"
 * section is collapsed by default and passes `enabled: false` until the
 * user clicks "View credit history" - so opening the Billing page alone
 * never fetches a single ledger entry, only the balance. The existing
 * `enabled: Boolean(...)` gate convention (see useWorkspaceBalance above)
 * is reused rather than introduced.
 */
export function useCreditHistory(enabled = true) {
  return useInfiniteQuery({
    queryKey: creditHistoryKey,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
      apiFetch<{ entries: CreditLedgerEntry[]; nextCursor: string | null }>(
        `/api/billing/ledger?limit=${CREDIT_HISTORY_PAGE_SIZE}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled,
  });
}

// TASK 13B (Credit Packages + Stripe Checkout) ------------------------------

/**
 * The server-controlled catalog (GET /api/billing/catalog) - near-static,
 * so a longer staleTime than the balance/history queries above is fine; the
 * catalog only changes when a deploy changes it, never as a side effect of
 * anything the user does in this session.
 */
export function useCreditCatalog() {
  return useQuery({
    queryKey: creditCatalogKey,
    queryFn: () => apiFetch<{ packages: CreditPackage[] }>("/api/billing/catalog"),
    staleTime: 5 * 60_000,
  });
}

/**
 * Creates a Stripe Checkout Session for one package and redirects the
 * browser to it. Deliberately does NOT touch the balance/history query
 * cache on success - no optimistic credit increase (TASK 13B §10: "no
 * optimistic balance increase before payment confirmation"). The
 * authoritative balance only updates once the webhook has actually granted
 * the credits and the user is back on /app/billing (see BillingPage.tsx's
 * return-from-Stripe handling, which refetches balance/history itself).
 */
export function useCreateCheckout() {
  return useMutation({
    mutationFn: (packageId: string) =>
      apiFetch<CreateCheckoutResponse>("/api/billing/checkout", {
        method: "POST",
        body: JSON.stringify({ packageId }),
      }),
    onSuccess: (data) => {
      window.location.href = data.checkoutUrl;
    },
  });
}
