import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { IconMoreHorizontal } from "@/components/icons";
import { Button } from "@/components/ui/button";
import type { CourseDetail } from "@ai-course-builder/shared";
import { cn } from "@/lib/utils";

const ITEM =
  "flex h-11 w-full items-center rounded-md px-3 text-left text-[15px] font-medium transition-colors duration-fast hover:bg-interactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Secondary course actions in one compact disclosure (UX-3B.3), so Archive and Delete never compete with Continue.
 * Behaviour is unchanged: Archive/Restore act immediately as before, Delete only opens the existing confirmation dialog.
 * Escape and a click outside close it (Escape returns focus to the trigger); there is no scroll listener.
 */
export function CourseActionsMenu({
  course,
  onArchive,
  onRestore,
  onRequestDelete,
}: {
  course: CourseDetail;
  onArchive: () => void;
  onRestore: () => void;
  onRequestDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  const close = () => setOpen(false);

  return (
    <div ref={rootRef} className="relative">
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="lg"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
        className="w-full sm:w-auto"
      >
        <IconMoreHorizontal aria-hidden="true" className="h-5 w-5" />
        More actions
      </Button>
      {open && (
        <div
          id={panelId}
          className="absolute right-0 z-20 mt-2 w-60 rounded-lg border border-border-strong bg-surface-raised p-1.5 shadow-lg"
        >
          <Link to={`/app/courses/${course.id}/intake`} onClick={close} className={ITEM}>
            {course.intakeCompletedAt ? "Edit intake" : "Continue intake"}
          </Link>
          {course.status !== "archived" ? (
            <button
              type="button"
              className={ITEM}
              onClick={() => {
                close();
                onArchive();
              }}
            >
              Archive course
            </button>
          ) : (
            <button
              type="button"
              className={ITEM}
              onClick={() => {
                close();
                onRestore();
              }}
            >
              Restore course
            </button>
          )}
          <button
            type="button"
            className={cn(ITEM, "text-danger")}
            onClick={() => {
              close();
              onRequestDelete();
            }}
          >
            Delete course
          </button>
        </div>
      )}
    </div>
  );
}
