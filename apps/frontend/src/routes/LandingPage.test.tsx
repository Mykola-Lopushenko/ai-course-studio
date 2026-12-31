import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREDIT_CATALOG } from "@ai-course-builder/shared";
import { PublicLayout } from "@/layouts/PublicLayout";
import { ME_QUERY_KEY } from "@/lib/auth-context";
import { FAQ_CONTENT, FEATURES_CONTENT, HERO_CONTENT, HOW_IT_WORKS_CONTENT, PRICING_COPY, SHOWCASE_CONTENT } from "@/components/public/landingContent";
import { jsonResponse, makeClient, renderWithApp, USER } from "../../tests/shellHelpers";
import { LandingPage } from "./LandingPage";

/**
 * Landing page behaviour (UX-2G). jsdom has no layout, so nothing here proves
 * viewport geometry, visual design or real scrolling; those stay manual checks.
 * The fetch stub is strict: any request it does not list is recorded, answered
 * with a controlled 404 and fails the test in `afterEach`.
 */
type MeScript = "user" | "unauthenticated" | "error" | Promise<Response>;

let activeApi: { unexpected: string[] } | null = null;

function stubPublicApi(me: MeScript) {
  const calls: string[] = [];
  const unexpected: string[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    const key = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
    calls.push(key);
    if (key === "GET /api/identity/me") {
      if (me === "user") return jsonResponse({ user: USER });
      if (me === "unauthenticated") return jsonResponse({ error: { message: "Not signed in" } }, 401);
      if (me === "error") return jsonResponse({ error: { message: "internal backend detail" } }, 500);
      return me;
    }
    unexpected.push(key);
    return jsonResponse({ error: { message: "unexpected request" } }, 404);
  });
  vi.stubGlobal("fetch", fn);
  activeApi = { unexpected };
  return { fn, calls, unexpected };
}

const scrolled: Element[] = [];

/**
 * jsdom has no IntersectionObserver, but Motion's `whileInView` (the reveal on every landing section) constructs
 * one when an animated element mounts; without it the route Error Boundary replaced the whole page body (UX-2G.6B).
 * This stub only supplies the missing browser interface (the members Motion's viewport observer uses: constructor with
 * options, observe, unobserve; plus disconnect/takeRecords and the standard readonly fields). It never fires a callback,
 * so it proves nothing about real viewport animation. It is installed per test and removed by `vi.unstubAllGlobals()`.
 */
const observedByStub: Element[] = [];

class StubIntersectionObserver {
  readonly root: Element | Document | null;
  readonly rootMargin: string;
  readonly thresholds: number[];

  constructor(_callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
    this.root = options.root ?? null;
    this.rootMargin = options.rootMargin ?? "0px";
    this.thresholds = Array.isArray(options.threshold) ? options.threshold : [options.threshold ?? 0];
  }

  observe(target: Element) {
    observedByStub.push(target);
  }

  unobserve() {}

  disconnect() {}

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

/** Every "Route render error" the route Error Boundary logs; a Landing test must never cause one. */
const routeErrors: unknown[][] = [];
let restoreConsoleError: (() => void) | null = null;

beforeEach(() => {
  scrolled.length = 0;
  observedByStub.length = 0;
  routeErrors.length = 0;
  vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);
  const passThrough = console.error.bind(console);
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (args[0] === "Route render error") routeErrors.push(args);
    passThrough(...args);
  });
  restoreConsoleError = () => spy.mockRestore();
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: function scrollIntoView(this: Element) {
      scrolled.push(this);
    },
  });
});

afterEach(() => {
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  vi.unstubAllGlobals();
  restoreConsoleError?.();
  restoreConsoleError = null;
  expect(routeErrors, "the route Error Boundary must not have caught a render error").toEqual([]);
  const api = activeApi;
  activeApi = null;
  if (api) expect(api.unexpected, "requests to endpoints the Landing Page must not call").toEqual([]);
});

/** Positive render prerequisite (synchronous: the page body does not depend on the session read). */
function expectLandingRendered() {
  expect(screen.getByRole("heading", { level: 1, name: HERO_CONTENT.headline })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Something went wrong" })).toBeNull();
  for (const id of ["how-it-works", "features", "pricing", "faq"]) {
    expect(document.getElementById(id), `#${id} must be rendered`).not.toBeNull();
  }
}

function renderLanding(route = "/", client = makeClient()) {
  const result = renderWithApp(
    <Routes>
      <Route element={<PublicLayout />}>
        <Route path="/" element={<LandingPage />} />
      </Route>
    </Routes>,
    { route, client },
  );
  expectLandingRendered();
  return result;
}

const main = () => screen.getByRole("main");
const sectionById = (id: string) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing #${id}`);
  return element;
};
const regionOf = (headingId: string) => {
  const region = document.getElementById(headingId)?.closest("section");
  if (!region) throw new Error(`missing region of #${headingId}`);
  return region as HTMLElement;
};

/** The primary call to action in each intended place individually: public header, hero, pricing and final call to action. */
function expectCtaEverywhere(label: string, href: string) {
  for (const link of within(screen.getByRole("banner")).getAllByRole("link", { name: label })) {
    expect(link, "header").toHaveAttribute("href", href);
  }
  const regions = { hero: regionOf("hero-heading"), pricing: sectionById("pricing"), final: regionOf("final-cta-heading") };
  for (const [place, region] of Object.entries(regions)) {
    expect(within(region).getByRole("link", { name: label }), place).toHaveAttribute("href", href);
  }
}
const expectNoCta = (label: string) => expect(screen.queryAllByRole("link", { name: label })).toHaveLength(0);

/**
 * DOM-aware dollar-amount extraction. `textContent` glues sibling blocks together with no separator, so a price followed by
 * a credit quantity (`<p>$1</p><p>100 credits</p>`) reads as "$2100 credits" and a top-up price followed by the next row's
 * quantity reads as "$171,000" (UX-2G.6B-D4). Here every BLOCK element boundary is a separator, while inline elements
 * (span, a, strong...) are not, so a price split across inline elements is still read as one amount. Nothing is filtered
 * against an expected set: every amount found anywhere in the subtree is returned, in document order.
 */
const INLINE_TAGS = new Set(["A", "ABBR", "B", "BDO", "CITE", "CODE", "DFN", "EM", "I", "KBD", "MARK", "Q", "S", "SMALL", "SPAN", "STRONG", "SUB", "SUP", "TIME", "U", "VAR"]);
const NON_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE"]);
// Comma-grouped or plain integer, with any decimal part kept whole ("$2.50" must never be read as "$2").
const DOLLAR_AMOUNT = /\$\d{1,3}(?:,\d{3})+(?:\.\d+)?|\$\d+(?:\.\d+)?/g;

function textWithBlockBoundaries(root: Node): string {
  const parts: string[] = [];
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
      return;
    }
    const tag = node instanceof Element ? node.tagName.toUpperCase() : "";
    if (NON_TEXT_TAGS.has(tag)) return;
    const isBlock = node instanceof Element && !INLINE_TAGS.has(tag);
    if (isBlock) parts.push("\n");
    node.childNodes.forEach(visit);
    if (isBlock) parts.push("\n");
  };
  visit(root);
  return parts.join("");
}

const dollarAmounts = (root: Node) => textWithBlockBoundaries(root).match(DOLLAR_AMOUNT) ?? [];

function fragmentOf(html: string) {
  const box = document.createElement("div");
  box.innerHTML = html;
  return box;
}

describe("Landing page structure", () => {
  it("renders the whole page body through the route boundary, with the boundary's fallback absent", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    expect(screen.getByRole("heading", { level: 1, name: HERO_CONTENT.headline })).toBeInTheDocument();
    for (const id of ["how-it-works", "features", "pricing", "faq"]) expect(main()).toContainElement(sectionById(id));
    expect(within(main()).getByRole("heading", { level: 2, name: "Ready to build your next course?" })).toBeInTheDocument();
    expect(main().querySelector('[data-decorative="workspace-illustration"]')).not.toBeNull();
    expect(screen.queryByRole("heading", { name: "Something went wrong" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    // The stub supplied the missing browser interface and the whileInView reveal was exercised (not removed).
    expect(observedByStub.length).toBeGreaterThan(0);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("has exactly one h1, the approved headline", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent(HERO_CONTENT.headline);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("renders the expected h2 section headings in order", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const names = within(main()).getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(names).toEqual([
      SHOWCASE_CONTENT.heading,
      HOW_IT_WORKS_CONTENT.heading,
      FEATURES_CONTENT.heading,
      PRICING_COPY.heading,
      FAQ_CONTENT.heading,
      "Ready to build your next course?",
    ]);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("exposes stable section ids that are labelled landmarks with a header scroll offset", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    for (const id of ["how-it-works", "features", "pricing", "faq"]) {
      const section = sectionById(id);
      expect(section.tagName).toBe("SECTION");
      expect(section).toHaveAttribute("aria-labelledby");
      expect(document.getElementById(section.getAttribute("aria-labelledby") ?? "")).toBeInTheDocument();
      expect(section.className).toMatch(/scroll-mt-/);
    }
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("labels the workspace showcase as an illustration and keeps it free of controls", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    expect(screen.getByText(/illustrative workspace preview/i)).toBeInTheDocument();
    expect(screen.getByText(/not a screenshot/i)).toBeInTheDocument();
    const illustration = document.querySelector('[data-decorative="workspace-illustration"]');
    expect(illustration).not.toBeNull();
    expect(illustration).toHaveAttribute("aria-hidden", "true");
    expect(illustration?.querySelectorAll("a, button, input, select, textarea, [role='button'], video, audio")).toHaveLength(0);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("presents the four stages as an ordered list without any timing", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const list = within(sectionById("how-it-works")).getByRole("list");
    expect(list.tagName).toBe("OL");
    const items = within(list).getAllByRole("listitem");
    expect(items.map((item) => within(item).getByRole("heading", { level: 3 }).textContent)).toEqual(
      HOW_IT_WORKS_CONTENT.steps.map((step) => step.title),
    );
    expect(sectionById("how-it-works").textContent).not.toMatch(/\b\d+\s*(min|minutes|hours?)\b|~/i);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("lists the five supported features and nothing unavailable", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const features = sectionById("features");
    expect(within(features).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(
      FEATURES_CONTENT.features.map((feature) => feature.title),
    );
    expect(features.textContent).toMatch(/PPTX/);
    expect(features.textContent).toMatch(/where narration is enabled/i);
    expect(features.textContent).not.toMatch(/video|export|slides? v2/i);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("renders the FAQ as native details/summary disclosures, closed by default", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const items = Array.from(sectionById("faq").querySelectorAll("details"));
    expect(items).toHaveLength(FAQ_CONTENT.items.length);
    items.forEach((details, index) => {
      expect(details.open).toBe(false);
      const summary = details.querySelector(":scope > summary");
      expect(summary).not.toBeNull();
      expect(summary).toHaveTextContent(FAQ_CONTENT.items[index]!.question);
      expect(summary?.querySelector("button, a")).toBeNull();
    });
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("contains no nested interactive elements anywhere on the page", async () => {
    stubPublicApi("unauthenticated");
    const { container } = renderLanding();
    await screen.findAllByRole("link", { name: "Start creating" });
    // Positive: the body whose controls are audited is really there (hero, pricing and final links; every FAQ summary).
    expect(within(main()).getAllByRole("link").length).toBeGreaterThanOrEqual(3);
    expect(main().querySelectorAll("details > summary")).toHaveLength(FAQ_CONTENT.items.length);
    expect(container.querySelectorAll("a button, button a, a a, button button, summary a, summary button")).toHaveLength(0);
  });
});

describe("Landing page authentication-aware calls to action", () => {
  const primaryLinks = (name: string) => screen.getAllByRole("link", { name });

  it("offers 'Start creating' to a confirmed signed-out visitor, everywhere, pointing at /sign-in", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    await screen.findAllByRole("link", { name: "Start creating" });
    const links = primaryLinks("Start creating");
    // header + hero + pricing + final call to action, each checked in its own place
    expectCtaEverywhere("Start creating", "/sign-in");
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const link of links) expect(link).toHaveAttribute("href", "/sign-in");
    for (const link of screen.getAllByRole("link", { name: "Sign in" })) expect(link).toHaveAttribute("href", "/sign-in");
    expect(screen.queryByRole("link", { name: "Create My Course" })).toBeNull();
    expectNoCta("Continue");
    expectNoCta("Open workspace");
  });

  it("offers 'Open workspace' to a confirmed signed-in visitor and no Sign in action", async () => {
    stubPublicApi("user");
    renderLanding();
    await screen.findAllByRole("link", { name: "Open workspace" });
    expectCtaEverywhere("Open workspace", "/app");
    for (const link of primaryLinks("Open workspace")) expect(link).toHaveAttribute("href", "/app");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Start creating" })).toBeNull();
  });

  it("stays neutral ('Continue') while the session is unresolved - it does not assume signed out", async () => {
    stubPublicApi(new Promise<Response>(() => {}));
    renderLanding();
    expectCtaEverywhere("Continue", "/sign-in");
    for (const link of primaryLinks("Continue")) expect(link).toHaveAttribute("href", "/sign-in");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Start creating" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open workspace" })).toBeNull();
  });

  it("stays neutral when the first session read fails - an error is not a confirmed logout", async () => {
    const api = stubPublicApi("error");
    renderLanding();
    await waitFor(() => expect(api.calls).toContain("GET /api/identity/me"));
    await waitFor(() => expect(api.fn).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expectCtaEverywhere("Continue", "/sign-in");
    for (const link of primaryLinks("Continue")) expect(link).toHaveAttribute("href", "/sign-in");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Start creating" })).toBeNull();
  });

  it("keeps 'Open workspace' for a previously verified user when a background refresh fails", async () => {
    const client = makeClient();
    client.setQueryData(ME_QUERY_KEY, USER);
    stubPublicApi("error");
    renderLanding("/", client);
    await screen.findAllByRole("link", { name: "Open workspace" });
    await client.refetchQueries({ queryKey: ME_QUERY_KEY });
    expect(client.getQueryState(ME_QUERY_KEY)?.status).toBe("error");
    expectCtaEverywhere("Open workspace", "/app");
    for (const link of primaryLinks("Open workspace")) expect(link).toHaveAttribute("href", "/app");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it("does not expose signed-in user details on the public page", async () => {
    stubPublicApi("user");
    renderLanding();
    await screen.findAllByRole("link", { name: "Open workspace" });
    // Positive: the signed-in page body is fully rendered before its absence of user details means anything.
    expectCtaEverywhere("Open workspace", "/app");
    expect(main()).toHaveTextContent(HERO_CONTENT.headline);
    expect(document.body.textContent).not.toContain(USER.email);
    expect(document.body.textContent).not.toContain(USER.name);
  });
});

describe("Landing page pricing", () => {
  /**
   * Independent expectation table, written out as literals (NOT derived from the
   * catalog or from the production formatter). Rendered text is matched EXACTLY
   * per package card / top-up row, so a wrong price or credit quantity assigned
   * to a specific package cannot pass via a substring or via another package's text.
   */
  const EXPECTED = [
    { id: "starter", kind: "package", name: "Starter Pack", cents: 100, price: "$1", credits: 100, creditsText: "100 credits" },
    { id: "short", kind: "package", name: "Short Course Pack", cents: 1000, price: "$10", credits: 1000, creditsText: "1,000 credits" },
    { id: "medium", kind: "package", name: "Medium Course Pack", cents: 4000, price: "$40", credits: 4000, creditsText: "4,000 credits" },
    { id: "topup_500", kind: "topup", name: "500 Additional Credits", cents: 500, price: "$5", credits: 500, creditsText: "500 additional credits" },
    { id: "topup_1000", kind: "topup", name: "1,000 Additional Credits", cents: 1000, price: "$10", credits: 1000, creditsText: "1,000 additional credits" },
    { id: "topup_2000", kind: "topup", name: "2,000 Additional Credits", cents: 2000, price: "$20", credits: 2000, creditsText: "2,000 additional credits" },
  ] as const;

  const entry = (container: HTMLElement, id: string) => {
    const found = container.querySelectorAll<HTMLElement>(`[data-package-id="${id}"]`);
    expect(found, id).toHaveLength(1);
    return found[0]!;
  };

  it("keeps the literal expectation table in step with the shared catalog (ids, names, credits, cents)", () => {
    expect(EXPECTED.map(({ id, kind, name, credits, cents }) => ({ id, kind, name, credits, priceUsdCents: cents }))).toEqual(
      CREDIT_CATALOG.map(({ id, kind, name, credits, priceUsdCents }) => ({ id, kind, name, credits, priceUsdCents })),
    );
  });

  it("shows each course package's own name, exact price and exact credits inside its own card", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const pricing = sectionById("pricing");
    for (const pkg of EXPECTED.filter((p) => p.kind === "package")) {
      const card = entry(pricing, pkg.id);
      // The name heading is in THIS card; price and credits are whole-text matches of their own elements.
      expect(within(card).getByRole("heading", { level: 3, name: pkg.name })).toBeInTheDocument();
      expect(within(card).getByText(pkg.price)).toBeInTheDocument();
      expect(within(card).getByText(pkg.creditsText)).toBeInTheDocument();
      expect(within(card).getByText("One-time purchase")).toBeInTheDocument();
      // Exactly one price-shaped and one credit-shaped element: nothing extra to hide a wrong value behind.
      expect(within(card).getAllByText(/^\$\d/)).toHaveLength(1);
      expect(within(card).getAllByText(/\bcredits$/)).toHaveLength(1);
    }
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("shows each top-up row's own exact credit quantity and exact price inside its own row", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const pricing = sectionById("pricing");
    for (const pkg of EXPECTED.filter((p) => p.kind === "topup")) {
      const row = entry(pricing, pkg.id);
      // Top-up rows display no package name by design; the exact quantity and price identify the row.
      expect(within(row).getByText(pkg.creditsText)).toBeInTheDocument();
      expect(within(row).getByText(pkg.price)).toBeInTheDocument();
      expect(within(row).getAllByText(/^\$\d/)).toHaveLength(1);
      expect(within(row).getAllByText(/additional credits$/)).toHaveLength(1);
    }
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("renders every catalog package exactly once, packages first, in catalog order", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const pricing = sectionById("pricing");
    for (const pkg of CREDIT_CATALOG) {
      expect(pricing.querySelectorAll(`[data-package-id="${pkg.id}"]`)).toHaveLength(1);
    }
    expect(Array.from(pricing.querySelectorAll("[data-package-id]")).map((el) => el.getAttribute("data-package-id"))).toEqual(
      CREDIT_CATALOG.map((pkg) => pkg.id),
    );
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("shows no dollar amount on the whole page other than the six approved prices", async () => {
    const approved = new Set(EXPECTED.map((pkg) => pkg.price));

    // The extraction itself, against static fixtures that mirror the real markup (not page content).
    // 1. A price is never glued to the adjacent credit quantity (package cards: price <p> then credits <p>).
    expect(dollarAmounts(fragmentOf("<p>$1</p><p>100 credits</p><p>$10</p><p>1,000 credits</p><p>$40</p><p>4,000 credits</p>"))).toEqual(["$1", "$10", "$40"]);
    // 2. Nor to the NEXT top-up row's quantity (row: quantity span then price span, rows are <li>).
    expect(
      dollarAmounts(
        fragmentOf(
          "<ul><li><span>500 additional credits</span><span>$5</span></li><li><span>1,000 additional credits</span><span>$10</span></li><li><span>2,000 additional credits</span><span>$20</span></li></ul>",
        ),
      ),
    ).toEqual(["$5", "$10", "$20"]);
    // 3. An unexpected price is surfaced, never silently dropped, so the whole-set comparison below would fail on it.
    const withExtra = dollarAmounts(fragmentOf("<p>$1</p><p>Only $9.99 today</p>"));
    expect(withExtra).toEqual(["$1", "$9.99"]);
    expect(new Set(withExtra)).not.toEqual(approved);
    // 4. A larger or decimal price is read whole, never truncated into an approved integer price.
    expect(dollarAmounts(fragmentOf("<p>$2.50</p><p>$1,200</p><p>$300</p><p>$10.</p>"))).toEqual(["$2.50", "$1,200", "$300", "$10"]);
    // 5. Prices inside ordinary text and prices split across inline elements are still found.
    expect(dollarAmounts(fragmentOf("<p>Pay $5 now</p><p><span>$</span><span>45</span></p>"))).toEqual(["$5", "$45"]);

    stubPublicApi("unauthenticated");
    renderLanding();
    // The whole rendered page (header, every section, footer), compared with the independent literal price set.
    const found = new Set(dollarAmounts(document.body));
    expect(found).toEqual(approved);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("explains one-time purchases and adds no popularity label, discount or per-credit rate", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const text = sectionById("pricing").textContent ?? "";
    expect(text).toMatch(/one-time purchases, not a subscription/i);
    expect(text).not.toMatch(/popular|best value|save|discount|% off|per credit|per-credit|hours of|slides? per/i);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("has a single pricing call to action and no checkout control", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    const pricing = sectionById("pricing");
    await screen.findAllByRole("link", { name: "Start creating" });
    expect(within(pricing).getAllByRole("link")).toHaveLength(1);
    expect(within(pricing).queryByRole("button")).toBeNull();
    expect(within(pricing).queryByRole("link", { name: /buy|checkout|purchase/i })).toBeNull();
  });

  it("makes no billing, catalog or checkout request - only the session read", async () => {
    const api = stubPublicApi("unauthenticated");
    renderLanding();
    await screen.findAllByRole("link", { name: "Start creating" });
    // Positive: the pricing section rendered with its single sign-in call to action, and the session read did happen.
    expect(within(sectionById("pricing")).getByRole("link")).toHaveAttribute("href", "/sign-in");
    expect(new Set(api.calls)).toEqual(new Set(["GET /api/identity/me"]));
    expect(api.calls.every((call) => call === "GET /api/identity/me")).toBe(true);
    expect(api.calls.some((call) => /billing|checkout|stripe/i.test(call))).toBe(false);
  });
});

describe("Landing page rendered copy", () => {
  it("renders none of the removed unsupported claims", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    await screen.findAllByRole("link", { name: "Start creating" });
    const text = main().textContent ?? "";
    // Positive: the copy being audited is the real page body, not a fallback.
    expect(text).toContain(HERO_CONTENT.headline);
    expect(text).toContain(PRICING_COPY.heading);
    expect(text).toContain(FAQ_CONTENT.heading);
    expect(text).not.toContain("Something went wrong");
    for (const pattern of [
      /video lessons?|finished video|video course/i,
      /export package|course export|complete course package/i,
      /udemy|skillshare|teachable|thinkific|kajabi|youtube|corporate lms/i,
      /hours,? not months|\b~\s*\d+\s*min/i,
      /refund|guarantee|testimonial|trusted by/i,
    ]) {
      expect(text).not.toMatch(pattern);
    }
  });

  it("renders each approved supported capability", async () => {
    stubPublicApi("unauthenticated");
    renderLanding();
    await screen.findAllByRole("link", { name: "Start creating" });
    const text = main().textContent ?? "";
    expect(text).toMatch(/PPTX/);
    expect(text).toMatch(/MP3/);
    expect(text).toMatch(/AI-assisted script editing/);
    expect(text).toMatch(/Credits reserved for a job that fails are released/);
  });
});

describe("Landing page section navigation", () => {
  it("scrolls the target section into view for a direct /#pricing URL", async () => {
    stubPublicApi("unauthenticated");
    renderLanding("/#pricing");
    // The scrolled node must be the pricing section that is in the document NOW (not one from a discarded tree).
    await waitFor(() => expect(scrolled).toContain(sectionById("pricing")));
    expect(sectionById("pricing").isConnected).toBe(true);
    await screen.findAllByRole("link", { name: "Start creating" });
  });

  it("does not scroll or move focus when there is no hash", async () => {
    stubPublicApi("unauthenticated");
    renderLanding("/");
    await screen.findAllByRole("link", { name: "Start creating" });
    // Targets exist, so "no scroll" is a real result; focus stays out of the page body.
    expect(sectionById("pricing")).toBeInTheDocument();
    expect(scrolled).toHaveLength(0);
    expect(main().contains(document.activeElement)).toBe(false);
  });

  it("scrolls to the right section for each header link, and again when the same link is activated twice", async () => {
    stubPublicApi("unauthenticated");
    renderLanding("/");
    await screen.findAllByRole("link", { name: "Start creating" });
    const nav = screen.getByRole("navigation", { name: "Primary" });

    fireEvent.click(within(nav).getByRole("link", { name: "Features" }));
    await waitFor(() => expect(scrolled.map((el) => el.id)).toEqual(["features"]));
    expect(scrolled[0]).toBe(sectionById("features"));

    fireEvent.click(within(nav).getByRole("link", { name: "FAQ" }));
    await waitFor(() => expect(scrolled.map((el) => el.id)).toEqual(["features", "faq"]));

    fireEvent.click(within(nav).getByRole("link", { name: "FAQ" }));
    await waitFor(() => expect(scrolled.map((el) => el.id)).toEqual(["features", "faq", "faq"]));
    expect(scrolled[2]).toBe(sectionById("faq"));
  });

  it("ignores a hash that matches no section without throwing", async () => {
    stubPublicApi("unauthenticated");
    renderLanding("/#does-not-exist");
    await screen.findAllByRole("link", { name: "Start creating" });
    // No such section, while the real sections are present: ignoring the hash is a real result.
    expect(document.getElementById("does-not-exist")).toBeNull();
    expect(sectionById("pricing")).toBeInTheDocument();
    expect(scrolled).toHaveLength(0);
  });
});
