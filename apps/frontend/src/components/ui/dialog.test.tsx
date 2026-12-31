import { StrictMode, useState, type ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AlertDialog } from "./alert-dialog";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./dialog";
import { getDialogStackDepth } from "./dialog-stack";

function classesOf(element: HTMLElement): string[] {
  return element.className.split(/\s+/).filter(Boolean);
}

function renderDialog(open: boolean, onOpenChange = vi.fn()) {
  render(
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogHeader data-testid="header">
        <DialogTitle>Archive course</DialogTitle>
        <DialogDescription>This cannot be undone.</DialogDescription>
      </DialogHeader>
      <DialogFooter data-testid="footer">
        <button type="button">Inside</button>
      </DialogFooter>
    </Dialog>,
  );
  return onOpenChange;
}

describe("Dialog open/close", () => {
  it("renders nothing while closed", () => {
    renderDialog(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dialog-scrim")).not.toBeInTheDocument();
  });

  it("renders a modal dialog when open", () => {
    renderDialog(true);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("Archive course")).toBeInTheDocument();
  });

  it("closes on Escape and ignores other keys", () => {
    const onOpenChange = renderDialog(true);
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenChange).toHaveBeenCalledTimes(1);
  });

  it("does not listen for Escape while closed", () => {
    const onOpenChange = renderDialog(false);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("closes when the scrim is clicked but not when the panel is clicked", () => {
    const onOpenChange = renderDialog(true);
    fireEvent.click(screen.getByRole("dialog"));
    fireEvent.click(screen.getByText("Inside"));
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("Dialog semantic styling", () => {
  it("uses the approved scrim token (70% Dark, 60% Light) instead of a foreground veil", () => {
    renderDialog(true);
    const scrim = screen.getByTestId("dialog-scrim");
    expect(classesOf(scrim)).toEqual(
      expect.arrayContaining(["bg-scrim/70", "[[data-theme=light]_&]:bg-scrim/60"]),
    );
    expect(scrim.className).not.toContain("bg-foreground");
  });

  it("uses a raised panel with a strong border and a standard shadow", () => {
    renderDialog(true);
    expect(classesOf(screen.getByRole("dialog"))).toEqual(
      expect.arrayContaining([
        "bg-surface-raised",
        "border",
        "border-border-strong",
        "shadow-xl",
        "rounded-xl",
        "max-w-lg",
        "p-5",
        "sm:p-6",
      ]),
    );
  });

  it("sets an 18px title, a 15px readable description and comfortable footer spacing", () => {
    renderDialog(true);
    expect(classesOf(screen.getByText("Archive course"))).toEqual(
      expect.arrayContaining(["text-lg", "font-semibold"]),
    );
    expect(classesOf(screen.getByText("This cannot be undone."))).toEqual(
      expect.arrayContaining(["text-[15px]", "text-muted-foreground"]),
    );
    expect(classesOf(screen.getByTestId("footer"))).toEqual(expect.arrayContaining(["flex", "justify-end", "gap-3"]));
  });

  it("accepts optional className on every helper", () => {
    render(
      <Dialog open onOpenChange={() => undefined}>
        <DialogHeader className="mb-2" data-testid="h">
          <DialogTitle className="text-xl">T</DialogTitle>
          <DialogDescription className="text-sm">D</DialogDescription>
        </DialogHeader>
        <DialogFooter className="justify-start" data-testid="f" />
      </Dialog>,
    );
    expect(classesOf(screen.getByTestId("h"))).toContain("mb-2");
    expect(classesOf(screen.getByTestId("h"))).not.toContain("mb-5");
    expect(classesOf(screen.getByText("T"))).toContain("text-xl");
    expect(classesOf(screen.getByText("D"))).toContain("text-sm");
    expect(classesOf(screen.getByTestId("f"))).toContain("justify-start");
    expect(classesOf(screen.getByTestId("f"))).not.toContain("justify-end");
  });
});

describe("AlertDialog", () => {
  function renderAlert(props: Partial<React.ComponentProps<typeof AlertDialog>> = {}) {
    const onOpenChange = vi.fn();
    const onConfirm = vi.fn();
    render(
      <AlertDialog
        open
        onOpenChange={onOpenChange}
        title="Delete course?"
        description="All lessons will be removed."
        onConfirm={onConfirm}
        {...props}
      />,
    );
    return { onOpenChange, onConfirm };
  }

  it("shows the title, description and default Confirm / Cancel labels", () => {
    renderAlert();
    expect(screen.getByText("Delete course?")).toBeInTheDocument();
    expect(screen.getByText("All lessons will be removed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("calls onConfirm from the confirm button", () => {
    const { onConfirm, onOpenChange } = renderAlert({ confirmLabel: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("closes through onOpenChange(false) from the cancel button", () => {
    const { onConfirm, onOpenChange } = renderAlert({ cancelLabel: "Keep" });
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("keeps the destructive confirm styling", () => {
    renderAlert({ destructive: true, confirmLabel: "Delete" });
    const confirm = screen.getByRole("button", { name: "Delete" });
    expect(confirm.className).toContain("bg-danger");
    expect(confirm.className).toContain("text-danger-foreground");
    expect(confirm.className).not.toContain("bg-transparent");
  });

  it("uses the primary style for non-destructive confirmation", () => {
    renderAlert({ confirmLabel: "Archive" });
    const confirm = screen.getByRole("button", { name: "Archive" });
    expect(classesOf(confirm)).toContain("bg-primary");
    expect(confirm.className).not.toContain("bg-danger");
  });

  it("disables both actions and shows progress text while confirming", () => {
    const { onConfirm, onOpenChange } = renderAlert({ isConfirming: true });
    const working = screen.getByRole("button", { name: "Working..." });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(working).toBeDisabled();
    expect(cancel).toBeDisabled();
    fireEvent.click(working);
    fireEvent.click(cancel);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("still closes on Escape and scrim click like the base dialog", () => {
    const { onOpenChange } = renderAlert();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(onOpenChange).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenNthCalledWith(1, false);
    expect(onOpenChange).toHaveBeenNthCalledWith(2, false);
  });
});

// ---------------------------------------------------------------------------
// UX-1C.3: accessibility, focus, isolation and lifecycle.
//
// jsdom limits: it does not implement `inert` (only the attribute is
// asserted), real layout / viewport overflow, or real browser Tab order (Tab is
// asserted only where the dialog handles it itself). Exit animations are
// awaited with waitFor.
// ---------------------------------------------------------------------------

async function waitForDialogGone(): Promise<void> {
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
}

function tab(shiftKey = false): boolean {
  return fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab", shiftKey });
}

function Controlled({
  initiallyOpen = false,
  onOpenChange,
  children,
  label,
  disableDismiss,
}: {
  initiallyOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
  label?: string;
  disableDismiss?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <main>
      <button type="button" onClick={() => setOpen(true)}>
        Opener
      </button>
      <button type="button">Outside</button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          onOpenChange?.(next);
          setOpen(next);
        }}
        label={label}
        disableDismiss={disableDismiss}
      >
        {children ?? (
          <>
            <button type="button">First</button>
            <button type="button">Last</button>
          </>
        )}
      </Dialog>
    </main>
  );
}

describe("Dialog accessible name and description (UX-1C.3)", () => {
  it("is named by its DialogTitle and described by its DialogDescription", () => {
    renderDialog(true);
    const dialog = screen.getByRole("dialog", { name: "Archive course" });
    expect(dialog).toHaveAccessibleDescription("This cannot be undone.");
    const labelledBy = dialog.getAttribute("aria-labelledby")!;
    expect(document.getElementById(labelledBy)).toHaveTextContent("Archive course");
    const describedBy = dialog.getAttribute("aria-describedby")!;
    expect(document.getElementById(describedBy)).toHaveTextContent("This cannot be undone.");
  });

  it("emits no dangling ARIA references when there is no title or description", () => {
    render(
      <Dialog open onOpenChange={() => undefined}>
        <button type="button">Only a button</button>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).not.toHaveAttribute("aria-labelledby");
    expect(dialog).not.toHaveAttribute("aria-describedby");
    expect(dialog).not.toHaveAttribute("aria-label");
  });

  it("names a title-less dialog from the explicit label prop", () => {
    render(
      <Dialog open onOpenChange={() => undefined} label="Quick actions">
        <button type="button">Go</button>
      </Dialog>,
    );
    expect(screen.getByRole("dialog", { name: "Quick actions" })).not.toHaveAttribute("aria-labelledby");
  });

  it("lets the rendered title win over the label, and honours a custom title id", () => {
    render(
      <Dialog open onOpenChange={() => undefined} label="Ignored label">
        <DialogTitle id="my-title">Real title</DialogTitle>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Real title" });
    expect(dialog).toHaveAttribute("aria-labelledby", "my-title");
    expect(dialog).not.toHaveAttribute("aria-label");
  });

  it("removes the reference again when the title or description unmounts", () => {
    function Toggle() {
      const [shown, setShown] = useState(true);
      return (
        <Dialog open onOpenChange={() => undefined}>
          {shown && <DialogTitle>Temporary</DialogTitle>}
          {shown && <DialogDescription>Temporary text</DialogDescription>}
          <button type="button" onClick={() => setShown(false)}>
            Hide
          </button>
        </Dialog>
      );
    }
    render(<Toggle />);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-labelledby");
    expect(dialog).toHaveAttribute("aria-describedby");
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(dialog).not.toHaveAttribute("aria-labelledby");
    expect(dialog).not.toHaveAttribute("aria-describedby");
  });
});

describe("Dialog initial focus (UX-1C.3)", () => {
  it("focuses the first focusable control, skipping hidden, disabled, tabindex=-1 and display:none ones", () => {
    render(
      <Dialog open onOpenChange={() => undefined} label="Focus">
        <input type="hidden" defaultValue="x" />
        <button type="button" disabled>
          Disabled
        </button>
        <button type="button" tabIndex={-1}>
          Programmatic only
        </button>
        <button type="button" style={{ display: "none" }}>
          Not rendered
        </button>
        <button type="button">Real first</button>
      </Dialog>,
    );
    expect(screen.getByRole("button", { name: "Real first" })).toHaveFocus();
  });

  it("prefers an explicit data-autofocus target", () => {
    render(
      <Dialog open onOpenChange={() => undefined} label="Focus">
        <button type="button">One</button>
        <button type="button" data-autofocus>
          Two
        </button>
      </Dialog>,
    );
    expect(screen.getByRole("button", { name: "Two" })).toHaveFocus();
  });

  it("ignores an invalid (disabled) data-autofocus target and falls back to the first focusable", () => {
    render(
      <Dialog open onOpenChange={() => undefined} label="Focus">
        <button type="button">One</button>
        <button type="button" data-autofocus disabled>
          Two
        </button>
      </Dialog>,
    );
    expect(screen.getByRole("button", { name: "One" })).toHaveFocus();
  });

  it("falls back to the dialog panel when nothing inside is focusable", () => {
    render(
      <Dialog open onOpenChange={() => undefined} label="Text only">
        <p>Nothing to press.</p>
      </Dialog>,
    );
    expect(screen.getByRole("dialog")).toHaveFocus();
  });

  it("focuses Cancel, the least destructive action, in a destructive AlertDialog", () => {
    render(
      <AlertDialog
        open
        onOpenChange={() => undefined}
        title="Delete course?"
        description="All lessons will be removed."
        confirmLabel="Delete"
        destructive
        onConfirm={() => undefined}
      />,
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });
});

describe("Dialog focus trap (UX-1C.3)", () => {
  it("wraps Tab from the last control to the first and Shift+Tab from the first to the last", () => {
    render(<Controlled initiallyOpen />);
    const first = screen.getByRole("button", { name: "First" });
    const last = screen.getByRole("button", { name: "Last" });
    expect(first).toHaveFocus();
    // Shift+Tab on the first control wraps to the last (default prevented -> false).
    expect(tab(true)).toBe(false);
    expect(last).toHaveFocus();
    // Tab on the last control wraps to the first.
    expect(tab(false)).toBe(false);
    expect(first).toHaveFocus();
  });

  it("does not interfere with Tab between the first and last controls (left to the browser)", () => {
    render(<Controlled initiallyOpen />);
    expect(tab(false)).toBe(true); // focus is on "First", which is not the last control
  });

  it("keeps focus on the panel when there is nothing focusable", () => {
    render(
      <Dialog open onOpenChange={() => undefined} label="Text only">
        <p>Nothing to press.</p>
      </Dialog>,
    );
    expect(tab(false)).toBe(false);
    expect(screen.getByRole("dialog")).toHaveFocus();
    expect(tab(true)).toBe(false);
    expect(screen.getByRole("dialog")).toHaveFocus();
  });

  it("keeps focus on a single focusable control for both Tab and Shift+Tab", () => {
    render(
      <Dialog open onOpenChange={() => undefined} label="One">
        <button type="button">Only</button>
      </Dialog>,
    );
    const only = screen.getByRole("button", { name: "Only" });
    expect(tab(false)).toBe(false);
    expect(only).toHaveFocus();
    expect(tab(true)).toBe(false);
    expect(only).toHaveFocus();
  });

  it("recomputes the focusable set when a control is disabled", () => {
    function Dynamic() {
      const [disabled, setDisabled] = useState(false);
      return (
        <Dialog open onOpenChange={() => undefined} label="Dynamic">
          <button type="button" onClick={() => setDisabled(true)}>
            Toggle
          </button>
          <button type="button" disabled={disabled}>
            Tail
          </button>
        </Dialog>
      );
    }
    render(<Dynamic />);
    const toggle = screen.getByRole("button", { name: "Toggle" });
    fireEvent.click(toggle);
    // "Toggle" is now the only (and last) focusable control, so Tab wraps onto itself.
    toggle.focus();
    expect(tab(false)).toBe(false);
    expect(toggle).toHaveFocus();
  });

  it("moves focus back into the dialog when it is moved programmatically outside", () => {
    render(<Controlled initiallyOpen />);
    const outside = screen.getByRole("button", { name: "Outside" });
    act(() => outside.focus());
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  });

  it("brings focus back into the dialog when Tab is pressed with focus on the page", () => {
    render(<Controlled initiallyOpen />);
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    expect(tab(false)).toBe(false);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  });

  it("keeps focus inside the dialog when the focused control becomes disabled", () => {
    const { rerender } = render(
      <AlertDialog open onOpenChange={() => undefined} title="Delete?" description="Gone." onConfirm={() => undefined} />,
    );
    const confirm = screen.getByRole("button", { name: "Confirm" });
    confirm.focus();
    rerender(
      <AlertDialog open onOpenChange={() => undefined} title="Delete?" description="Gone." onConfirm={() => undefined} isConfirming />,
    );
    // Both buttons are now disabled: focus falls back to the panel instead of the page.
    expect(screen.getByRole("dialog")).toHaveFocus();
  });
});

describe("Dialog focus restoration (UX-1C.3)", () => {
  it("returns focus to the opener after the exit animation", async () => {
    render(<Controlled />);
    const opener = screen.getByRole("button", { name: "Opener" });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitForDialogGone();
    expect(opener).toHaveFocus();
  });

  it("restores focus only once even under StrictMode double effects", async () => {
    const onOpenChange = vi.fn();
    render(
      <StrictMode>
        <Controlled onOpenChange={onOpenChange} />
      </StrictMode>,
    );
    const opener = screen.getByRole("button", { name: "Opener" });
    opener.focus();
    fireEvent.click(opener);
    expect(getDialogStackDepth()).toBe(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    await waitForDialogGone();
    expect(opener).toHaveFocus();
    expect(getDialogStackDepth()).toBe(0);
  });

  it("falls back to the page's main landmark when the opener was removed", async () => {
    function RemovedOpener() {
      const [open, setOpen] = useState(false);
      const [showOpener, setShowOpener] = useState(true);
      return (
        <main>
          {showOpener && (
            <button type="button" onClick={() => setOpen(true)}>
              Opener
            </button>
          )}
          <Dialog open={open} onOpenChange={setOpen} label="Remove opener">
            <button
              type="button"
              onClick={() => {
                setShowOpener(false);
                setOpen(false);
              }}
            >
              Remove and close
            </button>
          </Dialog>
        </main>
      );
    }
    render(<RemovedOpener />);
    const opener = screen.getByRole("button", { name: "Opener" });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("button", { name: "Remove and close" }));
    await waitForDialogGone();
    expect(document.activeElement).toBe(document.querySelector("main"));
  });
});

describe("Dialog background isolation and scroll lock (UX-1C.3)", () => {
  it("makes the page inert while open and releases it after the exit animation", async () => {
    const { container } = render(<Controlled />);
    expect(container).not.toHaveAttribute("inert");
    fireEvent.click(screen.getByRole("button", { name: "Opener" }));
    expect(container).toHaveAttribute("inert");
    // Never applied to the active dialog's own wrapper or to <body>.
    expect(screen.getByRole("dialog").parentElement).not.toHaveAttribute("inert");
    expect(document.body).not.toHaveAttribute("inert");
    fireEvent.keyDown(window, { key: "Escape" });
    // Still isolated while the scrim is visibly fading out.
    expect(container).toHaveAttribute("inert");
    await waitForDialogGone();
    expect(container).not.toHaveAttribute("inert");
  });

  it("preserves a pre-existing inert state and restores only what it added", async () => {
    const alreadyInert = document.createElement("div");
    alreadyInert.setAttribute("inert", "");
    const ordinary = document.createElement("div");
    document.body.append(alreadyInert, ordinary);
    try {
      render(<Controlled initiallyOpen />);
      expect(alreadyInert).toHaveAttribute("inert");
      expect(ordinary).toHaveAttribute("inert");
      fireEvent.keyDown(window, { key: "Escape" });
      await waitForDialogGone();
      expect(alreadyInert).toHaveAttribute("inert");
      expect(ordinary).not.toHaveAttribute("inert");
    } finally {
      alreadyInert.remove();
      ordinary.remove();
    }
  });

  it("locks body scroll while open and restores the previous inline styles afterwards", async () => {
    document.body.style.overflow = "scroll";
    document.body.style.paddingRight = "3px";
    try {
      render(<Controlled />);
      fireEvent.click(screen.getByRole("button", { name: "Opener" }));
      expect(document.body.style.overflow).toBe("hidden");
      fireEvent.keyDown(window, { key: "Escape" });
      await waitForDialogGone();
      expect(document.body.style.overflow).toBe("scroll");
      expect(document.body.style.paddingRight).toBe("3px");
    } finally {
      document.body.style.overflow = "";
      document.body.style.paddingRight = "";
    }
  });

  it("releases isolation, scroll lock and the Escape listener on unmount", () => {
    const onOpenChange = vi.fn();
    const { container, unmount } = render(<Controlled initiallyOpen onOpenChange={onOpenChange} />);
    expect(getDialogStackDepth()).toBe(1);
    expect(container).toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(getDialogStackDepth()).toBe(0);
    expect(container).not.toHaveAttribute("inert");
    expect(document.body.style.overflow).toBe("");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("leaves no extra nodes in the body after closing", async () => {
    const before = document.body.children.length;
    const { unmount } = render(<Controlled initiallyOpen />);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitForDialogGone();
    unmount();
    // Only the Testing Library container remains (it is removed by its own cleanup).
    expect(document.body.children.length).toBe(before + 1);
    expect(document.body.querySelector('[data-testid="dialog-scrim"]')).toBeNull();
  });
});

describe("Dialog stack, StrictMode and rapid transitions (UX-1C.3)", () => {
  function Stacked({ onCloseA, onCloseB }: { onCloseA: (open: boolean) => void; onCloseB: (open: boolean) => void }) {
    const [a, setA] = useState(true);
    const [b, setB] = useState(false);
    return (
      <main>
        <Dialog
          open={a}
          label="Dialog A"
          onOpenChange={(next) => {
            onCloseA(next);
            setA(next);
          }}
        >
          <button type="button" onClick={() => setB(true)}>
            Open B
          </button>
          <button type="button">A action</button>
          <Dialog
            open={b}
            label="Dialog B"
            onOpenChange={(next) => {
              onCloseB(next);
              setB(next);
            }}
          >
            <button type="button">B action</button>
          </Dialog>
        </Dialog>
      </main>
    );
  }

  it("only the topmost dialog handles Escape, and focus returns to the lower dialog", async () => {
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    render(<Stacked onCloseA={onCloseA} onCloseB={onCloseB} />);
    const openB = screen.getByRole("button", { name: "Open B" });
    expect(openB).toHaveFocus();
    fireEvent.click(openB);
    expect(getDialogStackDepth()).toBe(2);
    expect(screen.getByRole("button", { name: "B action" })).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseB).toHaveBeenCalledWith(false);
    expect(onCloseA).not.toHaveBeenCalled();
    // The lower dialog is the topmost open one again: focus is handed back to it immediately.
    expect(openB).toHaveFocus();

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Dialog B" })).not.toBeInTheDocument());
    expect(getDialogStackDepth()).toBe(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseA).toHaveBeenCalledWith(false);
  });

  it("makes the lower dialog non-interactive while a higher one is open", () => {
    render(<Stacked onCloseA={vi.fn()} onCloseB={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Open B" }));
    const lower = screen.getByRole("dialog", { name: "Dialog A" }).parentElement!;
    const upper = screen.getByRole("dialog", { name: "Dialog B" }).parentElement!;
    expect(lower).toHaveAttribute("inert");
    expect(upper).not.toHaveAttribute("inert");
  });

  it("keeps the focus guard on the topmost dialog only", () => {
    render(<Stacked onCloseA={vi.fn()} onCloseB={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Open B" }));
    const lowerButton = screen.getByRole("button", { name: "A action" });
    act(() => lowerButton.focus());
    expect(screen.getByRole("dialog", { name: "Dialog B" }).contains(document.activeElement)).toBe(true);
  });

  it("registers exactly one stack entry under StrictMode and cleans it up", async () => {
    const onOpenChange = vi.fn();
    const { container } = render(
      <StrictMode>
        <Controlled initiallyOpen onOpenChange={onOpenChange} />
      </StrictMode>,
    );
    expect(getDialogStackDepth()).toBe(1);
    expect(container).toHaveAttribute("inert");
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    await waitForDialogGone();
    expect(getDialogStackDepth()).toBe(0);
    expect(container).not.toHaveAttribute("inert");
  });

  it("survives rapid open - close - reopen without duplicate entries or stuck isolation", async () => {
    const ui = (open: boolean) => (
      <main>
        <button type="button">Opener</button>
        <Dialog open={open} onOpenChange={() => undefined} label="Rapid">
          <button type="button">Inside</button>
        </Dialog>
      </main>
    );
    const { rerender, container } = render(ui(false));
    const opener = screen.getByRole("button", { name: "Opener" });
    opener.focus();
    rerender(ui(true));
    rerender(ui(false));
    rerender(ui(true));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Rapid" })).toBeInTheDocument());
    expect(getDialogStackDepth()).toBe(1);
    expect(container).toHaveAttribute("inert");
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);

    rerender(ui(false));
    await waitForDialogGone();
    expect(getDialogStackDepth()).toBe(0);
    expect(container).not.toHaveAttribute("inert");
    expect(opener).toHaveFocus();
  });
});

describe("Dialog dismissal opt-out and sizing (UX-1C.3)", () => {
  it("ignores Escape and scrim clicks while disableDismiss is true, and resumes when it is false", () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <Dialog open onOpenChange={onOpenChange} label="Pending" disableDismiss>
        <button type="button">Inside</button>
      </Dialog>,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(onOpenChange).not.toHaveBeenCalled();
    rerender(
      <Dialog open onOpenChange={onOpenChange} label="Pending" disableDismiss={false}>
        <button type="button">Inside</button>
      </Dialog>,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(onOpenChange).toHaveBeenCalledTimes(2);
  });

  it("ignores a scrim click on an exiting dialog", async () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <Dialog open onOpenChange={onOpenChange} label="Exiting">
        <button type="button">Inside</button>
      </Dialog>,
    );
    const scrim = screen.getByTestId("dialog-scrim");
    rerender(
      <Dialog open={false} onOpenChange={onOpenChange} label="Exiting">
        <button type="button">Inside</button>
      </Dialog>,
    );
    fireEvent.click(scrim);
    expect(onOpenChange).not.toHaveBeenCalled();
    await waitForDialogGone();
  });

  it("constrains the panel to the viewport and scrolls internally (structural classes only)", () => {
    renderDialog(true);
    const panel = screen.getByRole("dialog");
    expect(classesOf(panel)).toEqual(expect.arrayContaining(["max-h-[calc(100dvh-2rem)]", "overflow-y-auto", "w-full", "max-w-lg"]));
    expect(classesOf(panel.parentElement!)).toEqual(expect.arrayContaining(["fixed", "inset-0", "p-4"]));
  });
});
