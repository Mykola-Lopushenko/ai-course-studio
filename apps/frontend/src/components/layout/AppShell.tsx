import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { HealthStatus } from "@/components/HealthStatus";
import { IconAlertTriangle, IconArrowRight, IconLogOut, IconMenu, IconX } from "@/components/icons";
import { CourseHeaderContext, CourseStudioNav } from "@/components/studio/CourseStudioNav";
import { GlobalRail } from "@/components/studio/GlobalRail";
import { matchCourseRoute } from "@/lib/courseStages";
import { useAuth } from "@/lib/auth-context";
import { cn } from "@/lib/utils";
import { CreditPill } from "./CreditPill";
import { NavDrawer } from "./NavDrawer";
import { NavList } from "./NavItem";
import { SkipLink } from "./SkipLink";
import { ThemeToggle } from "./ThemeToggle";
import { sectionLabelFor } from "./navigation";
import { useSidebarSignOut, type SidebarSignOut } from "./useSidebarSignOut";
import { useKnownJobSettlement } from "./useKnownJobSettlement";
import { useDocumentTitle, useRouteFocus } from "./useRouteFocus";

export const MAIN_CONTENT_ID = "main-content";
const DESKTOP_QUERY = "(min-width: 1024px)";
/** Inside a course the compact rail + contextual sidebar need 1280px; between 1024 and 1279 the drawer still carries global navigation. */
const STUDIO_DESKTOP_QUERY = "(min-width: 1280px)";

/** The brand mark alone (the compact rail). */
function BrandMark() {
  return (
    <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
      <span className="text-sm font-bold">A</span>
    </span>
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-2.5 text-base font-semibold tracking-tight">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
        <span className="text-sm font-bold">A</span>
      </span>
      <span className="truncate">AI Course Builder</span>
    </div>
  );
}

/** Sidebar body shared by the persistent desktop sidebar and the drawer. */
function SidebarContent({
  onNavigate,
  showBrand,
  signOut,
  showFailure,
  courseId,
  hideScrollbar = false,
}: {
  /** R5.FIX5 (F5): the MOBILE drawer's scroll region shows no scrollbar chrome (it still scrolls by touch, wheel and keyboard). The persistent desktop sidebar keeps its native scrollbar. */
  hideScrollbar?: boolean;
  /** Inside a course: the contextual course navigation is part of this same (single) drawer, above the global destinations. */
  courseId?: string;
  onNavigate?: () => void;
  showBrand: boolean;
  signOut: SidebarSignOut;
  /** Only the modal drawer shows the failure inline; everywhere else the shell banner does (one message at a time). */
  showFailure: boolean;
}) {
  const { user } = useAuth();
  const displayName = user?.name ?? user?.email ?? "Account";
  return (
    <>
      {showBrand && (
        <div className="flex h-16 shrink-0 items-center border-b border-border px-4">
          <Brand />
        </div>
      )}
      <div className={cn("flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-3 py-5", hideScrollbar && "scrollbar-hidden")}>
        {courseId && (
          <>
            <CourseStudioNav courseId={courseId} onNavigate={onNavigate} />
            <hr className="border-border" />
          </>
        )}
        <NavList onNavigate={onNavigate} />
      </div>
      <div className="shrink-0 border-t border-border p-3">
        {/* Backend/database status is a development-only diagnostic, not
            customer-facing product surface. */}
        {import.meta.env.DEV && (
          <div className="mb-3 px-1">
            <HealthStatus />
          </div>
        )}
        <div className="flex items-center gap-3 px-1 pb-3">
          <span
            aria-hidden="true"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-selected text-[15px] font-semibold text-selected-foreground"
          >
            {displayName.charAt(0).toUpperCase()}
          </span>
          <div className="min-w-0">
            {user?.name && <p className="truncate text-[15px] font-medium">{user.name}</p>}
            <p className="truncate text-[13px] text-muted-foreground">{user?.email}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={signOut.signOut}
          aria-disabled={signOut.pending || undefined}
          aria-busy={signOut.pending || undefined}
          className={cn(
            "flex h-11 w-full items-center gap-3 rounded-lg px-3 text-[15px] font-medium text-foreground-secondary transition-colors duration-fast hover:bg-interactive hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
            signOut.pending && "cursor-wait opacity-70",
          )}
        >
          <IconLogOut className="h-5 w-5 shrink-0" />
          {signOut.pending ? "Signing out…" : "Sign out"}
        </button>
        {signOut.pending && (
          <p role="status" className="sr-only">
            Signing out…
          </p>
        )}
        {signOut.failed && showFailure && (
          <p role="alert" className="mt-2 flex items-start gap-2 px-3 text-[13px] text-danger">
            <IconAlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Couldn&apos;t sign out. Please try again.</span>
          </p>
        )}
      </div>
    </>
  );
}

/**
 * Authenticated application shell (UX-2B): persistent sidebar from 1024px, a
 * modal navigation drawer below it, a header with workspace context, credit
 * balance and theme control, a skip link and a focusable `main` landmark.
 *
 * UX-3B.3: the header is `sticky top-0` (the page scrolls in the window; no ancestor sets `overflow`, so it sticks to the
 * viewport) and the script editor's own sticky toolbar / AI-edit panel sit below it (`top-16` / `lg:top-20`).
 * Inside a course (`/app/courses/:id/...`) the shell adds the Course Studio navigation: a 64px global rail + a 264px
 * collapsible contextual sidebar from 1280px, the contextual sidebar alone from 1024px, and ONE combined drawer below.
 * It is still one shell instance for every authenticated route, so the financial session and the known-job observer
 * mounted above are never re-created by stage navigation.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  // UX-3B.2-B: keeps already-known generation jobs observed (and their credits synchronized) while the user moves between routes.
  const { user: sessionUser } = useAuth();
  useKnownJobSettlement(sessionUser?.id);
  const mainRef = useRef<HTMLElement>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const studioCourse = matchCourseRoute(pathname);
  const studioCourseId = studioCourse?.courseId;
  const inStudio = studioCourseId !== undefined;
  const [studioCollapsed, setStudioCollapsed] = useState(false);
  // "closing" covers the exit animation: the dialog restores focus to the menu
  // button only when it ends, so route focus waits for `onExitComplete`.
  const drawerPhase = useRef<"closed" | "open" | "closing">("closed");

  // The banner is only announced as an alert when the user cannot already have heard the failure inside the open drawer.
  const [drawerMounted, setDrawerMounted] = useState(false);
  const [bannerLive, setBannerLive] = useState(true);
  const sidebarSignOut = useSidebarSignOut({ onFailed: () => setBannerLive(drawerPhase.current !== "open") });
  useDocumentTitle();
  const { flush: flushRouteFocus } = useRouteFocus(mainRef, () => drawerPhase.current !== "closed");

  const openDrawer = useCallback(() => {
    drawerPhase.current = "open";
    setDrawerMounted(true);
    setBannerLive(false); // from now on the user has been in the menu: a later banner is shown, not re-announced
    setDrawerOpen(true);
  }, []);

  const closeDrawer = useCallback(() => {
    if (drawerPhase.current === "open") drawerPhase.current = "closing";
    setDrawerOpen(false);
  }, []);

  const handleDrawerExitComplete = useCallback(() => {
    drawerPhase.current = "closed";
    setDrawerMounted(false);
    flushRouteFocus();
  }, [flushRouteFocus]);

  // Close when the viewport grows into the persistent-sidebar range.
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(inStudio ? STUDIO_DESKTOP_QUERY : DESKTOP_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) closeDrawer();
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [closeDrawer, inStudio]);

  // Any pathname change (including browser back/forward) closes the drawer.
  useEffect(() => {
    closeDrawer();
  }, [pathname, closeDrawer]);

  return (
    <div data-app-shell="" className="flex min-h-dvh">
      <SkipLink targetId={MAIN_CONTENT_ID} />

      {inStudio ? (
        <>
          {/* Course Studio (>= 1280px): compact global rail. */}
          <div data-studio-rail="" className="sticky top-0 hidden h-dvh w-16 shrink-0 flex-col border-r border-border bg-sidebar xl:flex">
            <GlobalRail signOut={sidebarSignOut} brand={<BrandMark />} />
          </div>
          {/* Course Studio (>= 1024px): collapsible contextual sidebar. */}
          <div
            data-studio-sidebar=""
            data-collapsed={studioCollapsed || undefined}
            className={cn(
              "sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-border bg-sidebar lg:flex",
              studioCollapsed ? "w-[72px]" : "w-[264px]",
            )}
          >
            <div className={cn("flex h-16 shrink-0 items-center border-b border-border px-3", studioCollapsed ? "justify-center" : "justify-between gap-2")}>
              {!studioCollapsed && (
                <div className="min-w-0 xl:hidden">
                  <Brand />
                </div>
              )}
              <button
                type="button"
                onClick={() => setStudioCollapsed((value) => !value)}
                aria-label={studioCollapsed ? "Expand course navigation" : "Collapse course navigation"}
                aria-expanded={!studioCollapsed}
                aria-controls="course-studio-nav"
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-foreground-secondary transition-colors duration-fast hover:bg-interactive hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
              >
                <IconArrowRight aria-hidden="true" className={cn("h-5 w-5", !studioCollapsed && "rotate-180")} />
              </button>
            </div>
            <div id="course-studio-nav" className="min-h-0 flex-1 overflow-y-auto px-3 py-5">
              <CourseStudioNav courseId={studioCourseId} collapsed={studioCollapsed} />
            </div>
          </div>
        </>
      ) : (
        /* Persistent sidebar (>= 1024px). */
        <div className="sticky top-0 hidden h-dvh w-[264px] shrink-0 flex-col border-r border-border bg-sidebar lg:flex">
          <SidebarContent showBrand signOut={sidebarSignOut} showFailure={false} />
        </div>
      )}

      <NavDrawer
        open={drawerOpen}
        onClose={closeDrawer}
        onExitComplete={handleDrawerExitComplete}
        brand={<Brand />}
      >
        <SidebarContent onNavigate={closeDrawer} showBrand={false} signOut={sidebarSignOut} showFailure courseId={studioCourseId} hideScrollbar />
      </NavDrawer>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-gutter">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={openDrawer}
              aria-label="Open navigation menu"
              aria-haspopup="dialog"
              aria-expanded={drawerOpen}
              className={cn(
                "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-foreground-secondary transition-colors duration-fast hover:bg-interactive hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
                inStudio ? "xl:hidden" : "lg:hidden",
              )}
            >
              <IconMenu className="h-6 w-6" />
            </button>
            {studioCourse ? (
              // Hidden below 640px like the section label elsewhere, so the narrow header keeps room for the credit balance and theme control.
              <div className="hidden min-w-0 sm:block">
                <CourseHeaderContext courseId={studioCourse.courseId} section={studioCourse.section} />
              </div>
            ) : (
              <p className="hidden truncate text-base font-medium sm:block">{sectionLabelFor(pathname)}</p>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <CreditPill />
            <ThemeToggle />
          </div>
        </header>

        {sidebarSignOut.failed && !drawerMounted && (
          <div
            role={bannerLive ? "alert" : undefined}
            data-sign-out-failure="banner"
            className="flex items-start gap-3 border-b border-border bg-danger/10 px-gutter py-2 text-[15px] text-danger"
          >
            <IconAlertTriangle aria-hidden="true" className="mt-2.5 h-5 w-5 shrink-0" />
            <p className="min-w-0 flex-1 py-2.5">Couldn&apos;t sign out. Please try again.</p>
            <button
              type="button"
              onClick={sidebarSignOut.dismiss}
              aria-label="Dismiss sign-out message"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg transition-colors duration-fast hover:bg-interactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
            >
              <IconX aria-hidden="true" className="h-5 w-5" />
            </button>
          </div>
        )}

        <main
          id={MAIN_CONTENT_ID}
          ref={mainRef}
          tabIndex={-1}
          className="flex-1 px-gutter py-6 focus:outline-none lg:py-8"
        >
          <div className="mx-auto w-full max-w-content">{children}</div>
        </main>
      </div>
    </div>
  );
}
