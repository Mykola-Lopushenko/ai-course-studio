import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, screen } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicLayout } from "@/layouts/PublicLayout";
import { THEME_STORAGE_KEY } from "@/theme/themeStorage";
import { SignInPage } from "@/routes/auth/SignInPage";
import { LandingPage } from "@/routes/LandingPage";
import { HERO_CONTENT } from "./landingContent";
import { jsonResponse, renderWithApp } from "../../../tests/shellHelpers";

/**
 * Theme behaviour on the public pages. jsdom has no real CSS, so colour
 * contrast and the look of either theme are NOT verified here - only that the
 * public header uses the single existing theme owner, and that route changes
 * and signing out never reset it.
 */
let unexpected: string[] = [];

/**
 * jsdom has no IntersectionObserver, which Motion's `whileInView` needs when the landing sections mount; without it the
 * route Error Boundary replaced the landing body (UX-2G.6B). This stub only supplies the missing interface, never fires a
 * callback, and is installed per test and removed by `vi.unstubAllGlobals()`.
 */
class StubIntersectionObserver {
  readonly root: Element | Document | null;
  readonly rootMargin: string;
  readonly thresholds: number[];

  constructor(_callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
    this.root = options.root ?? null;
    this.rootMargin = options.rootMargin ?? "0px";
    this.thresholds = Array.isArray(options.threshold) ? options.threshold : [options.threshold ?? 0];
  }

  observe() {}

  unobserve() {}

  disconnect() {}

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

beforeEach(() => {
  unexpected = [];
  vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);
  // The public layout resets scroll on a pathname change (H-01); jsdom does not implement window.scrollTo.
  vi.stubGlobal("scrollTo", vi.fn());
  window.localStorage.removeItem(THEME_STORAGE_KEY);
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true, value: () => {} });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/identity/me") return jsonResponse({ error: { message: "Not signed in" } }, 401);
      if (path === "/api/identity/providers") return jsonResponse({ providers: ["google"] });
      unexpected.push(path);
      return jsonResponse({ error: { message: "unexpected request" } }, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  window.localStorage.removeItem(THEME_STORAGE_KEY);
  document.documentElement.removeAttribute("data-theme");
  expect(unexpected, "unexpected requests").toEqual([]);
});

/** Positive prerequisite: theme assertions on "/" are only meaningful against a successfully rendered landing page. */
function expectLandingRendered() {
  expect(screen.getByRole("heading", { level: 1, name: HERO_CONTENT.headline })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Something went wrong" })).toBeNull();
  expect(document.getElementById("pricing")).not.toBeNull();
}

function renderPublic(route = "/") {
  const result = renderPublicRoutes(route);
  if (route === "/") expectLandingRendered();
  return result;
}

function renderPublicRoutes(route: string) {
  return renderWithApp(
    <Routes>
      <Route element={<PublicLayout />}>
        <Route path="/" element={<LandingPage />} />
        <Route path="/sign-in" element={<SignInPage />} />
      </Route>
    </Routes>,
    { route },
  );
}

describe("public pages and the existing theme owner", () => {
  it("starts dark by default and exposes one Dark/Light control with the right pressed state", async () => {
    renderPublic();
    await screen.findAllByRole("link", { name: "Start creating" });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(screen.getAllByRole("group", { name: "Color theme" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Dark theme" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Light theme" })).toHaveAttribute("aria-pressed", "false");
  });

  it("switches to light, applies it to the document and persists it under the existing key", async () => {
    renderPublic();
    await screen.findAllByRole("link", { name: "Start creating" });
    fireEvent.click(screen.getByRole("button", { name: "Light theme" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(screen.getByRole("button", { name: "Light theme" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Dark theme" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });

  it("keeps the chosen theme when navigating between the landing page and Sign In", async () => {
    renderPublic("/");
    await screen.findAllByRole("link", { name: "Start creating" });
    fireEvent.click(screen.getByRole("button", { name: "Light theme" }));
    fireEvent.click(screen.getAllByRole("link", { name: "Sign in" })[0]!);
    expect(await screen.findByRole("heading", { level: 1, name: "Sign in to AI Course Builder" })).toBeInTheDocument();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(screen.getByRole("button", { name: "Light theme" })).toHaveAttribute("aria-pressed", "true");
  });

  it("honours a stored light theme on first render of the Sign In page", async () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    renderPublic("/sign-in");
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });
});

describe("theme source guardrails", () => {
  const read = (file: string) => readFileSync(resolve(__dirname, file), "utf8");
  const files = [
    "PublicHeader.tsx",
    "PublicFooter.tsx",
    "HeroSection.tsx",
    "HeroLightTrails.tsx",
    "WorkspaceShowcase.tsx",
    "PricingSection.tsx",
    "FaqSection.tsx",
    "../auth/SignInProviders.tsx",
    "../auth/SignInBrandPanel.tsx",
  ];

  it("keeps no independent theme state or storage in public code", () => {
    for (const file of files) {
      const text = read(file);
      expect(text, file).not.toMatch(/localStorage|sessionStorage|data-theme|prefers-color-scheme|matchMedia\(["'`]\(prefers-color/);
    }
  });

  it("uses theme tokens rather than hard-coded colours in components", () => {
    for (const file of files) {
      expect(read(file), file).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(\s*\d/);
    }
  });

  it("scopes the only light-theme override to the existing data-theme attribute", () => {
    const css = read("heroTrails.css");
    expect(css).toMatch(/:root\[data-theme="light"\] \.pt-trails/);
    expect(css).not.toMatch(/prefers-color-scheme/);
  });

  it("does not change the shared hero gradient token", () => {
    for (const file of files) expect(read(file), file).not.toMatch(/--hero-gradient|bg-hero-gradient/);
  });
});
