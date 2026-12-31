import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CourseSummary } from "@ai-course-builder/shared";
import { jsonResponse, LocationProbe, makeClient, renderWithApp, USER } from "../../tests/shellHelpers";
import { CourseLibraryPage } from "./CourseLibraryPage";

/** The stub of the test in flight: any request it did not expect fails the test in `afterEach`. */
let activeApi: { unexpected: string[] } | null = null;

afterEach(() => {
  const unexpected = activeApi?.unexpected ?? [];
  activeApi = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(unexpected, "requests to endpoints the Course Library must not call").toEqual([]);
});

const day = (n: number) => `2026-03-${String(n).padStart(2, "0")}T00:00:00.000Z`;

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
    createdAt: day(1),
    updatedAt: day(5),
    ...over,
  };
}

const ALPHA = course("c-alpha", {
  title: "Alpha Basics",
  status: "in_progress",
  description: "About alpha",
  intakeCompletedAt: day(2),
  updatedAt: day(9),
});
const BETA = course("c-beta", { title: "Beta Draft", status: "draft", updatedAt: day(8) });
const GAMMA = course("c-gamma", { title: "Gamma Done", status: "completed", updatedAt: day(7) });
const OLD = course("c-old", { title: "Old Archive", status: "archived", updatedAt: day(6) });
const ALL = [ALPHA, BETA, GAMMA, OLD];

type Result = CourseSummary[] | "error" | "hold" | "pending";
type Respond = (params: URLSearchParams) => Result;

/** A server-like answer: filters by status and by case-insensitive title "contains", exactly as the backend does. */
function serverLike(all: CourseSummary[]): Respond {
  return (params) =>
    all.filter(
      (c) =>
        (!params.get("status") || c.status === params.get("status")) &&
        (!params.get("search") || c.title.toLowerCase().includes(params.get("search")!.toLowerCase())),
    );
}

const coursesResponse = (value: CourseSummary[] | "error") =>
  value === "error" ? jsonResponse({ error: { message: "internal course detail" } }, 500) : jsonResponse({ courses: value });

/**
 * Stubs `fetch` with EXACT endpoint matching: only the identity read and `GET /api/courses` are expected.
 * Anything else is recorded in `unexpected`, answered 404 and fails the test in `afterEach`. "hold" parks a
 * request until `release`; "pending" never answers.
 */
function stubLibraryApi(initial: Respond) {
  const api = {
    respond: initial,
    calls: [] as URL[],
    unexpected: [] as string[],
    held: [] as Array<(response: Response) => void>,
    release(value: CourseSummary[] | "error"): void {
      for (const resolveHeld of api.held.splice(0)) resolveHeld(coursesResponse(value));
    },
    /** Answers ONE held request by its position in arrival order (0 = the first request that was held). */
    releaseAt(index: number, value: CourseSummary[] | "error"): void {
      const resolveHeld = api.held[index];
      if (!resolveHeld) throw new Error(`no held request at index ${index}`);
      resolveHeld(coursesResponse(value));
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/api/identity/me") return jsonResponse({ user: USER });
      if (method === "GET" && url.pathname === "/api/courses") {
        api.calls.push(url);
        const result = api.respond(url.searchParams);
        if (result === "pending") return new Promise<Response>(() => {});
        if (result === "hold") return new Promise<Response>((resolveHeld) => api.held.push(resolveHeld));
        return coursesResponse(result);
      }
      api.unexpected.push(`${method} ${url.pathname}${url.search}`);
      return jsonResponse({ error: { message: "unexpected request" } }, 404);
    }),
  );
  activeApi = api;
  return api;
}

function renderLibrary(respond: Respond | CourseSummary[] = ALL, client = makeClient(), strict = false) {
  const api = stubLibraryApi(Array.isArray(respond) ? serverLike(respond) : respond);
  const utils = renderWithApp(
    <Routes>
      <Route
        path="*"
        element={
          <>
            <CourseLibraryPage />
            <LocationProbe />
          </>
        }
      />
    </Routes>,
    { route: "/app/courses", client, strict },
  );
  // Merge into the stub object itself so tests can reassign `api.respond` and have the stub see it.
  return Object.assign(api, utils);
}

const queryStrings = (calls: URL[]) => calls.map((url) => url.search);
const searchBox = () => screen.getByRole("textbox", { name: "Search courses" }) as HTMLInputElement;
const sortBox = () => screen.getByRole("combobox", { name: "Sort by" }) as HTMLSelectElement;
const chip = (name: string) => screen.getByRole("button", { name });
const cardLink = (title: string) => screen.getByRole("link", { name: new RegExp(`^${title}, `) });

/** Runs `run` under fake timers (needed for the 250 ms debounce) and always restores real timers afterwards. */
async function withFakeTimers(run: (advance: (ms: number) => Promise<void>) => Promise<void>) {
  vi.useFakeTimers();
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  try {
    await run(advance);
    await advance(50); // let TanStack's queued notifications run before the real timers come back
  } finally {
    vi.useRealTimers();
  }
}

describe("Course Library: page structure", () => {
  it("has one h1, a description, one create action and a logical heading hierarchy", async () => {
    renderLibrary();
    const heading = await screen.findByRole("heading", { level: 1, name: "Course Library" });
    expect(screen.getAllByRole("heading", { level: 1 })).toEqual([heading]);
    expect(screen.getByText("Every course you've started, in one place.")).toBeInTheDocument();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    const levels = screen.getAllByRole("heading").map((h) => Number(h.tagName.slice(1)));
    expect(levels[0]).toBe(1);
    levels.forEach((level, index) => {
      if (index > 0) expect(level).toBeLessThanOrEqual(levels[index - 1]! + 1);
    });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Courses"]);
    expect(screen.getAllByRole("link", { name: /create new course/i })).toHaveLength(1);
  });

  it("links the create action to the existing creation route", async () => {
    renderLibrary();
    const create = await screen.findByRole("link", { name: "Create new course" });
    expect(create).toHaveAttribute("href", "/app/courses/new");
    fireEvent.click(create);
    expect(screen.getByTestId("location")).toHaveTextContent("/app/courses/new");
  });

  it("names the search, sort and filter controls", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(screen.getByRole("search", { name: "Search courses" })).toBeInTheDocument();
    expect(searchBox()).toHaveAttribute("placeholder", "Search by title");
    expect(sortBox()).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Filter by status" })).toBeInTheDocument();
  });
});

describe("Course Library: course cards", () => {
  it("renders real course data and navigates to the existing detail route", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    const link = cardLink("Alpha Basics");
    expect(link).toHaveAttribute("href", "/app/courses/c-alpha");
    expect(within(link).getByText("In progress")).toBeInTheDocument();
    expect(within(link).getByText("About alpha")).toBeInTheDocument();
    expect(within(link).getByText("Intake complete")).toBeInTheDocument();
    expect(within(link).getByText(`Updated ${new Date(day(9)).toLocaleDateString()}`)).toBeInTheDocument();
    expect(within(link).getByText("Open course")).toBeInTheDocument();
    fireEvent.click(link);
    expect(screen.getByTestId("location")).toHaveTextContent("/app/courses/c-alpha");
  });

  it("never exposes raw course ids and keeps every card a single link with no nested controls", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(document.body.textContent).not.toMatch(/c-alpha|c-beta|c-gamma|c-old/);
    for (const link of screen.getAllByRole("link", { name: /, (Draft|In progress|Completed|Archived),/ })) {
      expect(link.getAttribute("aria-label")).not.toMatch(/c-alpha|c-beta|c-gamma|c-old/);
      expect(link.querySelector("a, button, input, select, textarea")).toBeNull();
    }
    expect(within(screen.getByRole("list")).getAllByRole("link")).toHaveLength(ALL.length);
  });

  it("keeps decorative covers hidden, non-interactive and stable between renders", async () => {
    const { unmount } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    const covers = screen.getAllByTestId("course-cover");
    expect(covers).toHaveLength(ALL.length);
    covers.forEach((cover) => {
      expect(cover).toHaveAttribute("aria-hidden", "true");
      expect(cover.querySelectorAll("a, button, input, select, textarea, [tabindex]")).toHaveLength(0);
    });
    const before = covers.map((cover) => cover.getAttribute("data-cover"));
    unmount();
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(screen.getAllByTestId("course-cover").map((cover) => cover.getAttribute("data-cover"))).toEqual(before);
  });

  it("shows a very long unbroken title in full and tolerates missing optional fields", async () => {
    const title = "Supercalifragilistic".repeat(12);
    renderLibrary([course("long", { title, description: null, updatedAt: "not a date" })]);
    const heading = await screen.findByRole("heading", { level: 3, name: title });
    expect(heading.textContent).toBe(title);
    expect(document.querySelector(".line-clamp-2")).toBeNull();
    expect(screen.queryByText(/^Updated /)).not.toBeInTheDocument();
    expect(screen.getByText("Intake not completed")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/undefined|null|Invalid Date/);
  });

  it("gives same-titled courses distinct accessible names from their real metadata", async () => {
    renderLibrary([
      course("t1", { title: "Twin", status: "draft", updatedAt: day(5) }),
      course("t2", { title: "Twin", status: "completed", updatedAt: day(4) }),
    ]);
    await screen.findAllByRole("heading", { level: 3, name: "Twin" });
    const names = within(screen.getByRole("list")).getAllByRole("link").map((a) => a.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(2);
  });

  it("shows archived courses under All with their status, and still links them to the detail route", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Old Archive" });
    const link = cardLink("Old Archive");
    expect(within(link).getByText("Archived")).toBeInTheDocument();
    expect(link).toHaveAttribute("href", "/app/courses/c-old");
    expect(link.querySelector("[data-testid=course-cover]")).toHaveClass("opacity-60");
  });

  it("also shows the created date, and only then, when sorted by date created", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(screen.queryByText(/^Created /)).not.toBeInTheDocument();
    fireEvent.change(sortBox(), { target: { value: "createdAt" } });
    expect((await screen.findAllByText(`Created ${new Date(day(1)).toLocaleDateString()}`)).length).toBe(ALL.length);
    expect(screen.getAllByText(/^Updated /)).toHaveLength(ALL.length);
  });
});

describe("Course Library: status filters and sorting", () => {
  it("requests the default list: newest first, no status, no search", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(queryStrings(calls)).toEqual(["?sort=updatedAt&order=desc"]);
  });

  it("offers exactly All plus the four supported statuses, with an accessible selected state, All by default", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    const group = screen.getByRole("group", { name: "Filter by status" });
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["All", "Draft", "In progress", "Completed", "Archived"]);
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false", "false", "false", "false"]);
  });

  it.each([
    ["Draft", "draft"],
    ["In progress", "in_progress"],
    ["Completed", "completed"],
    ["Archived", "archived"],
  ])("the %s filter asks the server for status=%s and becomes the only pressed filter", async (label, value) => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    fireEvent.click(chip(label));
    await waitFor(() => expect(queryStrings(calls)).toContain(`?status=${value}&sort=updatedAt&order=desc`));
    expect(chip(label)).toHaveAttribute("aria-pressed", "true");
    expect(chip("All")).toHaveAttribute("aria-pressed", "false");
    expect(within(screen.getByRole("group", { name: "Filter by status" })).getAllByRole("button").filter((b) => b.getAttribute("aria-pressed") === "true")).toHaveLength(1);
  });

  it("returns to the unfiltered request (archived included) when All is chosen again", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    fireEvent.click(chip("Draft"));
    await screen.findByRole("heading", { level: 3, name: "Beta Draft" });
    expect(screen.queryByRole("heading", { name: "Old Archive" })).not.toBeInTheDocument();
    fireEvent.click(chip("All"));
    expect(await screen.findByRole("heading", { level: 3, name: "Old Archive" })).toBeInTheDocument();
    expect(queryStrings(calls).every((query) => !query.includes("archived"))).toBe(true);
  });

  it("offers exactly the three supported sort fields and requests the chosen one, newest first", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(within(sortBox()).getAllByRole("option").map((o) => [o.getAttribute("value"), o.textContent])).toEqual([
      ["updatedAt", "Last updated"],
      ["createdAt", "Date created"],
      ["title", "Title (Z to A)"],
    ]);
    expect(sortBox().value).toBe("updatedAt");
    fireEvent.change(sortBox(), { target: { value: "title" } });
    await waitFor(() => expect(queryStrings(calls)).toContain("?sort=title&order=desc"));
  });

  it("keeps the status and sort selections when the other control changes", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    fireEvent.click(chip("Completed"));
    fireEvent.change(sortBox(), { target: { value: "createdAt" } });
    await waitFor(() => expect(queryStrings(calls)).toContain("?status=completed&sort=createdAt&order=desc"));
    expect(chip("Completed")).toHaveAttribute("aria-pressed", "true");
    expect(sortBox().value).toBe("createdAt");
  });
});

describe("Course Library: debounced search", () => {
  it("reflects typing at once but asks the server only after 250 ms of quiet", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "ga" } });
      expect(searchBox().value).toBe("ga");
      await advance(249);
      expect(calls).toHaveLength(1);
      await advance(1);
      expect(queryStrings(calls)).toEqual(["?sort=updatedAt&order=desc", "?search=ga&sort=updatedAt&order=desc"]);
    });
    expect(await screen.findByRole("heading", { level: 3, name: "Gamma Done" })).toBeInTheDocument();
  });

  it("sends only the final text after rapid typing, restarting the timer on every keystroke", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "a" } });
      await advance(100);
      fireEvent.change(searchBox(), { target: { value: "al" } });
      await advance(100);
      fireEvent.change(searchBox(), { target: { value: "alp" } });
      await advance(249);
      expect(calls).toHaveLength(1);
      await advance(1);
      expect(queryStrings(calls)).toEqual(["?sort=updatedAt&order=desc", "?search=alp&sort=updatedAt&order=desc"]);
    });
  });

  it("issues no request when the text is typed back to what is already applied", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "x" } });
      await advance(100);
      fireEvent.change(searchBox(), { target: { value: "" } });
      await advance(1000);
      expect(calls).toHaveLength(1);
    });
  });

  it("clears the search at once (no debounce wait), keeping the chosen status and sort", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    fireEvent.click(chip("In progress"));
    fireEvent.change(sortBox(), { target: { value: "title" } });
    await waitFor(() => expect(queryStrings(calls)).toContain("?status=in_progress&sort=title&order=desc"));
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "alp" } });
      await advance(250);
      expect(queryStrings(calls).at(-1)).toBe("?status=in_progress&search=alp&sort=title&order=desc");
      const before = calls.length;
      fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
      expect(searchBox().value).toBe("");
      expect(calls.length).toBe(before + 1);
      expect(queryStrings(calls).at(-1)).toBe("?status=in_progress&sort=title&order=desc");
    });
    expect(chip("In progress")).toHaveAttribute("aria-pressed", "true");
    expect(sortBox().value).toBe("title");
  });

  it.each([
    ["mouse", false],
    ["keyboard", true],
  ])(
    "returns focus to the search field when Clear is activated by %s, emptying it without waiting for the debounce",
    async (_device, focusFirst) => {
      const { calls } = renderLibrary();
      await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
      await withFakeTimers(async (advance) => {
        fireEvent.change(searchBox(), { target: { value: "alp" } });
        await advance(250);
        expect(searchBox().value).toBe("alp");
        const before = calls.length;
        const clear = screen.getByRole("button", { name: "Clear search" });
        if (focusFirst) {
          // Keyboard users reach the button by focus, then press Enter/Space, which a native <button> turns into a
          // click. jsdom does not synthesise that click from key events, so the click is dispatched directly on the
          // focused button: the same event, through the real button and the real handler.
          clear.focus();
          expect(clear).toHaveFocus();
          act(() => {
            clear.click();
          });
        } else {
          fireEvent.mouseDown(clear);
          fireEvent.click(clear);
        }
        expect(searchBox().value).toBe("");
        expect(searchBox()).toHaveFocus();
        expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
        expect(calls).toHaveLength(before + 1);
        expect(queryStrings(calls).at(-1)).toBe("?sort=updatedAt&order=desc");
        await advance(1000);
        expect(calls).toHaveLength(before + 1);
      });
    },
  );

  it("shows the clear control only while there is text", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
    fireEvent.change(searchBox(), { target: { value: "a" } });
    expect(screen.getByRole("button", { name: "Clear search" })).toBeInTheDocument();
  });

  it("cancels a pending debounce on unmount (no late request)", async () => {
    const { calls, unmount } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "late" } });
      unmount();
      await advance(1000);
      expect(calls).toHaveLength(1);
    });
  });

  it("shows exactly what the server returns, with no client-side filtering of its own", async () => {
    renderLibrary((params) => (params.get("search") ? [BETA] : ALL));
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "zzz-not-in-any-title" } });
      await advance(250);
    });
    expect(await screen.findByRole("heading", { level: 3, name: "Beta Draft" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Alpha Basics" })).not.toBeInTheDocument();
  });
});

describe("Course Library: stale responses and React StrictMode", () => {
  const FIRST = course("c-first", { title: "First Result" });
  const SECOND = course("c-second", { title: "Second Result" });

  it("keeps the newer search's results when an older search's response arrives last", async () => {
    // `useCourseList`'s queryFn ignores the abort signal and apiFetch passes none to fetch, so when the observer
    // moves to the newer key the older request is NOT aborted: it still completes, but into its own cache entry.
    const api = renderLibrary((params) => (params.get("search") ? "hold" : ALL));
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "first" } });
      await advance(250);
      expect(queryStrings(api.calls).at(-1)).toBe("?search=first&sort=updatedAt&order=desc");
      expect(api.held).toHaveLength(1);

      fireEvent.change(searchBox(), { target: { value: "second" } });
      await advance(250);
      expect(queryStrings(api.calls).at(-1)).toBe("?search=second&sort=updatedAt&order=desc");
      expect(api.held).toHaveLength(2);

      api.releaseAt(1, [SECOND]); // the NEWER search answers first
      await advance(10);
      expect(screen.getByRole("heading", { level: 3, name: "Second Result" })).toBeInTheDocument();

      api.releaseAt(0, [FIRST]); // the OLDER search answers afterwards
      await advance(10);
      expect(screen.getByRole("heading", { level: 3, name: "Second Result" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "First Result" })).not.toBeInTheDocument();
      expect(within(screen.getByRole("list")).getAllByRole("link")).toHaveLength(1);
    });
    expect(api.calls).toHaveLength(3);
    // The late answer was not discarded, only isolated: it landed in the older search's own cache entry.
    const older = api.client.getQueryCache().find({ queryKey: ["courses", { search: "first", sort: "updatedAt", order: "desc" }] });
    expect(older?.state.data).toEqual({ courses: [FIRST] });
  });

  it("starts one list request on mount under StrictMode (the remount joins the in-flight request)", async () => {
    const api = renderLibrary(ALL, makeClient(), true);
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(queryStrings(api.calls)).toEqual(["?sort=updatedAt&order=desc"]);
  });

  it("debounces rapid typing to the final text only, under StrictMode", async () => {
    const api = renderLibrary(ALL, makeClient(), true);
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "g" } });
      await advance(100);
      fireEvent.change(searchBox(), { target: { value: "ga" } });
      await advance(100);
      fireEvent.change(searchBox(), { target: { value: "gam" } });
      await advance(249);
      expect(api.calls).toHaveLength(1);
      await advance(1);
      expect(queryStrings(api.calls)).toEqual(["?sort=updatedAt&order=desc", "?search=gam&sort=updatedAt&order=desc"]);
    });
    expect(await screen.findByRole("heading", { level: 3, name: "Gamma Done" })).toBeInTheDocument();
  });

  it("cancels a pending debounce on unmount under StrictMode (no late request)", async () => {
    const api = renderLibrary(ALL, makeClient(), true);
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "late" } });
      api.unmount();
      await advance(1000);
      expect(api.calls).toHaveLength(1);
    });
  });
});

describe("Course Library: request and cache contract", () => {
  it("reads only the list endpoint, once, with no per-course request and no configured polling", async () => {
    const { calls, client } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    expect(calls).toHaveLength(1);
    const queries = client.getQueryCache().findAll({ queryKey: ["courses"] });
    expect(queries).toHaveLength(1);
    for (const observer of queries[0]!.observers) {
      expect(observer.options.refetchInterval).toBeFalsy();
      expect(observer.options.refetchIntervalInBackground).toBeFalsy();
    }
    await withFakeTimers(async (advance) => {
      await advance(10 * 60_000);
    });
    expect(calls).toHaveLength(1);
  });

  it("uses the existing cache key family with the list parameters, and no new family", async () => {
    const { client } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    const keys = client.getQueryCache().getAll().map((query) => query.queryKey);
    expect(new Set(keys.map((key) => String(key[0])))).toEqual(new Set(["auth", "courses"]));
    const listKey = keys.find((key) => key[0] === "courses")!;
    expect(listKey).toEqual(["courses", { sort: "updatedAt", order: "desc" }]);
  });

  it("shows a previously loaded filter combination from cache at once when it is selected again", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    fireEvent.click(chip("Draft"));
    await screen.findByRole("heading", { level: 3, name: "Beta Draft" });
    fireEvent.click(chip("All"));
    expect(screen.getByRole("heading", { level: 3, name: "Alpha Basics" })).toBeInTheDocument();
  });
});

describe("Course Library: loading, empty and no-result states", () => {
  it("shows decorative skeletons and one loading announcement while the first request is in flight", async () => {
    const { release } = renderLibrary(() => "hold");
    const status = await screen.findByText("Loading courses…");
    expect(status).toHaveAttribute("role", "status");
    expect(status).not.toHaveAttribute("aria-busy");
    expect(screen.getAllByRole("status")).toEqual([status]);
    const skeleton = document.querySelector('[data-state="loading"]');
    expect(skeleton).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText("No courses yet")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    release(ALL);
    expect(await screen.findByText("4 courses shown")).toBeInTheDocument();
    expect(document.querySelector('[data-state="loading"]')).toBeNull();
  });

  it("shows a genuinely empty library with a single create action that replaces the header's", async () => {
    renderLibrary([]);
    expect(await screen.findByRole("heading", { level: 3, name: "No courses yet" })).toBeInTheDocument();
    const create = screen.getAllByRole("link", { name: /create new course/i });
    expect(create).toHaveLength(1);
    expect(create[0]).toHaveAttribute("href", "/app/courses/new");
    expect(screen.queryByText("No courses match your filters")).not.toBeInTheDocument();
  });

  it("shows a no-results state for a search the server answered with nothing, with the header create action kept", async () => {
    renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "nothing-matches" } });
      await advance(250);
    });
    expect(await screen.findByRole("heading", { level: 3, name: "No courses match your filters" })).toBeInTheDocument();
    expect(screen.queryByText("No courses yet")).not.toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /create new course/i })).toHaveLength(1);
  });

  it("shows the no-results state for a status with no courses", async () => {
    renderLibrary([ALPHA]);
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    fireEvent.click(chip("Archived"));
    expect(await screen.findByRole("heading", { level: 3, name: "No courses match your filters" })).toBeInTheDocument();
  });

  it("resets only search and status from the no-results state, leaving the sort alone", async () => {
    const { calls } = renderLibrary();
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    fireEvent.change(sortBox(), { target: { value: "title" } });
    fireEvent.click(chip("Archived"));
    await withFakeTimers(async (advance) => {
      fireEvent.change(searchBox(), { target: { value: "nothing-matches" } });
      await advance(250);
    });
    fireEvent.click(await screen.findByRole("button", { name: "Clear search and filters" }));
    expect(searchBox().value).toBe("");
    expect(chip("All")).toHaveAttribute("aria-pressed", "true");
    expect(sortBox().value).toBe("title");
    await waitFor(() => expect(queryStrings(calls).at(-1)).toBe("?sort=title&order=desc"));
    expect(await screen.findByRole("heading", { level: 3, name: "Alpha Basics" })).toBeInTheDocument();
  });
});

describe("Course Library: failed first load keeps the error view mounted", () => {
  const retryName = "Try again to load your courses";

  it("never shows an empty library for a failed request, nor the server's detail", async () => {
    renderLibrary(() => "error");
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", { level: 3, name: "We couldn't load your courses" })).toBeInTheDocument();
    expect(screen.queryByText("No courses yet")).not.toBeInTheDocument();
    expect(screen.queryByText("No courses match your filters")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/internal course detail|500/);
  });

  it("keeps the same focused Retry button mounted while pending, ignores repeats, then recovers", async () => {
    const api = renderLibrary(() => "error");
    const alert = await screen.findByRole("alert");
    const button = within(alert).getByRole("button", { name: retryName });
    button.focus();
    expect(button).toHaveFocus();
    expect(api.calls).toHaveLength(1);

    api.respond = () => "hold";
    fireEvent.click(button);
    const pending = await within(screen.getByRole("alert")).findByRole("button", { name: "Trying again… loading your courses" });
    expect(pending).toBe(button);
    expect(pending).toHaveAttribute("aria-busy", "true");
    expect(pending).toHaveTextContent("Trying again…");
    expect(pending).toHaveFocus();
    expect(screen.getByRole("alert")).toBe(alert);
    expect(document.querySelector('[data-state="loading"]')).toBeNull();
    await waitFor(() => expect(api.calls).toHaveLength(2));

    fireEvent.click(pending);
    fireEvent.click(pending);
    await act(async () => {});
    expect(api.calls).toHaveLength(2);
    expect(pending).toHaveFocus();

    api.release(ALL);
    expect(await screen.findByRole("heading", { level: 3, name: "Alpha Basics" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api.calls).toHaveLength(2);
  });

  it("keeps the error view after a failed retry, and a later retry can still succeed (including an empty library)", async () => {
    const api = renderLibrary(() => "error");
    const alert = await screen.findByRole("alert");
    const button = within(alert).getByRole("button", { name: retryName });

    api.respond = () => "hold";
    fireEvent.click(button);
    await screen.findByRole("button", { name: "Trying again… loading your courses" });
    api.release("error");
    const idle = await screen.findByRole("button", { name: retryName });
    expect(idle).toBe(button);
    expect(screen.getByRole("alert")).toBe(alert);
    expect(screen.queryByText("No courses yet")).not.toBeInTheDocument();

    api.respond = () => [];
    fireEvent.click(idle);
    expect(await screen.findByRole("heading", { level: 3, name: "No courses yet" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api.calls).toHaveLength(3);
  });

  it("does not carry one query's failure over to a different filter, and recovers when going back", async () => {
    const api = renderLibrary((params) => (params.get("status") === "draft" ? "hold" : "error"));
    await screen.findByRole("alert");
    fireEvent.click(chip("Draft"));
    await waitFor(() => expect(document.querySelector('[data-state="loading"]')).not.toBeNull());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    api.release([BETA]);
    expect(await screen.findByRole("heading", { level: 3, name: "Beta Draft" })).toBeInTheDocument();
    fireEvent.click(chip("All"));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("Course Library: refresh failure with cached courses", () => {
  async function cachedThenFailing() {
    const api = renderLibrary(ALL);
    await screen.findByRole("heading", { level: 3, name: "Alpha Basics" });
    api.respond = () => "error";
    await act(async () => {
      await api.client.refetchQueries({ queryKey: ["courses"] });
    });
    await screen.findByText("Your courses may be out of date: the latest refresh failed.");
    return api;
  }

  it("keeps the cached courses and warns, instead of showing an error or an empty state", async () => {
    await cachedThenFailing();
    expect(screen.getByRole("heading", { level: 3, name: "Alpha Basics" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("No courses yet")).not.toBeInTheDocument();
  });

  it("keeps data and focus while the warning's Retry is pending, then clears the warning on success", async () => {
    const api = await cachedThenFailing();
    const retry = screen.getByRole("button", { name: "Retry refreshing courses" });
    retry.focus();
    const before = api.calls.length;
    api.respond = () => "hold";
    fireEvent.click(retry);
    const pending = await screen.findByRole("button", { name: "Retrying… course refresh" });
    expect(pending).toBe(retry);
    expect(pending).toHaveFocus();
    expect(screen.getByRole("heading", { level: 3, name: "Alpha Basics" })).toBeInTheDocument();
    expect(screen.getByText(/may be out of date/)).toBeInTheDocument();
    await waitFor(() => expect(api.calls).toHaveLength(before + 1));
    api.release([ALPHA, BETA]);
    await waitFor(() => expect(screen.queryByText(/may be out of date/)).not.toBeInTheDocument());
    expect(screen.queryByRole("heading", { name: "Gamma Done" })).not.toBeInTheDocument();
  });

  it("two synchronous Retry activations before the pending render start one request and do not restart it", async () => {
    const api = await cachedThenFailing();
    const retry = screen.getByRole("button", { name: "Retry refreshing courses" });
    const before = api.calls.length;
    api.respond = () => "hold";
    // fireEvent runs inside act() but TanStack notifies React from a later timer task, so neither activation sees
    // the pending render: both pass the rendered `isFetching` guard and the Button's (not yet set) loading state.
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retry).not.toHaveAttribute("aria-busy");
    expect(await screen.findByRole("button", { name: "Retrying… course refresh" })).toBe(retry);
    await act(async () => {});
    expect(api.calls).toHaveLength(before + 1);
    api.release(ALL);
    await waitFor(() => expect(screen.queryByText(/may be out of date/)).not.toBeInTheDocument());
    expect(api.calls).toHaveLength(before + 1);
  });
});

describe("Course Library: implementation constraints (source checks; real layout needs a browser)", () => {
  const files = [
    ...readdirSync(resolve(__dirname, "../components/library"))
      .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."))
      .map((file) => resolve(__dirname, "../components/library", file)),
    resolve(__dirname, "CourseLibraryPage.tsx"),
  ].map((file) => ({ file: file.split(/[\\/]/).pop()!, text: readFileSync(file, "utf8") }));

  it("adds no continuous animation, canvas, WebGL, external image or animation library", () => {
    for (const { file, text } of files) {
      expect(text, file).not.toMatch(/motion\/react|framer-motion|repeat:\s*Infinity|animate-(spin|pulse|bounce|ping)|requestAnimationFrame|<canvas|WebGL|<img|url\(http/);
    }
  });

  it("does not depend on the Dashboard implementation or on the shared CourseCard", () => {
    for (const { file, text } of files) {
      expect(text, file).not.toMatch(/components\/dashboard|components\/CourseCard|from "\.\.\/dashboard/);
    }
  });

  it("keeps every hover motion removable under reduced motion", () => {
    const card = files.find((f) => f.file === "LibraryCourseCard.tsx")!.text;
    expect(card).toContain("hover:-translate-y-0.5");
    expect(card).toContain("motion-reduce:hover:translate-y-0");
    expect(card).toContain("motion-reduce:transition-none");
  });

  it("uses the library's own content-width grid for the results and the skeleton", () => {
    expect(files.find((f) => f.file === "CourseLibraryPage.tsx")!.text).toContain("LIBRARY_CARD_GRID");
    expect(files.find((f) => f.file === "LibraryStates.tsx")!.text).toContain("LIBRARY_CARD_GRID");
  });
});
