import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useEffect } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COURSE_ID, stubStudioApi } from "../../../tests/studioHelpers";
import { renderShell, stubApi } from "../../../tests/shellHelpers";

// UX-3B.3: one shell instance serves every authenticated route. The settlement observer is replaced by a lifecycle counter so
// these tests can prove that stage navigation never re-creates it (the real hook is covered by useKnownJobSettlement.test.tsx).
const lifecycle = vi.hoisted(() => ({ mounted: 0, unmounted: 0, renders: 0 }));
vi.mock("./useKnownJobSettlement", () => ({
  useKnownJobSettlement: () => {
    lifecycle.renders += 1;
    useEffect(() => {
      lifecycle.mounted += 1;
      return () => {
        lifecycle.unmounted += 1;
      };
    }, []);
  },
}));

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  lifecycle.mounted = 0;
  lifecycle.unmounted = 0;
  lifecycle.renders = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Inside a course the account footer lives in the drawer only, so settling waits for the credit pill alone. */
const settleStudio = () => screen.findByRole("link", { name: /Credits: 340 available/ });

const STAGE_ROUTES = (
  <>
    <Route path="/app/courses/:id/setup" element={<h1>Setup stand-in</h1>} />
    <Route path="/app/courses/:id/brief" element={<h1>Brief stand-in</h1>} />
    <Route path="/app/courses/:id/lessons" element={<h1>Lessons stand-in</h1>} />
    <Route path="/app/courses/:courseId/lessons/:lessonId" element={<h1>Lesson stand-in</h1>} />
  </>
);

async function studioShell(path = "/brief") {
  const api = stubStudioApi({ brief: "approved" });
  renderShell(`/app/courses/${COURSE_ID}${path}`, { extraRoutes: STAGE_ROUTES });
  await waitFor(() => expect(screen.getByTestId("studio-header-context")).toHaveTextContent("Intro to Machine Learning"));
  return api;
}

describe("sticky application header", () => {
  it.each([
    "/app",
    "/app/courses",
    "/app/courses/new",
    "/app/billing",
    "/app/settings",
    `/app/courses/${COURSE_ID}`,
    `/app/courses/${COURSE_ID}/setup`,
    `/app/courses/${COURSE_ID}/brief`,
    `/app/courses/${COURSE_ID}/lessons`,
    `/app/courses/${COURSE_ID}/lessons/lesson-1`,
  ])("is the same sticky 64px header on %s, with credits and the theme switcher", async (route) => {
    stubApi();
    renderShell(route, { extraRoutes: STAGE_ROUTES });
    const header = screen.getByRole("banner");
    expect(screen.getAllByRole("banner")).toHaveLength(1);
    expect(header).toHaveClass("sticky", "top-0", "z-30", "h-16", "bg-background");
    expect(await within(header).findByRole("link", { name: /Credits: 340 available/ })).toBeInTheDocument();
    expect(within(header).getByRole("group", { name: "Color theme" })).toBeInTheDocument();
    expect(within(header).getByRole("button", { name: "Open navigation menu" })).toBeInTheDocument();
    await settleStudio();
  });

  it("stacks below dialogs and drawers (z-30 against the dialog layer's z-50) and never uses fixed positioning", () => {
    const shell = readFileSync(resolve(__dirname, "AppShell.tsx"), "utf8");
    const dialog = readFileSync(resolve(__dirname, "../ui/dialog.tsx"), "utf8");
    expect(dialog).toContain("fixed inset-0 z-50");
    expect(shell).toContain("sticky top-0 z-30");
    expect(shell).not.toMatch(/<header[^>]*\bfixed\b/);
  });

  it("is plain CSS: no scroll listener anywhere in the shell or the studio navigation", () => {
    for (const file of ["AppShell.tsx", "../studio/CourseStudioNav.tsx", "../studio/GlobalRail.tsx", "../studio/CourseActionsMenu.tsx"]) {
      const source = readFileSync(resolve(__dirname, file), "utf8");
      expect(source, file).not.toMatch(/["']scroll["']|onScroll|IntersectionObserver/);
    }
  });

  it("keeps the script editor's own sticky controls below the header and reserves scroll padding for focus targets", () => {
    const read = (file: string) => readFileSync(resolve(__dirname, file), "utf8");
    expect(read("../workspace/richTextEditor/Toolbar.tsx")).toContain("sticky top-16");
    expect(read("../workspace/LessonScriptPanel.tsx")).toContain("lg:sticky lg:top-20");
    expect(read("../../index.css")).toMatch(/html:has\(\[data-app-shell\]\)\s*\{\s*scroll-padding-top:/);
  });

  it("shows the page and course context in the header inside a course", async () => {
    await studioShell("/brief");
    const context = screen.getByTestId("studio-header-context");
    expect(context).toHaveTextContent("Brief");
    expect(context).toHaveTextContent("Intro to Machine Learning");
    // Like the section label elsewhere, hidden below 640px so the narrow header keeps room for credits and the theme control.
    expect(context.parentElement).toHaveClass("hidden", "sm:block", "min-w-0");
    expect(within(screen.getByRole("banner")).queryByRole("navigation")).toBeNull();
    await settleStudio();
  });
});

describe("Course Studio navigation", () => {
  it("replaces the full sidebar with a compact rail plus the contextual sidebar, inside a course", async () => {
    await studioShell("/brief");
    const rail = screen.getByRole("navigation", { name: "Workspace" });
    expect(rail.closest("[data-studio-rail]")).toHaveClass("w-16", "hidden", "xl:flex");
    expect(within(rail).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/app",
      "/app/courses",
      "/app/billing",
      "/app/settings",
    ]);
    expect(within(rail).getByRole("link", { name: "Courses" })).toHaveAttribute("aria-current", "true");
    const sidebar = document.querySelector("[data-studio-sidebar]")!;
    expect(sidebar).toHaveClass("w-[264px]", "hidden", "lg:flex");
    expect(within(sidebar as HTMLElement).getByRole("navigation", { name: "Course stages" })).toBeInTheDocument();
    expect(screen.getAllByRole("navigation", { name: "Workspace" })).toHaveLength(1);
    await settleStudio();
  });

  it("keeps the unchanged full sidebar outside a course", async () => {
    stubApi();
    renderShell("/app/billing");
    expect(document.querySelector("[data-studio-sidebar]")).toBeNull();
    expect(document.querySelector("[data-studio-rail]")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Course stages" })).toBeNull();
    await settleStudio();
  });

  it("moves the menu button breakpoint to 1280px inside a course (the contextual sidebar alone covers 1024px to 1279px)", async () => {
    await studioShell("/brief");
    expect(within(screen.getByRole("banner")).getByRole("button", { name: "Open navigation menu" })).toHaveClass("xl:hidden");
    await settleStudio();
  });

  it("collapses and expands the contextual sidebar with an accessible toggle that keeps every destination named", async () => {
    await studioShell("/brief");
    const toggle = screen.getByRole("button", { name: "Collapse course navigation" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", "course-studio-nav");
    expect(document.getElementById("course-studio-nav")).not.toBeNull();

    fireEvent.click(toggle);
    const expand = screen.getByRole("button", { name: "Expand course navigation" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    const sidebar = document.querySelector("[data-studio-sidebar]")!;
    expect(sidebar).toHaveClass("w-[72px]");
    const links = within(screen.getByRole("navigation", { name: "Course stages" })).getAllByRole("link");
    expect(links).toHaveLength(7);
    for (const link of links) expect(link).toHaveAccessibleName();
    expect(within(sidebar as HTMLElement).getByRole("link", { name: "Back to all courses" })).toBeInTheDocument();

    fireEvent.click(expand);
    expect(screen.getByRole("button", { name: "Collapse course navigation" })).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector("[data-studio-sidebar]")).toHaveClass("w-[264px]");
    await settleStudio();
  });

  it("keeps the collapsed state while navigating between stages (the shell is not re-created)", async () => {
    await studioShell("/brief");
    fireEvent.click(screen.getByRole("button", { name: "Collapse course navigation" }));
    fireEvent.click(within(screen.getByRole("navigation", { name: "Course stages" })).getByRole("link", { name: /Lessons/ }));
    await screen.findByRole("heading", { level: 1, name: "Lessons stand-in" });
    expect(screen.getByRole("button", { name: "Expand course navigation" })).toBeInTheDocument();
    await settleStudio();
  });

  it("shows a single combined drawer (course navigation above the workspace destinations) and restores focus on Escape", async () => {
    await studioShell("/brief");
    const menu = within(screen.getByRole("banner")).getByRole("button", { name: "Open navigation menu" });
    // A real mouse or keyboard activation focuses the button first, and the dialog records that focused element as its
    // opener. fireEvent.click alone does not move focus in jsdom (the opener would be <body>, so focus would fall back to
    // <main>), so the activation is made realistic by focusing the trigger, exactly as dialog.drawer.test.tsx does.
    menu.focus();
    expect(menu).toHaveFocus();
    fireEvent.click(menu);
    const dialog = await screen.findByRole("dialog", { name: "Navigation menu" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(within(dialog).getByRole("navigation", { name: "Course stages" })).toBeInTheDocument();
    expect(within(dialog).getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Close navigation menu" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(menu).toHaveFocus());
    await settleStudio();
  });

  it("closes the drawer after choosing a stage and lands on that page", async () => {
    await studioShell("/brief");
    fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "Open navigation menu" }));
    const dialog = await screen.findByRole("dialog", { name: "Navigation menu" });
    fireEvent.click(within(dialog).getByRole("link", { name: /Setup/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Setup stand-in" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settleStudio();
  });
});

describe("shell lifecycle across stage navigation", () => {
  it("mounts the known-job settlement observer once and never remounts it while moving through the course", async () => {
    await studioShell("/brief");
    expect(lifecycle.mounted).toBe(1);
    const nav = () => within(screen.getByRole("navigation", { name: "Course stages" }));
    fireEvent.click(nav().getByRole("link", { name: /Setup/ }));
    await screen.findByRole("heading", { level: 1, name: "Setup stand-in" });
    fireEvent.click(nav().getByRole("link", { name: /Lessons/ }));
    await screen.findByRole("heading", { level: 1, name: "Lessons stand-in" });
    fireEvent.click(nav().getByRole("link", { name: /Overview/ }));
    await screen.findByRole("heading", { level: 1, name: "Course detail page" });
    expect(lifecycle.mounted).toBe(1);
    expect(lifecycle.unmounted).toBe(0);
    await settleStudio();
  });

  it("makes no write or generation request while the studio navigation is used", async () => {
    const api = await studioShell("/brief");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Course stages" })).getByRole("link", { name: /Lessons/ }));
    await screen.findByRole("heading", { level: 1, name: "Lessons stand-in" });
    expect(api.unexpected).toEqual([]);
    expect(api.requests.every((request) => request.startsWith("GET "))).toBe(true);
    expect(api.requests.some((request) => request.includes("/generation"))).toBe(false);
    expect(api.requests.some((request) => request.includes("/api/identity/logout"))).toBe(false);
    await settleStudio();
  });

  it("stays on the Overview: nothing redirects away from the course root", async () => {
    stubStudioApi({ brief: "approved" });
    renderShell(`/app/courses/${COURSE_ID}`, { extraRoutes: STAGE_ROUTES });
    await screen.findByRole("heading", { level: 1, name: "Course detail page" });
    await settleStudio();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Course detail page");
  });
});

describe("studio source guards", () => {
  const read = (file: string) => readFileSync(resolve(__dirname, file), "utf8");

  it("uses theme tokens only: no hard-coded colours in the new studio components", () => {
    for (const file of [
      "../studio/CourseStudioNav.tsx",
      "../studio/GlobalRail.tsx",
      "../studio/CourseActionsMenu.tsx",
      "../studio/CourseMeta.tsx",
      "../../routes/CourseDetailPage.tsx",
      "../../routes/course/CourseLessonsPage.tsx",
      "../../routes/course/CourseStagePages.tsx",
    ]) {
      const source = read(file);
      expect(source, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source, file).not.toMatch(/\b(?:bg|text|border)-(?:black|white|slate|gray|zinc|neutral|red|green|blue)-?\d*/);
    }
  });

  it("keeps the full 264px sidebar at 1024px and the 1280px studio rule in the shell", () => {
    const source = read("AppShell.tsx");
    expect(source).toContain("(min-width: 1024px)");
    expect(source).toContain("(min-width: 1280px)");
    expect(source).toContain("w-[264px]");
    expect(source).toContain("w-16");
  });
});
