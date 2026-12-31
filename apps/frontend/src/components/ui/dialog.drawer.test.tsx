import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Dialog } from "./dialog";
import { getDialogStackDepth } from "./dialog-stack";

const classesOf = (element: Element) => element.className.toString().split(/\s+/).filter(Boolean);

function renderOpen(variant?: "center" | "drawer") {
  const onOpenChange = vi.fn();
  render(
    <Dialog open onOpenChange={onOpenChange} label="Panel" variant={variant}>
      <button type="button">First</button>
      <button type="button">Last</button>
    </Dialog>,
  );
  return onOpenChange;
}

describe("Dialog presentation variants (UX-2B)", () => {
  it("keeps the default (centre) appearance exactly as before", () => {
    renderOpen();
    const panel = screen.getByRole("dialog");
    expect(classesOf(panel)).toEqual(
      expect.arrayContaining(["relative", "z-10", "w-full", "max-w-lg", "rounded-xl", "bg-surface-raised", "p-5", "sm:p-6", "shadow-xl"]),
    );
    expect(classesOf(panel.parentElement!)).toEqual(
      expect.arrayContaining(["fixed", "inset-0", "z-50", "flex", "items-center", "justify-center", "p-4"]),
    );
  });

  it("treats variant=center identically to the default", () => {
    renderOpen("center");
    expect(classesOf(screen.getByRole("dialog"))).toContain("max-w-lg");
  });

  it("renders the drawer variant as a full-height left-anchored panel without centring or padding", () => {
    renderOpen("drawer");
    const panel = screen.getByRole("dialog");
    expect(classesOf(panel)).toEqual(
      expect.arrayContaining(["absolute", "inset-y-0", "left-0", "h-dvh", "w-[85vw]", "max-w-80", "bg-sidebar", "flex-col", "shadow-xl"]),
    );
    expect(classesOf(panel)).not.toContain("max-w-lg");
    expect(classesOf(panel)).not.toContain("rounded-xl");
    const wrapper = panel.parentElement!;
    expect(classesOf(wrapper)).toEqual(expect.arrayContaining(["fixed", "inset-0", "z-50"]));
    expect(classesOf(wrapper)).not.toContain("items-center");
    expect(classesOf(wrapper)).not.toContain("p-4");
  });

  it("shares the dialog accessibility lifecycle: modal role, name, stack, isolation and scroll lock", () => {
    const { container } = render(
      <Dialog open onOpenChange={() => undefined} label="Menu" variant="drawer">
        <button type="button">Inside</button>
      </Dialog>,
    );
    const panel = screen.getByRole("dialog", { name: "Menu" });
    expect(panel).toHaveAttribute("aria-modal", "true");
    expect(getDialogStackDepth()).toBe(1);
    expect(container).toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("hidden");
    expect(screen.getByRole("button", { name: "Inside" })).toHaveFocus();
  });

  it("dismisses with Escape and scrim click like any dialog", () => {
    const onOpenChange = renderOpen("drawer");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(onOpenChange).toHaveBeenCalledTimes(2);
  });

  it("traps Tab inside the drawer panel", () => {
    renderOpen("drawer");
    screen.getByRole("button", { name: "Last" }).focus();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab" });
    expect(screen.getByRole("button", { name: "First" })).toHaveFocus();
  });
});

describe("Dialog onExitComplete (UX-2B)", () => {
  function Harness({ onExit }: { onExit: () => void }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open
        </button>
        <Dialog open={open} onOpenChange={setOpen} variant="drawer" label="Drawer" onExitComplete={onExit}>
          <button type="button" onClick={() => setOpen(false)}>
            Close
          </button>
        </Dialog>
      </>
    );
  }

  it("is not called when the dialog opens", async () => {
    const onExit = vi.fn();
    render(<Harness onExit={onExit} />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog");
    expect(onExit).not.toHaveBeenCalled();
  });

  it("is called once after the exit, after focus has been restored to the opener and the page released", async () => {
    let focusedAtExit: Element | null = null;
    let inertAtExit = true;
    let overflowAtExit = "unset";
    const onExit = vi.fn(() => {
      focusedAtExit = document.activeElement;
      inertAtExit = document.body.querySelector("[inert]") !== null;
      overflowAtExit = document.body.style.overflow;
    });
    const { container } = render(<Harness onExit={onExit} />);
    const opener = screen.getByRole("button", { name: "Open" });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    await waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
    expect(focusedAtExit).toBe(opener);
    expect(inertAtExit).toBe(false);
    expect(overflowAtExit).toBe("");
    expect(container).not.toHaveAttribute("inert");
    expect(getDialogStackDepth()).toBe(0);
  });
});
