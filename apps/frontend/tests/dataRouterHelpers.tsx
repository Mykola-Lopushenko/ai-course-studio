import { render } from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createMemoryRouter, Outlet, RouterProvider, type RouteObject } from "react-router-dom";
import { NavigationGuardProvider } from "@/lib/navigationGuard";
import { makeClient } from "./shellHelpers";

/** Data-router render helper (UX-3C.5A.5A): the navigation guard needs `useBlocker`, which only a data router provides. */

function GuardedRoot() {
  return (
    <NavigationGuardProvider>
      <Outlet />
    </NavigationGuardProvider>
  );
}

/**
 * Renders `routes` in a memory DATA router under the same guard root the application uses, with a QueryClient.
 * `entries`/`index` allow starting with history behind the current page (for Back/Forward tests).
 */
export function renderInDataRouter(
  routes: RouteObject[],
  { route = "/", entries, index, client = makeClient() }: { route?: string; entries?: string[]; index?: number; client?: QueryClient } = {},
) {
  const router = createMemoryRouter([{ element: <GuardedRoot />, children: routes }], {
    initialEntries: entries ?? [route],
    initialIndex: index,
  });
  const utils = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, client, ...utils };
}
