import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CanonicalBriefVersionsResponse } from "@ai-course-builder/shared";
import { BriefVersionBar } from "./BriefVersionBar";
import { BriefVision } from "./BriefVision";
import { installVisibleListboxTriggerGeometry } from "../../../../tests/popupGeometry";

/** UX-3C.5CD.R5.FIX2 U1/U2. PREPARED, NOT RUN by the implementer. Version management reads persisted roles (never numbers), is keyboard-operable, and historical versions are read-only. */
type V = CanonicalBriefVersionsResponse["versions"][number];
const at = "2026-01-01T00:00:00.000Z";
const v = (id: string, version: number, role: V["role"], status = "approved", discardedAt: string | null = null): V =>
  ({ id, version, displayNumber: version, canRemoveFromHistory: false, status, role, revision: 1, basisBriefVersionId: "b", createdAt: at, confirmedAt: role === "current_confirmed" ? at : null, discardedAt, seedSource: null, hasUnresolvedConflict: false }) as V;
// Numbers deliberately do NOT follow the roles: version 2 is the confirmed one, 5 is a draft, 3 was discarded, 1 is superseded.
const history = (over: Partial<CanonicalBriefVersionsResponse> = {}): CanonicalBriefVersionsResponse =>
  ({
    currentConfirmedId: "c2",
    activeDraftId: "d5",
    latestId: "d5",
    truncated: false,
    nextBefore: null,
    nextDraftDisplayNumber: 6,
    historyToken: "tok-1",
    supplementalVersionIds: [],
    versions: [v("d5", 5, "active_draft", "in_review"), v("c2", 2, "current_confirmed"), v("x3", 3, "discarded_draft", "stale", at), v("s1", 1, "superseded")],
    capabilities: { aiOutcomes: { available: false } },
    ...over,
  }) as unknown as CanonicalBriefVersionsResponse;

function setup(displayedId: string, over: Partial<Parameters<typeof BriefVersionBar>[0]> = {}) {
  const onSelect = vi.fn();
  render(<BriefVersionBar courseId="course-1" history={history()} displayedId={displayedId} onSelect={onSelect} canDiscard discardPending={false} discardError={null} onDiscard={vi.fn()} {...over} />);
  return onSelect;
}
const open = () => fireEvent.click(screen.getByRole("button", { name: /^version/i, expanded: false }));

installVisibleListboxTriggerGeometry(); // jsdom has no layout: give the version selector's trigger a visible rectangle (restored after every test)

describe("version switcher", () => {
  it("is a labelled listbox button that opens a grouped list: Current (confirmed, draft) before History (discarded, superseded), by role not number", () => {
    setup("d5");
    const trigger = screen.getByRole("button", { name: /^version/i });
    expect(trigger).toHaveAttribute("aria-haspopup", "listbox");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    open();
    const list = screen.getByRole("listbox");
    const groups = within(list).getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["Current", "History"]);
    expect(within(groups[0]!).getAllByRole("option").map((o) => o.textContent)).toEqual([expect.stringContaining("Version 5"), expect.stringContaining("Version 2")]);
    const history = within(groups[1]!).getAllByRole("option");
    expect(history.map((o) => o.textContent)).toEqual([expect.stringContaining("Discarded draft"), expect.stringContaining("Superseded")]);
    expect(within(list).getByRole("option", { selected: true })).toHaveTextContent("Version 5");
  });

  it("keyboard: ArrowDown moves, Enter chooses, Escape closes and returns focus to the button", () => {
    const onSelect = setup("d5");
    open();
    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(list.getAttribute("aria-activedescendant")).toMatch(/opt-x3$/);
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("x3");
    expect(screen.queryByRole("listbox")).toBeNull();

    open();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("button", { name: /^version/i })).toHaveFocus();
  });

  it("choosing the version already shown selects nothing", () => {
    const onSelect = setup("d5");
    open();
    fireEvent.click(screen.getByRole("option", { selected: true }));
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("current versus historical presentation", () => {
  it("the active draft says it is a draft, keeps the confirmed version one click away and offers Discard", () => {
    const onSelect = setup("d5");
    expect(screen.getByText("In review")).toBeInTheDocument();
    expect(screen.getByText(/stays the confirmed brief/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Discard draft" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /view confirmed version 2/i }));
    expect(onSelect).toHaveBeenCalledWith("c2");
  });

  it("a discarded draft is labelled Discarded draft (never Out of date), marked read-only, with a clear way back and no discard/edit action", () => {
    const onSelect = setup("x3", { canDiscard: false });
    // The status is stated ONCE, by the switcher button that names the displayed version; no second badge repeats it.
    const trigger = screen.getByRole("button", { name: /^version/i });
    expect(within(trigger).getByText("Discarded draft")).toBeInTheDocument();
    expect(screen.getAllByText("Discarded draft")).toHaveLength(1);
    expect(trigger).toHaveAccessibleName(/version\s*3.*discarded draft/i);
    expect(screen.queryByText("Out of date")).toBeNull();
    expect(screen.getByText("Read-only")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /discard draft/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /back to the confirmed brief/i }));
    expect(onSelect).toHaveBeenCalledWith("c2");
  });

  it("a superseded version is read-only with the same way back; the confirmed brief offers the waiting draft", () => {
    setup("s1");
    const trigger = screen.getByRole("button", { name: /^version/i });
    expect(within(trigger).getByText("Superseded")).toBeInTheDocument();
    expect(screen.getAllByText("Superseded")).toHaveLength(1);
    expect(trigger).toHaveAccessibleName(/version\s*1.*superseded/i);
    expect(screen.getByText("Read-only")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /back to the confirmed brief/i })).toBeInTheDocument();
  });

  it("the confirmed brief is not read-only history and points to the draft", () => {
    const onSelect = setup("c2");
    expect(screen.queryByText("Read-only")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open the draft" }));
    expect(onSelect).toHaveBeenCalledWith("d5");
  });

  it("older history is paged in on request, never hidden", () => {
    setup("c2", { history: history({ nextBefore: 1, truncated: true }) });
    expect(screen.getByRole("button", { name: "Load older versions" })).toBeEnabled();
  });
});

describe("historical heading emphasis", () => {
  const vision = { title: "Course title", description: null, language: "English", length: null, expertiseLevel: null };
  it("discarded and superseded versions render a secondary heading; current ones primary", () => {
    const { container, rerender } = render(<BriefVision vision={vision} version={3} status="stale" discardedAt={at} role="discarded_draft" />);
    expect(container.querySelector("section")).toHaveAttribute("data-version-emphasis", "secondary");
    rerender(<BriefVision vision={vision} version={2} status="approved" role="current_confirmed" />);
    expect(container.querySelector("section")).toHaveAttribute("data-version-emphasis", "primary");
  });
});
