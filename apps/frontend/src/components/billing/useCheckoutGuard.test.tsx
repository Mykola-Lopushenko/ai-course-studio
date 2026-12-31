import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonResponse } from "../../../tests/shellHelpers";
import { deferred, firePageShow, makeBillingClient, stubBillingApi, stubLocation } from "./billingTestHelpers";
import { useCheckoutGuard } from "./useCheckoutGuard";

/**
 * The synchronous guard, exercised without any DOM: several `start` calls made
 * from ONE closure inside one `act`, i.e. before React can commit the pending
 * state. (Click tests through the UI cannot isolate this: by the second click
 * the shared Button / disabled attributes may already protect the control.)
 */
const URL_OK = "https://checkout.example/session";
let loc: ReturnType<typeof stubLocation>;

beforeEach(() => {
  loc = stubLocation();
});
afterEach(() => {
  loc.restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup() {
  const api = stubBillingApi();
  const client = makeBillingClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const view = renderHook(() => useCheckoutGuard(), { wrapper });
  return { api, ...view };
}

describe("useCheckoutGuard", () => {
  it("starts at most one request for same-tick calls, for the same package or different packages", async () => {
    const { api, result } = setup();
    const gate = deferred<Response>();
    api.handlers["POST /api/billing/checkout"] = () => gate.promise;

    act(() => {
      void result.current.start("starter");
      void result.current.start("starter");
      void result.current.start("short");
      void result.current.start("topup_500");
    });

    await waitFor(() => expect(api.count("POST", "/api/billing/checkout")).toBe(1));
    expect(api.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ packageId: "starter" }]);
    expect(result.current.phase).toBe("pending");
    expect(result.current.activeId).toBe("starter");

    await act(async () => {
      gate.resolve(jsonResponse({ checkoutUrl: URL_OK }));
    });
    await waitFor(() => expect(result.current.phase).toBe("redirecting"));
    expect(loc.href).toBe(URL_OK);

    // The lock survives the successful response.
    await act(async () => {
      await result.current.start("short");
    });
    expect(api.count("POST", "/api/billing/checkout")).toBe(1);
  });

  it("releases on failure with the failed package recorded, then accepts a new explicit start", async () => {
    const { api, result } = setup();
    let attempts = 0;
    api.handlers["POST /api/billing/checkout"] = () => {
      attempts += 1;
      return attempts === 1 ? jsonResponse({ error: { message: "x" } }, 500) : jsonResponse({ checkoutUrl: URL_OK });
    };

    await act(async () => {
      await result.current.start("starter");
    });
    expect(result.current.phase).toBe("idle");
    expect(result.current.failedId).toBe("starter");
    expect(result.current.activeId).toBeNull();
    expect(api.count("POST", "/api/billing/checkout")).toBe(1); // no automatic retry

    await act(async () => {
      await result.current.start("starter");
    });
    expect(api.count("POST", "/api/billing/checkout")).toBe(2);
    expect(result.current.failedId).toBeNull();
    expect(result.current.phase).toBe("redirecting");
  });

  it("releases only a redirecting guard on a persisted pageshow, and removes its listener on unmount", async () => {
    const { api, result, unmount } = setup();
    const gate = deferred<Response>();
    api.handlers["POST /api/billing/checkout"] = () => gate.promise;

    act(() => {
      void result.current.start("starter");
    });
    await waitFor(() => expect(result.current.phase).toBe("pending"));
    act(() => firePageShow(true));
    expect(result.current.phase).toBe("pending"); // never released while the request is in flight

    await act(async () => {
      gate.resolve(jsonResponse({ checkoutUrl: URL_OK }));
    });
    await waitFor(() => expect(result.current.phase).toBe("redirecting"));
    act(() => firePageShow(false));
    expect(result.current.phase).toBe("redirecting");
    act(() => firePageShow(true));
    expect(result.current.phase).toBe("idle");

    const remove = vi.spyOn(window, "removeEventListener");
    unmount();
    expect(remove).toHaveBeenCalledWith("pageshow", expect.any(Function));
  });
});
