import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export interface RemoveFromHistoryDialogProps {
  open: boolean;
  /** The USER-FACING number of the version being removed (the server's `displayNumber`), never the persisted one. */
  displayNumber: number | null;
  /** The removal request (or the retry) is in flight. */
  pending: boolean;
  /** A DEFINITIVE refusal from the server: nothing was changed. */
  error: string | null;
  /** R5.FIX5.D. The outcome could not be confirmed: the request may still complete. Shown instead of any "nothing changed" claim. */
  unresolved?: string | null;
  /** An authoritative status check ("Check again") is in flight. */
  checking?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onCheckAgain?: () => void;
  onExitComplete: () => void;
}

/**
 * R5.FIX5.B. Confirmation for removing a historical Brief version from the visible history. Same Dialog primitive and contract as `DeleteSourceDialog`: initial focus on Cancel, a
 * destructive confirm, dismissal blocked while the request is pending, and a failure shown INSIDE the dialog so the confirmation stays open with the version untouched.
 *
 * The wording is deliberate: the record is retained (research, strategy, outlines and billing history may reference it), so this is "Remove from history", never "Delete".
 */
export function RemoveFromHistoryDialog({ open, displayNumber, pending, error, unresolved = null, checking = false, onCancel, onConfirm, onCheckAgain, onExitComplete }: RemoveFromHistoryDialogProps) {
  const label = displayNumber !== null ? `Version ${displayNumber}` : "this version";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending && !checking) onCancel();
      }}
      disableDismiss={pending || checking}
      onExitComplete={onExitComplete}
    >
      <DialogHeader>
        <DialogTitle className="text-[20px]">Remove {label} from history?</DialogTitle>
        <DialogDescription className="text-[16px]">
          This version will no longer appear in your history, and later versions will be renumbered. Its underlying record will be retained to preserve course history. This action cannot be undone here. No credits are affected.
        </DialogDescription>
      </DialogHeader>
      {error && (
        <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2.5 text-[14px] text-danger">
          {error}
        </p>
      )}
      {unresolved && !error && (
        <p role="alert" className="rounded-md border border-warning/50 bg-warning/10 px-3 py-2.5 text-[14px] text-foreground">
          {unresolved}
        </p>
      )}
      <DialogFooter className="flex-col-reverse gap-3 sm:flex-row">
        {/* "Close" is deliberately not "Cancel": closing this dialog does not cancel a request that has already been sent. */}
        <Button type="button" variant="outline" data-autofocus disabled={pending || checking} onClick={onCancel} className="w-full sm:w-auto">
          {unresolved ? "Close" : "Cancel"}
        </Button>
        {unresolved && onCheckAgain && (
          <Button type="button" variant="outline" disabled={pending || checking} onClick={onCheckAgain} className="w-full sm:w-auto">
            {checking ? "Checking..." : "Check again"}
          </Button>
        )}
        <Button type="button" variant="destructive" disabled={pending || checking} onClick={onConfirm} className="w-full sm:w-auto">
          {pending ? "Removing..." : "Remove from history"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
