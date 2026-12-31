import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";
import { BriefVersionBar, type RemoveFromHistoryResult } from "./BriefVersionBar";
import { UNRESOLVED_MESSAGE } from "./removalOutcome";
import { installVisibleListboxTriggerGeometry } from "../../../../tests/popupGeometry";

/**
 * UX-3C.5CD R5.FIX5.B / R5.FIX5.D. PREPARED, NOT RUN by the implementer (Vitest is unavailable in the authoring environment).
 * Removal from history at the version-bar level: SERVER-computed eligibility, the confirmation dialog, the three outcomes (removed / refused / unresolved), duplicate prevention, focus,
 * the rule that every number the user sees is the SERVER's `displayNumber` (the persisted `version` is deliberately different in these fixtures and must never appear), and safe
 * older-page merging.
 */
type V = CanonicalBriefVersionsResponse["versions"][number];
const at = "2026-01-01T00:00:00.000Z";
const v = (id: string, version: number, displayNumber: number, role: V["role"], status = "approved", discardedAt: string | null = null, canRemoveFromHistory = role === "discarded_draft" || role === "superseded"): V =>
  ({ id, version, displayNumber, canRemoveFromHistory, status, role, revision: 1, basisBriefVersionId: "b", createdAt: at, confirmedAt: role === "current_confirmed" ? at : null, discardedAt, seedSource: null, hasUnresolvedConflict: false }) as V;
// Persisted 1..4 with persisted 2 removed from history: persisted 4 is shown as 3, persisted 3 as 2, persisted 1 as 1.
const AFTER_REMOVAL = [v("c4", 4, 3, "current_confirmed"), v("s3", 3, 2, "superseded", "stale"), v("s1", 1, 1, "superseded", "stale")];
const BEFORE = [v("c4", 4, 4, "current_confirmed"), v("s3", 3, 3, "superseded", "stale"), v("x2", 2, 2, "discarded_draft", "stale", at), v("s1", 1, 1, "superseded", "stale")];
const history = (versions: V[], over: Partial<CanonicalBriefVersionsResponse> = {}): CanonicalBriefVersionsResponse =>
  ({ currentConfirmedId: "c4", activeDraftId: null, latestId: "c4", truncated: false, nextBefore: null, nextDraftDisplayNumber: versions.length + 1, historyToken: "tok-1", supplementalVersionIds: [], versions, capabilities: { aiOutcomes: { available: false } }, ...over }) as unknown as CanonicalBriefVersionsResponse;

const removed: RemoveFromHistoryResult = { kind: "removed" };
const unresolved: RemoveFromHistoryResult = { kind: "unresolved", message: UNRESOLVED_MESSAGE };
function mount(
  displayedId: string,
  o: {
    versions?: V[];
    canRemove?: boolean;
    onRemove?: (id: string) => Promise<RemoveFromHistoryResult>;
    onCheckRemoval?: (id: string) => Promise<RemoveFromHistoryResult>;
    onSelect?: (id: string) => void;
    over?: Partial<CanonicalBriefVersionsResponse>;
    onDisplayedMissing?: () => void;
    onHistoryInconsistent?: () => void;
    recoverDisplayed?: boolean;
  } = {},
) {
  const onRemove = o.onRemove ?? vi.fn(async () => removed);
  const onCheckRemoval = o.onCheckRemoval ?? vi.fn(async () => unresolved);
  const onSelect = o.onSelect ?? vi.fn();
  const props = {
    courseId: "course-1", displayedId, onSelect, canDiscard: false, discardPending: false, discardError: null, onDiscard: vi.fn(), canRemove: o.canRemove ?? true, onRemove, onCheckRemoval,
    onDisplayedMissing: o.onDisplayedMissing, onHistoryInconsistent: o.onHistoryInconsistent, recoverDisplayed: o.recoverDisplayed ?? false,
  };
  const utils = render(<BriefVersionBar {...props} history={history(o.versions ?? BEFORE, o.over)} />);
  return { ...utils, onRemove, onCheckRemoval, onSelect, props, rerenderWith: (versions: V[], over?: Partial<CanonicalBriefVersionsResponse>) => utils.rerender(<BriefVersionBar {...props} history={history(versions, over)} />) };
}
const removeButton = () => screen.queryByRole("button", { name: /^remove from history$/i });
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

afterEach(() => vi.unstubAllGlobals());
/** A click whose handler continues asynchronously (the removal request): the update that follows the awaited call must land INSIDE act, so the click is awaited through an async act scope (only this interaction, not the test). */
const click = (el: HTMLElement) =>
  act(async () => {
    fireEvent.click(el);
  });

installVisibleListboxTriggerGeometry(); // jsdom has no layout: give the version selector's trigger a visible rectangle (restored after every test)

describe("removal is offered only where the SERVER says it can be accepted (canRemoveFromHistory)", () => {
  it.each([
    ["a version the server marks removable", "s3", true],
    ["a discarded draft the server marks removable", "x2", true],
    ["the current confirmed version (server: not removable)", "c4", false],
  ])("%s", (_n, id, offered) => {
    mount(id);
    expect(!!removeButton()).toBe(offered);
  });

  it("the control follows the SERVER flag, not the role or the loaded pages: a superseded version the server refuses is not offered, and a removable one is offered with nothing newer loaded", () => {
    mount("s3", { versions: [v("c4", 4, 4, "current_confirmed"), v("s3", 3, 3, "superseded", "stale", null, false)] });
    expect(removeButton()).toBeNull();
    const second = mount("s1", { versions: [v("s1", 1, 1, "superseded", "stale", null, true)], over: { currentConfirmedId: null } });
    expect(removeButton()).not.toBeNull();
    second.unmount();
  });

  it("never for the active draft or when the caller says no (archived / busy), and never for a version this tab already removed", () => {
    const withDraft = [v("d5", 5, 5, "active_draft", "in_review"), v("c4", 4, 4, "current_confirmed")];
    const draftView = mount("d5", { versions: withDraft, over: { activeDraftId: "d5" } });
    expect(removeButton()).toBeNull();
    draftView.unmount();
    const busy = mount("s3", { canRemove: false });
    expect(removeButton()).toBeNull();
    busy.unmount();
    render(<BriefVersionBar courseId="c" history={history(BEFORE)} displayedId="s3" onSelect={vi.fn()} canDiscard={false} discardPending={false} discardError={null} onDiscard={vi.fn()} canRemove onRemove={vi.fn()} removedIds={["s3"]} />);
    expect(removeButton()).toBeNull();
  });
});

describe("confirmation dialog", () => {
  it("opens WITHOUT switching versions, names the version by its display number, and uses the approved wording", async () => {
    const { onSelect, onRemove } = mount("x2");
    fireEvent.click(removeButton()!);
    const dialog = await screen.findByRole("dialog");
    expect(onSelect).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("heading", { name: "Remove Version 2 from history?" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("This version will no longer appear in your history, and later versions will be renumbered. Its underlying record will be retained to preserve course history. This action cannot be undone here. No credits are affected.");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(); // the least destructive action
    expect(within(dialog).getByRole("button", { name: "Remove from history" })).toBeInTheDocument();
    expect(dialog.textContent).not.toMatch(/delete/i);
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("Cancel closes it with no request and no selection change", async () => {
    const { onSelect, onRemove } = mount("x2");
    fireEvent.click(removeButton()!);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onRemove).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("Escape also cancels", async () => {
    const { onRemove } = mount("x2");
    fireEvent.click(removeButton()!);
    await screen.findByRole("dialog");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("confirms by the IMMUTABLE id, once, even when clicked twice in the same tick; controls are disabled and labelled while pending", async () => {
    let finish!: (r: RemoveFromHistoryResult) => void;
    const onRemove = vi.fn(() => new Promise<RemoveFromHistoryResult>((r) => (finish = r)));
    mount("x2", { onRemove });
    fireEvent.click(removeButton()!);
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Remove from history" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith("x2"); // the persisted-identity id, never a number
    expect(within(dialog).getByRole("button", { name: "Removing..." })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument(); // dismissal is blocked while pending
    await act(async () => finish(removed));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a DEFINITIVE refusal is announced INSIDE the dialog, which stays open; the user can retry", async () => {
    const onRemove = vi.fn().mockResolvedValueOnce({ kind: "refused", message: "This version became the current brief, so it can't be removed from history." }).mockResolvedValueOnce(removed);
    mount("x2", { onRemove });
    fireEvent.click(removeButton()!);
    const dialog = await screen.findByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Remove from history" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("can't be removed from history");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await click(within(dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onRemove).toHaveBeenCalledTimes(2);
  });

  const selector = () => screen.getByRole("button", { name: /^version/i });
  const confirmInDialog = async () => click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from history" }));

  it("after a successful removal focus returns to the version selector (the dialog was opened without focusing the opener, so the dialog's own restoration falls back to <body>)", async () => {
    mount("x2");
    fireEvent.click(removeButton()!);
    await confirmInDialog();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(selector()).toHaveFocus());
  });

  it("after a successful removal the STALE opener (still rendered here) does not keep focus: the dialog restores it to the opener first, then the selector takes it", async () => {
    mount("x2");
    removeButton()!.focus();
    fireEvent.click(removeButton()!);
    await confirmInDialog();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(selector()).toHaveFocus());
  });

  it("when the opener has disappeared the dialog's fallback lands on the page landmark, and the selector still takes focus afterwards", async () => {
    const main = document.createElement("main");
    document.body.appendChild(main);
    try {
      const t = mount("x2");
      removeButton()!.focus();
      fireEvent.click(removeButton()!);
      await confirmInDialog();
      t.rerenderWith(BEFORE.filter((x) => x.id !== "x2"), {}); // the removed version's control is gone
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(selector()).toHaveFocus());
    } finally {
      main.remove();
    }
  });

  it("Cancel keeps its own behaviour: focus returns to the opener, never to the selector", async () => {
    mount("x2");
    removeButton()!.focus();
    fireEvent.click(removeButton()!);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(removeButton()).toHaveFocus());
  });
});

describe("an UNRESOLVED removal never claims success or failure", () => {
  async function openAndRemove(o: Parameters<typeof mount>[1]) {
    const t = mount("x2", o);
    fireEvent.click(removeButton()!);
    const dialog = await screen.findByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Remove from history" }));
    return { ...t, dialog };
  }

  it("keeps the dialog open with the approved copy, never says 'Nothing was changed', and offers Check again, Remove from history and Close (not Cancel)", async () => {
    const t = await openAndRemove({ onRemove: vi.fn(async () => unresolved) });
    const alert = await within(t.dialog).findByRole("alert");
    expect(alert).toHaveTextContent("We couldn't confirm whether this version was removed. The request may still complete. Check again or retry safely.");
    expect(t.dialog.textContent).not.toMatch(/nothing was changed/i);
    expect(within(t.dialog).getByRole("button", { name: "Check again" })).toBeEnabled();
    expect(within(t.dialog).getByRole("button", { name: "Remove from history" })).toBeEnabled();
    expect(within(t.dialog).getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(within(t.dialog).queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("the POST response is lost while the server-side removal is still pending: Check again first still sees the version, then (after the removal commits later) observes the removal and closes", async () => {
    // deterministic timeline: reads are answered by a script controlled by the test
    const checks: Array<RemoveFromHistoryResult> = [unresolved, removed];
    const onCheckRemoval = vi.fn(async () => checks.shift()!);
    const t = await openAndRemove({ onRemove: vi.fn(async () => unresolved), onCheckRemoval });
    await within(t.dialog).findByRole("alert");
    await click(within(t.dialog).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(onCheckRemoval).toHaveBeenCalledTimes(1));
    expect(await within(t.dialog).findByRole("alert")).toHaveTextContent("We couldn't confirm"); // still unresolved: the later commit has not happened yet
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await click(within(t.dialog).getByRole("button", { name: "Check again" })); // the queued removal has now committed
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(t.onRemove).toHaveBeenCalledTimes(1); // Check again never sends a second removal
    expect(onCheckRemoval).toHaveBeenCalledWith("x2");
  });

  it("explicit retry targets the SAME immutable id and may resolve as removed (the server's already_hidden replay)", async () => {
    const onRemove = vi.fn().mockResolvedValueOnce(unresolved).mockResolvedValueOnce(removed);
    const t = await openAndRemove({ onRemove });
    await within(t.dialog).findByRole("alert");
    await click(within(t.dialog).getByRole("button", { name: "Remove from history" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onRemove.mock.calls).toEqual([["x2"], ["x2"]]);
  });

  it("Close just closes: no request, no selection change, no claim that anything was cancelled", async () => {
    const t = await openAndRemove({ onRemove: vi.fn(async () => unresolved) });
    await within(t.dialog).findByRole("alert");
    fireEvent.click(within(t.dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(t.onRemove).toHaveBeenCalledTimes(1);
    expect(t.onCheckRemoval).not.toHaveBeenCalled();
    expect(t.onSelect).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/cancel+ed/i);
  });

  it("the status check and the retry cannot run at the same time (duplicate prevention), and dismissal is blocked while either is pending", async () => {
    let finish!: (r: RemoveFromHistoryResult) => void;
    const onCheckRemoval = vi.fn(() => new Promise<RemoveFromHistoryResult>((r) => (finish = r)));
    const t = await openAndRemove({ onRemove: vi.fn(async () => unresolved), onCheckRemoval });
    await within(t.dialog).findByRole("alert");
    const check = within(t.dialog).getByRole("button", { name: "Check again" });
    fireEvent.click(check);
    fireEvent.click(check);
    expect(onCheckRemoval).toHaveBeenCalledTimes(1);
    expect(within(t.dialog).getByRole("button", { name: "Checking..." })).toBeDisabled();
    expect(within(t.dialog).getByRole("button", { name: "Remove from history" })).toBeDisabled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await act(async () => finish(unresolved));
    expect(within(t.dialog).getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("no optimistic renumbering: while the outcome is unresolved the selector still shows the server's current numbers", async () => {
    const t = await openAndRemove({ onRemove: vi.fn(async () => unresolved) });
    await within(t.dialog).findByRole("alert");
    fireEvent.click(within(t.dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: /^version/i })).toHaveTextContent("2"); // x2 is still Version 2
  });
});

describe("only server display numbers are ever shown", () => {
  it("after a removal the selector, the trigger and the explanatory text use 1..n and never the persisted numbers", () => {
    mount("s3", { versions: AFTER_REMOVAL });
    expect(screen.getByRole("button", { name: /^version/i })).toHaveTextContent("2");
    fireEvent.click(screen.getByRole("button", { name: /^version/i }));
    const options = within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent ?? "");
    expect(options[0]).toContain("Version 3"); // the confirmed one: persisted 4
    expect(options.some((t) => t.includes("Version 4"))).toBe(false); // persisted 4 is never shown
    expect(options.map((t) => /Version (\d)/.exec(t)?.[1])).toEqual(["3", "2", "1"]);
  });

  it("the draft/confirmed explanation names the confirmed version by its display number", () => {
    const withDraft = [v("d5", 5, 4, "active_draft", "in_review"), v("c4", 4, 3, "current_confirmed"), v("s1", 1, 1, "superseded", "stale")];
    mount("d5", { versions: withDraft, over: { activeDraftId: "d5" } });
    expect(screen.getByText(/Version 3 stays the confirmed brief/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View confirmed version 3" })).toBeInTheDocument();
  });
});

describe("older pages are merged only when they provably belong to the same history snapshot", () => {
  // First page: Version 4 (confirmed) and Version 3, cursor at persisted 3. Older page: Version 2 and Version 1.
  const FIRST = [v("c4", 4, 4, "current_confirmed"), v("s3", 3, 3, "superseded", "stale")];
  const firstOver = { nextBefore: 3, truncated: true, nextDraftDisplayNumber: 5 } as Partial<CanonicalBriefVersionsResponse>;
  const older = (rows: V[], over: Partial<CanonicalBriefVersionsResponse> = {}) => json({ history: history(rows, { currentConfirmedId: null, truncated: false, nextBefore: null, nextDraftDisplayNumber: 5, ...over }) });
  const GOOD = [v("x2", 2, 2, "discarded_draft", "stale", at), v("s1", 1, 1, "superseded", "stale")];
  const optionCount = () => {
    fireEvent.click(screen.getByRole("button", { name: /^version/i }));
    const n = within(screen.getByRole("listbox")).getAllByRole("option").length;
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    return n;
  };

  it("a consistent page (same token and count, contiguous ranks, advancing cursor) is merged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => older(GOOD)));
    mount("c4", { versions: FIRST, over: firstOver });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load older versions" })).toBeNull());
    expect(optionCount()).toBe(4);
  });

  it.each([
    ["a different history token (a removal happened between the requests)", () => older(GOOD, { historyToken: "tok-2" })],
    ["a different visible count with an UNCHANGED-looking page", () => older(GOOD, { nextDraftDisplayNumber: 4 })],
    ["shifted ranks (the page starts at 1 after the first page's 3)", () => older([v("x2", 2, 1, "discarded_draft", "stale", at)])],
    ["a duplicate of an id that is already shown", () => older([v("s3", 3, 2, "superseded", "stale"), v("s1", 1, 1, "superseded", "stale")])],
    ["a row that is not older than the cursor", () => older([v("z", 9, 2, "superseded", "stale"), v("s1", 1, 1, "superseded", "stale")])],
    ["an invalid cursor progression", () => older(GOOD, { truncated: true, nextBefore: 99 })],
    ["a history that ends above Version 1", () => older([v("x2", 2, 2, "discarded_draft", "stale", at)])],
  ])("%s is DISCARDED, never merged, and asks for an authoritative refresh", async (_name, make) => {
    vi.stubGlobal("fetch", vi.fn(async () => make()));
    const onHistoryInconsistent = vi.fn();
    mount("c4", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(onHistoryInconsistent).toHaveBeenCalledTimes(1));
    expect(optionCount()).toBe(2); // nothing from the rejected page is shown
    expect(screen.getByRole("button", { name: "Load older versions" })).toBeInTheDocument();
  });

  it("repeated inconsistency stops (no unbounded refresh loop) and tells the user", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => older(GOOD, { historyToken: "tok-2" })));
    const onHistoryInconsistent = vi.fn();
    mount("c4", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(onHistoryInconsistent).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    expect(await screen.findByText("The version history changed while loading. Try again in a moment.")).toBeInTheDocument();
    expect(onHistoryInconsistent).toHaveBeenCalledTimes(1);
  });

  it("a loaded older page is dropped when the first page changes (new token), and the next click starts from the new history", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (calls.push(String(input)), older(GOOD))));
    const t = mount("c4", { versions: FIRST, over: firstOver });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(optionCount()).toBe(4));
    expect(calls[0]).toMatch(/canonical-brief\/versions\?before=3$/);
    // another tab removed Version 2: the first page now has a new token, new numbers and a new cursor
    t.rerenderWith([v("c4", 4, 3, "current_confirmed"), v("s3", 3, 2, "superseded", "stale")], { nextBefore: 3, truncated: true, historyToken: "tok-2", nextDraftDisplayNumber: 4 });
    expect(optionCount()).toBe(2); // the old extra page is not merged into the new history
  });

  it("a page response that arrives AFTER the history changed is discarded without a refresh request", async () => {
    let release!: () => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (release = () => r(older(GOOD))))));
    const onHistoryInconsistent = vi.fn();
    const t = mount("c4", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(release).toBeTypeOf("function"));
    t.rerenderWith([v("c4", 4, 3, "current_confirmed"), v("s3", 3, 2, "superseded", "stale")], { nextBefore: 3, truncated: true, historyToken: "tok-2", nextDraftDisplayNumber: 4 });
    await act(async () => release());
    expect(optionCount()).toBe(2);
    expect(onHistoryInconsistent).not.toHaveBeenCalled(); // a superseded request is simply ignored
  });

  it("several successive history changes: each new first page starts clean", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => older(GOOD)));
    const t = mount("c4", { versions: FIRST, over: firstOver });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(optionCount()).toBe(4));
    for (const tok of ["tok-2", "tok-3", "tok-4"]) {
      t.rerenderWith(FIRST, { ...firstOver, historyToken: tok });
      expect(optionCount()).toBe(2);
    }
  });
});

describe("recovering a viewed historical version that sits on an older page", () => {
  const pageFor = (before: number) => json({ history: history([v(`p${before - 1}`, before - 1, before - 1, "superseded", "stale")], { currentConfirmedId: null, truncated: before - 1 > 1, nextBefore: before - 1 > 1 ? before - 1 : null, nextDraftDisplayNumber: 101 }) });
  const first = [v("c100", 100, 100, "current_confirmed")];
  const over = { nextBefore: 100, truncated: true, nextDraftDisplayNumber: 101 } as Partial<CanonicalBriefVersionsResponse>;
  const beforeOf = (input: RequestInfo | URL) => Number(/before=(\d+)/.exec(String(input))![1]);

  it("the CURRENT brief is never searched for in older pages", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => pageFor(beforeOf(input)));
    vi.stubGlobal("fetch", fetchSpy);
    mount("not-in-first-page", { versions: first, over, recoverDisplayed: false });
    await act(async () => undefined);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a historical version is found by loading pages (bounded at 40 requests)", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => pageFor(beforeOf(input)));
    vi.stubGlobal("fetch", fetchSpy);
    mount("p95", { versions: first, over, recoverDisplayed: true });
    await waitFor(() => expect(screen.getByRole("button", { name: /^version/i })).toHaveTextContent("95"));
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it("exhausting the 40-page bound says the version was not located; it never claims a removal and never reports it as missing", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => pageFor(beforeOf(input)));
    vi.stubGlobal("fetch", fetchSpy);
    const onDisplayedMissing = vi.fn();
    mount("p5", { versions: first, over, recoverDisplayed: true, onDisplayedMissing });
    expect(await screen.findByText(/couldn't find this version in the loaded history/i, undefined, { timeout: 8000 })).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(40);
    expect(onDisplayedMissing).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/removed/i);
  });

  it("when the COMPLETE visible history lacks the viewed version the panel is told exactly once (it then asks the server; it does not assume a removal)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ history: history([v("s1", 1, 1, "superseded", "stale")], { currentConfirmedId: null, truncated: false, nextBefore: null, nextDraftDisplayNumber: 3 }) })));
    const onDisplayedMissing = vi.fn();
    const t = mount("gone", { versions: [v("c2", 2, 2, "current_confirmed")], over: { nextBefore: 2, truncated: true, nextDraftDisplayNumber: 3, currentConfirmedId: "c2" }, recoverDisplayed: true, onDisplayedMissing });
    await waitFor(() => expect(onDisplayedMissing).toHaveBeenCalledTimes(1));
    t.rerenderWith([v("c2", 2, 2, "current_confirmed")], { nextBefore: 2, truncated: true, currentConfirmedId: "c2", nextDraftDisplayNumber: 3 });
    expect(onDisplayedMissing).toHaveBeenCalledTimes(1);
  });
});

describe("pinned (supplemental) rows and the natural page sequence (R5.FIX5.F, D3)", () => {
  // 6 visible versions. The CONFIRMED version is Version 2 - older than the first page's natural window - so the server pins it into the first page.
  const natural = [v("s6", 6, 6, "superseded", "stale", null, true), v("s5", 5, 5, "superseded", "stale", null, true)];
  const pinnedConfirmed = v("c2", 2, 2, "current_confirmed", "approved", null, false);
  const FIRST = [...natural, pinnedConfirmed];
  const firstOver = { currentConfirmedId: "c2", nextBefore: 5, truncated: true, nextDraftDisplayNumber: 7, supplementalVersionIds: ["c2"] } as Partial<CanonicalBriefVersionsResponse>;
  const olderPage = (rows: V[], over: Partial<CanonicalBriefVersionsResponse> = {}) => json({ history: history(rows, { currentConfirmedId: "c2", truncated: false, nextBefore: null, nextDraftDisplayNumber: 7, supplementalVersionIds: [], ...over }) });
  /**
   * The selector is GROUPED by authoritative role (Current: confirmed + active draft; History: discarded + superseded), whatever the numbers are. Natural (descending) ORDER is a property of
   * the merged data and is asserted within the History group and in historyPaging.test.ts; the presentation order is Current first. Every shown number appears exactly once.
   */
  const groups = () => {
    fireEvent.click(screen.getByRole("button", { name: /^version/i }));
    const list = screen.getByRole("listbox");
    const read = (label: string) => within(within(list).getByRole("group", { name: label })).getAllByRole("option").map((o) => /Version (\d+)/.exec(o.textContent ?? "")?.[1]);
    const out = { names: within(list).getAllByRole("group").map((g) => g.getAttribute("aria-label")), current: read("Current"), history: read("History") };
    expect(new Set([...out.current, ...out.history]).size).toBe(within(list).getAllByRole("option").length); // each version exactly once
    fireEvent.keyDown(list, { key: "Escape" });
    return out;
  };

  it("the pinned row reappears at its natural position: pagination completes with no duplicate, no missing rank, no inconsistency report; Current above History, History descending", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (calls.push(String(input)), olderPage([v("s4", 4, 4, "superseded", "stale", null, true), v("s3", 3, 3, "superseded", "stale", null, true), v("c2", 2, 2, "current_confirmed", "approved", null, false), v("s1", 1, 1, "superseded", "stale", null, true)]))));
    const onHistoryInconsistent = vi.fn();
    mount("c2", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    expect(groups()).toEqual({ names: ["Current", "History"], current: ["2"], history: ["6", "5"] }); // the pinned confirmed row is on the first page, shown in Current
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load older versions" })).toBeNull());
    expect(onHistoryInconsistent).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/versions\?before=5$/); // the cursor is the last NATURAL row, not the pinned one
    expect(groups()).toEqual({ names: ["Current", "History"], current: ["2"], history: ["6", "5", "4", "3", "1"] }); // deduplicated; History keeps the natural descending order; the pinned row appears once
  });

  it("several supplemental rows (confirmed and active draft) are all deduplicated at their natural positions", async () => {
    const draft = v("d3", 3, 3, "active_draft", "in_review", null, false);
    const first = [...natural, draft, pinnedConfirmed];
    vi.stubGlobal("fetch", vi.fn(async () => olderPage([v("s4", 4, 4, "superseded", "stale", null, true), v("d3", 3, 3, "active_draft", "in_review", null, false), v("c2", 2, 2, "current_confirmed", "approved", null, false), v("s1", 1, 1, "superseded", "stale", null, true)])));
    const onHistoryInconsistent = vi.fn();
    mount("c2", { versions: first, over: { ...firstOver, activeDraftId: "d3", supplementalVersionIds: ["d3", "c2"] }, onHistoryInconsistent });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load older versions" })).toBeNull());
    expect(onHistoryInconsistent).not.toHaveBeenCalled();
    expect(groups()).toEqual({ names: ["Current", "History"], current: ["3", "2"], history: ["6", "5", "4", "1"] }); // both pinned rows once, in Current; History descending
  });

  it("a repeated row whose metadata CONFLICTS with the pinned one is rejected (never merged) and the history is refreshed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => olderPage([v("s4", 4, 4, "superseded", "stale", null, true), v("s3", 3, 3, "superseded", "stale", null, true), v("c2", 2, 2, "superseded", "stale", null, true), v("s1", 1, 1, "superseded", "stale", null, true)])));
    const onHistoryInconsistent = vi.fn();
    mount("c2", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(onHistoryInconsistent).toHaveBeenCalledTimes(1));
    expect(groups()).toEqual({ names: ["Current", "History"], current: ["2"], history: ["6", "5"] }); // nothing from the rejected page was merged
  });

  it("a duplicate of a NATURAL row, or of a row inside the incoming page, is still rejected", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => olderPage([v("s5", 5, 4, "superseded", "stale", null, true), v("s3", 3, 3, "superseded", "stale", null, true), v("c2", 2, 2, "current_confirmed", "approved", null, false), v("s1", 1, 1, "superseded", "stale", null, true)])));
    const onHistoryInconsistent = vi.fn();
    mount("c2", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(onHistoryInconsistent).toHaveBeenCalledTimes(1));
  });

  it("a concurrent removal (or archive change) between the requests changes the token: the older page is dropped, and a late older-page response is ignored", async () => {
    let release!: () => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (release = () => r(olderPage([v("s4", 4, 4, "superseded", "stale", null, true), v("s3", 3, 3, "superseded", "stale", null, true), v("c2", 2, 2, "current_confirmed", "approved", null, false), v("s1", 1, 1, "superseded", "stale", null, true)]))))));
    const onHistoryInconsistent = vi.fn();
    const t = mount("c2", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
    await waitFor(() => expect(release).toBeTypeOf("function"));
    // the course was archived elsewhere: the token (which includes the archived flag) and every canRemoveFromHistory flag change
    t.rerenderWith(FIRST, { ...firstOver, historyToken: "tok-archived" });
    await act(async () => release());
    expect(groups()).toEqual({ names: ["Current", "History"], current: ["2"], history: ["6", "5"] }); // nothing from the rejected page was merged
    expect(onHistoryInconsistent).not.toHaveBeenCalled();
  });
});

describe("the inconsistency budget (R5.FIX5.F, D5)", () => {
  const FIRST = [v("c4", 4, 4, "current_confirmed"), v("s3", 3, 3, "superseded", "stale")];
  const firstOver = { nextBefore: 3, truncated: true, nextDraftDisplayNumber: 5 } as Partial<CanonicalBriefVersionsResponse>;
  const GOOD = (token: string) => json({ history: history([v("x2", 2, 2, "discarded_draft", "stale", at), v("s1", 1, 1, "superseded", "stale")], { currentConfirmedId: null, truncated: false, nextBefore: null, nextDraftDisplayNumber: 5, historyToken: token }) });
  const BAD = () => json({ history: history([v("x2", 2, 2, "discarded_draft", "stale", at), v("s1", 1, 1, "superseded", "stale")], { currentConfirmedId: null, truncated: false, nextBefore: null, nextDraftDisplayNumber: 5, historyToken: "other" }) });
  const load = () => fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));

  it("repeated inconsistencies exhaust the automatic budget (one refresh), and an EXPLICIT click then starts a new episode with its own refresh", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => BAD()));
    const onHistoryInconsistent = vi.fn();
    mount("c4", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    load();
    await waitFor(() => expect(onHistoryInconsistent).toHaveBeenCalledTimes(1));
    load();
    expect(await screen.findByText("The version history changed while loading. Try again in a moment.")).toBeInTheDocument();
    expect(onHistoryInconsistent).toHaveBeenCalledTimes(1); // the budget is spent: no refresh loop
    load(); // the user explicitly tries again: a new episode
    await waitFor(() => expect(onHistoryInconsistent).toHaveBeenCalledTimes(2));
  });

  it("a verified successful merge resets the budget: a later INDEPENDENT inconsistency is again answered with a refresh, not an error", async () => {
    const fetchMock = vi.fn(async () => BAD());
    vi.stubGlobal("fetch", fetchMock);
    const onHistoryInconsistent = vi.fn();
    const t = mount("c4", { versions: FIRST, over: firstOver, onHistoryInconsistent });
    load();
    await waitFor(() => expect(onHistoryInconsistent).toHaveBeenCalledTimes(1));
    // the refresh produced a new first page (new token) and this time the older page is consistent
    fetchMock.mockImplementation(async () => GOOD("tok-2"));
    t.rerenderWith(FIRST, { ...firstOver, historyToken: "tok-2" });
    load();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load older versions" })).toBeNull());
    // later the history changes again and the next older page is inconsistent: a NEW episode
    t.rerenderWith(FIRST, { ...firstOver, historyToken: "tok-3" });
    fetchMock.mockImplementation(async () => BAD());
    load();
    await waitFor(() => expect(onHistoryInconsistent).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("The version history changed while loading. Try again in a moment.")).toBeNull();
  });
});
