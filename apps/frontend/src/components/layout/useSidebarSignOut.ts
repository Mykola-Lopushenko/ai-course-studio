import { useRef, useState } from "react";
import { useAuth } from "@/lib/auth-context";

export interface SidebarSignOut {
  pending: boolean;
  failed: boolean;
  /** Starts sign-out unless one is already in flight. Never rejects. */
  signOut: () => void;
  /** Clears a failure message without starting anything (the shell banner's Dismiss). */
  dismiss: () => void;
}

/**
 * Single owner of the sidebar / drawer Sign out action (UX-3B.1 / H-02).
 *
 * `AppShell` calls this once and hands the result to BOTH sidebar bodies (the
 * persistent sidebar and the modal drawer), so the two controls share one
 * in-flight guard. Same contract as the Settings `SessionSection`, using the
 * existing AuthContext `logout` unchanged: a ref (not React state) rejects a
 * second initiation made before the pending render commits; on success the
 * auth layer clears the session and the protected route leaves, so the pending
 * state is left in place; on failure the guard is released, a generic failure
 * flag is raised (the error itself is never exposed) and the user can retry.
 * Nothing retries automatically. `onFailed` lets the shell decide how the failure
 * is announced (see AppShell); it never starts a request.
 */
export function useSidebarSignOut(options: { onFailed?: () => void } = {}): SidebarSignOut {
  const { logout } = useAuth();
  const onFailedRef = useRef(options.onFailed);
  onFailedRef.current = options.onFailed;
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  function signOut() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setFailed(false);
    void (async () => {
      try {
        await logout();
      } catch {
        inFlight.current = false;
        setPending(false);
        setFailed(true);
        onFailedRef.current?.();
      }
    })();
  }

  return { pending, failed, signOut, dismiss: () => setFailed(false) };
}
