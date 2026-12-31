import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { Link, Route, Routes, useNavigate, type NavigateFunction } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HERO_CONTENT } from "@/components/public/landingContent";
import { PublicLayout } from "@/layouts/PublicLayout";
import { LandingPage } from "@/routes/LandingPage";
import { SignInPage } from "@/routes/auth/SignInPage";
import { jsonResponse, renderWithApp } from "../../../tests/shellHelpers";

/**
 * Public route focus and scroll (UX-3B.1 / H-01). The REAL PublicLayout (header,
 * main landmark, error boundary, hook) wraps stand-in pages so each navigation
 * kind can be driven precisely. jsdom has no layout: scroll is asserted through a
 * `window.scrollTo` spy, focus through `document.activeElement`.
 */

let navigate: NavigateFunction | undefined;

function Home() {
  navigate = useNavigate();
  return (
    <>
      <h1>Home page</h1>
      <Link to="/sign-in">Go to sign in</Link>
      <Link to="/#pricing">Pricing link</Link>
      <Link to="/#faq">FAQ link</Link>
      <Link to="/?ref=docs">Query link</Link>
      <Link to="/plain">Plain page link</Link>
      <section id="pricing">
        <h2>Pricing</h2>
      </section>
    </>
  );
}

function SignIn() {
  navigate = useNavigate();
  return (
    <>
      <h1>Sign in page</h1>
      <Link to="/">Back to home link</Link>
      <Link to="/#pricing">Sign in to pricing link</Link>
    </>
  );
}

function PublicRoutes() {
  return (
    <Routes>
      <Route element={<PublicLayout />}>
        <Route path="/" element={<Home />} />
        <Route path="/sign-in" element={<SignIn />} />
        <Route path="/plain" element={<p>A page with no heading</p>} />
      </Route>
    </Routes>
  );
}

let scrollTo: ReturnType<typeof vi.fn>;
/** Every request path the pages under test are allowed to make; anything else is recorded and fails the test. */
const EXPECTED_PATHS = ["/api/identity/me", "/api/identity/providers"];
let unexpected: string[] = [];

beforeEach(() => {
  navigate = undefined;
  unexpected = [];
  scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (!EXPECTED_PATHS.includes(path)) unexpected.push(`${(init?.method ?? "GET").toUpperCase()} ${path}`);
      if (path === "/api/identity/me") return jsonResponse({ error: { message: "Not signed in" } }, 401);
      if (path === "/api/identity/providers") return jsonResponse({ providers: ["google"] });
      return jsonResponse({ error: { message: "unexpected request" } }, 404);
    }),
  );
});

afterEach(async () => {
  // Let in-flight requests settle first, so a late unexpected request cannot slip past the assertion.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const leftover = unexpected;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(leftover, "unexpected requests").toEqual([]);
});

const h1 = (name: string) => screen.getByRole("heading", { level: 1, name });
const main = () => document.getElementById("public-main") as HTMLElement;

function renderPublic(route = "/", strict = false) {
  return renderWithApp(<PublicRoutes />, { route, strict });
}

describe("public route focus: ordinary navigation", () => {
  it("moves focus to the Sign in heading and scrolls to the top when navigating Landing -> Sign In", async () => {
    renderPublic("/");
    fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
    expect(h1("Sign in page")).toHaveFocus();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    await screen.findAllByRole("link", { name: "Sign in" });
  });

  it("moves focus to the Landing heading and scrolls to the top when navigating Sign In -> Landing", async () => {
    renderPublic("/sign-in");
    fireEvent.click(screen.getByRole("link", { name: "Back to home link" }));
    expect(h1("Home page")).toHaveFocus();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    await screen.findAllByRole("link", { name: "Sign in" });
  });

  it("falls back to the main landmark when the destination has no heading", async () => {
    renderPublic("/");
    fireEvent.click(screen.getByRole("link", { name: "Plain page link" }));
    expect(screen.getByText("A page with no heading")).toBeInTheDocument();
    expect(main()).toHaveFocus();
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    await screen.findAllByRole("link", { name: "Sign in" });
  });

  it("focuses programmatically only: the heading keeps no tabindex once it loses focus", async () => {
    renderPublic("/");
    fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
    const heading = h1("Sign in page");
    expect(heading).toHaveFocus();
    act(() => heading.blur());
    expect(heading).not.toHaveAttribute("tabindex");
    await screen.findAllByRole("link", { name: "Sign in" });
  });

  it("uses an instant jump (numeric scrollTo arguments), never an animated scroll", async () => {
    renderPublic("/");
    fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
    for (const call of scrollTo.mock.calls) expect(call).toEqual([0, 0]);
    await screen.findAllByRole("link", { name: "Sign in" });
  });
});

describe("public route focus: navigations that must not move focus or scroll", () => {
  it("does nothing on the initial mount", async () => {
    renderPublic("/sign-in");
    await screen.findAllByRole("link", { name: "Sign in" });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(h1("Sign in page")).not.toHaveFocus();
    expect(main()).not.toHaveFocus();
  });

  it("does nothing on a direct hash load such as /#pricing", async () => {
    renderPublic("/#pricing");
    await screen.findAllByRole("link", { name: "Sign in" });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(h1("Home page")).not.toHaveFocus();
  });

  it("neither scrolls nor moves focus to the heading when arriving from another page at a hash destination", async () => {
    renderPublic("/sign-in");
    fireEvent.click(screen.getByRole("link", { name: "Sign in to pricing link" }));
    expect(screen.getByRole("heading", { level: 2, name: "Pricing" })).toBeInTheDocument();
    // The Landing page owns hash scrolling: the layout must not undo it, and focusing the heading would leave keyboard
    // position at the top of the page while the viewport shows another section.
    expect(scrollTo).not.toHaveBeenCalled();
    expect(h1("Home page")).not.toHaveFocus();
    expect(main()).not.toHaveFocus();
    await screen.findAllByRole("link", { name: "Sign in" });
  });

  it("does nothing for same-page hash navigation", async () => {
    renderPublic("/");
    const pricing = screen.getByRole("link", { name: "Pricing link" });
    pricing.focus();
    fireEvent.click(pricing);
    fireEvent.click(screen.getByRole("link", { name: "FAQ link" }));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(h1("Home page")).not.toHaveFocus();
    expect(pricing).toHaveFocus();
    await screen.findAllByRole("link", { name: "Sign in" });
  });

  it("does nothing for a query-string-only change", async () => {
    renderPublic("/");
    const query = screen.getByRole("link", { name: "Query link" });
    query.focus();
    fireEvent.click(query);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(h1("Home page")).not.toHaveFocus();
    expect(query).toHaveFocus();
    await screen.findAllByRole("link", { name: "Sign in" });
  });

  it("does not take focus from a field the user is editing", async () => {
    renderPublic("/");
    const field = document.createElement("input");
    document.body.appendChild(field);
    field.focus();
    try {
      fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
      expect(field).toHaveFocus();
    } finally {
      field.remove();
    }
    await screen.findAllByRole("link", { name: "Sign in" });
  });
});

describe("public route focus: browser history (POP)", () => {
  it("does not reset scroll on Back, but still moves focus to the heading without scrolling", async () => {
    renderPublic("/");
    fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    await act(async () => {
      navigate?.(-1);
    });
    expect(h1("Home page")).toHaveFocus();
    expect(scrollTo).toHaveBeenCalledTimes(1); // only the earlier PUSH; none for POP
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(focusSpy).not.toHaveBeenCalledWith({ preventScroll: false });
    await screen.findAllByRole("link", { name: "Sign in" });
  });

  it("treats Forward the same way", async () => {
    renderPublic("/");
    fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
    await act(async () => {
      navigate?.(-1);
    });
    await act(async () => {
      navigate?.(1);
    });
    expect(h1("Sign in page")).toHaveFocus();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    await screen.findAllByRole("link", { name: "Sign in" });
  });
});

describe("public route focus: mobile menu compatibility", () => {
  it("closes the open menu on navigation and leaves focus on the destination heading", async () => {
    renderPublic("/");
    await screen.findAllByRole("link", { name: "Sign in" });
    const trigger = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const menuLink = within(screen.getByRole("navigation", { name: "Primary menu" })).getByRole("link", { name: "Sign in" });
    menuLink.focus();
    fireEvent.click(menuLink);
    expect(h1("Sign in page")).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById("public-menu")).toHaveAttribute("hidden");
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("does not move focus or scroll when a same-page menu link is used (existing header focus handling stays in charge)", async () => {
    renderPublic("/");
    await screen.findAllByRole("link", { name: "Sign in" });
    const trigger = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(trigger);
    const featuresLink = within(screen.getByRole("navigation", { name: "Primary menu" })).getByRole("link", { name: "Features" });
    featuresLink.focus();
    fireEvent.click(featuresLink);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(h1("Home page")).not.toHaveFocus();
    expect(trigger).toHaveFocus(); // the header moves focus out of the menu it is closing
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});

describe("public route focus: lifecycle", () => {
  it("under React StrictMode does nothing on mount and acts exactly once per navigation", async () => {
    renderPublic("/", true);
    await screen.findAllByRole("link", { name: "Sign in" });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(h1("Home page")).not.toHaveFocus();
    fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(h1("Sign in page")).toHaveFocus();
  });

  it("acts once for a real navigation and stays silent after unmount (nothing is left behind)", async () => {
    const { unmount } = renderPublic("/");
    await screen.findAllByRole("link", { name: "Sign in" });
    fireEvent.click(screen.getByRole("link", { name: "Go to sign in" }));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    const heading = h1("Sign in page");
    expect(heading).toHaveFocus();
    unmount();
    expect(heading.isConnected).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.body);
  });

  it("contains no timers, polling or animated scrolling in its source", () => {
    const source = readFileSync(resolve(__dirname, "usePublicRouteNavigation.ts"), "utf8");
    expect(source).not.toMatch(/setTimeout|setInterval|requestAnimationFrame|MutationObserver|behavior|smooth/);
  });

  it("leaves the application shell's default focus behaviour (scroll allowed) unchanged", () => {
    const source = readFileSync(resolve(__dirname, "useRouteFocus.ts"), "utf8");
    expect(source).toContain("preventScroll: options.preventScroll ?? false");
  });
});

/**
 * The REAL LandingPage and SignInPage inside the REAL PublicLayout (UX-3B.1-D2 / F-01, F-04): the Landing hash effect
 * (`scrollIntoView`) and the layout hook run together here, so the two are proven not to fight each other.
 */
class StubIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

describe("public route focus: real Landing and Sign In pages", () => {
  let scrollIntoView: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);
    scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrollIntoView });
  });

  afterEach(() => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  const sectionOf = (call: number) => (scrollIntoView.mock.contexts[call] as Element).id;
  const primaryLink = (name: string) => within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name });
  const heroHeading = () => screen.getByRole("heading", { level: 1, name: HERO_CONTENT.headline });

  function renderReal(route: string) {
    return renderWithApp(
      <Routes>
        <Route element={<PublicLayout />}>
          <Route path="/" element={<LandingPage />} />
          <Route path="/sign-in" element={<SignInPage />} />
        </Route>
      </Routes>,
      { route },
    );
  }

  it("scrolls the Pricing section from Sign In and does not reset scroll or focus the heading", async () => {
    renderReal("/sign-in");
    await screen.findByRole("button", { name: "Continue with Google" });
    fireEvent.click(primaryLink("Pricing"));
    expect(heroHeading()).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(sectionOf(0)).toBe("pricing");
    expect(scrollTo).not.toHaveBeenCalled();
    expect(heroHeading()).not.toHaveFocus();
    expect(main()).not.toHaveFocus();
  });

  it("scrolls once for a direct /#pricing load and the layout does nothing", async () => {
    renderReal("/#pricing");
    await screen.findAllByRole("link", { name: "Sign in" });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(sectionOf(0)).toBe("pricing");
    expect(scrollTo).not.toHaveBeenCalled();
    expect(heroHeading()).not.toHaveFocus();
  });

  it("keeps same-page section links on the Landing page's own scrolling (no scrollTo, no focus move)", async () => {
    renderReal("/");
    await screen.findAllByRole("link", { name: "Sign in" });
    expect(scrollIntoView).not.toHaveBeenCalled();
    const faq = primaryLink("FAQ");
    faq.focus();
    fireEvent.click(faq);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(sectionOf(0)).toBe(faq.getAttribute("href")!.split("#")[1]);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(faq).toHaveFocus();
  });

  it("focuses the real Sign In heading and resets scroll for Landing -> Sign In, with no Landing hash scroll", async () => {
    renderReal("/");
    fireEvent.click((await screen.findAllByRole("link", { name: "Sign in" }))[0]!);
    expect(await screen.findByRole("heading", { level: 1, name: "Sign in to AI Course Builder" })).toHaveFocus();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("focuses the real Landing heading and resets scroll for Sign In -> Landing", async () => {
    renderReal("/sign-in");
    await screen.findByRole("button", { name: "Continue with Google" });
    fireEvent.click(screen.getByRole("link", { name: "Back to home" }));
    expect(heroHeading()).toHaveFocus();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
