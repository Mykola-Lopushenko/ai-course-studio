import * as React from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import {
  focusInitial,
  getTopOpenDialog,
  isDialogRegistered,
  isFocusable,
  markDialogExiting,
  registerDialog,
  restoreFocus,
  unregisterDialog,
  type DialogEntry,
} from "./dialog-stack";

/**
 * Minimal hand-authored modal dialog (no Radix dependency, matching the rest
 * of this project's shadcn-style-but-dependency-light components).
 *
 * UX-1C.3 adds the accessibility behaviour the earlier version only
 * described: it is named and described by its `DialogTitle` / `DialogDescription`
 * (or an explicit `label`), moves focus in on open (an element marked
 * `data-autofocus`, else the first focusable control, else the panel), traps
 * Tab / Shift+Tab, returns focus to the opener on close, makes the rest of the
 * page `inert`, locks body scroll and constrains its height to the viewport.
 * The global pieces (Escape for the topmost dialog only, isolation, scroll
 * lock, focus guard) live in `dialog-stack.ts`, which also documents the
 * limitations (shadow DOM, iframes, ...). This is not a complete modal library.
 *
 * Dismissal is unchanged by default: Escape and a scrim click call
 * `onOpenChange(false)`. A caller may opt in to `disableDismiss` while an
 * operation is pending; that only suppresses these two gestures - it does not
 * cancel anything.
 */
export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
  /** Accessible name for a dialog that renders no `DialogTitle`. Ignored when a title is present. */
  label?: string;
  /**
   * Opt-in. While true, Escape and scrim clicks do not call `onOpenChange`.
   * Default false (dismissal behaves exactly as before).
   */
  disableDismiss?: boolean;
  /**
   * Presentation only (UX-2B). `center` (default) is the original centred
   * panel and is byte-for-byte unchanged. `drawer` anchors a full-height
   * panel to the left edge (navigation drawer). Both share the same stack,
   * focus, isolation and scroll-lock lifecycle.
   */
  variant?: "center" | "drawer";
  /**
   * Called once after the close animation has finished and focus restoration
   * has run (not when re-opened before the exit completed). Lets a caller run
   * work that must come after the opener regained focus.
   */
  onExitComplete?: () => void;
}

interface DialogContextValue {
  titleId: string;
  descriptionId: string;
  setTitleDomId: (id: string | null) => void;
  setDescriptionDomId: (id: string | null) => void;
}

const DialogContext = React.createContext<DialogContextValue | null>(null);

// Mirrors --ease-standard / --ease-exit; durations follow the micro / standard scale.
const EASE_ENTER: [number, number, number, number] = [0.2, 0, 0, 1];
const EASE_EXIT: [number, number, number, number] = [0.4, 0, 1, 1];
const DURATION_MICRO_S = 0.12;
const DURATION_BASE_S = 0.2;

export function Dialog({
  open,
  onOpenChange,
  children,
  label,
  disableDismiss = false,
  variant = "center",
  onExitComplete,
}: DialogProps) {
  const reduceMotion = useReducedMotion();
  const baseId = React.useId();
  const wrapperRef = React.useRef<HTMLDivElement>(null);
  const panelRef = React.useRef<HTMLDivElement>(null);
  const openerRef = React.useRef<HTMLElement | null>(null);
  const focusSessionRef = React.useRef(false);
  const mountedRef = React.useRef(false);

  // "Latest value" refs so the stable stack entry never calls a stale closure.
  const openRef = React.useRef(open);
  const onOpenChangeRef = React.useRef(onOpenChange);
  const disableDismissRef = React.useRef(disableDismiss);
  const onExitCompleteRef = React.useRef(onExitComplete);
  onExitCompleteRef.current = onExitComplete;
  openRef.current = open;
  onOpenChangeRef.current = onOpenChange;
  disableDismissRef.current = disableDismiss;

  const [titleDomId, setTitleDomId] = React.useState<string | null>(null);
  const [descriptionDomId, setDescriptionDomId] = React.useState<string | null>(null);

  const entryRef = React.useRef<DialogEntry | null>(null);
  if (entryRef.current === null) {
    entryRef.current = {
      id: baseId,
      phase: "open",
      lastFocused: null,
      getWrapper: () => wrapperRef.current,
      getPanel: () => panelRef.current,
      requestClose: () => {
        if (disableDismissRef.current) return;
        onOpenChangeRef.current(false);
      },
    };
  }
  const entry = entryRef.current;

  const contextValue = React.useMemo<DialogContextValue>(
    () => ({
      titleId: `${baseId}-title`,
      descriptionId: `${baseId}-description`,
      setTitleDomId,
      setDescriptionDomId,
    }),
    [baseId],
  );

  /** Restore focus once (idempotent across StrictMode and exit animations). */
  const finishClose = React.useCallback(() => {
    const hadFocusSession = focusSessionRef.current;
    const opener = openerRef.current;
    focusSessionRef.current = false;
    openerRef.current = null;
    entry.lastFocused = null;
    if (hadFocusSession) restoreFocus(opener);
  }, [entry]);

  // Unmount (and StrictMode's simulated unmount): release global state
  // synchronously; only restore focus if the component really stayed unmounted.
  React.useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      unregisterDialog(entry.id);
      queueMicrotask(() => {
        if (!mountedRef.current) finishClose();
      });
    };
  }, [entry, finishClose]);

  React.useLayoutEffect(() => {
    if (open) {
      if (!openerRef.current && !focusSessionRef.current) {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active !== document.body && !wrapperRef.current?.contains(active)) {
          openerRef.current = active;
        }
      }
      registerDialog(entry);
      const panel = panelRef.current;
      if (panel && !focusSessionRef.current) {
        focusSessionRef.current = true;
        focusInitial(panel);
      }
    } else if (isDialogRegistered(entry.id)) {
      markDialogExiting(entry.id);
      // A dialog underneath becomes the topmost: hand focus back to it now.
      // Otherwise the page is still isolated, so restore after the exit animation.
      if (getTopOpenDialog()) finishClose();
    }
  }, [open, entry, finishClose]);

  // Keep focus inside the topmost dialog when a control inside it is disabled
  // (e.g. a pending confirmation) or removed. Runs after every render.
  React.useEffect(() => {
    if (!open || getTopOpenDialog()?.id !== entry.id) return;
    const panel = panelRef.current;
    if (!panel) return;
    const active = document.activeElement;
    const lost =
      !active ||
      active === document.body ||
      !panel.contains(active) ||
      (active instanceof HTMLElement && active !== panel && !isFocusable(active, { allowNegativeTabIndex: true, root: panel }));
    if (lost) focusInitial(panel);
  });

  const handleExitComplete = React.useCallback(() => {
    if (openRef.current) return; // re-opened before the exit finished
    unregisterDialog(entry.id);
    finishClose();
    onExitCompleteRef.current?.();
  }, [entry, finishClose]);

  const isDrawer = variant === "drawer";

  return createPortal(
    <AnimatePresence onExitComplete={handleExitComplete}>
      {open && (
        <div
          ref={wrapperRef}
          className={
            isDrawer
              ? "fixed inset-0 z-50 overscroll-contain"
              : "fixed inset-0 z-50 flex items-center justify-center overscroll-contain p-4"
          }
        >
          <motion.div
            data-testid="dialog-scrim"
            className="absolute inset-0 bg-scrim/70 [[data-theme=light]_&]:bg-scrim/60"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduceMotion ? 0 : DURATION_MICRO_S, ease: EASE_ENTER }}
            onClick={() => {
              // An exiting dialog still renders its scrim for a moment; ignore it.
              if (openRef.current) entry.requestClose();
            }}
          />
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            tabIndex={-1}
            aria-labelledby={titleDomId ?? undefined}
            aria-label={titleDomId ? undefined : label}
            aria-describedby={descriptionDomId ?? undefined}
            className={
              isDrawer
                ? "absolute inset-y-0 left-0 z-10 flex h-dvh w-[85vw] max-w-80 flex-col overflow-y-auto border-r border-border-strong bg-sidebar shadow-xl focus:outline-none"
                : "relative z-10 max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto rounded-xl border border-border-strong bg-surface-raised p-5 shadow-xl focus:outline-none sm:p-6"
            }
            initial={
              isDrawer
                ? { opacity: reduceMotion ? 1 : 0.6, x: reduceMotion ? 0 : "-100%" }
                : { opacity: 0, scale: reduceMotion ? 1 : 0.98, y: reduceMotion ? 0 : 6 }
            }
            animate={
              isDrawer
                ? { opacity: 1, x: 0, transition: { duration: reduceMotion ? 0 : DURATION_BASE_S, ease: EASE_ENTER } }
                : { opacity: 1, scale: 1, y: 0, transition: { duration: reduceMotion ? 0 : DURATION_BASE_S, ease: EASE_ENTER } }
            }
            exit={
              isDrawer
                ? {
                    opacity: reduceMotion ? 1 : 0.6,
                    x: reduceMotion ? 0 : "-100%",
                    transition: { duration: reduceMotion ? 0 : DURATION_MICRO_S, ease: EASE_EXIT },
                  }
                : {
                    opacity: 0,
                    scale: reduceMotion ? 1 : 0.98,
                    y: reduceMotion ? 0 : 6,
                    transition: { duration: reduceMotion ? 0 : DURATION_MICRO_S, ease: EASE_EXIT },
                  }
            }
          >
            <DialogContext.Provider value={contextValue}>{children}</DialogContext.Provider>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

export function DialogHeader({ children, className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("mb-5 flex flex-col gap-1.5", className)} {...props}>
      {children}
    </div>
  );
}

export function DialogTitle({ children, className, id, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  const context = React.useContext(DialogContext);
  const domId = id ?? context?.titleId;
  const setTitleDomId = context?.setTitleDomId;
  React.useLayoutEffect(() => {
    if (!setTitleDomId || !domId) return;
    setTitleDomId(domId);
    return () => setTitleDomId(null);
  }, [setTitleDomId, domId]);
  return (
    <h2 id={domId} className={cn("text-lg font-semibold leading-snug", className)} {...props}>
      {children}
    </h2>
  );
}

export function DialogDescription({ children, className, id, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  const context = React.useContext(DialogContext);
  const domId = id ?? context?.descriptionId;
  const setDescriptionDomId = context?.setDescriptionDomId;
  React.useLayoutEffect(() => {
    if (!setDescriptionDomId || !domId) return;
    setDescriptionDomId(domId);
    return () => setDescriptionDomId(null);
  }, [setDescriptionDomId, domId]);
  return (
    <p id={domId} className={cn("text-[15px] leading-relaxed text-muted-foreground", className)} {...props}>
      {children}
    </p>
  );
}

export function DialogFooter({ children, className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("mt-6 flex flex-wrap justify-end gap-3", className)} {...props}>
      {children}
    </div>
  );
}
