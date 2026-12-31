import type { ReactElement } from "react";
import { StrictMode } from "react";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { expect, vi } from "vitest";
import { jsonResponse, USER } from "../../../tests/shellHelpers";

/** Shared fixtures for the Billing tests (not itself a test file). */

export const NOW = "2026-01-01T00:00:00.000Z";

/** The six catalog entries the server currently returns, in server order. */
export const CATALOG = [
  { id: "starter", kind: "package", name: "Starter Pack", description: "Course outline and one lesson.", credits: 100, priceUsdCents: 100, currency: "usd" },
  { id: "short", kind: "package", name: "Short Course Pack", description: "A complete short course.", credits: 1000, priceUsdCents: 1000, currency: "usd" },
  { id: "medium", kind: "package", name: "Medium Course Pack", description: "A complete medium course.", credits: 4000, priceUsdCents: 4000, currency: "usd" },
  { id: "topup_500", kind: "topup", name: "500 Additional Credits", description: "Top up 500 credits.", credits: 500, priceUsdCents: 500, currency: "usd" },
  { id: "topup_1000", kind: "topup", name: "1,000 Additional Credits", description: "Top up 1,000 credits.", credits: 1000, priceUsdCents: 1000, currency: "usd" },
  { id: "topup_2000", kind: "topup", name: "2,000 Additional Credits", description: "Top up 2,000 credits.", credits: 2000, priceUsdCents: 2000, currency: "usd" },
] as const;

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/** A promise the test settles by hand (race-sensitive tests never use sleeps to order events). */
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const balanceResponse = (availableCredits: number, reservedCredits: number) =>
  jsonResponse({ balance: { availableCredits, reservedCredits, updatedAt: NOW } });

export interface BillingApiCall {
  path: string;
  method: string;
  search: string;
  body: unknown;
}

type Handler = (call: BillingApiCall) => Response | Promise<Response>;

/** The stub created by the current test, so one shared `afterEach` can assert on it. */
let activeApi: { unexpected: string[] } | null = null;

/**
 * Call LAST in a suite's `afterEach` (after restoring globals/location, so a
 * failure here cannot skip that cleanup). Fails the test if it requested an
 * endpoint the stub does not list, and forgets the stub so nothing recorded
 * leaks into the next test. A no-op for tests that never created a stub.
 */
export function assertNoUnexpectedRequests() {
  const api = activeApi;
  activeApi = null;
  if (api) expect(api.unexpected, "requests to endpoints the test did not expect").toEqual([]);
}

/**
 * Strict `fetch` stub: only the endpoints below are answered, matched on
 * "METHOD /path". Any other request is recorded in `unexpected` (the suites assert
 * it stays empty in `afterEach` via `assertNoUnexpectedRequests`) and answered with a 404. `handlers` is mutable so a test can
 * replace one endpoint's behaviour before or during a run.
 */
export function stubBillingApi() {
  const calls: BillingApiCall[] = [];
  const unexpected: string[] = [];
  const handlers: Record<string, Handler> = {
    "GET /api/billing/balance": () => balanceResponse(10, 0),
    "GET /api/billing/catalog": () => jsonResponse({ packages: CATALOG }),
    "GET /api/billing/ledger": () => jsonResponse({ entries: [], nextCursor: null }),
    "POST /api/billing/checkout": () => jsonResponse({ checkoutUrl: "https://checkout.example/session" }),
    "GET /api/identity/me": () => jsonResponse({ user: USER }),
    "POST /api/identity/logout": () => jsonResponse({}),
  };
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const call: BillingApiCall = {
      path: url.pathname,
      method,
      search: url.search,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const handler = handlers[`${method} ${url.pathname}`];
    if (!handler) {
      unexpected.push(`${method} ${url.pathname}`);
      return jsonResponse({ error: { message: "unexpected request" } }, 404);
    }
    return handler(call);
  });
  vi.stubGlobal("fetch", fn);
  activeApi = { unexpected };
  const count = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path).length;
  return { fn, calls, handlers, unexpected, count };
}

/** A query client with production-like mutation defaults (only query retries are off, for speed). */
export function makeBillingClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

/** Router + query client around `ui`, without the auth/theme providers Billing does not use. */
export function renderBilling(
  ui: ReactElement,
  { route = "/app/billing", client = makeBillingClient(), strict = false }: { route?: string; client?: QueryClient; strict?: boolean } = {},
) {
  const tree = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>
    </QueryClientProvider>
  );
  const utils = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { client, ...utils, rerenderSame: () => utils.rerender(strict ? <StrictMode>{tree}</StrictMode> : tree) };
}

/** Replaces `window.location` with a plain object so `location.href = url` is observable in jsdom. */
export function stubLocation() {
  const original = window.location;
  Object.defineProperty(window, "location", {
    writable: true,
    configurable: true,
    value: { ...original, href: "http://localhost/app/billing" },
  });
  return {
    get href() {
      return window.location.href;
    },
    restore() {
      Object.defineProperty(window, "location", { writable: true, configurable: true, value: original });
    },
  };
}

/**
 * Dispatches a synthetic `pageshow`. jsdom has no back/forward cache, so this
 * only exercises the listener's logic; real bfcache restoration still needs a
 * manual browser check.
 */
export function firePageShow(persisted: boolean) {
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: persisted });
  window.dispatchEvent(event);
}
