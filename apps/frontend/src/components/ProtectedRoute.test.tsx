import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ME_QUERY_KEY } from "@/lib/auth-context";
import { countCalls, makeClient, renderWithApp, stubApi, USER } from "../../tests/shellHelpers";
import { ProtectedRoute } from "./ProtectedRoute";

afterEach(() => {
  vi.unstubAllGlobals();
});

function SignInProbe() {
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from;
  return <p>{`SIGN IN PAGE from:${from}`}</p>;
}

function Tree() {
  return (
    <Routes>
      <Route path="/sign-in" element={<SignInProbe />} />
      <Route element={<ProtectedRoute />}>
        <Route path="/app/secret" element={<h1>SECRET CONTENT</h1>} />
      </Route>
    </Routes>
  );
}

const renderGate = (options: Parameters<typeof renderWithApp>[1] = {}) =>
  renderWithApp(<Tree />, { route: "/app/secret", ...options });

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

describe("ProtectedRoute: authentication loading", () => {
  it("shows an accessible loading state, not a blank page, and no protected content", () => {
    stubApi({ me: "pending" });
    renderGate();
    expect(screen.getByRole("status")).toHaveTextContent("Checking your session…");
    expect(screen.queryByText("SECRET CONTENT")).toBeNull();
    expect(screen.queryByText(/SIGN IN PAGE/)).toBeNull();
  });
});

describe("ProtectedRoute: resolved sessions", () => {
  it("renders protected content for an authenticated session", async () => {
    stubApi();
    renderGate();
    expect(await screen.findByText("SECRET CONTENT")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("redirects a confirmed unauthenticated session (401) to Sign in and remembers the origin", async () => {
    stubApi({ me: "unauthenticated" });
    renderGate();
    expect(await screen.findByText("SIGN IN PAGE from:/app/secret")).toBeInTheDocument();
    expect(screen.queryByText("SECRET CONTENT")).toBeNull();
  });
});

describe("ProtectedRoute: identity read failures (non-401)", () => {
  it("shows a retryable error instead of redirecting, exposes no backend detail, and never renders protected content", async () => {
    const { calls } = stubApi({ me: "error" });
    renderGate();
    const alert = await screen.findByRole("alert");
    expect(screen.getByRole("heading", { level: 1, name: /couldn.t check your session/i })).toBeInTheDocument();
    expect(alert).toHaveTextContent(/haven.t been signed out/i);
    expect(document.body.textContent).not.toMatch(/internal backend detail|\/api\/|500/);
    expect(screen.queryByText("SECRET CONTENT")).toBeNull();
    expect(screen.queryByText(/SIGN IN PAGE/)).toBeNull();
    await settle();
    // One attempt only: no automatic retry loop.
    expect(countCalls(calls, "/api/identity/me")).toBe(1);
  });

  it("treats a network failure the same way", async () => {
    stubApi({ me: "network" });
    renderGate();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("SECRET CONTENT")).toBeNull();
    expect(screen.queryByText(/SIGN IN PAGE/)).toBeNull();
  });

  it("retries the identity read on request and renders the app after recovery", async () => {
    const { calls, script } = stubApi({ me: "error" });
    renderGate();
    await screen.findByRole("alert");
    script.me = "user";
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("SECRET CONTENT")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(countCalls(calls, "/api/identity/me")).toBe(2);
  });

  it("keeps the error view when the retry also fails, with exactly one more attempt", async () => {
    const { calls } = stubApi({ me: "error" });
    renderGate();
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(countCalls(calls, "/api/identity/me")).toBe(2));
    await screen.findByRole("button", { name: "Try again" });
    await settle();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(countCalls(calls, "/api/identity/me")).toBe(2);
    expect(screen.queryByText("SECRET CONTENT")).toBeNull();
  });

  it("shows a busy, non-clickable Try again while the retry is in flight", async () => {
    const { script } = stubApi({ me: "error" });
    renderGate();
    await screen.findByRole("alert");
    script.me = "pending";
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const busy = await screen.findByRole("button", { name: /trying again/i });
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).toHaveAttribute("aria-disabled", "true");
    // The error recovery interface stays mounted; the loading view never replaces it mid-retry.
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("Checking your session…")).toBeNull();
    expect(screen.queryByText("SECRET CONTENT")).toBeNull();
    expect(screen.queryByText(/SIGN IN PAGE/)).toBeNull();
  });

  it("ignores repeated clicks while a retry is in flight (exactly one extra identity request)", async () => {
    const { script, calls } = stubApi({ me: "error" });
    renderGate();
    await screen.findByRole("alert");
    script.me = "pending";
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const busy = await screen.findByRole("button", { name: /trying again/i });
    fireEvent.click(busy);
    fireEvent.click(busy);
    await settle();
    expect(countCalls(calls, "/api/identity/me")).toBe(2);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("can recover to a confirmed unauthenticated session (retry returns 401)", async () => {
    const { script } = stubApi({ me: "error" });
    renderGate();
    await screen.findByRole("alert");
    script.me = "unauthenticated";
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("SIGN IN PAGE from:/app/secret")).toBeInTheDocument();
  });
});

describe("ProtectedRoute: cached identity", () => {
  it("renders from a fresh cached identity without waiting for a request", async () => {
    const { calls } = stubApi();
    const client = makeClient();
    client.setQueryData(ME_QUERY_KEY, USER);
    renderGate({ client });
    expect(screen.getByText("SECRET CONTENT")).toBeInTheDocument();
    await settle();
    expect(countCalls(calls, "/api/identity/me")).toBe(0);
  });

  it("keeps the app (no redirect, no error view) when a background refresh fails with a non-401 error", async () => {
    const { script, calls } = stubApi();
    const client = makeClient();
    client.setQueryData(ME_QUERY_KEY, USER);
    renderGate({ client });
    script.me = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: ME_QUERY_KEY });
    });
    expect(countCalls(calls, "/api/identity/me")).toBe(1);
    expect(screen.getByText("SECRET CONTENT")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/SIGN IN PAGE/)).toBeNull();
  });

  it("redirects when a background refresh confirms the session ended (401)", async () => {
    const { script } = stubApi();
    const client = makeClient();
    client.setQueryData(ME_QUERY_KEY, USER);
    renderGate({ client });
    script.me = "unauthenticated";
    await act(async () => {
      await client.refetchQueries({ queryKey: ME_QUERY_KEY });
    });
    expect(await screen.findByText("SIGN IN PAGE from:/app/secret")).toBeInTheDocument();
  });
});
