import type { ComponentType } from "react";
import { Link, useLocation } from "react-router-dom";
import { IconDashboard, IconLibrary, IconSettings, IconWallet, type IconProps } from "@/components/icons";
import { cn } from "@/lib/utils";
import { ariaCurrentFor, isInSection, NAV_ITEMS } from "./navigation";

const NAV_ICONS: Record<string, ComponentType<IconProps>> = {
  "/app": IconDashboard,
  "/app/courses": IconLibrary,
  "/app/billing": IconWallet,
  "/app/settings": IconSettings,
};

export function NavItem({
  to,
  label,
  onNavigate,
}: {
  to: string;
  label: string;
  onNavigate?: () => void;
}) {
  const { pathname } = useLocation();
  const Icon = NAV_ICONS[to];
  const inSection = isInSection(pathname, to);
  return (
    <Link
      to={to}
      onClick={onNavigate}
      aria-current={ariaCurrentFor(pathname, to)}
      className={cn(
        "group relative flex h-12 items-center gap-3 rounded-lg px-3 text-[15px] font-medium",
        "transition-colors duration-fast",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
        inSection
          ? "bg-selected text-selected-foreground"
          : "text-foreground-secondary hover:bg-interactive hover:text-foreground",
      )}
    >
      {inSection && (
        <span aria-hidden="true" className="absolute inset-y-2.5 left-0 w-1 rounded-r-full bg-primary" />
      )}
      {Icon && <Icon className="h-5 w-5 shrink-0" />}
      <span className="truncate">{label}</span>
    </Link>
  );
}

/** Labelled primary navigation landmark: one per rendered shell (sidebar or drawer). */
export function NavList({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav aria-label="Workspace" className="flex flex-col gap-2">
      <p className="px-3 text-[13px] font-medium text-muted-foreground">Workspace</p>
      <ul className="flex flex-col gap-1">
        {NAV_ITEMS.map((item) => (
          <li key={item.to}>
            <NavItem to={item.to} label={item.label} onNavigate={onNavigate} />
          </li>
        ))}
      </ul>
    </nav>
  );
}
