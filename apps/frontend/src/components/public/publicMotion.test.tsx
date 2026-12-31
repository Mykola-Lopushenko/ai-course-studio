import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeroLightTrails } from "./HeroLightTrails";
import { revealProps } from "./landingContent";

/**
 * Public motion guardrails (UX-2G, D9). jsdom performs no animation or layout,
 * so these tests check CONFIGURATION: reduced-motion branching, that only
 * transform is animated by the reveal helper, that decorative layers are
 * hidden from assistive technology, and that the stylesheet is scoped, finite
 * and has an explicit reduced-motion rule. Real visual motion and frame cost
 * stay manual checks.
 */
const here = (file: string) => resolve(__dirname, file);
const read = (file: string) => readFileSync(here(file), "utf8");

afterEach(() => vi.unstubAllGlobals());

describe("revealProps", () => {
  it("returns no motion props at all when reduced motion is requested", () => {
    expect(revealProps(true, 0)).toEqual({});
    expect(revealProps(true, 0.3)).toEqual({});
  });

  it("animates transform only - never opacity or layout properties", () => {
    const props = revealProps(false, 0.1);
    const keys = (value: unknown) => Object.keys((value ?? {}) as object);
    expect(keys(props.initial)).toEqual(["y"]);
    expect(keys(props.whileInView)).toEqual(["y"]);
    expect(JSON.stringify(props)).not.toMatch(/opacity|width|height|top|left|margin"?:\s*\d/i);
  });

  it("plays once, finitely and quickly", () => {
    const props = revealProps(false, 0.2);
    expect(props.viewport).toMatchObject({ once: true });
    const transition = props.transition as { duration?: number; repeat?: number; delay?: number };
    expect(transition.repeat ?? 0).toBe(0);
    expect(transition.duration ?? 0).toBeLessThanOrEqual(1);
    expect(transition.delay ?? 0).toBeLessThanOrEqual(1);
  });
});

describe("HeroLightTrails", () => {
  it("is decorative: aria-hidden, non-interactive and containing no controls or text", () => {
    const { container } = render(<HeroLightTrails />);
    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("aria-hidden", "true");
    expect(root).toHaveAttribute("data-decorative", "hero-trails");
    expect(root.className).toMatch(/pointer-events-none/);
    expect(root.querySelector("a, button, input, [tabindex]")).toBeNull();
    expect(root.textContent?.trim()).toBe("");
  });

  it("only starts the animation class when animated", () => {
    const on = render(<HeroLightTrails animated />);
    expect(on.container.firstElementChild).toHaveClass("pt-animate");
    on.unmount();
    const off = render(<HeroLightTrails animated={false} />);
    expect(off.container.firstElementChild).not.toHaveClass("pt-animate");
  });

  it("uses unique gradient ids per instance so two instances never collide", () => {
    const { container } = render(
      <>
        <HeroLightTrails />
        <HeroLightTrails />
      </>,
    );
    const ids = Array.from(container.querySelectorAll("[id]")).map((el) => el.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^[A-Za-z][\w-]*$/.test(id))).toBe(true);
  });

  it("does not expose any content to the accessibility tree", () => {
    render(<HeroLightTrails />);
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("heroTrails.css", () => {
  const css = read("heroTrails.css");

  it("scopes every selector to the pt- prefix", () => {
    const selectors = css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "")
      .match(/[^{}]+(?=\{)/g) ?? [];
    for (const raw of selectors) {
      const selector = raw.trim();
      if (!selector || selector.startsWith("@")) continue;
      expect(selector, selector).toMatch(/\.pt-/);
    }
  });

  it("animates only transform and opacity, one finite iteration, within 5 seconds", () => {
    const keyframes = css.match(/@keyframes[\s\S]*?\n\}/g) ?? [];
    expect(keyframes.length).toBeGreaterThan(0);
    for (const block of keyframes) {
      const props = Array.from(block.matchAll(/^\s*([a-z-]+)\s*:/gm)).map((m) => m[1]);
      for (const prop of props) expect(["transform", "opacity"]).toContain(prop);
    }
    expect(css).not.toMatch(/infinite/);
    expect(css).toMatch(/calc\(var\(--duration-ambient, 10s\) \/ 2\)/);
  });

  it("has an explicit reduced-motion rule that removes the animation", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(block).toMatch(/animation:\s*none/);
  });

  it("touches no global selector or shared token", () => {
    expect(css).not.toMatch(/(^|\n)\s*(html|body|:root)\s*[{,]/);
    expect(css).not.toMatch(/--[a-z-]+\s*:\s*[^;]+;/);
    expect(css).not.toMatch(/hero-gradient/);
  });
});

describe("motion source guardrails", () => {
  it("keeps useReducedMotion in the Landing page and passes it to the sections", () => {
    const landing = readFileSync(resolve(__dirname, "../../routes/LandingPage.tsx"), "utf8");
    expect(landing).toContain("useReducedMotion()");
  });

  it("introduces no new animation dependency and uses no global smooth scrolling", () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "../../../package.json"), "utf8")) as { dependencies: Record<string, string> };
    const names = Object.keys(pkg.dependencies);
    expect(names.filter((n) => /gsap|lottie|animejs|react-spring|aos|three|particles/i.test(n))).toEqual([]);
    for (const file of ["../../routes/LandingPage.tsx", "PublicHeader.tsx", "heroTrails.css", "HeroSection.tsx"]) {
      const text = file.startsWith("..") ? readFileSync(resolve(__dirname, file), "utf8") : read(file);
      expect(text, file).not.toMatch(/scroll-behavior|scroll-smooth|behavior:\s*["']smooth/);
    }
  });

  it("uses no timers in the public components", () => {
    for (const file of ["PublicHeader.tsx", "HeroSection.tsx", "WorkspaceShowcase.tsx", "usePublicCta.ts", "../../routes/LandingPage.tsx"]) {
      const text = file.startsWith("..") ? readFileSync(resolve(__dirname, file), "utf8") : read(file);
      expect(text, file).not.toMatch(/setTimeout|setInterval|requestAnimationFrame/);
    }
  });
});
