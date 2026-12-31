import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BriefConfirmation } from "./BriefConfirmation";
import type { ReviewCounts } from "./briefModel";

/** UX-3C.5CD.R5.FIX F3. PREPARED, NOT RUN by the implementer. Confirm is never offered as available while a local change or conflict makes it unsafe or misleading, and it says why. */
const done = { total: 2, resolved: 2, remaining: 0 } as ReviewCounts;
const open = { total: 2, resolved: 1, remaining: 1 } as ReviewCounts;
function setup(over: Partial<Parameters<typeof BriefConfirmation>[0]> = {}) {
  const onConfirm = vi.fn();
  render(<BriefConfirmation counts={done} canConfirm isConfirming={false} blockedReason={null} error={null} onConfirm={onConfirm} {...over} />);
  return onConfirm;
}

describe("BriefConfirmation eligibility", () => {
  it("a clean, fully resolved draft can be confirmed", () => {
    const onConfirm = setup();
    expect(screen.getByText("Everything is resolved. You can confirm this brief.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm brief" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it.each([
    "You have unsaved learning-outcome edits. Save or cancel them before confirming.",
    "This draft changed somewhere else. Review the latest changes before confirming.",
    "This course is archived, so its brief can't be confirmed.",
    "Another change is being saved. You can confirm when it finishes.",
  ])("a blocked review stays unavailable and explains why instead of claiming everything is ready: %s", (reason) => {
    const onConfirm = setup({ blockedReason: reason });
    expect(screen.getByRole("button", { name: "Confirm brief" })).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText(/everything is resolved/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm brief" }));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("unresolved items still block with the count", () => {
    setup({ counts: open, canConfirm: false });
    expect(screen.getByRole("button", { name: "Confirm brief" })).toBeDisabled();
    expect(screen.getByText("1 item still needs a decision before you can confirm.")).toBeInTheDocument();
  });

  it("a confirmation in flight cannot be sent twice", () => {
    setup({ isConfirming: true });
    expect(screen.getByRole("button", { name: "Confirming..." })).toBeDisabled();
  });
});
