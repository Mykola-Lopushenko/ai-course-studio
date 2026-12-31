import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScriptVersion } from "@ai-course-builder/shared";
import { LessonWorkspacePage } from "./LessonWorkspacePage";
import { renderInDataRouter } from "../../tests/dataRouterHelpers";
import { COURSE_ID, TWO_MODULES, courseFixture, outlineFixture } from "../../tests/studioHelpers";
import { LocationProbe, jsonResponse } from "../../tests/shellHelpers";

/** UX-3C.5A.5A (G5): lesson switching keeps each lesson's editor state separate and never loses an unsaved edit silently. */

const NOW = "2026-01-01T00:00:00.000Z";

function script(lessonId: string, lessonTitle: string): ScriptVersion {
  return {
    id: `script-${lessonId}`,
    lessonId,
    courseId: COURSE_ID,
    outlineVersionId: "outline-1",
    generationJobId: null,
    version: 1,
    lessonTitle,
    objectives: ["An objective"],
    content: `Body of ${lessonTitle}.`,
    sections: [{ id: `section-${lessonId}`, heading: "Intro", content: `Body of ${lessonTitle}.` }],
    sourceReferences: [],
    richText: null,
    instructions: null,
    status: "in_review",
    wordCount: 10,
    durationSeconds: 60,
    approvedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as ScriptVersion;
}

const SCRIPTS: Record<string, ScriptVersion> = {
  "lesson-1": script("lesson-1", "First script title"),
  "lesson-2": script("lesson-2", "Second script title"),
};

const requests: string[] = [];

function stubApi() {
  requests.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push(`${method} ${url.pathname}`);
      if (url.pathname === `/api/courses/${COURSE_ID}`) return jsonResponse({ course: courseFixture() });
      if (url.pathname.endsWith("/outline-versions/current")) return jsonResponse({ outline: outlineFixture("approved", TWO_MODULES) });
      const scriptMatch = /\/lessons\/([^/]+)\/scripts\/current$/.exec(url.pathname);
      if (scriptMatch) return jsonResponse({ script: SCRIPTS[scriptMatch[1]!] ?? null });
      if (url.pathname.includes("/scripts")) return jsonResponse({ versions: [], approvedVersionId: null });
      if (url.pathname.includes("/slides/current")) return jsonResponse({ deck: null });
      return jsonResponse({});
    }),
  );
}

function open(lessonId = "lesson-1") {
  stubApi();
  return renderInDataRouter(
    [
      {
        path: "/app/courses/:courseId/lessons/:lessonId",
        element: (
          <>
            <LessonWorkspacePage />
            <LocationProbe />
          </>
        ),
      },
    ],
    { route: `/app/courses/${COURSE_ID}/lessons/${lessonId}` },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function startEditing() {
  fireEvent.click(await screen.findByRole("button", { name: /edit script/i }));
  return screen.findByLabelText(/lesson title/i);
}

describe("Lesson workspace - switching lessons", () => {
  it("switches immediately when nothing is being edited", async () => {
    open();
    await screen.findByText("Body of First script title.");
    fireEvent.click(screen.getByRole("button", { name: /next lesson/i }));
    expect(await screen.findByText("Body of Second script title.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("holds an unsaved script edit when moving to another lesson; Stay preserves the lesson and the draft", async () => {
    open();
    const titleInput = await startEditing();
    fireEvent.change(titleInput, { target: { value: "My unsaved title" } });

    fireEvent.click(screen.getByRole("button", { name: /next lesson/i }));
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("location")).toHaveTextContent("/lessons/lesson-1");
    expect(screen.getByLabelText(/lesson title/i)).toHaveValue("My unsaved title");
  });

  it("Discard and leave moves to the other lesson, and none of the draft leaks into it", async () => {
    open();
    const titleInput = await startEditing();
    fireEvent.change(titleInput, { target: { value: "My unsaved title" } });

    fireEvent.click(screen.getByRole("button", { name: /next lesson/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard and leave" }));

    expect(await screen.findByText("Body of Second script title.")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/lessons/lesson-2");
    // The editor of lesson 1 is gone; lesson 2 shows its own read view with no editor and none of the typed text.
    expect(screen.queryByLabelText(/lesson title/i)).toBeNull();
    expect(screen.queryByDisplayValue("My unsaved title")).toBeNull();
    // Opening lesson 2's editor starts from lesson 2's own script.
    expect(await startEditing()).toHaveValue("Second script title");
    expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
  });
});

describe("Lesson workspace - browser unload warning for manual script edits", () => {
  const unloadPrevented = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("warns only while the edit form holds a real change, and not after Cancel closes it", async () => {
    open();
    const titleInput = await startEditing();
    expect(unloadPrevented()).toBe(false);

    fireEvent.change(titleInput, { target: { value: "My unsaved title" } });
    expect(unloadPrevented()).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByLabelText(/lesson title/i)).toBeNull());
    expect(unloadPrevented()).toBe(false);
  });

  it("is disarmed after an explicit discard and leave", async () => {
    open();
    const titleInput = await startEditing();
    fireEvent.change(titleInput, { target: { value: "My unsaved title" } });
    expect(unloadPrevented()).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /next lesson/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard and leave" }));
    await screen.findByText("Body of Second script title.");
    expect(unloadPrevented()).toBe(false);
  });

  it("is disarmed when the page unmounts with the form open", async () => {
    const { unmount } = open();
    const titleInput = await startEditing();
    fireEvent.change(titleInput, { target: { value: "My unsaved title" } });
    expect(unloadPrevented()).toBe(true);
    unmount();
    expect(unloadPrevented()).toBe(false);
  });
});
