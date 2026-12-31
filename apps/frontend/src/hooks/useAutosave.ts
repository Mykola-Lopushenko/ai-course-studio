import { useCallback, useEffect, useRef, useState } from "react";
import { useUnsavedChangesGuard } from "@/lib/navigationGuard";

/**
 * Task 11 (Outline Workspace). This repo has no prior autosave/debounce
 * pattern anywhere (CourseIntakeWizard's own "Autosave model" doc comment
 * explicitly chose save-on-navigate instead of a timer). This is a new,
 * narrowly-scoped hook: a single debounced-save-with-status primitive for
 * one field's value, built entirely out of plain React state/effects (no
 * new dependency, no change to how any existing panel saves). It is used
 * only by the Outline Workspace's manual module/lesson/topic field edits
 * (OutlineVersionPanel.tsx and friends) - manual edits that must never go
 * through the generation/credit pipeline (decision 5), which is exactly
 * what makes "just call this field's own PATCH mutation after a short
 * pause" the right shape here, unlike Script's existing explicit
 * edit-as-new-version form (LessonScriptPanel.tsx), which stays untouched.
 *
 * UX-3C.5A.5A - integrity rules:
 *  - A change that was never sent (debounce pending), is still in flight, or whose save failed is UNSAVED: it is never reported as saved,
 *    and it is protected against in-app navigation through the page's navigation guard (`useUnsavedChangesGuard`).
 *  - Unmounting does NOT save and does NOT claim the edit was saved: the timer is cancelled and the field's
 *    registrations are removed. Protection is coordinated through the navigation guard instead of an asynchronous
 *    flush-on-unmount, because nothing guarantees a late response could still be applied or surfaced.
 *  - Saves are serialized per field: an edit made while a save is in flight is sent after it completes, so an older
 *    completion can never clear (or overwrite) the state of a newer edit.
 *  - "Discard and leave" cancels what has not been sent yet. A request already sent cannot be recalled.
 */
export type AutosaveStatus = "idle" | "pending" | "saving" | "saved" | "error";

export interface UseAutosaveOptions<T> {
  /** Unique key for this one field instance (e.g. `module-${id}-title`). */
  id: string;
  /** The server's current value for this field. */
  value: T;
  /** Persists a new value. Rejecting flips status to "error". */
  onSave: (value: T) => Promise<unknown>;
  delayMs?: number;
  isEqual?: (a: T, b: T) => boolean;
}

export interface UseAutosaveResult<T> {
  draft: T;
  /** Call on every keystroke/change - updates the draft and (re)starts the debounce timer. */
  onChange: (value: T) => void;
  status: AutosaveStatus;
  error: string | null;
  /** Re-attempts the save immediately with the current draft, after a failure. */
  retry: () => void;
}

/**
 * Module-scope registry of which autosave fields currently have an
 * unsaved/in-flight/failed change, backing a single shared
 * `beforeunload` warning (refresh, tab close, external navigation) without
 * each field wiring its own window listener. In-app navigation is covered by
 * the navigation guard. Each entry is owned by one hook instance, so a stale
 * completion from an unmounted instance cannot clear a newer instance's entry.
 */
const unsavedFieldOwners = new Map<string, object>();
let beforeUnloadListenerAttached = false;

function ensureBeforeUnloadListener() {
  if (beforeUnloadListenerAttached || typeof window === "undefined") return;
  beforeUnloadListenerAttached = true;
  window.addEventListener("beforeunload", (event) => {
    if (unsavedFieldOwners.size === 0) return;
    event.preventDefault();
    // Legacy requirement for some browsers to actually show the prompt.
    event.returnValue = "";
  });
}

function markUnsaved(id: string, owner: object) {
  ensureBeforeUnloadListener();
  unsavedFieldOwners.set(id, owner);
}

function markSaved(id: string, owner: object) {
  if (unsavedFieldOwners.get(id) === owner) unsavedFieldOwners.delete(id);
}

const defaultIsEqual = <T,>(a: T, b: T) => a === b;

export function useAutosave<T>(options: UseAutosaveOptions<T>): UseAutosaveResult<T> {
  const { id, value, onSave, delayMs = 800 } = options;
  const isEqual = options.isEqual ?? defaultIsEqual;

  const [draft, setDraft] = useState(value);
  const [status, setStatus] = useState<AutosaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  // Mutable refs so the debounce timer/save call always see the latest
  // values without retriggering effects on every keystroke.
  const draftRef = useRef(value);
  const savedValueRef = useRef(value);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const ownerRef = useRef<object>({});
  const inFlightRef = useRef(false);
  // The debounce fired while a save was in flight: send the newest draft as soon as that save settles.
  const queuedRef = useRef(false);
  const unmountedRef = useRef(false);

  // Pick up an external value change (e.g. a regenerate/restore replacing
  // this field server-side) as long as there's no pending local edit in
  // flight - never clobber what the user is actively typing/saving.
  useEffect(() => {
    if (status === "idle" && isEqual(draftRef.current, savedValueRef.current)) {
      draftRef.current = value;
      savedValueRef.current = value;
      setDraft(value);
    }
  }, [value]);

  useEffect(() => {
    unmountedRef.current = false;
    const owner = ownerRef.current;
    return () => {
      unmountedRef.current = true;
      queuedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = undefined;
      // Remove the registration only. The edit is neither saved nor reported as saved.
      markSaved(id, owner);
    };
  }, [id]);

  const cancelUnsent = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = undefined;
    queuedRef.current = false;
    markSaved(id, ownerRef.current);
  }, [id]);

  // Everything that is not confirmed saved is protected: unsent (pending) edits, FAILED saves, and a save still IN FLIGHT.
  // A request that has been sent is not yet persisted - it may still fail, and once the page is left nobody would see
  // that. Navigation therefore waits behind the dialog until the save settles ("Stay"), or the user knowingly leaves.
  // Leaving cannot cancel or roll back a request already sent; "Discard and leave" only cancels what has not been sent.
  useUnsavedChangesGuard(status === "pending" || status === "saving" || status === "error", cancelUnsent);

  const doSave = useCallback(
    async (next: T) => {
      inFlightRef.current = true;
      queuedRef.current = false;
      setStatus("saving");
      setError(null);
      try {
        await onSaveRef.current(next);
        inFlightRef.current = false;
        savedValueRef.current = next;
        if (unmountedRef.current) return;
        if (isEqualRef.current(draftRef.current, next)) {
          // Nothing newer: a debounce armed by an edit that was reverted meanwhile has nothing left to send.
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = undefined;
          markSaved(id, ownerRef.current);
          setStatus("saved");
          return;
        }
        // A newer edit exists: it is still unsaved.
        setStatus("pending");
        if (queuedRef.current) {
          queuedRef.current = false;
          void doSave(draftRef.current);
        }
      } catch (err) {
        inFlightRef.current = false;
        queuedRef.current = false;
        if (unmountedRef.current) return;
        setStatus("error");
        setError(err instanceof Error ? err.message : "Could not save this change.");
      }
    },
    [id],
  );

  const onChange = useCallback(
    (next: T) => {
      draftRef.current = next;
      setDraft(next);
      if (isEqual(next, savedValueRef.current) && !inFlightRef.current) {
        // Reverted back to the last-saved value before the timer fired.
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = undefined;
        queuedRef.current = false;
        setStatus("idle");
        setError(null);
        markSaved(id, ownerRef.current);
        return;
      }
      setStatus("pending");
      markUnsaved(id, ownerRef.current);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined;
        if (inFlightRef.current) {
          queuedRef.current = true;
          return;
        }
        void doSave(draftRef.current);
      }, delayMs);
    },
    [delayMs, doSave, id, isEqual],
  );

  const retry = useCallback(() => {
    if (inFlightRef.current) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = undefined;
    void doSave(draftRef.current);
  }, [doSave]);

  return { draft, onChange, status, error, retry };
}
