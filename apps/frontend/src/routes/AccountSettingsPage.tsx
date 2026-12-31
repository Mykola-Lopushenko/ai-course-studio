import { PageContainer } from "@/components/layout/PageContainer";
import { PageHeader } from "@/components/layout/PageHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { AppearanceSection } from "@/components/settings/AppearanceSection";
import { LanguageRegionSection } from "@/components/settings/LanguageRegionSection";
import { ProfileSection } from "@/components/settings/ProfileSection";
import { SessionSection } from "@/components/settings/SessionSection";
import { useAuth } from "@/lib/auth-context";

/**
 * Settings. Profile, language and region are read-only: the identity API has
 * no update endpoint. Appearance reuses the existing ThemeProvider. Sign out
 * uses the existing auth logout.
 */
export function AccountSettingsPage() {
  const { user } = useAuth();

  return (
    <PageContainer variant="narrow" className="flex flex-col gap-6 lg:gap-8">
      <PageHeader title="Settings" description="Your profile, how the app looks, and your session." />
      {user ? (
        <>
          <ProfileSection user={user} />
          <AppearanceSection />
          <LanguageRegionSection user={user} />
          <SessionSection />
        </>
      ) : (
        // Defensive only: ProtectedRoute renders this page solely for a known
        // user, so a normal session never reaches this branch.
        <div role="status" aria-label="Loading your account">
          <Skeleton className="h-40 w-full" />
        </div>
      )}
    </PageContainer>
  );
}
