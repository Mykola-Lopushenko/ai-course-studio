import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countCalls, renderShell, settleShell, stubApi, USER } from "../../../tests/shellHelpers";

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const nav = () => screen.getByRole("navigation", { name: "Workspace" });
const link = (name: string) => within(nav()).getByRole("link", { name });

describe("AppShell navigation", () => {
  it("renders one labelled Workspace navigation with the four existing destinations", async () => {
    stubApi();
    renderShell("/app");
    const links = within(nav()).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Dashboard", "/app"],
      ["Courses", "/app/courses"],
      ["Billing", "/app/billing"],
      ["Settings", "/app/settings"],
    ]);
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    await settleShell();
  });

  it.each([
    ["/app", "Dashboard", "page"],
    ["/app/courses", "Courses", "page"],
    ["/app/courses/abc", "Courses", "true"],
    ["/app/courses/new", "Courses", "true"],
    ["/app/billing", "Billing", "page"],
    ["/app/settings", "Settings", "page"],
  ])("at %s marks %s as aria-current=%s and no other item", async (route, label, expected) => {
    stubApi();
    renderShell(route);
    for (const item of ["Dashboard", "Courses", "Billing", "Settings"]) {
      if (item === label) {
        expect(link(item)).toHaveAttribute("aria-current", expected);
      } else {
        expect(link(item)).not.toHaveAttribute("aria-current");
      }
    }
    await settleShell();
  });

  it("does not mark Dashboard (or anything) current on an unknown authenticated path", async () => {
    stubApi();
    renderShell("/app/does-not-exist");
    for (const item of ["Dashboard", "Courses", "Billing", "Settings"]) {
      expect(link(item)).not.toHaveAttribute("aria-current");
    }
    await settleShell();
  });

  it("gives the active section a visible state beyond colour (selected surface and accent bar)", async () => {
    stubApi();
    renderShell("/app/courses/abc");
    expect(link("Courses").className).toContain("bg-selected");
    expect(link("Courses").querySelector("span[aria-hidden='true'].bg-primary")).not.toBeNull();
    expect(link("Billing").className).not.toContain("bg-selected");
    await settleShell();
  });

  it("uses 15px labels, 20px decorative icons and 48px targets for nav items", async () => {
    stubApi();
    renderShell("/app");
    const dashboard = link("Dashboard");
    expect(dashboard.className).toContain("text-[15px]");
    expect(dashboard.className).toContain("h-12");
    const icon = dashboard.querySelector("svg");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon?.getAttribute("class")).toContain("h-5");
    await settleShell();
  });

  it("shows the account in the footer and delegates Sign out to the logout API", async () => {
    const { calls } = stubApi();
    renderShell("/app");
    expect(await screen.findByText(USER.email)).toBeInTheDocument();
    expect(screen.getByText(USER.name)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(countCalls(calls, "/api/identity/logout", "POST")).toBe(1));
  });
});

describe("AppShell header and landmarks", () => {
  it("has a banner with workspace context, credit balance and theme control, and no breadcrumb", async () => {
    stubApi();
    renderShell("/app/courses");
    const banner = screen.getByRole("banner");
    expect(within(banner).getByText("Courses")).toBeInTheDocument();
    expect(await within(banner).findByRole("link", { name: /Credits: 340 available/ })).toHaveAttribute("href", "/app/billing");
    expect(within(banner).getByRole("group", { name: "Color theme" })).toBeInTheDocument();
    expect(within(banner).queryByRole("navigation")).toBeNull();
    await settleShell();
  });

  it("adds no Create New Course action to the shell (page-level actions only)", async () => {
    stubApi();
    renderShell("/app");
    expect(screen.queryByRole("link", { name: /create/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /create/i })).toBeNull();
    await settleShell();
  });

  it("has exactly one main landmark that is a focusable target", async () => {
    stubApi();
    renderShell("/app");
    const main = screen.getByRole("main");
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(main).toHaveAttribute("id", "main-content");
    expect(main).toHaveAttribute("tabindex", "-1");
    await settleShell();
  });

  it("makes the skip link the first focusable control and moves focus to main", async () => {
    stubApi();
    renderShell("/app");
    const skip = screen.getByRole("link", { name: "Skip to main content" });
    expect(skip).toHaveAttribute("href", "#main-content");
    const firstFocusable = document.querySelector<HTMLElement>("a[href], button, input, select, textarea");
    expect(firstFocusable).toBe(skip);
    fireEvent.click(skip);
    expect(screen.getByRole("main")).toHaveFocus();
    await settleShell();
  });

  it("names every icon-only control", async () => {
    stubApi();
    renderShell("/app");
    const banner = screen.getByRole("banner");
    const menu = within(banner).getByRole("button", { name: "Open navigation menu" });
    expect(menu).toHaveAttribute("aria-haspopup", "dialog");
    expect(menu).toHaveAttribute("aria-expanded", "false");
    expect(menu.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(within(banner).getByRole("button", { name: "Dark theme" })).toBeInTheDocument();
    expect(within(banner).getByRole("button", { name: "Light theme" })).toBeInTheDocument();
    await settleShell();
  });

  it("sets a meaningful document title per pathname", async () => {
    stubApi();
    renderShell("/app/billing");
    expect(document.title).toBe("Billing · AI Course Builder");
    await settleShell();
  });

  it("makes the header sticky (CSS only, never fixed) and opaque, keeping the 64px height", async () => {
    stubApi();
    renderShell("/app");
    const header = screen.getByRole("banner");
    expect(header).toHaveClass("sticky", "top-0", "z-30", "h-16", "bg-background");
    expect(header.className).not.toMatch(/\bfixed\b/);
    expect(header.className).not.toMatch(/bg-background\//);
    await settleShell();
  });

  it("makes the page theme switchable from the header", async () => {
    stubApi();
    renderShell("/app");
    fireEvent.click(screen.getByRole("button", { name: "Light theme" }));
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    await settleShell();
  });
});

describe("AppShell development diagnostics", () => {
  it("shows backend diagnostics in development", async () => {
    vi.stubEnv("DEV", true);
    stubApi();
    renderShell("/app");
    expect(await screen.findByText(/backend/i)).toBeInTheDocument();
    await settleShell();
  });

  it("does not show backend diagnostics outside development", async () => {
    vi.stubEnv("DEV", false);
    const { calls } = stubApi();
    renderShell("/app");
    await settleShell();
    expect(screen.queryByText(/backend/i)).toBeNull();
    expect(countCalls(calls, "/api/health")).toBe(0);
  });
});

describe("AppShell source guards", () => {
  const read = (file: string) => readFileSync(resolve(__dirname, file), "utf8");

  it("uses theme tokens only: no hard-coded colours in the shell components", () => {
    for (const file of ["AppShell.tsx", "NavItem.tsx", "NavDrawer.tsx", "CreditPill.tsx", "ThemeToggle.tsx", "SkipLink.tsx"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source, file).not.toMatch(/\b(?:bg|text|border)-(?:black|white|slate|gray|zinc|neutral|red|green|blue)-?\d*/);
    }
  });

  it("keeps the persistent sidebar at 264px from the 1024px breakpoint", () => {
    const source = read("AppShell.tsx");
    expect(source).toContain("w-[264px]");
    expect(source).toContain("lg:flex");
    expect(source).toContain("(min-width: 1024px)");
  });
});
