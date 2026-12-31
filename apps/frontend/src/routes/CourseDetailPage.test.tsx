import { INTAKE_SAVE_MESSAGE } from "@/components/intake/completedIntakeModel";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { COURSE_ID, TWO_MODULES, freshnessFixture, stubStudioApi, type StudioApiConfig } from "../../tests/studioHelpers";
import { LocationProbe, renderWithApp } from "../../tests/shellHelpers";

/**
 * UX-3B.3: the course root route is the Course Overview. It replaces the former tab-based CourseDetailPage; the stage
 * switching assertions now live in the route tests (routes/course/CourseStudio.routes.test.tsx). Every request is checked
 * against the strict allowlist in tests/studioHelpers.tsx.
 */
// The stage panels are separately tested components with their own requests; here they are markers so every request belongs to the
// Overview / continue flow and can be held to the strict allowlist.
vi.mock("@/components/workspace/CanonicalBriefPanel", () => ({ CanonicalBriefPanel: () => <div data-testid="brief-panel" /> }));
vi.mock("@/components/workspace/StrategyPanel", () => ({ StrategyPanel: () => <div data-testid="strategy-panel" /> }));
vi.mock("@/components/workspace/OutlineVersionPanel", () => ({ OutlineVersionPanel: () => <div data-testid="outline-panel" /> }));
vi.mock("@/components/workspace/ResearchPanel", () => ({ ResearchPanel: () => <div data-testid="research-panel" /> }));
vi.mock("@/components/workspace/SourcesPanel", () => ({ SourcesPanel: () => <div data-testid="sources-panel" /> }));

let api: ReturnType<typeof stubStudioApi>;

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});
afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.unstubAllGlobals();
});

async function openOverview(config: StudioApiConfig = {}, route: Parameters<typeof renderWithApp>[1] extends infer O ? (O extends { route?: infer R } ? R : never) : never = `/app/courses/${COURSE_ID}`) {
  api = stubStudioApi(config);
  const utils = renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route },
  );
  await screen.findByRole("heading", { level: 1, name: config.course?.title ?? "Intro to Machine Learning" });
  return utils;
}

/** The value shown in a statistic tile. */
function stat(label: string) {
  const term = screen.getByText(label, { selector: "dt" });
  return term.parentElement!.querySelector("dd")!.textContent;
}

const READY = { brief: "approved", strategy: "approved", outline: "approved" } as const satisfies StudioApiConfig;

describe("Course Overview - intake save feedback", () => {
  const withOutcome = (intakeSaveOutcome: unknown) => ({ pathname: `/app/courses/${COURSE_ID}`, state: { intakeSaveOutcome } });

  it.each([
    ["saved", "Course details saved."],
    ["reconciled", "Course details confirmed and saved."],
    ["unchanged", "No changes to save."],
  ])("shows the confirmed '%s' outcome and claims nothing was regenerated", async (outcome, message) => {
    await openOverview({}, withOutcome(outcome));
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(message);
    expect(status).not.toHaveTextContent(/regenerat|updated|refreshed/i);
  });

  /** None of the three intake messages is shown. Other status regions (e.g. the session check) are unrelated and not rejected. */
  const expectNoIntakeFeedback = () => {
    for (const message of Object.values(INTAKE_SAVE_MESSAGE)) expect(screen.queryByText(message)).toBeNull();
  };

  it("shows no intake feedback when no outcome was carried", async () => {
    await openOverview();
    expectNoIntakeFeedback();
  });

  it("shows no intake feedback for an unknown outcome", async () => {
    await openOverview({}, withOutcome("something-else"));
    expectNoIntakeFeedback();
  });
});

describe("Course Overview - Brief freshness (advisory)", () => {
  const stage = { brief: "approved" } as const;

  it("shows nothing for a FRESH Brief", async () => {
    await openOverview({ ...stage });
    await waitFor(() => expect(api.requests).toContain(`GET /api/courses/${COURSE_ID}/canonical-brief/freshness`));
    expect(screen.queryByTestId("brief-freshness")).toBeNull();
  });

  it("summarizes STALE + INTAKE_OUTDATED and links to the Brief stage", async () => {
    await openOverview({ ...stage, freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveTextContent("Course details changed after this Brief was analyzed");
    expect(within(shown).getByRole("link", { name: "Open Brief" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/brief`);
  });

  it("points a diverged Brief at the course details (reconciliation), not at a re-run", async () => {
    await openOverview({ ...stage, freshness: freshnessFixture("STALE", ["INTAKE_DIVERGED"]) });
    const shown = await screen.findByTestId("brief-freshness");
    expect(within(shown).getByRole("link", { name: "Review course details" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/intake`);
  });

  it("offers no editing link for an archived course", async () => {
    await openOverview({ ...stage, course: { status: "archived", archivedAt: "2026-02-01T00:00:00.000Z" }, freshness: freshnessFixture("STALE", ["INTAKE_DIVERGED"]) });
    const shown = await screen.findByTestId("brief-freshness");
    expect(within(shown).queryByRole("link", { name: "Review course details" })).toBeNull();
    expect(shown).toHaveTextContent(/archived/i);
  });

  it("shows UNKNOWN as unverifiable, not stale", async () => {
    await openOverview({ ...stage, freshness: freshnessFixture("UNKNOWN", ["INTAKE_UNREADABLE"]) });
    expect(await screen.findByTestId("brief-freshness")).toHaveTextContent("can't be verified");
  });

  it("is quiet when freshness cannot be loaded, besides a small 'couldn't check' note, and the Overview still works", async () => {
    await openOverview({ ...stage, freshness: "error" });
    expect(await screen.findByTestId("brief-freshness")).toHaveTextContent("couldn't check whether the Brief is up to date");
    expect(screen.getByRole("heading", { level: 1, name: "Intro to Machine Learning" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("keeps the A5B success message next to the freshness notice", async () => {
    await openOverview({ ...stage, freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) }, { pathname: `/app/courses/${COURSE_ID}`, state: { intakeSaveOutcome: "saved" } });
    await screen.findByTestId("brief-freshness");
    expect(screen.getByText("Course details saved.")).toBeInTheDocument();
  });
});

describe("Course Overview - hero", () => {
  it("shows the real course title, description, status, metadata and the way back to all courses", async () => {
    await openOverview({ course: { description: "A hands-on introduction." } });
    const main = screen.getByRole("main");
    expect(within(main).getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(within(main).getByText("A hands-on introduction.")).toBeInTheDocument();
    expect(within(main).getByText("In progress")).toBeInTheDocument();
    expect(within(main).getByText("English")).toBeInTheDocument();
    expect(within(main).getByText("5h target length")).toBeInTheDocument();
    expect(within(main).getByText("udemy")).toBeInTheDocument();
    expect(within(main).getByRole("link", { name: "Back to all courses" })).toHaveAttribute("href", "/app/courses");
  });

  it("keeps a long course title whole", async () => {
    const title = "A very long course title that must never be truncated in the data, only wrapped by the layout";
    await openOverview({ course: { title } });
    expect(screen.getByRole("heading", { level: 1, name: title })).toBeInTheDocument();
  });

  it("puts Archive and Delete out of the hero's main actions (one compact menu, closed by default)", async () => {
    await openOverview();
    const main = screen.getByRole("main");
    expect(within(main).queryByRole("button", { name: /archive/i })).toBeNull();
    expect(within(main).queryByRole("button", { name: /delete/i })).toBeNull();
    const trigger = within(main).getByRole("button", { name: "More actions" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(within(main).getByRole("link", { name: "Edit intake" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/intake`);
    expect(within(main).getByRole("button", { name: "Archive course" })).toBeInTheDocument();
    expect(within(main).getByRole("button", { name: "Delete course" })).toBeInTheDocument();
  });

  it("offers Continue intake instead of Edit intake while intake is unfinished", async () => {
    await openOverview({ course: { intakeCompletedAt: null } });
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("link", { name: "Continue intake" })).toBeInTheDocument();
  });

  it("closes the actions menu with Escape and returns focus to its trigger", async () => {
    await openOverview();
    const trigger = screen.getByRole("button", { name: "More actions" });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Archive course" })).toBeNull();
    expect(trigger).toHaveFocus();
  });
});

describe("Course Overview - Continue uses the existing stage state", () => {
  it.each<[string, StudioApiConfig, string, string]>([
    ["intake unfinished", { course: { intakeCompletedAt: null } }, "Continue to Setup", "/setup"],
    ["no brief yet", {}, "Continue to Brief", "/brief"],
    ["brief needs review", { brief: "needs_review" }, "Continue to Brief", "/brief"],
    ["brief approved, no strategy", { brief: "approved" }, "Continue to Strategy", "/strategy"],
    ["strategy approved, no outline", { brief: "approved", strategy: "approved" }, "Continue to Outline", "/outline"],
    ["outline awaiting approval", { ...READY, outline: "in_review" }, "Continue to Outline", "/outline"],
    ["outline stale", { ...READY, outline: "stale" }, "Continue to Outline", "/outline"],
    ["outline approved", READY, "Continue to Lessons", "/lessons"],
    ["outline waived", { ...READY, outline: "waived" }, "Continue to Lessons", "/lessons"],
  ])("%s -> %s", async (_name, config, label, suffix) => {
    await openOverview(config);
    const link = await screen.findByRole("link", { name: label });
    expect(link).toHaveAttribute("href", `/app/courses/${COURSE_ID}${suffix}`);
  });

  it("does not redirect away from an ordinary Overview visit", async () => {
    await openOverview(READY);
    await screen.findByRole("link", { name: "Continue to Lessons" });
    expect(screen.getByTestId("location").textContent).toBe(`/app/courses/${COURSE_ID}`);
  });

  it("follows the Continue link to the dedicated page", async () => {
    await openOverview({ brief: "approved" });
    fireEvent.click(await screen.findByRole("link", { name: "Continue to Strategy" }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(`/app/courses/${COURSE_ID}/strategy`));
  });
});

describe("Course Overview - Dashboard continue entry (?continue=1)", () => {
  function openContinue(config: StudioApiConfig, search = "?continue=1") {
    api = stubStudioApi(config);
    return renderWithApp(
      <>
        <App />
        <LocationProbe />
      </>,
      { route: `/app/courses/${COURSE_ID}${search}` },
    );
  }

  it.each<[string, StudioApiConfig, string]>([
    ["intake unfinished", { course: { intakeCompletedAt: null } }, "/setup"],
    ["brief still to do", {}, "/brief"],
    ["brief approved", { brief: "approved" }, "/strategy"],
    ["strategy approved", { brief: "approved", strategy: "approved" }, "/outline"],
    ["outline approved", READY, "/lessons"],
  ])("%s: opens the actionable stage directly, with the same rule as the Continue button", async (_name, config, suffix) => {
    openContinue(config);
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/app/courses/${COURSE_ID}${suffix}`));
  });

  it("drops the parameter when it redirects (replace), so the final URL is a plain stage URL", async () => {
    openContinue({ brief: "approved" });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/app/courses/${COURSE_ID}/strategy`));
    expect(screen.getByTestId("location").textContent).not.toContain("continue");
  });

  it("reads only the stage queries while resolving: no script, write or generation request before the redirect", async () => {
    openContinue({ brief: "approved" });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/app/courses/${COURSE_ID}/strategy`));
    expect(api.count("/scripts/current")).toBe(0);
    expect(api.requests.every((request) => request.startsWith("GET "))).toBe(true);
    expect(api.requests.some((request) => request.includes("/generation"))).toBe(false);
  });

  it("shows a status placeholder, not the Overview, while the stage state is still loading", async () => {
    openContinue({ brief: "approved" });
    expect(await screen.findByRole("status", { name: "Opening your course" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 2, name: "Course structure" })).toBeNull();
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("/strategy"));
  });

  it("a stage status that failed to load never decides the destination: it lands on the Overview and says so", async () => {
    openContinue({ ...READY, outlineResult: "error" });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/app/courses/${COURSE_ID}`));
    expect(await screen.findByText("Some stage statuses could not be loaded, so the next step is unknown.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Continue to/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("only the exact ?continue=1 entry redirects: any other value shows the Overview", async () => {
    openContinue({ brief: "approved" }, "?continue=0");
    expect(await screen.findByRole("heading", { level: 1, name: "Intro to Machine Learning" })).toBeInTheDocument();
    await screen.findByRole("link", { name: "Continue to Strategy" });
    expect(screen.getByTestId("location").textContent).toBe(`/app/courses/${COURSE_ID}?continue=0`);
  });
});

describe("Course Overview - statistics from real data", () => {
  it("counts the real modules and lessons, shows the TARGET duration and the real approved script count", async () => {
    await openOverview({ ...READY, scripts: { "lesson-1": "approved", "lesson-2": "in_review", "lesson-3": "approved" } });
    await waitFor(() => expect(stat("Approved scripts")).toBe("2 / 3"));
    expect(stat("Modules")).toBe("2");
    expect(stat("Lessons")).toBe("3");
    expect(stat("Target duration")).toBe("5 h");
    // Planned length is labelled as such: it is never presented as generated media duration.
    expect(screen.getByText("Planned length, not generated media")).toBeInTheDocument();
  });

  it("does not hard-code any figure: a different course shows its own numbers", async () => {
    await openOverview({
      ...READY,
      course: { title: "Tiny course", estimatedLengthHours: 2 },
      modules: [{ id: "only", title: "Only module", lessons: [{ id: "lesson-1", title: "Only lesson" }] }],
    });
    await waitFor(() => expect(stat("Approved scripts")).toBe("0 / 1"));
    expect(stat("Modules")).toBe("1");
    expect(stat("Lessons")).toBe("1");
    expect(stat("Target duration")).toBe("2 h");
  });

  it("says the target duration is not set when the course has none", async () => {
    await openOverview({ course: { estimatedLengthHours: null } });
    expect(stat("Target duration")).toBe("Not set");
  });

  it("fabricates no completion percentage, production progress or video readiness", async () => {
    await openOverview({ ...READY, scripts: { "lesson-1": "approved" } });
    await waitFor(() => expect(stat("Approved scripts")).toBe("1 / 3"));
    const text = screen.getByRole("main").textContent ?? "";
    expect(text).not.toMatch(/\d\s*%/);
    expect(text).not.toMatch(/video ready|ready to export|production progress/i);
  });

  it("shows no script count before scripts are unlocked", async () => {
    await openOverview({ ...READY, outline: "in_review" });
    await screen.findByText("Available once the outline is approved");
    expect(stat("Approved scripts")).toBe("—");
    expect(api.count("/scripts/current")).toBe(0);
  });
});

describe("Course Overview - course structure", () => {
  it("renders one visual card per real module with its number, full title, lesson count and approval", async () => {
    await openOverview({ ...READY, scripts: { "lesson-1": "approved" } });
    const first = await screen.findByRole("heading", { level: 3, name: TWO_MODULES[0].title });
    const card = first.closest("article")!;
    expect(within(card).getByText("Module 1")).toBeInTheDocument();
    expect(within(card).getByText("2 lessons")).toBeInTheDocument();
    expect(within(card).getByText("Module approved")).toBeInTheDocument();
    await waitFor(() => expect(within(card).getByText(/1 \/ 2 scripts approved/)).toBeInTheDocument());
    const second = screen.getByRole("heading", { level: 3, name: "Evaluating models" }).closest("article")!;
    expect(within(second).getByText("Module 2")).toBeInTheDocument();
    expect(within(second).getByText("1 lesson")).toBeInTheDocument();
    expect(within(second).queryByText("Module approved")).toBeNull();
  });

  it("lays the modules out as a single divided list that reflows with the viewport (no fixed-width cards)", async () => {
    await openOverview(READY);
    const heading = await screen.findByRole("heading", { level: 3, name: "Evaluating models" });
    const list = heading.closest("ul")!;
    // Approved editorial redesign: a vertical divided list, not a card grid. It has no fixed column count or width, so it fits every viewport.
    expect(list.className).toContain("divide-y");
    expect(list.className).toContain("flex-col");
    expect(list.className).not.toMatch(/grid-cols-|\bw-\[|min-w-\[\d/);
    // Both modules (full titles) are items of this one list.
    expect(within(list).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(expect.arrayContaining(["Evaluating models"]));
    expect(within(list).getAllByRole("listitem").length).toBeGreaterThanOrEqual(2);
  });

  it("links each module into the Lessons page with a deterministic module parameter once scripts are unlocked", async () => {
    await openOverview(READY);
    const link = await screen.findByRole("link", { name: `View lessons in module 2: Evaluating models` });
    expect(link).toHaveAttribute("href", `/app/courses/${COURSE_ID}/lessons?module=module-2`);
  });

  it("sends a module to the Outline while scripts are still locked", async () => {
    await openOverview({ ...READY, outline: "in_review" });
    const link = await screen.findByRole("link", { name: "Review in outline: module 1: " + TWO_MODULES[0].title });
    expect(link).toHaveAttribute("href", `/app/courses/${COURSE_ID}/outline`);
  });

  it("handles a course without an outline gracefully (no fake modules, no placeholder progress)", async () => {
    await openOverview();
    expect(await screen.findByText("No outline yet")).toBeInTheDocument();
    expect(screen.queryAllByRole("article")).toHaveLength(0);
    expect(stat("Modules")).toBe("—");
    expect(stat("Lessons")).toBe("—");
    expect(screen.getByRole("link", { name: "Go to Outline" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/outline`);
  });

  it("points a course without intake to Setup instead of the Outline", async () => {
    await openOverview({ course: { intakeCompletedAt: null } });
    expect(await screen.findByRole("link", { name: "Go to Setup" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/setup`);
  });

  it("handles an outline with no modules", async () => {
    await openOverview({ ...READY, modules: [] });
    expect(await screen.findByText("The outline has no modules yet")).toBeInTheDocument();
    expect(stat("Modules")).toBe("—");
  });
});

describe("Course Overview - existing course actions keep their behaviour", () => {
  it("Archive acts immediately, as before, with exactly one request", async () => {
    await openOverview();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("button", { name: "Archive course" }));
    await waitFor(() => expect(api.count(`/api/courses/${COURSE_ID}/archive`, "POST")).toBe(1));
    expect(screen.queryByRole("button", { name: "Archive course" })).toBeNull();
    await waitFor(() => expect(screen.getByText("Archived")).toBeInTheDocument());
  });

  it("offers Restore for an archived course", async () => {
    await openOverview({ course: { status: "archived" } });
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.queryByRole("button", { name: "Archive course" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore course" }));
    await waitFor(() => expect(api.count(`/api/courses/${COURSE_ID}/restore`, "POST")).toBe(1));
  });

  it("Delete asks for confirmation first; Cancel deletes nothing", async () => {
    await openOverview();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete course" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete this course?")).toBeInTheDocument();
    expect(api.count(`/api/courses/${COURSE_ID}`, "DELETE")).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.count(`/api/courses/${COURSE_ID}`, "DELETE")).toBe(0);
  });

  it("confirming Delete removes the course once and returns to the library", async () => {
    await openOverview();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete course" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/app/courses"));
    expect(screen.getByTestId("location").textContent).toBe("/app/courses");
    expect(api.count(`/api/courses/${COURSE_ID}`, "DELETE")).toBe(1);
  });
});

describe("Course Overview - states and requests", () => {
  it("keeps the existing error state when the course cannot be loaded", async () => {
    api = stubStudioApi({ courseResult: "error" });
    renderWithApp(<App />, { route: `/app/courses/${COURSE_ID}` });
    expect(await screen.findByText("Could not load this course.")).toBeInTheDocument();
  });

  it("says the structure could not be loaded instead of claiming there is no outline", async () => {
    await openOverview({ ...READY, outlineResult: "error" });
    expect(await screen.findByText("Could not load the course structure.")).toBeInTheDocument();
    expect(screen.queryByText("No outline yet")).toBeNull();
    expect(screen.queryAllByRole("article")).toHaveLength(0);
  });

  it("only reads: opening the Overview issues no write and no generation request", async () => {
    await openOverview(READY);
    await screen.findByRole("link", { name: "Continue to Lessons" });
    expect(api.requests.every((request) => request.startsWith("GET "))).toBe(true);
    expect(api.requests.some((request) => request.includes("/generation"))).toBe(false);
  });
});
