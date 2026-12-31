import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button } from "./button";

/**
 * UX-1C.3: motion architecture guards.
 *
 * These are source / structure checks. They do not (and jsdom cannot) prove
 * what a real browser does under `prefers-reduced-motion: reduce`: that stays
 * a manual validation item. In particular `MotionConfig reducedMotion="user"`
 * affects only `motion/react` components (it skips transform and layout
 * animation, keeps opacity and colour); CSS transitions, keyframes and
 * spinners are covered by the CSS `prefers-reduced-motion` rule instead.
 */

const SRC = resolve(__dirname, "../..");
const read = (relative: string) => readFileSync(resolve(SRC, relative), "utf8").replace(/\r\n?/g, "\n");

describe("root MotionConfig", () => {
  const main = read("main.tsx");

  it('wraps the app in <MotionConfig reducedMotion="user"> imported from motion/react', () => {
    expect(main).toMatch(/import \{ MotionConfig \} from "motion\/react";/);
    expect(main).toMatch(/<MotionConfig reducedMotion="user">/);
    expect(main).toMatch(/<\/MotionConfig>/);
  });

  it("keeps ThemeProvider outermost and MotionConfig around the providers and the application router", () => {
    const theme = main.indexOf("<ThemeProvider>");
    const motion = main.indexOf("<MotionConfig");
    const query = main.indexOf("<AppQueryProvider>");
    const auth = main.indexOf("<AuthProvider>");
    const router = main.indexOf("<RouterProvider");
    expect(theme).toBeGreaterThan(-1);
    expect(theme).toBeLessThan(motion);
    expect(motion).toBeLessThan(query);
    expect(query).toBeLessThan(auth);
    // The router (and so the whole app) is rendered inside every provider, never above them.
    expect(auth).toBeLessThan(router);
    expect(main.indexOf("</AuthProvider>")).toBeGreaterThan(router);
    expect(main.indexOf("</MotionConfig>")).toBeGreaterThan(router);
    expect(main.indexOf("</MotionConfig>")).toBeLessThan(main.indexOf("</ThemeProvider>"));
  });

  it("creates the data router once at module scope, never during a render", () => {
    const create = main.indexOf("createAppRouter()");
    expect(create).toBeGreaterThan(-1);
    expect(main.indexOf("createAppRouter()", create + 1)).toBe(-1);
    // Before the React tree is rendered, so a re-render can never build a second router.
    expect(create).toBeLessThan(main.indexOf("ReactDOM.createRoot"));
    expect(main).not.toMatch(/BrowserRouter/);
  });

  it("does not add a second animation library", () => {
    const manifest = JSON.parse(readFileSync(resolve(SRC, "../package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const names = Object.keys(manifest.dependencies ?? {});
    expect(names).toContain("motion");
    expect(names.filter((name) => /framer-motion|gsap|react-spring|three|lottie|animejs|pixi/i.test(name))).toEqual([]);
  });
});

describe("existing reduced-motion safeguards are retained", () => {
  it.each(["components/ui/dialog.tsx", "layouts/AppLayout.tsx", "components/CourseIntakeWizard.tsx", "routes/LandingPage.tsx"])(
    "%s still honours useReducedMotion",
    (file) => {
      expect(read(file)).toMatch(/useReducedMotion\(\)/);
    },
  );

  it("keeps the CSS prefers-reduced-motion rule that collapses transitions and animations", () => {
    const css = read("index.css");
    const block = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
    expect(block).not.toBeNull();
    expect(block![1]).toMatch(/animation-duration:\s*0\.01ms !important/);
    expect(block![1]).toMatch(/animation-iteration-count:\s*1 !important/);
    expect(block![1]).toMatch(/transition-duration:\s*0\.01ms !important/);
  });
});

describe("loading feedback stays understandable when animation is removed", () => {
  it("a loading Button keeps its text label and busy state; the spinner is decorative", () => {
    render(<Button loading>Generating script</Button>);
    const button = screen.getByRole("button", { name: "Generating script" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveTextContent("Generating script");
    const spinner = button.querySelector("svg")!;
    // The rotation is a CSS animation, which the reduced-motion rule makes static;
    // the label and aria-busy carry the meaning, so nothing is lost.
    expect(spinner).toHaveAttribute("aria-hidden", "true");
    expect(spinner.getAttribute("class")).toContain("animate-spin");
  });

  // Source-level check. `role="status"` in GenerationJobStatus belongs to the CANCELLATION notice only; the ordinary
  // progress guidance ("This can take a little while ...") is plain text, not an independent live region.
  it("the generation status keeps its cancellation notice as role=status and its progress guidance as plain text, both independent of the spinner", () => {
    const source = read("components/workspace/GenerationJobStatus.tsx");
    expect(source).toMatch(/role="status"/);
    expect(source).toMatch(/role="status"\s+data-cancel-notice=/);
    expect(source).toMatch(/This can take a little while/);
  });
});

describe("AI Edit adds no continuous or decorative animation", () => {
  const toolbar = read("components/workspace/richTextEditor/Toolbar.tsx");

  it("uses no animate-* utility, keyframes or looping transition", () => {
    expect(toolbar).not.toMatch(/\banimate-/);
    expect(toolbar).not.toMatch(/@keyframes|animation:|infinite/);
  });

  it("limits the hover glow to a static box-shadow behind a short micro-interaction transition", () => {
    expect(toolbar).toContain("hover:shadow-[0_0_12px_hsl(var(--ai)/0.35)]");
    expect(toolbar).toContain("transition-[color,background-color,border-color,box-shadow]");
    expect(toolbar).toContain("duration-fast");
  });
});
