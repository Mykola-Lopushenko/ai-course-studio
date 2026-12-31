import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LessonWorkspacePage } from "./LessonWorkspacePage";

const now = new Date().toISOString();

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/app/courses/:courseId/lessons/:lessonId" element={<LessonWorkspacePage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function courseFixture() {
  return {
    id: "course-1",
    workspaceId: "w1",
    title: "Intro to Machine Learning",
    status: "in_progress",
    language: "English",
    format: null,
    currentStage: null,
    description: null,
    targetAudience: null,
    estimatedLengthHours: null,
    destinationPlatform: null,
    intakeDraft: null,
    intakeCompletedAt: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * One module, two lessons - "Lesson A" (first, has objective + duration)
 * and "Lesson B" (second, no objective, no duration) - so prev/next and
 * objective/duration-when-present can both be exercised from one fixture.
 * Both lessons are in module-1 (the only module), so their module-scoped
 * numbers are 1.1 and 1.2 respectively (see outline-lessons.ts's
 * moduleNumber/lessonNumberInModule).
 */
function twoLessonOutline(outlineStatus: string) {
  return {
    id: "outline-1",
    courseId: "course-1",
    version: 1,
    canonicalBriefVersionId: "brief-1",
    researchRunId: null,
    strategyVersionId: null,
    title: "Course outline",
    summary: null,
    status: outlineStatus,
    totalDuration: null,
    createdAt: now,
    modules: [
      {
        id: "module-1",
        outlineVersionId: "outline-1",
        order: 1,
        title: "Module One",
        objective: null,
        duration: null,
        reviewStatus: "pending",
        lessons: [
          {
            id: "lesson-a",
            moduleId: "module-1",
            order: 1,
            title: "Lesson A",
            objective: "Understand the basics",
            duration: 12,
            reviewStatus: "pending",
            topics: [],
          },
          {
            id: "lesson-b",
            moduleId: "module-1",
            order: 2,
            title: "Lesson B",
            objective: null,
            duration: null,
            reviewStatus: "pending",
            topics: [],
          },
        ],
      },
    ],
  };
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

/**
 * Stubs every request LessonWorkspacePage and its two always-mounted child
 * panels (LessonScriptPanel/LessonSlideDeckPanel) can issue, for whichever
 * lesson is currently on screen - both panels query by whatever :lessonId
 * is in the URL, so this has to answer for either lesson, not just the one
 * the test starts on. Also answers the redesigned LessonScriptPanel's new
 * quote/balance requests (POST .../quotes, GET .../billing/balance) with
 * a generic empty body, since none of these tests assert on quote/balance
 * content - that's covered in LessonScriptPanel.test.tsx.
 */
function stubWorkspaceFetch(outlineStatus: string | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/outline-versions/current")) {
        return jsonResponse({ outline: outlineStatus ? twoLessonOutline(outlineStatus) : null });
      }
      if (url.includes("/courses/course-1") && !url.includes("outline") && !url.includes("lessons")) {
        return jsonResponse({ course: courseFixture() });
      }
      if (url.includes("/scripts/current")) {
        return jsonResponse({ script: null });
      }
      if (url.includes("/scripts")) {
        return jsonResponse({ versions: [], approvedVersionId: null });
      }
      if (url.includes("/slides/current")) {
        return jsonResponse({ deck: null });
      }
      return jsonResponse({});
    }),
  );
}

describe("LessonWorkspacePage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the course/module/lesson breadcrumb, module-scoped lesson number, and objective/duration when present", async () => {
    stubWorkspaceFetch("approved");
    renderAt("/app/courses/course-1/lessons/lesson-a");

    expect(await screen.findByRole("heading", { name: "Lesson A" })).toBeInTheDocument();
    expect(screen.getByText("Intro to Machine Learning")).toBeInTheDocument();
    expect(screen.getByText("Module One")).toBeInTheDocument();
    // Module-scoped "1.1" numbering (consistent with ScriptsPanel), with
    // duration and the global flat position both present in the same line.
    expect(screen.getByText(/Lesson 1\.1/)).toBeInTheDocument();
    expect(screen.getByText(/12 min/i)).toBeInTheDocument();
    expect(screen.getByText(/1 of 2/)).toBeInTheDocument();
    expect(screen.getByText("Understand the basics")).toBeInTheDocument();
  });

  it("omits objective/duration text for a lesson that has neither, and shows its own module-scoped number", async () => {
    stubWorkspaceFetch("approved");
    renderAt("/app/courses/course-1/lessons/lesson-b");

    expect(await screen.findByRole("heading", { name: "Lesson B" })).toBeInTheDocument();
    expect(screen.getByText(/Lesson 1\.2/)).toBeInTheDocument();
    expect(screen.getByText(/2 of 2/)).toBeInTheDocument();
    expect(screen.queryByText(/min$/)).not.toBeInTheDocument();
  });

  it("always renders both the Script and Slides panels once the outline is ready", async () => {
    stubWorkspaceFetch("approved");
    renderAt("/app/courses/course-1/lessons/lesson-a");

    expect(await screen.findByRole("heading", { name: "Script" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Slides" })).toBeInTheDocument();
  });

  it("adds the Slide Plan v2 development preview alongside, not instead of, the v1 Slides panel", async () => {
    stubWorkspaceFetch("approved");
    renderAt("/app/courses/course-1/lessons/lesson-a");

    expect(await screen.findByRole("heading", { name: "Slides" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Script" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Slide Plan v2 \(development preview\)/ })).toBeInTheDocument();
  });

  it("disables Previous lesson on the first lesson and navigates forward with Next lesson", async () => {
    stubWorkspaceFetch("approved");
    renderAt("/app/courses/course-1/lessons/lesson-a");

    await screen.findByRole("heading", { name: "Lesson A" });
    expect(screen.getByRole("button", { name: /previous lesson/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /next lesson/i })).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /next lesson/i }));

    expect(await screen.findByRole("heading", { name: "Lesson B" })).toBeInTheDocument();
  });

  it("disables Next lesson on the last lesson", async () => {
    stubWorkspaceFetch("approved");
    renderAt("/app/courses/course-1/lessons/lesson-b");

    await screen.findByRole("heading", { name: "Lesson B" });
    expect(screen.getByRole("button", { name: /next lesson/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /previous lesson/i })).not.toBeDisabled();
  });

  it("treats a waived outline the same as approved - script/slides panels render instead of a blocked state", async () => {
    stubWorkspaceFetch("waived");
    renderAt("/app/courses/course-1/lessons/lesson-a");

    expect(await screen.findByRole("heading", { name: "Script" })).toBeInTheDocument();
    expect(screen.queryByText(/approve the outline first/i)).not.toBeInTheDocument();
  });

  it("blocks the workspace behind a message when the outline is not yet approved or waived", async () => {
    stubWorkspaceFetch("in_review");
    renderAt("/app/courses/course-1/lessons/lesson-a");

    expect(await screen.findByText(/approve the outline first/i)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Script" })).not.toBeInTheDocument();
  });

  it("blocks the workspace behind a message when there is no outline at all", async () => {
    stubWorkspaceFetch(null);
    renderAt("/app/courses/course-1/lessons/lesson-a");

    expect(await screen.findByText(/no outline yet/i)).toBeInTheDocument();
  });
});
