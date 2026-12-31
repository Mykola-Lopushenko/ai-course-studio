import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AlertDialog } from "./alert-dialog";

/**
 * UX-1C.3: AlertDialog pending-confirmation semantics. `isConfirming` is
 * supplied by the consumer (a mutation's `isPending` in production), so
 * dismissal protection is derived from it on every render and can never get
 * stuck after a failure. Closing never cancels the operation: while pending
 * the dialog simply cannot be dismissed with Escape or the scrim.
 *
 * jsdom does not implement `inert` or real browser focus behaviour; these
 * tests assert the attributes and the focus calls the component itself makes.
 */

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Mirrors the production consumers: pending state is true only while the operation is in flight. */
function Harness({ operation }: { operation: () => Promise<void> }) {
  const [open, setOpen] = useState(true);
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog
      open={open}
      onOpenChange={setOpen}
      title="Delete course?"
      description="All lessons will be removed."
      confirmLabel="Delete"
      destructive
      isConfirming={pending}
      onConfirm={async () => {
        setPending(true);
        try {
          await operation();
          setOpen(false);
        } catch {
          // The consumer surfaces its own error; the dialog must stay usable.
        } finally {
          setPending(false);
        }
      }}
    />
  );
}

describe("AlertDialog semantics", () => {
  it("keeps the dialog role and is named and described by its title and description", () => {
    render(
      <AlertDialog open onOpenChange={() => undefined} title="Delete course?" description="All lessons will be removed." onConfirm={() => undefined} />,
    );
    const dialog = screen.getByRole("dialog", { name: "Delete course?" });
    expect(dialog).toHaveAccessibleDescription("All lessons will be removed.");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("starts with focus on Cancel and wraps focus between Cancel and Confirm", () => {
    render(
      <AlertDialog open onOpenChange={() => undefined} title="Delete course?" description="Gone." confirmLabel="Delete" onConfirm={() => undefined} />,
    );
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", { name: "Delete" });
    expect(cancel).toHaveFocus();
    confirm.focus();
    expect(fireEvent.keyDown(confirm, { key: "Tab" })).toBe(false);
    expect(cancel).toHaveFocus();
  });
});

describe("AlertDialog pending dismissal protection", () => {
  it("ignores Escape and scrim clicks while confirming, without calling onOpenChange", () => {
    const onOpenChange = vi.fn();
    render(
      <AlertDialog open onOpenChange={onOpenChange} title="Delete?" description="Gone." onConfirm={() => undefined} isConfirming />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(onOpenChange).not.toHaveBeenCalled();
    // The pending state stays visible and the existing disabled controls are preserved.
    expect(screen.getByRole("button", { name: "Working..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it("restores normal dismissal as soon as the pending state ends", () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <AlertDialog open onOpenChange={onOpenChange} title="Delete?" description="Gone." onConfirm={() => undefined} isConfirming />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).not.toHaveBeenCalled();
    rerender(
      <AlertDialog open onOpenChange={onOpenChange} title="Delete?" description="Gone." onConfirm={() => undefined} isConfirming={false} />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(onOpenChange).toHaveBeenCalledTimes(2);
  });

  it("dismisses normally when isConfirming is omitted (default behaviour unchanged)", () => {
    const onOpenChange = vi.fn();
    render(<AlertDialog open onOpenChange={onOpenChange} title="Archive?" description="Later." onConfirm={() => undefined} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("falls back to the panel when both actions are already disabled on open", () => {
    render(
      <AlertDialog open onOpenChange={() => undefined} title="Delete?" description="Gone." onConfirm={() => undefined} isConfirming />,
    );
    expect(screen.getByRole("dialog")).toHaveFocus();
  });

  it("keeps the dialog open through a pending operation and closes it on success", async () => {
    const operation = deferred();
    render(<Harness operation={() => operation.promise} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("button", { name: "Working..." })).toBeDisabled();

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    operation.resolve();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("does not run the confirmed action twice when Delete is clicked repeatedly while pending", () => {
    const operation = deferred();
    const run = vi.fn(() => operation.promise);
    render(<Harness operation={run} />);
    const confirm = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole("button", { name: "Working..." }));
    fireEvent.click(screen.getByRole("button", { name: "Working..." }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not stay locked after the operation fails: controls and dismissal recover", async () => {
    const operation = deferred();
    render(<Harness operation={() => operation.promise} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    operation.reject(new Error("Network error"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).not.toBeDisabled());
    expect(screen.getByRole("button", { name: "Cancel" })).not.toBeDisabled();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("keeps focus inside the dialog when the pending state disables the focused action", async () => {
    const operation = deferred();
    render(<Harness operation={() => operation.promise} />);
    const confirm = screen.getByRole("button", { name: "Delete" });
    confirm.focus();
    fireEvent.click(confirm);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    operation.resolve();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});
