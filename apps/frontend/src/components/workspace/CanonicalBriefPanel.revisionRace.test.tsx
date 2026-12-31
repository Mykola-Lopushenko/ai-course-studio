import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanonicalBriefPanel } from "./CanonicalBriefPanel";
import { freshnessFixture } from "../../../tests/studioHelpers";

/**
 * UX-3C.5CD.R5.FIX4. PREPARED, NOT RUN by the implementer (Vitest is unavailable in the authoring environment).
 * Genuine external revision changes around THIS tab's own mutation, with controlled deferred promises and realistic revision transitions. The rule under test: this tab's own single
 * bump (revision N -> N+1) is acknowledged; ANY other jump is a change this tab did not make and is reported - during the write it is held back (the lock is active and the write's own
 * refetch is still landing), and the moment the lock is released it is reported. It is never swallowed.
 */
const now = new Date().toISOString();
const REC = { key: "rec-1", kind: "recommendation", summary: "Keep lessons short", suggestedValueJson: { preferredLessonMinutes: 10 } };
const ANSWERED = { id: "q-1", canonicalBriefVersionId: "brief-1", question: "Platform?", reasonContext: null, answerText: "Udemy", status: "answered", answeredAt: now, createdAt: now };
const SKIPPED = { ...ANSWERED, answerText: null, status: "skipped" };
const decision = (action: string) => ({
  id: "dec-1", canonicalBriefVersionId: "brief-1", recommendationKey: "rec-1", action, editedValueJson: null, decidedAt: action === "pending" ? null : now, createdAt: now,
});
function brief(over: Record<string, unknown> = {}) {
  return {
    id: "brief-1", courseId: "course-1", version: 1, revision: 1, basisBriefVersionId: "intake-1", contentJson: {}, aiAnalysisJson: [REC], status: "in_review", confirmedAt: null, createdAt: now,
    recommendationDecisions: [decision("pending")], clarificationQuestions: [ANSWERED], ...over,
  };
}
const NOTICE = '[data-testid="external-change-notice"]';
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
const failure = () => ({ ok: false, status: 500, json: async () => ({ error: { message: "boom" } }) }) as Response;
const confirmButton = () => screen.getByRole("button", { name: /^confirm brief$/i });
const accept = () => screen.getByRole("button", { name: /^accept$/i });
const isDecisionPatch = (url: string, method: string) => method === "PATCH" && url.includes("/recommendations/dec-1");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Counts every moment the external-change notice was in the DOM, so a one-frame flash cannot slip between two assertions. */
function watchNotice() {
  let seen = 0;
  const observer = new MutationObserver(() => {
    if (document.querySelector(NOTICE)) seen += 1;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return { seen: () => seen, stop: () => observer.disconnect() };
}

interface Server {
  current: () => unknown;
  /** Decides a write; returning null falls through to the default (an empty 200). */
  onWrite?: (url: string, method: string) => Promise<Response> | Response | null;
  failReads?: () => boolean;
}
function setup(server: Server) {
  const calls: Array<{ url: string; method: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method });
      if (method !== "GET") {
        const written = server.onWrite?.(url, method) ?? null;
        if (written) return written;
      }
      if (url.includes("/canonical-brief/current")) {
        if (server.failReads?.()) return failure();
        return json({ canonicalBrief: server.current() });
      }
      if (url.includes("/canonical-brief/freshness")) return json({ freshness: freshnessFixture("FRESH") });
      return json({});
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanonicalBriefPanel courseId="course-1" />
    </QueryClientProvider>,
  );
  const refetch = () => act(async () => void (await client.invalidateQueries()));
  return { client, calls, refetch };
}
const writes = (calls: Array<{ method: string }>) => calls.filter((c) => c.method !== "GET");

afterEach(() => vi.unstubAllGlobals());

describe("this tab's own write versus a genuine external revision", () => {
  it("own successful increment held open by a deferred response: no notice at any moment, Confirm is blocked while it is in flight and offered afterwards", async () => {
    let current: unknown = brief();
    const gate = deferred();
    const watch = watchNotice();
    setup({
      current: () => current,
      onWrite: (url, method) =>
        isDecisionPatch(url, method)
          ? gate.promise.then(() => {
              current = brief({ revision: 2, recommendationDecisions: [decision("accepted")] });
              return json({ decision: decision("accepted") });
            })
          : null,
    });
    await waitFor(() => expect(accept()).toBeEnabled());
    fireEvent.click(accept());
    await waitFor(() => expect(confirmButton()).toBeDisabled()); // another change is being saved
    gate.resolve();
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    expect(watch.seen()).toBe(0);
    watch.stop();
  });

  it("an external revision that lands WHILE the local write is pending is held back during the write and then REPORTED (not swallowed as our own bump)", async () => {
    let current: unknown = brief();
    const gate = deferred();
    const { refetch, calls } = setup({
      current: () => current,
      onWrite: (url, method) =>
        isDecisionPatch(url, method)
          ? gate.promise.then(() => {
              // The server holds both changes: the other tab's (revision 2) and ours on top of it (revision 3).
              current = brief({ revision: 3, recommendationDecisions: [decision("accepted")] });
              return json({ decision: decision("accepted") });
            })
          : null,
    });
    await waitFor(() => expect(accept()).toBeEnabled());
    fireEvent.click(accept());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    current = brief({ revision: 2 }); // another tab saved first; this refetch lands before our response is processed
    await refetch();
    expect(document.querySelector(NOTICE)).toBeNull(); // during our write the revision legitimately moves: no false warning yet
    gate.resolve();
    // Our response moved the draft from 2 to 3, but we only acknowledged revision 1: 3 is NOT 1 + 1, so the jump is not recorded as ours.
    await waitFor(() => expect(document.querySelector(NOTICE)).not.toBeNull());
    expect(confirmButton()).toBeDisabled();
    expect(writes(calls)).toHaveLength(1);
  });

  it("an external revision arriving immediately AFTER our own acknowledged write is reported", async () => {
    let current: unknown = brief();
    const { refetch } = setup({
      current: () => current,
      onWrite: (url, method) => {
        if (!isDecisionPatch(url, method)) return null;
        current = brief({ revision: 2, recommendationDecisions: [decision("accepted")] });
        return json({ decision: decision("accepted") });
      },
    });
    await waitFor(() => expect(accept()).toBeEnabled());
    fireEvent.click(accept());
    await waitFor(() => expect(confirmButton()).toBeEnabled()); // revision 2 acknowledged
    expect(document.querySelector(NOTICE)).toBeNull();
    current = brief({ revision: 3, recommendationDecisions: [decision("accepted")] }); // another tab, right after
    await refetch();
    await waitFor(() => expect(document.querySelector(NOTICE)).not.toBeNull());
    expect(confirmButton()).toBeDisabled();
  });

  it("a FAILED local write keeps the lock released and the error visible; a later external revision is then reported and blocks further writes", async () => {
    let current: unknown = brief();
    const { refetch, calls } = setup({ current: () => current, onWrite: (url, method) => (isDecisionPatch(url, method) ? failure() : null) });
    await waitFor(() => expect(accept()).toBeEnabled());
    fireEvent.click(accept());
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't save this decision.");
    await waitFor(() => expect(accept()).toBeEnabled()); // the lock was released
    expect(document.querySelector(NOTICE)).toBeNull(); // nothing changed on the server
    current = brief({ revision: 2 });
    await refetch();
    await waitFor(() => expect(document.querySelector(NOTICE)).not.toBeNull());
    fireEvent.click(accept());
    expect(writes(calls)).toHaveLength(1); // nothing more is submitted on top of unseen changes
  });
});

describe("unsaved edits and uncertain authoritative state", () => {
  it("a typed, unsaved answer survives an external change until the user explicitly chooses to discard it and load the latest", async () => {
    let current: unknown = brief({ recommendationDecisions: [decision("accepted")], clarificationQuestions: [SKIPPED] });
    const { refetch } = setup({ current: () => current });
    const field = (await screen.findByLabelText(/your answer to: platform/i)) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Teachable" } });
    await waitFor(() => expect(confirmButton()).toBeDisabled()); // unsaved typed text blocks Confirm on its own
    current = brief({ revision: 2, recommendationDecisions: [decision("accepted")], clarificationQuestions: [SKIPPED] });
    await refetch();
    await waitFor(() => expect(document.querySelector(NOTICE)).not.toBeNull());
    expect(field.value).toBe("Teachable"); // never discarded implicitly
    expect(confirmButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /load latest and discard my review edits/i }));
    await waitFor(() => expect(document.querySelector(NOTICE)).toBeNull());
    expect((screen.getByLabelText(/your answer to: platform/i) as HTMLTextAreaElement).value).toBe(""); // the discard was the user's explicit choice
    await waitFor(() => expect(confirmButton()).toBeEnabled()); // the latest revision is now the acknowledged one
  });

  it("Confirm stays unavailable and sends nothing while the authoritative state is uncertain (refresh failed), and again after it is restored", async () => {
    const current: unknown = brief({ recommendationDecisions: [decision("accepted")] });
    let failReads = false;
    const { refetch, calls } = setup({ current: () => current, failReads: () => failReads });
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    failReads = true;
    await refetch();
    await waitFor(() => expect(confirmButton()).toBeDisabled());
    fireEvent.click(confirmButton());
    expect(calls.filter((c) => c.method === "POST" && c.url.includes("/confirm"))).toHaveLength(0);
    failReads = false;
    fireEvent.click(await screen.findByRole("button", { name: /^retry refresh$/i }));
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });
});
