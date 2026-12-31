import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countCalls, jsonResponse, renderShell, settleShell, stubApi } from "../../../tests/shellHelpers";

/**
 * Sidebar / drawer Sign out (UX-3B.1 / H-02). The real AppShell, AuthProvider and
 * QueryClient run; only `fetch` is scripted, and the logout response is controlled
 * per test. No real authentication service is involved.
 */

const IDLE = "Sign out";
const PENDING = "Signing out…";
const FAILURE = "Couldn't sign out. Please try again.";

type LogoutReply = () => Promise<Response>;

/** Every request the shell may legitimately make in these tests; anything else is recorded and fails the test. */
const EXPECTED_PATHS = ["/api/identity/me", "/api/billing/balance", "/api/health", "/api/identity/logout"];
let unexpected: string[] = [];

/** Stubs the API and routes every logout POST through `replies` (in order; the last one repeats). */
function stubLogout(...replies: LogoutReply[]) {
  const stub = stubApi();
  const base = stub.fn.getMockImplementation()!;
  let index = 0;
  unexpected = [];
  stub.fn.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (!EXPECTED_PATHS.includes(path)) unexpected.push(`${(init?.method ?? "GET").toUpperCase()} ${path}`);
    if (String(input).includes("/api/identity/logout")) {
      const reply = replies[Math.min(index, replies.length - 1)]!;
      index += 1;
      stub.calls.push({ url: String(input), method: (init?.method ?? "GET").toUpperCase() });
      return reply();
    }
    return base(input, init);
  });
  return stub;
}

function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const ok: LogoutReply = async () => jsonResponse({});
const serverError: LogoutReply = async () => jsonResponse({ error: { message: "internal backend detail: stack trace" } }, 500);

const sidebarButton = (name: string) => screen.getByRole("button", { name });
const drawer = () => screen.getByRole("dialog", { name: "Navigation menu" });

async function openDrawer() {
  fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
  await screen.findByRole("dialog", { name: "Navigation menu" });
}

/**
 * TanStack Query issues the mutation's fetch a microtask after the click, so a count read straight after the event can
 * see 0. Wait for the expected count, let the loop settle, and assert it did not grow (a second request would show up here).
 */
async function expectLogoutCount(calls: Parameters<typeof countCalls>[0], expected: number) {
  await waitFor(() => expect(countCalls(calls, "/api/identity/logout", "POST")).toBe(expected));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(countCalls(calls, "/api/identity/logout", "POST")).toBe(expected);
}

const failureMessages = () => screen.queryAllByText(FAILURE);
const banner = () => document.querySelector("[data-sign-out-failure]");
const closeDrawerAndWait = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Close navigation menu" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
};

beforeEach(() => {
  window.localStorage.clear();
  unexpected = [];
});

afterEach(async () => {
  // Let in-flight requests settle first, so a late unexpected request cannot slip past the assertion.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const leftover = unexpected;
  vi.unstubAllGlobals();
  delete (window as { matchMedia?: unknown }).matchMedia;
  expect(leftover, "unexpected requests").toEqual([]);
});

describe("sidebar Sign out", () => {
  it("signs out through the existing logout endpoint and stays pending after success", async () => {
    const { calls } = stubLogout(ok);
    renderShell("/app");
    await settleShell();
    fireEvent.click(sidebarButton(IDLE));
    await waitFor(() => expect(countCalls(calls, "/api/identity/logout", "POST")).toBe(1));
    const button = await screen.findByRole("button", { name: PENDING });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends exactly one request for two activations in the same tick (synchronous guard)", async () => {
    const gate = deferred();
    const { calls } = stubLogout(() => gate.promise);
    renderShell("/app");
    await settleShell();
    const button = sidebarButton(IDLE);
    // Both clicks run before React can commit the pending state, so only a ref guard can stop the second.
    act(() => {
      button.click();
      button.click();
    });
    await expectLogoutCount(calls, 1);
    await act(async () => {
      gate.resolve(jsonResponse({}));
    });
  });

  it("exposes an accessible pending state without disabling (or blurring) the control", async () => {
    const gate = deferred();
    stubLogout(() => gate.promise);
    renderShell("/app");
    await settleShell();
    sidebarButton(IDLE).focus();
    fireEvent.click(sidebarButton(IDLE));
    const button = await screen.findByRole("button", { name: PENDING });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).not.toBeDisabled();
    expect(button).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent(PENDING);
    await act(async () => {
      gate.resolve(jsonResponse({}));
    });
  });

  it("ignores repeated keyboard activation while pending", async () => {
    const gate = deferred();
    const { calls } = stubLogout(() => gate.promise);
    renderShell("/app");
    await settleShell();
    sidebarButton(IDLE).focus();
    fireEvent.click(sidebarButton(IDLE));
    const button = await screen.findByRole("button", { name: PENDING });
    // Enter and Space on a button both end in a click; the control is aria-disabled, not removed from the tab order.
    for (const key of ["Enter", " ", "Enter"]) {
      fireEvent.keyDown(button, { key });
      fireEvent.keyUp(button, { key });
      fireEvent.click(button);
    }
    await expectLogoutCount(calls, 1);
    await act(async () => {
      gate.resolve(jsonResponse({}));
    });
  });

  it("shows a concise failure message, releases the control and does not navigate", async () => {
    const { calls } = stubLogout(serverError);
    renderShell("/app");
    await settleShell();
    fireEvent.click(sidebarButton(IDLE));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(FAILURE);
    expect(alert.textContent).not.toMatch(/internal|backend|stack|500/i);
    expect(failureMessages()).toHaveLength(1); // one visible message: the shell banner (the sidebar shows none)
    expect(banner()).toBe(alert);
    await expectLogoutCount(calls, 1);
    const button = sidebarButton(IDLE);
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).not.toHaveAttribute("aria-busy");
    expect(screen.queryByRole("status")).toBeNull();
    // Still on the same page: a failed sign-out is never treated as a success.
    expect(screen.getByRole("heading", { level: 1, name: "Dashboard page" })).toBeInTheDocument();
  });

  it("allows a retry after a failure, clears the message and then succeeds", async () => {
    const { calls } = stubLogout(serverError, ok);
    renderShell("/app");
    await settleShell();
    fireEvent.click(sidebarButton(IDLE));
    await screen.findByRole("alert");
    fireEvent.click(sidebarButton(IDLE));
    await screen.findByRole("button", { name: PENDING });
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(countCalls(calls, "/api/identity/logout", "POST")).toBe(2));
  });

  it("does not retry automatically after a failure", async () => {
    const { calls } = stubLogout(serverError);
    renderShell("/app");
    await settleShell();
    fireEvent.click(sidebarButton(IDLE));
    await screen.findByRole("alert");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    await expectLogoutCount(calls, 1);
  });

  it("produces no unhandled promise rejection when sign-out fails", async () => {
    const onUnhandled = vi.fn();
    process.on("unhandledRejection", onUnhandled);
    try {
      stubLogout(serverError);
      renderShell("/app");
      await settleShell();
      fireEvent.click(sidebarButton(IDLE));
      await screen.findByRole("alert");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("also sends a single request under React StrictMode", async () => {
    const gate = deferred();
    const { calls } = stubLogout(() => gate.promise);
    renderShell("/app", { strict: true });
    await settleShell();
    const button = sidebarButton(IDLE);
    act(() => {
      button.click();
      button.click();
    });
    await expectLogoutCount(calls, 1);
    await act(async () => {
      gate.resolve(jsonResponse({}));
    });
  });
});

describe("sidebar and drawer share one Sign out owner", () => {
  it("shows the pending state in the drawer and sends no second request when opened mid-flight", async () => {
    const gate = deferred();
    const { calls } = stubLogout(() => gate.promise);
    renderShell("/app");
    await settleShell();
    fireEvent.click(sidebarButton(IDLE));
    await screen.findByRole("button", { name: PENDING });
    await openDrawer();
    const inDrawer = within(drawer()).getByRole("button", { name: PENDING });
    expect(inDrawer).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(inDrawer);
    fireEvent.click(inDrawer);
    await expectLogoutCount(calls, 1);
    await act(async () => {
      gate.resolve(jsonResponse({}));
    });
  });

  it("starts from the drawer, blocks the persistent sidebar copy and reports a failure in the drawer", async () => {
    const gate = deferred();
    const { calls } = stubLogout(() => gate.promise, ok);
    renderShell("/app");
    await settleShell();
    await openDrawer();
    fireEvent.click(within(drawer()).getByRole("button", { name: IDLE }));
    // Both bodies read the same state: every Sign out control is pending, and a click on any of them is ignored.
    for (const control of screen.getAllByRole("button", { name: PENDING })) fireEvent.click(control);
    await expectLogoutCount(calls, 1);
    await act(async () => {
      gate.resolve(jsonResponse({ error: { message: "nope" } }, 500));
    });
    expect(await within(drawer()).findByRole("alert")).toHaveTextContent(FAILURE);
    expect(within(drawer()).getByRole("button", { name: IDLE })).not.toHaveAttribute("aria-disabled");
  });
});

describe("sign-out failure when the mobile drawer is closed (UX-3B.1-D2 / F-02)", () => {
  function installMatchMedia() {
    const listeners: Array<(event: { matches: boolean }) => void> = [];
    (window as unknown as { matchMedia: unknown }).matchMedia = vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
        if (query === "(min-width: 1024px)") listeners.push(listener);
      },
      removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      },
      addListener: () => undefined,
      removeListener: () => undefined,
    }));
    return listeners;
  }

  it("keeps the failure visible after the drawer was closed mid-flight, without reopening it, and never rejects unhandled", async () => {
    const onUnhandled = vi.fn();
    process.on("unhandledRejection", onUnhandled);
    try {
      const gate = deferred();
      const { calls } = stubLogout(() => gate.promise);
      renderShell("/app");
      await settleShell();
      await openDrawer();
      fireEvent.click(within(drawer()).getByRole("button", { name: IDLE }));
      await closeDrawerAndWait();
      expect(failureMessages()).toHaveLength(0);
      await act(async () => {
        gate.resolve(jsonResponse({ error: { message: "internal backend detail" } }, 500));
      });
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(FAILURE);
      expect(alert).toBe(banner());
      expect(failureMessages()).toHaveLength(1);
      expect(screen.queryByRole("dialog")).toBeNull(); // the drawer was not reopened
      await expectLogoutCount(calls, 1);
      expect(sidebarButton(IDLE)).not.toHaveAttribute("aria-disabled");
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("shows the failure once when the drawer is reopened (inline, banner hidden) and then returns the banner without a second alert", async () => {
    const gate = deferred();
    stubLogout(() => gate.promise);
    renderShell("/app");
    await settleShell();
    await openDrawer();
    fireEvent.click(within(drawer()).getByRole("button", { name: IDLE }));
    await closeDrawerAndWait();
    await act(async () => {
      gate.resolve(jsonResponse({}, 500));
    });
    await screen.findByRole("alert");
    await openDrawer();
    expect(failureMessages()).toHaveLength(1);
    expect(within(drawer()).getByRole("alert")).toHaveTextContent(FAILURE);
    expect(banner()).toBeNull();
    await closeDrawerAndWait();
    // The drawer was reopened, so the returning banner is shown but not announced a second time.
    expect(failureMessages()).toHaveLength(1);
    expect(banner()).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("announces a failure that happens inside the open drawer there (one message) and only shows the banner after closing", async () => {
    const gate = deferred();
    stubLogout(() => gate.promise);
    renderShell("/app");
    await settleShell();
    await openDrawer();
    fireEvent.click(within(drawer()).getByRole("button", { name: IDLE }));
    await act(async () => {
      gate.resolve(jsonResponse({}, 500));
    });
    expect(await within(drawer()).findByRole("alert")).toHaveTextContent(FAILURE);
    expect(failureMessages()).toHaveLength(1);
    expect(banner()).toBeNull();
    await closeDrawerAndWait();
    expect(failureMessages()).toHaveLength(1);
    expect(banner()).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears the failure as soon as a retry starts, sends exactly one more request, and offers the retry from the reopened drawer", async () => {
    const gate = deferred();
    const { calls } = stubLogout(serverError, () => gate.promise);
    renderShell("/app");
    await settleShell();
    fireEvent.click(sidebarButton(IDLE));
    await screen.findByRole("alert");
    await expectLogoutCount(calls, 1);
    await openDrawer();
    fireEvent.click(within(drawer()).getByRole("button", { name: IDLE }));
    expect(failureMessages()).toHaveLength(0);
    expect(within(drawer()).getByRole("button", { name: PENDING })).toHaveAttribute("aria-disabled", "true");
    await expectLogoutCount(calls, 2);
    await act(async () => {
      gate.resolve(jsonResponse({}));
    });
  });

  it("dismisses the banner without sending a request or re-arming the guard incorrectly", async () => {
    const { calls } = stubLogout(serverError, ok);
    renderShell("/app");
    await settleShell();
    fireEvent.click(sidebarButton(IDLE));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss sign-out message" }));
    expect(failureMessages()).toHaveLength(0);
    expect(banner()).toBeNull();
    await expectLogoutCount(calls, 1);
    fireEvent.click(sidebarButton(IDLE)); // retry is still available
    await waitFor(() => expect(countCalls(calls, "/api/identity/logout", "POST")).toBe(2));
  });

  it("shows the banner when the viewport grows to the sidebar layout (drawer closes) while sign-out is pending and then fails", async () => {
    const listeners = installMatchMedia();
    const gate = deferred();
    const { calls } = stubLogout(() => gate.promise);
    renderShell("/app");
    await settleShell();
    await openDrawer();
    fireEvent.click(within(drawer()).getByRole("button", { name: IDLE }));
    act(() => {
      listeners.forEach((listener) => listener({ matches: true }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sidebarButton(PENDING)).toHaveAttribute("aria-disabled", "true"); // the persistent sidebar shares the pending state
    fireEvent.click(sidebarButton(PENDING));
    await expectLogoutCount(calls, 1);
    await act(async () => {
      gate.resolve(jsonResponse({}, 500));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(FAILURE);
    expect(failureMessages()).toHaveLength(1);
    await expectLogoutCount(calls, 1);
  });
});
