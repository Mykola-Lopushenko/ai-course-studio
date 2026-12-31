import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";

export interface AlertDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  isConfirming?: boolean;
}

/**
 * Built on the base Dialog for confirmation flows (archive/delete a course).
 *
 * While `isConfirming` is true, Escape and scrim clicks do not dismiss the
 * dialog (the confirm and cancel buttons are disabled too), so the pending
 * operation stays visible. Closing never cancels a server operation, and
 * dismissal returns as soon as `isConfirming` becomes false again (success or
 * failure), because it is derived from that prop on every render. Initial
 * focus lands on Cancel, the least destructive action; if Cancel is disabled
 * the dialog falls back to its first focusable control or the panel.
 *
 * It keeps the `dialog` role (not `alertdialog`) so existing role-based
 * queries and accessibility contracts are unchanged.
 */
export function AlertDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive,
  onConfirm,
  isConfirming,
}: AlertDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} disableDismiss={Boolean(isConfirming)}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" data-autofocus onClick={() => onOpenChange(false)} disabled={isConfirming}>
          {cancelLabel}
        </Button>
        <Button
          variant={destructive ? "destructive" : "default"}
          onClick={onConfirm}
          disabled={isConfirming}
        >
          {isConfirming ? "Working..." : confirmLabel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
