import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CourseDetail } from "@ai-course-builder/shared";
import { COURSE_ID, courseFixture } from "../../../tests/studioHelpers";
import { makeClient } from "../../../tests/shellHelpers";
import { sourceFixture, stubSourcesApi } from "../../../tests/sourcesHelpers";
import { SetupTabs } from "./SetupTabs";

let api: ReturnType<typeof stubSourcesApi>;

afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(overrides: Partial<CourseDetail> = {}, sources = [sourceFixture({ title: "Example article" })]) {
  api = stubSourcesApi({ sources });
  return render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter>
        <SetupTabs course={courseFixture({ id: COURSE_ID, ...overrides })} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const tab = (name: string) => screen.getByRole("tab", { name });
const detailsTab = () => tab("Course details");
const sourcesTab = () => tab("Sources & materials");

describe("SetupTabs semantics", () => {
  it("renders a labelled tablist with two tabs, the first selected, and one visible tabpanel", () => {
    setup();
    expect(screen.getByRole("tablist", { name: "Setup sections" })).toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(detailsTab()).toHaveAttribute("aria-selected", "true");
    expect(sourcesTab()).toHaveAttribute("aria-selected", "false");
    expect(detailsTab()).toHaveAttribute("tabindex", "0");
    expect(sourcesTab()).toHaveAttribute("tabindex", "-1");
    const panels = screen.getAllByRole("tabpanel");
    expect(panels).toHaveLength(1);
    expect(panels[0]).toHaveAccessibleName("Course details");
    expect(detailsTab().getAttribute("aria-controls")).toBe(panels[0].id);
  });

  it("starts on Course details, and (by design) loads the source list once on mount even before the Sources tab is opened", async () => {
    setup();
    expect(screen.getByRole("link", { name: "Edit course details" })).toBeVisible();
    await waitFor(() => expect(api.calls("GET")).toHaveLength(1));
  });

  it("switches panels on click and keeps exactly one panel exposed", async () => {
    setup();
    fireEvent.click(sourcesTab());
    expect(sourcesTab()).toHaveAttribute("aria-selected", "true");
    const panels = screen.getAllByRole("tabpanel");
    expect(panels).toHaveLength(1);
    expect(panels[0]).toHaveAccessibleName("Sources & materials");
    expect(await screen.findByText("Example article")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Edit course details" })).toBeNull();
  });

  it("supports arrow, Home and End keys with focus following selection", () => {
    setup();
    detailsTab().focus();
    fireEvent.keyDown(detailsTab(), { key: "ArrowRight" });
    expect(sourcesTab()).toHaveAttribute("aria-selected", "true");
    expect(sourcesTab()).toHaveFocus();
    fireEvent.keyDown(sourcesTab(), { key: "ArrowRight" });
    expect(detailsTab()).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(detailsTab(), { key: "ArrowLeft" });
    expect(sourcesTab()).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(sourcesTab(), { key: "Home" });
    expect(detailsTab()).toHaveFocus();
    fireEvent.keyDown(detailsTab(), { key: "End" });
    expect(sourcesTab()).toHaveFocus();
  });
});

describe("SetupTabs with completed intake", () => {
  it("lists sources in the Sources tab and fetches them once", async () => {
    setup();
    fireEvent.click(sourcesTab());
    await screen.findByText("Example article");
    expect(api.calls("GET")).toHaveLength(1);
  });

  it("does not refetch or remount the Sources panel when switching tabs back and forth", async () => {
    setup();
    fireEvent.click(sourcesTab());
    await screen.findByText("Example article");
    fireEvent.click(detailsTab());
    fireEvent.click(sourcesTab());
    fireEvent.click(detailsTab());
    fireEvent.click(sourcesTab());
    expect(api.calls("GET")).toHaveLength(1);
    expect(api.calls("POST")).toHaveLength(0);
  });

  it("keeps an open source's expanded note and the Course details disclosure state across tab switches", async () => {
    const note = `${"Long note text for the audience. ".repeat(20)}End.`;
    setup({}, [sourceFixture({ kind: "note", url: null, title: null, noteText: note })]);
    fireEvent.click(detailsTab());
    fireEvent.click(screen.getByRole("button", { name: "View details for teaching approach" }));
    fireEvent.click(sourcesTab());
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    fireEvent.click(detailsTab());
    expect(screen.getByRole("button", { name: "View details for teaching approach" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(sourcesTab());
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  });

  it("exposes no focusable controls from the inactive panel", async () => {
    setup();
    fireEvent.click(sourcesTab());
    await screen.findByText("Example article");
    expect(screen.queryByRole("link", { name: "Edit course details" })).toBeNull();
    expect(screen.queryByRole("button", { name: "View details for teaching approach" })).toBeNull();
    fireEvent.click(detailsTab());
    expect(screen.queryByRole("button", { name: "Add link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload file" })).toBeNull();
  });

  it("shows previously saved intake references separately and read-only", async () => {
    setup({ intakeDraft: { researchAndSources: { sourceLinks: ["https://legacy.example/a"], sourceNotes: "Legacy note" } } });
    fireEvent.click(sourcesTab());
    await screen.findByText("Example article");
    fireEvent.click(screen.getByRole("button", { name: "Show saved references" }));
    expect(screen.getByText("https://legacy.example/a")).toBeVisible();
    expect(screen.getByText("Legacy note")).toBeVisible();
    expect(screen.getByRole("link", { name: "Edit in intake" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/intake`);
    expect(api.calls("POST")).toHaveLength(0);
  });
});

describe("SetupTabs before intake is complete", () => {
  it("explains why Sources is unavailable and never mounts or fetches the panel", () => {
    setup({ intakeCompletedAt: null });
    fireEvent.click(sourcesTab());
    const panel = screen.getByRole("tabpanel", { name: "Sources & materials" });
    expect(within(panel).getByRole("heading", { level: 2, name: "Finish intake to add sources" })).toBeVisible();
    expect(within(panel).getByRole("link", { name: "Continue intake" })).toHaveAttribute("href", `/app/courses/${COURSE_ID}/intake`);
    expect(screen.queryByRole("button", { name: "Add link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload file" })).toBeNull();
    expect(api.requests).toHaveLength(0);
  });

  it("makes no request at all for an incomplete course, even after switching tabs", async () => {
    setup({ intakeCompletedAt: null });
    fireEvent.click(sourcesTab());
    fireEvent.click(detailsTab());
    await waitFor(() => expect(screen.getByRole("link", { name: "Continue setup" })).toBeVisible());
    expect(api.requests).toHaveLength(0);
    expect(screen.queryByText(/%/)).toBeNull();
  });
});
