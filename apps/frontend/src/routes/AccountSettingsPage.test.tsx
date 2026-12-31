import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { PREVIEW_TOKENS } from "@/components/settings/themePreviewTokens";
import { THEME_STORAGE_KEY } from "@/theme/themeStorage";
import { jsonResponse, renderWithApp, USER } from "../../tests/shellHelpers";
import { assertNoUnexpectedRequests, deferred, stubBillingApi } from "@/components/billing/billingTestHelpers";
import { AccountSettingsPage } from "./AccountSettingsPage";

/**
 * UX-2EF Settings. Native keyboard behaviour (arrow keys inside the radio
 * group, Space on a focused radio) is browser behaviour that jsdom does not
 * implement; these tests verify the DOM semantics that make it work (one
 * fieldset, one shared radio name) and the selection logic via `click`, and the
 * real keyboard interaction is listed as a manual browser check.
 */
const root = () => document.documentElement;

beforeEach(() => {
  window.localStorage.clear();
  root().removeAttribute("data-theme");
  root().style.colorScheme = "";
});
afterEach(() => {
  vi.unstubAllGlobals();
  assertNoUnexpectedRequests();
});

function setup(user: Record<string, unknown> = USER) {
  const api = stubBillingApi();
  api.handlers["GET /api/identity/me"] = () => jsonResponse({ user });
  const view = renderWithApp(<AccountSettingsPage />, { route: "/app/settings" });
  return { api, ...view };
}

const darkRadio = () => screen.getByRole("radio", { name: /deep ocean/i });
const lightRadio = () => screen.getByRole("radio", { name: /^light/i });

describe("Settings profile", () => {
  it("shows the real name, email and Verified state under a single h1 'Settings'", async () => {
    setup();
    expect(await screen.findByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByText(USER.email)).toBeInTheDocument();
    expect(screen.getByText("Verified")).toBeInTheDocument();
    expect(screen.getByText("AL")).toBeInTheDocument(); // decorative initials
    expect(screen.getByText("AL")).toHaveAttribute("aria-hidden", "true");
  });

  it("shows Unverified for an unverified email", async () => {
    setup({ ...USER, emailVerified: false });
    expect(await screen.findByText("Unverified")).toBeInTheDocument();
    expect(screen.queryByText("Verified")).not.toBeInTheDocument();
  });

  it("falls back honestly when the account has no name, and derives the avatar from the email", async () => {
    setup({ ...USER, name: null });
    expect(await screen.findByText("No name set")).toBeInTheDocument();
    expect(screen.getByText("A")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText("—")).not.toBeInTheDocument();
  });

  it("wraps a very long email instead of overflowing (no truncation of the value)", async () => {
    const email = `${"very-long-local-part-".repeat(6)}@example-domain-name.example.com`;
    setup({ ...USER, email });
    const value = await screen.findByText(email);
    expect(value.closest("dd")?.className).toMatch(/overflow-wrap:anywhere/);
    expect(value.className).not.toMatch(/truncate/);
  });

  it("is read-only: no editing, saving, uploading or account-security controls", async () => {
    setup();
    await screen.findByText("Ada Lovelace");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /edit|save|upload|change|delete|password|device|two-factor/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /edit|password|security|delete/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /system/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button").map((b) => b.textContent?.trim())).toEqual(["Sign out"]);
  });
});

describe("Settings language & region", () => {
  it("shows the real locale and time zone with their original codes", async () => {
    setup();
    const region = (await screen.findByRole("heading", { name: "Language & region" })).closest("section")!;
    expect(within(region).getByText("Language").closest("div")).toHaveTextContent(/\ben\b/);
    expect(within(region).getByText("Time zone").closest("div")).toHaveTextContent(/\bUTC\b/);
    expect(within(region).getByText(/don.t change the language of this app/i)).toBeInTheDocument();
    expect(region.querySelector("select, input")).toBeNull();
  });

  it("shows invalid or unsupported values as they are, without crashing", async () => {
    setup({ ...USER, locale: "not a locale!!", timezone: "Mars/Phobos" });
    const region = (await screen.findByRole("heading", { name: "Language & region" })).closest("section")!;
    expect(within(region).getByText("not a locale!!")).toBeInTheDocument();
    expect(within(region).getByText("Mars/Phobos")).toBeInTheDocument();
  });
});

describe("Settings appearance", () => {
  it("exposes two native radios in one labelled fieldset, Dark checked by default", async () => {
    setup();
    await screen.findByText("Ada Lovelace");
    const group = screen.getByRole("group", { name: "Choose a theme" });
    expect(group.tagName).toBe("FIELDSET");
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(new Set(radios.map((r) => r.getAttribute("name"))).size).toBe(1); // shared name = native arrow-key group
    expect(darkRadio()).toBeChecked();
    expect(lightRadio()).not.toBeChecked();
    expect(screen.getByText("Selected")).toBeInTheDocument(); // not colour alone
    expect(screen.queryByRole("button", { name: /save|apply/i })).not.toBeInTheDocument();
  });

  it("selects Light and Dark through the existing theme provider, persisting under the existing key", async () => {
    setup();
    await screen.findByText("Ada Lovelace");

    fireEvent.click(lightRadio());
    expect(lightRadio()).toBeChecked();
    expect(root().getAttribute("data-theme")).toBe("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");

    fireEvent.click(darkRadio());
    expect(darkRadio()).toBeChecked();
    expect(root().getAttribute("data-theme")).toBe("dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(window.localStorage.length).toBe(1); // no second key
  });

  it("restores the persisted choice on a fresh mount", async () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    setup();
    await screen.findByText("Ada Lovelace");
    expect(lightRadio()).toBeChecked();
    expect(darkRadio()).not.toBeChecked();
  });

  it("stays in sync with the header ThemeToggle in both directions", async () => {
    stubBillingApi();
    renderWithApp(
      <>
        <ThemeToggle />
        <AccountSettingsPage />
      </>,
      { route: "/app/settings" },
    );
    const lightButton = await screen.findByRole("button", { name: "Light theme" });
    await screen.findByRole("radio", { name: /^light/i });

    fireEvent.click(lightButton);
    expect(lightRadio()).toBeChecked();
    expect(lightButton).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(darkRadio());
    expect(screen.getByRole("button", { name: "Dark theme" })).toHaveAttribute("aria-pressed", "true");
    expect(lightButton).toHaveAttribute("aria-pressed", "false");
  });

  it("draws each preview in its own theme regardless of the app theme, and never touches the document theme", async () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    setup();
    await screen.findByText("Ada Lovelace");
    expect(root().getAttribute("data-theme")).toBe("light");

    const darkPreview = document.querySelector<HTMLElement>('[data-preview-theme="dark"]')!;
    const lightPreview = document.querySelector<HTMLElement>('[data-preview-theme="light"]')!;
    expect(darkPreview.style.getPropertyValue("--background")).toBe(PREVIEW_TOKENS.dark["--background"]);
    expect(darkPreview.style.getPropertyValue("--surface")).toBe(PREVIEW_TOKENS.dark["--surface"]);
    expect(lightPreview.style.getPropertyValue("--background")).toBe(PREVIEW_TOKENS.light["--background"]);
    expect(darkPreview).toHaveAttribute("aria-hidden", "true");
    expect(root().getAttribute("data-theme")).toBe("light"); // rendering previews did not change it

    fireEvent.click(darkRadio());
    expect(root().getAttribute("data-theme")).toBe("dark");
    // Previews are unchanged by the app theme switching.
    expect(darkPreview.style.getPropertyValue("--background")).toBe(PREVIEW_TOKENS.dark["--background"]);
    expect(lightPreview.style.getPropertyValue("--background")).toBe(PREVIEW_TOKENS.light["--background"]);
  });
});

describe("Settings sign out", () => {
  it("signs out once through the existing logout API", async () => {
    const { api } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(api.count("POST", "/api/identity/logout")).toBe(1));
    expect(api.unexpected).toEqual([]);
  });

  it("is busy and ignores repeated clicks while the request is pending", async () => {
    const { api } = setup();
    const gate = deferred<Response>();
    api.handlers["POST /api/identity/logout"] = () => gate.promise;

    const button = await screen.findByRole("button", { name: "Sign out" });
    fireEvent.click(button);
    fireEvent.click(button);
    const busy = await screen.findByRole("button", { name: /signing out/i });
    expect(busy).toHaveAttribute("aria-busy", "true");
    fireEvent.click(busy);
    await waitFor(() => expect(api.count("POST", "/api/identity/logout")).toBe(1));
    expect(api.count("POST", "/api/identity/logout")).toBe(1);
    gate.resolve(jsonResponse({}));
  });

  it("shows a sanitized alert on failure, then recovers and can retry", async () => {
    const { api } = setup();
    let attempts = 0;
    api.handlers["POST /api/identity/logout"] = () => {
      attempts += 1;
      return attempts === 1 ? jsonResponse({ error: { message: "secret-internal-detail" } }, 500) : jsonResponse({});
    };

    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/couldn.t sign you out/i);
    expect(screen.queryByText(/secret-internal-detail/)).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Sign out" });
    expect(button).not.toHaveAttribute("aria-busy");

    fireEvent.click(button);
    await waitFor(() => expect(api.count("POST", "/api/identity/logout")).toBe(2));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });
});

describe("Settings account state", () => {
  // Defensive only: ProtectedRoute renders Settings solely for a known user.
  it("never shows an empty account while the identity is unresolved", async () => {
    const api = stubBillingApi();
    api.handlers["GET /api/identity/me"] = () => new Promise<Response>(() => {});
    renderWithApp(<AccountSettingsPage />, { route: "/app/settings" });

    expect(await screen.findByRole("status", { name: /loading your account/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByText("Personal profile")).not.toBeInTheDocument();
  });
});
