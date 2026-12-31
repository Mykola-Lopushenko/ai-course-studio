import type { Config } from "tailwindcss";

/**
 * Every color is an HSL-channel CSS variable defined in src/index.css
 * (Dark default, Light via `[data-theme="light"]`). The
 * `<alpha-value>` placeholder keeps opacity modifiers working
 * (`bg-primary/10`, `ring-primary/40`, `bg-danger/10`, ...).
 */
const color = (token: string) => `hsl(var(--${token}) / <alpha-value>)`;

const config: Config = {
  // `dark:` (unused today) follows the explicit theme attribute, never the
  // OS preference, so it can not drift from the CSS variables.
  darkMode: ["selector", '[data-theme="dark"]'],
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        // Inter is self-hosted (see src/index.css). Scripts it does not
        // cover (CJK, Arabic, Hebrew, ...) fall back to the system fonts.
        sans: [
          "Inter",
          "ui-sans-serif",
          "system-ui",
          "-apple-system",
          '"Segoe UI"',
          "Roboto",
          '"Helvetica Neue"',
          "Arial",
          '"Noto Sans"',
          "sans-serif",
        ],
      },
      colors: {
        background: color("background"),
        foreground: {
          DEFAULT: color("foreground"),
          secondary: color("foreground-secondary"),
          disabled: color("foreground-disabled"),
        },
        border: {
          DEFAULT: color("border"),
          subtle: color("border-subtle"),
          strong: color("border-strong"),
          // Boundary of form controls (>= 3:1 against their surface).
          control: color("border-control"),
        },
        ring: color("ring"),
        sidebar: color("sidebar"),
        surface: {
          DEFAULT: color("surface"),
          foreground: color("surface-foreground"),
          raised: color("surface-raised"),
        },
        interactive: {
          DEFAULT: color("interactive"),
          hover: color("interactive-hover"),
        },
        selected: {
          DEFAULT: color("selected"),
          foreground: color("selected-foreground"),
        },
        muted: {
          DEFAULT: color("muted"),
          foreground: color("muted-foreground"),
        },
        input: color("input"),
        scrim: color("scrim"),
        link: color("link"),
        primary: {
          DEFAULT: color("primary"),
          foreground: color("primary-foreground"),
          hover: color("primary-hover"),
          active: color("primary-active"),
        },
        // Brand accent (#648CFF). Decorative / graphic use; not for text.
        accent: {
          DEFAULT: color("accent"),
          foreground: color("accent-foreground"),
        },
        glow: color("glow"),
        success: {
          DEFAULT: color("success"),
          foreground: color("success-foreground"),
        },
        warning: {
          DEFAULT: color("warning"),
          foreground: color("warning-foreground"),
        },
        info: {
          DEFAULT: color("info"),
          foreground: color("info-foreground"),
        },
        danger: {
          // Destructive action fill (saturated red, white text, both themes).
          DEFAULT: color("danger"),
          foreground: color("danger-foreground"),
          hover: color("danger-hover"),
          // Readable error text on dark/light surfaces; `text-danger`
          // resolves to this token, see `textColor` below.
          text: color("danger-text"),
        },
        status: {
          pending: color("status-pending"),
          generating: color("status-generating"),
          stale: color("status-stale"),
          cancelled: color("status-cancelled"),
        },
        ai: {
          DEFAULT: color("ai"),
          foreground: color("ai-foreground"),
          hover: color("ai-hover"),
          active: color("ai-active"),
        },
        "ai-ink": {
          DEFAULT: color("ai-ink"),
          foreground: color("ai-ink-foreground"),
        },
      },
      // Text-only overrides: the *fill* tokens (`primary`, `danger`) are not
      // readable as text on dark surfaces, so `text-primary` / `text-danger`
      // resolve to the readable text tokens. Fills, borders and rings keep
      // using the fill tokens. Existing class names are unchanged.
      textColor: {
        primary: {
          DEFAULT: color("link"),
          foreground: color("primary-foreground"),
        },
        danger: {
          DEFAULT: color("danger-text"),
          foreground: color("danger-foreground"),
        },
      },
      // The ring offset must match the page, not the Tailwind default white.
      // Plain value on purpose: Tailwind copies `ringOffsetColor.DEFAULT`
      // verbatim into `--tw-ring-offset-color` without resolving the
      // `<alpha-value>` placeholder, which would make every `ring-*` invalid.
      ringOffsetColor: {
        DEFAULT: "hsl(var(--background))",
      },
      borderRadius: {
        xl: "var(--radius)",
        lg: "calc(var(--radius) - 2px)",
        md: "calc(var(--radius) - 4px)",
        sm: "calc(var(--radius) - 6px)",
      },
      boxShadow: {
        raised: "var(--shadow-raised)",
        overlay: "var(--shadow-overlay)",
      },
      spacing: {
        gutter: "var(--page-gutter)",
      },
      maxWidth: {
        content: "1440px",
      },
      transitionDuration: {
        fast: "var(--duration-fast)",
        base: "var(--duration-base)",
        overlay: "var(--duration-overlay)",
        ambient: "var(--duration-ambient)",
        skeleton: "var(--duration-skeleton)",
      },
      transitionTimingFunction: {
        standard: "var(--ease-standard)",
        enter: "var(--ease-enter)",
        exit: "var(--ease-exit)",
      },
      backgroundImage: {
        "hero-gradient":
          "radial-gradient(60% 60% at 20% 20%, hsl(var(--accent) / 0.16), transparent), " +
          "radial-gradient(50% 50% at 80% 0%, hsl(var(--glow) / 0.14), transparent)",
      },
    },
  },
  plugins: [],
};

export default config;
