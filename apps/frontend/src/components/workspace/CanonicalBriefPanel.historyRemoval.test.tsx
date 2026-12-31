import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanonicalBriefPanel } from "./CanonicalBriefPanel";
import { briefVersionsKey } from "@/hooks/useCanonicalBrief";
import { freshnessFixture } from "../../../tests/studioHelpers";
import { installVisibleListboxTriggerGeometry } from "../../../tests/popupGeometry";

// The client's wait for a removal request is shortened so the genuinely-pending-request scenarios run in real time (the production value is 15 s; its only role is bounding the wait).
vi.mock("./brief/removalOutcome", async (importOriginal) => ({ ...(await importOriginal<typeof import("./brief/removalOutcome")>()), REMOVAL_WAIT_MS: 150 }));

/**
 * UX-3C.5CD R5.FIX5.B / R5.FIX5.D. PREPARED, NOT RUN by the implementer (Vitest is unavailable in the authoring environment).
 * The Brief panel against an in-memory server that behaves like the real one: persisted versions 1..4 (1 superseded, 2 discarded, 3 superseded, 4 confirmed), a visibility flag, display
 * numbers ranked over the VISIBLE rows only, and a coded 404 for a removed version's detail. Cross-tab changes are simulated by changing the server and refreshing the history.
 */
const now = "2026-12-16T00:00:00.000Z";
interface Row { id: string; version: number; status: string; role: string; discardedAt: string | null }
const ROWS: Row[] = [
  { id: "b1", version: 1, status: "stale", role: "superseded", discardedAt: null },
  { id: "b2", version: 2, status: "stale", role: "discarded_draft", discardedAt: now },
  { id: "b3", version: 3, status: "stale", role: "superseded", discardedAt: null },
  { id: "b4", version: 4, status: "approved", role: "current_confirmed", discardedAt: null },
];
const wire = (r: Row) => ({
  id: r.id, courseId: "course-1", version: r.version, revision: 1, basisBriefVersionId: "intake-1", status: r.status, confirmedAt: r.status === "approved" ? now : null, createdAt: now, discardedAt: r.discardedAt,
  contentJson: { basics: { title: `Title ${r.version}` }, audienceAndGoals: { learningOutcomes: ["Explain A", "Apply B"] } }, aiAnalysisJson: [], recommendationDecisions: [], clarificationQuestions: [], seedProvenance: null,
});
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const err = (status: number, code: string) => res({ error: { message: code, code } }, status);

function makeServer() {
  const hidden = new Set<string>();
  const calls: Array<{ url: string; method: string }> = [];
  const s = {
    hidden,
    calls,
    postCount: () => calls.filter((c) => c.method === "POST").length,
    currentReads: () => calls.filter((c) => c.method === "GET" && c.url.endsWith("/canonical-brief/current")).length,
    versionsGate: null as null | Promise<void>,
    versionsFail: false,
    lastPostSignal: null as AbortSignal | null,
    detailFail: false,
    onHide: null as null | ((id: string) => Response | Promise<Response> | null),
    snapshot() {
      const visible = ROWS.filter((r) => !hidden.has(r.id));
      const rank = new Map(visible.map((r, i) => [r.id, i + 1]));
      return {
        history: {
          currentConfirmedId: "b4", activeDraftId: null, latestId: "b4", truncated: false, nextBefore: null, nextDraftDisplayNumber: visible.length + 1, historyToken: `tok-${visible.map((r) => r.id).join("-")}`, supplementalVersionIds: [],
          capabilities: { aiOutcomes: { available: false, reason: "GATED" } },
          versions: [...visible].reverse().map((r) => ({ id: r.id, version: r.version, displayNumber: rank.get(r.id), canRemoveFromHistory: r.role !== "current_confirmed", status: r.status, role: r.role, revision: 1, basisBriefVersionId: "intake-1", createdAt: now, confirmedAt: r.status === "approved" ? now : null, discardedAt: r.discardedAt, seedSource: null, hasUnresolvedConflict: false })),
        },
      };
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method });
      if (method === "POST" && url.includes("/hide-from-history")) {
        s.lastPostSignal = init?.signal ?? null;
        const id = /canonical-brief\/([^/]+)\/hide-from-history/.exec(url)![1]!;
        const custom = s.onHide?.(id);
        if (custom) return custom;
        hidden.add(id);
        return res({ outcome: "hidden", versionId: id, historyHiddenAt: now });
      }
      if (url.endsWith("/canonical-brief/current")) return res({ canonicalBrief: wire(ROWS[3]!) });
      if (url.includes("/canonical-brief/freshness")) return res({ freshness: freshnessFixture("FRESH") });
      if (url.endsWith("/canonical-brief/versions")) {
        if (s.versionsFail) return res({ error: { message: "down" } }, 500);
        const body = s.snapshot(); // captured when the request is MADE: a gated response is therefore an OLD snapshot
        if (s.versionsGate) {
          const gate = s.versionsGate;
          s.versionsGate = null;
          await gate;
        }
        return res(body);
      }
      const detail = /canonical-brief\/versions\/([^/?]+)$/.exec(url);
      if (detail) {
        const id = detail[1]!;
        if (s.detailFail) return res({ error: { message: "down" } }, 500);
        if (hidden.has(id)) return err(404, "CANONICAL_VERSION_REMOVED_FROM_HISTORY");
        const row = ROWS.find((r) => r.id === id);
        return row ? res({ canonicalBrief: wire(row) }) : err(404, "NOT_FOUND");
      }
      return res({});
    }),
  );
  return s;
}

function mount(server: ReturnType<typeof makeServer>, props: { archived?: boolean } = {}) {
  void server;
  // `retry: false` is only the DEFAULT: the historical-detail hook sets its own single retry, whose default delay (1 s) would outlast Testing Library's 1 s wait. Zero delay keeps the retry
  // (the request still happens twice before the error surfaces) without waiting for it.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <CanonicalBriefPanel courseId="course-1" {...props} />
    </QueryClientProvider>,
  );
  return {
    client,
    refreshHistory: () => act(async () => void (await client.invalidateQueries({ queryKey: briefVersionsKey("course-1") }))),
    /** NOT wrapped in act: for a refetch that is deliberately held back. An act scope that stays open would freeze React's rendering (and every later test in the file). */
    startHistoryRefresh: () => client.invalidateQueries({ queryKey: briefVersionsKey("course-1") }),
  };
}
const selectorButton = () => screen.getByRole("button", { name: /^version/i });
async function view(label: string) {
  fireEvent.click(await screen.findByRole("button", { name: /^version/i }));
  fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: new RegExp(label) }));
}
const optionTexts = () => within(screen.getByRole("listbox")).getAllByRole("option").map((o) => /Version (\d+)/.exec(o.textContent ?? "")?.[1]);
const visionVersion = () => screen.queryByText(/^Version \d+$/)?.textContent ?? null;

afterEach(() => vi.unstubAllGlobals());

installVisibleListboxTriggerGeometry(); // jsdom has no layout: give the version selector's trigger a visible rectangle (restored after every test)

describe("removing a historical version from the panel", () => {
  it("removes the discarded version: POST by its immutable id, then the SERVER renumbers (1, 2, 3) and the user lands on the confirmed brief", async () => {
    const server = makeServer();
    mount(server);
    await screen.findByRole("heading", { level: 2, name: "Title 4" });
    await waitFor(() => expect(visionVersion()).toBe("Version 4"));
    await view("Version 2");
    fireEvent.click(await screen.findByRole("button", { name: "Remove from history" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading")).toHaveTextContent("Remove Version 2 from history?");
    const readsBefore = server.currentReads();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const post = server.calls.find((c) => c.method === "POST")!;
    expect(post.url).toMatch(/\/api\/courses\/course-1\/canonical-brief\/b2\/hide-from-history$/);
    expect(server.postCount()).toBe(1);
    // authoritative renumbering: persisted 4 is now shown as 3, everywhere
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    // Focus goes to the selector BEFORE it is reopened: opening the list legitimately moves focus into the list (option autofocus), so asserting afterwards would test the wrong thing.
    await waitFor(() => expect(selectorButton()).toHaveFocus());
    expect(selectorButton()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(selectorButton());
    expect(optionTexts()).toEqual(["3", "2", "1"]);
    // the removal changed no content or revision, so the current brief was not re-read (no false revision conflict is even possible)
    expect(server.currentReads()).toBe(readsBefore);
    expect(document.querySelector('[data-testid="external-change-notice"]')).toBeNull();
    // a removal this tab made is not reported as "removed elsewhere", and no detail request was ever made for the removed id after it
    expect(screen.queryByText(/removed from history, so you're viewing/i)).toBeNull();
    const postAt = server.calls.findIndex((c) => c.method === "POST");
    expect(server.calls.slice(postAt + 1).some((c) => c.url.endsWith("/versions/b2"))).toBe(false);
  });

  it("a DEFINITIVE, coded application refusal keeps the dialog open with a message and changes no number", async () => {
    const server = makeServer();
    server.onHide = () => err(409, "CANONICAL_HIDE_NOT_HISTORICAL");
    mount(server);
    await view("Version 2");
    fireEvent.click(await screen.findByRole("button", { name: "Remove from history" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from history" }));
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent("This version can't be removed from history.");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(selectorButton());
    expect(optionTexts()).toEqual(["4", "3", "2", "1"]);
  });

  it("a LOST response is reconciled against the server: the removal had been applied, so it is reported as done and the numbers are fresh", async () => {
    const server = makeServer();
    server.onHide = (id) => {
      server.hidden.add(id); // applied on the server...
      throw new TypeError("network lost"); // ...but the client never saw the answer
    };
    mount(server);
    await view("Version 2");
    fireEvent.click(await screen.findByRole("button", { name: "Remove from history" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    expect(server.postCount()).toBe(1); // no blind retry
  });

  async function openRemovalDialog() {
    await view("Version 2");
    fireEvent.click(await screen.findByRole("button", { name: "Remove from history" }));
    return await screen.findByRole("dialog");
  }

  it("a lost response is UNRESOLVED when the reconciliation read still sees the version: no 'Nothing was changed', and a LATER commit is observed by Check again", async () => {
    const server = makeServer();
    // the POST is still waiting for the Course lock on the server: the client never gets an answer
    server.onHide = () => {
      throw new TypeError("network lost");
    };
    mount(server);
    const dialog = await openRemovalDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("We couldn't confirm whether this version was removed. The request may still complete. Check again or retry safely.");
    expect(dialog.textContent).not.toMatch(/nothing was changed/i);
    fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Check again" })).toBeEnabled());
    expect(screen.getByRole("dialog")).toBeInTheDocument(); // still unresolved
    expect(server.postCount()).toBe(1);
    // the queued removal commits later
    server.hidden.add("b2");
    fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    expect(server.postCount()).toBe(1); // Check again never posts
  });

  it("an explicit retry after an unresolved attempt posts again for the SAME id and succeeds", async () => {
    const server = makeServer();
    let first = true;
    server.onHide = () => {
      if (first) {
        first = false;
        throw new TypeError("network lost");
      }
      return null;
    };
    mount(server);
    const dialog = await openRemovalDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await within(dialog).findByRole("alert");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const posts = server.calls.filter((c) => c.method === "POST").map((c) => c.url);
    expect(posts).toHaveLength(2);
    expect(new Set(posts).size).toBe(1);
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
  });

  it.each([
    ["408 request timeout", res({ error: { message: "timeout" } }, 408)],
    ["429 too many requests", res({ error: { message: "slow down" } }, 429)],
    ["502 from a proxy", res({ error: { message: "bad gateway" } }, 502)],
    ["an UNCODED 409 (not one of our application codes)", res({ error: { message: "conflict" } }, 409)],
    ["an UNCODED 404", res({ error: { message: "nope" } }, 404)],
  ])("%s is unresolved, never a definitive refusal", async (_name, response) => {
    const server = makeServer();
    server.onHide = () => response;
    mount(server);
    const dialog = await openRemovalDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("We couldn't confirm whether this version was removed");
    expect(dialog.textContent).not.toMatch(/nothing was changed|can't be removed/i);
  });

  it("a reconciliation read that itself fails stays unresolved (no claim either way)", async () => {
    const server = makeServer();
    server.onHide = () => {
      throw new TypeError("network lost");
    };
    mount(server);
    const dialog = await openRemovalDialog();
    server.detailFail = true;
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("We couldn't confirm whether this version was removed");
    fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Check again" })).toBeEnabled());
    expect(within(dialog).getByRole("alert")).toHaveTextContent("We couldn't confirm");
  });

  it("a confirmed removal whose HISTORY REFRESH fails is reported as exactly that, offers Refresh list, never renumbers optimistically, and recovers", async () => {
    const server = makeServer();
    server.onHide = () => {
      server.versionsFail = true; // the removal itself succeeds; the refresh that follows fails
      return null;
    };
    mount(server);
    const dialog = await openRemovalDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Version removed. We couldn't refresh the version history. Refresh the list to see the updated numbering.")).toBeInTheDocument();
    fireEvent.click(selectorButton());
    expect(optionTexts()).toEqual(["4", "3", "2", "1"]); // the old numbers are still shown: nothing is recomputed in the browser
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    server.versionsFail = false;
    fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    await waitFor(() => expect(screen.queryByText(/couldn't refresh the version history/i)).toBeNull());
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    fireEvent.click(selectorButton());
    expect(optionTexts()).toEqual(["3", "2", "1"]);
  });

  it("an archived course offers no removal", async () => {
    const server = makeServer();
    mount(server, { archived: true });
    await view("Version 2");
    await screen.findByText(/This draft was discarded/);
    expect(screen.queryByRole("button", { name: "Remove from history" })).toBeNull();
  });
});

describe("authoritative display numbers and cached historical content", () => {
  it("renders the server's display number, not the persisted one (persisted 4 is Version 3 because persisted 1 is hidden)", async () => {
    const server = makeServer();
    server.hidden.add("b1");
    mount(server);
    await screen.findByRole("heading", { level: 2, name: "Title 4" });
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    expect(screen.queryByText("Version 4")).toBeNull();
    fireEvent.click(selectorButton());
    expect(optionTexts()).toEqual(["3", "2", "1"]);
  });

  it("a FAILED background refetch of the viewed historical version keeps the cached content (read-only) and shows a non-blocking notice, not an error screen", async () => {
    const server = makeServer();
    const { refreshHistory } = mount(server);
    await view("Version 2");
    await screen.findByText(/This draft was discarded/);
    server.detailFail = true;
    await refreshHistory(); // the history refresh triggers a detail re-read, which now fails
    expect(await screen.findByText(/couldn't refresh this version, so you're seeing the last copy loaded/i)).toBeInTheDocument();
    expect(screen.getByText(/This draft was discarded/)).toBeInTheDocument();
    expect(screen.queryByText(/We couldn't load that version/)).toBeNull();
    expect(screen.getByText("Read-only")).toBeInTheDocument();
  });

  it("with NO cached content a failed load is still a blocking error", async () => {
    const server = makeServer();
    mount(server);
    await screen.findByRole("heading", { level: 2, name: "Title 4" });
    server.detailFail = true;
    await view("Version 2");
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't load that version");
  });
});

describe("history changes made in ANOTHER tab", () => {
  it("a version removed elsewhere renumbers this tab on the next history refresh WITHOUT touching the current brief or raising a conflict", async () => {
    const server = makeServer();
    const { refreshHistory } = mount(server);
    await screen.findByRole("heading", { level: 2, name: "Title 4" });
    await waitFor(() => expect(visionVersion()).toBe("Version 4"));
    const reads = server.currentReads();
    server.hidden.add("b1");
    await refreshHistory();
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    expect(server.currentReads()).toBe(reads);
    expect(document.querySelector('[data-testid="external-change-notice"]')).toBeNull();
  });

  it("unsaved Learning Outcomes edits survive a history-only renumbering, and no revision conflict is reported", async () => {
    const server = makeServer();
    const { refreshHistory } = mount(server);
    fireEvent.click(await screen.findByRole("button", { name: /edit outcomes/i }));
    const field = screen.getByLabelText("Learning outcome 2") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Apply B with care" } });
    server.hidden.add("b2");
    await refreshHistory();
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    expect((screen.getByLabelText("Learning outcome 2") as HTMLTextAreaElement).value).toBe("Apply B with care");
    expect(screen.getByLabelText("Learning outcome 2")).toBe(field); // the same editor instance: it was not remounted
    expect(document.querySelector('[data-testid="external-change-notice"]')).toBeNull();
    expect(screen.getByRole("status", { name: "Editing status" })).toHaveTextContent("Unsaved changes");
  });

  it("the version being viewed is removed elsewhere: the user is moved to the current brief with an explanation; nothing is confirmed, discarded or generated", async () => {
    const server = makeServer();
    const { refreshHistory } = mount(server);
    await view("Version 2");
    await screen.findByText(/This draft was discarded/);
    server.hidden.add("b2");
    await refreshHistory();
    expect(await screen.findByText(/removed from history, so you're viewing the current brief/i)).toBeInTheDocument();
    await screen.findByRole("heading", { level: 2, name: "Title 4" });
    expect(server.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("an OLDER history response that resolves after a newer mutation response cannot restore the old numbers", async () => {
    const server = makeServer();
    const { startHistoryRefresh } = mount(server);
    await view("Version 2");
    await screen.findByText(/This draft was discarded/);
    const versionReads = () => server.calls.filter((c) => c.method === "GET" && c.url.endsWith("/canonical-brief/versions")).length;
    let release!: () => void;
    server.versionsGate = new Promise<void>((r) => (release = r));
    let released = false;
    try {
      const olderRefresh = startHistoryRefresh(); // request A: its snapshot is taken NOW (old numbers) and its response is held back
      await waitFor(() => expect(server.versionsGate).toBeNull()); // A has really been sent and is waiting
      const readsWhileHeld = versionReads();
      fireEvent.click(await screen.findByRole("button", { name: "Remove from history" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from history" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(server.postCount()).toBe(1); // the mutation completed successfully
      await waitFor(() => expect(visionVersion()).toBe("Version 3")); // the authoritative refreshed history is on screen
      expect(versionReads()).toBeGreaterThan(readsWhileHeld); // ... and it came from a NEWER request than A
      await act(async () => release()); // the old response finally arrives
      released = true;
      await olderRefresh;
      expect(visionVersion()).toBe("Version 3");
      fireEvent.click(selectorButton());
      expect(optionTexts()).toEqual(["3", "2", "1"]);
    } finally {
      if (!released) release(); // never leave a held request behind if an assertion above fails
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// R5.FIX5.F (D4 / D6). A request that is genuinely still pending, the client's bounded wait, and what a later refusal does and does not prove.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const UNRESOLVED = "We couldn't confirm whether this version was removed. The request may still complete. Check again or retry safely.";

describe("a removal request that stays pending (client wait is bounded, never a definitive failure)", () => {
  async function openDialog() {
    await view("Version 2");
    fireEvent.click(await screen.findByRole("button", { name: "Remove from history" }));
    return await screen.findByRole("dialog");
  }

  it("while pending the dialog is busy; when the wait ends it becomes UNRESOLVED (reconciliation sees the version), is dismissible, and the POST was sent exactly once", async () => {
    const server = makeServer();
    const gate = deferred<Response>();
    server.onHide = () => gate.promise; // the server is still waiting for the Course lock
    mount(server);
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    expect(within(dialog).getByRole("button", { name: "Removing..." })).toBeDisabled();
    const alert = await within(dialog).findByRole("alert", undefined, { timeout: 3000 });
    expect(alert).toHaveTextContent(UNRESOLVED);
    expect(dialog.textContent).not.toMatch(/nothing was changed/i);
    expect(server.postCount()).toBe(1);
    expect(within(dialog).getByRole("button", { name: "Check again" })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" })); // dismissal after the timeout; nothing is claimed as cancelled
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.postCount()).toBe(1);
    gate.resolve(res({ outcome: "hidden", versionId: "b2", historyHiddenAt: now })); // let the pending request finish so the test leaves nothing hanging
  });

  it("late server completion after the timeout does not rewrite what the user was told; Check again then observes the removal", async () => {
    const server = makeServer();
    const gate = deferred<Response>();
    server.onHide = () => gate.promise;
    mount(server);
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await within(dialog).findByRole("alert", undefined, { timeout: 3000 });
    // the queued removal commits only now
    server.hidden.add("b2");
    fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    gate.resolve(res({ outcome: "hidden", versionId: "b2", historyHiddenAt: now })); // the late response arrives afterwards
    await act(async () => undefined);
    expect(visionVersion()).toBe("Version 3");
    expect(server.postCount()).toBe(1); // Check again never posted
  });

  it("a late response from an OLD attempt cannot overwrite a newer attempt: the retry's result stands and exactly two POSTs were sent for the same id", async () => {
    const server = makeServer();
    const first = deferred<Response>();
    let call = 0;
    server.onHide = () => (++call === 1 ? first.promise : null); // attempt 1 hangs, attempt 2 is answered at once
    mount(server);
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await within(dialog).findByRole("alert", undefined, { timeout: 3000 });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" })); // explicit idempotent retry, same id
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    first.resolve(res({ outcome: "already_hidden", versionId: "b2", historyHiddenAt: now })); // the stale attempt finally answers
    await act(async () => undefined);
    expect(visionVersion()).toBe("Version 3");
    const posts = server.calls.filter((c) => c.method === "POST").map((c) => c.url);
    expect(posts).toHaveLength(2);
    expect(new Set(posts).size).toBe(1);
  });

  it("the pending client wait is stopped when the panel unmounts (the request is aborted client-side; nothing is claimed about the server)", async () => {
    const server = makeServer();
    const gate = deferred<Response>();
    server.onHide = () => gate.promise;
    const { unmount } = (() => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return render(
        <QueryClientProvider client={client}>
          <CanonicalBriefPanel courseId="course-1" />
        </QueryClientProvider>,
      );
    })();
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(server.lastPostSignal).not.toBeNull());
    expect(server.lastPostSignal!.aborted).toBe(false);
    unmount();
    expect(server.lastPostSignal!.aborted).toBe(true);
    gate.resolve(res({}));
  });

  it("FIX5.H lifecycle: an interrupted wait cannot start a new reconciliation read or timer after the panel has unmounted", async () => {
    const server = makeServer();
    // The request honours the abort signal (like a real fetch): unmounting aborts the wait, which settles the POST as FAILED and would otherwise continue into reconciliation.
    server.onHide = () =>
      new Promise<Response>((_, reject) => {
        server.lastPostSignal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <CanonicalBriefPanel courseId="course-1" />
      </QueryClientProvider>,
    );
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(server.lastPostSignal).not.toBeNull());
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const callsBefore = server.calls.length;
      unmount();
      expect(server.lastPostSignal!.aborted).toBe(true);
      // Bounded, deterministic drain of the continuation chain (no sleeping): every promise hop between the abort and the handler runs inside these awaits.
      await act(async () => {
        for (let i = 0; i < 50; i += 1) await Promise.resolve();
      });
      expect(server.calls.slice(callsBefore)).toEqual([]); // no reconciliation GET (and no second POST) was sent
      expect(timers.mock.calls.filter(([, ms]) => ms === 150)).toEqual([]); // no new bounded wait was armed
    } finally {
      timers.mockRestore();
    }
  });

  it("FIX5.H lifecycle: under React StrictMode (mount, unmount, mount) the wait still ends as UNRESOLVED, i.e. the unmount guard is reset by the second mount", async () => {
    const server = makeServer();
    const gate = deferred<Response>();
    server.onHide = () => gate.promise;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <CanonicalBriefPanel courseId="course-1" />
        </QueryClientProvider>
      </StrictMode>,
    );
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    const alert = await within(dialog).findByRole("alert", undefined, { timeout: 3000 });
    expect(alert).toHaveTextContent(UNRESOLVED);
    gate.resolve(res({}));
  });
});

describe("a refusal of a RETRY does not settle an earlier unresolved request", () => {
  async function firstAttemptUnresolved(server: ReturnType<typeof makeServer>) {
    await view("Version 2");
    fireEvent.click(await screen.findByRole("button", { name: "Remove from history" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(UNRESOLVED);
    void server;
    return dialog;
  }

  it("the earlier removal committed unacknowledged and the course was then archived: the retry is refused (archive-first), reconciliation finds the coded removal, and it is reported as REMOVED", async () => {
    const server = makeServer();
    let call = 0;
    server.onHide = () => {
      if (++call === 1) throw new TypeError("network lost"); // POST 1: the answer is lost; the server has not committed it YET
      return err(409, "COURSE_ARCHIVED"); // POST 2: archived (and, by now, POST 1 has committed)
    };
    mount(server);
    const dialog = await firstAttemptUnresolved(server);
    server.hidden.add("b2"); // the earlier request commits later...
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" })); // ...and the retry is refused
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(visionVersion()).toBe("Version 3"));
    expect(document.body.textContent).not.toMatch(/archived, so its history can't be changed/i);
  });

  it("the retry is refused while the earlier request is STILL unresolved: the earlier uncertainty is preserved and both facts are stated; the dialog stays open", async () => {
    const server = makeServer();
    let call = 0;
    server.onHide = () => {
      if (++call === 1) throw new TypeError("network lost");
      return err(409, "CANONICAL_HIDE_NOT_HISTORICAL");
    };
    mount(server);
    const dialog = await firstAttemptUnresolved(server);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("An earlier request for this version may still have completed"));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("This version can't be removed from history.");
    expect(dialog.textContent).not.toMatch(/nothing was changed/i);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    // still unresolved: a second refusal does not clear the earlier uncertainty either
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(server.postCount()).toBe(3));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("An earlier request for this version may still have completed");
  });

  it("with NO earlier uncertainty a refusal is simply a refusal", async () => {
    const server = makeServer();
    server.onHide = () => err(409, "CANONICAL_HIDE_NOT_HISTORICAL");
    mount(server);
    await view("Version 2");
    fireEvent.click(await screen.findByRole("button", { name: "Remove from history" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from history" }));
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert).toHaveTextContent("This version can't be removed from history.");
    expect(alert.textContent).not.toMatch(/earlier request/i);
  });
});
