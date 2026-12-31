import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { creditCatalogKey, workspaceBalanceKey } from "@/hooks/useBilling";
import { CreditPill } from "@/components/layout/CreditPill";
import { jsonResponse, renderWithApp, makeClient } from "../../tests/shellHelpers";
import {
  assertNoUnexpectedRequests,
  balanceResponse,
  CATALOG,
  deferred,
  NOW,
  renderBilling,
  stubBillingApi,
} from "@/components/billing/billingTestHelpers";
import { BillingPage } from "./BillingPage";

/**
 * UX-2EF: balance, catalog and credit-activity states. Strict fetch stubs (an
 * unexpected request fails the test), controlled promises for anything
 * order-sensitive, no sleeps.
 */
afterEach(() => {
  vi.unstubAllGlobals();
  assertNoUnexpectedRequests();
});

function expectNoUnexpected(api: ReturnType<typeof stubBillingApi>) {
  expect(api.unexpected).toEqual([]);
}

describe("BillingPage balance", () => {
  it("shows the real available and reserved credits, including a reserved zero", async () => {
    const api = stubBillingApi();
    api.handlers["GET /api/billing/balance"] = () => balanceResponse(7, 0);
    renderBilling(<BillingPage />);

    const overview = await screen.findByRole("region", { name: /credit balance/i });
    expect(await within(overview).findByText("7")).toBeInTheDocument();
    expect(within(overview).getByText("0")).toBeInTheDocument();
    expect(within(overview).getByText(/temporarily held for generations in progress/i)).toBeInTheDocument();
    expectNoUnexpected(api);
  });

  it("shows skeletons - never a zero - while the balance is loading", async () => {
    const api = stubBillingApi();
    api.handlers["GET /api/billing/balance"] = () => new Promise<Response>(() => {});
    renderBilling(<BillingPage />);

    const overview = await screen.findByRole("region", { name: /credit balance/i });
    expect(within(overview).queryByText("0")).not.toBeInTheDocument();
    expect(within(overview).queryByText(/available credits/i)).not.toBeInTheDocument();
    expect(within(overview).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows one error with a working, stable Retry after an initial failure", async () => {
    const api = stubBillingApi();
    const retryGate = deferred<Response>();
    let balanceCalls = 0;
    api.handlers["GET /api/billing/balance"] = () => {
      balanceCalls += 1;
      return balanceCalls === 1 ? jsonResponse({ error: { message: "internal detail" } }, 500) : retryGate.promise;
    };
    renderBilling(<BillingPage />);

    const retry = await screen.findByRole("button", { name: /retry loading your balance/i });
    expect(screen.getAllByText(/could not load your balance/i)).toHaveLength(1);
    // The live region is the message itself, so a Retry label change cannot re-announce it.
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/could not load your balance/i);
    expect(within(alert).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(/internal detail/i)).not.toBeInTheDocument();

    fireEvent.click(retry);

    // While retrying: the same button (not remounted), still busy, error view kept - no skeleton flicker.
    const retrying = await screen.findByRole("button", { name: /retrying/i });
    expect(retrying).toBe(retry);
    expect(retrying).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText(/could not load your balance/i)).toBeInTheDocument();

    // A second click while pending joins the in-flight request instead of starting another.
    fireEvent.click(retrying);
    expect(api.count("GET", "/api/billing/balance")).toBe(2);

    retryGate.resolve(balanceResponse(42, 3));
    expect(await screen.findByText("42")).toBeInTheDocument();
    expect(screen.queryByText(/could not load your balance/i)).not.toBeInTheDocument();
    expectNoUnexpected(api);
  });

  it("keeps the cached balance when a background refresh fails, and recovers with Retry", async () => {
    const api = stubBillingApi();
    let balanceCalls = 0;
    api.handlers["GET /api/billing/balance"] = () => {
      balanceCalls += 1;
      return balanceCalls === 1 ? jsonResponse({ error: { message: "down" } }, 500) : balanceResponse(60, 4);
    };
    const client = makeClient();
    // Stale cached data: the mount refetch runs (and fails) while the numbers stay visible.
    client.setQueryData(workspaceBalanceKey, { balance: { availableCredits: 55, reservedCredits: 5, updatedAt: NOW } }, { updatedAt: Date.now() - 60_000 });
    renderBilling(<BillingPage />, { client });

    expect(await screen.findByText(/couldn.t refresh your balance/i)).toBeInTheDocument();
    expect(screen.getByText("55")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.queryByText(/could not load your balance/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /retry refreshing your balance/i }));
    expect(await screen.findByText("60")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/couldn.t refresh your balance/i)).not.toBeInTheDocument());
  });

  it("shares one balance query (and one request) with the header credit pill", async () => {
    const api = stubBillingApi();
    api.handlers["GET /api/billing/balance"] = () => balanceResponse(340, 0);
    const { client } = renderWithApp(
      <>
        <CreditPill />
        <BillingPage />
      </>,
      { route: "/app/billing" },
    );

    await screen.findByRole("link", { name: /credits: 340 available/i });
    const overview = await screen.findByRole("region", { name: /credit balance/i });
    expect(await within(overview).findByText("340")).toBeInTheDocument();
    expect(api.count("GET", "/api/billing/balance")).toBe(1);
    expect(client.getQueryCache().findAll({ queryKey: workspaceBalanceKey })).toHaveLength(1);
  });
});

describe("BillingPage catalog", () => {
  it("renders the server's names, descriptions, quantities and prices, grouped by kind in server order", async () => {
    const api = stubBillingApi();
    // Deliberately not the reference catalog: proves nothing is hardcoded. Interleaved kinds prove grouping.
    api.handlers["GET /api/billing/catalog"] = () =>
      jsonResponse({
        packages: [
          { id: "topup_500", kind: "topup", name: "Alpha Top-up", description: "Alpha top-up description.", credits: 555, priceUsdCents: 1234, currency: "usd" },
          { id: "starter", kind: "package", name: "Zeta Pack", description: "Zeta description.", credits: 120, priceUsdCents: 250, currency: "usd" },
          { id: "short", kind: "package", name: "Beta Pack", description: "Beta description.", credits: 2500, priceUsdCents: 99900, currency: "usd" },
          { id: "topup_1000", kind: "topup", name: "Gamma Top-up", description: "Gamma top-up description.", credits: 1111, priceUsdCents: 5, currency: "usd" },
        ],
      });
    renderBilling(<BillingPage />);

    await screen.findByText("Zeta Pack");
    expect(screen.getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual([
      "Zeta Pack",
      "Beta Pack",
      "Alpha Top-up",
      "Gamma Top-up",
    ]);
    expect(screen.getByText("Zeta description.")).toBeInTheDocument();
    expect(screen.getByText("$2.50")).toBeInTheDocument();
    expect(screen.getByText("120 credits")).toBeInTheDocument();
    expect(screen.getByText("$999.00")).toBeInTheDocument();
    expect(screen.getByText("2,500 credits")).toBeInTheDocument();
    expect(screen.getByText("Alpha top-up description.")).toBeInTheDocument();
    expect(screen.getByText("$12.34")).toBeInTheDocument();
    expect(screen.getByText("555 credits")).toBeInTheDocument();
    expect(screen.getByText("$0.05")).toBeInTheDocument();
    // No per-credit rate, saving or recommendation anywhere.
    expect(screen.queryByText(/per credit|save|% off|discount|popular|best value|recommended/i)).not.toBeInTheDocument();
  });

  it("gives every purchase control a package-specific accessible name that starts with its visible label", async () => {
    stubBillingApi();
    renderBilling(<BillingPage />);

    await screen.findByText("Starter Pack");
    const buttons = screen.getAllByRole("button", { name: /^buy credits for /i });
    expect(buttons).toHaveLength(CATALOG.length);
    for (const pkg of CATALOG) {
      const button = screen.getByRole("button", { name: `Buy credits for ${pkg.name}` });
      expect(button.textContent?.startsWith("Buy credits")).toBe(true);
    }
  });

  it("shows skeleton placeholders while the catalog loads (no package headings yet)", async () => {
    const api = stubBillingApi();
    api.handlers["GET /api/billing/catalog"] = () => new Promise<Response>(() => {});
    renderBilling(<BillingPage />);

    await screen.findByRole("heading", { name: "Add credits", level: 2 });
    expect(screen.queryByText("Course packages")).not.toBeInTheDocument();
    expect(screen.queryByText("Additional credits")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a catalog error with Retry, and renders the packages after a successful retry", async () => {
    const api = stubBillingApi();
    let catalogCalls = 0;
    api.handlers["GET /api/billing/catalog"] = () => {
      catalogCalls += 1;
      return catalogCalls === 1 ? jsonResponse({ error: { message: "nope" } }, 500) : jsonResponse({ packages: CATALOG });
    };
    renderBilling(<BillingPage />);

    expect(await screen.findByText("Could not load available packages.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /retry loading packages/i }));
    expect(await screen.findByText("Starter Pack")).toBeInTheDocument();
    expect(screen.queryByText("Could not load available packages.")).not.toBeInTheDocument();
  });

  it("shows an empty state when the catalog has no packages", async () => {
    const api = stubBillingApi();
    api.handlers["GET /api/billing/catalog"] = () => jsonResponse({ packages: [] });
    renderBilling(<BillingPage />);

    expect(await screen.findByText(/no credit packages are available right now/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /buy credits/i })).not.toBeInTheDocument();
  });

  it("keeps showing cached packages if the catalog refresh fails", async () => {
    const api = stubBillingApi();
    api.handlers["GET /api/billing/catalog"] = () => jsonResponse({ error: { message: "x" } }, 500);
    const client = makeClient();
    // Stale (older than the 5 minute staleTime) cached catalog: the mount refetch runs and fails.
    client.setQueryData(creditCatalogKey, { packages: CATALOG }, { updatedAt: Date.now() - 10 * 60_000 });
    renderBilling(<BillingPage />, { client });

    expect(await screen.findByText("Starter Pack")).toBeInTheDocument();
    await waitFor(() => expect(api.count("GET", "/api/billing/catalog")).toBe(1));
    expect(screen.getByText("Starter Pack")).toBeInTheDocument();
    expect(screen.queryByText("Could not load available packages.")).not.toBeInTheDocument();
  });
});

describe("BillingPage credit activity", () => {
  const entry = (id: string, amount = 10) => ({ id, type: "grant", amount, jobId: null, quoteId: null, stage: null, createdAt: NOW });

  it("reports an initial ledger failure with Retry and recovers to the empty state", async () => {
    const api = stubBillingApi();
    let ledgerCalls = 0;
    api.handlers["GET /api/billing/ledger"] = () => {
      ledgerCalls += 1;
      return ledgerCalls === 1 ? jsonResponse({ error: { message: "x" } }, 500) : jsonResponse({ entries: [], nextCursor: null });
    };
    renderBilling(<BillingPage />);

    fireEvent.click(await screen.findByRole("button", { name: /view credit history/i }));
    expect(await screen.findByText(/could not load your credit activity/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /retry loading credit activity/i }));
    expect(await screen.findByText("No activity yet")).toBeInTheDocument();
  });

  it("keeps already loaded entries when the next page fails, and recovers with Try again", async () => {
    const api = stubBillingApi();
    let secondPageCalls = 0;
    api.handlers["GET /api/billing/ledger"] = (call) => {
      if (!call.search.includes("cursor=")) return jsonResponse({ entries: [entry("e1", 10)], nextCursor: "e1" });
      secondPageCalls += 1;
      return secondPageCalls === 1
        ? jsonResponse({ error: { message: "x" } }, 500)
        : jsonResponse({ entries: [entry("e0", 5)], nextCursor: null });
    };
    renderBilling(<BillingPage />);

    fireEvent.click(await screen.findByRole("button", { name: /view credit history/i }));
    expect(await screen.findByText("+10")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));

    expect(await screen.findByText(/could not load more activity/i)).toBeInTheDocument();
    expect(screen.getByText("+10")).toBeInTheDocument(); // loaded row retained
    expect(screen.queryByText(/could not load your credit activity/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /try again loading more activity/i }));
    expect(await screen.findByText("+5")).toBeInTheDocument();
    expect(screen.getByText("+10")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/could not load more activity/i)).not.toBeInTheDocument());
  });

  it("never fetches the ledger until the section is expanded", async () => {
    const api = stubBillingApi();
    renderBilling(<BillingPage />);
    await screen.findByText("Starter Pack");
    expect(api.count("GET", "/api/billing/ledger")).toBe(0);
  });
});

describe("BillingPage Stripe return", () => {
  it("refetches the authoritative balance on a success return (and only that - history stays collapsed)", async () => {
    const api = stubBillingApi();
    api.handlers["GET /api/billing/balance"] = () => balanceResponse(99, 0);
    const client = makeClient();
    // Fresh cache: no mount fetch, so the only balance request is the return invalidation.
    client.setQueryData(workspaceBalanceKey, { balance: { availableCredits: 10, reservedCredits: 0, updatedAt: NOW } });
    renderBilling(<BillingPage />, { route: "/app/billing?checkout=success", client });

    expect(await screen.findByText("99")).toBeInTheDocument();
    expect(api.count("GET", "/api/billing/balance")).toBe(1);
    expect(api.count("GET", "/api/billing/ledger")).toBe(0);
    expect(screen.getByText(/returned from checkout/i)).toBeInTheDocument();
  });

  it("dismisses the return banner", async () => {
    stubBillingApi();
    renderBilling(<BillingPage />, { route: "/app/billing?checkout=cancel" });

    expect(await screen.findByText(/checkout cancelled/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText(/checkout cancelled/i)).not.toBeInTheDocument());
  });
});
