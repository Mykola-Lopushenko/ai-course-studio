import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import postcss, { type Container, type Rule } from "postcss";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderShell, settleShell, stubApi } from "../../../tests/shellHelpers";
import { BriefSectionIndex, buildSectionLinks } from "../workspace/brief/BriefSectionIndex";

/**
 * UX-3C.5CD.R5.FIX5 (F5). PREPARED, NOT RUN by the implementer. These tests prove WHICH containers carry the scrollbar-chrome utility, that scrolling and keyboard access are not
 * removed, and what the stylesheet rule contains. They cannot prove how a scrollbar looks: that needs the browser check at 360, 390, 768, 1024, 1280 and 1440 px in both themes.
 */
afterEach(() => vi.unstubAllGlobals());
const css = readFileSync(resolve(__dirname, "../../index.css"), "utf8");
const utility = css.slice(css.indexOf("@layer utilities"));

/**
 * Comment-aware, selector-aware detector of GLOBAL scrollbar hiding (R5.FIX5.H). It parses the stylesheet with PostCSS (a declared frontend dependency), so comment text can never be
 * mistaken for a selector. Nested rules are resolved against their parent selectors ("&" or descendant). A selector is GLOBAL when it names no class, id or attribute (html, body, :root,
 * *, a bare element, and any of those with a pseudo). A rule is prohibited when a global selector either targets ::-webkit-scrollbar or the rule hides scrollbars with
 * scrollbar-width: none / -ms-overflow-style: none. Grouped selectors are checked one by one.
 */
function resolvedSelectors(rule: Rule): string[] {
  const own = rule.selectors.map((x) => x.trim());
  const parent: Container | undefined = rule.parent;
  if (!parent || parent.type !== "rule") return own;
  const outer = resolvedSelectors(parent as Rule);
  return outer.flatMap((o) => own.map((i) => (i.includes("&") ? i.replace(/&/g, o) : `${o} ${i}`)));
}
const isGlobalSelector = (selector: string): boolean => !/[.#[]/.test(selector);
function globalScrollbarRules(source: string): string[] {
  const offenders: string[] = [];
  postcss.parse(source).walkRules((rule) => {
    const hides = rule.nodes.some((n) => n.type === "decl" && ((n.prop === "scrollbar-width" && /^none$/i.test(n.value.trim())) || (n.prop === "-ms-overflow-style" && /^none$/i.test(n.value.trim()))));
    for (const selector of resolvedSelectors(rule)) {
      if (!isGlobalSelector(selector)) continue;
      if (/::-webkit-scrollbar/.test(selector) || hides) offenders.push(selector);
    }
  });
  return offenders;
}
const scrollbarDeclarations = (source: string): number => {
  let n = 0;
  postcss.parse(source).walkDecls("scrollbar-width", (d) => {
    if (/^none$/i.test(d.value.trim())) n += 1;
  });
  return n;
};

describe("the stylesheet rule", () => {
  it("is an opt-in utility with the Firefox, legacy and WebKit/Blink forms, and hides only scrollbar chrome", () => {
    expect(utility).toMatch(/\.scrollbar-hidden\s*\{[^}]*scrollbar-width:\s*none;[^}]*-ms-overflow-style:\s*none;/);
    expect(utility).toMatch(/\.scrollbar-hidden::-webkit-scrollbar\s*\{[^}]*display:\s*none;/);
    expect(utility).not.toMatch(/overflow\s*:\s*hidden/); // it never clips by hiding overflow
  });
  it("is not applied globally: no element, universal, html/body or nested rule hides scrollbars anywhere in the stylesheet (comment text is ignored)", () => {
    expect(globalScrollbarRules(css)).toEqual([]);
    expect(scrollbarDeclarations(css)).toBe(1);
  });
  it("the detector flags genuinely global rules (positive examples)", () => {
    for (const bad of [
      "html::-webkit-scrollbar { display: none; }",
      "body { scrollbar-width: none; }",
      "* { -ms-overflow-style: none; }",
      "*::-webkit-scrollbar { width: 0; }",
      "html, .ok, body::-webkit-scrollbar { display: none }",
      ":root { scrollbar-width: none; }",
      "div { scrollbar-width: none; }",
      "@media (max-width: 600px) { body { scrollbar-width: none; } }",
      "@layer base { html { &::-webkit-scrollbar { display: none; } } }",
      "body { & { scrollbar-width: none; } }",
      "html { ::-webkit-scrollbar { display: none; } }",
    ]) {
      expect(globalScrollbarRules(bad), bad).not.toEqual([]);
    }
  });
  it("the detector accepts scoped utilities and ignores comments (negative examples, including the production comment shape)", () => {
    for (const ok of [
      ".scrollbar-hidden { scrollbar-width: none; } .scrollbar-hidden::-webkit-scrollbar { display: none; }",
      "@layer utilities { .a, .b::-webkit-scrollbar { display: none; } }",
      "/* html::-webkit-scrollbar { display: none } body { scrollbar-width: none } */ .x { color: red; }",
      "/*\n * the * rule mentions html and body and ::-webkit-scrollbar in prose\n */\n.y { overflow-y: auto; }",
      "#drawer { scrollbar-width: none; }",
      "[data-x] ::-webkit-scrollbar { display: none; }",
      "body { color: red; } html { scroll-behavior: smooth; }",
    ]) {
      expect(globalScrollbarRules(ok), ok).toEqual([]);
    }
  });
});

describe("mobile navigation drawer", () => {
  it("its vertical list has no scrollbar chrome but still scrolls (overflow-y-auto), while the persistent desktop sidebar keeps its native scrollbar", async () => {
    stubApi();
    renderShell("/app");
    const persistent = document.querySelector("div.lg\\:flex.sticky") as HTMLElement; // the desktop sidebar wrapper
    expect(persistent).not.toBeNull();
    expect(persistent.querySelector(".scrollbar-hidden")).toBeNull();
    expect(persistent.querySelector(".overflow-y-auto")).not.toBeNull();
    fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "Open navigation menu" }));
    const drawer = await screen.findByRole("dialog");
    const region = drawer.querySelector(".scrollbar-hidden") as HTMLElement;
    expect(region).not.toBeNull();
    expect(region).toHaveClass("overflow-y-auto");
    expect(region).not.toHaveClass("overflow-hidden");
    // Every destination is still reachable by keyboard in the drawer.
    const links = within(drawer).getAllByRole("link");
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const l of links) expect(l).not.toHaveAttribute("tabindex", "-1");
    await waitFor(() => expect(drawer).toBeInTheDocument());
    await settleShell();
  });
});

describe("compact Brief section navigation", () => {
  const links = buildSectionLinks({ audience: true, outcomes: true, teaching: true, research: true, review: true, details: true });
  it("the compact bar scrolls horizontally with no scrollbar chrome, is hidden from lg up, and keeps every section reachable and focusable", () => {
    render(
      <div>
        <BriefSectionIndex links={links} />
        {links.map((l) => (
          <section key={l.id} id={l.id} tabIndex={-1} aria-label={l.label} />
        ))}
      </div>,
    );
    const bar = screen.getByRole("navigation", { name: "Brief sections (compact)" });
    expect(bar).toHaveClass("scrollbar-hidden", "overflow-x-auto", "lg:hidden", "sticky");
    expect(bar).not.toHaveClass("overflow-hidden");
    const buttons = within(bar).getAllByRole("button");
    expect(buttons).toHaveLength(links.length);
    for (const b of buttons) expect(b).not.toHaveAttribute("tabindex", "-1");
    buttons[buttons.length - 1]!.focus();
    expect(buttons[buttons.length - 1]).toHaveFocus(); // a focusable last item: the browser scrolls it into view natively
    // The wide, non-wrapping list is what overflows the bar (so the bar scrolls and the PAGE does not).
    expect(bar.querySelector("ol")).toHaveClass("w-max");
  });
  it("the desktop (lg and up) section list is not touched", () => {
    render(<BriefSectionIndex links={links} />);
    const desktop = screen.getByRole("navigation", { name: "Brief sections" });
    expect(desktop.className).not.toContain("scrollbar-hidden");
  });
});
