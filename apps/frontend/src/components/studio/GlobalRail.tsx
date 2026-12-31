import type { ComponentType } from "react";
import { Link, useLocation } from "react-router-dom";
import { IconDashboard, IconLibrary, IconLogOut, IconSettings, IconWallet, type IconProps } from "@/components/icons";
import { ariaCurrentFor, isInSection, NAV_ITEMS } from "@/components/layout/navigation";
import type { SidebarSignOut } from "@/components/layout/useSidebarSignOut";
import { cn } from "@/lib/utils";

const RAIL_ICONS: Record<string, ComponentType<IconProps>> = {
  "/app": IconDashboard,
  "/app/courses": IconLibrary,
  "/app/billing": IconWallet,
  "/app/settings": IconSettings,
};

const RAIL_BUTTON =
  "relative flex h-12 w-12 items-center justify-center rounded-lg transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1";

/**
 * Compact (64px) global navigation shown beside the contextual course sidebar from 1280px. It carries the same four
 * destinations as the full sidebar, each with an accessible name, plus Sign out (the failure message is the shell banner).
 */
export function GlobalRail({ signOut, brand }: { signOut: SidebarSignOut; brand: React.ReactNode }) {
  const { pathname } = useLocation();
  return (
    <>
      <div className="flex h-16 shrink-0 items-center justify-center border-b border-border">{brand}</div>
      <nav aria-label="Workspace" className="flex min-h-0 flex-1 flex-col items-center gap-2 overflow-y-auto py-5">
        {NAV_ITEMS.map((item) => {
          const Icon = RAIL_ICONS[item.to];
          const inSection = isInSection(pathname, item.to);
          return (
            <Link
              key={item.to}
              to={item.to}
              aria-label={item.label}
              title={item.label}
              aria-current={ariaCurrentFor(pathname, item.to)}
              className={cn(RAIL_BUTTON, inSection ? "bg-selected text-selected-foreground" : "text-foreground-secondary hover:bg-interactive hover:text-foreground")}
            >
              {inSection && <span aria-hidden="true" className="absolute inset-y-2.5 left-0 w-1 rounded-r-full bg-primary" />}
              {Icon && <Icon aria-hidden="true" className="h-5 w-5" />}
            </Link>
          );
        })}
      </nav>
      <div className="flex shrink-0 justify-center border-t border-border py-3">
        <button
          type="button"
          onClick={signOut.signOut}
          aria-label={signOut.pending ? "Signing out…" : "Sign out"}
          title="Sign out"
          aria-disabled={signOut.pending || undefined}
          aria-busy={signOut.pending || undefined}
          className={cn(RAIL_BUTTON, "text-foreground-secondary hover:bg-interactive hover:text-foreground", signOut.pending && "cursor-wait opacity-70")}
        >
          <IconLogOut aria-hidden="true" className="h-5 w-5" />
        </button>
      </div>
    </>
  );
}
