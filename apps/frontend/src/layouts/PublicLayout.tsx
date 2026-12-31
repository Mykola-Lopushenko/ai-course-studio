import { useRef } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { RouteErrorBoundary } from "@/components/feedback/RouteErrorBoundary";
import { SkipLink } from "@/components/layout/SkipLink";
import { usePublicRouteNavigation } from "@/components/layout/usePublicRouteNavigation";
import { useDocumentTitle } from "@/components/layout/useRouteFocus";
import { PublicFooter } from "@/components/public/PublicFooter";
import { PublicHeader } from "@/components/public/PublicHeader";

/** Shell for signed-out pages (landing, sign-in). */
export function PublicLayout() {
  const location = useLocation();
  const isLanding = location.pathname === "/";
  const mainRef = useRef<HTMLElement>(null);
  useDocumentTitle();
  usePublicRouteNavigation(mainRef);

  return (
    <div className="flex min-h-screen flex-col">
      <SkipLink targetId="public-main" />
      <PublicHeader />

      <main
        id="public-main"
        ref={mainRef}
        tabIndex={-1}
        className={isLanding ? "flex-1 focus:outline-none" : "flex flex-1 flex-col focus:outline-none"}
      >
        <RouteErrorBoundary resetKey={location.pathname} recovery={{ to: "/", label: "Back to home" }}>
          <Outlet />
        </RouteErrorBoundary>
      </main>

      <PublicFooter />
    </div>
  );
}
