import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/theme/ThemeProvider";
import { THEME_STORAGE_KEY } from "@/theme/themeStorage";
import { renderShell, settleShell, stubApi } from "../../../tests/shellHelpers";
import { ThemeToggle } from "./ThemeToggle";

function renderToggle() {
  return render(
    <ThemeProvider>
      <ThemeToggle />
    </ThemeProvider>,
  );
}

const dark = () => screen.getByRole("button", { name: "Dark theme" });
const light = () => screen.getByRole("button", { name: "Light theme" });

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

afterEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

describe("ThemeToggle", () => {
  it("is a labelled group with a Dark and a Light button", () => {
    renderToggle();
    const group = screen.getByRole("group", { name: "Color theme" });
    expect(group).toContainElement(dark());
    expect(group).toContainElement(light());
  });

  it("defaults to Dark and exposes the selected state with aria-pressed", () => {
    renderToggle();
    expect(dark()).toHaveAttribute("aria-pressed", "true");
    expect(light()).toHaveAttribute("aria-pressed", "false");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  });

  it("switches to Light immediately and persists through the existing storage key", () => {
    renderToggle();
    fireEvent.click(light());
    expect(light()).toHaveAttribute("aria-pressed", "true");
    expect(dark()).toHaveAttribute("aria-pressed", "false");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  it("switches back to Dark", () => {
    renderToggle();
    fireEvent.click(light());
    fireEvent.click(dark());
    expect(dark()).toHaveAttribute("aria-pressed", "true");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });

  it("starts from a stored Light preference (reload persistence)", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    renderToggle();
    expect(light()).toHaveAttribute("aria-pressed", "true");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });

  it("follows a change made in another tab (storage event)", () => {
    renderToggle();
    act(() => {
      window.localStorage.setItem(THEME_STORAGE_KEY, "light");
      window.dispatchEvent(
        new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "light", storageArea: window.localStorage }),
      );
    });
    expect(light()).toHaveAttribute("aria-pressed", "true");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });

  it("keeps the same button elements across a theme change, so focus is not lost", () => {
    renderToggle();
    const before = light();
    before.focus();
    fireEvent.click(before);
    expect(light()).toBe(before);
    expect(before).toHaveFocus();
  });

  it("uses native buttons that stay in the tab order, with decorative icons", () => {
    renderToggle();
    for (const button of [dark(), light()]) {
      expect(button.tagName).toBe("BUTTON");
      expect(button).toHaveAttribute("type", "button");
      expect(button).not.toHaveAttribute("tabindex", "-1");
      expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
      expect(button.className).toContain("focus-visible:ring-2");
    }
  });

  it("marks the selected segment with the selected-surface tokens", () => {
    renderToggle();
    expect(dark().className).toContain("bg-selected");
    expect(light().className).not.toContain("bg-selected");
    fireEvent.click(light());
    expect(light().className).toContain("bg-selected");
  });

  it("keeps no theme state or storage logic of its own (single source: ThemeProvider)", () => {
    const source = readFileSync(resolve(__dirname, "ThemeToggle.tsx"), "utf8");
    expect(source).toContain("useTheme()");
    expect(source).not.toMatch(/useState|localStorage|sessionStorage|setAttribute|createContext/);
    expect(source).not.toMatch(/ai-course\.theme/);
  });
});

/**
 * UX-3B.1 / H-05. jsdom loads no CSS and does no layout, so these assert the CLASS
 * CONTRACT that produces a 44 x 44 CSS px target in the compiled stylesheet
 * (`h-11 w-11` = 2.75rem); real pixel sizes, overflow and overlap at 320 / 360 /
 * 390px are manual browser checks.
 */
describe("ThemeToggle interaction target (class contract)", () => {
  it("gives each independently actionable button a 44 x 44 CSS px target", () => {
    renderToggle();
    for (const button of [dark(), light()]) {
      expect(button.className).toMatch(/(^|\s)h-11(\s|$)/);
      expect(button.className).toMatch(/(^|\s)w-11(\s|$)/);
      expect(button.className).not.toMatch(/(^|\s)(h|w)-(8|9|10)(\s|$)/);
    }
  });

  it("keeps the buttons and the group from shrinking below the 44px target in constrained flex rows", () => {
    renderToggle();
    for (const button of [dark(), light()]) expect(button.className).toMatch(/(^|\s)shrink-0(\s|$)/);
    expect(screen.getByRole("group", { name: "Color theme" }).className).toMatch(/(^|\s)shrink-0(\s|$)/);
  });

  it("sizes the buttons themselves, not only the decorative group around them", () => {
    renderToggle();
    const group = screen.getByRole("group", { name: "Color theme" });
    expect(group.className).not.toMatch(/(^|\s)(h|w|min-h|min-w)-/);
    expect(group.className).toContain("p-0.5");
    expect(group.className).not.toContain("overflow-hidden");
  });

  it("keeps two native, keyboard-reachable buttons with a visible focus ring and the existing icons", () => {
    renderToggle();
    for (const button of [dark(), light()]) {
      expect(button.tagName).toBe("BUTTON");
      expect(button).toHaveAttribute("type", "button");
      expect(button).not.toHaveAttribute("tabindex");
      expect(button.className).toContain("focus-visible:ring-2");
      expect(button.querySelector("svg")).not.toBeNull();
      button.focus();
      expect(button).toHaveFocus();
    }
  });

  it("keeps the accessible names and pressed states after selection by click", () => {
    renderToggle();
    fireEvent.click(light());
    expect(screen.getAllByRole("button").map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-pressed")])).toEqual([
      ["Dark theme", "false"],
      ["Light theme", "true"],
    ]);
  });

  it("is still placed in shrinkable header groups that keep the credit balance and navigation reachable", () => {
    const app = readFileSync(resolve(__dirname, "AppShell.tsx"), "utf8");
    expect(app).toMatch(/<div className="flex min-w-0 items-center gap-2 sm:gap-3">\s*<CreditPill \/>\s*<ThemeToggle \/>/);
    // The menu button stays 44px and shrink-0. Scoped to the "Open navigation menu" <button> itself (not any other
    // button in AppShell). Its responsive visibility is supplied separately through cn(): the ordinary shell hides it
    // from lg (1024px), the Course Studio from xl (1280px).
    const labelAt = app.indexOf('aria-label="Open navigation menu"');
    expect(labelAt).toBeGreaterThan(-1);
    const menuButton = app.slice(app.lastIndexOf("<button", labelAt), app.indexOf("</button>", labelAt));
    expect(menuButton).toMatch(/"inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg\b[^"]*"/);
    expect(menuButton).toContain('inStudio ? "xl:hidden" : "lg:hidden"');
    const pill = readFileSync(resolve(__dirname, "CreditPill.tsx"), "utf8");
    expect(pill).toContain("min-w-0");
    expect(pill).toContain("truncate");
    const pub = readFileSync(resolve(__dirname, "../public/PublicHeader.tsx"), "utf8");
    expect(pub).toMatch(/<div className="flex items-center gap-2 sm:gap-3">\s*<ThemeToggle \/>/);
    expect(pub).toContain("min-[440px]:not-sr-only"); // wordmark is already hidden on narrow phones to make room
  });
});

/**
 * The same contract on the RENDERED menu trigger of each shell variant. jsdom applies no stylesheet, so this verifies
 * the class contract that produces the responsive behaviour (which breakpoint hides the trigger, and the 44 x 44 px
 * non-shrinking target), not real CSS visibility at a viewport width - that is a manual browser check.
 */
describe("AppShell menu trigger (rendered class contract)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const trigger = () => screen.getByRole("button", { name: "Open navigation menu" });
  const expectTarget = (button: HTMLElement) => {
    expect(button.className).toMatch(/(^|\s)h-11(\s|$)/);
    expect(button.className).toMatch(/(^|\s)w-11(\s|$)/);
    expect(button.className).toMatch(/(^|\s)shrink-0(\s|$)/);
  };

  it("ordinary shell: the trigger is hidden from lg (1024px), stays 44 x 44 and shrink-0, beside the credit balance and theme control", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    expectTarget(trigger());
    expect(trigger().className).toMatch(/(^|\s)lg:hidden(\s|$)/);
    expect(trigger().className).not.toMatch(/(^|\s)xl:hidden(\s|$)/);
    expect(screen.getByRole("link", { name: /Credits: 340 available/ })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Color theme" })).toBeInTheDocument();
  });

  it("Course Studio: the trigger is hidden from xl (1280px), stays 44 x 44 and shrink-0, beside the credit balance and theme control", async () => {
    stubApi();
    renderShell("/app/courses/abc");
    await settleShell();
    expectTarget(trigger());
    expect(trigger().className).toMatch(/(^|\s)xl:hidden(\s|$)/);
    expect(trigger().className).not.toMatch(/(^|\s)lg:hidden(\s|$)/);
    expect(screen.getByRole("link", { name: /Credits: 340 available/ })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Color theme" })).toBeInTheDocument();
  });
});
