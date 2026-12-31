import { isValidElement } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes, type RouteObject } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, appRoutes } from "./App";
import { rootRoutes } from "./router";
import { AppLayout } from "@/layouts/AppLayout";
import { PublicLayout } from "@/layouts/PublicLayout";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { NavigationGuardProvider } from "@/lib/navigationGuard";
import { jsonResponse, renderShell, renderWithApp, settleShell, stubApi } from "../tests/shellHelpers";

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * `stubApi` plus an EXPLICIT provider-discovery response. The shared helper
 * answers unknown endpoints with an empty object, which must not stand in for
 * "the provider list is empty" now that Sign In separates loading, failure and
 * an empty list.
 */
function stubApiWithProviders(providers: string[]) {
  const api = stubApi({ me: "unauthenticated" });
  const base = api.fn;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/api/identity/providers") ? jsonResponse({ providers }) : base(input, init),
    ),
  );
  return api;
}

describe("public 404", () => {
  it.each(["/nope", "/a/b/c"])("renders Page not found inside the public layout for %s", async (route) => {
    stubApi({ me: "unauthenticated" });
    renderWithApp(<App />, { route });
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to home" })).toHaveAttribute("href", "/");
    // The public header's primary action follows the (unauthenticated) session.
    expect(await screen.findByRole("link", { name: "Start creating" })).toHaveAttribute("href", "/sign-in");
    expect(screen.queryByRole("navigation", { name: "Workspace" })).toBeNull();
    await waitFor(() => expect(document.title).toBe("Page not found · AI Course Builder"));
  });
});

describe("authenticated 404", () => {
  it("renders Page not found inside the application shell with Dashboard and Courses recovery links", async () => {
    stubApi();
    renderWithApp(<App />, { route: "/app/nope" });
    const heading = await screen.findByRole("heading", { level: 1, name: "Page not found" });
    const main = screen.getByRole("main");
    expect(main).toContainElement(heading);
    expect(within(main).getByRole("link", { name: "Go to Dashboard" })).toHaveAttribute("href", "/app");
    expect(within(main).getByRole("link", { name: "View courses" })).toHaveAttribute("href", "/app/courses");
    expect(screen.getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
    await settleShell();
  });

  it("treats deeper unknown /app paths as not found", async () => {
    stubApi();
    renderWithApp(<App />, { route: "/app/courses/abc/def/ghi" });
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    await settleShell();
  });

  it("recovery links lead to real pages, not back to the 404 (no loop)", async () => {
    stubApi();
    renderWithApp(<App />, { route: "/app/nope" });
    fireEvent.click(await screen.findByRole("link", { name: "Go to Dashboard" }));
    expect(await screen.findByRole("heading", { level: 1, name: /Welcome back/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).toBeNull();
    await settleShell();
  });
});

describe("unauthenticated access to protected paths", () => {
  it.each(["/app/nope", "/app", "/app/billing"])("redirects %s to Sign in without showing the 404 or the shell", async (route) => {
    stubApi({ me: "unauthenticated" });
    renderWithApp(<App />, { route });
    expect(await screen.findByText(/no sign-in providers are configured/i)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Workspace" })).toBeNull();
  });

  it("shows a retryable error, not the 404 or the sign-in page, when the identity read fails", async () => {
    stubApi({ me: "error" });
    renderWithApp(<App />, { route: "/app/nope" });
    expect(await screen.findByRole("heading", { level: 1, name: /couldn.t check your session/i })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).toBeNull();
    expect(screen.queryByText(/no sign-in providers/i)).toBeNull();
  });
});

describe("existing routes keep working", () => {
  it.each([
    ["/app", /Welcome back, Ada/],
    ["/app/courses", /Course Library/],
    ["/app/billing", /^Billing$/],
    ["/app/settings", /^Settings$/],
  ])("%s renders its page inside the shell", async (route, heading) => {
    stubApi();
    renderWithApp(<App />, { route });
    const h1 = await screen.findByRole("heading", { level: 1, name: heading });
    expect(screen.getByRole("main")).toContainElement(h1);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    await settleShell(/Credits: 340 available/);
  });

  it("renders the create-course page at /app/courses/new", async () => {
    stubApi();
    renderWithApp(<App />, { route: "/app/courses/new" });
    expect(await screen.findByRole("heading", { name: "Start a new course" })).toBeInTheDocument();
    await settleShell();
  });

  it("renders Sign in at /sign-in inside the public layout", async () => {
    stubApiWithProviders([]);
    renderWithApp(<App />, { route: "/sign-in" });
    expect(await screen.findByRole("heading", { level: 1, name: "Sign in to AI Course Builder" })).toBeInTheDocument();
    expect(await screen.findByText(/no sign-in providers are configured/i)).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Start creating" })).toBeInTheDocument();
  });

  // The route table is plain route objects (shared by the data router and by <App />), so these guarantees are checked
  // on the real structure rather than on source text.
  interface FlatRoute {
    route: RouteObject;
    ancestors: RouteObject[];
  }
  function flatten(routes: RouteObject[], ancestors: RouteObject[] = []): FlatRoute[] {
    return routes.flatMap((route) => [{ route, ancestors }, ...flatten(route.children ?? [], [...ancestors, route])]);
  }
  const elementType = (route: RouteObject) => (isValidElement(route.element) ? route.element.type : undefined);
  const isUnder = (entry: FlatRoute, layout: unknown) => entry.ancestors.some((ancestor) => elementType(ancestor) === layout);
  const find = (path: string) => {
    const matches = flatten(appRoutes).filter((entry) => entry.route.path === path);
    expect(matches, `route ${path}`).toHaveLength(1);
    return matches[0]!;
  };

  it("still declares every pre-existing route URL", () => {
    const declared = flatten(appRoutes).flatMap((entry) => (entry.route.path ? [entry.route.path] : []));
    for (const path of [
      "/",
      "/sign-in",
      "/app",
      "/app/courses",
      "/app/courses/new",
      "/app/courses/:id",
      "/app/courses/:id/intake",
      "/app/courses/:courseId/lessons/:lessonId",
      "/app/billing",
      "/app/settings",
    ]) {
      expect(declared, path).toContain(path);
    }
    // The studio's stage pages are still children of /app/courses/:id (the URL is the selected stage).
    const studio = find("/app/courses/:id");
    expect((studio.route.children ?? []).map((child) => (child.index ? "(index)" : child.path))).toEqual([
      "(index)",
      "setup",
      "brief",
      "research",
      "strategy",
      "outline",
      "lessons",
    ]);
  });

  it("keeps the authenticated catch-all inside ProtectedRoute and the public catch-all inside PublicLayout", () => {
    const publicCatchAll = find("*");
    expect(isUnder(publicCatchAll, PublicLayout)).toBe(true);
    expect(isUnder(publicCatchAll, ProtectedRoute)).toBe(false);

    const appCatchAll = find("/app/*");
    expect(isUnder(appCatchAll, ProtectedRoute)).toBe(true);
    expect(isUnder(appCatchAll, AppLayout)).toBe(true);
    expect(isUnder(appCatchAll, PublicLayout)).toBe(false);

    // Every authenticated page sits behind ProtectedRoute; the only public pages are Landing and Sign in.
    for (const path of ["/app", "/app/courses", "/app/courses/:id", "/app/courses/:id/intake", "/app/billing", "/app/settings"]) {
      expect(isUnder(find(path), ProtectedRoute), path).toBe(true);
    }
    for (const path of ["/", "/sign-in"]) expect(isUnder(find(path), ProtectedRoute), path).toBe(false);
  });

  it("hosts the application routes under the single navigation-guard root of the data router", () => {
    expect(rootRoutes).toHaveLength(1);
    expect(rootRoutes[0]!.children).toBe(appRoutes);
    const root = rootRoutes[0]!.element;
    expect(isValidElement(root)).toBe(true);
    // GuardedRoot renders the guard provider around the outlet; the provider is what registers the one blocker.
    expect(NavigationGuardProvider).toBeTypeOf("function");
  });
});

describe("route error boundary inside the shell", () => {
  let shouldThrow = true;
  let consoleError: { mockRestore: () => void };

  function Flaky() {
    if (shouldThrow) throw new Error("explosion with secret detail");
    return <h1>Recovered page</h1>;
  }

  beforeEach(() => {
    shouldThrow = true;
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  const extra = <Route path="/app/flaky" element={<Flaky />} />;

  it("shows the fallback while the shell stays usable", async () => {
    stubApi();
    renderShell("/app/flaky", { extraRoutes: extra });
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong");
    expect(screen.getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Dashboard" })).toHaveAttribute("href", "/app");
    expect(document.body.textContent).not.toMatch(/explosion|secret detail/);
    await settleShell();
  });

  it("resets on a real navigation made from the shell", async () => {
    stubApi();
    renderShell("/app/flaky", { extraRoutes: extra });
    await screen.findByRole("alert");
    await settleShell();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Workspace" })).getByRole("link", { name: "Billing" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Billing page" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retries only on an explicit Try again and issues no request of its own", async () => {
    const { calls } = stubApi();
    renderShell("/app/flaky", { extraRoutes: extra });
    await screen.findByRole("alert");
    await settleShell();
    const before = calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(calls.length).toBe(before);
    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Recovered page" })).toBeInTheDocument();
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });
});

describe("PublicLayout", () => {
  let consoleError: { mockRestore: () => void };

  beforeEach(() => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  function Boom(): never {
    throw new Error("public explosion");
  }

  it("exposes the theme control, a skip link and a focusable main", async () => {
    // The public header now reads the session (AuthContext), so the real providers are required.
    stubApi({ me: "unauthenticated" });
    renderWithApp(
      <Routes>
        <Route element={<PublicLayout />}>
          <Route path="/x" element={<p>Public page</p>} />
        </Route>
      </Routes>,
      { route: "/x" },
    );
    expect(screen.getByRole("link", { name: "Skip to main content" })).toHaveAttribute("href", "#public-main");
    expect(screen.getByRole("main")).toHaveAttribute("id", "public-main");
    expect(screen.getByRole("main")).toHaveAttribute("tabindex", "-1");
    const group = screen.getByRole("group", { name: "Color theme" });
    fireEvent.click(within(group).getByRole("button", { name: "Light theme" }));
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    // "Sign in" legitimately appears in both the header and the footer, so each assertion is scoped to its
    // landmark. jsdom applies no responsive CSS, so the desktop header actions are present (the closed
    // mobile menu is `hidden`, hence excluded from role queries): exactly one match per landmark.
    const header = screen.getByRole("banner");
    expect(await within(header).findByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
    expect(within(header).getByRole("link", { name: "Start creating" })).toHaveAttribute("href", "/sign-in");
    expect(within(screen.getByRole("contentinfo")).getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
  });

  it("contains a render error in the page area and offers a way home", () => {
    stubApi({ me: "unauthenticated" });
    renderWithApp(
      <Routes>
        <Route element={<PublicLayout />}>
          <Route path="/x" element={<Boom />} />
        </Route>
      </Routes>,
      { route: "/x" },
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    expect(screen.getByRole("link", { name: "Back to home" })).toHaveAttribute("href", "/");
    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/public explosion/);
  });
});
