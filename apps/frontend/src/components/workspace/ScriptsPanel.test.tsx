import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScriptsPanel } from "./ScriptsPanel";

const now = new Date().toISOString();

function renderPanel(focusModuleId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ScriptsPanel courseId="course-1" focusModuleId={focusModuleId} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function lessonFixture(id: string, order: number, title: string) {
  return {
    id,
    moduleId: "",
    order,
    title,
    objective: null,
    duration: null,
    reviewStatus: "pending" as const,
    topics: [],
  };
}

function moduleFixture(id: string, order: number, title: string, lessons: ReturnType<typeof lessonFixture>[]) {
  return {
    id,
    outlineVersionId: "outline-1",
    order,
    title,
    objective: null,
    duration: null,
    reviewStatus: "pending" as const,
    lessons: lessons.map((lesson) => ({ ...lesson, moduleId: id })),
  };
}

/**
 * Two modules: Module A (order 1) has two lessons, one approved and one
 * with no script yet - so it is NOT fully approved. Module B (order 2)
 * has one lesson still in review. Module A is therefore "the first
 * not-fully-approved module" and should expand by default; Module B
 * should stay collapsed.
 */
function twoModuleOutline() {
  return {
    id: "outline-1",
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
      moduleFixture("module-a", 1, "Module A", [
        lessonFixture("lesson-a1", 1, "Intro"),
        lessonFixture("lesson-a2", 2, "Deep dive"),
      ]),
      moduleFixture("module-b", 2, "Module B", [lessonFixture("lesson-b1", 1, "Wrap up")]),
    ],
  };
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function scriptResponse(status: string | null) {
  if (status === null) return jsonResponse({ script: null });
  return jsonResponse({
    script: {
      id: `script-${status}`,
      courseId: "course-1",
      lessonId: "lesson",
      outlineVersionId: "outline-1",
      generationJobId: null,
      version: 1,
      lessonTitle: "x",
      objectives: [],
      content: "",
      sections: [],
      sourceReferences: [],
      instructions: null,
      status,
      wordCount: null,
      durationSeconds: null,
      approvedAt: status === "approved" ? now : null,
      createdAt: now,
      updatedAt: now,
    },
  });
}

function stubFetchForTwoModuleOutline(scriptStatusByLessonId: Record<string, string | null>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/outline-versions/current")) {
        return jsonResponse({ outline: twoModuleOutline() });
      }
      for (const [lessonId, status] of Object.entries(scriptStatusByLessonId)) {
        if (url.includes(`/lessons/${lessonId}/scripts/current`)) {
          return scriptResponse(status);
        }
      }
      return jsonResponse({ script: null });
    }),
  );
}

/**
 * Visual-alignment follow-up: the "X / Y" counts in both the per-module
 * and overall progress text now render in their own inner <span> (for
 * slightly stronger typography than the surrounding "approved"/"scripts
 * approved" words), so by default Testing Library's `getNodeText` -
 * which only joins a node's *direct* text-node children, not nested
 * elements' text - no longer finds a single node whose own text equals
 * the full phrase. Matching on each element's full (recursive)
 * `textContent` instead still verifies the exact displayed phrase.
 */
function hasFullText(text: string) {
  return (_content: string, element: Element | null) => element?.textContent?.replace(/\s+/g, " ").trim() === text;
}

/**
 * A lesson's row is the direct child of its module's expanded panel (the element the module header controls through
 * `aria-controls`, id `scripts-module-panel-<moduleId>`). Found from the visible lesson title through that stable,
 * accessibility-driven id - not through layout utility classes, which change with the visual design.
 */
function lessonRowOf(title: string): HTMLElement {
  const row = screen.getByText(title).closest<HTMLElement>('[id^="scripts-module-panel-"] > *');
  if (!row) throw new Error(`Expected "${title}" to be inside a lesson row of an expanded module panel`);
  return row;
}

describe("ScriptsPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("groups lessons under their module, preserving module and lesson order, with no repeated module subtitle on lesson rows", async () => {
    stubFetchForTwoModuleOutline({
      "lesson-a1": "approved",
      "lesson-a2": null,
      "lesson-b1": "in_review",
    });

    renderPanel();

    // Module A is the first not-fully-approved module, so it is expanded
    // by default and its lessons are visible without any extra click.
    expect(await screen.findByText("Intro")).toBeInTheDocument();
    expect(screen.getByText("Deep dive")).toBeInTheDocument();

    // Module and lesson order from the outline is preserved: Module A
    // before Module B, "Intro" before "Deep dive" within Module A.
    const headers = screen.getAllByRole("button", { name: /^module \d/i });
    expect(headers[0]).toHaveTextContent("Module 1");
    expect(headers[0]).toHaveTextContent("Module A");
    expect(headers[1]).toHaveTextContent("Module 2");
    expect(headers[1]).toHaveTextContent("Module B");

    const lessonOrder = [screen.getByText("Intro"), screen.getByText("Deep dive")];
    expect(lessonOrder[0].compareDocumentPosition(lessonOrder[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The module title ("Module A") appears exactly once - in its own
    // header - never repeated underneath each lesson row the way the
    // flat-list version used to.
    await waitFor(() => expect(screen.getAllByText(/Module A/).length).toBe(1));

    // Visual-alignment follow-up: lessons render as lightweight rows
    // inside the one module container, not as their own independently-
    // bordered/rounded card - e.g. "Intro" and "Deep dive" share the same
    // row-list parent rather than each sitting in a separate rounded box.
    const introRow = lessonRowOf("Intro");
    const deepDiveRow = lessonRowOf("Deep dive");
    expect(introRow).not.toBe(deepDiveRow);
    expect(introRow.parentElement).toBe(deepDiveRow.parentElement);
    // ...and that shared parent is exactly the panel controlled by the "Module 1" header (not Module 2's).
    expect(introRow.parentElement).toHaveAttribute("id", headers[0].getAttribute("aria-controls"));
    expect(headers[0]).toHaveAttribute("aria-expanded", "true");
    // Lesson numbering follows the outline order inside the row.
    expect(within(introRow).getByText("1.1")).toBeInTheDocument();
    expect(within(deepDiveRow).getByText("1.2")).toBeInTheDocument();
  });

  it("shows a real per-module approved count and a real overall approved count, from loaded script data only", async () => {
    stubFetchForTwoModuleOutline({
      "lesson-a1": "approved",
      "lesson-a2": null,
      "lesson-b1": "in_review",
    });

    renderPanel();

    await screen.findByText("Intro");

    // Module A: 1 of 2 lessons approved.
    await waitFor(() => expect(screen.getByText(hasFullText("1 / 2 approved"))).toBeInTheDocument());
    // Overall: 1 of 3 lessons approved across both modules.
    await waitFor(() => expect(screen.getByText(hasFullText("1 / 3 scripts approved"))).toBeInTheDocument());
  });

  it("expands the first not-fully-approved module by default and keeps the other collapsed, with working expand/collapse", async () => {
    stubFetchForTwoModuleOutline({
      "lesson-a1": "approved",
      "lesson-a2": null,
      "lesson-b1": "in_review",
    });

    renderPanel();

    const moduleAHeader = await screen.findByRole("button", { name: /module 1/i });
    const moduleBHeader = screen.getByRole("button", { name: /module 2/i });

    await waitFor(() => expect(moduleAHeader).toHaveAttribute("aria-expanded", "true"));
    expect(moduleBHeader).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Wrap up")).not.toBeInTheDocument();

    // Expanding Module B reveals its lesson; this is UI-only state.
    fireEvent.click(moduleBHeader);
    expect(moduleBHeader).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Wrap up")).toBeInTheDocument();

    // Collapsing Module A hides its lessons again.
    fireEvent.click(moduleAHeader);
    expect(moduleAHeader).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Intro")).not.toBeInTheDocument();
  });

  it("UX-3B.3: expands the module named by a valid focusModuleId instead of the first incomplete one", async () => {
    stubFetchForTwoModuleOutline({
      "lesson-a1": "approved",
      "lesson-a2": null,
      "lesson-b1": "in_review",
    });

    renderPanel("module-b");

    const moduleBHeader = await screen.findByRole("button", { name: /module 2/i });
    await waitFor(() => expect(moduleBHeader).toHaveAttribute("aria-expanded", "true"));
    expect(screen.getByRole("button", { name: /module 1/i })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Wrap up")).toBeInTheDocument();
    expect(screen.queryByText("Intro")).not.toBeInTheDocument();
  });

  it("UX-3B.3: ignores a focusModuleId that is not a module of the current outline (default expansion applies)", async () => {
    stubFetchForTwoModuleOutline({
      "lesson-a1": "approved",
      "lesson-a2": null,
      "lesson-b1": "in_review",
    });

    renderPanel("module-that-does-not-exist");

    const moduleAHeader = await screen.findByRole("button", { name: /module 1/i });
    await waitFor(() => expect(moduleAHeader).toHaveAttribute("aria-expanded", "true"));
    expect(screen.getByRole("button", { name: /module 2/i })).toHaveAttribute("aria-expanded", "false");
  });

  it("expands Module 1 by default when every module is already fully approved", async () => {
    stubFetchForTwoModuleOutline({
      "lesson-a1": "approved",
      "lesson-a2": "approved",
      "lesson-b1": "approved",
    });

    renderPanel();

    const moduleAHeader = await screen.findByRole("button", { name: /module 1/i });
    await waitFor(() => expect(moduleAHeader).toHaveAttribute("aria-expanded", "true"));
    expect(screen.getByRole("button", { name: /module 2/i })).toHaveAttribute("aria-expanded", "false");

    await waitFor(() => expect(screen.getByText(hasFullText("2 / 2 approved"))).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(hasFullText("3 / 3 scripts approved"))).toBeInTheDocument());
  });

  it("renders every real script status and the correct Generate/Open action + link for each lesson", async () => {
    stubFetchForTwoModuleOutline({
      "lesson-a1": "approved",
      "lesson-a2": "stale",
      "lesson-b1": null,
    });

    renderPanel();

    await screen.findByText("Intro");

    // Module A has two lessons and both now have real scripts ("approved"
    // and "stale"), so both legitimately render an "Open" link, AND the
    // module header's own "1 / 2 approved" progress text also contains
    // the word "approved" - querying the page for a single "approved"/
    // "Open" is ambiguous by design here. Scope to each lesson's own row
    // (found by its title) so every assertion verifies the CORRECT
    // lesson, not just "some" matching element.
    const introRow = lessonRowOf("Intro");
    const deepDiveRow = lessonRowOf("Deep dive");

    expect(within(introRow as HTMLElement).getByText("approved")).toBeInTheDocument();
    expect(within(deepDiveRow as HTMLElement).getByText("stale")).toBeInTheDocument();

    expect(within(introRow as HTMLElement).getByRole("link", { name: /open/i })).toHaveAttribute(
      "href",
      "/app/courses/course-1/lessons/lesson-a1",
    );
    expect(within(deepDiveRow as HTMLElement).getByRole("link", { name: /open/i })).toHaveAttribute(
      "href",
      "/app/courses/course-1/lessons/lesson-a2",
    );

    // Expand Module B to check its no-script lesson.
    fireEvent.click(screen.getByRole("button", { name: /module 2/i }));
    expect(screen.getByText(/no script yet/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /generate/i })).toHaveAttribute(
      "href",
      "/app/courses/course-1/lessons/lesson-b1",
    );

    // Never embeds the lesson-level script editor itself.
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("shows a loading skeleton while the outline is loading, and a clear message with no outline", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const { container } = renderPanel();
    expect(container.querySelector(".animate-pulse")).toBeInTheDocument();
    vi.unstubAllGlobals();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ outline: null })),
    );
    renderPanel();
    expect(await screen.findByText(/approved outline is required/i)).toBeInTheDocument();
  });
});
