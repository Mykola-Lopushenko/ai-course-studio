import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalBriefFreshnessKey } from "@/hooks/useCanonicalBriefFreshness";
import { freshnessFixture } from "../../../tests/studioHelpers";
import { CanonicalBriefPanel } from "./CanonicalBriefPanel";

/** UX-3C.5A.6: the Brief panel's advisory freshness notice. One render per test; the fetch stub is the only network. */

const now = new Date().toISOString();
const brief = (overrides: Record<string, unknown> = {}) => ({
  id: "brief-1",
  courseId: "course-1",
  version: 1,
  basisBriefVersionId: "intake-1",
  contentJson: {},
  aiAnalysisJson: [{ key: "rec-1", kind: "recommendation", summary: "Narrow the audience", suggestedValueJson: {} }],
  status: "in_review",
  confirmedAt: null,
  createdAt: now,
  recommendationDecisions: [
    { id: "dec-1", canonicalBriefVersionId: "brief-1", recommendationKey: "rec-1", action: "pending", editedValueJson: null, decidedAt: null, createdAt: now },
  ],
  clarificationQuestions: [],
  ...overrides,
});
const BRIEF_CONTENT = /narrow the audience/i;

type Freshness = ReturnType<typeof freshnessFixture> | "error" | "malformed";
interface Stub {
  calls: Array<{ url: string; method: string }>;
  freshness: { current: Freshness };
  brief: { current: unknown };
}
function stub(options: { brief?: unknown; freshness?: Freshness }): Stub {
  const state: Stub = { calls: [], freshness: { current: options.freshness ?? freshnessFixture("FRESH") }, brief: { current: options.brief === undefined ? brief() : options.brief } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      state.calls.push({ url, method });
      const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
      if (url.includes("/canonical-brief/current")) return reply({ canonicalBrief: state.brief.current });
      if (url.includes("/quotes") && method === "POST") {
        return reply({ quote: { id: "quote-1", workspaceId: "w1", courseId: "course-1", stage: "brief_analysis", estimatedCredits: 1, costDriversJson: {}, expiresAt: new Date(Date.now() + 600_000).toISOString(), createdAt: now } }, 201);
      }
      if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
        return reply({ job: { id: "job-1", courseId: "course-1", userId: "u1", stage: "brief_analysis", status: "queued", quoteId: "quote-1", idempotencyKey: "k1", attempt: 1, errorCode: null, errorMessage: null, startedAt: null, completedAt: null, createdAt: now } }, 201);
      }
      if (url.includes("/generation/jobs/job-1")) {
        return reply({ job: { id: "job-1", courseId: "course-1", userId: "u1", stage: "brief_analysis", status: "queued", quoteId: "quote-1", idempotencyKey: "k1", attempt: 1, errorCode: null, errorMessage: null, startedAt: null, completedAt: null, createdAt: now } });
      }
      if (url.includes("/canonical-brief/freshness")) {
        const current = state.freshness.current;
        if (current === "error") return reply({ error: { message: "boom" } }, 500);
        if (current === "malformed") return reply({ freshness: { status: "FRESH" } });
        return reply({ freshness: current });
      }
      return reply({});
    }),
  );
  return state;
}

function mount(props: { archived?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CanonicalBriefPanel courseId="course-1" {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, ...utils };
}

const notice = () => screen.queryByTestId("brief-freshness");
const noWrites = (state: Stub) => expect(state.calls.filter((call) => call.method !== "GET")).toEqual([]);

afterEach(() => vi.unstubAllGlobals());

describe("CanonicalBriefPanel - advisory freshness", () => {
  it("shows no notice for a FRESH Brief", async () => {
    const state = stub({});
    mount();
    await screen.findByText(BRIEF_CONTENT);
    await waitFor(() => expect(state.calls.some((call) => call.url.includes("/freshness"))).toBe(true));
    expect(notice()).toBeNull();
  });

  it("explains STALE + INTAKE_OUTDATED, keeps the content, and points to the existing Re-run action without starting it", async () => {
    const state = stub({ freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    mount();
    await screen.findByText(BRIEF_CONTENT);
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveTextContent("Course details changed after this Brief was analyzed");
    expect(shown).toHaveTextContent("Re-run the analysis if you want it to reflect the changes");
    expect(screen.getByRole("button", { name: /re-run analysis/i })).not.toBeDisabled();
    noWrites(state);
  });

  it("explains INTAKE_DIVERGED as a reconciliation need and links to the course details, not to a re-run", async () => {
    stub({ freshness: freshnessFixture("STALE", ["INTAKE_DIVERGED"]) });
    mount();
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveTextContent("Course details need reconciliation");
    expect(shown).toHaveTextContent(/re-running the analysis alone does not resolve/i);
    expect(screen.getByRole("link", { name: "Review course details" })).toHaveAttribute("href", "/app/courses/course-1/intake");
  });

  it("offers no editing action for an archived course but keeps the explanation and the Brief readable", async () => {
    stub({ freshness: freshnessFixture("STALE", ["INTAKE_DIVERGED"]) });
    mount({ archived: true });
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveTextContent(/archived/i);
    expect(screen.queryByRole("link", { name: "Review course details" })).toBeNull();
    expect(screen.getByText(BRIEF_CONTENT)).toBeInTheDocument();
  });

  it("shows UPDATING as informational and does not call the Brief finished", async () => {
    stub({ freshness: freshnessFixture("UPDATING", ["ANALYSIS_ACTIVE", "PUBLICATION_PENDING"]) });
    mount();
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveAttribute("data-status", "UPDATING");
    expect(shown).toHaveTextContent("Brief is being updated");
    expect(shown).not.toHaveTextContent(/complete|confirmed/i);
  });

  it("shows a pending draft as a draft", async () => {
    stub({ freshness: freshnessFixture("STALE", ["DRAFT_PENDING"]) });
    mount();
    expect(await screen.findByTestId("brief-freshness")).toHaveTextContent("A newer Brief draft is waiting");
  });

  it("shows UNKNOWN as unverifiable, not as stale", async () => {
    stub({ freshness: freshnessFixture("UNKNOWN", ["INTAKE_UNREADABLE"]) });
    mount();
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveAttribute("data-status", "UNKNOWN");
    expect(shown).toHaveTextContent("can't be verified");
    expect(shown).not.toHaveTextContent(/needs review|outdated/i);
  });

  it("keeps the no-Brief experience for NOT_AVAILABLE", async () => {
    stub({ brief: null, freshness: freshnessFixture("NOT_AVAILABLE", ["NO_CANONICAL"]) });
    mount();
    expect(await screen.findByRole("heading", { level: 2, name: "Start your course brief" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /start brief analysis/i })).toBeInTheDocument();
    expect(notice()).toBeNull();
  });

  it.each(["error", "malformed"] as const)("a %s freshness answer is 'unavailable' - never fresh - and the Brief and its actions stay usable", async (answer) => {
    const state = stub({ freshness: answer });
    mount();
    await screen.findByText(BRIEF_CONTENT);
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveTextContent("couldn't check whether the Brief is up to date");
    expect(screen.getByRole("button", { name: /re-run analysis/i })).toBeEnabled();
    expect(screen.queryByText("Could not load the canonical brief.")).toBeNull();
    noWrites(state);
  });

  it("does not present a cached answer as newly verified when its refresh fails", async () => {
    const state = stub({ freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    const { client } = mount();
    expect(await screen.findByTestId("brief-freshness")).not.toHaveTextContent("the latest check failed");
    state.freshness.current = "error";
    await client.invalidateQueries({ queryKey: canonicalBriefFreshnessKey("course-1") });
    await waitFor(() => expect(screen.getByTestId("brief-freshness")).toHaveTextContent("the latest check failed"));
    expect(screen.getByTestId("brief-freshness")).toHaveTextContent("Course details changed after this Brief was analyzed");
    expect(screen.getByText(BRIEF_CONTENT)).toBeInTheDocument();
  });

  it("never starts analysis or any write on its own, whatever the state", async () => {
    const state = stub({ freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    mount();
    await screen.findByTestId("brief-freshness");
    noWrites(state);
    expect(state.calls.some((call) => /generation|quotes|billing/.test(call.url))).toBe(false);
  });
});

/**
 * UX-3C.5A.6 FIX2: the existing Re-run is offered for a CONFIRMED Brief only for the verified outdated-intake recovery case. Everything else stays read-only.
 * One render per test. A Brief that is not yet approved keeps its Re-run exactly as before (covered by CanonicalBriefPanel.test.tsx).
 */
describe.each([
  ["approved", "Confirmed"],
  ["waived", "Waived"],
] as const)("CanonicalBriefPanel - confirmed Brief recovery (%s)", (status, statusLabel) => {
  // APPROVED and WAIVED are both confirmed content: same protections, same recovery rule.
  const approved = () => brief({ status, confirmedAt: now, recommendationDecisions: [], clarificationQuestions: [] });
  const rerun = () => screen.queryByRole("button", { name: /re-run analysis/i });
  /** The freshness answer has been requested AND applied, so "no Re-run" cannot be a pre-load artifact. */
  const settled = async (state: Stub, client: QueryClient) => {
    await waitFor(() => expect(state.calls.some((call) => call.url.includes("/freshness"))).toBe(true));
    await waitFor(() => expect(client.isFetching()).toBe(0));
  };
  const readOnly = () => {
    expect(rerun()).toBeNull();
    expect(screen.queryByRole("button", { name: /^confirm brief$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^accept$/i })).toBeNull();
    expect(screen.queryByRole("heading", { name: "AI review" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  };

  it("offers Re-run for an APPROVED Brief with verified STALE + INTAKE_OUTDATED, says approved content stays available, and starts nothing by itself", async () => {
    const state = stub({ brief: approved(), freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    mount();
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveTextContent("Course details changed after this Brief was analyzed");
    expect(shown).toHaveTextContent("Existing Brief content stays available and unchanged");
    expect(shown).toHaveTextContent("Re-run the analysis");
    expect(await screen.findByRole("button", { name: /re-run analysis/i })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^confirm brief$/i })).toBeNull();
    noWrites(state);
  });

  it("clicking Re-run only requests ONE estimate; the job is created once, by the explicit confirmation, and the confirmed content is not replaced", async () => {
    const state = stub({ brief: approved(), freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    mount();
    const button = await screen.findByRole("button", { name: /re-run analysis/i });
    expect(state.calls.filter((call) => call.method === "POST")).toEqual([]);
    fireEvent.click(button);
    fireEvent.click(button);
    const confirm = await screen.findByRole("button", { name: /confirm and start/i });
    // Before the confirmation: one estimate, no job (nothing is reserved).
    expect(state.calls.filter((call) => call.method === "POST" && call.url.includes("/quotes"))).toHaveLength(1);
    expect(state.calls.filter((call) => call.method === "POST" && call.url.includes("/jobs"))).toHaveLength(0);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(state.calls.filter((call) => call.method === "POST" && call.url.includes("/jobs"))).toHaveLength(1));
    expect(state.calls.filter((call) => call.method === "POST" && call.url.includes("/quotes"))).toHaveLength(1);
    expect(state.calls.some((call) => call.method !== "GET" && /canonical-brief\/.*(confirm|decisions|answers)/.test(call.url))).toBe(false);
    // The confirmed Brief is still what the panel shows while the analysis runs; the control is still there, disabled, and cannot be pressed twice.
    expect(screen.getByText(statusLabel)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /re-run analysis/i })).toBeDisabled();
  });

  it("cancelling the estimate reserves nothing and creates no job", async () => {
    const state = stub({ brief: approved(), freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /re-run analysis/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^cancel$/i }));
    expect(state.calls.filter((call) => call.method === "POST" && call.url.includes("/jobs"))).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /confirm and start/i })).toBeNull();
  });

  it("shows the new IN_REVIEW draft for review once it is the latest version, and confirms nothing by itself", async () => {
    const state = stub({ brief: approved(), freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    const { client } = mount();
    await screen.findByRole("button", { name: /re-run analysis/i });
    // What the backend does when the analysis publishes: a new IN_REVIEW version becomes the latest; the approved one stays current until confirmation.
    state.brief.current = brief({ id: "brief-2", version: 2 });
    state.freshness.current = freshnessFixture("STALE", ["DRAFT_PENDING"]);
    await client.invalidateQueries({ queryKey: ["canonical-brief", "course-1"] });
    expect(await screen.findByRole("button", { name: /^confirm brief$/i })).toBeDisabled();
    expect(screen.getByTestId("brief-freshness")).toHaveTextContent("A newer Brief draft is waiting");
    expect(state.calls.some((call) => call.method !== "GET" && /confirm/.test(call.url))).toBe(false);
  });

  it.each([
    ["a FRESH Brief", freshnessFixture("FRESH")],
    ["INTAKE_DIVERGED", freshnessFixture("STALE", ["INTAKE_DIVERGED"])],
    ["INTAKE_DIVERGED together with INTAKE_OUTDATED", freshnessFixture("STALE", ["INTAKE_DIVERGED", "INTAKE_OUTDATED"])],
    ["UNKNOWN", freshnessFixture("UNKNOWN", ["INTAKE_UNREADABLE"])],
    ["UPDATING", freshnessFixture("UPDATING", ["ANALYSIS_ACTIVE"])],
    ["a pending draft", freshnessFixture("STALE", ["INTAKE_OUTDATED", "DRAFT_PENDING"])],
    ["an active analysis on a STALE answer", freshnessFixture("STALE", ["INTAKE_OUTDATED", "ANALYSIS_ACTIVE"])],
    ["a pending publication on a STALE answer", freshnessFixture("STALE", ["INTAKE_OUTDATED", "PUBLICATION_PENDING"])],
  ])("keeps a confirmed Brief read-only for %s", async (_name, freshness) => {
    const state = stub({ brief: approved(), freshness });
    const { client } = mount();
    await screen.findByText(statusLabel);
    await settled(state, client);
    readOnly();
  });

  it("never starts generation or any write just by rendering confirmed content, whatever freshness says", async () => {
    const state = stub({ brief: approved(), freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    mount();
    await screen.findByRole("button", { name: /re-run analysis/i });
    noWrites(state);
  });

  it("keeps reconciliation first when INTAKE_DIVERGED and INTAKE_OUTDATED are both reported", async () => {
    stub({ brief: approved(), freshness: freshnessFixture("STALE", ["INTAKE_DIVERGED", "INTAKE_OUTDATED"]) });
    mount();
    const shown = await screen.findByTestId("brief-freshness");
    expect(shown).toHaveTextContent("Course details need reconciliation");
    expect(screen.getByRole("link", { name: "Review course details" })).toBeInTheDocument();
    readOnly();
  });

  it("keeps an archived course read-only", async () => {
    const state = stub({ brief: approved(), freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    const { client } = mount({ archived: true });
    await screen.findByTestId("brief-freshness");
    await settled(state, client);
    readOnly();
  });

  it("does not enable Re-run from a cached STALE answer whose latest refresh failed, and offers an explicit 'Check again'", async () => {
    const state = stub({ brief: approved(), freshness: freshnessFixture("STALE", ["INTAKE_OUTDATED"]) });
    const { client } = mount();
    await screen.findByRole("button", { name: /re-run analysis/i });
    state.freshness.current = "error";
    await client.invalidateQueries({ queryKey: canonicalBriefFreshnessKey("course-1") });
    await waitFor(() => expect(screen.getByTestId("brief-freshness")).toHaveTextContent("the latest check failed"));
    readOnly();
    state.freshness.current = freshnessFixture("STALE", ["INTAKE_OUTDATED"]);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("button", { name: /re-run analysis/i })).toBeEnabled();
  });
});
