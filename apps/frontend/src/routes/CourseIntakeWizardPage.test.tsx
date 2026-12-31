import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CourseDetail } from "@ai-course-builder/shared";
import { VALID_COURSE } from "../../tests/intakeHelpers";
import { jsonResponse, makeClient } from "../../tests/shellHelpers";
import { courseFixture } from "../../tests/studioHelpers";
import { CourseIntakeWizardPage } from "./CourseIntakeWizardPage";

/** One wizard per course: moving between two intake routes must never carry one course's answers into the other. */

const COURSE_A = courseFixture({ ...VALID_COURSE, id: "course-a", title: "Course A" });
const COURSE_B = courseFixture({ ...VALID_COURSE, id: "course-b", title: "Course B" });

const unexpected: string[] = [];

function stubCourses() {
  unexpected.length = 0;
  const courses: Record<string, CourseDetail> = { "course-a": COURSE_A, "course-b": COURSE_B };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      const id = /^\/api\/courses\/([^/]+)$/.exec(url.pathname)?.[1];
      if (method === "GET" && id && courses[id]) return jsonResponse({ course: courses[id] });
      unexpected.push(`${method} ${url.pathname}`);
      return jsonResponse({ error: { message: "not allowed in this test" } }, 404);
    }),
  );
}

afterEach(() => {
  expect(unexpected, "requests the test did not allow").toEqual([]);
  vi.unstubAllGlobals();
});

describe("CourseIntakeWizardPage", () => {
  it("starts a fresh wizard when the route moves to another course whose data is already cached", async () => {
    stubCourses();
    const client = makeClient();
    // Course B has been opened before, so its data is available immediately (the case that skips the loading state).
    // ["courses", id] is the key `useCourse` reads.
    client.setQueryData(["courses", "course-b"], { course: COURSE_B });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/app/courses/course-a/intake"]}>
          <Link to="/app/courses/course-b/intake">Open course B</Link>
          <Routes>
            <Route path="/app/courses/:id/intake" element={<CourseIntakeWizardPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const title = await screen.findByRole("textbox", { name: "Course title" });
    expect(title).toHaveValue("Course A");
    fireEvent.change(title, { target: { value: "Course A, edited" } });

    fireEvent.click(screen.getByRole("link", { name: "Open course B" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Course title" })).toHaveValue("Course B"));
    expect(screen.queryByDisplayValue("Course A, edited")).toBeNull();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });
});
