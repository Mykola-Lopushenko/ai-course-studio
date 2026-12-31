import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { IconAlertTriangle, IconLogOut } from "@/components/icons";
import { useAuth } from "@/lib/auth-context";
import { SettingsSection } from "./SettingsSection";

/**
 * Sign out, using the existing AuthContext `logout` unchanged. A ref guards
 * against a second initiation before React commits the pending state. On
 * success the auth layer clears the session and the protected route leaves this
 * page, so the pending state is simply left in place; on failure the guard is
 * released and a generic message is shown (the error itself is never rendered).
 */
export function SessionSection() {
  const { logout } = useAuth();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setFailed(false);
    try {
      await logout();
    } catch {
      inFlight.current = false;
      setPending(false);
      setFailed(true);
    }
  }

  return (
    <SettingsSection id="session" title="Account & session" description="Sign out of this account on this device.">
      <div className="flex flex-col items-start gap-4">
        <Button variant="outline" loading={pending} onClick={() => void signOut()}>
          <IconLogOut aria-hidden="true" className="h-4 w-4" />
          {pending ? "Signing out…" : "Sign out"}
        </Button>
        <p role="status" className="sr-only">
          {pending ? "Signing out…" : ""}
        </p>
        {failed && (
          <p role="alert" className="flex items-start gap-2 text-sm text-danger">
            <IconAlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <span>We couldn&apos;t sign you out. Please try again.</span>
          </p>
        )}
      </div>
    </SettingsSection>
  );
}
