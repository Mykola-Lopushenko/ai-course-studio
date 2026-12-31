import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VALID_COURSE, renderWizard, type IntakeApiConfig } from "../../tests/intakeHelpers";

/**
 * UX-3C.5A.6: the initial-onboarding wizard's handling of the legacy writers' new refusals. The wizard never switches to the completed-intake save, never
 * replays against the PUT endpoint and never retries by itself; the typed answers stay.
 */

let api: ReturnType<typeof renderWizard>["api"];
afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const goToStep = (position: number) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Step ${position} of 5`) }));
const location = () => screen.getByTestId("location").textContent;

function open(config: Omit<IntakeApiConfig, "course">) {
  const rendered = renderWizard({ course: VALID_COURSE, ...config });
  api = rendered.api;
}

describe("legacy onboarding refusals", () => {
  it.each([
    ["COURSE_ARCHIVED", /archived.*Restore the course from its Overview/s],
    ["INTAKE_ALREADY_COMPLETED", /already completed/],
  ])("explains %s on Finish setup, keeps the answers and offers the Overview without retrying or using the completed-intake endpoint", async (code, message) => {
    open({ fail: { complete: 409 }, failCode: { complete: code } });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), { target: { value: "Typed before the refusal" } });
    goToStep(5);
    click("Finish setup");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent(/internal detail/);
    expect(screen.getByRole("link", { name: "Go to course Overview" })).toHaveAttribute("href", "/app/courses/course-1");
    expect(location()).toBe("/app/courses/course-1/intake");
    expect(api.completes()).toHaveLength(1);
    expect(api.puts()).toHaveLength(0);
    goToStep(1);
    expect((screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement).value).toBe("Typed before the refusal");
  });

  it("explains a refused step save (Next) the same way and does not advance", async () => {
    open({ fail: { patch: 409 }, failCode: { patch: "INTAKE_ALREADY_COMPLETED" } });
    click("Next");
    expect(await screen.findByRole("alert")).toHaveTextContent(/already completed/);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Basics");
    expect(api.patches()).toHaveLength(1);
    expect(api.puts()).toHaveLength(0);
  });

  it("keeps the generic wording for other failures (no link)", async () => {
    open({ fail: { complete: 500 } });
    goToStep(5);
    click("Finish setup");
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't finish your setup.");
    expect(screen.queryByRole("link", { name: "Go to course Overview" })).toBeNull();
  });

  it("clears the refusal when the user moves on", async () => {
    open({ fail: { patch: 409 }, failCode: { patch: "COURSE_ARCHIVED" } });
    click("Next");
    await screen.findByRole("alert");
    goToStep(2);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});
