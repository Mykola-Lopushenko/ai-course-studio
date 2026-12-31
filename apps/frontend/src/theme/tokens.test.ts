import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import tailwindConfig from "../../tailwind.config";
import { badgeVariants, type BadgeProps } from "../components/ui/badge";

/**
 * Token contract tests: they parse src/index.css and tailwind.config.ts and
 * recompute colors/contrast from the real declarations. They are
 * regression guards for the palette, not a WCAG compliance claim.
 */

type Rgb = [number, number, number];

// index.css is read from disk on purpose. Vitest replaces every CSS module
// with an empty string unless CSS processing is enabled - and that includes
// `import css from "../index.css?raw"` - so the file's text would never
// reach the parser. CRLF is normalized so line-anchored patterns work on
// any checkout.
const indexCss = readFileSync(resolve(__dirname, "../index.css"), "utf8").replace(/\r\n?/g, "\n");
if (indexCss.trim() === "") {
  throw new Error("src/index.css was read as empty; the token tests cannot run");
}

/** Bodies of every `selector { ... }` rule that starts on its own line (optionally indented). */
function findBlocks(source: string, selector: string): string[] {
  const re = new RegExp(`^[ \\t]*${selector}\\s*\\{([\\s\\S]*?)^[ \\t]*\\}`, "gm");
  return [...source.matchAll(re)].map((m) => m[1]!);
}

/**
 * Parses the one rule for `selector` that declares `--${requiredToken}`.
 * Fails loudly (never returns an empty map) when the rule is missing,
 * ambiguous or empty.
 */
function parseBlock(
  source: string,
  selector: string,
  requiredToken: string,
): Map<string, { value: string; hex?: string }> {
  const bodies = findBlocks(source, selector).filter((body) =>
    new RegExp(`--${requiredToken}:`).test(body),
  );
  if (bodies.length !== 1) {
    throw new Error(
      `expected exactly one CSS rule for "${selector}" declaring --${requiredToken}, found ${bodies.length}`,
    );
  }
  const out = new Map<string, { value: string; hex?: string }>();
  const re = /--([a-z0-9-]+):\s*([^;]+);(?:\s*\/\*\s*(#[0-9A-Fa-f]{6})\s*\*\/)?/g;
  for (const m of bodies[0]!.matchAll(re)) {
    out.set(m[1]!, { value: m[2]!.trim(), hex: m[3]?.toUpperCase() });
  }
  if (out.size === 0) {
    throw new Error(`CSS rule for "${selector}" contains no custom property declarations`);
  }
  return out;
}

const dark = parseBlock(indexCss, ':root,\\s*:root\\[data-theme="dark"\\]', "background");
const light = parseBlock(indexCss, ':root\\[data-theme="light"\\]', "background");
const shared = parseBlock(indexCss, ":root", "radius");

const CHANNELS = /^(\d+(?:\.\d+)?) (\d+(?:\.\d+)?)% (\d+(?:\.\d+)?)%$/;

function colorTokens(block: Map<string, { value: string }>): string[] {
  return [...block.entries()].filter(([, v]) => CHANNELS.test(v.value)).map(([k]) => k);
}

// CSS Color 4 HSL -> sRGB, 8-bit rounded (what the browser renders).
function toRgb(channels: string): Rgb {
  const m = channels.match(CHANNELS)!;
  const h = Number(m[1]);
  const s = Number(m[2]) / 100;
  const l = Number(m[3]) / 100;
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

const toHex = (rgb: Rgb) =>
  "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const themes = { dark, light } as const;
const rgbOf = (theme: keyof typeof themes, token: string): Rgb =>
  toRgb(themes[theme].get(token)!.value);

describe("Deep Ocean tokens", () => {
  it("defines the same color tokens for Dark and Light", () => {
    expect(colorTokens(light).sort()).toEqual(colorTokens(dark).sort());
    expect(colorTokens(dark).length).toBeGreaterThan(40);
  });

  it("keeps every public token name that existing components consume", () => {
    const legacy = [
      "background", "foreground", "primary", "primary-foreground", "accent",
      "accent-foreground", "muted", "muted-foreground", "surface", "surface-foreground",
      "border", "ring", "success", "success-foreground", "warning", "warning-foreground",
      "danger", "danger-foreground", "ai", "ai-foreground", "ai-ink", "ai-ink-foreground",
    ];
    for (const name of legacy) {
      expect(dark.has(name), `dark --${name}`).toBe(true);
      expect(light.has(name), `light --${name}`).toBe(true);
    }
    expect(shared.has("radius")).toBe(true);
    expect(shared.get("radius")!.value).toBe("0.75rem");
  });

  it("uses HEX as the source of truth: every channel triple reproduces its HEX", () => {
    for (const [name, block] of [["dark", dark], ["light", light]] as const) {
      for (const token of colorTokens(block)) {
        const entry = block.get(token)!;
        expect(entry.hex, `${name} --${token} has a HEX comment`).toBeDefined();
        expect(toHex(toRgb(entry.value)), `${name} --${token}`).toBe(entry.hex);
      }
    }
  });

  it("keeps the approved Dark foundation colors", () => {
    const expected: Record<string, string> = {
      background: "#101B2D",
      sidebar: "#0C1524",
      surface: "#19283D",
      primary: "#3F66E0",
      "primary-foreground": "#FFFFFF",
      accent: "#648CFF",
      glow: "#168FAD",
      foreground: "#F1F5FF",
      "muted-foreground": "#A8B8CF",
    };
    for (const [token, hex] of Object.entries(expected)) {
      expect(toHex(rgbOf("dark", token)), token).toBe(hex);
    }
  });

  it("keeps the destructive Cancel identity: saturated red fill with white text in both themes", () => {
    for (const theme of ["dark", "light"] as const) {
      expect(toHex(rgbOf(theme, "danger"))).toBe("#B91C1C");
      expect(toHex(rgbOf(theme, "danger-foreground"))).toBe("#FFFFFF");
      expect(contrast(rgbOf(theme, "danger-foreground"), rgbOf(theme, "danger"))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(rgbOf(theme, "danger-foreground"), rgbOf(theme, "danger-hover"))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("meets 4.5:1 for the text pairings the design allows", () => {
    const pairs: Array<[string, string]> = [
      ["foreground", "background"], ["foreground", "surface"], ["foreground", "surface-raised"],
      ["foreground", "sidebar"], ["foreground-secondary", "surface"],
      ["muted-foreground", "background"], ["muted-foreground", "surface"],
      ["muted-foreground", "surface-raised"], ["muted-foreground", "muted"],
      ["muted-foreground", "input"], ["link", "background"], ["link", "surface"],
      ["link", "surface-raised"], ["danger-text", "background"], ["danger-text", "surface"],
      ["danger-text", "surface-raised"], ["success", "surface"], ["warning", "surface"],
      ["info", "surface"], ["status-pending", "surface"], ["status-generating", "surface"],
      ["status-stale", "surface"], ["status-cancelled", "surface"],
      ["primary-foreground", "primary"], ["primary-foreground", "primary-hover"],
      ["primary-foreground", "primary-active"], ["accent-foreground", "accent"],
      ["success-foreground", "success"], ["warning-foreground", "warning"],
      ["info-foreground", "info"], ["selected-foreground", "selected"],
      ["ai-foreground", "ai"], ["ai-ink-foreground", "ai-ink"], ["ai", "ai-ink"],
    ];
    for (const theme of ["dark", "light"] as const) {
      for (const [fg, bg] of pairs) {
        expect(contrast(rgbOf(theme, fg), rgbOf(theme, bg)), `${theme} ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("meets 3:1 for form-control boundaries and the focus ring", () => {
    for (const theme of ["dark", "light"] as const) {
      for (const surface of ["background", "surface", "surface-raised", "input"]) {
        expect(contrast(rgbOf(theme, "border-control"), rgbOf(theme, surface)), `${theme} border-control on ${surface}`).toBeGreaterThanOrEqual(3);
        expect(contrast(rgbOf(theme, "ring"), rgbOf(theme, surface)), `${theme} ring on ${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("does not follow the OS color-scheme preference", () => {
    expect(indexCss).not.toMatch(/prefers-color-scheme/);
    expect(indexCss).toMatch(/color-scheme:\s*dark/);
    expect(indexCss).toMatch(/color-scheme:\s*light/);
  });

  it("preserves reduced-motion handling and defines motion tokens", () => {
    expect(indexCss).toMatch(/prefers-reduced-motion:\s*reduce/);
    for (const token of ["duration-fast", "duration-base", "duration-overlay", "duration-ambient", "duration-skeleton", "ease-standard"]) {
      expect(shared.has(token), token).toBe(true);
    }
  });

  it("self-hosts Inter with font-display swap and no remote font host", () => {
    expect(indexCss).toMatch(/@font-face\s*\{[^}]*font-family:\s*"Inter"[^}]*\}/);
    expect(indexCss).toContain('url("/fonts/inter/InterVariable.woff2")');
    expect(indexCss).toMatch(/font-display:\s*swap/);
    expect(indexCss).not.toMatch(/googleapis|gstatic/);
  });
});

describe("Tailwind token mapping", () => {
  const extend = (tailwindConfig.theme as unknown as { extend: Record<string, any> }).extend;
  const serialized = JSON.stringify(tailwindConfig.theme);

  it("only references CSS variables that exist", () => {
    const defined = new Set([...dark.keys(), ...light.keys(), ...shared.keys()]);
    const used = new Set([...serialized.matchAll(/var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]!));
    for (const name of used) expect(defined.has(name), `--${name}`).toBe(true);
  });

  it("maps every color variable it uses in both themes, alpha-compatible", () => {
    const colorUses = [...serialized.matchAll(/hsl\(var\(--([a-z0-9-]+)\) \/ <alpha-value>\)/g)].map((m) => m[1]!);
    expect(colorUses.length).toBeGreaterThan(40);
    for (const name of colorUses) {
      expect(CHANNELS.test(dark.get(name)?.value ?? ""), `dark --${name}`).toBe(true);
      expect(CHANNELS.test(light.get(name)?.value ?? ""), `light --${name}`).toBe(true);
    }
  });

  it("keeps existing class names: foreground tokens still resolve", () => {
    const colors = extend.colors;
    for (const key of ["primary", "accent", "muted", "surface", "success", "warning", "danger", "ai", "ai-ink"]) {
      expect(colors[key].DEFAULT, key).toContain("<alpha-value>");
      expect(colors[key].foreground, `${key}.foreground`).toContain("<alpha-value>");
    }
  });

  it("routes text-primary and text-danger to readable text tokens, fills unchanged", () => {
    expect(extend.textColor.primary.DEFAULT).toContain("--link)");
    expect(extend.textColor.primary.foreground).toContain("--primary-foreground)");
    expect(extend.textColor.danger.DEFAULT).toContain("--danger-text)");
    expect(extend.textColor.danger.foreground).toContain("--danger-foreground)");
    expect(extend.colors.primary.DEFAULT).toContain("--primary)");
    expect(extend.colors.danger.DEFAULT).toContain("--danger)");
  });

  it("uses the page background as the ring offset and an explicit-theme dark variant", () => {
    // Tailwind copies this value verbatim into `--tw-ring-offset-color`, so
    // it must be a plain, valid color: no `<alpha-value>` placeholder.
    const ringOffset: string = extend.ringOffsetColor.DEFAULT;
    expect(ringOffset).toBe("hsl(var(--background))");
    expect(ringOffset).not.toContain("<alpha-value>");
    expect(tailwindConfig.darkMode).toEqual(["selector", '[data-theme="dark"]']);
  });

  it("falls back to system fonts for scripts Inter does not cover", () => {
    const stack: string[] = extend.fontFamily.sans;
    expect(stack[0]).toBe("Inter");
    expect(stack).toContain("system-ui");
    expect(stack[stack.length - 1]).toBe("sans-serif");
  });
});

// ---------------------------------------------------------------------------
// UX-1C.3: Tangerine AI Edit accent, isolation of unrelated tokens, motion
// scale and badge supported-surface contrast. These recompute contrast from
// the real CSS declarations (HSL -> sRGB, alpha composited). They are
// regression guards for specific pairings, not a claim of full WCAG
// conformance, and do not measure focus-ring visibility or hover glow.
// ---------------------------------------------------------------------------

/** `fg` at `alpha` composited over opaque `bg`, rounded to 8-bit like a browser. */
function over(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return fg.map((v, i) => Math.round(v * alpha + bg[i]! * (1 - alpha))) as Rgb;
}

const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];

describe("Tangerine AI Edit tokens (UX-1C.3)", () => {
  it.each(["dark", "light"] as const)("%s: defines the approved Tangerine, hover and active values", (theme) => {
    const block = themes[theme];
    expect(block.get("ai")).toMatchObject({ value: "32.9 100% 50%", hex: "#FF8C00" });
    expect(block.get("ai-hover")).toMatchObject({ value: "32.1 100% 60%", hex: "#FFA033" });
    expect(block.get("ai-active")).toMatchObject({ value: "32.9 100% 45.1%", hex: "#E67E00" });
    expect(toHex(rgbOf(theme, "ai"))).toBe("#FF8C00");
    expect(toHex(rgbOf(theme, "ai-hover"))).toBe("#FFA033");
    expect(toHex(rgbOf(theme, "ai-active"))).toBe("#E67E00");
  });

  it("retains the ink surface and its foreground, and uses the same accent in both themes", () => {
    for (const theme of ["dark", "light"] as const) {
      expect(themes[theme].get("ai-foreground")!.hex).toBe("#0C1524");
      expect(themes[theme].get("ai-ink")!.hex).toBe("#0C1524");
      expect(themes[theme].get("ai-ink-foreground")!.hex).toBe("#F1F5FF");
    }
    for (const name of ["ai", "ai-hover", "ai-active", "ai-foreground", "ai-ink", "ai-ink-foreground"]) {
      expect(dark.get(name)!.value, name).toBe(light.get(name)!.value);
    }
  });

  it("maps the hover and active tokens with the existing alpha-value architecture", () => {
    const extend = (tailwindConfig.theme as unknown as { extend: Record<string, any> }).extend;
    expect(extend.colors.ai.hover).toBe("hsl(var(--ai-hover) / <alpha-value>)");
    expect(extend.colors.ai.active).toBe("hsl(var(--ai-active) / <alpha-value>)");
    expect(extend.colors.ai.DEFAULT).toBe("hsl(var(--ai) / <alpha-value>)");
  });

  it.each(["dark", "light"] as const)("%s: dark ink foreground is readable on every Tangerine fill; white is not", (theme) => {
    for (const fill of ["ai", "ai-hover", "ai-active"]) {
      expect(contrast(rgbOf(theme, "ai-foreground"), rgbOf(theme, fill)), `${theme} ink on ${fill}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(WHITE, rgbOf(theme, "ai")), `${theme} white on ai`).toBeLessThan(4.5);
  });

  it.each(["dark", "light"] as const)("%s: Tangerine accents are readable text on the ink surface", (theme) => {
    for (const accent of ["ai", "ai-hover", "ai-active"]) {
      expect(contrast(rgbOf(theme, accent), rgbOf(theme, "ai-ink")), `${theme} ${accent} on ink`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(["dark", "light"] as const)("%s: menu text and placeholder stay readable on the ink popup", (theme) => {
    const ink = rgbOf(theme, "ai-ink");
    const foreground = rgbOf(theme, "ai-ink-foreground");
    const itemHover = over(WHITE, 0.05, ink); // hover:bg-white/5
    const itemFocus = over(WHITE, 0.1, ink); // focus-visible:bg-white/10
    const field = over(BLACK, 0.25, ink); // bg-black/25
    for (const bg of [ink, itemHover, itemFocus]) {
      expect(contrast(foreground, bg), `${theme} primary text`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(over(foreground, 0.6, bg), bg), `${theme} secondary text (/60)`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(over(foreground, 0.55, field), field), `${theme} placeholder (/55)`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(["dark", "light"] as const)("%s: essential popup and field boundaries reach 3:1", (theme) => {
    const ink = rgbOf(theme, "ai-ink");
    const accent = rgbOf(theme, "ai");
    const field = over(BLACK, 0.25, ink);
    // Popup border (border-ai/70) against the popup surface (its inside); custom field border (border-ai/60) against the field.
    // The popup border's OUTSIDE (the surfaces the popup is drawn over) is checked in the tests below.
    expect(contrast(over(accent, 0.7, ink), ink), `${theme} popup border`).toBeGreaterThanOrEqual(3);
    expect(contrast(over(accent, 0.6, field), field), `${theme} field border`).toBeGreaterThanOrEqual(3);
    // The previous /40 and /30 borders were below 3:1, which is why they were raised.
    expect(contrast(over(accent, 0.4, ink), ink)).toBeLessThan(3);
    expect(contrast(over(accent, 0.3, field), field)).toBeLessThan(3);
    // Keyboard focus ring on the field (ring-ai) against the popup and the field.
    expect(contrast(accent, ink)).toBeGreaterThanOrEqual(3);
    expect(contrast(accent, field)).toBeGreaterThanOrEqual(3);
  });

  // UX-1C.3D.1: the popup is a dark ink surface in both themes, so in Dark its fill is almost the same as the page
  // (1.06-1.41:1) and the border is the only thing that outlines it. The border (`border-ai/70`, painted over the
  // popup's own ink background) is therefore measured against what lies OUTSIDE the popup. In production that is the
  // sticky toolbar (`bg-background`) and the lesson Card (`bg-surface`, the default cardVariants surface).
  it.each(["dark", "light"] as const)("%s: the popup's outer border reaches 3:1 against the toolbar and Card surfaces it is drawn over", (theme) => {
    const border = over(rgbOf(theme, "ai"), 0.7, rgbOf(theme, "ai-ink"));
    for (const surface of ["background", "surface"]) {
      expect(contrast(border, rgbOf(theme, surface)), `${theme} popup border vs ${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  // Not behind the popup today (no Card uses these surfaces for the script editor); kept so a future placement is a
  // conscious decision rather than a silent regression.
  it.each(["dark", "light"] as const)("%s: the popup's outer border also reaches 3:1 on the muted and raised surfaces", (theme) => {
    const border = over(rgbOf(theme, "ai"), 0.7, rgbOf(theme, "ai-ink"));
    for (const surface of ["muted", "surface-raised"]) {
      expect(contrast(border, rgbOf(theme, surface)), `${theme} popup border vs ${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("Dark: the previous /60 popup border was below 3:1 against the Card surface, which is why it moved to /70", () => {
    const previous = over(rgbOf("dark", "ai"), 0.6, rgbOf("dark", "ai-ink"));
    expect(contrast(previous, rgbOf("dark", "surface"))).toBeLessThan(3);
  });

  it("gives the AI Edit trigger a 3:1 boundary against the toolbar surface in both themes", () => {
    // Closed, Dark: the Tangerine outline. Closed, Light: the dark ink fill.
    expect(contrast(rgbOf("dark", "ai"), rgbOf("dark", "background"))).toBeGreaterThanOrEqual(3);
    expect(contrast(rgbOf("light", "ai-ink"), rgbOf("light", "background"))).toBeGreaterThanOrEqual(3);
    // Open, Dark: the Tangerine fill itself is distinguishable from the page.
    expect(contrast(rgbOf("dark", "ai"), rgbOf("dark", "background"))).toBeGreaterThanOrEqual(3);
    // Open, Light: Tangerine alone is NOT (this is why the open state adds an ink border there)...
    expect(contrast(rgbOf("light", "ai"), rgbOf("light", "background"))).toBeLessThan(3);
    // ...and the ink border is.
    expect(contrast(rgbOf("light", "ai-ink"), rgbOf("light", "background"))).toBeGreaterThanOrEqual(3);
  });

  it("is a different color from the warning, danger, info and generating-status colors", () => {
    for (const theme of ["dark", "light"] as const) {
      const ai = themes[theme].get("ai")!.hex;
      for (const other of ["warning", "danger", "danger-text", "status-generating", "info"]) {
        expect(ai, `${theme} ai vs ${other}`).not.toBe(themes[theme].get(other)!.hex);
      }
    }
  });
});

describe("Unrelated semantic tokens are unchanged by the Tangerine accent", () => {
  const EXPECTED = {
    dark: {
      "status-generating": "#5CC8E0", info: "#60A5FA", warning: "#FBBF24", danger: "#B91C1C",
      "danger-hover": "#991B1B", "danger-text": "#F87171", glow: "#168FAD", primary: "#3F66E0",
      link: "#8FAEFF", accent: "#648CFF",
    },
    light: {
      "status-generating": "#0B6F8A", info: "#1D4ED8", warning: "#92400E", danger: "#B91C1C",
      "danger-hover": "#991B1B", "danger-text": "#B91C1C", glow: "#168FAD", primary: "#3F66E0",
      link: "#2447B8", accent: "#648CFF",
    },
  } as const;

  it.each(["dark", "light"] as const)("%s: pins generating, info, warning, danger, glow, primary and link values", (theme) => {
    for (const [name, hex] of Object.entries(EXPECTED[theme])) {
      expect(themes[theme].get(name)!.hex, `${theme} --${name}`).toBe(hex);
      expect(toHex(rgbOf(theme, name)), `${theme} --${name} channels`).toBe(hex);
    }
  });
});

describe("Motion scale tokens (UX-1C.3)", () => {
  it("adapts the existing semantic duration tokens to the approved 120 / 200 / 320 ms scale", () => {
    expect(shared.get("duration-fast")!.value).toBe("120ms");
    expect(shared.get("duration-base")!.value).toBe("200ms");
    expect(shared.get("duration-overlay")!.value).toBe("320ms");
  });

  it("keeps every existing public motion token name", () => {
    for (const token of ["duration-ambient", "duration-skeleton", "ease-standard", "ease-enter", "ease-exit"]) {
      expect(shared.has(token), token).toBe(true);
    }
  });
});

describe("Badge supported-surface contrast (UX-1C.3)", () => {
  // [variant, text token, tint token, tint class suffix, tint alpha, text class, tint class]
  const TINTED: Array<[NonNullable<BadgeProps["variant"]>, string, string, string, number, string, string]> = [
    ["default", "link", "primary", "10", 0.1, "text-primary", "bg-primary"],
    ["success", "success", "success", "10", 0.1, "text-success", "bg-success"],
    ["warning", "warning", "warning", "10", 0.1, "text-warning", "bg-warning"],
    ["danger", "danger-text", "danger", "10", 0.1, "text-danger", "bg-danger"],
    ["info", "info", "info", "[0.06]", 0.06, "text-info", "bg-info"],
    ["pending", "status-pending", "status-pending", "[0.06]", 0.06, "text-status-pending", "bg-status-pending"],
    ["generating", "status-generating", "status-generating", "[0.06]", 0.06, "text-status-generating", "bg-status-generating"],
    ["stale", "status-stale", "status-stale", "[0.06]", 0.06, "text-status-stale", "bg-status-stale"],
    ["cancelled", "status-cancelled", "status-cancelled", "[0.06]", 0.06, "text-status-cancelled", "bg-status-cancelled"],
    ["approved", "success", "success", "[0.06]", 0.06, "text-success", "bg-success"],
    ["needs-review", "warning", "warning", "[0.06]", 0.06, "text-warning", "bg-warning"],
  ];

  const SUPPORTED_SURFACES = ["background", "surface", "surface-raised", "muted"] as const;

  it.each(TINTED)("%s: the table matches the real variant classes", (variant, _text, _tint, suffix, _alpha, textClass, tintClass) => {
    const classes = badgeVariants({ variant }).split(/\s+/);
    expect(classes).toContain(textClass);
    expect(classes).toContain(`${tintClass}/${suffix}`);
  });

  it.each(["dark", "light"] as const)("%s: tinted badge text is >= 4.5:1 on the page, surface, raised and muted surfaces", (theme) => {
    for (const [variant, textToken, tintToken, , alpha] of TINTED) {
      for (const surface of SUPPORTED_SURFACES) {
        const base = rgbOf(theme, surface);
        const background = over(rgbOf(theme, tintToken), alpha, base);
        expect(contrast(rgbOf(theme, textToken), background), `${theme} ${variant} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("documents that tinted badges are not verified on selected or interactive surfaces", () => {
    const source = readFileSync(resolve(__dirname, "../components/ui/badge.tsx"), "utf8").replace(/\r\n?/g, "\n");
    expect(source).toMatch(/SUPPORTED SURFACES/);
    expect(source).toMatch(/NOT verified\s+\*?\s*on `selected` or `interactive`/);
  });

  it.each(["dark", "light"] as const)("%s: the ai badge is a solid Tangerine fill with ink text (>= 4.5:1)", (theme) => {
    expect(badgeVariants({ variant: "ai" }).split(/\s+/)).toEqual(expect.arrayContaining(["bg-ai", "text-ai-ink"]));
    expect(contrast(rgbOf(theme, "ai-ink"), rgbOf(theme, "ai"))).toBeGreaterThanOrEqual(4.5);
  });
});
