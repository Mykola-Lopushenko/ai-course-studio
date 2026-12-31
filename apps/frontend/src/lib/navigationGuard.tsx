import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useBlocker, type BlockerFunction } from "react-router-dom";
import { AlertDialog } from "@/components/ui/alert-dialog";

/**
 * Unsaved-work navigation protection (UX-3C.5A.5A).
 *
 * ONE native router blocker (`useBlocker`) and ONE confirmation dialog serve every editor on the page. Editors never
 * call `useBlocker` themselves: they register an entry through `useUnsavedChangesGuard`, so several dirty fields cannot
 * compete for the blocker or stack duplicate dialogs.
 *
 * - Only a change of pathname is blocked: a search/hash change on the same page keeps the editor mounted and discards
 *   nothing.
 * - "Stay" resets the blocked transition and keeps every draft. "Discard and leave" lets each dirty entry cancel what
 *   it has not sent yet, then proceeds with the original transition exactly once.
 * - The guard never saves, completes, approves or regenerates anything.
 * - Every registered editor also arms the browser's own unload warning (refresh, tab close, external navigation) while
 *   it is dirty. That part works with or without a provider; only the in-app blocker needs the provider (a bare
 *   MemoryRouter in a unit test registers nothing with the blocker).
 * - Pathname-only blocking is deliberate and verified against the source: no guarded editor is unmounted, reset or
 *   re-keyed by a search/hash change (the only search-driven pages - the Overview's ?continue and the Lessons page's
 *   ?module - host no guarded editor). A future editor whose state a search change would discard must not rely on this.
 */

interface GuardEntry {
  isDirty: () => boolean;
  discard: () => void;
}

export class NavigationGuardStore {
  private readonly entries = new Set<GuardEntry>();

  register(entry: GuardEntry): () => void {
    this.entries.add(entry);
    return () => {
      this.entries.delete(entry);
    };
  }

  hasDirty(): boolean {
    for (const entry of this.entries) if (entry.isDirty()) return true;
    return false;
  }

  discardDirty(): void {
    for (const entry of [...this.entries]) if (entry.isDirty()) entry.discard();
  }
}

const NavigationGuardContext = createContext<NavigationGuardStore | null>(null);

/**
 * Browser-unload warning shared by every registered editor: one window listener for the page's lifetime, active only
 * while some entry is dirty. Entries leave the set on unmount (after a successful save the editor closes, after a
 * discard the page is left), so nothing stale keeps the warning armed.
 */
const unloadEntries = new Set<GuardEntry>();
let unloadListenerAttached = false;

function registerForUnload(entry: GuardEntry): () => void {
  if (!unloadListenerAttached && typeof window !== "undefined") {
    unloadListenerAttached = true;
    window.addEventListener("beforeunload", (event) => {
      for (const candidate of unloadEntries) {
        if (!candidate.isDirty()) continue;
        event.preventDefault();
        // Legacy requirement for some browsers to actually show the prompt.
        event.returnValue = "";
        return;
      }
    });
  }
  unloadEntries.add(entry);
  return () => {
    unloadEntries.delete(entry);
  };
}

/** Blocks a navigation only when it leaves the current page (pathname) while an editor holds unsaved work. */
export function shouldBlockNavigation(store: NavigationGuardStore): BlockerFunction {
  return ({ currentLocation, nextLocation }) => currentLocation.pathname !== nextLocation.pathname && store.hasDirty();
}

/** Must be rendered inside a data router (it calls `useBlocker`). */
export function NavigationGuardProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new NavigationGuardStore());
  const blockerFunction = useMemo(() => shouldBlockNavigation(store), [store]);
  const blocker = useBlocker(blockerFunction);
  const blocked = blocker.state === "blocked";

  function stay() {
    if (blocker.state === "blocked") blocker.reset();
  }

  function discardAndLeave() {
    // One decision, one transition: a second click or a re-render cannot proceed twice.
    if (blocker.state !== "blocked") return;
    store.discardDirty();
    blocker.proceed();
  }

  return (
    <NavigationGuardContext.Provider value={store}>
      {children}
      <AlertDialog
        open={blocked}
        onOpenChange={(open) => {
          if (!open) stay();
        }}
        title="Leave without saving?"
        description="You have changes that haven't been saved yet. If you leave now, they may be lost."
        confirmLabel="Discard and leave"
        cancelLabel="Stay"
        destructive
        onConfirm={discardAndLeave}
      />
    </NavigationGuardContext.Provider>
  );
}

export interface UnsavedChangesGuard {
  /**
   * Call right after an explicit Save/Complete succeeded and before navigating on: this entry (only) stops blocking until
   * its `dirty` value changes again. It is not a global bypass, so other editors stay protected.
   */
  release: () => void;
}

/**
 * Registers one editor's unsaved state with the page's navigation guard.
 * `dirty` is read when a navigation is attempted (not captured at registration). `onDiscard` runs when the user
 * confirms "Discard and leave", so the editor can cancel work it has not sent (it cannot recall a request already sent).
 */
export function useUnsavedChangesGuard(dirty: boolean, onDiscard?: () => void): UnsavedChangesGuard {
  const store = useContext(NavigationGuardContext);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const releasedRef = useRef(false);
  const onDiscardRef = useRef(onDiscard);
  onDiscardRef.current = onDiscard;

  // A later change of the dirty state (a new edit) re-arms the protection.
  useEffect(() => {
    releasedRef.current = false;
  }, [dirty]);

  useEffect(() => {
    const entry: GuardEntry = {
      isDirty: () => dirtyRef.current && !releasedRef.current,
      discard: () => {
        releasedRef.current = true;
        onDiscardRef.current?.();
      },
    };
    const unregisterUnload = registerForUnload(entry);
    const unregisterStore = store?.register(entry);
    return () => {
      unregisterUnload();
      unregisterStore?.();
    };
  }, [store]);

  const release = useCallback(() => {
    releasedRef.current = true;
  }, []);
  return { release };
}
