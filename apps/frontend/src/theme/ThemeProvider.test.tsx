import { StrictMode, useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "./ThemeProvider";
import { useTheme } from "./useTheme";
import { THEME_STORAGE_KEY } from "./themeStorage";

function Probe() {
  const { theme, setTheme, toggleTheme } = useTheme();
  return (
    <div>
      <span data-testid="theme">{theme}</span>
      <button onClick={() => setTheme("light")}>set-light</button>
      <button onClick={() => setTheme("dark")}>set-dark</button>
      <button onClick={() => setTheme("system" as never)}>set-invalid</button>
      <button onClick={toggleTheme}>toggle</button>
    </div>
  );
}

function renderProvider(strict = false) {
  const tree = (
    <ThemeProvider>
      <Probe />
    </ThemeProvider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const current = () => screen.getByTestId("theme").textContent;
const root = () => document.documentElement;

function dispatchStorage(init: StorageEventInit) {
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", { storageArea: window.localStorage, ...init }),
    );
  });
}

beforeEach(() => {
  window.localStorage.clear();
  root().removeAttribute("data-theme");
  root().style.colorScheme = "";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ThemeProvider", () => {
  it("defaults to dark and applies it to the document", () => {
    renderProvider();
    expect(current()).toBe("dark");
    expect(root().getAttribute("data-theme")).toBe("dark");
    expect(root().style.colorScheme).toBe("dark");
  });

  it("starts from a stored dark theme", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
    renderProvider();
    expect(current()).toBe("dark");
    expect(root().getAttribute("data-theme")).toBe("dark");
  });

  it("starts from a stored light theme with the matching color scheme", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    renderProvider();
    expect(current()).toBe("light");
    expect(root().getAttribute("data-theme")).toBe("light");
    expect(root().style.colorScheme).toBe("light");
  });

  it("ignores an invalid stored value and uses dark", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "solarized");
    renderProvider();
    expect(current()).toBe("dark");
    expect(root().getAttribute("data-theme")).toBe("dark");
  });

  it("switches theme, updates the document and persists the choice", () => {
    renderProvider();
    fireEvent.click(screen.getByText("set-light"));
    expect(current()).toBe("light");
    expect(root().getAttribute("data-theme")).toBe("light");
    expect(root().style.colorScheme).toBe("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");

    fireEvent.click(screen.getByText("set-dark"));
    expect(current()).toBe("dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });

  it("toggles between dark and light", () => {
    renderProvider();
    fireEvent.click(screen.getByText("toggle"));
    expect(current()).toBe("light");
    fireEvent.click(screen.getByText("toggle"));
    expect(current()).toBe("dark");
  });

  it("rejects an invalid theme passed to setTheme", () => {
    renderProvider();
    fireEvent.click(screen.getByText("set-invalid"));
    expect(current()).toBe("dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it("keeps working with the dark default when reading storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    renderProvider();
    expect(current()).toBe("dark");
    expect(root().getAttribute("data-theme")).toBe("dark");
  });

  it("still switches the theme for the session when writing storage throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    renderProvider();
    fireEvent.click(screen.getByText("set-light"));
    expect(current()).toBe("light");
    expect(root().getAttribute("data-theme")).toBe("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it("follows a theme change made in another tab", () => {
    renderProvider();
    dispatchStorage({ key: THEME_STORAGE_KEY, newValue: "light" });
    expect(current()).toBe("light");
    expect(root().getAttribute("data-theme")).toBe("light");
    expect(root().style.colorScheme).toBe("light");
  });

  it("does not write back to storage when applying a cross-tab update", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    renderProvider();
    dispatchStorage({ key: THEME_STORAGE_KEY, newValue: "light" });
    expect(setItem).not.toHaveBeenCalled();
  });

  it("returns to dark when the stored theme is removed in another tab", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    renderProvider();
    expect(current()).toBe("light");
    dispatchStorage({ key: THEME_STORAGE_KEY, newValue: null });
    expect(current()).toBe("dark");
    expect(root().getAttribute("data-theme")).toBe("dark");
  });

  it("returns to dark when storage is cleared in another tab", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    renderProvider();
    dispatchStorage({ key: null, newValue: null });
    expect(current()).toBe("dark");
  });

  it("ignores storage events for other keys", () => {
    renderProvider();
    dispatchStorage({ key: "something-else", newValue: "light" });
    expect(current()).toBe("dark");
  });

  it("removes its storage listener on unmount", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderProvider();
    const added = add.mock.calls.filter(([type]) => type === "storage").map(([, fn]) => fn);
    expect(added).toHaveLength(1);
    unmount();
    const removed = remove.mock.calls.filter(([type]) => type === "storage").map(([, fn]) => fn);
    expect(removed).toEqual(added);
  });

  it("works under React StrictMode with balanced listeners", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderProvider(true);
    expect(current()).toBe("light");
    expect(root().getAttribute("data-theme")).toBe("light");
    fireEvent.click(screen.getByText("set-dark"));
    expect(current()).toBe("dark");
    unmount();
    const added = add.mock.calls.filter(([type]) => type === "storage").length;
    const removed = remove.mock.calls.filter(([type]) => type === "storage").length;
    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
  });

  it("keeps the theme when the app tree below it remounts (sign-in / sign-out)", () => {
    function App() {
      const [signedIn, setSignedIn] = useState(false);
      return (
        <ThemeProvider>
          <button onClick={() => setSignedIn((v) => !v)}>auth</button>
          <Probe key={signedIn ? "app" : "public"} />
        </ThemeProvider>
      );
    }
    render(<App />);
    fireEvent.click(screen.getByText("set-light"));
    fireEvent.click(screen.getByText("auth"));
    expect(current()).toBe("light");
    fireEvent.click(screen.getByText("auth"));
    expect(current()).toBe("light");
    expect(root().getAttribute("data-theme")).toBe("light");
  });

  it("requires a provider for useTheme", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => render(<Probe />)).toThrow(/ThemeProvider/);
    spy.mockRestore();
  });
});
