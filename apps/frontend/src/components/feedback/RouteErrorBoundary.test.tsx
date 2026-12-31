import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouteErrorBoundary } from "./RouteErrorBoundary";

let shouldThrow = true;

function Flaky() {
  if (shouldThrow) throw new Error("kaboom secret-token at /internal/path");
  return <h1>Recovered page</h1>;
}

const RECOVERY = { to: "/app", label: "Go to Dashboard" };

function renderBoundary(resetKey = "/a") {
  const ui = (key: string) => (
    <MemoryRouter>
      <RouteErrorBoundary resetKey={key} recovery={RECOVERY}>
        <Flaky />
      </RouteErrorBoundary>
    </MemoryRouter>
  );
  const utils = render(ui(resetKey));
  return { ...utils, rerenderWithKey: (key: string) => utils.rerender(ui(key)) };
}

let consoleError: { mockRestore: () => void; mock: { calls: unknown[][] } };

beforeEach(() => {
  shouldThrow = true;
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  consoleError.mockRestore();
  vi.unstubAllGlobals();
});

describe("RouteErrorBoundary", () => {
  it("renders children when nothing throws", () => {
    shouldThrow = false;
    renderBoundary();
    expect(screen.getByRole("heading", { name: "Recovered page" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a meaningful fallback with safe recovery and exposes no error text or stack", () => {
    renderBoundary();
    const alert = screen.getByRole("alert");
    expect(screen.getByRole("heading", { level: 1, name: "Something went wrong" })).toBeInTheDocument();
    expect(alert).toHaveTextContent(/rest of the app is still available/i);
    expect(document.body.textContent).not.toMatch(/kaboom|secret-token|internal\/path|at Flaky|stack/i);
    expect(screen.getByRole("link", { name: "Go to Dashboard" })).toHaveAttribute("href", "/app");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("logs the error for developers only", () => {
    renderBoundary();
    expect(consoleError.mock.calls.some((call) => call[0] === "Route render error")).toBe(true);
  });

  it("re-renders on an explicit Try again and recovers when the cause is gone", () => {
    renderBoundary();
    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("heading", { name: "Recovered page" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("falls back again when Try again hits the same error", () => {
    renderBoundary();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("clears the error when the reset key (pathname) changes", () => {
    const { rerenderWithKey } = renderBoundary("/a");
    expect(screen.getByRole("alert")).toBeInTheDocument();
    shouldThrow = false;
    rerenderWithKey("/b");
    expect(screen.getByRole("heading", { name: "Recovered page" })).toBeInTheDocument();
  });

  it("keeps the fallback when re-rendered with the same reset key", () => {
    const { rerenderWithKey } = renderBoundary("/a");
    shouldThrow = false;
    rerenderWithKey("/a");
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("issues no network request of its own, including on Try again", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    renderBoundary();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
