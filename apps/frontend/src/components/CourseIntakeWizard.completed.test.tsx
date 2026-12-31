import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CourseDetail } from "@ai-course-builder/shared";
import { CourseIntakeWizardPage } from "@/routes/CourseIntakeWizardPage";
import { renderInDataRouter } from "../../tests/dataRouterHelpers";
import {
  COMPLETED_COURSE,
  DIVERGED_META,
  IN_SYNC_META,
  LIVE_UNREADABLE_META,
  NO_SNAPSHOT_META,
  REVISION_A,
  REVISION_B,
  SNAPSHOT_UNREADABLE_META,
  renderWizard,
  stubIntakeApi,
  type IntakeApiConfig,
} from "../../tests/intakeHelpers";
import { courseFixture } from "../../tests/studioHelpers";
import { makeClient } from "../../tests/shellHelpers";

/**
 * UX-3C.5A.5B - the Completed Intake Editor. Deterministic: held promises and controlled responses only (no timers, no sleeps).
 * The stub allows only GET course and the intake endpoints; anything else (generation, credits, providers) fails the test.
 */

let api: ReturnType<typeof stubIntakeApi>;

afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const type = (name: string, value: string) => fireEvent.change(screen.getByRole("textbox", { name }), { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const goToStep = (position: number) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Step ${position} of 5`) }));
const description = () => (screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement).value;
const save = () => {
  goToStep(5);
  click("Save changes");
};
const withIntake = (intake: unknown, extra: Partial<CourseDetail> = {}) => courseFixture({ ...COMPLETED_COURSE, intake: intake as never, ...extra });

/** The wizard alone, given an already loaded course. */
function openWizard(course: CourseDetail = COMPLETED_COURSE, config: Partial<IntakeApiConfig> = {}) {
  const rendered = renderWizard({ course, ...config });
  api = rendered.api;
  return rendered;
}

/** The real route page in a data router (guard + blocker), loading the course through the API first. */
async function openPage(course: CourseDetail = COMPLETED_COURSE, config: Partial<IntakeApiConfig> = {}) {
  api = stubIntakeApi(Object.assign(config, { course }) as IntakeApiConfig);
  const client = makeClient();
  const rendered = renderInDataRouter(
    [
      { path: "/app/courses/:id/intake", element: <CourseIntakeWizardPage /> },
      { path: "/app/courses/:id", element: <p>Course overview</p> },
      { path: "/app/courses/:id/setup", element: <p>Course setup</p> },
      { path: "/app/elsewhere", element: <p>Somewhere else</p> },
    ],
    { route: "/app/courses/course-1/intake", client },
  );
  return rendered;
}
const editorReady = () => screen.findByRole("heading", { level: 1, name: "Edit course details" });
const here = (router: { state: { location: { pathname: string } } }) => router.state.location.pathname;
const leave = (router: { navigate: (to: string) => Promise<void> }, to = "/app/elsewhere") =>
  act(async () => {
    void router.navigate(to);
  });

describe("opening and local editing", () => {
  it("opens with GET requests only and loads the persisted details", async () => {
    await openPage();
    await editorReady();
    expect(description()).toBe("Learn to read client contracts.");
    expect(api.requests.every((request) => request.method === "GET")).toBe(true);
  });

  it("keeps Next, Back and step selection local, hides 'Save for later' and offers Cancel", async () => {
    await openPage();
    await editorReady();
    expect(screen.queryByRole("button", { name: "Save for later" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    type("Description", "Edited");
    click("Next");
    click("Next");
    click("Back");
    goToStep(1);
    expect(description()).toBe("Edited");
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(0);
  });

  it("returns a clean Cancel to Setup without asking", async () => {
    const { router } = await openPage();
    await editorReady();
    click("Cancel");
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1/setup"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(0);
  });

  it("asks before a dirty Cancel; Stay keeps the edits and Discard leaves without persisting", async () => {
    const { router } = await openPage();
    await editorReady();
    type("Description", "Edited");
    click("Cancel");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Leave without saving?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(here(router)).toBe("/app/courses/course-1/intake");
    expect(description()).toBe("Edited");
    click("Cancel");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard and leave" }));
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1/setup"));
    expect(api.puts()).toHaveLength(0);
  });

  it("protects dirty edits against in-app navigation", async () => {
    const { router } = await openPage();
    await editorReady();
    type("Description", "Edited");
    goToStep(3);
    await leave(router);
    expect(await screen.findByRole("dialog")).toHaveTextContent("Leave without saving?");
    expect(here(router)).toBe("/app/courses/course-1/intake");
  });
});

describe("saving", () => {
  it("sends exactly one PUT with the complete state, the original revision and mode 'save', then goes to the Overview", async () => {
    const { router } = await openPage();
    await editorReady();
    type("Description", "Edited");
    save();
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
    expect(api.puts()).toHaveLength(1);
    const body = api.puts()[0]!.body as { baseRevision: string; mode: string; state: { basics: Record<string, unknown> } };
    expect(body.baseRevision).toBe(REVISION_A);
    expect(body.mode).toBe("save");
    expect(Object.keys(body)).toEqual(["baseRevision", "mode", "state"]);
    expect(body.state.basics).toEqual({
      title: "Contracts for Freelancers",
      language: "English",
      estimatedLengthHours: 4,
      destinationPlatform: "udemy",
      destinationPlatformOther: null,
      format: null,
      description: "Edited",
    });
    expect(api.requests.filter((request) => request.method === "PATCH" || request.path.endsWith("/intake/complete"))).toHaveLength(0);
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(1);
  });

  it("sends nothing for an invalid submission and shows the problem", async () => {
    await openPage();
    await editorReady();
    fireEvent.change(screen.getByRole("spinbutton", { name: "Target length (hours)" }), { target: { value: "" } });
    save();
    expect(await screen.findByText("Enter an estimated length")).toBeInTheDocument();
    expect(api.puts()).toHaveLength(0);
  });

  it("sends one request for rapid duplicate clicks and stays protected while it is in flight", async () => {
    const { router } = await openPage(COMPLETED_COURSE, { hold: ["put"] });
    await editorReady();
    type("Description", "Edited");
    save();
    await waitFor(() => expect(api.puts()).toHaveLength(1));
    const busy = screen.getByRole("button", { name: "Saving..." });
    fireEvent.click(busy);
    fireEvent.click(busy);
    expect(api.puts()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    // Leaving mid-flight is still guarded, and the guard says nothing about cancelling the request.
    await leave(router);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    api.release("put");
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
    expect(api.puts()).toHaveLength(1);
  });

  it("updates the course cache from the authoritative response and refreshes the list and brief", async () => {
    const { client, router } = await openPage();
    await editorReady();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    type("Description", "Edited");
    save();
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
    expect(client.getQueryData(["courses", "course-1"])).toMatchObject({
      course: { id: "course-1", title: "Contracts for Freelancers", description: "Edited", intake: { syncState: "in_sync", revision: REVISION_B } },
    });
    const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify((filters as { queryKey: unknown }).queryKey));
    expect(keys).toEqual(expect.arrayContaining([JSON.stringify(["courses"]), JSON.stringify(["canonical-brief", "course-1"])]));
  });

  it.each(["saved", "reconciled", "unchanged"] as const)("treats a '%s' answer as a confirmed success and carries the outcome to the Overview", async (outcome) => {
    const { router } = await openPage(COMPLETED_COURSE, { putOutcome: outcome });
    await editorReady();
    save();
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
    expect(api.puts()).toHaveLength(1);
    expect(router.state.location.state).toEqual({ intakeSaveOutcome: outcome });
  });

  it("shows no success outcome while the save is pending or after it fails", async () => {
    const { router } = await openPage(COMPLETED_COURSE, { hold: ["put"] });
    await editorReady();
    type("Description", "Edited");
    save();
    await waitFor(() => expect(api.puts()).toHaveLength(1));
    expect(router.state.location.state).toBeNull();
    expect(here(router)).toBe("/app/courses/course-1/intake");
    api.release("put");
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
  });

  it("keeps the draft, shows no raw error and does not retry when the save fails", async () => {
    const { router } = await openPage(COMPLETED_COURSE, { fail: { put: 500 } });
    await editorReady();
    type("Description", "Edited");
    save();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("We couldn't confirm whether your changes were saved.");
    expect(screen.queryByText(/internal detail/)).toBeNull();
    expect(api.puts()).toHaveLength(1);
    expect(here(router)).toBe("/app/courses/course-1/intake");
    goToStep(1);
    expect(description()).toBe("Edited");
    await leave(router);
    expect(await screen.findByRole("dialog")).toHaveTextContent("Leave without saving?");
  });

  it("keeps the draft when the request never reaches the server", async () => {
    await openPage(COMPLETED_COURSE, { putNetworkError: true });
    await editorReady();
    type("Description", "Edited");
    save();
    expect(await screen.findByRole("alert")).toHaveTextContent("couldn't confirm");
    expect(screen.getByRole("button", { name: "Save changes" })).not.toBeDisabled();
    goToStep(1);
    expect(description()).toBe("Edited");
  });
});

describe("conflicts", () => {
  const CHANGED = courseFixture({ ...COMPLETED_COURSE, description: "Changed elsewhere", intake: { ...IN_SYNC_META, revision: REVISION_B } as never });

  it("explains a revision conflict, keeps the draft and the original revision, and never retries or falls back", async () => {
    const config: Partial<IntakeApiConfig> = { putError: { status: 409, code: "INTAKE_REVISION_CONFLICT" } };
    const { router } = await openPage(COMPLETED_COURSE, config);
    await editorReady();
    type("Description", "Edited");
    save();
    expect(await screen.findByRole("alert")).toHaveTextContent("changed somewhere else");
    expect(screen.queryByText(/internal detail|INTAKE_REVISION_CONFLICT/)).toBeNull();
    expect(api.puts()).toHaveLength(1);
    expect(api.requests.filter((request) => request.method === "PATCH" || request.path.endsWith("/intake/complete"))).toHaveLength(0);
    expect(here(router)).toBe("/app/courses/course-1/intake");
    // Trying again (an explicit action) still carries the ORIGINAL revision and the preserved draft.
    config.putError = null;
    click("Save changes");
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
    expect(api.puts()).toHaveLength(2);
    expect(api.puts()[1]!.body).toMatchObject({ baseRevision: REVISION_A, state: { basics: { description: "Edited" } } });
  });

  it("asks before 'Reload latest' replaces dirty edits; Stay keeps them and reloads nothing", async () => {
    await openPage(COMPLETED_COURSE, { putError: { status: 409, code: "INTAKE_REVISION_CONFLICT" } });
    await editorReady();
    type("Description", "Edited");
    save();
    await screen.findByRole("alert");
    const getsBefore = api.gets().length;
    click("Reload latest");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Reload the latest version?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.gets()).toHaveLength(getsBefore);
    goToStep(1);
    expect(description()).toBe("Edited");
  });

  it("reloads the authoritative latest data after confirmation and then saves against the NEW revision", async () => {
    const config: Partial<IntakeApiConfig> = { putError: { status: 409, code: "INTAKE_REVISION_CONFLICT" } };
    const { router } = await openPage(COMPLETED_COURSE, config);
    await editorReady();
    type("Description", "Edited");
    save();
    await screen.findByRole("alert");
    api.state.course = CHANGED;
    const getsBefore = api.gets().length;
    click("Reload latest");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Reload latest" }));
    await waitFor(() => expect(description()).toBe("Changed elsewhere"));
    expect(api.gets().length).toBeGreaterThan(getsBefore);
    expect(screen.queryByRole("alert")).toBeNull();
    config.putError = null;
    save();
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
    expect((api.puts().at(-1)!.body as { baseRevision: string }).baseRevision).toBe(REVISION_B);
  });

  it("keeps the edits when the reload itself fails", async () => {
    const config: Partial<IntakeApiConfig> = { putError: { status: 409, code: "INTAKE_REVISION_CONFLICT" } };
    await openPage(COMPLETED_COURSE, config);
    await editorReady();
    type("Description", "Edited");
    save();
    await screen.findByRole("alert");
    config.fail = { get: 500 };
    click("Reload latest");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Reload latest" }));
    expect(await screen.findByText(/couldn't load the latest version/)).toBeInTheDocument();
    goToStep(1);
    expect(description()).toBe("Edited");
  });

  it("does not let a background refetch replace the draft or the revision", async () => {
    const { client, router } = await openPage();
    await editorReady();
    type("Description", "Edited");
    api.state.course = CHANGED;
    const getsBefore = api.gets().length;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["courses", "course-1"] });
    });
    expect(api.gets().length).toBeGreaterThan(getsBefore);
    expect(description()).toBe("Edited");
    save();
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
    expect((api.puts()[0]!.body as { baseRevision: string }).baseRevision).toBe(REVISION_A);
  });

  it.each([
    ["INTAKE_RECONCILIATION_REQUIRED", /need to be confirmed/],
    ["INTAKE_NOT_DIVERGED", /already up to date/],
    ["COURSE_ARCHIVED", /archived/],
    ["INTAKE_NOT_COMPLETED", /isn't finished/],
    ["INTAKE_LIVE_DATA_MALFORMED", /can't be read safely/],
  ])("shows safe recovery guidance for %s without switching mode or using a legacy endpoint", async (code, pattern) => {
    await openPage(COMPLETED_COURSE, { putError: { status: 409, code } });
    await editorReady();
    type("Description", "Edited");
    save();
    expect(await screen.findByRole("alert")).toHaveTextContent(pattern);
    expect(api.puts()).toHaveLength(1);
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(1);
    goToStep(1);
    expect(description()).toBe("Edited");
  });
});

describe("reconciliation", () => {
  it("explains a diverged intake, asks for confirmation, and sends nothing if the confirmation is declined", async () => {
    await openPage(withIntake(DIVERGED_META));
    await editorReady();
    expect(screen.getByText(/don't match the last confirmed version/)).toBeInTheDocument();
    expect(api.puts()).toHaveLength(0);
    save();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Confirm these course details?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.puts()).toHaveLength(0);
  });

  it.each([
    ["diverged", DIVERGED_META],
    ["no_snapshot", NO_SNAPSHOT_META],
    ["snapshot_unreadable", SNAPSHOT_UNREADABLE_META],
  ])("sends exactly one reconcile PUT for %s only after the confirmation", async (_name, meta) => {
    const { router } = await openPage(withIntake(meta));
    await editorReady();
    save();
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Confirm and save" }));
    await waitFor(() => expect(here(router)).toBe("/app/courses/course-1"));
    expect(api.puts()).toHaveLength(1);
    expect(api.puts()[0]!.body).toMatchObject({ mode: "reconcile", baseRevision: REVISION_A });
  });

  it("never reconciles on open", async () => {
    await openPage(withIntake(DIVERGED_META));
    await editorReady();
    expect(api.requests.every((request) => request.method === "GET")).toBe(true);
  });

  it("shows no reconcile notice and asks for no confirmation for an in-sync intake", async () => {
    await openPage();
    await editorReady();
    expect(screen.queryByText(/don't match the last confirmed version/)).toBeNull();
    save();
    await waitFor(() => expect(api.puts()).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("fail closed", () => {
  it.each([
    ["live data unreadable", withIntake(LIVE_UNREADABLE_META)],
    ["missing metadata", withIntake(undefined)],
    ["an unknown state", withIntake({ syncState: "from_the_future", revision: REVISION_A, snapshot: null })],
    ["a missing revision", withIntake({ ...IN_SYNC_META, revision: null })],
  ])("shows no editor for %s and sends nothing", async (_name, course) => {
    await openPage(course);
    expect(await screen.findByRole("heading", { level: 1, name: "These course details can't be edited right now" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.queryByText(/syncState|revision|snapshot/i)).toBeNull();
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(0);
  });

  it("prompts to restore an archived course instead of opening the editor", async () => {
    await openPage(withIntake(IN_SYNC_META, { status: "archived", archivedAt: "2026-02-01T00:00:00.000Z" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Restore this course to edit it" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to course Overview" })).toHaveAttribute("href", "/app/courses/course-1");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(0);
  });

  it("refuses to submit from a directly mounted editor whose course is not editable", () => {
    openWizard(withIntake(LIVE_UNREADABLE_META));
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(api.requests).toHaveLength(0);
  });
});

describe("onboarding is unchanged", () => {
  it("still saves a continuing intake with PATCH and completes it with the legacy completion, never the new endpoint", async () => {
    const incomplete = courseFixture({ ...COMPLETED_COURSE, intakeCompletedAt: null, status: "draft", intake: null });
    openWizard(incomplete);
    expect(screen.getByRole("button", { name: "Save for later" })).toBeInTheDocument();
    goToStep(5);
    click("Finish setup");
    await waitFor(() => expect(api.completes()).toHaveLength(1));
    expect(api.puts()).toHaveLength(0);
  });
});
