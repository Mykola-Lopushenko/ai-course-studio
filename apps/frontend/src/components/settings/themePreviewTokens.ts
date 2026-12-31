import type { CSSProperties } from "react";
import type { Theme } from "@/theme/themeStorage";

/**
 * Theme tokens used to draw the two Appearance previews.
 *
 * The app's themes are scoped to the document root (`:root[data-theme=...]` in
 * index.css), so a nested element cannot opt into the other theme with a
 * `data-theme` attribute, and switching the document attribute to render a
 * preview would change the real theme. Each preview therefore sets the SAME
 * custom properties locally, so the preview's own Tailwind token classes
 * (`bg-background`, `bg-surface`, `bg-primary`, ...) resolve to that theme no
 * matter which theme the app is in.
 *
 * These values are a copy of index.css; themePreviewTokens.test.ts reads
 * index.css and fails if they ever drift.
 */
export const PREVIEW_TOKENS: Record<Theme, Record<string, string>> = {
  dark: {
    "--background": "217 48% 12%",
    "--sidebar": "217.5 50% 9.4%",
    "--surface": "215 41.9% 16.9%",
    "--muted": "215.4 39.4% 19.4%",
    "--interactive": "215.8 38.2% 26.7%",
    "--foreground": "222.9 100% 97.3%",
    "--muted-foreground": "215.4 28.9% 73.5%",
    "--border": "215.8 37.7% 29.6%",
    "--primary": "225.5 72.2% 56.3%",
    "--primary-foreground": "0 0% 100%",
    "--glow": "191.9 77.4% 38.2%",
  },
  light: {
    "--background": "217.5 57.1% 97.3%",
    "--sidebar": "216 55.6% 94.7%",
    "--surface": "0 0% 100%",
    "--muted": "215 50% 95.3%",
    "--interactive": "217.9 51.4% 92.7%",
    "--foreground": "217 51% 12%",
    "--muted-foreground": "216.3 21% 40.2%",
    "--border": "215.2 36.7% 84.5%",
    "--primary": "225.5 72.2% 56.3%",
    "--primary-foreground": "0 0% 100%",
    "--glow": "191.9 77.4% 38.2%",
  },
};

export function previewStyle(theme: Theme): CSSProperties {
  return PREVIEW_TOKENS[theme] as unknown as CSSProperties;
}
