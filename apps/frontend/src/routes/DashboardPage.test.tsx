import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CourseSummary } from "@ai-course-builder/shared";
import { workspaceBalanceKey } from "@/hooks/useBilling";
import { AppLayout } from "@/layouts/AppLayout";
import { ME_QUERY_KEY } from "@/lib/auth-context";
import { jsonResponse, LocationProbe, makeClient, renderWithApp, USER } from "../../tests/shellHelpers";
import { DashboardPage } from "./DashboardPage";

/** The stub of the test in flight: any request it did not expect fails the test in `afterEach`. */
let activeApi: { unexpected: string[] } | null = null;

afterEach(() => {
  const unexpected = activeApi?.unexpected ?? [];
  activeApi = null;
  vi.unstubAllGlobals();
  expect(unexpected, "requests to endpoints the Dashboard must not call").toEqual([]);
});

type BalanceValue = { availableCredits: number; reservedCredits: number };
type BalanceScript = BalanceValue | "error" | "pending" | "hold";
type CoursesScript = CourseSummary[] | "error" | "pending" | "hold";
interface Script {
  name: string | null;
  courses: CoursesScript;
  balance: BalanceScript;
}
type Kind = "courses" | "balance";

function course(id: string, over: Partial<CourseSummary> = {}): CourseSummary {
  return {
    id,
    title: `Course ${id}`,
    status: "draft",
    description: null,
    format: null,
    estimatedLengthHours: null,
    currentStage: null,
    intakeCompletedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

const day = (n: number) => `2026-03-${String(n).padStart(2, "0")}T00:00:00.000Z`;

const coursesResponse = (value: CourseSummary[] | "error") =>
  value === "error" ? jsonResponse({ error: { message: "internal course detail" } }, 500) : jsonResponse({ courses: value });
const balanceResponse = (value: BalanceValue | "error") =>
  value === "error"
    ? jsonResponse({ error: { message: "internal balance detail" } }, 500)
    : jsonResponse({ balance: { ...value, updatedAt: day(1) } });

/**
 * Stubs `fetch` for the Dashboard's reads with EXACT endpoint matching (path only; the query string is kept in
 * `calls` and may vary). Anything else is recorded in `unexpected`, answered 404 and fails the test in `afterEach`.
 * `script` is mutable so a test can flip a response before a retry. "hold" parks a request until `release`;
 * "pending" never answers.
 */
function stubDashboardApi(initial: Partial<Script> = {}, allowedExtra: string[] = []) {
  const script: Script = {
    name: USER.name,
    courses: [],
    balance: { availableCredits: 340, reservedCredits: 0 },
    ...initial,
  };
  const calls: string[] = [];
  const unexpected: string[] = [];
  const held: Record<Kind, Array<(response: Response) => void>> = { courses: [], balance: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      const label = `${method} ${url.pathname}${url.search}`;
      calls.push(`${url.pathname}${url.search}`);
      if (method !== "GET") {
        unexpected.push(label);
        return jsonResponse({ error: { message: "unexpected request" } }, 404);
      }
      switch (url.pathname) {
        case "/api/identity/me":
          return jsonResponse({ user: { ...USER, name: script.name } });
        case "/api/billing/balance":
          if (script.balance === "pending") return new Promise<Response>(() => {});
          if (script.balance === "hold") return new Promise<Response>((resolve) => held.balance.push(resolve));
          return balanceResponse(script.balance);
        case "/api/courses":
          if (script.courses === "pending") return new Promise<Response>(() => {});
          if (script.courses === "hold") return new Promise<Response>((resolve) => held.courses.push(resolve));
          return coursesResponse(script.courses);
        default:
          if (allowedExtra.includes(url.pathname)) return jsonResponse({ status: "ok", database: "connected" });
          unexpected.push(label);
          return jsonResponse({ error: { message: "unexpected request" } }, 404);
      }
    }),
  );
  /** Answers every request currently parked for `kind`. */
  const release = (kind: Kind, value: CourseSummary[] | BalanceValue | "error") => {
    const waiting = held[kind].splice(0);
    for (const resolve of waiting) {
      resolve(kind === "courses" ? coursesResponse(value as CourseSummary[] | "error") : balanceResponse(value as BalanceValue | "error"));
    }
  };
  const api = { script, calls, unexpected, release };
  activeApi = api;
  return api;
}

const countCalls = (calls: string[], fragment: string) => calls.filter((url) => url.includes(fragment)).length;
const listCalls = (calls: string[]) => calls.filter((url) => /^\/api\/courses(\?|$)/.test(url)).length;

function renderDashboard(initial: Partial<Script> = {}, client = makeClient()) {
  const api = stubDashboardApi(initial);
  const utils = renderWithApp(
    <Routes>
      <Route
        path="*"
        element={
          <>
            <DashboardPage />
            <LocationProbe />
          </>
        }
      />
    </Routes>,
    { route: "/app", client },
  );
  // `utils` already carries `client`: renderWithApp returns `{ client, ...render() }` for the instance passed in above.
  return { ...api, ...utils };
}

/** The card whose supporting copy is `text` (the value is the paragraph just before it). */
const valueNextTo = (text: string) => screen.getByText(text).previousElementSibling?.textContent;

/**
 * Behavioural reduced-motion coverage. Motion reads `prefers-reduced-motion` ONCE per module load (module-level
 * state initialised by the first motion element/hook) and then only follows the media query's listener, so this
 * describe is deliberately FIRST in the file and installs a controllable `matchMedia` before anything renders.
 * jsdom has no animation timeline, so only the initial paint is observable: the finished lines (reduced) versus
 * the not-yet-drawn lines (normal). Limitation: if only a later test is run in isolation (e.g. `-t`), the module
 * may initialise without this stub; run the whole file.
 */
const motionPreference = { matches: false, listeners: new Set<() => void>() };
function setReducedMotion(value: boolean) {
  motionPreference.matches = value;
  motionPreference.listeners.forEach((listener) => listener());
}

describe("Dashboard: hero artwork motion (behavioural)", () => {
  beforeAll(() => {
    (window as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({
      get matches() {
        return query.includes("prefers-reduced-motion") && motionPreference.matches;
      },
      media: query,
      onchange: null,
      addListener: (listener: () => void) => motionPreference.listeners.add(listener),
      removeListener: (listener: () => void) => motionPreference.listeners.delete(listener),
      addEventListener: (_type: string, listener: () => void) => motionPreference.listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => motionPreference.listeners.delete(listener),
      dispatchEvent: () => false,
    });
  });
  afterAll(() => {
    setReducedMotion(false);
    delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  });

  const paths = () => Array.from(screen.getByTestId("dashboard-hero-art").querySelectorAll("path"));
  const opacityOf = (path: SVGPathElement) => Number(path.getAttribute("opacity") ?? path.style.opacity);
  const dashArrayOf = (path: SVGPathElement) => path.getAttribute("stroke-dasharray") ?? path.style.strokeDasharray;

  it("paints the finished lines immediately when the user prefers reduced motion", () => {
    setReducedMotion(true);
    renderDashboard();
    const lines = paths();
    expect(lines).toHaveLength(3);
    lines.forEach((path) => expect(dashArrayOf(path)).toMatch(/^1(px)? 1(px)?$/));
    expect(lines.map(opacityOf)).toEqual([0.55, 0.6, 0.4]);
  });

  it("starts the lines undrawn (to be drawn once) when motion is allowed", () => {
    setReducedMotion(false);
    renderDashboard();
    const lines = paths();
    expect(lines).toHaveLength(3);
    lines.forEach((path) => expect(dashArrayOf(path)).toMatch(/^0(px)? 1(px)?$/));
    expect(lines.map(opacityOf)).toEqual([0, 0, 0]);
  });
});

describe("Dashboard: welcome hero", () => {
  it("greets the signed-in user by first name inside the page's only h1", async () => {
    renderDashboard();
    const heading = await screen.findByRole("heading", { level: 1, name: "Welcome back, Ada" });
    expect(screen.getAllByRole("heading", { level: 1 })).toEqual([heading]);
    expect(screen.getByText("Your AI creative studio")).toBeInTheDocument();
  });

  it.each([null, "", "   "])("falls back to a plain welcome for the missing name %j, never printing undefined or null", async (name) => {
    const { client } = renderDashboard({ name });
    await waitFor(() => expect(client.getQueryData(ME_QUERY_KEY)).toBeDefined());
    expect(await screen.findByRole("heading", { level: 1, name: "Welcome back" })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/undefined|null/);
  });

  it("offers exactly one create action, linking to the existing creation route", async () => {
    renderDashboard();
    const create = await screen.findByRole("link", { name: "Create new course" });
    expect(create).toHaveAttribute("href", "/app/courses/new");
    expect(screen.getAllByRole("link", { name: /create new course|start your first course/i })).toHaveLength(1);
    fireEvent.click(create);
    expect(screen.getByTestId("location")).toHaveTextContent("/app/courses/new");
  });

  it("keeps the decorative artwork hidden from assistive technology and out of the tab order", async () => {
    renderDashboard();
    await screen.findByRole("heading", { level: 1 });
    const art = screen.getByTestId("dashboard-hero-art");
    expect(art).toHaveAttribute("aria-hidden", "true");
    expect(art.querySelectorAll("a, button, input, select, textarea, [tabindex]")).toHaveLength(0);
  });
});

describe("Dashboard: available credits", () => {
  it("shows the real available balance, links to Billing and mentions reserved credits only when present", async () => {
    renderDashboard({ balance: { availableCredits: 1250, reservedCredits: 20 } });
    expect(await screen.findByText("1,250")).toBeInTheDocument();
    expect(screen.getByText("20 reserved for running work")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View billing" })).toHaveAttribute("href", "/app/billing");
  });

  it("shows a real zero as 0, not as unavailable", async () => {
    renderDashboard({ balance: { availableCredits: 0, reservedCredits: 0 } });
    expect(await screen.findByText("Ready to use on new generation")).toBeInTheDocument();
    expect(valueNextTo("Ready to use on new generation")).toBe("0");
    expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
  });

  it("shows a decorative loading state with one announcement while the balance is in flight, with no number", async () => {
    renderDashboard({ balance: "pending" });
    const status = await screen.findByText("Loading your credit balance…");
    expect(status).toHaveAttribute("role", "status");
    expect(status).not.toHaveAttribute("aria-busy");
    expect(screen.getAllByRole("status")).toEqual([status]);
    const skeletons = document.querySelectorAll('[data-state="loading"]');
    expect(skeletons.length).toBeGreaterThan(0);
    skeletons.forEach((node) => expect(node).toHaveAttribute("aria-hidden", "true"));
    expect(screen.queryByText("Ready to use on new generation")).not.toBeInTheDocument();
  });

  it("shows an unavailable state with a retry (no fabricated zero) and recovers on retry", async () => {
    const { script, calls } = renderDashboard({ balance: "error" });
    expect(await screen.findByText("We couldn't load your credit balance right now.")).toBeInTheDocument();
    expect(screen.queryByText("Ready to use on new generation")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/internal balance detail/);
    script.balance = { availableCredits: 77, reservedCredits: 0 };
    fireEvent.click(screen.getByRole("button", { name: "Retry loading credit balance" }));
    expect(await screen.findByText("77")).toBeInTheDocument();
    expect(countCalls(calls, "/api/billing/balance")).toBe(2);
  });

  it("keeps the last real balance and warns when a later background refresh fails", async () => {
    const { script, client } = renderDashboard({ balance: { availableCredits: 340, reservedCredits: 5 } });
    expect(await screen.findByText("340")).toBeInTheDocument();
    script.balance = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });
    expect(await screen.findByText("Balance may be out of date: the latest refresh failed.")).toBeInTheDocument();
    expect(screen.getByText("340")).toBeInTheDocument();
    expect(screen.getByText("5 reserved for running work")).toBeInTheDocument();
    expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
  });
});

describe("Dashboard: course statistics", () => {
  const mixed = [
    course("p1", { status: "in_progress", updatedAt: day(10) }),
    course("p2", { status: "in_progress", updatedAt: day(9) }),
    course("p3", { status: "in_progress", updatedAt: day(8) }),
    course("d1", { status: "draft", updatedAt: day(7) }),
    course("d2", { status: "draft", updatedAt: day(6) }),
    course("c1", { status: "completed", updatedAt: day(5) }),
    course("x1", { status: "archived", updatedAt: day(20) }),
    course("x2", { status: "archived", updatedAt: day(19) }),
    course("x3", { status: "archived", updatedAt: day(18) }),
    course("x4", { status: "archived", updatedAt: day(17) }),
  ];

  it("counts in-progress and draft courses from their real status and ignores archived and completed ones", async () => {
    renderDashboard({ courses: mixed });
    await screen.findByText("Courses underway");
    expect(valueNextTo("Courses underway")).toBe("3");
    expect(valueNextTo("courses saved as drafts")).toBe("2");
  });

  it("shows decorative loading (not zero) while the course list is in flight, with a single announcement", async () => {
    renderDashboard({ courses: "pending" });
    expect(await screen.findByText("Loading your courses…")).toBeInTheDocument();
    expect(screen.getAllByText(/^Loading /)).toHaveLength(1);
    expect(screen.queryByText("Courses underway")).not.toBeInTheDocument();
    expect(screen.queryByText(/saved as a? ?drafts?$/)).not.toBeInTheDocument();
  });

  it("announces one combined message when both reads are loading, and nothing once both settled", async () => {
    const { release } = renderDashboard({ courses: "hold", balance: "hold" });
    expect(await screen.findByText("Loading your courses and credit balance…")).toBeInTheDocument();
    release("balance", { availableCredits: 5, reservedCredits: 0 });
    expect(await screen.findByText("Loading your courses…")).toBeInTheDocument();
    release("courses", []);
    await screen.findByText("Start your first course");
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("shows unavailable (not zero) when the course list failed", async () => {
    renderDashboard({ courses: "error" });
    await screen.findByText("We couldn't load your courses");
    expect(screen.getAllByText("We couldn't load your courses right now.")).toHaveLength(2);
    expect(screen.queryByText("Courses underway")).not.toBeInTheDocument();
  });

  it("uses the singular for exactly one course underway", async () => {
    renderDashboard({ courses: [course("only", { status: "in_progress" })] });
    await screen.findByText("Course underway");
    expect(valueNextTo("Course underway")).toBe("1");
  });
});

describe("Dashboard: continue creating and recent courses", () => {
  const fixture = [
    course("old", { title: "Oldest", status: "draft", updatedAt: day(1) }),
    course("archived-new", { title: "Archived newest", status: "archived", updatedAt: day(30) }),
    course("newest", {
      title: "Newest active course",
      status: "in_progress",
      description: "A real description",
      intakeCompletedAt: day(2),
      updatedAt: day(20),
    }),
    course("mid", { title: "Middle", status: "completed", updatedAt: day(10) }),
    course("second", { title: "Second newest", status: "draft", updatedAt: day(15) }),
  ];

  it("continues the most recently updated non-archived course with its real title, description and status", async () => {
    renderDashboard({ courses: fixture });
    const link = await screen.findByRole("link", { name: "Continue course: Newest active course" });
    // UX-3B.3-B: Continue opens the course at its actionable stage (the Overview resolves it from `?continue=1`).
    expect(link).toHaveAttribute("href", "/app/courses/newest?continue=1");
    expect(screen.getByRole("heading", { level: 3, name: "Newest active course" })).toBeInTheDocument();
    expect(screen.getByText("A real description")).toBeInTheDocument();
    expect(screen.getByText("Intake complete")).toBeInTheDocument();
    expect(screen.queryByText("Archived newest")).not.toBeInTheDocument();
  });

  it("gives same-titled recent courses distinct accessible names from their real metadata", async () => {
    renderDashboard({
      courses: [
        course("top", { title: "Newest", updatedAt: day(20) }),
        course("t1", { title: "Twin", status: "draft", updatedAt: day(5) }),
        course("t2", { title: "Twin", status: "completed", updatedAt: day(4) }),
      ],
    });
    const recent = (await screen.findByRole("heading", { level: 2, name: "Recent courses" })).closest("section") as HTMLElement;
    const names = within(recent).getAllByRole("link").map((a) => a.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(names.length);
    expect(names.join("|")).not.toMatch(/\bt1\b|\bt2\b/);
  });

  it("navigates to the existing course detail route", async () => {
    renderDashboard({ courses: fixture });
    fireEvent.click(await screen.findByRole("link", { name: /Continue course/ }));
    expect(screen.getByTestId("location")).toHaveTextContent("/app/courses/newest?continue=1");
  });

  it("lists the other active courses newest first (sorted on the client, whatever order the server returned)", async () => {
    renderDashboard({ courses: fixture });
    const recent = await screen.findByRole("heading", { level: 2, name: "Recent courses" });
    const list = within(recent.closest("section") as HTMLElement).getByRole("list");
    const titles = within(list)
      .getAllByRole("link")
      .map((a) => a.getAttribute("aria-label"));
    const updated = (n: number) => `Updated ${new Date(day(n)).toLocaleDateString()}`;
    expect(titles).toEqual([
      `Second newest, Draft, Intake not completed, ${updated(15)}`,
      `Middle, Completed, Intake not completed, ${updated(10)}`,
      `Oldest, Draft, Intake not completed, ${updated(1)}`,
    ]);
  });

  it("never repeats the continuation course in the recent grid and caps the grid at six", async () => {
    const many = Array.from({ length: 10 }, (_, i) => course(`m${i}`, { title: `Many ${i}`, updatedAt: day(i + 1) }));
    renderDashboard({ courses: many });
    await screen.findByRole("link", { name: "Continue course: Many 9" });
    expect(screen.getAllByText("Many 9")).toHaveLength(1);
    const recent = screen.getByRole("heading", { level: 2, name: "Recent courses" }).closest("section") as HTMLElement;
    expect(within(recent).getAllByRole("listitem")).toHaveLength(6);
    expect(within(recent).getByRole("link", { name: "View all courses" })).toHaveAttribute("href", "/app/courses");
  });

  it("omits the recent section (and its empty grid) when only one active course exists, keeping a Library link", async () => {
    renderDashboard({ courses: [course("only", { title: "Only one" })] });
    await screen.findByRole("link", { name: "Continue course: Only one" });
    expect(screen.queryByRole("heading", { name: "Recent courses" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View all courses" })).toHaveAttribute("href", "/app/courses");
  });

  it("shows a very long unbroken title in full and omits the description line when there is none", async () => {
    const title = "Supercalifragilistic".repeat(12);
    renderDashboard({ courses: [course("long", { title, description: null })] });
    const heading = await screen.findByRole("heading", { level: 3, name: title });
    expect(heading.textContent).toBe(title);
    expect(document.querySelector(".line-clamp-3")).toBeNull();
  });
});

describe("Dashboard: empty, archived-only, loading and error states", () => {
  it("shows first-course onboarding for a genuinely empty account, without a second create action", async () => {
    renderDashboard({ courses: [] });
    expect(await screen.findByRole("heading", { level: 3, name: "Start your first course" })).toBeInTheDocument();
    expect(screen.getByText("Audience & Goals")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Continue course/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Recent courses" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /create new course/i })).toHaveLength(1);
    expect(valueNextTo("Courses underway")).toBe("0");
  });

  it("distinguishes an archived-only account and keeps the Library reachable", async () => {
    renderDashboard({ courses: [course("a1", { status: "archived" }), course("a2", { status: "archived" })] });
    expect(await screen.findByRole("heading", { level: 3, name: "No active courses" })).toBeInTheDocument();
    expect(screen.getByText(/All 2 of your courses are archived/)).toBeInTheDocument();
    expect(screen.queryByText("Start your first course")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Course Library" })).toHaveAttribute("href", "/app/courses");
    expect(valueNextTo("Courses underway")).toBe("0");
  });

  it("announces course loading once and shows neither the empty nor the error state", async () => {
    renderDashboard({ courses: "pending" });
    expect(await screen.findByText("Loading your courses…")).toBeInTheDocument();
    expect(screen.queryByText("Start your first course")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a retryable error (never an empty account, no server detail) and recovers after retry", async () => {
    const { script, calls } = renderDashboard({ courses: "error" });
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", { level: 3, name: "We couldn't load your courses" })).toBeInTheDocument();
    expect(screen.queryByText("Start your first course")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/internal course detail|500/);
    script.courses = [course("r1", { title: "Recovered course" })];
    fireEvent.click(within(alert).getByRole("button", { name: "Try again to load your courses" }));
    expect(await screen.findByRole("link", { name: "Continue course: Recovered course" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(listCalls(calls)).toBeGreaterThanOrEqual(2);
  });

  it("keeps cached courses and warns, instead of showing an error or empty state, when a background refresh fails", async () => {
    const { script, client } = renderDashboard({ courses: [course("k1", { title: "Cached course" })] });
    await screen.findByRole("link", { name: "Continue course: Cached course" });
    script.courses = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["courses"] });
    });
    expect(await screen.findByText("Your courses may be out of date: the latest refresh failed.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Continue course: Cached course" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(valueNextTo("course saved as a draft")).toBe("1");

    script.courses = [course("k1", { title: "Cached course" })];
    fireEvent.click(screen.getByRole("button", { name: "Retry refreshing courses" }));
    await waitFor(() => expect(screen.queryByText(/may be out of date: the latest refresh failed/)).not.toBeInTheDocument());
  });
});

describe("Dashboard: structure, accessibility and requests", () => {
  const populated = [
    course("n1", { title: "Alpha", status: "in_progress", updatedAt: day(9) }),
    course("n2", { title: "Beta", updatedAt: day(8) }),
    course("n3", { title: "Gamma", updatedAt: day(7) }),
  ];

  it("has a logical heading hierarchy: one h1, h2 sections, h3 cards, no skipped levels", async () => {
    renderDashboard({ courses: populated });
    await screen.findByRole("link", { name: "Continue course: Alpha" });
    const headings = screen.getAllByRole("heading");
    const levels = headings.map((h) => Number(h.tagName.slice(1)));
    expect(levels.filter((l) => l === 1)).toHaveLength(1);
    expect(levels[0]).toBe(1);
    levels.forEach((level, index) => {
      if (index > 0) expect(level).toBeLessThanOrEqual(levels[index - 1]! + 1);
    });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Account overview",
      "Continue creating",
      "Recent courses",
    ]);
  });

  it("names every link and button, with cards as single links (no nested interactive controls)", async () => {
    renderDashboard({ courses: populated });
    await screen.findByRole("link", { name: "Continue course: Alpha" });
    for (const element of [...screen.getAllByRole("link"), ...screen.queryAllByRole("button")]) {
      expect((element.getAttribute("aria-label") ?? element.textContent ?? "").trim()).not.toBe("");
    }
    for (const anchor of document.querySelectorAll("a")) {
      expect(anchor.querySelector("a, button")).toBeNull();
    }
  });

  it("reads each existing query exactly once, with no per-course request, and configures no polling", async () => {
    const { calls, release, client } = renderDashboard({ courses: "hold", balance: "hold" });
    // Both reads are in flight (and only once each): the observers share their requests.
    await waitFor(() => {
      expect(listCalls(calls)).toBe(1);
      expect(countCalls(calls, "/api/billing/balance")).toBe(1);
    });
    release("courses", populated);
    release("balance", { availableCredits: 340, reservedCredits: 0 });
    await screen.findByRole("link", { name: "Continue course: Alpha" });
    await screen.findByText("340");

    expect(listCalls(calls)).toBe(1);
    expect(countCalls(calls, "/api/billing/balance")).toBe(1);
    expect(countCalls(calls, "/api/identity/me")).toBe(1);
    expect(calls.filter((url) => /^\/api\/courses\/[^/?]+/.test(url))).toEqual([]);

    // No configured polling on the Dashboard's own observers.
    // `find` is exact by default and the list key carries its sort/order params, so look the list up by prefix
    // and require exactly one match (the Dashboard's own list query).
    const balanceQuery = client.getQueryCache().find({ queryKey: workspaceBalanceKey });
    const listQueries = client.getQueryCache().findAll({ queryKey: ["courses"] });
    expect(balanceQuery).toBeDefined();
    expect(listQueries).toHaveLength(1);
    for (const query of [balanceQuery!, listQueries[0]!]) {
      expect(query.observers.length).toBeGreaterThan(0);
      for (const observer of query.observers) {
        expect(observer.options.refetchInterval).toBeFalsy();
        expect(observer.options.refetchIntervalInBackground).toBeFalsy();
      }
    }

    // Time passing alone issues nothing (fake timers installed after settling, always restored).
    vi.useFakeTimers();
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(listCalls(calls)).toBe(1);
    expect(countCalls(calls, "/api/billing/balance")).toBe(1);
  });

  it("flags any request the Dashboard does not expect (the stub is strict)", async () => {
    const api = stubDashboardApi();
    const response = await fetch("/api/unexpected-endpoint");
    expect(response.status).toBe(404);
    await fetch("/api/courses/abc");
    await fetch("/api/courses", { method: "POST" });
    expect(api.unexpected).toEqual(["GET /api/unexpected-endpoint", "GET /api/courses/abc", "POST /api/courses"]);
    api.unexpected.length = 0; // deliberately provoked above; do not fail afterEach
    const ok = await fetch("/api/courses?sort=updatedAt&order=desc");
    expect(ok.status).toBe(200);
    expect(api.unexpected).toEqual([]);
  });

  it("shares the existing credit-balance cache entry instead of introducing a new query key", async () => {
    const { client } = renderDashboard({ courses: populated });
    await screen.findByText("340");
    await screen.findByRole("link", { name: "Continue course: Alpha" });
    expect(client.getQueryData(workspaceBalanceKey)).toBeDefined();
    const keys = client
      .getQueryCache()
      .getAll()
      .map((query) => String(query.queryKey[0]));
    expect(new Set(keys)).toEqual(new Set(["auth", "workspace-credit-balance", "courses"]));
  });
});

describe("Dashboard: retrying a failed first load keeps the error view mounted", () => {
  const courseRetry = "Try again to load your courses";
  const balanceRetry = "Retry loading credit balance";

  it("course list: the same Retry control stays mounted and focused while pending, ignores repeats, then recovers", async () => {
    const { script, calls, release } = renderDashboard({ courses: "error" });
    const alert = await screen.findByRole("alert");
    const button = within(alert).getByRole("button", { name: courseRetry });
    button.focus();
    expect(button).toHaveFocus();
    expect(listCalls(calls)).toBe(1);

    script.courses = "hold";
    fireEvent.click(button);
    const pending = await within(screen.getByRole("alert")).findByRole("button", { name: "Trying again… loading your courses" });
    expect(pending).toBe(button);
    expect(pending).toHaveAttribute("aria-busy", "true");
    expect(pending).toHaveTextContent("Trying again…");
    expect(pending).toHaveFocus();
    expect(screen.getByRole("alert")).toBe(alert);
    expect(screen.queryByText("Start your first course")).not.toBeInTheDocument();
    await waitFor(() => expect(listCalls(calls)).toBe(2));

    fireEvent.click(pending);
    fireEvent.click(pending);
    fireEvent.keyDown(pending, { key: "Enter" });
    await act(async () => {});
    expect(listCalls(calls)).toBe(2);
    expect(pending).toHaveFocus();

    release("courses", [course("r1", { title: "Recovered course" })]);
    expect(await screen.findByRole("link", { name: "Continue course: Recovered course" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(listCalls(calls)).toBe(2);
  });

  it("course list: a failed retry keeps the error view and a later retry can still succeed", async () => {
    const { script, calls, release } = renderDashboard({ courses: "error" });
    const alert = await screen.findByRole("alert");
    const button = within(alert).getByRole("button", { name: courseRetry });

    script.courses = "hold";
    fireEvent.click(button);
    await screen.findByRole("button", { name: "Trying again… loading your courses" });
    release("courses", "error");
    const idle = await screen.findByRole("button", { name: courseRetry });
    expect(idle).toBe(button);
    expect(screen.getByRole("alert")).toBe(alert);
    expect(screen.queryByText("Start your first course")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/internal course detail/);

    script.courses = [];
    fireEvent.click(idle);
    expect(await screen.findByRole("heading", { level: 3, name: "Start your first course" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(valueNextTo("Courses underway")).toBe("0");
    expect(listCalls(calls)).toBe(3);
  });

  it("credit balance: the same Retry control stays mounted and focused while pending, ignores repeats, and a real zero recovers as 0", async () => {
    const { script, calls, release } = renderDashboard({ balance: "error" });
    const button = await screen.findByRole("button", { name: balanceRetry });
    button.focus();
    expect(countCalls(calls, "/api/billing/balance")).toBe(1);

    script.balance = "hold";
    fireEvent.click(button);
    const pending = await screen.findByRole("button", { name: "Retrying… credit balance" });
    expect(pending).toBe(button);
    expect(pending).toHaveAttribute("aria-busy", "true");
    expect(pending).toHaveTextContent("Retrying…");
    expect(pending).toHaveFocus();
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Ready to use on new generation")).not.toBeInTheDocument();
    await waitFor(() => expect(countCalls(calls, "/api/billing/balance")).toBe(2));

    fireEvent.click(pending);
    fireEvent.click(pending);
    await act(async () => {});
    expect(countCalls(calls, "/api/billing/balance")).toBe(2);

    release("balance", { availableCredits: 0, reservedCredits: 0 });
    expect(await screen.findByText("Ready to use on new generation")).toBeInTheDocument();
    expect(valueNextTo("Ready to use on new generation")).toBe("0");
    expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /credit balance/ })).not.toBeInTheDocument();
  });

  it("credit balance: a failed retry keeps the unavailable view, and the balance and course reads stay independent", async () => {
    const { script, release } = renderDashboard({ balance: "error", courses: [course("c1", { title: "Fine course" })] });
    const button = await screen.findByRole("button", { name: balanceRetry });
    // The course list loaded on its own while the balance failed.
    expect(await screen.findByRole("link", { name: "Continue course: Fine course" })).toBeInTheDocument();

    script.balance = "hold";
    fireEvent.click(button);
    await screen.findByRole("button", { name: "Retrying… credit balance" });
    release("balance", "error");
    expect(await screen.findByRole("button", { name: balanceRetry })).toBe(button);
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Continue course: Fine course" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    script.balance = { availableCredits: 12, reservedCredits: 3 };
    fireEvent.click(button);
    expect(await screen.findByText("12")).toBeInTheDocument();
    expect(screen.getByText("3 reserved for running work")).toBeInTheDocument();
  });

  it("an initial request that has not failed shows loading, not the error view", async () => {
    renderDashboard({ courses: "hold", balance: "hold" });
    await screen.findByText("Loading your courses and credit balance…");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
  });
});

describe("Dashboard: refresh failures on cached data", () => {
  it("courses: data stays visible while the warning's Retry is pending, the warning clears on success and values update", async () => {
    const original = [course("k1", { title: "Cached course" })];
    const { script, client, release, calls } = renderDashboard({ courses: original });
    await screen.findByRole("link", { name: "Continue course: Cached course" });
    expect(screen.queryByText(/may be out of date/)).not.toBeInTheDocument();

    script.courses = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["courses"] });
    });
    await screen.findByText("Your courses may be out of date: the latest refresh failed.");
    const retry = screen.getByRole("button", { name: "Retry refreshing courses" });
    retry.focus();
    const before = listCalls(calls);

    script.courses = "hold";
    fireEvent.click(retry);
    const pending = await screen.findByRole("button", { name: "Retrying… course refresh" });
    expect(pending).toBe(retry);
    expect(pending).toHaveFocus();
    expect(screen.getByText("Your courses may be out of date: the latest refresh failed.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Continue course: Cached course" })).toBeInTheDocument();
    expect(valueNextTo("course saved as a draft")).toBe("1");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => expect(listCalls(calls)).toBe(before + 1));
    fireEvent.click(pending);
    await act(async () => {});
    expect(listCalls(calls)).toBe(before + 1);

    release("courses", [...original, course("k2", { title: "Added later", updatedAt: day(2) })]);
    await waitFor(() => expect(screen.queryByText(/may be out of date/)).not.toBeInTheDocument());
    expect(valueNextTo("courses saved as drafts")).toBe("2");
  });

  it("courses: two synchronous Retry activations before the pending render start one request and do not restart it", async () => {
    const original = [course("k1", { title: "Cached course" })];
    const { script, client, release, calls } = renderDashboard({ courses: original });
    await screen.findByRole("link", { name: "Continue course: Cached course" });
    script.courses = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["courses"] });
    });
    const retry = await screen.findByRole("button", { name: "Retry refreshing courses" });
    const before = listCalls(calls);

    script.courses = "hold";
    // fireEvent runs inside act() but TanStack notifies React from a later timer task, so neither activation sees
    // the pending render: both pass the rendered `isFetching` guard and the Button's (not yet set) loading state.
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retry).not.toHaveAttribute("aria-busy");

    const pending = await screen.findByRole("button", { name: "Retrying… course refresh" });
    expect(pending).toBe(retry);
    await act(async () => {});
    // One additional request: the second activation joined the in-flight one (cancelRefetch: false) instead of
    // cancelling it and starting another.
    expect(listCalls(calls)).toBe(before + 1);

    release("courses", [...original, course("k2", { title: "Added later", updatedAt: day(2) })]);
    await waitFor(() => expect(screen.queryByText(/may be out of date/)).not.toBeInTheDocument());
    expect(valueNextTo("courses saved as drafts")).toBe("2");
    expect(listCalls(calls)).toBe(before + 1);
  });

  it("balance: the last real value stays, the warning is shown only after a real failure and clears on recovery", async () => {
    const { script, client } = renderDashboard({ balance: { availableCredits: 340, reservedCredits: 5 } });
    await screen.findByText("340");
    expect(screen.queryByText(/may be out of date/)).not.toBeInTheDocument();

    // An ordinary successful background refresh (staleTime expiry or invalidation) is not a warning.
    script.balance = { availableCredits: 350, reservedCredits: 5 };
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });
    expect(await screen.findByText("350")).toBeInTheDocument();
    expect(screen.queryByText(/may be out of date/)).not.toBeInTheDocument();

    script.balance = "error";
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });
    expect(await screen.findByText("Balance may be out of date: the latest refresh failed.")).toBeInTheDocument();
    expect(screen.getByText("350")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /credit balance/ })).not.toBeInTheDocument();

    script.balance = { availableCredits: 360, reservedCredits: 0 };
    await act(async () => {
      await client.refetchQueries({ queryKey: workspaceBalanceKey });
    });
    expect(await screen.findByText("360")).toBeInTheDocument();
    expect(screen.queryByText(/may be out of date/)).not.toBeInTheDocument();
  });
});

describe("Dashboard with the shell CreditPill (shared QueryClient)", () => {
  function renderInShell(initial: Partial<Script> = {}, client = makeClient()) {
    const api = stubDashboardApi(initial, ["/api/health"]);
    renderWithApp(
      <Routes>
        <Route element={<AppLayout />}>
          <Route path="/app" element={<DashboardPage />} />
        </Route>
      </Routes>,
      { route: "/app", client },
    );
    return { ...api, client };
  }

  it("shows the same real balance in the pill and the Dashboard card from a single shared in-flight request", async () => {
    const { calls, release } = renderInShell({ balance: "hold" });
    await waitFor(() => expect(countCalls(calls, "/api/billing/balance")).toBe(1));
    await act(async () => {});
    expect(countCalls(calls, "/api/billing/balance")).toBe(1);

    release("balance", { availableCredits: 340, reservedCredits: 4 });
    expect((await screen.findAllByRole("link", { name: /Credits: 340 available, 4 reserved/ })).length).toBeGreaterThan(0);
    expect(await screen.findByText("4 reserved for running work")).toBeInTheDocument();
    expect(valueNextTo("4 reserved for running work")).toBe("340");
    expect(countCalls(calls, "/api/billing/balance")).toBe(1);
  });

  it("reuses a fresh cached balance in both consumers without any balance request", async () => {
    const client = makeClient();
    client.setQueryData(workspaceBalanceKey, { balance: { availableCredits: 12, reservedCredits: 0, updatedAt: day(1) } });
    const { calls } = renderInShell({}, client);
    expect((await screen.findAllByRole("link", { name: /Credits: 12 available/ })).length).toBeGreaterThan(0);
    expect(valueNextTo("Ready to use on new generation")).toBe("12");
    await screen.findByText("Start your first course");
    expect(countCalls(calls, "/api/billing/balance")).toBe(0);
  });
});

describe("Dashboard: motion implementation (source checks; real motion needs a browser)", () => {
  const dir = resolve(__dirname, "../components/dashboard");
  const sources = readdirSync(dir)
    .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."))
    .map((file) => ({ file, text: readFileSync(resolve(dir, file), "utf8") }));

  it("honours useReducedMotion in the hero artwork and renders the finished lines at once", () => {
    const hero = sources.find((s) => s.file === "DashboardHero.tsx")!.text;
    expect(hero).toMatch(/useReducedMotion\(\)/);
    expect(hero).toMatch(/reduceMotion \? false/);
    expect(hero).toMatch(/duration: reduceMotion \? 0/);
  });

  it("uses no perpetual animation, canvas, WebGL or external images", () => {
    for (const { file, text } of sources) {
      expect(text, file).not.toMatch(/repeat:\s*Infinity|repeatType|animate-(spin|pulse|bounce|ping)|requestAnimationFrame|<canvas|WebGL|<img|url\(http/);
    }
  });

  it("keeps every hover motion removable under reduced motion", () => {
    const recent = sources.find((s) => s.file === "RecentCourses.tsx")!.text;
    expect(recent).toContain("hover:-translate-y-0.5");
    expect(recent).toContain("motion-reduce:hover:translate-y-0");
  });

  it("separates hero text and artwork into their own grid columns (no overlapping max-width trick)", () => {
    const hero = sources.find((s) => s.file === "DashboardHero.tsx")!.text;
    expect(hero).toContain("lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]");
    expect(hero).not.toMatch(/max-w-\[52%\]|absolute inset-y-0 right-0/);
    expect(hero).toMatch(/hidden[^"]*lg:block/);
  });

  it("uses the shared responsive grid for the overview and recent cards", () => {
    for (const file of ["OverviewCards.tsx", "RecentCourses.tsx"]) {
      const text = sources.find((s) => s.file === file)!.text;
      expect(text, file).toContain("RESPONSIVE_CARD_GRID");
      expect(text, file).not.toMatch(/grid-cols-[1-9]|md:grid-cols|sm:grid-cols|lg:grid-cols/);
    }
  });
});
