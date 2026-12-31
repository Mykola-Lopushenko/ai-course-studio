import { StrictMode, type ReactElement, type ReactNode } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { expect, vi } from "vitest";
import { NotFoundView } from "@/components/feedback/NotFoundView";
import { AppLayout } from "@/layouts/AppLayout";
import { AuthProvider } from "@/lib/auth-context";
import { ThemeProvider } from "@/theme/ThemeProvider";

/** Shared fixtures and render helpers for the UX-2B shell tests (not itself a test file). */

export const USER = {
  id: "user-1",
  email: "ada@example.com",
  name: "Ada Lovelace",
  locale: "en",
  timezone: "UTC",
  emailVerified: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};

export function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => body } as Response;
}

export type MeScript = "user" | "unauthenticated" | "error" | "network" | "pending";
export type BalanceScript = { availableCredits: number; reservedCredits: number } | "error" | "pending";

export interface ApiScript {
  me?: MeScript;
  balance?: BalanceScript;
}

export interface RecordedCall {
  url: string;
  method: string;
}

/**
 * Stubs `fetch`. `script` is mutable: a test can flip `script.me` from "error"
 * to "user" before pressing Retry. Every request is recorded in `calls`.
 */
export function stubApi(initial: ApiScript = {}) {
  const script: Required<ApiScript> = {
    me: "user",
    balance: { availableCredits: 340, reservedCredits: 0 },
    ...initial,
  };
  const calls: RecordedCall[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, method: (init?.method ?? "GET").toUpperCase() });

    if (url.includes("/api/identity/me")) {
      if (script.me === "unauthenticated") return jsonResponse({ error: { message: "Not signed in" } }, 401);
      if (script.me === "error") return jsonResponse({ error: { message: "internal backend detail" } }, 500);
      if (script.me === "network") throw new TypeError("Failed to fetch");
      if (script.me === "pending") return new Promise<Response>(() => {});
      return jsonResponse({ user: USER });
    }
    if (url.includes("/api/billing/balance")) {
      if (script.balance === "error") return jsonResponse({ error: { message: "balance failed" } }, 500);
      if (script.balance === "pending") return new Promise<Response>(() => {});
      return jsonResponse({ balance: { ...script.balance, updatedAt: "2026-01-01T00:00:00.000Z" } });
    }
    if (url.includes("/api/courses")) return jsonResponse({ courses: [] });
    if (url.includes("/api/billing/catalog")) return jsonResponse({ packages: [] });
    if (url.includes("/api/health")) return jsonResponse({ status: "ok", database: "connected" });
    return jsonResponse({});
  });
  vi.stubGlobal("fetch", fn);
  return { fn, script, calls };
}

export const countCalls = (calls: RecordedCall[], fragment: string, method?: string) =>
  calls.filter((call) => call.url.includes(fragment) && (!method || call.method === method)).length;

export function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

export function LocationProbe() {
  const location = useLocation();
  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>;
}

export interface RenderOptions {
  route?: string | { pathname: string; state?: unknown };
  client?: QueryClient;
  strict?: boolean;
}

/** ThemeProvider + QueryClient + MemoryRouter + AuthProvider around `ui` (the real providers). */
export function renderWithApp(ui: ReactElement, { route = "/app", client = makeClient(), strict = false }: RenderOptions = {}) {
  const tree = (
    <ThemeProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[route]}>
          <AuthProvider>{ui}</AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </ThemeProvider>
  );
  const utils = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { client, ...utils };
}

/** The real AppLayout (shell + boundary) around simple stand-in pages. */
export function ShellRoutes({ extraRoutes }: { extraRoutes?: ReactNode }) {
  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route path="/app" element={<h1>Dashboard page</h1>} />
        <Route path="/app/courses" element={<h1>Courses page</h1>} />
        <Route path="/app/courses/new" element={<h1>New course page</h1>} />
        <Route path="/app/courses/:id" element={<h1>Course detail page</h1>} />
        <Route path="/app/billing" element={<h1>Billing page</h1>} />
        <Route path="/app/settings" element={<h1>Settings page</h1>} />
        {extraRoutes}
        <Route path="/app/*" element={<NotFoundView audience="app" />} />
      </Route>
    </Routes>
  );
}

export function renderShell(route = "/app", options: Omit<RenderOptions, "route"> & { extraRoutes?: ReactNode } = {}) {
  const { extraRoutes, ...rest } = options;
  return renderWithApp(<ShellRoutes extraRoutes={extraRoutes} />, { route, ...rest });
}

/**
 * Waits for the async parts of the shell so a test ends with no pending updates.
 *
 * Two supported shell variants, told apart by the DOM (not by the route):
 *  - ordinary: the sidebar account footer shows the signed-in email. The email is also shown by some pages (Settings),
 *    so wait for the copy outside the `main` landmark.
 *  - Course Studio: the compact Global Rail intentionally has no visible email (it is a 64px icon rail), so readiness is
 *    the rail's own "Workspace" navigation, which is rendered together with the signed-in shell.
 * Both variants then also wait for the credit balance.
 */
export async function settleShell(credits = /Credits: 340 available/) {
  await waitFor(() => {
    const rail = document.querySelector("[data-studio-rail]");
    if (rail) {
      expect(within(rail as HTMLElement).getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
      return;
    }
    const copies = screen.queryAllByText(USER.email);
    expect(copies.some((el) => !el.closest("main"))).toBe(true);
  });
  await screen.findByRole("link", { name: credits });
}
