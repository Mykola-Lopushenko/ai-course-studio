import type { PublicUser } from "@ai-course-builder/shared";
import { localeDisplayName, timeZoneDisplayName } from "./accountDisplay";
import { ReadOnlyRow, SettingsSection } from "./SettingsSection";

function ValueWithCode({ friendly, code }: { friendly: string | null; code: string }) {
  if (!friendly) return <span>{code}</span>;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2 sm:justify-end">
      <span>{friendly}</span>
      <span className="text-sm font-normal text-muted-foreground">({code})</span>
    </span>
  );
}

/** Read-only account values, shown with their original codes. Nothing here changes the app language. */
export function LanguageRegionSection({ user }: { user: PublicUser }) {
  return (
    <SettingsSection
      id="region"
      title="Language & region"
      description="These values come from your account. They are shown for reference and don't change the language of this app."
    >
      <dl className="divide-y divide-border-subtle">
        <ReadOnlyRow label="Language">
          <ValueWithCode friendly={localeDisplayName(user.locale)} code={user.locale} />
        </ReadOnlyRow>
        <ReadOnlyRow label="Time zone">
          <ValueWithCode friendly={timeZoneDisplayName(user.timezone)} code={user.timezone} />
        </ReadOnlyRow>
      </dl>
    </SettingsSection>
  );
}
