import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPLETED_COURSE, REVISION_A, NEW_COURSE, VALID_COURSE, renderWizard, renderWizardPage } from "../../tests/intakeHelpers";
import { courseFixture } from "../../tests/studioHelpers";

let api: ReturnType<typeof renderWizard>["api"];

afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** `config` is passed through as-is, so a test can change `config.fail` between attempts. */
function open(course = VALID_COURSE, config: Parameters<typeof renderWizard>[0] = { course }) {
  const rendered = renderWizard(config);
  api = rendered.api;
  return rendered;
}

const textbox = (name: string | RegExp) => screen.getByRole("textbox", { name });
const type = (name: string | RegExp, value: string) => fireEvent.change(textbox(name), { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const next = () => click("Next");
const heading = () => screen.getByRole("heading", { level: 2 });
const stepButton = (position: number) => screen.getByRole("button", { name: new RegExp(`^Step ${position} of 5`) });
const location = () => screen.getByTestId("location").textContent;
const goToStep = (position: number) => fireEvent.click(stepButton(position));
const duration = () => screen.getByRole("spinbutton", { name: "Target length (hours)" });
const platform = () => screen.getByRole("combobox", { name: "Destination platform" });

describe("modes and structure", () => {
  it("shows a new course's setup title, the first step and an accessible five-step progress list", () => {
    open(NEW_COURSE);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Set up your course" })).toBeInTheDocument();
    expect(heading()).toHaveTextContent("Basics");
    const nav = screen.getByRole("navigation", { name: "Intake progress" });
    expect(within(nav).getAllByRole("button")).toHaveLength(5);
    expect(stepButton(1)).toHaveAttribute("aria-current", "step");
    expect(stepButton(2)).not.toHaveAttribute("aria-current");
  });

  it("titles an unfinished intake 'Continue' and a finished one 'Edit course details', with matching final actions", () => {
    open(VALID_COURSE);
    expect(screen.getByRole("heading", { level: 1, name: "Continue setting up your course" })).toBeInTheDocument();
    goToStep(5);
    expect(screen.getByRole("button", { name: "Finish setup" })).toBeInTheDocument();
  });

  it("uses edit wording for a completed intake and says nothing is regenerated automatically", () => {
    open(COMPLETED_COURSE);
    expect(screen.getByRole("heading", { level: 1, name: "Edit course details" })).toBeInTheDocument();
    goToStep(5);
    expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
    expect(screen.getByText(/not regenerated/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finish setup" })).toBeNull();
  });

  it("derives completed steps from real answers, not from position", () => {
    open(VALID_COURSE);
    // The first step has valid answers, but nothing has been visited yet beyond it, so no other step is "completed".
    expect(stepButton(2)).toHaveAccessibleName("Step 2 of 5: Audience, not completed");
    goToStep(2);
    expect(stepButton(1)).toHaveAccessibleName("Step 1 of 5: Basics, completed");
    expect(stepButton(2)).toHaveAccessibleName("Step 2 of 5: Audience, current");
    // A visited step whose answers are no longer valid is not completed.
    goToStep(1);
    expect(stepButton(1)).toHaveAccessibleName("Step 1 of 5: Basics, current");
    type("Course title", "");
    goToStep(2);
    expect(stepButton(1)).toHaveAccessibleName("Step 1 of 5: Basics, not completed");
  });

  it("treats every step of a finished intake as visited", () => {
    open(COMPLETED_COURSE);
    goToStep(5);
    expect(stepButton(1)).toHaveAccessibleName("Step 1 of 5: Basics, completed");
    expect(stepButton(4)).toHaveAccessibleName("Step 4 of 5: Research, completed");
  });
});

describe("field preservation and hydration", () => {
  it("shows every saved Basics value", () => {
    open(courseFixture({ ...VALID_COURSE, format: "Video course", destinationPlatform: "other", intakeDraft: { ...VALID_COURSE.intakeDraft, basics: { destinationPlatformOther: "Moodle" } } }));
    expect(textbox("Course title")).toHaveValue("Contracts for Freelancers");
    expect(textbox("Description")).toHaveValue("Learn to read client contracts.");
    // R5.FIX (English only): a read-only value, not an input of any kind.
    expect(screen.getByTestId("course-language")).toHaveTextContent("English");
    expect(screen.queryByRole("textbox", { name: "Language" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Language" })).toBeNull();
    expect(screen.queryByText(/spanish/i)).toBeNull();
    expect(duration()).toHaveValue(4);
    expect(platform()).toHaveValue("other");
    expect(textbox("Which platform?")).toHaveValue("Moodle");
    // The optional Format sits in a section that opens by itself because it holds a value.
    expect(screen.getByRole("button", { name: "Optional details" })).toHaveAttribute("aria-expanded", "true");
    expect(textbox("Format")).toHaveValue("Video course");
  });

  it("keeps optional sections closed while empty, but their fields stay in the document", () => {
    open(VALID_COURSE);
    const toggle = screen.getByRole("button", { name: "Optional details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("textbox", { name: "Format" })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(textbox("Format")).toHaveValue("");
  });

  it("shows the saved audience, outcomes, style and research answers on their steps", () => {
    open(
      courseFixture({
        ...VALID_COURSE,
        intakeDraft: {
          audienceAndGoals: { audienceExpertiseLevel: "advanced", learningOutcomes: ["Read", "Negotiate"], commercialGoal: "Lead magnet" },
          styleAndConstraints: {
            teachingStyle: "Practical",
            constraints: "No jargon",
            prohibitedContent: "Tax advice",
            knownCompetitors: ["Rival A", "Rival B"],
            userInstructions: "Use examples",
          },
          researchAndSources: { includeMarketResearch: true, sourceLinks: ["https://a.example/x"], sourceNotes: "Chapter 3" },
        },
      }),
    );
    goToStep(2);
    expect(textbox("Target audience")).toHaveValue("Freelance designers");
    expect(screen.getByRole("combobox", { name: "Audience expertise level" })).toHaveValue("advanced");
    expect(textbox("Learning outcome 1")).toHaveValue("Read");
    expect(textbox("Learning outcome 2")).toHaveValue("Negotiate");
    expect(textbox("Commercial goal")).toHaveValue("Lead magnet");

    goToStep(3);
    expect(screen.getByRole("button", { name: "Practical" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Friendly" })).toHaveAttribute("aria-pressed", "false");
    expect(textbox("Constraints")).toHaveValue("No jargon");
    expect(textbox("Prohibited content")).toHaveValue("Tax advice");
    expect(textbox("Competitor 1")).toHaveValue("Rival A");
    expect(textbox("Competitor 2")).toHaveValue("Rival B");
    expect(textbox("Anything else the AI should know?")).toHaveValue("Use examples");

    goToStep(4);
    expect(screen.getByRole("checkbox", { name: "Include market & competitor research" })).toBeChecked();
    expect(textbox("Link 1")).toHaveValue("https://a.example/x");
    expect(textbox("Notes")).toHaveValue("Chapter 3");
  });

  it("keeps a free-text teaching style as 'Custom' instead of relabelling it", () => {
    open(courseFixture({ ...VALID_COURSE, intakeDraft: { ...VALID_COURSE.intakeDraft, styleAndConstraints: { teachingStyle: "Warm and a little dry" } } }));
    goToStep(3);
    expect(screen.getByRole("button", { name: "Custom" })).toHaveAttribute("aria-pressed", "true");
    expect(textbox("Describe the style")).toHaveValue("Warm and a little dry");
    expect(screen.getByRole("button", { name: "Practical" })).toHaveAttribute("aria-pressed", "false");
  });

  it("shows all fields on the review step, including saved reference links and notes, and says plainly when nothing else was added", () => {
    open(courseFixture({ ...VALID_COURSE, intakeDraft: { ...VALID_COURSE.intakeDraft, researchAndSources: { sourceLinks: ["https://a.example/x"], sourceNotes: "Chapter 3" } } }));
    goToStep(5);
    expect(screen.getByRole("region", { name: "Research & Sources" })).toHaveTextContent("https://a.example/x");
    expect(screen.getByRole("region", { name: "Research & Sources" })).toHaveTextContent("Chapter 3");
    expect(within(screen.getByRole("region", { name: "Course summary" })).getByText("Udemy")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Course summary" })).getByText("4 hours")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Teaching style" })).toHaveTextContent("No constraints, prohibited content, competitors or instructions added.");
  });

  it("jumps from a review section's Edit button to that step without saving", () => {
    open(VALID_COURSE);
    goToStep(5);
    click("Edit Audience & Goals");
    expect(heading()).toHaveTextContent("Audience & Goals");
    expect(api.patches()).toHaveLength(0);
  });
});

describe("validation", () => {
  it("blocks Next on an incomplete first step, explains each field next to it and focuses the first problem", async () => {
    open(NEW_COURSE);
    next();
    expect(textbox("Description")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Description is required")).toBeInTheDocument();
    expect(screen.getByText("Enter an estimated length")).toBeInTheDocument();
    expect(screen.getByText("Choose an option.")).toBeInTheDocument();
    expect(textbox("Description")).toHaveAttribute("aria-describedby", "description-error");
    expect(textbox("Description")).toHaveAttribute("aria-required", "true");
    await waitFor(() => expect(duration()).toHaveFocus());
    expect(heading()).toHaveTextContent("Basics");
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(0);
  });

  it("validates the target length: zero, fractions and empty each get their own message", () => {
    open(VALID_COURSE);
    fireEvent.change(duration(), { target: { value: "0" } });
    next();
    expect(screen.getByText("Enter an estimated length greater than 0")).toBeInTheDocument();
    fireEvent.change(duration(), { target: { value: "2.5" } });
    next();
    expect(screen.getByText("Enter a whole number of hours.")).toBeInTheDocument();
    fireEvent.change(duration(), { target: { value: "" } });
    next();
    expect(screen.getByText("Enter an estimated length")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
  });

  it("clears a field's message as soon as that field is edited", () => {
    open(NEW_COURSE);
    next();
    expect(screen.getByText("Description is required")).toBeInTheDocument();
    type("Description", "Now filled in");
    expect(screen.queryByText("Description is required")).toBeNull();
    expect(textbox("Description")).not.toHaveAttribute("aria-invalid");
  });

  it("requires the custom platform name only when Other is chosen", async () => {
    open(VALID_COURSE);
    expect(screen.queryByRole("textbox", { name: "Which platform?" })).toBeNull();
    fireEvent.change(platform(), { target: { value: "other" } });
    next();
    expect(screen.getByText("Tell us which platform")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
    type("Which platform?", "Moodle");
    next();
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(api.patches()[0]!.body).toMatchObject({ destinationPlatform: "other", intakeDraft: { basics: { destinationPlatformOther: "Moodle" } } });
  });

  it("requires the audience, level and at least one outcome", () => {
    open(courseFixture({ ...VALID_COURSE, targetAudience: null, intakeDraft: null }));
    goToStep(2);
    next();
    expect(screen.getByText("Target audience is required")).toBeInTheDocument();
    expect(screen.getByText("Choose an option.")).toBeInTheDocument();
    expect(screen.getByText("Add at least one learning outcome")).toBeInTheDocument();
    expect(textbox("Learning outcome 1")).toHaveAttribute("aria-invalid", "true");
  });

  it("requires a teaching style and focuses the style group", async () => {
    open(courseFixture({ ...VALID_COURSE, intakeDraft: { audienceAndGoals: VALID_COURSE.intakeDraft?.audienceAndGoals } }));
    goToStep(3);
    next();
    expect(screen.getByText("Choose or describe a teaching style")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("group", { name: /Teaching style/ })).toHaveFocus());
    expect(api.patches()).toHaveLength(0);
  });

  it("applies the shared length limits to optional fields too", () => {
    open(VALID_COURSE);
    goToStep(2);
    fireEvent.click(screen.getByRole("button", { name: "Optional details" }));
    type("Commercial goal", "x".repeat(1001));
    next();
    expect(screen.getByText("Use 1000 characters or fewer.")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
  });

  it("requires a valid web address for each reference link and marks the exact row", () => {
    open(VALID_COURSE);
    goToStep(4);
    fireEvent.click(screen.getByRole("button", { name: "Reference links and notes" }));
    click("Add link");
    type("Link 1", "https://ok.example");
    click("Add link");
    type("Link 2", "not a link");
    next();
    expect(screen.getByText("Enter a full web address, for example https://example.com.")).toBeInTheDocument();
    expect(textbox("Link 2")).toHaveAttribute("aria-invalid", "true");
    expect(textbox("Link 1")).not.toHaveAttribute("aria-invalid");
    expect(api.patches()).toHaveLength(0);
  });
});

describe("persistence and navigation", () => {
  it("saves with the existing request when moving on, then shows the next step with focus on its heading", async () => {
    open(VALID_COURSE);
    next();
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(api.patches()).toHaveLength(1);
    expect(api.patches()[0]!.path).toBe("/api/courses/course-1/intake");
    expect(api.patches()[0]!.body).toEqual({
      title: "Contracts for Freelancers",
      estimatedLengthHours: 4,
      destinationPlatform: "udemy",
      description: "Learn to read client contracts.",
      targetAudience: "Freelance designers",
      intakeDraft: {
        audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["Read a contract"] },
        styleAndConstraints: { teachingStyle: "Practical" },
      },
    });
    // English only (R5.FIX): the language is never part of a save; the server defaults new courses to "en" (backend courseLanguage.englishOnly tests) and rejects any other value.
    expect(api.patches()[0]!.body).not.toHaveProperty("language");
    await waitFor(() => expect(heading()).toHaveFocus());
    expect(stepButton(2)).toHaveAttribute("aria-current", "step");
  });

  it("saves when going Back, and not when using the progress bar", async () => {
    open(VALID_COURSE);
    goToStep(3);
    expect(api.patches()).toHaveLength(0);
    click("Back");
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(api.patches()).toHaveLength(1);
  });

  it("does not show the first step a Back button", () => {
    open(VALID_COURSE);
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("'Save for later' saves incomplete answers (no validation) and then leaves for the course library", async () => {
    open(NEW_COURSE);
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect(api.patches()).toHaveLength(1);
    expect(api.patches()[0]!.body).toMatchObject({ title: "Contracts for Freelancers" });
    expect(api.patches()[0]!.body).not.toHaveProperty("language"); // R5.FIX: never sent
  });

  it("sends an empty string when a saved optional value was cleared, and nothing for one that never existed", async () => {
    open(courseFixture({ ...VALID_COURSE, format: "Video course" }));
    type("Format", "");
    type("Description", "");
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    const body = api.patches()[0]!.body!;
    expect(body.format).toBe("");
    expect(body.description).toBe("");
  });

  it("does not send a field that was empty and is still empty", async () => {
    open(VALID_COURSE);
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect("format" in api.patches()[0]!.body!).toBe(false);
  });

  it("refuses to save a value the endpoint would reject and says why next to the field", () => {
    open(VALID_COURSE);
    type("Course title", "");
    click("Save for later");
    expect(screen.getByText("Enter a course title.")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
    expect(location()).toBe("/app/courses/course-1/intake");
  });

  it("takes the user to the step that owns a save problem", () => {
    open(VALID_COURSE);
    type("Course title", "");
    goToStep(2);
    click("Save for later");
    expect(heading()).toHaveTextContent("Basics");
    expect(screen.getByText("Enter a course title.")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
  });

  it("keeps the step, the typed values and the data when saving fails, and a retry then succeeds", async () => {
    const config = { course: VALID_COURSE, fail: { patch: 500 } as { patch?: number } };
    open(VALID_COURSE, config);
    type("Description", "Edited text that must survive");
    next();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("We couldn't save your progress. Your answers are still here - please try again.");
    expect(screen.queryByText(/internal detail/)).toBeNull();
    expect(heading()).toHaveTextContent("Basics");
    expect(textbox("Description")).toHaveValue("Edited text that must survive");
    expect(screen.getByRole("button", { name: "Next" })).not.toBeDisabled();

    config.fail = {};
    next();
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.patches()).toHaveLength(2);
    expect(api.patches()[1]!.body).toMatchObject({ description: "Edited text that must survive" });
  });

  it("does not leave the page or claim success when 'Save for later' fails", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, fail: { patch: 500 } });
    click("Save for later");
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't save your progress");
    expect(location()).toBe("/app/courses/course-1/intake");
  });

  it("a failed Back stays on the step", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, fail: { patch: 500 } });
    goToStep(2);
    click("Back");
    await screen.findByRole("alert");
    expect(heading()).toHaveTextContent("Audience & Goals");
  });

  it("sends one request for a repeated Next and blocks every other action while it is pending", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, hold: ["patch"] });
    next();
    await waitFor(() => expect(api.patches()).toHaveLength(1));
    const busy = screen.getByRole("button", { name: "Saving..." });
    expect(busy).toHaveAttribute("aria-busy", "true");
    fireEvent.click(busy);
    fireEvent.click(busy);
    expect(screen.getByRole("button", { name: "Save for later" })).toBeDisabled();
    expect(stepButton(3)).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save for later" }));
    expect(api.patches()).toHaveLength(1);
    api.release("patch");
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(api.patches()).toHaveLength(1);
  });

  it("warns before the browser unloads only while there are unsaved edits", async () => {
    open(VALID_COURSE);
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(unload()).toBe(false);
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    type("Description", "A change");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(unload()).toBe(true);
    next();
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(unload()).toBe(false);
  });

  it("keeps the warning when saving failed", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, fail: { patch: 500 } });
    type("Description", "A change");
    next();
    await screen.findByRole("alert");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
  });
});

describe("completion", () => {
  it("sends the same body as a save to the completion endpoint, then opens the course", async () => {
    open(VALID_COURSE);
    goToStep(5);
    click("Finish setup");
    await waitFor(() => expect(location()).toBe("/app/courses/course-1"));
    expect(api.completes()).toHaveLength(1);
    expect(api.completes()[0]!.path).toBe("/api/courses/course-1/intake/complete");
    expect(api.completes()[0]!.body).toEqual({
      title: "Contracts for Freelancers",
      estimatedLengthHours: 4,
      destinationPlatform: "udemy",
      description: "Learn to read client contracts.",
      targetAudience: "Freelance designers",
      intakeDraft: {
        audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["Read a contract"] },
        styleAndConstraints: { teachingStyle: "Practical" },
      },
    });
    expect(api.completes()[0]!.body).not.toHaveProperty("language"); // never sent, and there is no control that could change it
    expect(screen.queryByRole("textbox", { name: "Language" })).toBeNull();
    expect(api.patches()).toHaveLength(0);
  });

  it("saves changes to a finished intake with one revision-checked PUT and returns to the course", async () => {
    open(COMPLETED_COURSE);
    type("Description", "Edited");
    goToStep(5);
    click("Save changes");
    await waitFor(() => expect(location()).toBe("/app/courses/course-1"));
    expect(api.puts()).toHaveLength(1);
    expect(api.puts()[0]!.body).toMatchObject({ mode: "save", baseRevision: REVISION_A, state: { basics: { description: "Edited" } } });
    expect(api.completes()).toHaveLength(0);
    expect(api.patches()).toHaveLength(0);
  });

  it("sends nothing and shows the problems when the answers are incomplete, taking the user to the first one", async () => {
    open(courseFixture({ ...VALID_COURSE, intakeDraft: { audienceAndGoals: { audienceExpertiseLevel: "beginner" } } }));
    goToStep(5);
    click("Finish setup");
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(screen.getByText("Add at least one learning outcome")).toBeInTheDocument();
    expect(api.completes()).toHaveLength(0);
  });

  it("keeps everything and offers a retry when completion fails, without navigating", async () => {
    const config = { course: VALID_COURSE, fail: { complete: 500 } as { complete?: number } };
    open(VALID_COURSE, config);
    type("Description", "Typed before the failure");
    goToStep(5);
    click("Finish setup");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("We couldn't finish your setup. Your answers are still here - please try again.");
    expect(screen.queryByText(/internal detail/)).toBeNull();
    expect(location()).toBe("/app/courses/course-1/intake");
    expect(screen.getByRole("button", { name: "Finish setup" })).not.toBeDisabled();

    config.fail = {};
    click("Finish setup");
    await waitFor(() => expect(location()).toBe("/app/courses/course-1"));
    expect(api.completes()).toHaveLength(2);
    expect(api.completes()[1]!.body).toMatchObject({ description: "Typed before the failure" });
  });

  it("uses wording about saving changes when an edit fails", async () => {
    open(COMPLETED_COURSE, { course: COMPLETED_COURSE, fail: { put: 500 } });
    goToStep(5);
    click("Save changes");
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't confirm whether your changes were saved.");
  });

  it("sends one completion request for repeated clicks and disables the other actions while pending", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, hold: ["complete"] });
    goToStep(5);
    click("Finish setup");
    await waitFor(() => expect(api.completes()).toHaveLength(1));
    const busy = screen.getByRole("button", { name: "Finishing..." });
    expect(busy).toHaveAttribute("aria-busy", "true");
    fireEvent.click(busy);
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save for later" })).toBeDisabled();
    expect(api.completes()).toHaveLength(1);
    api.release("complete");
    await waitFor(() => expect(location()).toBe("/app/courses/course-1"));
    expect(api.completes()).toHaveLength(1);
  });
});

describe("editing lists", () => {
  const outcomes = () => screen.getAllByRole("textbox", { name: /^Learning outcome \d+$/ }).map((input) => (input as HTMLInputElement).value);

  it("adds, edits and removes outcomes without losing anything the user typed", () => {
    open(VALID_COURSE);
    goToStep(2);
    click("Add another outcome");
    expect(outcomes()).toEqual(["Read a contract", ""]);
    expect(textbox("Learning outcome 2")).toHaveFocus();
    type("Learning outcome 2", "Spot risky clauses");
    type("Learning outcome 1", "Read any client contract");
    expect(outcomes()).toEqual(["Read any client contract", "Spot risky clauses"]);

    click("Remove learning outcome 1");
    expect(outcomes()).toEqual(["Spot risky clauses"]);
    // The last remaining entry keeps its text, and an emptied required list still shows one input to type into.
    type("Learning outcome 1", "");
    expect(outcomes()).toEqual([""]);
    expect(screen.queryByRole("button", { name: "Remove learning outcome 1" })).toBeNull();
  });

  it("keeps row identity: editing one row never changes another, and a new row is inserted after the one Enter was pressed in", () => {
    open(courseFixture({ ...VALID_COURSE, intakeDraft: { ...VALID_COURSE.intakeDraft, audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["One", "Three"] } } }));
    goToStep(2);
    fireEvent.keyDown(textbox("Learning outcome 1"), { key: "Enter" });
    expect(outcomes()).toEqual(["One", "", "Three"]);
    expect(textbox("Learning outcome 2")).toHaveFocus();
    type("Learning outcome 2", "Two");
    expect(outcomes()).toEqual(["One", "Two", "Three"]);
  });

  it("does not add a row when Enter is pressed in an empty one", () => {
    open(VALID_COURSE);
    goToStep(2);
    click("Add another outcome");
    fireEvent.keyDown(textbox("Learning outcome 2"), { key: "Enter" });
    expect(outcomes()).toHaveLength(2);
  });

  it("saves trimmed entries and drops blank rows", async () => {
    open(VALID_COURSE);
    goToStep(2);
    click("Add another outcome");
    click("Add another outcome");
    type("Learning outcome 2", "  Second  ");
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect((api.patches()[0]!.body!.intakeDraft as { audienceAndGoals: { learningOutcomes: string[] } }).audienceAndGoals.learningOutcomes).toEqual(["Read a contract", "Second"]);
  });

  it("adds competitors and saves them in order; an untouched empty list is not sent", async () => {
    open(VALID_COURSE);
    goToStep(3);
    fireEvent.click(screen.getByRole("button", { name: "Optional details" }));
    expect(screen.queryByRole("textbox", { name: "Competitor 1" })).toBeNull();
    click("Add competitor");
    type("Competitor 1", "Rival A");
    click("Add competitor");
    type("Competitor 2", "Rival B");
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect(api.patches()[0]!.body!.intakeDraft).toMatchObject({ styleAndConstraints: { teachingStyle: "Practical", knownCompetitors: ["Rival A", "Rival B"] } });
  });

  it("never sends an untouched empty optional list", async () => {
    open(VALID_COURSE);
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    const draft = api.patches()[0]!.body!.intakeDraft as Record<string, Record<string, unknown>>;
    expect(draft.styleAndConstraints).not.toHaveProperty("knownCompetitors");
    expect(draft).not.toHaveProperty("researchAndSources");
  });

  it("saves an emptied saved list as an empty list, so removing the last link really removes it", async () => {
    open(courseFixture({ ...VALID_COURSE, intakeDraft: { ...VALID_COURSE.intakeDraft, researchAndSources: { sourceLinks: ["https://a.example/x"], sourceNotes: "Keep me" } } }));
    goToStep(4);
    click("Remove link 1");
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect((api.patches()[0]!.body!.intakeDraft as { researchAndSources: Record<string, unknown> }).researchAndSources).toEqual({ sourceLinks: [], sourceNotes: "Keep me" });
  });

  it("leaves saved legacy links and notes unchanged when the user does not touch them", async () => {
    open(courseFixture({ ...VALID_COURSE, intakeDraft: { ...VALID_COURSE.intakeDraft, researchAndSources: { includeMarketResearch: true, sourceLinks: ["https://a.example/x"], sourceNotes: "Chapter 3" } } }));
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect((api.patches()[0]!.body!.intakeDraft as { researchAndSources: unknown }).researchAndSources).toEqual({
      includeMarketResearch: true,
      sourceLinks: ["https://a.example/x"],
      sourceNotes: "Chapter 3",
    });
  });
});

describe("teaching style", () => {
  it("stores a chosen preset's label, and the custom text under Custom", async () => {
    open(courseFixture({ ...VALID_COURSE, intakeDraft: { audienceAndGoals: VALID_COURSE.intakeDraft?.audienceAndGoals } }));
    goToStep(3);
    fireEvent.click(screen.getByRole("button", { name: "Academic" }));
    expect(screen.getByRole("button", { name: "Academic" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    type("Describe the style", "Dry and precise");
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect(api.patches()[0]!.body!.intakeDraft).toMatchObject({ styleAndConstraints: { teachingStyle: "Dry and precise" } });
  });

  it("remembers typed custom text when a preset is chosen and Custom is chosen again", () => {
    open(VALID_COURSE);
    goToStep(3);
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    type("Describe the style", "Dry and precise");
    fireEvent.click(screen.getByRole("button", { name: "Friendly" }));
    expect(screen.queryByRole("textbox", { name: "Describe the style" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(textbox("Describe the style")).toHaveValue("Dry and precise");
  });
});

describe("optional research and instructions", () => {
  it("saves the market-research choice and the additional instructions only when touched", async () => {
    open(VALID_COURSE);
    goToStep(3);
    fireEvent.click(screen.getByRole("button", { name: "Optional details" }));
    type("Anything else the AI should know?", "Use real contracts");
    type("Constraints", "Keep it short");
    goToStep(4);
    fireEvent.click(screen.getByRole("checkbox", { name: "Include market & competitor research" }));
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect(api.patches()[0]!.body!.intakeDraft).toMatchObject({
      styleAndConstraints: { userInstructions: "Use real contracts", constraints: "Keep it short" },
      researchAndSources: { includeMarketResearch: true },
    });
  });

  it("points to Sources & materials for real sources instead of offering a second source manager", () => {
    open(VALID_COURSE);
    goToStep(4);
    fireEvent.click(screen.getByRole("button", { name: "Reference links and notes" }));
    expect(screen.getByText(/use Sources & materials in Setup after you finish/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /upload/i })).toBeNull();
  });
});

describe("the route page", () => {
  it("loads the course and then shows the wizard", async () => {
    const rendered = renderWizardPage({ course: VALID_COURSE });
    api = rendered.api;
    expect(await screen.findByRole("heading", { level: 1, name: "Continue setting up your course" })).toBeInTheDocument();
    expect(textbox("Course title")).toHaveValue("Contracts for Freelancers");
    expect(api.requests.filter((request) => request.method === "GET")).toHaveLength(1);
  });

  it("keeps the same title and the typed values after a save refreshes the course", async () => {
    const rendered = renderWizardPage({ course: NEW_COURSE });
    api = rendered.api;
    await screen.findByRole("heading", { level: 1, name: "Set up your course" });
    type("Description", "Typed first");
    fireEvent.change(duration(), { target: { value: "3" } });
    fireEvent.change(platform(), { target: { value: "udemy" } });
    next();
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    // The saved course now has progress (it would read as "continue"), but the visit keeps its title.
    expect(screen.getByRole("heading", { level: 1, name: "Set up your course" })).toBeInTheDocument();
    goToStep(1);
    expect(textbox("Description")).toHaveValue("Typed first");
  });

  it("shows the existing load error when the course cannot be read", async () => {
    const rendered = renderWizardPage({ course: VALID_COURSE, fail: { get: 500 } });
    api = rendered.api;
    expect(await screen.findByText("Could not load this course.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  });
});

/**
 * Clicks each button natively inside ONE act(), so React cannot render between the clicks, and records every button's
 * `aria-busy` right after each click. A recorded value other than null would mean the busy UI had already been committed,
 * i.e. the later clicks did not test the synchronous guard (see the limitation noted in the UX-3C.3-B.1 report).
 */
function clickTogether(...buttons: HTMLElement[]) {
  const busyAfterClick: (string | null)[] = [];
  act(() => {
    for (const button of buttons) {
      button.click();
      busyAfterClick.push(...buttons.map((candidate) => candidate.getAttribute("aria-busy")));
    }
  });
  return busyAfterClick;
}

describe("review hardening (UX-3C.3-B)", () => {
  const optionalDetails = () => fireEvent.click(screen.getByRole("button", { name: "Optional details" }));

  it("treats whitespace-only required answers as empty and sends nothing", () => {
    open(VALID_COURSE);
    type("Description", "   ");
    next();
    expect(screen.getByText("Description is required")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
  });

  it("treats a whitespace-only title as empty when saving", () => {
    open(VALID_COURSE);
    type("Course title", "   ");
    click("Save for later");
    expect(screen.getByText("Enter a course title.")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
  });

  it("clears a saved description that was replaced by spaces, instead of storing the spaces", async () => {
    open(VALID_COURSE);
    type("Description", "   ");
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect(api.patches()[0]!.body!.description).toBe("");
  });

  it("clears against the LATEST saved value: a value saved earlier in the same visit can be cleared again", async () => {
    const rendered = renderWizardPage({ course: courseFixture({ ...VALID_COURSE, format: null }) });
    api = rendered.api;
    await screen.findByRole("heading", { level: 1, name: "Continue setting up your course" });
    optionalDetails();
    type("Format", "Video");
    next();
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    click("Back");
    await waitFor(() => expect(heading()).toHaveTextContent("Basics"));
    expect(textbox("Format")).toHaveValue("Video");
    type("Format", "");
    next();
    await waitFor(() => expect(api.patches()).toHaveLength(3));
    expect(api.patches().map((patch) => patch.body!.format)).toEqual(["Video", "Video", ""]);
  });

  describe("a saved target length cannot be removed through the API", () => {
    const clearLength = () => fireEvent.change(duration(), { target: { value: "" } });
    const expectRefused = () => {
      expect(screen.getByText("A saved target length can't be removed. Enter a new length to save.")).toBeInTheDocument();
      expect(duration()).toHaveAttribute("aria-invalid", "true");
      expect(api.patches()).toHaveLength(0);
      expect(api.completes()).toHaveLength(0);
    };

    it("refuses Save for later, stays on the page and focuses the field", async () => {
      open(VALID_COURSE);
      clearLength();
      click("Save for later");
      expectRefused();
      expect(location()).toBe("/app/courses/course-1/intake");
      await waitFor(() => expect(duration()).toHaveFocus());
    });

    it("refuses Back and takes the user to the field, without moving on or sending anything", () => {
      open(VALID_COURSE);
      clearLength();
      goToStep(2);
      click("Back");
      expect(heading()).toHaveTextContent("Basics");
      expectRefused();
    });

    it("keeps Next, Finish and Save changes blocked by the required-length check, and a new value is then saveable", async () => {
      open(VALID_COURSE);
      clearLength();
      next();
      expect(screen.getByText("Enter an estimated length")).toBeInTheDocument();
      goToStep(5);
      click("Finish setup");
      expect(heading()).toHaveTextContent("Basics");
      expect(screen.getByText("Enter an estimated length")).toBeInTheDocument();
      expect(api.patches()).toHaveLength(0);
      expect(api.completes()).toHaveLength(0);
      fireEvent.change(duration(), { target: { value: "9" } });
      expect(screen.queryByText("Enter an estimated length")).toBeNull();
      click("Save for later");
      await waitFor(() => expect(location()).toBe("/app/courses"));
      expect(api.patches()[0]!.body).toMatchObject({ estimatedLengthHours: 9 });
    });

    it("blocks 'Save changes' for a finished course with the required-length check", () => {
      open(COMPLETED_COURSE);
      clearLength();
      goToStep(5);
      click("Save changes");
      expect(screen.getByText("Enter an estimated length")).toBeInTheDocument();
      expect(api.completes()).toHaveLength(0);
    });

    it("does not make a never-set length mandatory for a partial draft", async () => {
      open(NEW_COURSE);
      click("Save for later");
      await waitFor(() => expect(location()).toBe("/app/courses"));
      expect(api.patches()).toHaveLength(1);
      expect("estimatedLengthHours" in api.patches()[0]!.body!).toBe(false);
    });
  });

  it("does not count typing into an optional field and deleting it again as an unsaved change", () => {
    open(VALID_COURSE);
    goToStep(2);
    optionalDetails();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    type("Commercial goal", "Grow a list");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    type("Commercial goal", "");
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("locks every field while a save is pending and unlocks them afterwards", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, hold: ["patch"] });
    next();
    await waitFor(() => expect(api.patches()).toHaveLength(1));
    expect(textbox("Description")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Optional details" })).toBeDisabled();
    api.release("patch");
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(textbox("Target audience")).toBeEnabled();
  });

  it("locks the form while completion is pending, so nothing typed can be lost by the navigation", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, hold: ["complete"] });
    goToStep(5);
    click("Finish setup");
    await waitFor(() => expect(api.completes()).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Edit course details" })).toBeDisabled();
    api.release("complete");
    await waitFor(() => expect(location()).toBe("/app/courses/course-1"));
  });

  it("sends one request when Next is triggered twice before the screen can update", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, hold: ["patch"] });
    const button = screen.getByRole("button", { name: "Next" });
    const busy = clickTogether(button, button);
    expect(busy.every((value) => value === null)).toBe(true);
    await waitFor(() => expect(api.patches()).toHaveLength(1));
    api.release("patch");
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(api.patches()).toHaveLength(1);
  });

  it("runs only one of two different actions triggered in the same turn", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, hold: ["patch"] });
    const nextButton = screen.getByRole("button", { name: "Next" });
    const saveButton = screen.getByRole("button", { name: "Save for later" });
    const busy = clickTogether(nextButton, saveButton);
    expect(busy.every((value) => value === null)).toBe(true);
    await waitFor(() => expect(api.patches()).toHaveLength(1));
    api.release("patch");
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    expect(api.patches()).toHaveLength(1);
    expect(location()).toBe("/app/courses/course-1/intake");
  });

  it("sends one completion request when Finish is triggered twice before the screen can update", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, hold: ["complete"] });
    goToStep(5);
    const button = screen.getByRole("button", { name: "Finish setup" });
    const busy = clickTogether(button, button);
    expect(busy.every((value) => value === null)).toBe(true);
    await waitFor(() => expect(api.completes()).toHaveLength(1));
    api.release("complete");
    await waitFor(() => expect(location()).toBe("/app/courses/course-1"));
    expect(api.completes()).toHaveLength(1);
  });

  it("puts focus on the field a refused save is about", async () => {
    open(VALID_COURSE);
    type("Course title", "");
    click("Save for later");
    await waitFor(() => expect(textbox("Course title")).toHaveFocus());
  });

  it("keeps the wizard and the typed answers when the refresh after a save fails", async () => {
    const config: Parameters<typeof renderWizardPage>[0] = { course: VALID_COURSE, fail: {} };
    const rendered = renderWizardPage(config);
    api = rendered.api;
    await screen.findByRole("heading", { level: 1, name: "Continue setting up your course" });
    config.fail = { get: 500 };
    next();
    await waitFor(() => expect(heading()).toHaveTextContent("Audience & Goals"));
    await waitFor(() => expect(api.requests.filter((request) => request.method === "GET")).toHaveLength(2));
    // Let the failed refresh settle into the query's error state before looking at the page.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    type("Target audience", "Typed after the failed refresh");
    expect(screen.queryByText("Could not load this course.")).toBeNull();
    expect(textbox("Target audience")).toHaveValue("Typed after the failed refresh");
  });

  it("pastes several lines into learning outcomes as separate rows that are saved in order", async () => {
    open(VALID_COURSE);
    goToStep(2);
    fireEvent.click(screen.getByRole("button", { name: "Remove learning outcome 1" }));
    fireEvent.paste(textbox("Learning outcome 1"), { clipboardData: { getData: () => "Write a brief\nPrice a project\r\n\n  Say no politely  " } });
    expect(screen.getAllByRole("textbox", { name: /^Learning outcome \d+$/ }).map((input) => (input as HTMLInputElement).value)).toEqual([
      "Write a brief",
      "Price a project",
      "Say no politely",
    ]);
    click("Save for later");
    await waitFor(() => expect(location()).toBe("/app/courses"));
    expect((api.patches()[0]!.body!.intakeDraft as { audienceAndGoals: { learningOutcomes: string[] } }).audienceAndGoals.learningOutcomes).toEqual([
      "Write a brief",
      "Price a project",
      "Say no politely",
    ]);
  });

  it("marks the right link row when a blank row sits above the invalid one", () => {
    open(VALID_COURSE);
    goToStep(4);
    fireEvent.click(screen.getByRole("button", { name: "Reference links and notes" }));
    click("Add link");
    click("Add link");
    click("Add link");
    type("Link 2", "https://ok.example");
    type("Link 3", "not a link");
    next();
    expect(textbox("Link 3")).toHaveAttribute("aria-invalid", "true");
    expect(textbox("Link 2")).not.toHaveAttribute("aria-invalid");
    expect(textbox("Link 1")).not.toHaveAttribute("aria-invalid");
  });
});

describe("an obsolete save does not navigate (UX-3C.3-B.1)", () => {
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  const leave = () => fireEvent.click(screen.getByRole("link", { name: "Leave the wizard" }));

  it("Save for later: leaving while the save is pending is not undone when it succeeds, and the cache is still updated", async () => {
    const rendered = renderWizard({ course: VALID_COURSE, hold: ["patch"] });
    api = rendered.api;
    fireEvent.change(textbox("Description"), { target: { value: "Edited while leaving" } });
    click("Save for later");
    await waitFor(() => expect(api.patches()).toHaveLength(1));
    leave();
    expect(location()).toBe("/app/elsewhere");
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();

    api.release("patch");
    await settle();
    expect(location()).toBe("/app/elsewhere");
    expect(screen.getByText("Somewhere else in the app")).toBeInTheDocument();
    expect(rendered.client.getQueryData(["courses", "course-1"])).toMatchObject({ course: { description: "Edited while leaving" } });
  });

  it("Finish: leaving while completion is pending is not undone when it succeeds, and the cache is still updated", async () => {
    const rendered = renderWizard({ course: VALID_COURSE, hold: ["complete"] });
    api = rendered.api;
    goToStep(5);
    click("Finish setup");
    await waitFor(() => expect(api.completes()).toHaveLength(1));
    leave();
    expect(location()).toBe("/app/elsewhere");

    api.release("complete");
    await settle();
    expect(location()).toBe("/app/elsewhere");
    expect(screen.queryByText("Course overview")).toBeNull();
    expect(rendered.client.getQueryData(["courses", "course-1"])).toMatchObject({ course: { intakeCompletedAt: "2026-02-01T00:00:00.000Z" } });
  });

  it("Next: leaving while the save is pending does not touch the new page", async () => {
    const rendered = renderWizard({ course: VALID_COURSE, hold: ["patch"] });
    api = rendered.api;
    next();
    await waitFor(() => expect(api.patches()).toHaveLength(1));
    leave();
    api.release("patch");
    await settle();
    expect(location()).toBe("/app/elsewhere");
    expect(screen.getByText("Somewhere else in the app")).toBeInTheDocument();
  });

  it("control: with the wizard still mounted the same requests do navigate", async () => {
    open(VALID_COURSE, { course: VALID_COURSE, hold: ["patch"] });
    click("Save for later");
    await waitFor(() => expect(api.patches()).toHaveLength(1));
    api.release("patch");
    await waitFor(() => expect(location()).toBe("/app/courses"));
  });
});

describe("a pending focus request (UX-3C.3-R2-Fix1)", () => {
  it("is dropped when the wizard goes away, so it cannot move focus to an unrelated element with the same id", async () => {
    const rendered = open(VALID_COURSE);
    type("Course title", "");
    click("Save for later");
    expect(screen.getByText("Enter a course title.")).toBeInTheDocument();
    // The refused save asked for focus on #title one frame from now; the wizard is removed before that frame runs.
    rendered.unmount();
    const stranger = document.createElement("input");
    stranger.id = "title";
    document.body.appendChild(stranger);
    // Callbacks run in the order they were requested, so the wizard's would run before this one.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(stranger).not.toHaveFocus();
    stranger.remove();
  });

  it("is dropped when the user uses the step bar before it runs, so the old field does not take focus", async () => {
    open(VALID_COURSE);
    goToStep(2);
    fireEvent.click(screen.getByRole("button", { name: "Optional details" }));
    type("Commercial goal", "x".repeat(1001));
    next();
    expect(screen.getByText("Use 1000 characters or fewer.")).toBeInTheDocument();
    // The refused Next asked for focus on #commercialGoal one frame from now; the user clicks the current step first.
    goToStep(2);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(textbox("Commercial goal")).not.toHaveFocus();
  });
});

describe("the review step in the wizard (UX-3C.3-R5-Fix1)", () => {
  it("keeps the page heading and the five-step progress bar exactly as on every other step", () => {
    open(VALID_COURSE);
    goToStep(5);
    expect(screen.getByRole("heading", { level: 1, name: "Continue setting up your course" })).toBeInTheDocument();
    expect(heading()).toHaveTextContent("Review");
    const progress = screen.getByRole("navigation", { name: "Intake progress" });
    expect(within(progress).getAllByRole("button")).toHaveLength(5);
    expect(stepButton(5)).toHaveAttribute("aria-current", "step");
    expect(stepButton(1)).toHaveAccessibleName("Step 1 of 5: Basics, completed");
    expect(screen.getByRole("button", { name: "Save for later" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Finish setup" })).toBeInTheDocument();
  });

  it("opens and closes review disclosures and uses 'Edit course details' without saving, sending or marking anything unsaved", () => {
    open(courseFixture({ ...VALID_COURSE, format: "Video", intakeDraft: { ...VALID_COURSE.intakeDraft, researchAndSources: { sourceLinks: ["https://a.example/x"], sourceNotes: "Chapter 3" } } }));
    goToStep(5);
    for (const toggle of screen.getAllByRole("button", { name: /Additional details|View details/ })) {
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    }
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    click("Edit course details");
    expect(heading()).toHaveTextContent("Basics");
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(api.requests).toHaveLength(0);
  });
});

describe("the progress control on a narrow screen (UX-3C.3-R5-Fix2)", () => {
  function narrowViewport() {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((_query: string) => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })),
    );
  }
  const progress = () => screen.getByRole("navigation", { name: "Intake progress" });
  const toggle = () => within(progress()).getByRole("button", { name: /^Progress: step/ });

  it("replaces the row of circles with one collapsed control, and still moves between steps from the expanded list", async () => {
    narrowViewport();
    open(VALID_COURSE);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(within(progress()).getAllByRole("button")).toHaveLength(1);
    expect(toggle()).toHaveAccessibleName("Progress: step 1 of 5, Basics, 0 of 5 steps completed");
    expect(toggle()).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(toggle());
    expect(within(progress()).getAllByRole("button")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Step 2 of 5: Audience, not completed" }));
    expect(heading()).toHaveTextContent("Audience & Goals");
    await waitFor(() => expect(heading()).toHaveFocus());
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle()).toHaveAccessibleName("Progress: step 2 of 5, Audience, 1 of 5 steps completed");

    fireEvent.click(toggle());
    expect(screen.getByRole("button", { name: "Step 1 of 5: Basics, completed" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Step 2 of 5: Audience, current" })).toHaveAttribute("aria-current", "step");
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(0);
  });

  it("derives completion from the answers here too: a visited step that is no longer valid is not completed, and nothing is saved", () => {
    narrowViewport();
    open(VALID_COURSE);
    type("Course title", "");
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole("button", { name: "Step 2 of 5: Audience, not completed" }));
    fireEvent.click(toggle());
    expect(screen.getByRole("button", { name: "Step 1 of 5: Basics, not completed" })).toBeInTheDocument();
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(api.requests.filter((request) => request.method !== "GET")).toHaveLength(0);
  });

  it("keeps the review step reachable from the narrow list without changing its content", () => {
    narrowViewport();
    open(VALID_COURSE);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole("button", { name: "Step 5 of 5: Review, not completed" }));
    expect(heading()).toHaveTextContent("Review");
    expect(screen.getByRole("region", { name: "Course summary" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Finish setup" })).toBeInTheDocument();
  });
});
