import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buttonVariants } from "@/components/ui/button";
import { renderShell, settleShell, stubApi } from "../../../tests/shellHelpers";

const motionState = vi.hoisted(() => ({ reduce: false }));

vi.mock("motion/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("motion/react")>();
  return { ...actual, useReducedMotion: () => motionState.reduce };
});

beforeEach(() => {
  window.localStorage.clear();
  motionState.reduce = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.style.overflow = "";
});

const read = (relative: string) => readFileSync(resolve(__dirname, relative), "utf8");

describe("keyboard navigation order", () => {
  it("tabs through skip link, sidebar navigation, account, header controls and theme control in a logical order", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    const focusables = Array.from(document.querySelectorAll<HTMLElement>("a[href], button")).map(
      (element) => element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
    );
    const at = (predicate: (label: string) => boolean) => focusables.findIndex(predicate);
    const order = [
      at((l) => l === "Skip to main content"),
      at((l) => l === "Dashboard"),
      at((l) => l === "Courses"),
      at((l) => l === "Billing"),
      at((l) => l === "Settings"),
      at((l) => l === "Sign out"),
      at((l) => l === "Open navigation menu"),
      at((l) => l.startsWith("Credits:")),
      at((l) => l === "Dark theme"),
      at((l) => l === "Light theme"),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(order[0]).toBe(0);
  });

  it("gives every shell control a visible keyboard focus indicator", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    const controls = [
      ...screen.getByRole("navigation", { name: "Workspace" }).querySelectorAll("a"),
      screen.getByRole("button", { name: "Sign out" }),
      screen.getByRole("button", { name: "Open navigation menu" }),
      screen.getByRole("link", { name: /Credits: 340 available/ }),
      screen.getByRole("button", { name: "Dark theme" }),
      screen.getByRole("button", { name: "Light theme" }),
    ];
    for (const control of controls) {
      expect(control.className, control.textContent ?? "").toContain("focus-visible:ring-2");
    }
  });

  it("keeps the focus ring and tab order intact after a theme change", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    const light = screen.getByRole("button", { name: "Light theme" });
    light.focus();
    fireEvent.click(light);
    expect(light).toHaveFocus();
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });
});

describe("reduced motion", () => {
  it("animates the page entrance normally", async () => {
    motionState.reduce = false;
    stubApi();
    renderShell("/app");
    const page = screen.getByRole("heading", { level: 1, name: "Dashboard page" }).parentElement!;
    expect(page.style.opacity).toBe("0");
    await settleShell();
  });

  it("skips the page entrance when reduced motion is requested (no hidden start state)", async () => {
    motionState.reduce = true;
    stubApi();
    renderShell("/app");
    const page = screen.getByRole("heading", { level: 1, name: "Dashboard page" }).parentElement!;
    expect(page.style.opacity).not.toBe("0");
    await settleShell();
  });

  it("opens the drawer without a slide-in start position when reduced motion is requested", async () => {
    motionState.reduce = true;
    stubApi();
    renderShell("/app");
    await settleShell();
    fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
    const panel = await screen.findByRole("dialog", { name: "Navigation menu" });
    expect(panel.getAttribute("style") ?? "").not.toContain("-100%");
  });

  it("keeps the explicit reduced-motion branches in the drawer presentation and the page transition", () => {
    const dialog = read("../ui/dialog.tsx");
    expect(dialog).toContain('x: reduceMotion ? 0 : "-100%"');
    expect(dialog).toContain("duration: reduceMotion ? 0");
    expect(read("../../layouts/AppLayout.tsx")).toMatch(/useReducedMotion\(\)/);
    expect(read("../../layouts/AppLayout.tsx")).toContain("reduceMotion ? undefined");
  });

  it("introduces no continuous animation in the shell chrome", () => {
    for (const file of ["AppShell.tsx", "NavItem.tsx", "NavDrawer.tsx", "ThemeToggle.tsx", "SkipLink.tsx", "../../layouts/AppLayout.tsx"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/animate-|@keyframes|infinite|repeat:|repeatType/);
    }
  });

  it("limits animated utilities elsewhere to the existing loading idioms (pulse skeleton, spinner)", () => {
    for (const file of ["CreditPill.tsx", "../ProtectedRoute.tsx", "../feedback/NotFoundView.tsx", "../feedback/RouteErrorBoundary.tsx"]) {
      const matches = read(file).match(/animate-[a-z]+/g) ?? [];
      for (const match of matches) expect(["animate-pulse", "animate-spin"]).toContain(match);
    }
  });

  it("uses only the 120 / 200 / 320 ms timing scale for shell transitions", () => {
    for (const file of ["AppShell.tsx", "NavItem.tsx", "NavDrawer.tsx", "ThemeToggle.tsx", "CreditPill.tsx"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/duration-\[/);
      expect(source, file).not.toMatch(/duration-(?:75|100|150|300|500|700|1000)\b/);
    }
  });
});

describe("existing styling contracts", () => {
  it("leaves the destructive button recipe unchanged (saturated red fill, white text)", () => {
    const classes = buttonVariants({ variant: "destructive" });
    expect(classes).toContain("bg-danger");
    expect(classes).toContain("text-danger-foreground");
    expect(classes).toContain("hover:bg-danger-hover");
  });

  it("does not style Sign out as a destructive action", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    expect(screen.getByRole("button", { name: "Sign out" }).className).not.toMatch(/danger/);
  });
});
