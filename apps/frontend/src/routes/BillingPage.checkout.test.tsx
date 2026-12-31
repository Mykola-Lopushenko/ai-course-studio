import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { creditCatalogKey } from "@/hooks/useBilling";
import { jsonResponse } from "../../tests/shellHelpers";
import {
  assertNoUnexpectedRequests,
  CATALOG,
  deferred,
  firePageShow,
  renderBilling,
  stubBillingApi,
  stubLocation,
} from "@/components/billing/billingTestHelpers";
import { BillingPage } from "./BillingPage";

/**
 * UX-2EF checkout interaction safety. These tests cover the single-page frontend
 * guard only: they do not (and cannot) show server-side idempotency or
 * exactly-once payment processing. `pageshow` is a synthetic jsdom event, not
 * real back/forward-cache restoration.
 */
const CHECKOUT_URL = "https://checkout.example/session";

let loc: ReturnType<typeof stubLocation>;

beforeEach(() => {
  loc = stubLocation();
});

afterEach(() => {
  loc.restore();
  vi.unstubAllGlobals();
  assertNoUnexpectedRequests();
});

const buy = (name: string) => screen.getByRole("button", { name: new RegExp(`(buy credits|starting checkout|redirecting).* for ${name}`, "i") });
const allBuyButtons = () => screen.getAllByRole("button", { name: / for (Starter|Short|Medium|500|1,000|2,000)/ });

async function setup({ strict = false }: { strict?: boolean } = {}) {
  const api = stubBillingApi();
  const gate = deferred<Response>();
  api.handlers["POST /api/billing/checkout"] = () => gate.promise;
  const view = renderBilling(<BillingPage />, { strict });
  await screen.findByText("Starter Pack");
  return { api, gate, ...view };
}

describe("BillingPage checkout guard", () => {
  it("starts exactly one request and locks every purchase control while pending", async () => {
    const { api } = await setup();

    fireEvent.click(buy("Starter Pack"));
    await waitFor(() => expect(api.count("POST", "/api/billing/checkout")).toBe(1));
    expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({ packageId: "starter" });

    const selected = buy("Starter Pack");
    expect(selected).toHaveAttribute("aria-busy", "true");
    expect(selected).toHaveAttribute("aria-disabled", "true");
    expect(selected).not.toBeDisabled(); // stays focusable
    expect(selected.textContent).toMatch(/^Starting checkout/);

    const others = allBuyButtons().filter((b) => b !== selected);
    expect(others).toHaveLength(CATALOG.length - 1);
    for (const button of others) expect(button).toBeDisabled();

    // Repeated and cross-package clicks after the lock do nothing.
    fireEvent.click(selected);
    fireEvent.click(selected);
    for (const button of others) fireEvent.click(button);
    await act(async () => {});
    expect(api.count("POST", "/api/billing/checkout")).toBe(1);

    const status = screen.getByText(/starting checkout for starter pack/i);
    expect(status).toHaveAttribute("role", "status");
  });

  it("keeps the selected package identifiable and the lock held after a successful response (until the page is replaced)", async () => {
    const { api, gate } = await setup();
    fireEvent.click(buy("Short Course Pack"));
    await waitFor(() => expect(api.count("POST", "/api/billing/checkout")).toBe(1));

    gate.resolve(jsonResponse({ checkoutUrl: CHECKOUT_URL }));
    await waitFor(() => expect(loc.href).toBe(CHECKOUT_URL));

    const selected = await screen.findByRole("button", { name: /redirecting.* for short course pack/i });
    expect(selected).toHaveAttribute("aria-busy", "true");
    for (const button of allBuyButtons().filter((b) => b !== selected)) expect(button).toBeDisabled();
    expect(screen.getByText(/redirecting to secure checkout for short course pack/i)).toBeInTheDocument();

    fireEvent.click(selected);
    await act(async () => {});
    expect(api.count("POST", "/api/billing/checkout")).toBe(1);
  });

  it("releases the guard on failure, keeps an accessible alert, and allows an explicit retry", async () => {
    const api = stubBillingApi();
    let attempts = 0;
    api.handlers["POST /api/billing/checkout"] = () => {
      attempts += 1;
      return attempts === 1
        ? jsonResponse({ error: { message: "internal stripe detail", code: "X" } }, 500)
        : jsonResponse({ checkoutUrl: CHECKOUT_URL });
    };
    renderBilling(<BillingPage />);
    await screen.findByText("Starter Pack");

    fireEvent.click(buy("Starter Pack"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/could not start checkout for starter pack/i);
    expect(alert).not.toHaveTextContent(/internal stripe detail/i);
    for (const button of allBuyButtons()) {
      expect(button).not.toBeDisabled();
      expect(button).not.toHaveAttribute("aria-busy");
    }

    // No automatic retry: still exactly one request, and the alert is still there.
    await act(async () => {});
    expect(api.count("POST", "/api/billing/checkout")).toBe(1);
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // An explicit click retries; the old failure clears while the new attempt is in flight.
    fireEvent.click(buy("Starter Pack"));
    await waitFor(() => expect(loc.href).toBe(CHECKOUT_URL));
    expect(api.count("POST", "/api/billing/checkout")).toBe(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("never initiates checkout on rerender or on a catalog refresh, and a catalog refresh does not reset the lock", async () => {
    const { api, client, rerenderSame } = await setup();
    rerenderSame();
    await act(async () => {});
    expect(api.count("POST", "/api/billing/checkout")).toBe(0);

    fireEvent.click(buy("Starter Pack"));
    await waitFor(() => expect(api.count("POST", "/api/billing/checkout")).toBe(1));

    // A catalog refetch that FAILS while the checkout is pending.
    api.handlers["GET /api/billing/catalog"] = () => jsonResponse({ error: { message: "x" } }, 500);
    await act(async () => {
      await client.invalidateQueries({ queryKey: creditCatalogKey });
    });
    await waitFor(() => expect(api.count("GET", "/api/billing/catalog")).toBe(2));

    const selected = buy("Starter Pack");
    expect(selected).toHaveAttribute("aria-busy", "true");
    for (const button of allBuyButtons().filter((b) => b !== selected)) expect(button).toBeDisabled();
    rerenderSame();
    await act(async () => {});
    expect(api.count("POST", "/api/billing/checkout")).toBe(1);
  });

  it("keeps the lock while the catalog goes empty and comes back, so the purchase controls are remounted", async () => {
    const { api, gate, client } = await setup();
    const refetchCatalog = async () => {
      await act(async () => {
        await client.invalidateQueries({ queryKey: creditCatalogKey });
      });
    };

    fireEvent.click(buy("Starter Pack"));
    await waitFor(() => expect(api.count("POST", "/api/billing/checkout")).toBe(1));
    expect(buy("Starter Pack")).toHaveAttribute("aria-busy", "true");
    for (const button of allBuyButtons().filter((b) => b !== buy("Starter Pack"))) expect(button).toBeDisabled();

    // The catalog refreshes to a valid EMPTY list: every purchase control unmounts.
    api.handlers["GET /api/billing/catalog"] = () => jsonResponse({ packages: [] });
    await refetchCatalog();
    expect(await screen.findByText(/no credit packages are available right now/i)).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: / for (Starter|Short|Medium|500|1,000|2,000)/ })).toHaveLength(0);
    expect(screen.queryByText("Starter Pack")).not.toBeInTheDocument();

    // The original list comes back: new button instances mount, and must still be locked.
    api.handlers["GET /api/billing/catalog"] = () => jsonResponse({ packages: CATALOG });
    await refetchCatalog();
    expect(await screen.findByText("Starter Pack")).toBeInTheDocument();
    expect(screen.queryByText(/no credit packages are available right now/i)).not.toBeInTheDocument();

    const selected = buy("Starter Pack");
    expect(selected).toHaveAttribute("aria-busy", "true");
    expect(selected).toHaveAttribute("aria-disabled", "true");
    const others = allBuyButtons().filter((b) => b !== selected);
    expect(others).toHaveLength(5);
    for (const button of others) expect(button).toBeDisabled();

    // Another purchase attempt (a different package, then the busy one again) starts nothing.
    fireEvent.click(buy("Medium Course Pack"));
    fireEvent.click(selected);
    await act(async () => {});
    expect(api.count("POST", "/api/billing/checkout")).toBe(1);

    // The original request still decides the final state.
    gate.resolve(jsonResponse({ checkoutUrl: CHECKOUT_URL }));
    await waitFor(() => expect(loc.href).toBe(CHECKOUT_URL));
    expect(await screen.findByRole("button", { name: /redirecting.* for starter pack/i })).toHaveAttribute("aria-busy", "true");
    expect(api.count("POST", "/api/billing/checkout")).toBe(1);
  });

  it("does not release a pending request on a persisted pageshow", async () => {
    const { api, gate } = await setup();
    fireEvent.click(buy("Starter Pack"));
    await waitFor(() => expect(api.count("POST", "/api/billing/checkout")).toBe(1));

    act(() => firePageShow(true));
    for (const button of allBuyButtons().filter((b) => b !== buy("Starter Pack"))) expect(button).toBeDisabled();
    expect(buy("Starter Pack")).toHaveAttribute("aria-busy", "true");

    gate.resolve(jsonResponse({ checkoutUrl: CHECKOUT_URL }));
    await screen.findByRole("button", { name: /redirecting.* for starter pack/i });
  });

  it("releases a completed-redirect lock only for a persisted pageshow", async () => {
    const { api, gate } = await setup();
    fireEvent.click(buy("Starter Pack"));
    await waitFor(() => expect(api.count("POST", "/api/billing/checkout")).toBe(1));
    gate.resolve(jsonResponse({ checkoutUrl: CHECKOUT_URL }));
    await screen.findByRole("button", { name: /redirecting.* for starter pack/i });

    act(() => firePageShow(false)); // a normal load is not a history restoration
    expect(buy("Starter Pack")).toHaveAttribute("aria-busy", "true");

    act(() => firePageShow(true));
    await waitFor(() => expect(screen.getByRole("button", { name: /^buy credits for starter pack$/i })).toBeEnabled());
    for (const button of allBuyButtons()) {
      expect(button).not.toBeDisabled();
      expect(button).not.toHaveAttribute("aria-busy");
    }
    expect(screen.queryByText(/redirecting to secure checkout/i)).not.toBeInTheDocument();
  });

  it("sends exactly one request under React StrictMode and keeps the control busy until the response", async () => {
    const { api, gate } = await setup({ strict: true });
    fireEvent.click(buy("Medium Course Pack"));
    await waitFor(() => expect(api.count("POST", "/api/billing/checkout")).toBe(1));
    expect(buy("Medium Course Pack")).toHaveAttribute("aria-busy", "true");
    gate.resolve(jsonResponse({ checkoutUrl: CHECKOUT_URL }));
    await waitFor(() => expect(loc.href).toBe(CHECKOUT_URL));
    expect(api.count("POST", "/api/billing/checkout")).toBe(1);
  });

  it("does not change the displayed balance when checkout starts or succeeds", async () => {
    const { api, gate } = await setup();
    const overview = screen.getByRole("region", { name: /credit balance/i });
    await within(overview).findByText("10");
    fireEvent.click(buy("Starter Pack"));
    gate.resolve(jsonResponse({ checkoutUrl: CHECKOUT_URL }));
    await waitFor(() => expect(loc.href).toBe(CHECKOUT_URL));
    expect(within(overview).getByText("10")).toBeInTheDocument();
    expect(api.count("GET", "/api/billing/balance")).toBe(1);
  });
});
