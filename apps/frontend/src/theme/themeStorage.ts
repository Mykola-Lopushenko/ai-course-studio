/**
 * Pure theme helpers shared by ThemeProvider. public/theme-init.js
 * re-implements `readStoredTheme` + `applyTheme` for the pre-paint
 * bootstrap; keep the two identical (covered by themeInit.test.ts).
 */

export type Theme = "dark" | "light";

export const THEME_STORAGE_KEY = "ai-course.theme";
export const DEFAULT_THEME: Theme = "dark";

export function isTheme(value: unknown): value is Theme {
  return value === "dark" || value === "light";
}

/** `window.localStorage`, or null when access itself throws (privacy modes). */
export function getStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Stored theme, or the Dark default when missing, invalid or unreadable. */
export function readStoredTheme(storage: Storage | null = getStorage()): Theme {
  try {
    const value = storage?.getItem(THEME_STORAGE_KEY);
    return isTheme(value) ? value : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/** Persists an explicit choice. Returns false when storage is unusable. */
export function writeStoredTheme(
  theme: Theme,
  storage: Storage | null = getStorage(),
): boolean {
  try {
    if (!storage) return false;
    storage.setItem(THEME_STORAGE_KEY, theme);
    return true;
  } catch {
    return false;
  }
}

export function applyTheme(
  theme: Theme,
  root: HTMLElement = document.documentElement,
): void {
  root.setAttribute("data-theme", theme);
  root.style.colorScheme = theme;
}

/**
 * Maps a `storage` event to the theme it implies, or null when the event is
 * unrelated. A cleared store (`key === null`), a removed key, and an
 * invalid value all fall back to the Dark default.
 */
export function themeFromStorageEvent(
  event: StorageEvent,
  storage: Storage | null = getStorage(),
): Theme | null {
  if (event.storageArea && storage && event.storageArea !== storage) return null;
  if (event.key === null) return DEFAULT_THEME;
  if (event.key !== THEME_STORAGE_KEY) return null;
  return isTheme(event.newValue) ? event.newValue : DEFAULT_THEME;
}
