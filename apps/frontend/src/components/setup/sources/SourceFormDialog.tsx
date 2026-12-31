import type { FormEvent, ReactNode } from "react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { IconX } from "@/components/icons";

export interface SourceFormDialogProps {
  open: boolean;
  title: string;
  description: string;
  submitLabel: string;
  pendingLabel: string;
  /** True while the request is in flight: dismissal and a second submit are blocked. */
  pending: boolean;
  /** True when the form holds unsaved input; closing then asks before discarding it. */
  dirty: boolean;
  /** What the discard confirmation calls the content ("link", "note"). */
  discardNoun: string;
  /** Visible, announced failure of the last request (the typed values are kept). */
  error: string | null;
  onSubmit: () => void;
  /** Closes the dialog (called only when closing is allowed: nothing pending, nothing unsaved or discard confirmed). */
  onClose: () => void;
  /** Runs once the close animation is done: the place to reset the form. */
  onExitComplete: () => void;
  children: ReactNode;
}

/**
 * Shared shell of the Add link / Add note dialogs. Every way of closing (Cancel, the close button, Escape and a backdrop
 * click, which the Dialog reports through `onOpenChange(false)`) goes through `requestClose`:
 *  - while a request is pending nothing closes (`disableDismiss` on the Dialog and disabled buttons);
 *  - with unsaved input it opens a separate "Discard?" confirmation on top (Escape then closes only that confirmation);
 *  - otherwise it closes.
 * The dialog is closed by the caller only after a successful request, so a failure keeps the dialog and its values.
 */
export function SourceFormDialog({
  open,
  title,
  description,
  submitLabel,
  pendingLabel,
  pending,
  dirty,
  discardNoun,
  error,
  onSubmit,
  onClose,
  onExitComplete,
  children,
}: SourceFormDialogProps) {
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // Set when the user confirms "Discard": the form closes only AFTER the confirmation has finished closing (see below).
  const closeAfterDiscard = useRef(false);

  function requestClose() {
    // `closeAfterDiscard`: the discard was already confirmed and the form is about to close; a stray Escape / click in that
    // short window must not reopen the confirmation.
    if (pending || closeAfterDiscard.current) return;
    if (dirty) {
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    onSubmit();
  }

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) requestClose();
        }}
        disableDismiss={pending}
        onExitComplete={onExitComplete}
      >
        <DialogHeader className="relative pr-12">
          <DialogTitle className="text-[20px]">{title}</DialogTitle>
          <DialogDescription className="text-[16px]">{description}</DialogDescription>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Close ${title}`}
            disabled={pending}
            onClick={requestClose}
            className="absolute right-0 top-0"
          >
            <IconX aria-hidden="true" className="h-5 w-5" />
          </Button>
        </DialogHeader>
        <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-5">
          {children}
          {error && (
            <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2.5 text-[14px] text-danger">
              {error}
            </p>
          )}
          <DialogFooter className="mt-1 flex-col-reverse gap-3 sm:flex-row">
            <Button type="button" variant="outline" disabled={pending} onClick={requestClose} className="w-full sm:w-auto">
              Cancel
            </Button>
            <Button type="submit" disabled={pending} className="w-full sm:w-auto">
              {pending ? pendingLabel : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/*
        The discard confirmation is built from the Dialog primitive (like AlertDialog: focus starts on the safe "Keep
        editing", Escape closes only this dialog) so it can report when it has finished closing. Confirming first closes
        the confirmation - which hands focus back inside the still-open form - and only then closes the form. Closing both
        in one update would let the form's trigger focus be released while the confirmation still owned the page, so focus
        would not return to "Add link" / "Add note".
      */}
      <Dialog
        open={confirmingDiscard}
        onOpenChange={(next) => {
          if (!next) setConfirmingDiscard(false);
        }}
        onExitComplete={() => {
          if (!closeAfterDiscard.current) return;
          closeAfterDiscard.current = false;
          onClose();
        }}
      >
        <DialogHeader>
          <DialogTitle className="text-[20px]">{`Discard this ${discardNoun}?`}</DialogTitle>
          <DialogDescription className="text-[16px]">What you typed hasn&apos;t been added. If you discard it, it can&apos;t be recovered.</DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-col-reverse gap-3 sm:flex-row">
          <Button type="button" variant="outline" data-autofocus onClick={() => setConfirmingDiscard(false)} className="w-full sm:w-auto">
            Keep editing
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => {
              closeAfterDiscard.current = true;
              setConfirmingDiscard(false);
            }}
            className="w-full sm:w-auto"
          >
            Discard
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
