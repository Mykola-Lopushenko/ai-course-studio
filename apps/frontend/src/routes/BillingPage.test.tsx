import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BillingPage } from "./BillingPage";

function renderWithQueryClient(ui: React.ReactElement, initialEntries: string[] = ["/app/billing"]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={initialEntries}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const now = new Date().toISOString();

function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

const DEFAULT_CATALOG = [
  {
    id: "starter",
    kind: "package",
    name: "Starter Pack",
    description: "Course outline and one lesson.",
    credits: 100,
    priceUsdCents: 100,
    currency: "usd",
  },
  {
    id: "short",
    kind: "package",
    name: "Short Course Pack",
    description: "A complete short course.",
    credits: 1000,
    priceUsdCents: 1000,
    currency: "usd",
  },
  {
    id: "medium",
    kind: "package",
    name: "Medium Course Pack",
    description: "A complete medium course.",
    credits: 4000,
    priceUsdCents: 4000,
    currency: "usd",
  },
  {
    id: "topup_500",
    kind: "topup",
    name: "500 Additional Credits",
    description: "Top up 500 credits.",
    credits: 500,
    priceUsdCents: 500,
    currency: "usd",
  },
  {
    id: "topup_1000",
    kind: "topup",
    name: "1,000 Additional Credits",
    description: "Top up 1,000 credits.",
    credits: 1000,
    priceUsdCents: 1000,
    currency: "usd",
  },
  {
    id: "topup_2000",
    kind: "topup",
    name: "2,000 Additional Credits",
    description: "Top up 2,000 credits.",
    credits: 2000,
    priceUsdCents: 2000,
    currency: "usd",
  },
];

/** Clicks the "View credit history" disclosure button and waits for it to flip to "Hide credit history". */
async function expandHistory() {
  const toggle = await screen.findByRole("button", { name: /view credit history/i });
  toggle.click();
  await screen.findByRole("button", { name: /hide credit history/i });
}

/**
 * TASK 13A (Billing Foundation + User-Facing Credits) and TASK 13B (Credit
 * Packages + Stripe Checkout) frontend tests. Task 13A's coverage (balance/
 * reserved rendering, history disclosure + pagination, entry representation,
 * loading/empty/error states) is unchanged below; Task 13B adds catalog
 * rendering, checkout creation (loading/disabled/error/redirect, no
 * optimistic balance bump), and success/cancel return-from-Stripe copy.
 * The former "no purchase controls" test is INTENTIONALLY removed - 13A
 * explicitly deferred purchase UI to 13B, which this now is.
 */
/** Requests to anything but the billing endpoints below; asserted empty after every test. */
const unexpectedRequests: string[] = [];
function unexpectedRequest(input: RequestInfo | URL) {
  unexpectedRequests.push(String(input));
  return jsonResponse({ error: { message: "unexpected request" } }, 404);
}

describe("BillingPage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    // splice clears the list first, so one failure cannot leak into the next test.
    expect(unexpectedRequests.splice(0), "requests to endpoints the test did not expect").toEqual([]);
  });

  function stubFetch(handlers: {
    balance?: { availableCredits: number; reservedCredits: number } | "error" | "pending";
    history?: { entries: unknown[]; nextCursor: string | null } | "error" | "pending";
    catalog?: unknown[] | "error" | "pending";
  }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);

        if (url.includes("/billing/balance")) {
          if (handlers.balance === "error") return jsonResponse({ error: "failed" }, 500);
          if (handlers.balance === "pending") return new Promise(() => {}); // never resolves
          return jsonResponse({ balance: { ...handlers.balance, updatedAt: now } });
        }

        if (url.includes("/billing/ledger")) {
          if (handlers.history === "error") return jsonResponse({ error: "failed" }, 500);
          if (handlers.history === "pending") return new Promise(() => {});
          return jsonResponse(handlers.history);
        }

        if (url.includes("/billing/catalog")) {
          if (handlers.catalog === "error") return jsonResponse({ error: "failed" }, 500);
          if (handlers.catalog === "pending") return new Promise(() => {});
          return jsonResponse({ packages: handlers.catalog ?? DEFAULT_CATALOG });
        }

        return unexpectedRequest(input);
      }),
    );
  }

  // 1 & 2: available + reserved credits render from real API data, not hardcoded.
  it("renders available and reserved credits from the balance API", async () => {
    stubFetch({
      balance: { availableCredits: 340, reservedCredits: 25 },
      history: { entries: [], nextCursor: null },
    });

    renderWithQueryClient(<BillingPage />);

    await waitFor(() => expect(screen.getByText("340")).toBeInTheDocument());
    expect(screen.getByText("25")).toBeInTheDocument();
    // Reserved-credits copy is plain-language, not accounting jargon, and
    // never implies the credits are already permanently spent.
    expect(screen.getByText(/temporarily held/i)).toBeInTheDocument();
  });

  it("renders credit activity collapsed by default and does not fetch history until expanded", async () => {
    let historyFetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/billing/balance")) {
          return jsonResponse({ balance: { availableCredits: 10, reservedCredits: 0, updatedAt: now } });
        }
        if (url.includes("/billing/ledger")) {
          historyFetchCount += 1;
          return jsonResponse({ entries: [], nextCursor: null });
        }
        if (url.includes("/billing/catalog")) {
          return jsonResponse({ packages: DEFAULT_CATALOG });
        }
        return unexpectedRequest(input);
      }),
    );

    renderWithQueryClient(<BillingPage />);
    await waitFor(() => expect(screen.getByText("10")).toBeInTheDocument());

    const toggle = screen.getByRole("button", { name: /view credit history/i });
    expect(toggle).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("No activity yet")).not.toBeInTheDocument();
    expect(historyFetchCount).toBe(0);
  });

  it("reveals credit history when 'View credit history' is clicked, and can be hidden again", async () => {
    stubFetch({
      balance: { availableCredits: 100, reservedCredits: 0 },
      history: {
        entries: [{ id: "e1", type: "grant", amount: 500, jobId: null, quoteId: null, stage: null, createdAt: now }],
        nextCursor: null,
      },
    });

    renderWithQueryClient(<BillingPage />);
    await waitFor(() => expect(screen.getByText("100")).toBeInTheDocument());

    await expandHistory();
    expect(await screen.findByText("Credits added")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /hide credit history/i })).toHaveAttribute("aria-expanded", "true");

    screen.getByRole("button", { name: /hide credit history/i }).click();

    expect(await screen.findByRole("button", { name: /view credit history/i })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByText("Credits added")).not.toBeInTheDocument();
  });

  it("renders credit activity with positive, negative, and reserved entries represented differently", async () => {
    stubFetch({
      balance: { availableCredits: 100, reservedCredits: 20 },
      history: {
        entries: [
          { id: "e1", type: "grant", amount: 500, jobId: null, quoteId: null, stage: null, createdAt: now },
          { id: "e2", type: "charge", amount: 80, jobId: "job-1", quoteId: null, stage: "script", createdAt: now },
          { id: "e3", type: "reserve", amount: 20, jobId: "job-2", quoteId: null, stage: "slides", createdAt: now },
        ],
        nextCursor: null,
      },
    });

    renderWithQueryClient(<BillingPage />);
    await expandHistory();

    expect(await screen.findByText("Credits added")).toBeInTheDocument();
    expect(screen.getByText("+500")).toBeInTheDocument();

    expect(screen.getByText("Script generation")).toBeInTheDocument();
    expect(screen.getByText("-80")).toBeInTheDocument();

    expect(screen.getByText("Reserved for Slides generation")).toBeInTheDocument();
    expect(screen.getByText("20 held")).toBeInTheDocument();
  });

  it("labels a RELEASE entry as unused credits released, never the bare stage name", async () => {
    stubFetch({
      balance: { availableCredits: 100, reservedCredits: 0 },
      history: {
        entries: [
          { id: "e1", type: "release", amount: 1, jobId: "job-1", quoteId: null, stage: "script_edit", createdAt: now },
        ],
        nextCursor: null,
      },
    });

    renderWithQueryClient(<BillingPage />);
    await expandHistory();

    expect(await screen.findByText("Unused credits released — AI script edit")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.queryByText("AI script edit")).not.toBeInTheDocument();
  });

  it("renders an ADJUSTMENT entry neutrally - no + or - sign", async () => {
    stubFetch({
      balance: { availableCredits: 100, reservedCredits: 0 },
      history: {
        entries: [{ id: "e1", type: "adjustment", amount: 25, jobId: null, quoteId: null, stage: null, createdAt: now }],
        nextCursor: null,
      },
    });

    renderWithQueryClient(<BillingPage />);
    await expandHistory();

    expect(await screen.findByText("Balance adjustment")).toBeInTheDocument();
    expect(screen.getByText("25 credits")).toBeInTheDocument();
    expect(screen.queryByText("+25")).not.toBeInTheDocument();
    expect(screen.queryByText("-25")).not.toBeInTheDocument();
  });

  it("shows loading skeletons while balance is in flight", () => {
    stubFetch({ balance: "pending", history: "pending", catalog: "pending" });

    renderWithQueryClient(<BillingPage />);

    expect(screen.getByText("Billing")).toBeInTheDocument();
    expect(screen.queryByText(/temporarily held/i)).not.toBeInTheDocument();
  });

  it("shows an empty state when there is no credit activity yet", async () => {
    stubFetch({
      balance: { availableCredits: 50, reservedCredits: 0 },
      history: { entries: [], nextCursor: null },
    });

    renderWithQueryClient(<BillingPage />);
    await expandHistory();

    expect(await screen.findByText("No activity yet")).toBeInTheDocument();
  });

  // UX-2EF: the balance now has ONE coherent error state (was: the same message repeated in both
  // balance cards). The behaviour under test is unchanged - a failed balance is reported, never zero.
  it("shows one balance error (never a fabricated zero), and the credit activity error once expanded", async () => {
    stubFetch({ balance: "error", history: "error" });

    renderWithQueryClient(<BillingPage />);

    const balanceErrors = await screen.findAllByText(/could not load your balance/i);
    expect(balanceErrors).toHaveLength(1);
    expect(screen.queryByText(/temporarily held/i)).not.toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();

    await expandHistory();
    expect(await screen.findByText(/could not load your credit activity/i)).toBeInTheDocument();
  });

  it("no longer shows the 'Coming soon' placeholder", async () => {
    stubFetch({
      balance: { availableCredits: 10, reservedCredits: 0 },
      history: { entries: [], nextCursor: null },
    });

    renderWithQueryClient(<BillingPage />);

    await waitFor(() => expect(screen.getByText("10")).toBeInTheDocument());
    expect(screen.queryByText(/coming soon/i)).not.toBeInTheDocument();
  });

  it("fetches the next page of history when 'Load more' is clicked, after expanding", async () => {
    let historyCallCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/billing/balance")) {
          return jsonResponse({ balance: { availableCredits: 10, reservedCredits: 0, updatedAt: now } });
        }
        if (url.includes("/billing/catalog")) {
          return jsonResponse({ packages: DEFAULT_CATALOG });
        }
        if (url.includes("/billing/ledger")) {
          historyCallCount += 1;
          if (!url.includes("cursor=")) {
            return jsonResponse({
              entries: [{ id: "e1", type: "grant", amount: 10, jobId: null, quoteId: null, stage: null, createdAt: now }],
              nextCursor: "e1",
            });
          }
          return jsonResponse({
            entries: [{ id: "e0", type: "grant", amount: 5, jobId: null, quoteId: null, stage: null, createdAt: now }],
            nextCursor: null,
          });
        }
        return unexpectedRequest(input);
      }),
    );

    renderWithQueryClient(<BillingPage />);
    await waitFor(() => expect(screen.getByText("10")).toBeInTheDocument());
    expect(historyCallCount).toBe(0);

    await expandHistory();
    expect(historyCallCount).toBe(1);

    const loadMore = await screen.findByRole("button", { name: /load more/i });
    loadMore.click();

    await waitFor(() => expect(historyCallCount).toBe(2));
    await waitFor(() => expect(screen.queryByRole("button", { name: /load more/i })).not.toBeInTheDocument());
  });

  // --- TASK 13B (Credit Packages + Stripe Checkout) -------------------------

  it("renders the real server catalog, grouped into Course packages and Additional credits - no invented packages", async () => {
    stubFetch({
      balance: { availableCredits: 10, reservedCredits: 0 },
      history: { entries: [], nextCursor: null },
    });

    renderWithQueryClient(<BillingPage />);

    expect(await screen.findByText("Course packages")).toBeInTheDocument();
    expect(screen.getByText("Additional credits")).toBeInTheDocument();
    expect(screen.getByText("Starter Pack")).toBeInTheDocument();
    expect(screen.getByText("Short Course Pack")).toBeInTheDocument();
    expect(screen.getByText("Medium Course Pack")).toBeInTheDocument();
    expect(screen.getByText("$1.00")).toBeInTheDocument();
    expect(screen.getByText("100 credits")).toBeInTheDocument();

    // No fabricated tiers/names - only exactly what the server returned.
    expect(screen.queryByText(/enterprise|agency|pro tier/i)).not.toBeInTheDocument();
  });

  it("clicking Buy creates a checkout session and redirects the browser to it, without an optimistic balance bump", async () => {
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      writable: true,
      configurable: true,
      value: { ...originalLocation, href: "" },
    });

    let checkoutRequestBody: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/billing/balance")) {
          return jsonResponse({ balance: { availableCredits: 10, reservedCredits: 0, updatedAt: now } });
        }
        if (url.includes("/billing/catalog")) {
          return jsonResponse({ packages: DEFAULT_CATALOG });
        }
        if (url.includes("/billing/ledger")) {
          return jsonResponse({ entries: [], nextCursor: null });
        }
        if (url.includes("/billing/checkout")) {
          checkoutRequestBody = init?.body ? JSON.parse(init.body as string) : undefined;
          return jsonResponse({ checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_abc" });
        }
        return unexpectedRequest(input);
      }),
    );

    renderWithQueryClient(<BillingPage />);
    await waitFor(() => expect(screen.getByText("10")).toBeInTheDocument());

    // UX-2EF: purchase controls have package-specific accessible names (was: six identical "Buy" buttons).
    const buyStarter = await screen.findByRole("button", { name: /buy credits for starter pack/i });
    buyStarter.click();

    await waitFor(() => expect(window.location.href).toBe("https://checkout.stripe.com/c/pay/cs_test_abc"));
    expect(checkoutRequestBody).toEqual({ packageId: "starter" });

    // No optimistic credit bump before the redirect actually happens.
    expect(screen.getByText("10")).toBeInTheDocument();

    Object.defineProperty(window, "location", { writable: true, configurable: true, value: originalLocation });
  });

  it("shows a loading state on the clicked package's Buy button while checkout is being created", async () => {
    let resolveCheckout: (() => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/billing/balance")) {
          return jsonResponse({ balance: { availableCredits: 10, reservedCredits: 0, updatedAt: now } });
        }
        if (url.includes("/billing/catalog")) {
          return jsonResponse({ packages: DEFAULT_CATALOG });
        }
        if (url.includes("/billing/ledger")) {
          return jsonResponse({ entries: [], nextCursor: null });
        }
        if (url.includes("/billing/checkout")) {
          return new Promise((resolve) => {
            resolveCheckout = () => resolve(jsonResponse({ checkoutUrl: "https://checkout.stripe.com/c/pay/cs_x" }));
          });
        }
        return unexpectedRequest(input);
      }),
    );

    renderWithQueryClient(<BillingPage />);
    const buyStarter = await screen.findByRole("button", { name: /buy credits for starter pack/i });
    buyStarter.click();

    // The clicked control stays focusable (shared Button `loading`: aria-busy + aria-disabled, not native
    // `disabled`); every other purchase control is natively disabled.
    const pending = await screen.findByRole("button", { name: /starting checkout/i });
    expect(pending).toHaveAttribute("aria-busy", "true");
    expect(pending).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: /buy credits for short course pack/i })).toBeDisabled();

    resolveCheckout?.();
  });

  it("shows an error if checkout session creation fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/billing/balance")) {
          return jsonResponse({ balance: { availableCredits: 10, reservedCredits: 0, updatedAt: now } });
        }
        if (url.includes("/billing/catalog")) {
          return jsonResponse({ packages: DEFAULT_CATALOG });
        }
        if (url.includes("/billing/ledger")) {
          return jsonResponse({ entries: [], nextCursor: null });
        }
        if (url.includes("/billing/checkout")) {
          return jsonResponse({ error: { message: "boom" } }, 500);
        }
        return unexpectedRequest(input);
      }),
    );

    renderWithQueryClient(<BillingPage />);
    const buyStarter = await screen.findByRole("button", { name: /buy credits for starter pack/i });
    buyStarter.click();

    expect(await screen.findByText(/could not start checkout/i)).toBeInTheDocument();
  });

  // UX-2EF: the old title ("Payment received.") asserted more than the redirect proves. The copy now only
  // says the user returned and that credits arrive once payment is confirmed; the behavioural assertions
  // (no immediate balance increase, authoritative balance shown) are unchanged.
  it("shows truthful 'returned from checkout, credits added once confirmed' copy on a return from Stripe - not an immediate balance increase", async () => {
    stubFetch({
      balance: { availableCredits: 10, reservedCredits: 0 },
      history: { entries: [], nextCursor: null },
    });

    renderWithQueryClient(<BillingPage />, ["/app/billing?checkout=success"]);

    expect(await screen.findByText(/returned from checkout/i)).toBeInTheDocument();
    expect(screen.queryByText(/payment received/i)).not.toBeInTheDocument();
    expect(screen.getByText(/once payment is confirmed/i)).toBeInTheDocument();
    // Still shows the authoritative (unchanged) balance, not a guessed new one.
    await waitFor(() => expect(screen.getByText("10")).toBeInTheDocument());
  });

  it("shows 'checkout cancelled, no charge' copy on a cancelled return, and writes nothing to the ledger", async () => {
    let ledgerFetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/billing/balance")) {
          return jsonResponse({ balance: { availableCredits: 10, reservedCredits: 0, updatedAt: now } });
        }
        if (url.includes("/billing/catalog")) {
          return jsonResponse({ packages: DEFAULT_CATALOG });
        }
        if (url.includes("/billing/ledger")) {
          ledgerFetchCount += 1;
          return jsonResponse({ entries: [], nextCursor: null });
        }
        return unexpectedRequest(input);
      }),
    );

    renderWithQueryClient(<BillingPage />, ["/app/billing?checkout=cancel"]);

    expect(await screen.findByText(/checkout cancelled/i)).toBeInTheDocument();
    expect(screen.getByText(/no charge was made/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("10")).toBeInTheDocument());
    // Collapsed by default - a cancel return must not force-fetch history
    // (no ledger entries are ever written on cancel, so there is nothing
    // new to show even if it did).
    expect(ledgerFetchCount).toBe(0);
  });
});
