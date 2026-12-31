import { fireEvent, screen, waitFor } from "@testing-library/react";
import { Link } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CourseIntakeWizard } from "@/components/CourseIntakeWizard";
import { renderInDataRouter } from "../../tests/dataRouterHelpers";
import { COURSE_ID, VALID_COURSE, stubIntakeApi, type IntakeApiConfig } from "../../tests/intakeHelpers";
import { LocationProbe } from "../../tests/shellHelpers";

/** UX-3C.5A.5A (G1): in-app navigation away from a dirty intake wizard. */

let api: ReturnType<typeof stubIntakeApi>;

function open(config: Partial<IntakeApiConfig> = {}) {
  api = stubIntakeApi({ course: VALID_COURSE, ...config });
  return renderInDataRouter(
    [
      {
        path: "/app/courses/:id/intake",
        element: (
          <div>
            <Link to="/app/elsewhere">Leave the wizard</Link>
            <CourseIntakeWizard course={VALID_COURSE} />
            <LocationProbe />
          </div>
        ),
      },
      { path: "/app/courses", element: <p>Course library</p> },
      { path: "/app/elsewhere", element: <p>Somewhere else in the app</p> },
    ],
    { route: `/app/courses/${COURSE_ID}/intake` },
  );
}

const title = () => screen.getByRole("textbox", { name: "Course title" });
const leave = () => fireEvent.click(screen.getByRole("link", { name: "Leave the wizard" }));

afterEach(() => {
  expect(api.unexpected).toEqual([]);
  vi.unstubAllGlobals();
});

describe("Course Intake wizard - navigation protection", () => {
  it("navigates freely while nothing has been changed", async () => {
    open();
    leave();
    expect(await screen.findByText("Somewhere else in the app")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
  });

  it("asks first when there are unsent edits; Stay keeps the typed answers and sends nothing", async () => {
    open();
    fireEvent.change(title(), { target: { value: "Edited title" } });
    leave();
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(title()).toHaveValue("Edited title");
    expect(screen.getByTestId("location")).toHaveTextContent(`/app/courses/${COURSE_ID}/intake`);
    expect(api.patches()).toHaveLength(0);
  });

  it("Discard and leave goes on to the original destination without saving anything", async () => {
    open();
    fireEvent.change(title(), { target: { value: "Edited title" } });
    leave();
    fireEvent.click(await screen.findByRole("button", { name: "Discard and leave" }));
    expect(await screen.findByText("Somewhere else in the app")).toBeInTheDocument();
    expect(api.patches()).toHaveLength(0);
    expect(api.completes()).toHaveLength(0);
  });

  it("an explicit Save for later that succeeds leaves without the dialog", async () => {
    open();
    fireEvent.change(title(), { target: { value: "Edited title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save for later" }));
    expect(await screen.findByText("Course library")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.patches()).toHaveLength(1);
  });

  it("a failed save keeps the answers and the protection", async () => {
    open({ fail: { patch: 500 } });
    fireEvent.change(title(), { target: { value: "Edited title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save for later" }));
    await waitFor(() => expect(api.patches()).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save for later" })).not.toBeDisabled());
    expect(title()).toHaveValue("Edited title");

    leave();
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
  });
});
