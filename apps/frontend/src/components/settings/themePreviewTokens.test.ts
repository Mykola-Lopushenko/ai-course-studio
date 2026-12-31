import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PREVIEW_TOKENS } from "./themePreviewTokens";

/**
 * The Appearance previews carry their own copy of a few theme tokens (the real
 * themes are scoped to `:root`). This guard reads index.css from disk (Vitest
 * empties CSS imports) and fails if the copy ever drifts from the real tokens.
 */
const css = readFileSync(resolve(__dirname, "../../index.css"), "utf8").replace(/\r\n?/g, "\n");

function themeBlock(theme: "dark" | "light"): string {
  const match = css.match(new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`));
  if (!match) throw new Error(`index.css has no :root[data-theme="${theme}"] block`);
  return match[1]!;
}

describe("PREVIEW_TOKENS", () => {
  for (const theme of ["dark", "light"] as const) {
    it(`matches the real ${theme} tokens in index.css`, () => {
      const block = themeBlock(theme);
      const entries = Object.entries(PREVIEW_TOKENS[theme]);
      expect(entries.length).toBeGreaterThan(0);
      for (const [token, value] of entries) {
        const declared = block.match(new RegExp(`${token}:\\s*([^;]+);`));
        expect(declared, `${token} is declared for ${theme}`).not.toBeNull();
        expect(declared![1]!.trim(), `${token} (${theme})`).toBe(value);
      }
    });
  }

  it("keeps the two previews genuinely different themes", () => {
    expect(PREVIEW_TOKENS.dark["--background"]).not.toBe(PREVIEW_TOKENS.light["--background"]);
    expect(PREVIEW_TOKENS.dark["--foreground"]).not.toBe(PREVIEW_TOKENS.light["--foreground"]);
  });
});
