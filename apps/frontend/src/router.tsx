import { createBrowserRouter, Outlet, type RouteObject } from "react-router-dom";
import { appRoutes } from "@/App";
import { NavigationGuardProvider } from "@/lib/navigationGuard";

/**
 * Root route of the data router: it hosts the single navigation guard (one native `useBlocker`, one dialog) above every
 * page, so any editor below can register unsaved work with it.
 */
function GuardedRoot() {
  return (
    <NavigationGuardProvider>
      <Outlet />
    </NavigationGuardProvider>
  );
}

/** The application's route objects under the guard root. Shared with the data-router test helper. */
export const rootRoutes: RouteObject[] = [{ element: <GuardedRoot />, children: appRoutes }];

/** Creates the browser data router. Call once, at module scope, never during a render. */
export function createAppRouter() {
  return createBrowserRouter(rootRoutes);
}
