import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { COURSE_ID, freshnessFixture, stubStudioApi, type StudioApiConfig } from "../../../tests/studioHelpers";
import { LocationProbe, renderWithApp } from "../../../tests/shellHelpers";

// The stage panels are existing, separately tested components with their own requests. Here they are markers, so every
// request in these tests belongs to the studio itself and can be held to the strict allowlist.
vi.mock("@/components/workspace/CanonicalBriefPanel", () => ({
  CanonicalBriefPanel: ({ courseId }: { courseId: string }) => <div data-testid="brief-panel">{courseId}</div>,
}));
vi.mock("@/components/workspace/ResearchPanel", () => ({
  ResearchPanel: ({ courseId }: { courseId: string }) => <div data-testid="research-panel">{courseId}</div>,
}));
vi.mock("@/components/workspace/StrategyPanel", () => ({
  StrategyPanel: ({ courseId }: { courseId: string }) => <div data-testid="strategy-panel">{courseId}</div>,
}));
vi.mock("@/components/workspace/OutlineVersionPanel", () => ({
  OutlineVersionPanel: ({ courseId }: { courseId: string }) => <div data-testid="outline-panel">{courseId}</div>,
}));
vi.mock("@/components/workspace/SourcesPanel", () => ({
  SourcesPanel: ({ courseId }: { courseId: string }) => <div data-testid="sources-panel">{courseId}</div>,
}));
vi.mock("@/routes/CourseIntakeWizardPage", () => ({ CourseIntakeWizardPage: () => <h1>Intake wizard</h1> }));
vi.mock("@/routes/LessonWorkspacePage", async () => {
  const { useParams } = await import("react-router-dom");
  return {
    LessonWorkspacePage: () => {
      const { courseId, lessonId } = useParams();
      return <h1>{`Lesson workspace ${courseId}/${lessonId}`}</h1>;
    },
  };
});

let api: ReturnType<typeof stubStudioApi>;

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});
afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.unstubAllGlobals();
});

function HistoryButtons() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate(-1)}>history back</button>
      <button onClick={() => navigate(1)}>history forward</button>
    </>
  );
}

function open(path: string, config: StudioApiConfig = {}) {
  api = stubStudioApi(config);
  return renderWithApp(
    <>
      <App />
      <LocationProbe />
      <HistoryButtons />
    </>,
    { route: `/app/courses/${COURSE_ID}${path}` },
  );
}

const courseNav = () => screen.getByRole("navigation", { name: "Course stages" });
const navLink = (name: RegExp | string) => within(courseNav()).getByRole("link", { name });
const location = () => screen.getByTestId("location").textContent;
const READY: StudioApiConfig = { brief: "approved", strategy: "approved", outline: "approved" };

describe("dedicated stage routes", () => {
  it("renders the Course Overview at the course root", async () => {
    open("");
    expect(await screen.findByRole("heading", { level: 1, name: "Intro to Machine Learning" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Course structure" })).toBeInTheDocument();
    expect(location()).toBe(`/app/courses/${COURSE_ID}`);
  });

  it.each([
    ["/setup", "Setup", "sources-panel"],
    ["/brief", "Course brief", "brief-panel"],
    ["/research", "Research", "research-panel"],
    ["/strategy", "Strategy", "strategy-panel"],
    ["/outline", "Outline", "outline-panel"],
  ])("direct navigation to %s renders its own page and nothing of the other stages", async (path, heading, panel) => {
    open(path);
    expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
    expect(await screen.findByTestId(panel)).toHaveTextContent(COURSE_ID);
    for (const other of ["brief-panel", "research-panel", "strategy-panel", "outline-panel"].filter((id) => id !== panel)) {
      expect(screen.queryByTestId(other)).toBeNull();
    }
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(location()).toBe(`/app/courses/${COURSE_ID}${path}`);
  });

  it("direct navigation to /lessons renders the Lessons page when the outline is approved", async () => {
    open("/lessons", READY);
    expect(await screen.findByRole("heading", { level: 1, name: "Lessons" })).toBeInTheDocument();
    expect(await screen.findByText("Types of learning")).toBeInTheDocument();
  });

  it("keeps the existing intake route working, with Setup as the current stage", async () => {
    open("/intake");
    expect(await screen.findByRole("heading", { level: 1, name: "Intake wizard" })).toBeInTheDocument();
    expect(navLink(/^Setup/)).toHaveAttribute("aria-current", "page");
  });

  it("keeps the existing lesson route working, with Lessons as the current stage", async () => {
    open("/lessons/lesson-2");
    expect(await screen.findByRole("heading", { level: 1, name: `Lesson workspace ${COURSE_ID}/lesson-2` })).toBeInTheDocument();
    expect(navLink(/^Lessons/)).toHaveAttribute("aria-current", "page");
  });

  it("leaves unknown course sub-paths to the authenticated 404", async () => {
    open("/not-a-stage");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Course stages" })).toBeNull();
  });
});

describe("navigation is derived from the URL", () => {
  it.each([
    ["", "Overview"],
    ["/setup", "Setup"],
    ["/intake", "Setup"],
    ["/brief", "Brief"],
    ["/research", "Research"],
    ["/strategy", "Strategy"],
    ["/outline", "Outline"],
    ["/lessons", "Lessons"],
    ["/lessons/lesson-1", "Lessons"],
  ])("at %s only %s is current", async (path, current) => {
    open(path, READY);
    await waitFor(() => expect(navLink(new RegExp(`^${current}`))).toHaveAttribute("aria-current", "page"));
    const marked = within(courseNav())
      .getAllByRole("link")
      .filter((link) => link.hasAttribute("aria-current"));
    expect(marked).toHaveLength(1);
  });

  it("lists Overview and the six stages in workflow order, with the way back to all courses", async () => {
    open("/brief");
    await screen.findByRole("heading", { level: 1, name: "Course brief" });
    const labels = within(courseNav())
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(labels).toEqual(
      ["", "/setup", "/brief", "/research", "/strategy", "/outline", "/lessons"].map((suffix) => `/app/courses/${COURSE_ID}${suffix}`),
    );
    expect(screen.getAllByRole("link", { name: "Back to all courses" })[0]).toHaveAttribute("href", "/app/courses");
  });

  it("moves between stages with the links, and Back/Forward restore the pages (no local selected-stage state)", async () => {
    open("");
    await screen.findByRole("heading", { level: 1, name: "Intro to Machine Learning" });

    fireEvent.click(navLink(/^Brief/));
    expect(await screen.findByRole("heading", { level: 1, name: "Course brief" })).toBeInTheDocument();
    fireEvent.click(navLink(/^Outline/));
    expect(await screen.findByRole("heading", { level: 1, name: "Outline" })).toBeInTheDocument();
    expect(navLink(/^Outline/)).toHaveAttribute("aria-current", "page");
    expect(navLink(/^Brief/)).not.toHaveAttribute("aria-current");

    fireEvent.click(screen.getByRole("button", { name: "history back" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Course brief" })).toBeInTheDocument();
    expect(navLink(/^Brief/)).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "history back" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Intro to Machine Learning" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "history forward" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Course brief" })).toBeInTheDocument();
  });

  it("moves focus to the new page heading after a stage navigation", async () => {
    open("");
    await screen.findByRole("heading", { level: 1, name: "Intro to Machine Learning" });
    fireEvent.click(navLink(/^Research/));
    const heading = await screen.findByRole("heading", { level: 1, name: "Research" });
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it("shows only the compact stage status in the navigation, never a stage's long note", async () => {
    open("/brief", { brief: "approved", research: "stale" });
    await waitFor(() => expect(navLink(/^Research/)).toHaveTextContent("Needs attention"));
    expect(screen.queryByText(/superseded by a newer/i)).toBeNull();
    expect(courseNav().textContent).not.toMatch(/Superseded|Awaiting approval|Ready - generate/);
  });

  it("shows the real stage state beside each stage (text, not colour alone)", async () => {
    open("/brief", { brief: "approved" });
    await waitFor(() => expect(navLink(/^Brief/)).toHaveTextContent("Confirmed"));
    expect(navLink(/^Strategy/)).toHaveTextContent("Ready");
    expect(navLink(/^Lessons/)).toHaveTextContent("Locked");
  });
});

describe("stage prerequisites stay authoritative", () => {
  it.each(["/brief", "/research", "/strategy", "/outline", "/lessons"])(
    "%s is locked behind intake: the page explains it and no stage panel mounts",
    async (path) => {
      open(path, { course: { intakeCompletedAt: null } });
      expect(await screen.findByText("Finish intake to unlock production")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Continue intake" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/intake`);
      for (const id of ["brief-panel", "research-panel", "strategy-panel", "outline-panel"]) {
        expect(screen.queryByTestId(id)).toBeNull();
      }
      expect(api.count("/scripts/current")).toBe(0);
    },
  );

  it("keeps Lessons locked until the outline is approved, and offers the way to the Outline", async () => {
    open("/lessons", { ...READY, outline: "in_review" });
    expect(await screen.findByText("Approve the outline to unlock scripts")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Outline" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/outline`);
    expect(screen.queryByText("Types of learning")).toBeNull();
    expect(api.count("/scripts/current")).toBe(0);
  });

  it("fails closed: Lessons stay locked and request no script while the outline cannot be loaded, saying so truthfully", async () => {
    open("/lessons", { ...READY, outlineResult: "error" });
    // A load failure is not "the outline is not approved": the page says it could not check, and offers a retry.
    expect(await screen.findByText("Could not check the outline")).toBeInTheDocument();
    expect(screen.queryByText("Approve the outline to unlock scripts")).toBeNull();
    expect(screen.queryByText("Types of learning")).toBeNull();
    expect(api.count("/scripts/current")).toBe(0);
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("retrying re-requests the failed outline and unlocks Lessons once the outline is approved", async () => {
    const config: StudioApiConfig = { ...READY, outlineResult: "error" };
    open("/lessons", config);
    await screen.findByText("Could not check the outline");
    config.outlineResult = "ok";
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Types of learning")).toBeInTheDocument();
    expect(screen.queryByText("Could not check the outline")).toBeNull();
  });

  it("the course navigation shows Unavailable for a stage whose status failed to load, never Not started or Locked", async () => {
    open("/lessons", { ...READY, outlineResult: "error" });
    await screen.findByText("Could not check the outline");
    await waitFor(() => expect(navLink(/^Outline/)).toHaveTextContent("Unavailable"));
    expect(navLink(/^Lessons/)).toHaveTextContent("Unavailable");
    expect(navLink(/^Lessons/)).not.toHaveTextContent("Locked");
    // Stages whose own data loaded keep their real status.
    expect(navLink(/^Brief/)).toHaveTextContent("Confirmed");
  });

  it("keeps Lessons locked while the outline is stale", async () => {
    open("/lessons", { ...READY, outline: "stale" });
    expect(await screen.findByText("Approve the outline to unlock scripts")).toBeInTheDocument();
  });

  it.each(["approved", "waived"])("unlocks Lessons for a %s outline", async (outline) => {
    open("/lessons", { ...READY, outline });
    expect(await screen.findByText("Types of learning")).toBeInTheDocument();
    expect(screen.queryByText("Approve the outline to unlock scripts")).toBeNull();
  });
});

describe("Lessons page", () => {
  const LESSON_TITLE = "What is machine learning, really, and why does it matter?";

  it("lists modules and lessons with numbering, the full title and the existing Open / Generate actions", async () => {
    open("/lessons", { ...READY, scripts: { "lesson-1": "approved" } });
    const title = await screen.findByText(LESSON_TITLE);
    expect(screen.getByText("1.1")).toBeInTheDocument();
    expect(screen.getByText("1.2")).toBeInTheDocument();
    expect(title.className).not.toContain("truncate");
    // Only lesson-1 has a script (Open); lesson-2 has none yet (Generate): one of each in the expanded module.
    expect(await screen.findByRole("link", { name: /^Open/ })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/lessons/lesson-1`);
    expect(screen.getByRole("link", { name: /^Generate/ })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/lessons/lesson-2`);
  });

  it("expands the module named by a valid ?module= parameter", async () => {
    open("/lessons?module=module-2", READY);
    const second = await screen.findByRole("button", { name: /module 2/i });
    await waitFor(() => expect(second).toHaveAttribute("aria-expanded", "true"));
    expect(screen.getByRole("button", { name: /module 1/i })).toHaveAttribute("aria-expanded", "false");
  });

  it("falls back to the default expansion for an unknown module parameter", async () => {
    open("/lessons?module=nope", READY);
    const first = await screen.findByRole("button", { name: /module 1/i });
    await waitFor(() => expect(first).toHaveAttribute("aria-expanded", "true"));
  });

  it("generates nothing by being opened or navigated: only GET requests", async () => {
    open("/lessons", READY);
    await screen.findByText("Types of learning");
    fireEvent.click(navLink(/^Overview/));
    await screen.findByRole("heading", { level: 2, name: "Course structure" });
    expect(api.requests.every((request) => request.startsWith("GET "))).toBe(true);
    expect(api.requests.some((request) => request.includes("/generation") || request.includes("/generate"))).toBe(false);
  });
});

describe("states around the studio", () => {
  it("keeps the studio navigation usable when the course cannot be loaded", async () => {
    open("/brief", { courseResult: "error" });
    expect(await screen.findByText("Could not load this course.")).toBeInTheDocument();
    expect(navLink(/^Overview/)).toHaveAttribute("href", `/app/courses/${COURSE_ID}`);
    expect(screen.queryByTestId("brief-panel")).toBeNull();
  });

  it("shows the existing Page not found for a course that does not exist (404), without a retry loop", async () => {
    open("/brief", { courseResult: "not_found" });
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(screen.queryByText("Could not load this course.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("a failed course load is an alert with a retry and a safe way out, and retry recovers", async () => {
    const config: StudioApiConfig = { courseResult: "error", brief: "approved" };
    open("/brief", config);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load this course.");
    expect(screen.getByRole("link", { name: "View all courses" })).toHaveAttribute("href", "/app/courses");
    config.courseResult = "ok";
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("brief-panel")).toBeInTheDocument();
  });

  it("shows no course navigation outside a course", async () => {
    api = stubStudioApi();
    renderWithApp(<App />, { route: "/app/courses" });
    await screen.findByRole("heading", { level: 1, name: /Course Library/ });
    expect(screen.queryByRole("navigation", { name: "Course stages" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
  });
});

describe("Brief freshness advisory in the stage navigation", () => {
  const brief = () => within(courseNav()).getByRole("link", { name: /^Brief/ });

  it("labels a STALE Brief 'Needs review' beside its unchanged status, without changing the link or the other stages", async () => {
    open("", { ...READY, freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    const advisory = await screen.findByTestId("nav-advisory-brief");
    expect(advisory).toHaveTextContent("Needs review");
    expect(brief()).toHaveTextContent("Confirmed");
    expect(brief()).toHaveAttribute("href", `/app/courses/${COURSE_ID}/brief`);
    expect(within(courseNav()).queryByTestId("nav-advisory-strategy")).toBeNull();
    expect(navLink(/^Strategy/)).toHaveAttribute("href", `/app/courses/${COURSE_ID}/strategy`);
  });

  it("labels UNKNOWN 'Status unverified' (not 'Needs review') and UPDATING 'Updating'", async () => {
    open("", { ...READY, freshness: freshnessFixture("UNKNOWN", ["INTAKE_UNREADABLE"]) });
    expect(await screen.findByTestId("nav-advisory-brief")).toHaveTextContent("Status unverified");
    expect(screen.getByTestId("nav-advisory-brief")).not.toHaveTextContent("Needs review");
  });

  it("labels UPDATING 'Updating'", async () => {
    open("", { ...READY, freshness: freshnessFixture("UPDATING", ["ANALYSIS_ACTIVE"]) });
    expect(await screen.findByTestId("nav-advisory-brief")).toHaveTextContent("Updating");
  });

  it.each([["FRESH", undefined], ["a failed check", "error"], ["a malformed answer", "malformed"]] as const)(
    "shows no advisory for %s and leaves the navigation as it was",
    async (_name, freshness) => {
      open("", { ...READY, ...(freshness ? { freshness } : {}) });
      await waitFor(() => expect(api.requests).toContain(`GET /api/courses/${COURSE_ID}/canonical-brief/freshness`));
      await screen.findByRole("heading", { level: 1, name: "Intro to Machine Learning" });
      expect(within(courseNav()).queryByTestId("nav-advisory-brief")).toBeNull();
      expect(brief()).toHaveTextContent("Confirmed");
      expect(brief()).toHaveAttribute("href", `/app/courses/${COURSE_ID}/brief`);
    },
  );
});
