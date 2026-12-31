/**
 * Pure navigation metadata for the authenticated shell (UX-2B). Kept free of
 * React so the active-state and title rules are unit-testable on their own.
 */

export interface NavDestination {
  label: string;
  to: string;
}

export const NAV_ITEMS: readonly NavDestination[] = [
  { label: "Dashboard", to: "/app" },
  { label: "Courses", to: "/app/courses" },
  { label: "Billing", to: "/app/billing" },
  { label: "Settings", to: "/app/settings" },
];

export const APP_NAME = "AI Course Builder";

/**
 * Comparison form of a pathname: trailing slashes removed (root "/" kept) and
 * lower-cased, because React Router matches paths case-insensitively
 * (`/APP/Billing` renders Billing). Used for matching and titles ONLY - the
 * browser URL, route definitions and route params are never rewritten.
 */
export function normalizePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed.toLowerCase();
}

/** The exact destination of a nav item is the current page. */
export function isExactPage(pathname: string, to: string): boolean {
  return normalizePath(pathname) === to;
}

/**
 * The nav item's section contains the current page. Dashboard (`/app`) is
 * exact-only (every authenticated URL starts with `/app`); every other
 * destination also owns its nested routes, on a path-segment boundary.
 */
export function isInSection(pathname: string, to: string): boolean {
  const path = normalizePath(pathname);
  if (to === "/app") return path === "/app";
  return path === to || path.startsWith(`${to}/`);
}

/** `aria-current` for a nav item: "page" only on its exact page, "true" on a nested page of its section. */
export function ariaCurrentFor(pathname: string, to: string): "page" | "true" | undefined {
  if (isExactPage(pathname, to)) return "page";
  if (isInSection(pathname, to)) return "true";
  return undefined;
}

/** Workspace context shown in the header (a section name, never a fake breadcrumb). */
export function sectionLabelFor(pathname: string): string {
  const match = NAV_ITEMS.find((item) => isInSection(pathname, item.to));
  return match?.label ?? "Workspace";
}

/** Page name used for `document.title`. Unknown `/app/*` paths are the authenticated 404. */
export function pageNameFor(pathname: string): string {
  const path = normalizePath(pathname);
  if (path === "/") return APP_NAME;
  if (path === "/sign-in") return "Sign in";
  if (path === "/app") return "Dashboard";
  if (path === "/app/courses") return "Courses";
  if (path === "/app/courses/new") return "New course";
  if (path === "/app/billing") return "Billing";
  if (path === "/app/settings") return "Settings";
  if (/^\/app\/courses\/[^/]+$/.test(path)) return "Course";
  if (/^\/app\/courses\/[^/]+\/intake$/.test(path)) return "Course intake";
  const stagePage = /^\/app\/courses\/[^/]+\/(setup|brief|research|strategy|outline|lessons)$/.exec(path);
  if (stagePage) return stagePage[1].charAt(0).toUpperCase() + stagePage[1].slice(1);
  if (/^\/app\/courses\/[^/]+\/lessons\/[^/]+$/.test(path)) return "Lesson workspace";
  return "Page not found";
}

export function documentTitleFor(pathname: string): string {
  const name = pageNameFor(pathname);
  return name === APP_NAME ? APP_NAME : `${name} · ${APP_NAME}`;
}
