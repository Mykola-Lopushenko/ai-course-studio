import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Link, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonResponse, makeClient, renderWithApp, USER } from "../../../tests/shellHelpers";
import { PublicHeader } from "./PublicHeader";
import { PUBLIC_NAV_ITEMS } from "./landingContent";

/**
 * Public header behaviour. jsdom loads no CSS, so Tailwind's responsive
 * classes (`hidden xl:flex`, `xl:hidden`) are NOT applied: both the desktop
 * bar and the mobile trigger exist in the DOM here, and which one a real
 * viewport shows is a manual check. What IS asserted: the disclosure
 * semantics, the `hidden` attribute on the closed menu, focus and close rules,
 * the header's own listener lifecycle, and (as a class CONTRACT only, never as
 * geometry) the height and wordmark classes.
 */
const DESKTOP_QUERY = "(min-width: 1280px)";

let unexpected: string[] = [];
const cleanups: Array<() => void> = [];

function stubApi(me: "user" | "unauthenticated" | "pending") {
  unexpected = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/identity/me") {
        if (me === "user") return jsonResponse({ user: USER });
        if (me === "unauthenticated") return jsonResponse({ error: { message: "Not signed in" } }, 401);
        return new Promise<Response>(() => {});
      }
      unexpected.push(path);
      return jsonResponse({ error: { message: "unexpected request" } }, 404);
    }),
  );
}

type ChangeHandler = (event: { matches: boolean; media: string }) => void;

/**
 * A realistic MediaQueryList mock that tracks listener IDENTITY for the header's
 * own query only: every registration, every removal, and the set of listeners
 * currently active. Other queries (React, Motion, the test environment) are
 * ignored, so unrelated registrations can never affect these assertions.
 */
function installMatchMedia() {
  const registrations: ChangeHandler[] = [];
  const removals: ChangeHandler[] = [];
  const active = new Set<ChangeHandler>();
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: (type: string, listener: ChangeHandler) => {
        if (type !== "change" || query !== DESKTOP_QUERY) return;
        registrations.push(listener);
        active.add(listener);
      },
      removeEventListener: (type: string, listener: ChangeHandler) => {
        if (type !== "change" || query !== DESKTOP_QUERY) return;
        removals.push(listener);
        active.delete(listener);
      },
      dispatchEvent: () => true,
    })),
  );
  return {
    registrations,
    removals,
    active,
    /** Delivers a `change` event to every ACTIVE listener, as a real viewport change would. */
    dispatch: (matches: boolean) => act(() => [...active].forEach((listener) => listener({ matches, media: DESKTOP_QUERY }))),
  };
}

/**
 * Records `keydown` registrations on `document` by handler identity, passing
 * every call through to the real implementation. Assertions use a DELTA against
 * a baseline taken after render, so listeners installed by anything else never matter.
 */
function trackDocumentKeydown() {
  const active = new Set<unknown>();
  const added: unknown[] = [];
  const removed: unknown[] = [];
  const realAdd = document.addEventListener.bind(document);
  const realRemove = document.removeEventListener.bind(document);
  const addSpy = vi.spyOn(document, "addEventListener").mockImplementation(((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === "keydown") {
      added.push(listener);
      active.add(listener);
    }
    realAdd(type, listener, options);
  }) as typeof document.addEventListener);
  const removeSpy = vi.spyOn(document, "removeEventListener").mockImplementation(((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === "keydown") {
      removed.push(listener);
      active.delete(listener);
    }
    realRemove(type, listener, options);
  }) as typeof document.removeEventListener);
  cleanups.push(() => {
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });
  return { active, added, removed };
}

let media: ReturnType<typeof installMatchMedia>;

beforeEach(() => {
  media = installMatchMedia();
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.unstubAllGlobals();
  expect(unexpected, "requests the header must not make").toEqual([]);
});

function Where() {
  const { pathname, hash } = useLocation();
  return <p data-testid="where">{`${pathname}${hash}`}</p>;
}

function renderHeader(route = "/", strict = false) {
  return renderWithApp(
    <>
      <PublicHeader />
      <Routes>
        <Route path="/" element={<main>home</main>} />
        <Route path="/sign-in" element={<main>sign in page</main>} />
        <Route path="/other" element={<main><Link to="/">to home</Link></main>} />
      </Routes>
      <Where />
    </>,
    { route, client: makeClient(), strict },
  );
}

const trigger = () => screen.getByRole("button", { name: "Menu" });
const menu = () => document.getElementById("public-menu") as HTMLElement;
const brand = () => screen.getByRole("link", { name: "AI Course Builder" });
const menuNav = () => screen.getByRole("navigation", { name: "Primary menu" });

describe("brand, navigation and calls to action", () => {
  it("renders the brand link to / and the desktop primary navigation with every section link", async () => {
    stubApi("unauthenticated");
    renderHeader();
    await screen.findAllByRole("link", { name: "Start creating" });
    expect(brand()).toHaveAttribute("href", "/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual(
      PUBLIC_NAV_ITEMS.map((item) => [item.label, item.to]),
    );
  });

  it("marks Home as the current page only on / without a hash", async () => {
    stubApi("unauthenticated");
    renderHeader("/");
    await screen.findAllByRole("link", { name: "Start creating" });
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(nav).getByRole("link", { name: "Pricing" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/#pricing"));
    expect(within(nav).getByRole("link", { name: "Home" })).not.toHaveAttribute("aria-current");
  });

  it("offers Sign in plus 'Start creating' to a signed-out visitor, both to /sign-in", async () => {
    stubApi("unauthenticated");
    renderHeader();
    const start = await screen.findAllByRole("link", { name: "Start creating" });
    start.forEach((l) => expect(l).toHaveAttribute("href", "/sign-in"));
    screen.getAllByRole("link", { name: "Sign in" }).forEach((l) => expect(l).toHaveAttribute("href", "/sign-in"));
  });

  it("offers only 'Open workspace' to a signed-in visitor", async () => {
    stubApi("user");
    renderHeader();
    const open = await screen.findAllByRole("link", { name: "Open workspace" });
    open.forEach((l) => expect(l).toHaveAttribute("href", "/app"));
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it("offers a neutral 'Continue' while the session is unresolved", () => {
    stubApi("pending");
    renderHeader();
    screen.getAllByRole("link", { name: "Continue" }).forEach((l) => expect(l).toHaveAttribute("href", "/sign-in"));
    expect(screen.queryByRole("link", { name: "Start creating" })).toBeNull();
  });

  it("has exactly one theme control and no nested interactive elements", async () => {
    stubApi("unauthenticated");
    const { container } = renderHeader();
    await screen.findAllByRole("link", { name: "Start creating" });
    expect(screen.getAllByRole("group", { name: "Color theme" })).toHaveLength(1);
    expect(container.querySelectorAll("a button, button a, a a, button button")).toHaveLength(0);
  });
});

describe("responsive class contract (not geometry: jsdom has no layout)", () => {
  it("keeps the brand link's accessible name while the wordmark is visually hidden below 440px", () => {
    stubApi("unauthenticated");
    renderHeader();
    const wordmark = within(brand()).getByText("AI Course Builder");
    // Hidden visually by default, shown from 440px, and never allowed to wrap.
    expect(wordmark).toHaveClass("sr-only", "min-[440px]:not-sr-only", "whitespace-nowrap");
    expect(brand()).toHaveAccessibleName("AI Course Builder");
    expect(within(brand()).getByText("A")).toHaveAttribute("aria-hidden", "true");
  });

  it("caps the sticky header at the viewport height (dvh with a vh fallback) and makes only the open menu scroll", () => {
    stubApi("unauthenticated");
    renderHeader();
    const header = screen.getByRole("banner");
    expect(header).toHaveClass("sticky", "top-0", "flex", "flex-col", "max-h-screen", "supports-[height:100dvh]:max-h-dvh");
    expect(menu()).toHaveClass("min-h-0", "overflow-y-auto", "overscroll-contain");
    // The bar itself never shrinks, so the scrollable menu absorbs any lack of height.
    expect(header.firstElementChild).toHaveClass("shrink-0");
    // Non-modal: the menu stays in flow, and nothing locks or hides page scrolling.
    expect(menu()).not.toHaveClass("fixed");
    expect(menu()).not.toHaveClass("absolute");
    fireEvent.click(trigger());
    expect(document.body.style.overflow).toBe("");
    expect(document.documentElement.style.overflow).toBe("");
  });
});

describe("mobile disclosure menu", () => {
  it("is closed by default: trigger collapsed, controlled element exists and is hidden", () => {
    stubApi("unauthenticated");
    renderHeader();
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).toHaveAttribute("aria-controls", "public-menu");
    expect(menu()).toBeInTheDocument();
    expect(menu()).toHaveAttribute("hidden");
    expect(screen.queryByRole("navigation", { name: "Primary menu" })).toBeNull();
  });

  it("opens and closes from the trigger, keeping aria-expanded in step", () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(menu()).not.toHaveAttribute("hidden");
    expect(within(menuNav()).getAllByRole("link").length).toBeGreaterThanOrEqual(PUBLIC_NAV_ITEMS.length + 1);
    fireEvent.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(menu()).toHaveAttribute("hidden");
  });

  it("is non-modal: no dialog role, no aria-modal, nothing outside is made inert or hidden", () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector("[aria-modal]")).toBeNull();
    expect(document.querySelector("[inert]")).toBeNull();
    expect(screen.getByRole("main")).not.toHaveAttribute("aria-hidden");
  });

  it("closes on Escape and returns focus to the trigger", () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    const first = within(menuNav()).getAllByRole("link")[0]!;
    first.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(menu()).toHaveAttribute("hidden");
    expect(trigger()).toHaveFocus();
  });

  it("ignores Escape while closed (no focus theft)", () => {
    stubApi("unauthenticated");
    renderHeader();
    const other = document.createElement("button");
    document.body.appendChild(other);
    other.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(other).toHaveFocus();
    other.remove();
  });

  it("closes when a menu link is activated and navigates to its destination", async () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    fireEvent.click(within(menuNav()).getByRole("link", { name: "Pricing" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/#pricing"));
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(menu()).toHaveAttribute("hidden");
  });

  it("closes when the menu's call-to-action is activated", async () => {
    stubApi("unauthenticated");
    renderHeader();
    await screen.findAllByRole("link", { name: "Start creating" });
    fireEvent.click(trigger());
    fireEvent.click(within(menuNav()).getByRole("link", { name: "Start creating" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/sign-in"));
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes when the route changes from outside the menu", async () => {
    stubApi("unauthenticated");
    renderHeader("/other");
    fireEvent.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("link", { name: "to home" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/$/));
    await waitFor(() => expect(trigger()).toHaveAttribute("aria-expanded", "false"));
  });

  it("closes when the viewport grows to the desktop layout, and not on a non-matching event", () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    media.dispatch(false);
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    media.dispatch(true);
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
  });

  it("works when matchMedia is unavailable", () => {
    stubApi("unauthenticated");
    vi.stubGlobal("matchMedia", undefined);
    renderHeader();
    fireEvent.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
  });
});

describe("focus after the menu closes (UX-2G.5, F-06)", () => {
  it("moves focus from an activated menu link to the visible trigger, without scrolling, and still navigates", async () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    const link = within(menuNav()).getByRole("link", { name: "Pricing" });
    link.focus();
    const focusSpy = vi.spyOn(trigger(), "focus");
    fireEvent.click(link);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(trigger()).toHaveFocus();
    expect(document.body).not.toHaveFocus();
    expect(menu()).toHaveAttribute("hidden");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/#pricing"));
    expect(trigger()).toHaveFocus();
  });

  it("does the same for a cross-route action and leaves focus on the persistent header (no stale element)", async () => {
    stubApi("unauthenticated");
    renderHeader("/other");
    await screen.findAllByRole("link", { name: "Start creating" });
    fireEvent.click(trigger());
    const link = within(menuNav()).getByRole("link", { name: "Sign in" });
    link.focus();
    fireEvent.click(link);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/sign-in"));
    expect(trigger()).toHaveFocus();
    expect(trigger().isConnected).toBe(true);
    expect(menu()).toHaveAttribute("hidden");
  });

  it("leaves a modified click alone: menu stays open and focus does not move (new-tab behaviour is native)", () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    const link = within(menuNav()).getByRole("link", { name: "Features" });
    link.focus();
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      fireEvent.click(link, modifier);
      expect(trigger()).toHaveAttribute("aria-expanded", "true");
      expect(link).toHaveFocus();
    }
  });

  it("never takes focus from an element outside the menu", async () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    fireEvent.click(within(menuNav()).getByRole("link", { name: "FAQ" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/#faq"));
    expect(menu()).toHaveAttribute("hidden");
    expect(outside).toHaveFocus();
    outside.remove();
  });

  it("moves focus to the trigger when a navigation from outside the menu would hide the focused menu link", async () => {
    stubApi("unauthenticated");
    renderHeader("/other");
    fireEvent.click(trigger());
    within(menuNav()).getAllByRole("link")[0]!.focus();
    fireEvent.click(screen.getByRole("link", { name: "to home" }));
    await waitFor(() => expect(trigger()).toHaveAttribute("aria-expanded", "false"));
    expect(trigger()).toHaveFocus();
  });

  it("does not focus the (desktop-hidden) trigger on viewport growth: focus goes to the visible brand link", () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    within(menuNav()).getAllByRole("link")[0]!.focus();
    const triggerFocus = vi.spyOn(trigger(), "focus");
    media.dispatch(true);
    expect(menu()).toHaveAttribute("hidden");
    expect(triggerFocus).not.toHaveBeenCalled();
    expect(brand()).toHaveFocus();
  });

  it("also moves focus off the trigger itself on viewport growth, and leaves unrelated focus alone", () => {
    stubApi("unauthenticated");
    renderHeader();
    fireEvent.click(trigger());
    trigger().focus();
    media.dispatch(true);
    expect(brand()).toHaveFocus();

    const outside = document.createElement("button");
    document.body.appendChild(outside);
    fireEvent.click(trigger());
    outside.focus();
    media.dispatch(true);
    expect(outside).toHaveFocus();
    outside.remove();
  });

  it("does not move focus when the theme changes", () => {
    stubApi("unauthenticated");
    renderHeader();
    const light = screen.getByRole("button", { name: "Light theme" });
    light.focus();
    fireEvent.click(light);
    expect(light).toHaveFocus();
  });
});

describe("listener lifecycle - the header's own listeners only (UX-2G.5, F-08)", () => {
  it("registers exactly one desktop-query change listener on mount", () => {
    stubApi("unauthenticated");
    renderHeader();
    expect(media.registrations).toHaveLength(1);
    expect(media.active.size).toBe(1);
    expect(media.removals).toHaveLength(0);
  });

  it("removes that very same handler on unmount and leaves nothing active", () => {
    stubApi("unauthenticated");
    const { unmount } = renderHeader();
    const [registered] = media.registrations;
    unmount();
    expect(media.removals).toEqual([registered]);
    expect(media.removals[0]).toBe(registered);
    expect(media.active.size).toBe(0);
  });

  it("survives StrictMode's setup/cleanup/setup cycle: every removal matches an earlier registration and one listener stays active", () => {
    stubApi("unauthenticated");
    const { unmount } = renderHeader("/", true);
    expect(media.registrations.length).toBeGreaterThanOrEqual(1);
    for (const removed of media.removals) expect(media.registrations).toContain(removed);
    expect(media.registrations.length - media.removals.length).toBe(1);
    expect(media.active.size).toBe(1);
    expect(media.active.has(media.registrations[media.registrations.length - 1]!)).toBe(true);

    // The surviving listener works exactly once (no duplicate handler double-toggling).
    fireEvent.click(trigger());
    media.dispatch(true);
    expect(trigger()).toHaveAttribute("aria-expanded", "false");

    unmount();
    expect(media.active.size).toBe(0);
  });

  it("installs a document keydown listener only while the disclosure is open", () => {
    stubApi("unauthenticated");
    renderHeader();
    const keys = trackDocumentKeydown();
    const baseline = new Set(keys.active);
    const extra = () => [...keys.active].filter((l) => !baseline.has(l));

    expect(extra()).toHaveLength(0);
    fireEvent.click(trigger());
    expect(extra()).toHaveLength(1);
  });

  it("removes that same keydown handler when the disclosure closes, with no duplicates after repeated cycles", () => {
    stubApi("unauthenticated");
    renderHeader();
    const keys = trackDocumentKeydown();
    const baseline = new Set(keys.active);
    const extra = () => [...keys.active].filter((l) => !baseline.has(l));

    for (let cycle = 0; cycle < 3; cycle += 1) {
      fireEvent.click(trigger());
      expect(extra()).toHaveLength(1);
      const [installed] = extra();
      fireEvent.click(trigger());
      expect(keys.removed).toContain(installed);
      expect(extra()).toHaveLength(0);
    }
    expect(keys.added.filter((l) => !baseline.has(l))).toHaveLength(3);
  });

  it("removes the keydown handler on unmount while the disclosure is open", () => {
    stubApi("unauthenticated");
    const { unmount } = renderHeader();
    const keys = trackDocumentKeydown();
    const baseline = new Set(keys.active);
    fireEvent.click(trigger());
    const [installed] = [...keys.active].filter((l) => !baseline.has(l));
    expect(installed).toBeDefined();
    unmount();
    expect(keys.removed).toContain(installed);
    expect([...keys.active].filter((l) => !baseline.has(l))).toHaveLength(0);
  });

  it("keeps Escape working under StrictMode and leaves no keydown handler behind", () => {
    stubApi("unauthenticated");
    renderHeader("/", true);
    const keys = trackDocumentKeydown();
    const baseline = new Set(keys.active);
    fireEvent.click(trigger());
    expect([...keys.active].filter((l) => !baseline.has(l))).toHaveLength(1);
    within(menuNav()).getAllByRole("link")[0]!.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).toHaveFocus();
    expect([...keys.active].filter((l) => !baseline.has(l))).toHaveLength(0);
  });
});

describe("cross-route section navigation", () => {
  it("links from another page go to the landing page with the section hash", async () => {
    stubApi("unauthenticated");
    renderHeader("/sign-in");
    await screen.findAllByRole("link", { name: "Start creating" });
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getByRole("link", { name: "FAQ" })).toHaveAttribute("href", "/#faq");
    fireEvent.click(within(nav).getByRole("link", { name: "FAQ" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/#faq"));
    expect(within(nav).getByRole("link", { name: "Home" })).not.toHaveAttribute("aria-current");
  });

  it("opens directly on a hash URL without error", async () => {
    stubApi("unauthenticated");
    renderHeader("/#pricing");
    await screen.findAllByRole("link", { name: "Start creating" });
    expect(screen.getByTestId("where")).toHaveTextContent("/#pricing");
  });
});
