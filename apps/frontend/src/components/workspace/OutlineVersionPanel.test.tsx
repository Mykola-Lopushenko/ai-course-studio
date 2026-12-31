import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutlineVersionPanel } from "./OutlineVersionPanel";

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <OutlineVersionPanel courseId="course-1" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const now = new Date().toISOString();

function lessonFixture(title = "Lesson One") {
  return {
    id: "l1",
    moduleId: "m1",
    order: 1,
    title,
    objective: null,
    duration: null,
    reviewStatus: "pending" as const,
    topics: [],
  };
}

function moduleFixture(title = "Module One") {
  return {
    id: "m1",
    outlineVersionId: "v1",
    order: 1,
    title,
    objective: null,
    duration: null,
    reviewStatus: "pending" as const,
    lessons: [lessonFixture()],
  };
}

function versionFixture(moduleTitle = "Module One") {
  return {
    id: "v1",
    courseId: "course-1",
    version: 1,
    canonicalBriefVersionId: "brief-1",
    researchRunId: null,
    strategyVersionId: null,
    title: "Course outline",
    summary: null,
    status: "approved" as const,
    totalDuration: null,
    createdAt: now,
    modules: [moduleFixture(moduleTitle)],
  };
}

function jsonResponse(body: unknown, status = 200) {
  return { ok: true, status, json: async () => body } as Response;
}

describe("OutlineVersionPanel - manual edits never go through the generation/credit pipeline", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("autosaves a module title edit via the outline PATCH endpoint, without ever calling /quotes or /jobs", async () => {
    let currentTitle = "Module One";
    const quotesOrJobsCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/quotes") || url.includes("/jobs")) {
          quotesOrJobsCalls.push(`${method} ${url}`);
          return jsonResponse({});
        }
        if (url.includes("/outline-versions/current")) {
          return jsonResponse({ outline: versionFixture(currentTitle) });
        }
        if (url.includes("/quality-warnings")) {
          return jsonResponse({ warnings: [] });
        }
        if (url.endsWith("/outline-versions") || /\/outline-versions(\?|$)/.test(url)) {
          return jsonResponse({ versions: [versionFixture(currentTitle)] });
        }
        if (url.includes("/outline/modules/m1") && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (typeof body.title === "string") currentTitle = body.title;
          return jsonResponse({ version: versionFixture(currentTitle) });
        }
        return jsonResponse({});
      }),
    );

    renderPanel();

    // Module title/objective/duration are read-first by default now; enter
    // the module's edit mode to reach the same existing title Input/autosave
    // this test is exercising.
    fireEvent.click(await screen.findByRole("button", { name: /edit module/i }));

    const titleInput = screen.getByLabelText("Module title");
    expect(titleInput).toHaveValue("Module One");

    fireEvent.change(titleInput, { target: { value: "Module One Edited" } });

    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument(), { timeout: 3000 });

    // The only network calls this edit made were the PATCH + its refetches -
    // never the generation-quote/job pipeline (decision 5).
    expect(quotesOrJobsCalls).toHaveLength(0);
  });
});

describe("OutlineVersionPanel - targeted regeneration shows a backend-provided quote and balance before starting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requests a quote on opening the regenerate dialog, displays the backend's estimatedCredits and availableCredits verbatim, and only starts a job on explicit confirm", async () => {
    let jobCreated = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/outline-versions/current")) {
          return jsonResponse({ outline: versionFixture() });
        }
        if (url.includes("/quality-warnings")) {
          return jsonResponse({ warnings: [] });
        }
        if (url.includes("/billing/balance")) {
          return jsonResponse({ balance: { availableCredits: 37, reservedCredits: 0, updatedAt: now } });
        }
        if (url.includes("/generation/courses/course-1/quotes") && method === "POST") {
          return jsonResponse({
            quote: {
              id: "quote-1",
              workspaceId: "w1",
              courseId: "course-1",
              stage: "outline_module",
              estimatedCredits: 100,
              costDriversJson: {},
              expiresAt: now,
              createdAt: now,
            },
          });
        }
        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
          jobCreated = true;
          return jsonResponse({
            job: {
              id: "job-1",
              courseId: "course-1",
              userId: "u1",
              stage: "outline_module",
              status: "queued",
              quoteId: "quote-1",
              idempotencyKey: "k1",
              attempt: 1,
              errorCode: null,
              errorMessage: null,
              startedAt: null,
              completedAt: null,
              createdAt: now,
            },
          });
        }
        if (url.includes("/generation/jobs/job-1")) {
          return jsonResponse({
            job: {
              id: "job-1",
              courseId: "course-1",
              userId: "u1",
              stage: "outline_module",
              status: "queued",
              quoteId: "quote-1",
              idempotencyKey: "k1",
              attempt: 1,
              errorCode: null,
              errorMessage: null,
              startedAt: null,
              completedAt: null,
              createdAt: now,
            },
          });
        }
        if (url.endsWith("/outline-versions")) {
          return jsonResponse({ versions: [versionFixture()] });
        }
        return jsonResponse({});
      }),
    );

    renderPanel();

    const regenerateButton = await screen.findByRole("button", { name: /regenerate module/i });
    fireEvent.click(regenerateButton);

    // Quote and balance come straight from the backend's own numbers - no
    // frontend-side price computation.
    await waitFor(() => expect(screen.getByText("100 credits")).toBeInTheDocument());
    expect(screen.getByText("37 credits")).toBeInTheDocument();

    // Design decision 10: the dialog must not imply the reserved ceiling
    // IS the final charge - it says "Estimated maximum" (not "Estimated
    // cost") and spells out that this amount is only what gets reserved,
    // the final charge may be lower, and unused credits are released.
    expect(screen.getByText("Estimated maximum")).toBeInTheDocument();
    expect(
      screen.getByText(/100 credits will be reserved\. The final charge may be lower/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/unused credits are released/i)).toBeInTheDocument();

    expect(jobCreated).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /confirm and regenerate/i }));

    await waitFor(() => expect(jobCreated).toBe(true));
  });
});


describe("OutlineVersionPanel - lessons use progressive disclosure (collapsed by default)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(warnings: Array<{ code: string; message: string; moduleId?: string | null; lessonId?: string | null }> = []) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/outline-versions/current")) {
          return jsonResponse({ outline: versionFixture() });
        }
        if (url.includes("/quality-warnings")) {
          return jsonResponse({ warnings });
        }
        if (url.endsWith("/outline-versions") || /\/outline-versions(\?|$)/.test(url)) {
          return jsonResponse({ versions: [versionFixture()] });
        }
        return jsonResponse({});
      }),
    );
  }

  it("renders a collapsed lesson showing only title, duration, and review status - no objective/topics/actions", async () => {
    stubFetch();
    renderPanel();

    // The module is expanded by default, so it renders its own
    // Mark reviewed/duration/review-status controls too - the lesson
    // region below is the one and only place we assert against, so those
    // identically-named module-level controls can never produce a false
    // pass here.
    await screen.findByRole("heading", { name: "Module One" });
    const lesson = within(await screen.findByRole("region", { name: "Lesson: Lesson One" }));

    // The lesson is collapsed by default: its title shows as plain text,
    // not an editable input, and none of its expanded-only controls are
    // rendered.
    expect(lesson.getByText("Lesson One")).toBeInTheDocument();
    expect(lesson.queryByLabelText("Lesson title")).not.toBeInTheDocument();
    expect(lesson.queryByText("Topics")).not.toBeInTheDocument();
    expect(lesson.queryByPlaceholderText("Add a topic...")).not.toBeInTheDocument();
    expect(lesson.queryByRole("button", { name: /regenerate lesson/i })).not.toBeInTheDocument();
    expect(lesson.queryByRole("button", { name: /mark reviewed/i })).not.toBeInTheDocument();
    expect(lesson.queryByRole("button", { name: /delete lesson/i })).not.toBeInTheDocument();
    expect(lesson.queryByRole("button", { name: "More lesson actions" })).not.toBeInTheDocument();
    // The reorder arrows that used to sit in the lesson's header,
    // always visible, are gone entirely while collapsed (manual
    // browser-review follow-up: they were being mistaken for
    // navigation/expand controls).
    expect(lesson.queryByRole("button", { name: /move lesson up/i })).not.toBeInTheDocument();
    expect(lesson.queryByRole("button", { name: /move lesson down/i })).not.toBeInTheDocument();

    // Duration and review status are still visible while collapsed - the
    // module (expanded) shows its own "No duration set"/"Needs review"
    // text too, which is exactly why these are scoped to `lesson`.
    expect(lesson.getByText("No duration set")).toBeInTheDocument();
    expect(lesson.getByText("Needs review")).toBeInTheDocument();

    const expandButton = lesson.getByRole("button", { name: "Expand lesson" });
    expect(expandButton).toHaveAttribute("aria-expanded", "false");
  });

  it("expanding a lesson reveals its full editor (title input, topics, regenerate/review/delete)", async () => {
    stubFetch();
    renderPanel();

    await screen.findByRole("heading", { name: "Module One" });
    const lessonRegion = await screen.findByRole("region", { name: "Lesson: Lesson One" });
    const lesson = within(lessonRegion);

    const expandButton = lesson.getByRole("button", { name: "Expand lesson" });
    fireEvent.click(expandButton);

    expect(lesson.getByLabelText("Lesson title")).toHaveValue("Lesson One");
    expect(lesson.getByText("Topics")).toBeInTheDocument();
    expect(lesson.getByRole("button", { name: /regenerate lesson/i })).toBeInTheDocument();

    // Scoped to this lesson's own region, so the module's identically
    // labelled "Mark reviewed" button (it is expanded too) cannot cause a
    // false multiple-match failure here.
    expect(lesson.getByRole("button", { name: /mark reviewed/i })).toBeInTheDocument();

    const collapseButton = lesson.getByRole("button", { name: "Collapse lesson" });
    expect(collapseButton).toHaveAttribute("aria-expanded", "true");

    // Delete is a rarely-used destructive action, tucked behind the
    // compact overflow disclosure rather than shown as its own full
    // button. The module has its own "More module actions" toggle too,
    // so this is scoped to the lesson's region, not queried globally -
    // and the per-type accessible name ("More lesson actions") is what
    // actually keeps the two apart.
    expect(lesson.queryByRole("button", { name: /delete lesson/i })).not.toBeInTheDocument();
    fireEvent.click(lesson.getByRole("button", { name: "More lesson actions" }));
    expect(lesson.getByRole("button", { name: /delete lesson/i })).toBeInTheDocument();

    // This lesson is its module's only lesson, so it is simultaneously
    // first and last - neither Move action should appear.
    expect(lesson.queryByRole("button", { name: /move lesson up/i })).not.toBeInTheDocument();
    expect(lesson.queryByRole("button", { name: /move lesson down/i })).not.toBeInTheDocument();
  });
});

describe("OutlineVersionPanel - quality warnings collapse into a compact summary", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a one-line warning count instead of the full list, expanding it only on request", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/outline-versions/current")) {
          return jsonResponse({ outline: versionFixture() });
        }
        if (url.includes("/quality-warnings")) {
          return jsonResponse({
            warnings: [
              { code: "missing_topics", message: "Lesson One has no topics yet.", lessonId: "l1" },
              { code: "coverage_gap", message: "Module One has no lessons covering its objective." },
            ],
          });
        }
        if (url.endsWith("/outline-versions") || /\/outline-versions(\?|$)/.test(url)) {
          return jsonResponse({ versions: [versionFixture()] });
        }
        return jsonResponse({});
      }),
    );

    renderPanel();

    const summaryToggle = await screen.findByRole("button", { name: /2 quality warnings/i });
    expect(summaryToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Lesson One has no topics yet.")).not.toBeInTheDocument();

    fireEvent.click(summaryToggle);

    expect(summaryToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Lesson One has no topics yet.")).toBeInTheDocument();
    expect(screen.getByText("Module One has no lessons covering its objective.")).toBeInTheDocument();
  });
});


describe("OutlineVersionPanel - single-active-module navigation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeLesson(id: string, moduleId: string, order: number, title: string) {
    return {
      id,
      moduleId,
      order,
      title,
      objective: null,
      duration: null,
      reviewStatus: "pending" as const,
      topics: [],
    };
  }

  function makeModule(id: string, order: number, title: string, lessons: ReturnType<typeof makeLesson>[]) {
    return {
      id,
      outlineVersionId: "v1",
      order,
      title,
      objective: null,
      duration: null,
      reviewStatus: "pending" as const,
      lessons,
    };
  }

  function makeVersion(modules: ReturnType<typeof makeModule>[]) {
    return {
      id: "v1",
      courseId: "course-1",
      version: 1,
      canonicalBriefVersionId: "brief-1",
      researchRunId: null,
      strategyVersionId: null,
      title: "Course outline",
      summary: null,
      status: "approved" as const,
      totalDuration: null,
      createdAt: now,
      modules,
    };
  }

  function twoModulesFixture() {
    return [
      makeModule("m1", 1, "Module One", [
        makeLesson("l1", "m1", 1, "Lesson A"),
        makeLesson("l2", "m1", 2, "Lesson B"),
      ]),
      makeModule("m2", 2, "Module Two", [makeLesson("l3", "m2", 1, "Lesson C")]),
    ];
  }

  /**
   * `store.modules` is the fetch mock's single source of truth. The
   * reorder endpoint mutates it in place (mirroring what the real backend
   * does), so the very next refetch - triggered by the mutation's own
   * `onSuccess` invalidate, no extra plumbing needed - reflects the new
   * order without the test itself having to race that refetch.
   */
  function stubFetchForModules(store: { modules: ReturnType<typeof makeModule>[] }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/outline/modules/reorder") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { orderedIds: string[] };
          store.modules = body.orderedIds.map((id, idx) => {
            const existing = store.modules.find((m) => m.id === id);
            if (!existing) throw new Error(`reorder referenced unknown module id ${id}`);
            return { ...existing, order: idx + 1 };
          });
          return jsonResponse({ version: makeVersion(store.modules) });
        }
        if (url.includes("/outline-versions/current")) {
          return jsonResponse({ outline: makeVersion(store.modules) });
        }
        if (url.includes("/quality-warnings")) {
          return jsonResponse({ warnings: [] });
        }
        if (url.endsWith("/outline-versions") || /\/outline-versions(\?|$)/.test(url)) {
          return jsonResponse({ versions: [makeVersion(store.modules)] });
        }
        return jsonResponse({});
      }),
    );
  }

  it("selects Module 1 by default and shows only its content", async () => {
    stubFetchForModules({ modules: twoModulesFixture() });
    renderPanel();

    const tab1 = await screen.findByRole("tab", { name: "Module 1" });
    const tab2 = screen.getByRole("tab", { name: "Module 2" });
    expect(tab1).toHaveAttribute("aria-selected", "true");
    expect(tab2).toHaveAttribute("aria-selected", "false");

    // Module One's own editor is showing...
    expect(await screen.findByRole("heading", { name: "Module One" })).toBeInTheDocument();
    // ...and Module Two's is not rendered at all (not just hidden).
    expect(screen.queryByRole("region", { name: "Module: Module Two" })).not.toBeInTheDocument();
  });

  it("clicking Module 2 replaces Module 1's editor, and only one module editor is ever visible", async () => {
    stubFetchForModules({ modules: twoModulesFixture() });
    renderPanel();

    expect(await screen.findByRole("heading", { name: "Module One" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Module 2" }));

    expect(await screen.findByRole("heading", { name: "Module Two" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Module: Module One" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Module 2" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Module 1" })).toHaveAttribute("aria-selected", "false");

    // Exactly one module editor region exists at a time - proves
    // single-module rendering, not just that the right one is showing.
    expect(screen.getAllByRole("region", { name: /^Module: /i })).toHaveLength(1);
  });

  it("lessons within the active module are collapsed by default", async () => {
    stubFetchForModules({ modules: twoModulesFixture() });
    renderPanel();

    const lessonA = within(await screen.findByRole("region", { name: "Lesson: Lesson A" }));
    const lessonB = within(screen.getByRole("region", { name: "Lesson: Lesson B" }));

    expect(lessonA.queryByLabelText("Lesson title")).not.toBeInTheDocument();
    expect(lessonA.getByRole("button", { name: "Expand lesson" })).toHaveAttribute("aria-expanded", "false");
    expect(lessonB.queryByLabelText("Lesson title")).not.toBeInTheDocument();
    expect(lessonB.getByRole("button", { name: "Expand lesson" })).toHaveAttribute("aria-expanded", "false");
  });

  it("opening Lesson B collapses Lesson A (single-expanded-lesson within a module)", async () => {
    stubFetchForModules({ modules: twoModulesFixture() });
    renderPanel();

    const lessonARegion = await screen.findByRole("region", { name: "Lesson: Lesson A" });
    const lessonBRegion = screen.getByRole("region", { name: "Lesson: Lesson B" });

    fireEvent.click(within(lessonARegion).getByRole("button", { name: "Expand lesson" }));
    expect(within(lessonARegion).getByLabelText("Lesson title")).toHaveValue("Lesson A");

    fireEvent.click(within(lessonBRegion).getByRole("button", { name: "Expand lesson" }));

    // Lesson B is now the one expanded...
    expect(within(lessonBRegion).getByLabelText("Lesson title")).toHaveValue("Lesson B");
    // ...and Lesson A collapsed back on its own.
    expect(within(lessonARegion).queryByLabelText("Lesson title")).not.toBeInTheDocument();
    expect(within(lessonARegion).getByRole("button", { name: "Expand lesson" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("reordering the active module keeps it selected, even though its tab position changes", async () => {
    const store = { modules: twoModulesFixture() };
    stubFetchForModules(store);
    renderPanel();

    expect(await screen.findByRole("heading", { name: "Module One" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Module 1" })).toHaveAttribute("aria-selected", "true");

    // Move the active module ("Module One", currently first) down. The
    // mock's reorder handler updates `store.modules` itself (see
    // stubFetchForModules), so the refetch this mutation triggers already
    // reflects "Module One" now being second - but that refetch is async
    // (the mutation's onSuccess only invalidates the query, it doesn't
    // await the refetch), so the DOM doesn't update synchronously with
    // this click.
    fireEvent.click(screen.getByRole("button", { name: "More module actions" }));
    fireEvent.click(screen.getByRole("button", { name: "Move module down" }));

    // Wait on the one assertion that can ONLY become true once the
    // refetch has actually landed: the active tab's own text changing to
    // "Module 2". (Asserting the module heading still reads "Module One" is
    // NOT a valid wait condition here - that's true immediately, before
    // the refetch even starts, since the panel keeps showing the same
    // module's editor throughout; waiting on it would resolve instantly
    // and race the real, asynchronous reorder.)
    await waitFor(() => expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Module 2"));

    // Selection followed the module's id, not its array position: once
    // the tab relabelled, the panel still shows THIS SAME module's editor.
    expect(screen.getByRole("heading", { name: "Module One" })).toBeInTheDocument();
  });
});


describe("OutlineVersionPanel - reorder actions are folded into More actions disclosures, not shown as always-visible arrows", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeTopic(id: string, order: number, title: string) {
    return { id, order, title };
  }

  function makeLesson(
    id: string,
    moduleId: string,
    order: number,
    title: string,
    topics: ReturnType<typeof makeTopic>[] = [],
  ) {
    return {
      id,
      moduleId,
      order,
      title,
      objective: null,
      duration: null,
      reviewStatus: "pending" as const,
      topics,
    };
  }

  function makeModule(id: string, order: number, title: string, lessons: ReturnType<typeof makeLesson>[]) {
    return {
      id,
      outlineVersionId: "v1",
      order,
      title,
      objective: null,
      duration: null,
      reviewStatus: "pending" as const,
      lessons,
    };
  }

  function makeVersion(modules: ReturnType<typeof makeModule>[]) {
    return {
      id: "v1",
      courseId: "course-1",
      version: 1,
      canonicalBriefVersionId: "brief-1",
      researchRunId: null,
      strategyVersionId: null,
      title: "Course outline",
      summary: null,
      status: "approved" as const,
      totalDuration: null,
      createdAt: now,
      modules,
    };
  }

  function twoModulesTwoLessonsFixture() {
    return [
      makeModule("m1", 1, "Module One", [
        makeLesson("l1", "m1", 1, "Lesson A", [makeTopic("t1", 1, "Topic One"), makeTopic("t2", 2, "Topic Two")]),
        makeLesson("l2", "m1", 2, "Lesson B"),
      ]),
      makeModule("m2", 2, "Module Two", [makeLesson("l3", "m2", 1, "Lesson C")]),
    ];
  }

  /**
   * One mutable store, backing a fetch mock that actually applies the
   * module/lesson/topic reorder mutations in place (the same way the
   * real backend would), so a reorder test's subsequent refetch - and
   * the store itself, read directly - reflect the new order rather than
   * a fixed fixture.
   */
  function stubFetchForReorder(store: { modules: ReturnType<typeof makeModule>[] }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/outline/modules/reorder") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { orderedIds: string[] };
          store.modules = body.orderedIds.map((id, idx) => {
            const existing = store.modules.find((m) => m.id === id);
            if (!existing) throw new Error(`reorder referenced unknown module id ${id}`);
            return { ...existing, order: idx + 1 };
          });
          return jsonResponse({ version: makeVersion(store.modules) });
        }

        const lessonsReorderMatch = url.match(/\/outline\/modules\/([^/]+)\/lessons\/reorder/);
        if (lessonsReorderMatch && method === "POST") {
          const moduleId = lessonsReorderMatch[1];
          const body = JSON.parse(String(init?.body ?? "{}")) as { orderedIds: string[] };
          store.modules = store.modules.map((m) => {
            if (m.id !== moduleId) return m;
            const lessons = body.orderedIds.map((id, idx) => {
              const existing = m.lessons.find((l) => l.id === id);
              if (!existing) throw new Error(`reorder referenced unknown lesson id ${id}`);
              return { ...existing, order: idx + 1 };
            });
            return { ...m, lessons };
          });
          return jsonResponse({ version: makeVersion(store.modules) });
        }

        const topicsReorderMatch = url.match(/\/outline\/lessons\/([^/]+)\/topics\/reorder/);
        if (topicsReorderMatch && method === "POST") {
          const lessonId = topicsReorderMatch[1];
          const body = JSON.parse(String(init?.body ?? "{}")) as { orderedIds: string[] };
          store.modules = store.modules.map((m) => ({
            ...m,
            lessons: m.lessons.map((l) => {
              if (l.id !== lessonId) return l;
              const topics = body.orderedIds.map((id, idx) => {
                const existing = l.topics.find((t) => t.id === id);
                if (!existing) throw new Error(`reorder referenced unknown topic id ${id}`);
                return { ...existing, order: idx + 1 };
              });
              return { ...l, topics };
            }),
          }));
          return jsonResponse({ version: makeVersion(store.modules) });
        }

        if (url.includes("/outline-versions/current")) {
          return jsonResponse({ outline: makeVersion(store.modules) });
        }
        if (url.includes("/quality-warnings")) {
          return jsonResponse({ warnings: [] });
        }
        if (url.endsWith("/outline-versions") || /\/outline-versions(\?|$)/.test(url)) {
          return jsonResponse({ versions: [makeVersion(store.modules)] });
        }
        return jsonResponse({});
      }),
    );
  }

  it("renders no always-visible module reorder arrows, and the first module's More module actions offers Move down but not Move up", async () => {
    stubFetchForReorder({ modules: twoModulesTwoLessonsFixture() });
    renderPanel();

    const moduleOne = within(await screen.findByRole("region", { name: "Module: Module One" }));

    expect(moduleOne.queryByRole("button", { name: /move module up/i })).not.toBeInTheDocument();
    expect(moduleOne.queryByRole("button", { name: /move module down/i })).not.toBeInTheDocument();

    fireEvent.click(moduleOne.getByRole("button", { name: "More module actions" }));

    expect(moduleOne.queryByRole("button", { name: "Move module up" })).not.toBeInTheDocument();
    expect(moduleOne.getByRole("button", { name: "Move module down" })).toBeInTheDocument();
    expect(moduleOne.getByRole("button", { name: "Delete module" })).toBeInTheDocument();
  });

  it("the last module's More module actions offers Move up but not Move down", async () => {
    stubFetchForReorder({ modules: twoModulesTwoLessonsFixture() });
    renderPanel();

    await screen.findByRole("tab", { name: "Module 1" });
    fireEvent.click(screen.getByRole("tab", { name: "Module 2" }));

    const moduleTwo = within(await screen.findByRole("region", { name: "Module: Module Two" }));
    fireEvent.click(moduleTwo.getByRole("button", { name: "More module actions" }));

    expect(moduleTwo.getByRole("button", { name: "Move module up" })).toBeInTheDocument();
    expect(moduleTwo.queryByRole("button", { name: "Move module down" })).not.toBeInTheDocument();
  });

  it("clicking Move module down inside More module actions still reorders the module while keeping it selected", async () => {
    const store = { modules: twoModulesTwoLessonsFixture() };
    stubFetchForReorder(store);
    renderPanel();

    expect(await screen.findByRole("heading", { name: "Module One" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Module 1" })).toHaveAttribute("aria-selected", "true");

    const moduleOne = within(screen.getByRole("region", { name: "Module: Module One" }));
    fireEvent.click(moduleOne.getByRole("button", { name: "More module actions" }));
    fireEvent.click(moduleOne.getByRole("button", { name: "Move module down" }));

    await waitFor(() => expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Module 2"));
    expect(screen.getByRole("heading", { name: "Module One" })).toBeInTheDocument();
  });

  it("renders no always-visible lesson reorder arrows, and the first lesson's More lesson actions offers Move down but not Move up", async () => {
    stubFetchForReorder({ modules: twoModulesTwoLessonsFixture() });
    renderPanel();

    const lessonARegion = await screen.findByRole("region", { name: "Lesson: Lesson A" });
    fireEvent.click(within(lessonARegion).getByRole("button", { name: "Expand lesson" }));
    const lessonA = within(lessonARegion);

    expect(lessonA.queryByRole("button", { name: /move lesson up/i })).not.toBeInTheDocument();
    expect(lessonA.queryByRole("button", { name: /move lesson down/i })).not.toBeInTheDocument();

    fireEvent.click(lessonA.getByRole("button", { name: "More lesson actions" }));

    expect(lessonA.queryByRole("button", { name: "Move lesson up" })).not.toBeInTheDocument();
    expect(lessonA.getByRole("button", { name: "Move lesson down" })).toBeInTheDocument();
    expect(lessonA.getByRole("button", { name: "Delete lesson" })).toBeInTheDocument();
  });

  it("clicking Move lesson down inside More lesson actions actually changes lesson order", async () => {
    const store = { modules: twoModulesTwoLessonsFixture() };
    stubFetchForReorder(store);
    renderPanel();

    const lessonARegion = await screen.findByRole("region", { name: "Lesson: Lesson A" });
    fireEvent.click(within(lessonARegion).getByRole("button", { name: "Expand lesson" }));
    fireEvent.click(within(lessonARegion).getByRole("button", { name: "More lesson actions" }));
    fireEvent.click(within(lessonARegion).getByRole("button", { name: "Move lesson down" }));

    await waitFor(() => expect(store.modules[0].lessons.map((l) => l.id)).toEqual(["l2", "l1"]));

    // The refetched outline now shows Lesson B before Lesson A.
    const regions = await screen.findAllByRole("region", { name: /^Lesson: /i });
    expect(regions.map((r) => r.getAttribute("aria-label"))).toEqual(["Lesson: Lesson B", "Lesson: Lesson A"]);
  });

  it("the lesson's expand/collapse control only toggles expansion and never reorders lessons", async () => {
    const store = { modules: twoModulesTwoLessonsFixture() };
    stubFetchForReorder(store);
    renderPanel();

    const lessonARegion = await screen.findByRole("region", { name: "Lesson: Lesson A" });

    fireEvent.click(within(lessonARegion).getByRole("button", { name: "Expand lesson" }));
    expect(within(lessonARegion).getByRole("button", { name: "Collapse lesson" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    // Expanding alone must not have touched the backend-of-record order.
    expect(store.modules[0].lessons.map((l) => l.id)).toEqual(["l1", "l2"]);

    fireEvent.click(within(lessonARegion).getByRole("button", { name: "Collapse lesson" }));
    expect(store.modules[0].lessons.map((l) => l.id)).toEqual(["l1", "l2"]);
  });

  it("renders no always-visible topic reorder arrow, and folds Move topic up/down + Delete topic into a per-topic More topic actions disclosure", async () => {
    stubFetchForReorder({ modules: twoModulesTwoLessonsFixture() });
    renderPanel();

    const lessonARegion = await screen.findByRole("region", { name: "Lesson: Lesson A" });
    fireEvent.click(within(lessonARegion).getByRole("button", { name: "Expand lesson" }));
    // Topics render as a plain read-only numbered list until content
    // editing is switched on (reading-first pilot) - the per-topic
    // "More topic actions" disclosure this test exercises only exists in
    // that edit view.
    fireEvent.click(within(lessonARegion).getByRole("button", { name: /edit content/i }));

    const topicOne = within(within(lessonARegion).getByRole("listitem", { name: "Topic: Topic One" }));

    expect(topicOne.queryByRole("button", { name: /move topic up/i })).not.toBeInTheDocument();
    expect(topicOne.queryByRole("button", { name: /move topic down/i })).not.toBeInTheDocument();

    fireEvent.click(topicOne.getByRole("button", { name: "More topic actions" }));

    // Topic One is first of its lesson's two topics: Move down only.
    expect(topicOne.queryByRole("button", { name: "Move topic up" })).not.toBeInTheDocument();
    expect(topicOne.getByRole("button", { name: "Move topic down" })).toBeInTheDocument();
    expect(topicOne.getByRole("button", { name: "Delete topic" })).toBeInTheDocument();
  });

  it("clicking Move topic down inside More topic actions actually changes topic order", async () => {
    const store = { modules: twoModulesTwoLessonsFixture() };
    stubFetchForReorder(store);
    renderPanel();

    const lessonARegion = await screen.findByRole("region", { name: "Lesson: Lesson A" });
    fireEvent.click(within(lessonARegion).getByRole("button", { name: "Expand lesson" }));
    fireEvent.click(within(lessonARegion).getByRole("button", { name: /edit content/i }));

    const topicOne = within(within(lessonARegion).getByRole("listitem", { name: "Topic: Topic One" }));
    fireEvent.click(topicOne.getByRole("button", { name: "More topic actions" }));
    fireEvent.click(topicOne.getByRole("button", { name: "Move topic down" }));

    await waitFor(() => expect(store.modules[0].lessons[0].topics.map((t) => t.id)).toEqual(["t2", "t1"]));
  });
});

describe("OutlineVersionPanel - expanded lesson is reading-first (visual hierarchy pilot)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function lessonWithContentFixture() {
    return {
      id: "l1",
      moduleId: "m1",
      order: 1,
      title: "Lesson One",
      objective: "Understand how variables work",
      duration: null,
      reviewStatus: "pending" as const,
      topics: [
        { id: "t1", lessonId: "l1", order: 1, title: "Topic One" },
        { id: "t2", lessonId: "l1", order: 2, title: "Topic Two" },
      ],
    };
  }

  function makeVersion(lesson: ReturnType<typeof lessonWithContentFixture>) {
    return {
      id: "v1",
      courseId: "course-1",
      version: 1,
      canonicalBriefVersionId: "brief-1",
      researchRunId: null,
      strategyVersionId: null,
      title: "Course outline",
      summary: null,
      status: "approved" as const,
      totalDuration: null,
      createdAt: now,
      modules: [
        {
          id: "m1",
          outlineVersionId: "v1",
          order: 1,
          title: "Module One",
          objective: null,
          duration: null,
          reviewStatus: "pending" as const,
          lessons: [lesson],
        },
      ],
    };
  }

  /**
   * `store.lesson` is this stub's single source of truth, the same shape
   * as stubFetchForReorder above: the lesson PATCH endpoint mutates it in
   * place, so the next refetch (triggered by the mutation's own
   * `onSuccess` invalidate) reflects the saved value without the test
   * having to race it.
   */
  function stubFetchForLessonContent(store: { lesson: ReturnType<typeof lessonWithContentFixture> }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/outline/lessons/l1") && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          store.lesson = { ...store.lesson, ...body };
          return jsonResponse({ version: makeVersion(store.lesson) });
        }
        if (url.includes("/outline-versions/current")) {
          return jsonResponse({ outline: makeVersion(store.lesson) });
        }
        if (url.includes("/quality-warnings")) {
          return jsonResponse({ warnings: [] });
        }
        if (url.endsWith("/outline-versions") || /\/outline-versions(\?|$)/.test(url)) {
          return jsonResponse({ versions: [makeVersion(store.lesson)] });
        }
        return jsonResponse({});
      }),
    );
  }

  it("shows a readable Objective and a numbered Topics list by default, not Inputs", async () => {
    stubFetchForLessonContent({ lesson: lessonWithContentFixture() });
    renderPanel();

    const lessonRegion = await screen.findByRole("region", { name: "Lesson: Lesson One" });
    fireEvent.click(within(lessonRegion).getByRole("button", { name: "Expand lesson" }));
    const lesson = within(lessonRegion);

    // Read mode: plain text, not the editable Objective/Topic Inputs.
    expect(lesson.getByText("Understand how variables work")).toBeInTheDocument();
    expect(lesson.queryByPlaceholderText("What will the learner be able to do?")).not.toBeInTheDocument();

    expect(lesson.getByText("Topic One")).toBeInTheDocument();
    expect(lesson.getByText("Topic Two")).toBeInTheDocument();
    expect(lesson.queryByPlaceholderText("Add a topic...")).not.toBeInTheDocument();
    expect(lesson.queryByRole("button", { name: "More topic actions" })).not.toBeInTheDocument();

    // One clear lesson-level action, not a pencil per field.
    expect(lesson.getByRole("button", { name: /edit content/i })).toBeInTheDocument();
  });

  it("clicking Edit content exposes the existing editable Objective/Topics controls", async () => {
    stubFetchForLessonContent({ lesson: lessonWithContentFixture() });
    renderPanel();

    const lessonRegion = await screen.findByRole("region", { name: "Lesson: Lesson One" });
    fireEvent.click(within(lessonRegion).getByRole("button", { name: "Expand lesson" }));
    const lesson = within(lessonRegion);

    fireEvent.click(lesson.getByRole("button", { name: /edit content/i }));

    const objectiveInput = lesson.getByPlaceholderText("What will the learner be able to do?");
    expect(objectiveInput).toHaveValue("Understand how variables work");
    expect(lesson.getByPlaceholderText("Add a topic...")).toBeInTheDocument();

    // Topic add/reorder/delete controls (the existing TopicsEditor) are
    // the real editable ones, unchanged - not a second, parallel editor.
    expect(lesson.getByRole("listitem", { name: "Topic: Topic One" })).toBeInTheDocument();
    expect(
      within(lesson.getByRole("listitem", { name: "Topic: Topic One" })).getByRole("button", {
        name: "More topic actions",
      }),
    ).toBeInTheDocument();

    expect(lesson.getByRole("button", { name: /done editing/i })).toBeInTheDocument();
  });

  it("an edited Objective still autosaves through the existing PATCH mutation, and reading it back after Done editing shows the saved text", async () => {
    const store = { lesson: lessonWithContentFixture() };
    stubFetchForLessonContent(store);
    renderPanel();

    const lessonRegion = await screen.findByRole("region", { name: "Lesson: Lesson One" });
    fireEvent.click(within(lessonRegion).getByRole("button", { name: "Expand lesson" }));
    let lesson = within(lessonRegion);

    fireEvent.click(lesson.getByRole("button", { name: /edit content/i }));
    const objectiveInput = lesson.getByPlaceholderText("What will the learner be able to do?");
    fireEvent.change(objectiveInput, { target: { value: "Understand how loops work" } });

    // Same autosave status indicator Module/Topic fields already use -
    // this is the existing debounced-save pipeline, not a new one.
    await waitFor(() => expect(lesson.getByText("Saved")).toBeInTheDocument(), { timeout: 3000 });
    expect(store.lesson.objective).toBe("Understand how loops work");

    fireEvent.click(lesson.getByRole("button", { name: /done editing/i }));

    // Back in read mode, showing the just-saved text, not the stale
    // original - and the Input is gone again.
    lesson = within(lessonRegion);
    expect(lesson.getByText("Understand how loops work")).toBeInTheDocument();
    expect(lesson.queryByPlaceholderText("What will the learner be able to do?")).not.toBeInTheDocument();
  });

  it("shows a visual module.lesson number (e.g. 1.1) on both the collapsed and expanded lesson row", async () => {
    stubFetchForLessonContent({ lesson: lessonWithContentFixture() });
    renderPanel();

    const lessonRegion = await screen.findByRole("region", { name: "Lesson: Lesson One" });
    expect(within(lessonRegion).getByText("1.1")).toBeInTheDocument();

    fireEvent.click(within(lessonRegion).getByRole("button", { name: "Expand lesson" }));
    expect(within(lessonRegion).getByText("1.1")).toBeInTheDocument();
  });
});

describe("OutlineVersionPanel - module header is reading-first (final visual polish pass)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function moduleWithContentFixture() {
    return {
      id: "m1",
      outlineVersionId: "v1",
      order: 1,
      title: "Module One",
      objective: "Get comfortable with the basics",
      duration: 50,
      reviewStatus: "pending" as const,
      lessons: [
        {
          id: "l1",
          moduleId: "m1",
          order: 1,
          title: "Lesson One",
          objective: null,
          duration: null,
          reviewStatus: "pending" as const,
          topics: [],
        },
      ],
    };
  }

  function makeVersion(module: ReturnType<typeof moduleWithContentFixture>) {
    return {
      id: "v1",
      courseId: "course-1",
      version: 1,
      canonicalBriefVersionId: "brief-1",
      researchRunId: null,
      strategyVersionId: null,
      title: "Course outline",
      summary: null,
      status: "approved" as const,
      totalDuration: null,
      createdAt: now,
      modules: [module],
    };
  }

  /**
   * Same pattern as stubFetchForLessonContent above: `store.module` is
   * the single source of truth, mutated in place by the module PATCH
   * endpoint so the refetch the mutation's own `onSuccess` triggers
   * reflects the saved value without the test racing it.
   */
  function stubFetchForModuleContent(store: { module: ReturnType<typeof moduleWithContentFixture> }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/outline/modules/m1") && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          store.module = { ...store.module, ...body };
          return jsonResponse({ version: makeVersion(store.module) });
        }
        if (url.includes("/outline-versions/current")) {
          return jsonResponse({ outline: makeVersion(store.module) });
        }
        if (url.includes("/quality-warnings")) {
          return jsonResponse({ warnings: [] });
        }
        if (url.endsWith("/outline-versions") || /\/outline-versions(\?|$)/.test(url)) {
          return jsonResponse({ versions: [makeVersion(store.module)] });
        }
        return jsonResponse({});
      }),
    );
  }

  it("shows the module title and objective as readable content by default, not Inputs", async () => {
    stubFetchForModuleContent({ module: moduleWithContentFixture() });
    renderPanel();

    const moduleRegion = within(await screen.findByRole("region", { name: "Module: Module One" }));

    // Read mode: a heading and prose, not the editable title/objective
    // Inputs.
    expect(moduleRegion.getByRole("heading", { name: "Module One" })).toBeInTheDocument();
    expect(moduleRegion.getByText("Get comfortable with the basics")).toBeInTheDocument();
    expect(moduleRegion.queryByLabelText("Module title")).not.toBeInTheDocument();
    expect(moduleRegion.queryByLabelText("Duration (min)")).not.toBeInTheDocument();

    // Secondary metadata (lesson count/duration) and review status are
    // still visible while reading. The review badge is scoped to the
    // module's own title row (not just `moduleRegion`), since its one
    // lesson also renders its own always-visible "Needs review" badge -
    // unscoped, both would match and the query would be ambiguous.
    expect(moduleRegion.getByText("1 lesson · 50 min")).toBeInTheDocument();
    const moduleTitleRow = moduleRegion.getByRole("heading", { name: "Module One" }).closest("div")!;
    expect(within(moduleTitleRow).getByText("Needs review")).toBeInTheDocument();

    // One clear module-level action, not a pencil per field.
    expect(moduleRegion.getByRole("button", { name: /edit module/i })).toBeInTheDocument();
  });

  it("clicking Edit module exposes the existing editable title/objective/duration controls", async () => {
    stubFetchForModuleContent({ module: moduleWithContentFixture() });
    renderPanel();

    const moduleRegion = within(await screen.findByRole("region", { name: "Module: Module One" }));
    fireEvent.click(moduleRegion.getByRole("button", { name: /edit module/i }));

    const titleInput = moduleRegion.getByLabelText("Module title");
    expect(titleInput).toHaveValue("Module One");

    // The duration Input has a visible `<label>` but, same as the
    // lesson-level duration field, it's a plain sibling rather than one
    // wired up via `htmlFor`/`id` or `aria-label` - not something this
    // pass introduced or should silently "fix" as a drive-by production
    // change, so this queries it the same accessible way the Objective
    // Input below already is: by its current value.
    expect(moduleRegion.getByDisplayValue("50")).toHaveValue(50);

    // The same existing module objective Input - not a second, parallel
    // editor.
    const objectiveInput = moduleRegion.getByDisplayValue("Get comfortable with the basics");
    expect(objectiveInput.tagName).toBe("INPUT");

    expect(moduleRegion.getByRole("button", { name: /done editing/i })).toBeInTheDocument();
  });

  it("an edited module title still autosaves through the existing PATCH mutation, and reading it back after Done editing shows the saved value", async () => {
    const store = { module: moduleWithContentFixture() };
    stubFetchForModuleContent(store);
    renderPanel();

    let moduleRegion = within(await screen.findByRole("region", { name: "Module: Module One" }));
    fireEvent.click(moduleRegion.getByRole("button", { name: /edit module/i }));

    const titleInput = moduleRegion.getByLabelText("Module title");
    fireEvent.change(titleInput, { target: { value: "Module One Edited" } });

    // Same autosave status indicator every other field in this panel
    // already uses - this is the existing debounced-save pipeline, not a
    // new one.
    await waitFor(() => expect(moduleRegion.getByText("Saved")).toBeInTheDocument(), { timeout: 3000 });
    expect(store.module.title).toBe("Module One Edited");

    fireEvent.click(moduleRegion.getByRole("button", { name: /done editing/i }));

    // Back in read mode, showing the just-saved title, not the stale
    // original - and the Input is gone again. Same stable section node
    // throughout (its aria-label updates with the new title, but the
    // region reference captured above still scopes to it).
    moduleRegion = within(moduleRegion.getByRole("heading", { name: "Module One Edited" }).closest("section")!);
    expect(moduleRegion.queryByLabelText("Module title")).not.toBeInTheDocument();
  });
});
