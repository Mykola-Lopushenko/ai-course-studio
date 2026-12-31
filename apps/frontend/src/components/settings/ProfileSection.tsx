import type { PublicUser } from "@ai-course-builder/shared";
import { Badge } from "@/components/ui/badge";
import { initialsFor } from "./accountDisplay";
import { ReadOnlyRow, SettingsSection } from "./SettingsSection";

/**
 * Read-only: the identity API has no profile-update endpoint, so there is no
 * edit, save, avatar-upload or email-change control here.
 */
export function ProfileSection({ user }: { user: PublicUser }) {
  return (
    <SettingsSection
      id="profile"
      title="Personal profile"
      description="Your account details. They can't be edited here yet."
    >
      <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:gap-6">
        <span
          aria-hidden="true"
          className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-selected text-xl font-semibold text-selected-foreground"
        >
          {initialsFor(user.name, user.email)}
        </span>
        <dl className="min-w-0 flex-1 divide-y divide-border-subtle">
          <ReadOnlyRow label="Name">
            {user.name ? user.name : <span className="font-normal text-muted-foreground">No name set</span>}
          </ReadOnlyRow>
          <ReadOnlyRow label="Email">
            <span className="inline-flex flex-wrap items-center gap-2 sm:justify-end">
              <span>{user.email}</span>
              <Badge variant={user.emailVerified ? "success" : "warning"}>
                {user.emailVerified ? "Verified" : "Unverified"}
              </Badge>
            </span>
          </ReadOnlyRow>
        </dl>
      </div>
    </SettingsSection>
  );
}
