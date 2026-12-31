import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  applyTheme,
  getStorage,
  isTheme,
  readStoredTheme,
  themeFromStorageEvent,
  writeStoredTheme,
} from "./themeStorage";

function storageEvent(init: StorageEventInit): StorageEvent {
  return new StorageEvent("storage", init);
}

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.colorScheme = "";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("themeStorage", () => {
  it("accepts exactly the dark and light themes", () => {
    expect(isTheme("dark")).toBe(true);
    expect(isTheme("light")).toBe(true);
    for (const bad of ["system", "Dark", "", null, undefined, 1, {}]) {
      expect(isTheme(bad)).toBe(false);
    }
  });

  it("defaults to dark when nothing is stored", () => {
    expect(DEFAULT_THEME).toBe("dark");
    expect(readStoredTheme()).toBe("dark");
  });

  it("reads a valid stored dark theme", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
    expect(readStoredTheme()).toBe("dark");
  });

  it("reads a valid stored light theme", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    expect(readStoredTheme()).toBe("light");
  });

  it("falls back to dark for invalid stored values", () => {
    for (const bad of ["system", "LIGHT", "blue", "", "null", "undefined"]) {
      window.localStorage.setItem(THEME_STORAGE_KEY, bad);
      expect(readStoredTheme()).toBe("dark");
    }
  });

  it("falls back to dark when reading storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readStoredTheme()).toBe("dark");
  });

  it("falls back to dark when no storage is available", () => {
    expect(readStoredTheme(null)).toBe("dark");
  });

  it("returns null from getStorage when accessing localStorage throws", () => {
    const own = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    try {
      expect(getStorage()).toBeNull();
      expect(readStoredTheme()).toBe("dark");
      expect(writeStoredTheme("light")).toBe(false);
    } finally {
      if (own) Object.defineProperty(window, "localStorage", own);
      else delete (window as unknown as Record<string, unknown>).localStorage;
    }
  });

  it("persists an explicit theme and reports success", () => {
    expect(writeStoredTheme("light")).toBe(true);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  it("reports failure instead of throwing when writing fails", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    expect(writeStoredTheme("light")).toBe(false);
    expect(writeStoredTheme("dark", null)).toBe(false);
  });

  it("applies the theme attribute and the browser color scheme", () => {
    applyTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
    applyTheme("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("maps storage events to themes", () => {
    expect(
      themeFromStorageEvent(
        storageEvent({ key: THEME_STORAGE_KEY, newValue: "light", storageArea: window.localStorage }),
      ),
    ).toBe("light");
    // Removed key and invalid values fall back to the default.
    expect(
      themeFromStorageEvent(
        storageEvent({ key: THEME_STORAGE_KEY, newValue: null, storageArea: window.localStorage }),
      ),
    ).toBe("dark");
    expect(
      themeFromStorageEvent(
        storageEvent({ key: THEME_STORAGE_KEY, newValue: "bogus", storageArea: window.localStorage }),
      ),
    ).toBe("dark");
    // storage.clear() in another tab.
    expect(
      themeFromStorageEvent(storageEvent({ key: null, storageArea: window.localStorage })),
    ).toBe("dark");
  });

  it("ignores unrelated keys and other storage areas", () => {
    expect(
      themeFromStorageEvent(
        storageEvent({ key: "other", newValue: "light", storageArea: window.localStorage }),
      ),
    ).toBeNull();
    expect(
      themeFromStorageEvent(
        storageEvent({ key: THEME_STORAGE_KEY, newValue: "light", storageArea: window.sessionStorage }),
      ),
    ).toBeNull();
  });
});
