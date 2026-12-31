import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ThemeContext, type ThemeContextValue } from "./ThemeContext";
import {
  applyTheme,
  getStorage,
  isTheme,
  readStoredTheme,
  themeFromStorageEvent,
  writeStoredTheme,
  type Theme,
} from "./themeStorage";

/**
 * Single owner of the theme state. Dark by default, no OS-preference
 * override, persisted only in the browser. It does not depend on auth, so
 * signing in or out never resets the theme.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => readStoredTheme());
  const themeRef = useRef(theme);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  // Cross-tab sync, including storage removal and clear().
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const next = themeFromStorageEvent(event, getStorage());
      if (next === null) return;
      themeRef.current = next;
      setThemeState(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setTheme = useCallback((next: Theme) => {
    if (!isTheme(next)) return;
    themeRef.current = next;
    setThemeState(next);
    writeStoredTheme(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(themeRef.current === "dark" ? "light" : "dark");
  }, [setTheme]);

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, setTheme, toggleTheme }),
    [theme, setTheme, toggleTheme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
