import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, useNavigate, type NavigateFunction } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDialogStackDepth } from "@/components/ui/dialog-stack";
import { renderShell, settleShell, stubApi } from "../../../tests/shellHelpers";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as { matchMedia?: unknown }).matchMedia;
  document.body.style.overflow = "";
});

const menuButton = () => screen.getByRole("button", { name: "Open navigation menu" });
const drawer = () => screen.getByRole("dialog", { name: "Navigation menu" });
const closeButton = () => screen.getByRole("button", { name: "Close navigation menu" });
const waitForDrawerGone = () => waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

async function openDrawer() {
  const button = menuButton();
  button.focus();
  fireEvent.click(button);
  await screen.findByRole("dialog", { name: "Navigation menu" });
  return button;
}

describe("NavDrawer opening and closing", () => {
  it("is closed by default and opens as a named modal dialog from the menu button", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    expect(screen.queryByRole("dialog")).toBeNull();
    await openDrawer();
    expect(drawer()).toHaveAttribute("aria-modal", "true");
    expect(menuButton()).toHaveAttribute("aria-expanded", "true");
  });

  it("contains the same labelled navigation, account and Sign out as the sidebar", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    await openDrawer();
    const inside = within(drawer());
    expect(inside.getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
    expect(inside.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
      "/app",
      "/app/courses",
      "/app/billing",
      "/app/settings",
    ]);
    expect(inside.getByText("ada@example.com")).toBeInTheDocument();
    expect(inside.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
  });

  it("moves initial focus to the close button", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    await openDrawer();
    expect(closeButton()).toHaveFocus();
  });

  it("closes on Escape", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    await openDrawer();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitForDrawerGone();
    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes when the backdrop is clicked", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    await openDrawer();
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    await waitForDrawerGone();
  });

  it("closes with the close button", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    await openDrawer();
    fireEvent.click(closeButton());
    await waitForDrawerGone();
  });

  it("uses the drawer presentation: left-anchored, 85vw capped at 320px, sidebar surface", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    await openDrawer();
    const panel = drawer();
    for (const token of ["left-0", "w-[85vw]", "max-w-80", "bg-sidebar", "inset-y-0"]) {
      expect(panel.className).toContain(token);
    }
  });
});

describe("NavDrawer focus lifecycle", () => {
  it("traps Tab inside the drawer in both directions", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    await openDrawer();
    // Last control is Sign out; Tab wraps to the first (close button).
    const signOut = within(drawer()).getByRole("button", { name: "Sign out" });
    signOut.focus();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab" });
    expect(closeButton()).toHaveFocus();
    // Shift+Tab on the first control wraps to the last.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab", shiftKey: true });
    expect(signOut).toHaveFocus();
  });

  it("makes the page inert and locks scrolling while open, and releases both afterwards", async () => {
    stubApi();
    const { container } = renderShell("/app");
    await settleShell();
    expect(container).not.toHaveAttribute("inert");
    await openDrawer();
    expect(container).toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("hidden");
    expect(getDialogStackDepth()).toBe(1);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitForDrawerGone();
    expect(container).not.toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("");
    expect(getDialogStackDepth()).toBe(0);
  });

  it("restores focus to the menu button after Escape (no route change)", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    const opener = await openDrawer();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitForDrawerGone();
    await waitFor(() => expect(opener).toHaveFocus());
  });
});

describe("NavDrawer navigation", () => {
  it("closes after navigating, and focus lands on the new page heading instead of competing with focus restoration", async () => {
    stubApi();
    const { container } = renderShell("/app");
    await settleShell();
    await openDrawer();
    fireEvent.click(within(drawer()).getByRole("link", { name: "Courses" }));
    await waitForDrawerGone();
    expect(screen.getByRole("heading", { level: 1, name: "Courses page" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Courses page" })).toHaveFocus());
    expect(menuButton()).not.toHaveFocus();
    expect(container).not.toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("");
    expect(getDialogStackDepth()).toBe(0);
  });

  it("closes when the location changes by other means (e.g. browser back), then focuses the page heading", async () => {
    stubApi();
    let navigate: NavigateFunction | undefined;
    function CaptureNavigate() {
      navigate = useNavigate();
      return <p>Probe page</p>;
    }
    const { container } = renderShell("/app/captured", {
      extraRoutes: <Route path="/app/captured" element={<CaptureNavigate />} />,
    });
    await settleShell();
    await openDrawer();
    expect(navigate).toBeDefined();
    act(() => {
      navigate?.("/app/billing");
    });
    await waitForDrawerGone();
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Billing page" })).toHaveFocus());
    expect(container).not.toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("");
    expect(getDialogStackDepth()).toBe(0);
  });

  it("does not leave the app inert or scroll-locked after navigation through the drawer (StrictMode)", async () => {
    stubApi();
    const { container } = renderShell("/app", { strict: true });
    await settleShell();
    await openDrawer();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(within(drawer()).getByRole("link", { name: "Billing" }));
    await waitForDrawerGone();
    expect(container).not.toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("");
    expect(getDialogStackDepth()).toBe(0);
  });

  it("supports repeated open and close cycles in StrictMode with a single dialog each time", async () => {
    stubApi();
    renderShell("/app", { strict: true });
    await settleShell();
    for (let i = 0; i < 2; i += 1) {
      await openDrawer();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      fireEvent.click(closeButton());
      await waitForDrawerGone();
      expect(getDialogStackDepth()).toBe(0);
    }
  });
});

describe("NavDrawer responsive behaviour", () => {
  function installMatchMedia() {
    const listeners: Array<(event: { matches: boolean }) => void> = [];
    const matchMedia = vi.fn((query: string) => ({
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
    (window as unknown as { matchMedia: unknown }).matchMedia = matchMedia;
    return listeners;
  }

  it("closes safely when the viewport grows into the persistent-sidebar range, leaving nothing inert or locked", async () => {
    const listeners = installMatchMedia();
    stubApi();
    const { container } = renderShell("/app");
    await settleShell();
    await openDrawer();
    expect(listeners).toHaveLength(1);
    act(() => {
      listeners.forEach((listener) => listener({ matches: true }));
    });
    await waitForDrawerGone();
    expect(container).not.toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("");
    expect(getDialogStackDepth()).toBe(0);
  });

  it("ignores a change to a narrower viewport", async () => {
    const listeners = installMatchMedia();
    stubApi();
    renderShell("/app");
    await settleShell();
    await openDrawer();
    act(() => {
      listeners.forEach((listener) => listener({ matches: false }));
    });
    expect(drawer()).toBeInTheDocument();
  });

  it("removes its media-query listener on unmount", async () => {
    const listeners = installMatchMedia();
    stubApi();
    const { unmount } = renderShell("/app");
    await settleShell();
    expect(listeners).toHaveLength(1);
    unmount();
    expect(listeners).toHaveLength(0);
  });

  it("hides the menu button from the desktop breakpoint and the persistent sidebar below it", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    expect(menuButton().className).toContain("lg:hidden");
    expect(nav().closest("div.hidden")?.className).toContain("lg:flex");
  });
});

function nav() {
  return screen.getByRole("navigation", { name: "Workspace" });
}
