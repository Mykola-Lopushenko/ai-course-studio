import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import initScript from "../../public/theme-init.js?raw";
import indexHtml from "../../index.html?raw";
import { DEFAULT_THEME, THEME_STORAGE_KEY, applyTheme, readStoredTheme } from "./themeStorage";

const root = () => document.documentElement;

function runBootstrap() {
  root().removeAttribute("data-theme");
  root().style.colorScheme = "";
  new Function(initScript)();
}

beforeEach(() => {
  window.localStorage.clear();
  root().removeAttribute("data-theme");
  root().style.colorScheme = "";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("theme bootstrap (public/theme-init.js)", () => {
  it("uses the same storage key as the provider", () => {
    const match = initScript.match(/var KEY = "([^"]+)"/);
    expect(match?.[1]).toBe(THEME_STORAGE_KEY);
  });

  it("matches provider initialization for every stored value", () => {
    const cases: Array<string | null> = [null, "dark", "light", "system", "LIGHT", "", "null"];
    for (const stored of cases) {
      window.localStorage.clear();
      if (stored !== null) window.localStorage.setItem(THEME_STORAGE_KEY, stored);
      runBootstrap();
      expect(root().getAttribute("data-theme")).toBe(readStoredTheme());
      expect(root().style.colorScheme).toBe(readStoredTheme());
    }
  });

  it("matches provider initialization when storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    runBootstrap();
    expect(readStoredTheme()).toBe(DEFAULT_THEME);
    expect(root().getAttribute("data-theme")).toBe(DEFAULT_THEME);
    expect(root().style.colorScheme).toBe(DEFAULT_THEME);
  });

  it("sets the same document state as applyTheme", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    runBootstrap();
    const bootAttr = root().getAttribute("data-theme");
    const bootScheme = root().style.colorScheme;
    root().removeAttribute("data-theme");
    root().style.colorScheme = "";
    applyTheme("light");
    expect(root().getAttribute("data-theme")).toBe(bootAttr);
    expect(root().style.colorScheme).toBe(bootScheme);
  });
});

describe("index.html", () => {
  it("falls back to the dark theme before any script runs", () => {
    expect(indexHtml).toMatch(/<html[^>]*data-theme="dark"/);
  });

  it("loads the bootstrap synchronously, externally, before the app module", () => {
    const boot = indexHtml.indexOf('<script src="/theme-init.js"></script>');
    const app = indexHtml.indexOf('type="module"');
    expect(boot).toBeGreaterThan(-1);
    expect(app).toBeGreaterThan(boot);
    // No inline script bodies (keeps a strict script-src viable).
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it("no longer depends on Google Fonts", () => {
    expect(indexHtml).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
  });

  it("preloads only the self-hosted Inter variable file", () => {
    const preloads = indexHtml.match(/rel="preload"/g) ?? [];
    expect(preloads).toHaveLength(1);
    expect(indexHtml).toContain('href="/fonts/inter/InterVariable.woff2"');
    expect(indexHtml).toMatch(/crossorigin/);
  });
});
