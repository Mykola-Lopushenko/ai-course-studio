import type { ReactNode } from "react";
import { Dialog } from "@/components/ui/dialog";
import { IconX } from "@/components/icons";

/**
 * Modal navigation drawer for widths below 1024px. It is the shared `Dialog`
 * (drawer presentation), so focus trap, initial focus, Escape, scrim click,
 * `inert` background, scroll lock and focus restoration all come from the
 * existing dialog stack - there is no second modal lifecycle here.
 *
 * `children` is the sidebar content; `brand` is placed beside the
 * close button.
 */
export function NavDrawer({
  open,
  onClose,
  onExitComplete,
  brand,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onExitComplete?: () => void;
  brand: ReactNode;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onExitComplete={onExitComplete}
      variant="drawer"
      label="Navigation menu"
    >
      <div className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        {brand}
        <button
          type="button"
          data-autofocus
          onClick={onClose}
          aria-label="Close navigation menu"
          className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-fast hover:bg-interactive hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        >
          <IconX className="h-5 w-5" />
        </button>
      </div>
      {children}
    </Dialog>
  );
}
