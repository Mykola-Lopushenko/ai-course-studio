import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PublicLayout } from "@/layouts/PublicLayout";
import { OAUTH_ERROR_MESSAGES, SIGN_IN_COPY } from "@/components/auth/signInMessages";
import { LocationProbe, jsonResponse, makeClient, renderWithApp, USER } from "../../../tests/shellHelpers";
import { SignInPage } from "./SignInPage";

/**
 * Sign In behaviour (UX-2G). OAuth itself is a full-page navigation inside
 * AuthContext (protected); these tests observe the CONTRACT at its boundary -
 * which provider/params the page hands to `signInWithProvider` - through a
 * spy that wraps the real hook. jsdom cannot prove real redirects.
 */
const { signInSpy } = vi.hoisted(() => ({ signInSpy: vi.fn() }));

vi.mock("@/lib/auth-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth-context")>();
  return {
    ...actual,
    useAuth: () => ({ ...actual.useAuth(), signInWithProvider: signInSpy }),
  };
});

type Providers = { providers: unknown } | "error" | "pending" | (() => Response | Promise<Response>);
interface Script {
  me: "user" | "unauthenticated" | "error" | "pending";
  providers: Providers;
}

let guard: string[] | null = null;

function stubSignInApi(initial: Partial<Script> = {}) {
  const script: Script = { me: "unauthenticated", providers: { providers: ["google"] }, ...initial };
  const calls: string[] = [];
  const unexpected: string[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input), "http://localhost").pathname;
    const key = `${(init?.method ?? "GET").toUpperCase()} ${path}`;
    calls.push(key);
    if (key === "GET /api/identity/me") {
      if (script.me === "user") return jsonResponse({ user: USER });
      if (script.me === "unauthenticated") return jsonResponse({ error: { message: "Not signed in" } }, 401);
      if (script.me === "error") return jsonResponse({ error: { message: "internal backend detail" } }, 500);
      return new Promise<Response>(() => {});
    }
    if (key === "GET /api/identity/providers") {
      const p = script.providers;
      if (p === "error") return jsonResponse({ error: { message: "providers backend detail" } }, 500);
      if (p === "pending") return new Promise<Response>(() => {});
      if (typeof p === "function") return p();
      return jsonResponse(p);
    }
    unexpected.push(key);
    return jsonResponse({ error: { message: "unexpected request" } }, 404);
  });
  vi.stubGlobal("fetch", fn);
  guard = unexpected;
  return { script, calls, unexpected, fn };
}

afterEach(() => {
  vi.unstubAllGlobals();
  signInSpy.mockReset();
  const unexpected = guard;
  guard = null;
  if (unexpected) expect(unexpected, "requests Sign In must not make").toEqual([]);
});

function renderSignIn(route = "/sign-in", client = makeClient()) {
  return renderWithApp(
    <>
      <Routes>
        <Route element={<PublicLayout />}>
          <Route path="/sign-in" element={<SignInPage />} />
          <Route path="/" element={<p>home page</p>} />
        </Route>
        <Route path="/app" element={<p>workspace page</p>} />
      </Routes>
      <LocationProbe />
    </>,
    { route, client },
  );
}

const providerCalls = (calls: string[]) => calls.filter((call) => call === "GET /api/identity/providers");

describe("Sign In structure", () => {
  it("has exactly one h1 and a back-to-home link", async () => {
    stubSignInApi();
    renderSignIn();
    await screen.findByRole("button", { name: "Continue with Google" });
    const h1 = screen.getAllByRole("heading", { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]).toHaveTextContent(SIGN_IN_COPY.heading);
    expect(screen.getByRole("link", { name: "Back to home" })).toHaveAttribute("href", "/");
  });

  it("renders the decorative brand panel without an extra heading or controls", async () => {
    stubSignInApi();
    renderSignIn();
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const trails = document.querySelector('[data-decorative="hero-trails"]');
    expect(trails).toHaveAttribute("aria-hidden", "true");
    expect(trails?.querySelector("a, button, input")).toBeNull();
  });

  it("contains no nested interactive elements", async () => {
    stubSignInApi({ providers: { providers: ["google", "mock"] } });
    const { container } = renderSignIn();
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(container.querySelectorAll("a button, button a, a a, button button")).toHaveLength(0);
  });
});

describe("Sign In provider discovery states", () => {
  it("shows a polite status (not an alert) while discovery is loading", async () => {
    stubSignInApi({ providers: "pending" });
    renderSignIn();
    const status = (await screen.findByText(SIGN_IN_COPY.checking)).closest("[role='status']");
    expect(status).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /continue with google|retry/i })).toBeNull();
    expect(screen.queryByText(SIGN_IN_COPY.noProviders)).toBeNull();
  });

  it("shows an alert with a Retry button OUTSIDE the alert when discovery fails, without backend detail", async () => {
    stubSignInApi({ providers: "error" });
    renderSignIn();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(SIGN_IN_COPY.discoveryFailed);
    expect(document.body.textContent).not.toContain("providers backend detail");
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(alert.contains(retry)).toBe(false);
    expect(screen.queryByText(SIGN_IN_COPY.noProviders)).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
  });

  it("does not describe a failed discovery as 'no providers'", async () => {
    stubSignInApi({ providers: "error" });
    renderSignIn();
    await screen.findByRole("alert");
    expect(document.body.textContent).not.toContain(SIGN_IN_COPY.noProviders);
  });

  it("recovers through Retry: one new request, busy while in flight, controls appear on success", async () => {
    const api = stubSignInApi({ providers: "error" });
    renderSignIn();
    await screen.findByRole("alert");
    const before = providerCalls(api.calls).length;

    let release: ((response: Response) => void) | undefined;
    api.script.providers = () => new Promise<Response>((resolve) => (release = resolve));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    const busy = await screen.findByRole("button", { name: "Retrying…" });
    expect(busy).toHaveAttribute("aria-busy", "true");
    // The failure view stays mounted while the retry is pending (no flash to the loading skeleton).
    expect(screen.getByRole("alert")).toHaveTextContent(SIGN_IN_COPY.discoveryFailed);
    fireEvent.click(busy);
    expect(providerCalls(api.calls).length).toBe(before + 1);

    await waitFor(() => expect(release).toBeDefined());
    release?.(jsonResponse({ providers: ["google"] }));
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  it("stays on the failure view when Retry fails again", async () => {
    const api = stubSignInApi({ providers: "error" });
    renderSignIn();
    await screen.findByRole("alert");
    const before = providerCalls(api.calls).length;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(providerCalls(api.calls).length).toBe(before + 1));
    expect(await screen.findByRole("alert")).toHaveTextContent(SIGN_IN_COPY.discoveryFailed);
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("shows a distinct 'no providers' message for a successful empty list, with no Retry or alert", async () => {
    stubSignInApi({ providers: { providers: [] } });
    renderSignIn();
    expect(await screen.findByText(SIGN_IN_COPY.noProviders)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /retry|continue with google/i })).toBeNull();
  });

  it("treats a malformed or unknown-only provider list as empty and never renders unknown providers", async () => {
    stubSignInApi({ providers: { providers: ["github", "facebook"] } });
    const { unmount } = renderSignIn();
    expect(await screen.findByText(SIGN_IN_COPY.noProviders)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /github|facebook/i })).toBeNull();
    unmount();

    stubSignInApi({ providers: { providers: "google" } });
    renderSignIn();
    expect(await screen.findByText(SIGN_IN_COPY.noProviders)).toBeInTheDocument();
  });

  it("keeps showing cached providers during a background refresh (no skeleton) and after a failed refresh", async () => {
    const KEY = ["identity", "providers"];
    const client = makeClient();
    client.setQueryData(KEY, { providers: ["google"] });
    const api = stubSignInApi({ providers: "error" });
    let release: ((response: Response) => void) | undefined;
    api.script.providers = () => new Promise<Response>((resolve) => (release = resolve));
    renderSignIn("/sign-in", client);

    // SignInProviders mounts only after the session read resolves: wait for the cached control, not a synchronous query.
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.queryByText(SIGN_IN_COPY.checking)).toBeNull();
    // Initial state: a fresh cached list (staleTime) means mounting the observer requested nothing.
    expect(providerCalls(api.calls)).toHaveLength(0);
    expect(client.getQueryState(KEY)?.status).toBe("success");

    // Controlled background refresh: the request is in flight and held pending.
    const refresh = client.refetchQueries({ queryKey: KEY });
    await waitFor(() => expect(release).toBeDefined());
    expect(providerCalls(api.calls)).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.queryByText(SIGN_IN_COPY.checking)).toBeNull();
    expect(screen.queryByText(SIGN_IN_COPY.refreshFailed)).toBeNull();

    // The refresh now fails: the cached provider stays, with a non-alert warning and Retry.
    release?.(jsonResponse({ error: { message: "providers backend detail" } }, 500));
    await refresh;
    const warning = await screen.findByText(SIGN_IN_COPY.refreshFailed);
    expect(warning.closest("[role='alert']")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(providerCalls(api.calls)).toHaveLength(1);
  });
});

describe("Sign In refresh failure on a cached list that offers nothing usable (UX-2G.5, F-02)", () => {
  const PROVIDERS_KEY = ["identity", "providers"];

  /** Real QueryClient with a successful cached list, then a REAL failed background refetch through the stubbed network. */
  async function renderWithCachedListThenFailedRefresh(list: unknown) {
    const client = makeClient();
    client.setQueryData(PROVIDERS_KEY, { providers: list });
    const api = stubSignInApi({ providers: "error" });
    renderSignIn("/sign-in", client);
    // SignInProviders mounts only after the session read resolves. Wait for the cached state to be DISPLAYED (observer mounted).
    expect(await screen.findByText(SIGN_IN_COPY.noProviders)).toBeInTheDocument();
    expect(screen.queryByText(SIGN_IN_COPY.checking)).toBeNull();
    // Cached and fresh: mounting requested nothing, and no failure exists yet.
    expect(providerCalls(api.calls)).toHaveLength(0);
    expect(client.getQueryState(PROVIDERS_KEY)?.status).toBe("success");
    expect(screen.queryByText(SIGN_IN_COPY.refreshFailed)).toBeNull();
    // Only now (observer mounted) run the explicit refresh through the stubbed network, which fails.
    await client.refetchQueries({ queryKey: PROVIDERS_KEY });
    await screen.findByText(SIGN_IN_COPY.refreshFailed);
    // The refresh has settled: the control is the idle "Retry", not an in-flight "Retrying…".
    await screen.findByRole("button", { name: "Retry" });
    expect(providerCalls(api.calls)).toHaveLength(1);
    return { client, api };
  }

  it("a cached EMPTY list followed by a failed refresh shows the stale message WITH a warning and Retry, never as freshly verified", async () => {
    await renderWithCachedListThenFailedRefresh([]);
    expect(screen.getByText(SIGN_IN_COPY.noProviders)).toBeInTheDocument();
    const warning = screen.getByText(SIGN_IN_COPY.refreshFailed);
    expect(warning.closest("[role='status']")).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(warning.closest("[role='status']")?.contains(retry)).toBe(false);
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(document.body.textContent).not.toContain("providers backend detail");
    expect(signInSpy).not.toHaveBeenCalled();
  });

  it("a cached UNKNOWN-ONLY list followed by a failed refresh gets the same recovery and still invents no provider", async () => {
    await renderWithCachedListThenFailedRefresh(["github", "facebook"]);
    expect(screen.getByText(SIGN_IN_COPY.noProviders)).toBeInTheDocument();
    expect(screen.getByText(SIGN_IN_COPY.refreshFailed)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /github|facebook|continue with google/i })).toBeNull();
    expect(signInSpy).not.toHaveBeenCalled();
  });

  it("a successful Retry from the cached-empty failure renders the newly available provider and clears the stale warning", async () => {
    const { api } = await renderWithCachedListThenFailedRefresh([]);
    const before = providerCalls(api.calls).length;
    api.script.providers = { providers: ["google"] };
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(providerCalls(api.calls).length).toBe(before + 1);
    expect(screen.queryByText(SIGN_IN_COPY.refreshFailed)).toBeNull();
    expect(screen.queryByText(SIGN_IN_COPY.noProviders)).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(signInSpy).not.toHaveBeenCalled();
  });

  it("a successful Retry that confirms an empty list again shows the empty message with no warning and no Retry", async () => {
    const { api } = await renderWithCachedListThenFailedRefresh([]);
    api.script.providers = { providers: [] };
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(SIGN_IN_COPY.refreshFailed)).toBeNull());
    expect(screen.getByText(SIGN_IN_COPY.noProviders)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(signInSpy).not.toHaveBeenCalled();
  });

  it("a duplicate Retry activation while the request is pending sends no second request and starts no OAuth", async () => {
    const { api } = await renderWithCachedListThenFailedRefresh([]);
    const before = providerCalls(api.calls).length;
    expect(before).toBe(1);
    let release: ((response: Response) => void) | undefined;
    api.script.providers = () => new Promise<Response>((resolve) => (release = resolve));

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const busy = await screen.findByRole("button", { name: "Retrying…" });
    expect(busy).toHaveAttribute("aria-busy", "true");
    fireEvent.click(busy);
    fireEvent.click(busy);
    // The stale warning stays mounted while the retry is pending (no flash to a fresh-looking state).
    expect(screen.getByText(SIGN_IN_COPY.refreshFailed)).toBeInTheDocument();
    expect(providerCalls(api.calls).length).toBe(before + 1);

    await waitFor(() => expect(release).toBeDefined());
    release?.(jsonResponse({ providers: ["google"] }));
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(providerCalls(api.calls).length).toBe(before + 1);
    expect(signInSpy).not.toHaveBeenCalled();
  });
});

describe("Sign In providers and the OAuth boundary", () => {
  it("renders only the Google control for ['google'] and navigates with ('google') on click", async () => {
    stubSignInApi({ providers: { providers: ["google"] } });
    renderSignIn();
    const button = await screen.findByRole("button", { name: "Continue with Google" });
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(signInSpy).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(signInSpy).toHaveBeenCalledTimes(1);
    expect(signInSpy).toHaveBeenCalledWith("google");
  });

  it("renders only the dev block for ['mock'] and passes the typed email and name", async () => {
    stubSignInApi({ providers: { providers: ["mock"] } });
    renderSignIn();
    const email = await screen.findByLabelText("Email");
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(email).toHaveValue("dev@example.com");
    expect(screen.getByLabelText("Name")).toHaveValue("Dev User");
    expect(screen.getByText(/never available in production/i)).toBeInTheDocument();

    fireEvent.change(email, { target: { value: "other@example.com" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Other Person" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in as this email" }));
    expect(signInSpy).toHaveBeenCalledWith("mock", { email: "other@example.com", name: "Other Person" });
  });

  it("renders both providers, Google first, and ignores unknown ids alongside them", async () => {
    stubSignInApi({ providers: { providers: ["mock", "unknown-idp", "google"] } });
    renderSignIn();
    const google = await screen.findByRole("button", { name: "Continue with Google" });
    const mock = screen.getByRole("button", { name: "Sign in as this email" });
    expect(google.compareDocumentPosition(mock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: /unknown-idp/i })).toBeNull();
  });

  it("never starts sign-in or navigates by itself", async () => {
    stubSignInApi({ providers: { providers: ["google", "mock"] } });
    renderSignIn();
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(signInSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("location")).toHaveTextContent("/sign-in");
  });

  it("does not offer provider controls through any link (links are only Home / Back)", async () => {
    stubSignInApi();
    renderSignIn();
    await screen.findByRole("button", { name: "Continue with Google" });
    const main = screen.getByRole("main");
    for (const link of within(main).getAllByRole("link")) expect(link.getAttribute("href")).not.toMatch(/oauth/);
  });
});

describe("Sign In OAuth error messages", () => {
  it.each(Object.entries(OAUTH_ERROR_MESSAGES))("shows the exact message for ?error=%s", async (code, message) => {
    stubSignInApi();
    renderSignIn(`/sign-in?error=${code}`);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    await screen.findByRole("button", { name: "Continue with Google" });
  });

  it("keeps the five approved messages verbatim", () => {
    expect(OAUTH_ERROR_MESSAGES).toEqual({
      state_mismatch: "Your sign-in attempt expired or could not be verified. Please try again.",
      nonce_mismatch: "Your sign-in attempt could not be verified. Please try again.",
      email_collision:
        "An account already exists with this email using a different sign-in method. Account linking isn't available yet - please use your original sign-in method.",
      provider_error: "Something went wrong talking to the sign-in provider. Please try again.",
      access_denied: "Sign-in was cancelled.",
    });
  });

  it.each(["unknown_code", "constructor", "__proto__", "toString", "hasOwnProperty", "<script>x</script>"])(
    "shows no alert and does not echo the unknown code %s",
    async (code) => {
      stubSignInApi();
      renderSignIn(`/sign-in?error=${encodeURIComponent(code)}`);
      await screen.findByRole("button", { name: "Continue with Google" });
      // The Sign In page itself rendered, in all of its user-facing regions.
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(SIGN_IN_COPY.heading);
      expect(screen.getByRole("banner")).toBeInTheDocument();
      expect(screen.getByRole("main")).toBeInTheDocument();
      expect(screen.getByRole("contentinfo")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();

      // The test-only LocationProbe prints the URL (pathname + the still-encoded query), so it legitimately carries the
      // code. Confirm it does, then audit everything ELSE on the page: header, main, footer and any other node.
      const probe = screen.getByTestId("location");
      expect(probe.textContent).toBe(`/sign-in?error=${encodeURIComponent(code)}`);
      const userFacing = document.body.cloneNode(true) as HTMLElement;
      userFacing.querySelectorAll('[data-testid="location"]').forEach((node) => node.remove());
      expect(userFacing.textContent).toContain(SIGN_IN_COPY.heading);
      expect(userFacing.textContent).not.toContain(code);
    },
  );

  it("shows both an OAuth error and a discovery failure as separate alerts", async () => {
    stubSignInApi({ providers: "error" });
    renderSignIn("/sign-in?error=access_denied");
    await screen.findByText(SIGN_IN_COPY.discoveryFailed);
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(2);
    expect(alerts.map((a) => a.textContent)).toEqual([OAUTH_ERROR_MESSAGES.access_denied, SIGN_IN_COPY.discoveryFailed]);
  });
});

describe("Sign In session awareness", () => {
  it("shows a session status and no provider controls or discovery while the session is unresolved", async () => {
    const api = stubSignInApi({ me: "pending" });
    renderSignIn();
    expect(await screen.findByRole("status")).toHaveTextContent(SIGN_IN_COPY.checkingSession);
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(providerCalls(api.calls)).toHaveLength(0);
  });

  it("for a signed-in user shows 'Open workspace' to /app, no providers, no discovery request, no redirect", async () => {
    const api = stubSignInApi({ me: "user" });
    renderSignIn();
    const link = await within(screen.getByRole("main")).findByRole("link", { name: "Open workspace" });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(SIGN_IN_COPY.signedInHeading);
    expect(link.getAttribute("href")).toBe("/app");
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(providerCalls(api.calls)).toHaveLength(0);
    expect(signInSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("location")).toHaveTextContent("/sign-in");
  });

  it("treats a failed first session read as unknown: still offers sign-in, with a neutral note", async () => {
    stubSignInApi({ me: "error" });
    renderSignIn();
    expect(await screen.findByText(SIGN_IN_COPY.sessionNote)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("internal backend detail");
  });

  it("offers sign-in to a confirmed signed-out visitor with no session note", async () => {
    stubSignInApi({ me: "unauthenticated" });
    renderSignIn();
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.queryByText(SIGN_IN_COPY.sessionNote)).toBeNull();
  });
});
