import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspaceBalanceKey } from "@/hooks/useBilling";
import { countCalls, LocationProbe, makeClient, renderWithApp, stubApi } from "../../../tests/shellHelpers";
import { CreditPill } from "./CreditPill";

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPill(options: Parameters<typeof renderWithApp>[1] = {}) {
  return renderWithApp(
    <Routes>
      <Route
        path="*"
        element={
          <>
            <CreditPill />
            <LocationProbe />
          </>
        }
      />
    </Routes>,
    options,
  );
}

describe("CreditPill", () => {
  it("shows an explicit loading state, never a number, while the balance is in flight", () => {
    stubApi({ balance: "pending" });
    renderPill();
    const pill = screen.getByRole("link", { name: /credits loading/i });
    expect(pill).toHaveAttribute("data-state", "loading");
    expect(pill).toHaveAttribute("aria-busy", "true");
    expect(pill).toHaveAttribute("href", "/app/billing");
    expect(pill).not.toHaveTextContent(/\d/);
  });

  it("shows a real zero balance as zero", async () => {
    stubApi({ balance: { availableCredits: 0, reservedCredits: 0 } });
    renderPill();
    const pill = await screen.findByRole("link", { name: "Credits: 0 available. Open billing." });
    expect(pill).toHaveAttribute("data-state", "ready");
    expect(within(pill).getByText("0")).toBeInTheDocument();
    expect(pill).not.toHaveTextContent(/reserved/i);
  });

  it("shows a positive balance with a readable thousands separator", async () => {
    stubApi({ balance: { availableCredits: 1250, reservedCredits: 0 } });
    renderPill();
    const pill = await screen.findByRole("link", { name: "Credits: 1,250 available. Open billing." });
    expect(within(pill).getByText("1,250")).toBeInTheDocument();
    expect(within(pill).getByText("credits")).toBeInTheDocument();
  });

  it("shows reserved credits only when greater than zero", async () => {
    stubApi({ balance: { availableCredits: 340, reservedCredits: 20 } });
    renderPill();
    const pill = await screen.findByRole("link", { name: "Credits: 340 available, 20 reserved. Open billing." });
    expect(pill).toHaveTextContent("20 reserved");
  });

  it("shows a distinct unavailable state when the balance can not be read, with no fabricated zero", async () => {
    stubApi({ balance: "error" });
    renderPill();
    const pill = await screen.findByRole("link", { name: "Credits unavailable. Open billing." });
    expect(pill).toHaveAttribute("data-state", "error");
    expect(pill).toHaveTextContent("Unavailable");
    expect(pill).not.toHaveTextContent(/\d/);
    expect(pill).not.toHaveAttribute("aria-busy");
  });

  it("links to Billing", async () => {
    stubApi();
    renderPill({ route: "/app" });
    const pill = await screen.findByRole("link", { name: /Credits: 340 available/ });
    expect(screen.getByTestId("location")).toHaveTextContent("/app");
    fireEvent.click(pill);
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/app/billing"));
  });

  it("reuses the existing balance query key and cache: two pills make one request", async () => {
    const { calls } = stubApi();
    const client = makeClient();
    renderWithApp(
      <Routes>
        <Route
          path="*"
          element={
            <>
              <CreditPill />
              <CreditPill />
            </>
          }
        />
      </Routes>,
      { client },
    );
    await waitFor(() => expect(screen.getAllByRole("link", { name: /Credits: 340 available/ })).toHaveLength(2));
    expect(countCalls(calls, "/api/billing/balance")).toBe(1);
    expect(client.getQueryCache().find({ queryKey: workspaceBalanceKey })).toBeDefined();
    expect(
      client
        .getQueryCache()
        .getAll()
        .filter((query) => query.queryKey[0] === workspaceBalanceKey[0]),
    ).toHaveLength(1);
  });

  it("does not poll: no interval or refetch options of its own, and no further balance requests while idle", async () => {
    const source = readFileSync(resolve(__dirname, "CreditPill.tsx"), "utf8");
    expect(source).not.toMatch(/refetchInterval|setInterval|refetchOnWindowFocus|useEffect/);
    const { calls } = stubApi();
    renderPill();
    await screen.findByRole("link", { name: /Credits: 340 available/ });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(countCalls(calls, "/api/billing/balance")).toBe(1);
  });

  it("keeps the last real balance when a later background refresh fails", async () => {
    const api = stubApi();
    const client = makeClient();
    renderPill({ client });
    await screen.findByRole("link", { name: /Credits: 340 available/ });
    api.script.balance = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });
    // The refresh really failed, while the cached balance is retained in the query cache.
    expect(countCalls(api.calls, "/api/billing/balance")).toBe(2);
    const state = client.getQueryState<{ balance: { availableCredits: number } }>(workspaceBalanceKey);
    expect(state?.status).toBe("error");
    expect(state?.data?.balance.availableCredits).toBe(340);
    // Observers are notified on a macrotask (notifyManager), so the DOM catches up asynchronously.
    await waitFor(() =>
      expect(screen.getByRole("link", { name: /Credits: 340 available/ })).toHaveAttribute("data-refresh", "failed"),
    );
    const pill = screen.getByRole("link", { name: /Credits: 340 available/ });
    expect(pill).toHaveAttribute("data-state", "ready");
    expect(screen.getByTestId("credit-refresh-warning")).toBeInTheDocument();
    expect(pill).not.toHaveTextContent("Unavailable");
  });

  it("keeps a cached positive balance and shows an accessible out-of-date warning when a background refresh fails", async () => {
    const api = stubApi({ balance: { availableCredits: 1250, reservedCredits: 0 } });
    const client = makeClient();
    renderPill({ client });
    const ready = await screen.findByRole("link", { name: "Credits: 1,250 available. Open billing." });
    expect(ready).not.toHaveAttribute("data-refresh");
    expect(screen.queryByTestId("credit-refresh-warning")).not.toBeInTheDocument();

    api.script.balance = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });

    const pill = await screen.findByRole("link", {
      name: "Credits: 1,250 available. Balance may be out of date: the latest refresh failed. Open billing.",
    });
    expect(pill).toHaveAttribute("data-state", "ready");
    expect(pill).toHaveAttribute("data-refresh", "failed");
    expect(within(pill).getByText("1,250")).toBeInTheDocument();
    expect(pill).not.toHaveTextContent("Unavailable");
    // The warning is an icon plus text, hidden from the name computation (the sr-only text carries it), so it never relies on colour or a tooltip.
    const warning = within(pill).getByTestId("credit-refresh-warning");
    expect(warning).toHaveAttribute("aria-hidden", "true");
    expect(warning.querySelector("svg")).not.toBeNull();
    expect(warning).toHaveTextContent("Out of date");
    expect(pill).not.toHaveAttribute("title");
  });

  it("preserves the last reserved balance during a failed refresh", async () => {
    const api = stubApi({ balance: { availableCredits: 340, reservedCredits: 20 } });
    const client = makeClient();
    renderPill({ client });
    await screen.findByRole("link", { name: "Credits: 340 available, 20 reserved. Open billing." });

    api.script.balance = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });

    const pill = await screen.findByRole("link", {
      name: "Credits: 340 available, 20 reserved. Balance may be out of date: the latest refresh failed. Open billing.",
    });
    expect(pill).toHaveTextContent("20 reserved");
    expect(within(pill).getByText("340")).toBeInTheDocument();
  });

  it("removes the warning after the next successful refresh and shows the new values", async () => {
    const api = stubApi({ balance: { availableCredits: 340, reservedCredits: 0 } });
    const client = makeClient();
    renderPill({ client });
    await screen.findByRole("link", { name: /Credits: 340 available/ });

    api.script.balance = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });
    expect(await screen.findByTestId("credit-refresh-warning")).toBeInTheDocument();

    api.script.balance = { availableCredits: 300, reservedCredits: 40 };
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });
    const pill = await screen.findByRole("link", { name: "Credits: 300 available, 40 reserved. Open billing." });
    expect(pill).not.toHaveAttribute("data-refresh");
    expect(screen.queryByTestId("credit-refresh-warning")).not.toBeInTheDocument();
  });

  it("does not warn when cached data is merely older than staleTime (ordinary cache ageing)", async () => {
    const { calls } = stubApi();
    const client = makeClient();
    renderPill({ client });
    await screen.findByRole("link", { name: /Credits: 340 available/ });
    const before = countCalls(calls, "/api/billing/balance");

    // Age the cached balance well past staleTime without any failed request.
    await act(async () => {
      client.setQueryData(workspaceBalanceKey, { balance: { availableCredits: 340, reservedCredits: 0 } }, { updatedAt: Date.now() - 10 * 60_000 });
    });

    const query = client.getQueryCache().find({ queryKey: workspaceBalanceKey });
    expect(query?.isStale()).toBe(true);
    const pill = screen.getByRole("link", { name: "Credits: 340 available. Open billing." });
    expect(pill).not.toHaveAttribute("data-refresh");
    expect(screen.queryByTestId("credit-refresh-warning")).not.toBeInTheDocument();
    expect(countCalls(calls, "/api/billing/balance")).toBe(before);
  });

  it("updates when the shared balance query is refreshed (no optimistic value of its own)", async () => {
    const api = stubApi();
    const client = makeClient();
    renderPill({ client });
    await screen.findByRole("link", { name: /Credits: 340 available/ });
    api.script.balance = { availableCredits: 90, reservedCredits: 10 };
    await act(async () => {
      await client.invalidateQueries({ queryKey: workspaceBalanceKey });
    });
    expect(await screen.findByRole("link", { name: "Credits: 90 available, 10 reserved. Open billing." })).toBeInTheDocument();
  });

  it("hides decorative visuals from assistive technology", async () => {
    stubApi();
    renderPill();
    const pill = await screen.findByRole("link", { name: /Credits: 340 available/ });
    expect(pill.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });
});
