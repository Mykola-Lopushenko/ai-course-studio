import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrategyPanel } from "./StrategyPanel";

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const now = new Date().toISOString();

function optionFixture(id: string, label: string) {
  return {
    id,
    strategyVersionId: "version-1",
    label,
    generatedContentJson: {
      targetLearner: "Beginners",
      promise: "Ship a course",
      differentiator: "Fast",
      format: "Video",
      duration: "4 weeks",
      depth: "Intro",
    },
    editedContentJson: null,
    createdAt: now,
  };
}

function versionFixture(approvalStatus: string, selectedOptionId: string | null = "opt-1") {
  return {
    id: "version-1",
    courseId: "course-1",
    version: 1,
    canonicalBriefVersionId: "brief-1",
    researchRunId: null,
    approvalStatus,
    selectedOptionId,
    approvedAt: approvalStatus === "approved" ? now : null,
    createdAt: now,
    options: [optionFixture("opt-1", "Option A"), optionFixture("opt-2", "Option B")],
  };
}

describe("StrategyPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not represent a STALE strategy as outline-ready, and offers the waive action", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/strategy-versions")) {
          return { ok: true, status: 200, json: async () => ({ versions: [versionFixture("stale")] }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    renderWithQueryClient(<StrategyPanel courseId="course-1" />);

    // Exact matches: the "stale" status badge and the "Outline-ready" badge
    // both render literal, single-purpose text - unlike a broad /stale/i or
    // /outline-ready/i regex, these don't also match the explanatory
    // "staleness" wording or the "no longer outline-ready" sentence in the
    // warning banner below.
    await waitFor(() => expect(screen.getByText("stale")).toBeInTheDocument());

    expect(screen.queryByText("Outline-ready")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /waive and keep this strategy/i })).toBeInTheDocument();
  });

  it("restores outline-readiness once a STALE strategy is explicitly waived", async () => {
    let waived = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/waive") && method === "POST") {
          waived = true;
          return { ok: true, status: 200, json: async () => ({ version: versionFixture("waived") }) } as Response;
        }
        if (url.includes("/strategy-versions")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ versions: [versionFixture(waived ? "waived" : "stale")] }),
          } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    renderWithQueryClient(<StrategyPanel courseId="course-1" />);

    await waitFor(() => expect(screen.getByRole("button", { name: /waive and keep this strategy/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /waive and keep this strategy/i }));

    // Exact match against the "Outline-ready" badge itself - the STALE
    // warning banner's "no longer outline-ready" sentence (present before
    // the waive even happens) would make a /outline-ready/i regex resolve
    // this waitFor prematurely, on stale-state text, before the mutation's
    // refetch actually lands.
    await waitFor(() => {
      expect(screen.getByText("Outline-ready")).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /waive and keep this strategy/i })).not.toBeInTheDocument();
  });
});


describe("StrategyPanel - job success -> strategy version display (regression)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Same class of bug as ResearchPanel's: a strategy job reaching SUCCEEDED
   * must make the generated StrategyVersion/options actually show up (via
   * onSucceeded invalidating the strategy-versions query), and the panel
   * must never fall back to "No strategy generated yet" in the gap between
   * success and that refetch landing - it should show a finalizing state
   * instead. Also asserts onSucceeded's invalidation fires exactly once for
   * this job, despite the job query's own polling re-renders.
   */
  it("refetches and displays the generated strategy once the job succeeds, without reverting to the empty state, invalidating exactly once", async () => {
    let jobPollCount = 0;
    let versionsCallCount = 0;
    let resolveSecondVersionsCall: ((value: Response) => void) | undefined;
    const secondVersionsCallPromise = new Promise<Response>((resolve) => {
      resolveSecondVersionsCall = resolve;
    });

    const generatedVersion = versionFixture("in_review", null);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/strategy-versions") && method === "GET") {
          versionsCallCount += 1;
          if (versionsCallCount === 1) {
            return { ok: true, status: 200, json: async () => ({ versions: [] }) } as Response;
          }
          // Held open until the test resolves it, so we can observe the
          // gap between "job succeeded" and the refetch actually landing.
          return secondVersionsCallPromise;
        }

        if (url.includes("/quotes") && method === "POST") {
          return {
            ok: true,
            status: 201,
            json: async () => ({
              quote: {
                id: "quote-1",
                workspaceId: "w1",
                courseId: "course-1",
                stage: "strategy",
                estimatedCredits: 1,
                costDriversJson: {},
                expiresAt: now,
                createdAt: now,
              },
            }),
          } as Response;
        }

        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
          return {
            ok: true,
            status: 201,
            json: async () => ({
              job: {
                id: "job-1",
                courseId: "course-1",
                userId: "u1",
                stage: "strategy",
                status: "queued",
                quoteId: "quote-1",
                idempotencyKey: "k1",
                attempt: 1,
                errorCode: null,
                errorMessage: null,
                startedAt: null,
                completedAt: null,
                createdAt: now,
              },
            }),
          } as Response;
        }

        if (url.includes("/generation/jobs/job-1")) {
          jobPollCount += 1;
          const status = jobPollCount < 2 ? "running" : "succeeded";
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: "job-1",
                courseId: "course-1",
                userId: "u1",
                stage: "strategy",
                status,
                quoteId: "quote-1",
                idempotencyKey: "k1",
                attempt: 1,
                errorCode: null,
                errorMessage: null,
                startedAt: now,
                completedAt: status === "succeeded" ? now : null,
                createdAt: now,
              },
            }),
          } as Response;
        }

        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    render(
      <QueryClientProvider client={client}>
        <StrategyPanel courseId="course-1" />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /start strategy generation/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /start strategy generation/i }));

    await waitFor(() => expect(screen.getByText(/queued|running/i)).toBeInTheDocument());

    // Job has succeeded, but the invalidated strategy-versions refetch is
    // still held open - this must show the finalizing state, never the
    // "No strategy generated yet" empty state.
    await waitFor(
      () => expect(screen.getByText(/finalizing your strategy/i)).toBeInTheDocument(),
      { timeout: 4000 },
    );
    expect(screen.queryByText(/no strategy generated yet/i)).not.toBeInTheDocument();

    resolveSecondVersionsCall?.({
      ok: true,
      status: 200,
      json: async () => ({ versions: [generatedVersion] }),
    } as Response);

    await waitFor(() => expect(screen.getByText("Version 1")).toBeInTheDocument());
    expect(screen.queryByText(/finalizing your strategy/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no strategy generated yet/i)).not.toBeInTheDocument();

    const strategyInvalidations = invalidateSpy.mock.calls.filter((call) => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return Array.isArray(arg?.queryKey) && arg.queryKey[0] === "strategy-versions";
    });
    expect(strategyInvalidations).toHaveLength(1);
  });
});

describe("StrategyPanel - readable option presentation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders strategy option fields with humanized labels, full (non-truncated) values, and no raw JSON", async () => {
    const richOption = {
      id: "opt-1",
      strategyVersionId: "version-1",
      label: "Fast-track fundamentals",
      generatedContentJson: {
        depth: "Introductory",
        format: "Short video lessons with hands-on exercises after every module",
        duration: "3-4 hours total",
        targetLearner: "Complete beginners who want a working project fast",
        promise: "Go from zero to a deployed project in under a week",
        differentiator: "Compressed, project-first curriculum with no filler theory",
        pricingHypothesis: "Entry-level pricing to maximize top-of-funnel adoption",
        assumptions: ["Learners have basic computer literacy", "Learners can commit 1 hour/day"],
        risks: ["May feel rushed for learners with zero prior exposure"],
      },
      editedContentJson: null,
      createdAt: now,
    };
    const version = {
      id: "version-1",
      courseId: "course-1",
      version: 1,
      canonicalBriefVersionId: "brief-1",
      researchRunId: null,
      approvalStatus: "in_review",
      selectedOptionId: null,
      approvedAt: null,
      createdAt: now,
      options: [richOption],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/strategy-versions")) {
          return { ok: true, status: 200, json: async () => ({ versions: [version] }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    const { container } = renderWithQueryClient(<StrategyPanel courseId="course-1" />);

    await waitFor(() => expect(screen.getByText("Fast-track fundamentals")).toBeInTheDocument());

    // Humanized labels, not raw schema property names.
    expect(screen.getByText("Target learner")).toBeInTheDocument();
    expect(screen.getByText("Pricing hypothesis")).toBeInTheDocument();
    expect(screen.getByText("Differentiator")).toBeInTheDocument();
    expect(screen.queryByText("targetLearner")).not.toBeInTheDocument();
    expect(screen.queryByText("pricingHypothesis")).not.toBeInTheDocument();

    // Full values present, not truncated/ellipsized.
    expect(
      screen.getByText("Short video lessons with hands-on exercises after every module"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Complete beginners who want a working project fast"),
    ).toBeInTheDocument();

    // Arrays render as list items, not a joined/truncated string.
    expect(screen.getByText("Learners have basic computer literacy")).toBeInTheDocument();
    expect(screen.getByText("Learners can commit 1 hour/day")).toBeInTheDocument();
    expect(screen.getByText("May feel rushed for learners with zero prior exposure")).toBeInTheDocument();

    // No lingering `truncate` class and no raw JSON text dump of the option content.
    expect(container.querySelector(".truncate")).not.toBeInTheDocument();
    expect(screen.queryByText(/"targetLearner":/)).not.toBeInTheDocument();
  });
});
