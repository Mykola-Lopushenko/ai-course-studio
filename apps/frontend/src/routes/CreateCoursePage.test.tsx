import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocationProbe, jsonResponse, makeClient } from "../../tests/shellHelpers";
import { courseFixture } from "../../tests/studioHelpers";
import { CreateCoursePage } from "./CreateCoursePage";

const unexpected: string[] = [];
const posts: { path: string; body: Record<string, unknown> | null }[] = [];
let failCreate = false;
let holdCreate = false;
let release: () => void = () => {};

function stub() {
  unexpected.length = 0;
  posts.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.pathname === "/api/courses") {
        posts.push({ path: url.pathname, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (holdCreate) await new Promise<void>((resolve) => (release = resolve));
        if (failCreate) return jsonResponse({ error: { message: "internal detail" } }, 500);
        return jsonResponse({ course: courseFixture({ id: "new-1", title: "Created" }) }, 201);
      }
      unexpected.push(`${method} ${url.pathname}`);
      return jsonResponse({ error: { message: "not allowed" } }, 404);
    }),
  );
}

function open() {
  stub();
  return render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={["/app/courses/new"]}>
        <Routes>
          <Route path="/app/courses/new" element={<CreateCoursePage />} />
          <Route path="/app/courses/:id/intake" element={<p>Intake page</p>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  expect(unexpected, "requests the test did not allow").toEqual([]);
  failCreate = false;
  holdCreate = false;
  vi.unstubAllGlobals();
});

const title = () => screen.getByRole("textbox", { name: "Course title" });
const submit = () => fireEvent.click(screen.getByRole("button", { name: /Create and continue|Creating/ }));

describe("CreateCoursePage", () => {
  it("has one page heading and keeps the action disabled until there is a title", () => {
    open();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Start a new course" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create and continue" })).toBeDisabled();
    fireEvent.change(title(), { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Create and continue" })).toBeDisabled();
  });

  it("presents an icon, supporting text and a hint tied to the title field without adding fields", () => {
    open();
    expect(screen.getByText("Give it a working title. You can fill in the rest next, or later.")).toBeInTheDocument();
    expect(title()).toHaveAttribute("aria-describedby", "create-course-hint");
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
  });

  it("points the title field at the error instead of the hint when creation fails", async () => {
    open();
    failCreate = true;
    fireEvent.change(title(), { target: { value: "My course" } });
    submit();
    await screen.findByRole("alert");
    expect(title()).toHaveAttribute("aria-describedby", "create-course-error");
    expect(title()).toHaveAttribute("aria-invalid", "true");
  });

  it("creates the course with the trimmed title and opens its intake", async () => {
    open();
    fireEvent.change(title(), { target: { value: "  Contracts for Freelancers  " } });
    submit();
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/app/courses/new-1/intake"));
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ title: "Contracts for Freelancers" });
  });

  it("keeps the typed title, shows a plain error and allows a retry when creation fails", async () => {
    open();
    failCreate = true;
    fireEvent.change(title(), { target: { value: "My course" } });
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not create the course. Please try again.");
    expect(screen.queryByText(/internal detail/)).toBeNull();
    expect(title()).toHaveValue("My course");
    expect(screen.getByTestId("location").textContent).toBe("/app/courses/new");

    failCreate = false;
    submit();
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/app/courses/new-1/intake"));
    expect(posts).toHaveLength(2);
  });

  it("creates one course for repeated submits", async () => {
    holdCreate = true;
    open();
    fireEvent.change(title(), { target: { value: "My course" } });
    submit();
    await waitFor(() => expect(posts).toHaveLength(1));
    const busy = screen.getByRole("button", { name: "Creating..." });
    expect(busy).toHaveAttribute("aria-busy", "true");
    fireEvent.click(busy);
    fireEvent.submit(title().closest("form") as HTMLFormElement);
    expect(posts).toHaveLength(1);
    release();
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/app/courses/new-1/intake"));
    expect(posts).toHaveLength(1);
  });
});
