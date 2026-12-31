import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanonicalBriefPanel } from "./CanonicalBriefPanel";
import { freshnessFixture } from "../../../tests/studioHelpers";

/**
 * UX-3C.5CD.R5.FIX2 F3. PREPARED, NOT RUN by the implementer (Vitest is unavailable in the authoring environment).
 * (1) Confirm is unavailable while an AI-review editor holds UNSAVED changes, and an open but untouched editor does not block it.
 * (2) Ordering: this tab's own write (a decision, Confirm) moves the revision by one; the refetch that delivers it must never flash the "changed somewhere else" notice,
 *     while a genuine external change is still reported.
 */
const now = new Date().toISOString();
const REC = { key: "rec-1", kind: "recommendation", summary: "Keep lessons short", suggestedValueJson: { preferredLessonMinutes: 10 } };
const ANSWERED = { id: "q-1", canonicalBriefVersionId: "brief-1", question: "Platform?", reasonContext: null, answerText: "Udemy", status: "answered", answeredAt: now, createdAt: now };
const decision = (action: string, edited: Record<string, unknown> | null = null) => ({
  id: "dec-1", canonicalBriefVersionId: "brief-1", recommendationKey: "rec-1", action, editedValueJson: edited, decidedAt: action === "pending" ? null : now, createdAt: now,
});
function brief(over: Record<string, unknown> = {}) {
  return {
    id: "brief-1", courseId: "course-1", version: 1, revision: 1, basisBriefVersionId: "intake-1", contentJson: {}, aiAnalysisJson: [REC], status: "in_review", confirmedAt: null, createdAt: now,
    recommendationDecisions: [decision("accepted")], clarificationQuestions: [ANSWERED], ...over,
  };
}
const NOTICE = '[data-testid="external-change-notice"]';

/** Counts every moment the external-change notice was ever in the DOM, so a one-frame flash cannot slip between two assertions. */
function watchNotice() {
  let seen = 0;
  const observer = new MutationObserver(() => {
    if (document.querySelector(NOTICE)) seen += 1;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return { seen: () => seen, stop: () => observer.disconnect() };
}

function setup(server: { current: () => unknown; onWrite: (url: string, method: string) => Response | null }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const written = method !== "GET" ? server.onWrite(url, method) : null;
      if (written) return written;
      if (url.includes("/canonical-brief/current")) return { ok: true, status: 200, json: async () => ({ canonicalBrief: server.current() }) } as Response;
      if (url.includes("/canonical-brief/freshness")) return { ok: true, status: 200, json: async () => ({ freshness: freshnessFixture("FRESH") }) } as Response;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanonicalBriefPanel courseId="course-1" />
    </QueryClientProvider>,
  );
  return client;
}
const confirmButton = () => screen.getByRole("button", { name: /^confirm brief$/i });
/**
 * R5.FIX3: a group with nothing left to decide (every fixture here is fully resolved) starts collapsed, and its panel is `hidden`, so its row actions are not in the accessibility
 * tree. Open it the way a user does - with its disclosure button - and scope the action to the recommendation row.
 */
async function openRecommendations() {
  const toggle = await waitFor(() => {
    const found = screen.queryAllByRole("button", { name: /^Recommendations/ }).filter((b) => b.hasAttribute("aria-expanded"));
    if (found.length !== 1) throw new Error(`Expected one Recommendations disclosure, found ${found.length}`);
    return found[0]!;
  });
  if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));
}
/** The persisted state decides the action: an ACCEPTED recommendation offers "Edit"; an EDITED one offers "Edit again". */
const recommendationRow = () => screen.getByText("Keep lessons short").closest("li") as HTMLElement;
const editAction = (name: "Edit" | "Edit again" = "Edit") => within(recommendationRow()).getByRole("button", { name });
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

afterEach(() => vi.unstubAllGlobals());

describe("Confirm and unsaved AI-review changes", () => {
  it("an open but UNCHANGED editor does not block Confirm; a changed value does, with the reason; cancelling returns to eligible", async () => {
    setup({ current: () => brief(), onWrite: () => null });
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    await openRecommendations();
    fireEvent.click(editAction());
    expect(screen.getByLabelText("Preferred lesson minutes")).toBeInTheDocument();
    expect(confirmButton()).toBeEnabled(); // open, nothing changed

    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "12" } });
    await waitFor(() => expect(confirmButton()).toBeDisabled());
    expect(screen.getByText(/unsaved changes in the AI review/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "10" } }); // reverting is clean again
    await waitFor(() => expect(confirmButton()).toBeEnabled());

    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "12" } });
    await waitFor(() => expect(confirmButton()).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" })); // the editor unmounts: its registration cannot linger
    await waitFor(() => expect(confirmButton()).toBeEnabled());
  });

  it("an invalid number entry (unparseable text) counts as unsaved and blocks Confirm until fixed or cancelled", async () => {
    setup({ current: () => brief(), onWrite: () => null });
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    await openRecommendations();
    fireEvent.click(editAction());
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "abc" } });
    await waitFor(() => expect(confirmButton()).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(confirmButton()).toBeEnabled());
  });

  it("a typed but unsubmitted clarification answer blocks Confirm; clearing it releases it", async () => {
    const pending = { ...ANSWERED, answerText: null, status: "skipped" };
    setup({ current: () => brief({ clarificationQuestions: [pending] }), onWrite: () => null });
    // a skipped question is resolved, so only the typed text can block
    const field = await screen.findByLabelText(/your answer to: platform/i);
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    fireEvent.change(field, { target: { value: "Teachable" } });
    await waitFor(() => expect(confirmButton()).toBeDisabled());
    expect(screen.getByText(/unsaved changes in the AI review/i)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "" } });
    await waitFor(() => expect(confirmButton()).toBeEnabled());
  });
});

describe("own writes never flash the external-change notice", () => {
  it("a saved decision (revision 1 -> 2, delivered by the refetch) shows no external-change notice at any moment", async () => {
    let rev = 1;
    let current = brief({ recommendationDecisions: [decision("pending")] });
    const watch = watchNotice();
    setup({
      current: () => current,
      onWrite: (url, method) => {
        if (method === "PATCH" && url.includes("/recommendations/dec-1")) {
          rev = 2;
          current = brief({ revision: rev, recommendationDecisions: [decision("accepted")] });
          return json({ decision: decision("accepted") });
        }
        return null;
      },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    expect(rev).toBe(2);
    expect(watch.seen()).toBe(0);
    expect(document.querySelector(NOTICE)).toBeNull();
    watch.stop();
  });

  it("a successful Confirm (revision 1 -> 2, status approved) shows no external-change notice at any moment", async () => {
    let current = brief();
    const watch = watchNotice();
    setup({
      current: () => current,
      onWrite: (url, method) => {
        if (method === "POST" && url.endsWith("/confirm")) {
          current = brief({ revision: 2, status: "approved", confirmedAt: now });
          return json({ canonicalBrief: current });
        }
        return null;
      },
    });
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.queryByRole("button", { name: /^confirm brief$/i })).toBeNull());
    expect(watch.seen()).toBe(0);
    watch.stop();
  });
});

describe("a genuine external change is still detected", () => {
  it("another tab's change (revision 1 -> 2 without our write) shows the notice, pauses Confirm and keeps unsaved edits until the user chooses", async () => {
    let current = brief();
    const client = setup({ current: () => current, onWrite: () => null });
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    await openRecommendations();
    fireEvent.click(editAction());
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "12" } });
    current = brief({ revision: 2 });
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(document.querySelector(NOTICE)).not.toBeNull());
    expect(confirmButton()).toBeDisabled();
    expect(screen.getByLabelText("Preferred lesson minutes")).toHaveValue("12"); // not discarded implicitly
    expect(screen.getByRole("button", { name: /load latest and discard my review edits/i })).toBeInTheDocument(); // the discard is explicit and labelled
  });
});
