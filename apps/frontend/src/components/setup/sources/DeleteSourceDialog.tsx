import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export interface DeleteSourceDialogProps {
  open: boolean;
  /** Display name of the source being deleted (kept while the dialog animates out). */
  sourceLabel: string;
  pending: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  onExitComplete: () => void;
}

/**
 * Delete confirmation for one source. It uses the same Dialog primitive and the same contract as the shared
 * `AlertDialog` (initial focus on Cancel, a destructive confirm action, dismissal blocked while pending) but, unlike
 * `AlertDialog` - whose description is a plain string - it can also show the failure of the request inside the dialog,
 * so a failed delete keeps the confirmation open with a visible, announced error and the source untouched.
 */
export function DeleteSourceDialog({ open, sourceLabel, pending, error, onCancel, onConfirm, onExitComplete }: DeleteSourceDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) onCancel();
      }}
      disableDismiss={pending}
      onExitComplete={onExitComplete}
    >
      <DialogHeader>
        <DialogTitle className="text-[20px]">Delete this source?</DialogTitle>
        <DialogDescription className="text-[16px]">
          <span className="break-words font-medium text-foreground">{sourceLabel}</span> will be removed from this course. This can&apos;t be undone.
        </DialogDescription>
      </DialogHeader>
      {error && (
        <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2.5 text-[14px] text-danger">
          {error}
        </p>
      )}
      <DialogFooter className="flex-col-reverse gap-3 sm:flex-row">
        <Button type="button" variant="outline" data-autofocus disabled={pending} onClick={onCancel} className="w-full sm:w-auto">
          Cancel
        </Button>
        <Button type="button" variant="destructive" disabled={pending} onClick={onConfirm} className="w-full sm:w-auto">
          {pending ? "Deleting..." : "Delete source"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
