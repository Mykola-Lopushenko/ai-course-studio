import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchPanel } from "./ResearchPanel";

const now = new Date().toISOString();

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("ResearchPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("presents research as optional with no runs, so Strategy can be reached without running it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/research-runs")) {
          return { ok: true, status: 200, json: async () => ({ runs: [] }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    renderWithQueryClient(<ResearchPanel courseId="course-1" />);

    await waitFor(() => expect(screen.getByText("Optional")).toBeInTheDocument());

    // No run exists and nothing here disables or blocks moving on - the
    // panel itself never gates confirmation the way Canonical Brief does.
    expect(screen.getByText(/no research run yet/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /start research/i })).not.toBeDisabled();
  });
});


describe("ResearchPanel - job success -> research run display (regression)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Reproduces the exact reported sequence: no ResearchRun -> start research
   * -> job QUEUED/RUNNING -> job SUCCEEDED -> ResearchRun query refreshes ->
   * the generated run is displayed - without ever flashing back to the
   * misleading "No research run yet" state in between. The second
   * research-runs GET (the one triggered by the job-success invalidation)
   * is held open deliberately so the test can assert the "Finalizing..."
   * state is what covers that gap, not a reappearance of the empty state.
   */
  it("refetches and displays the new ResearchRun once the job succeeds, without flashing the empty state", async () => {
    let jobPollCount = 0;
    let researchRunsCallCount = 0;
    let resolveSecondRunsCall: ((value: Response) => void) | undefined;
    const secondRunsCallPromise = new Promise<Response>((resolve) => {
      resolveSecondRunsCall = resolve;
    });

    const runFixture = {
      id: "run-1",
      courseId: "course-1",
      version: 1,
      canonicalBriefVersionId: "brief-1",
      scopeJson: null,
      status: "succeeded",
      createdAt: now,
      claims: [],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/research-runs") && method === "GET") {
          researchRunsCallCount += 1;
          if (researchRunsCallCount === 1) {
            return { ok: true, status: 200, json: async () => ({ runs: [] }) } as Response;
          }
          // Second+ call: the refetch triggered by onSucceeded's
          // invalidation. Held open until the test explicitly resolves it,
          // so we can observe the UI state in the gap between "job
          // succeeded" and "research-runs query actually updated".
          return secondRunsCallPromise;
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
                stage: "research",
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
                stage: "research",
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
                stage: "research",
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

    renderWithQueryClient(<ResearchPanel courseId="course-1" />);

    await waitFor(() => expect(screen.getByText(/no research run yet/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /start research/i }));

    await waitFor(() => expect(screen.getByText(/queued|running/i)).toBeInTheDocument());

    // Job has succeeded, but the invalidated research-runs refetch is still
    // in flight (held open above) - this must show the finalizing state,
    // never the "No research run yet" empty state.
    await waitFor(
      () => expect(screen.getByText(/finalizing your research run/i)).toBeInTheDocument(),
      { timeout: 4000 },
    );
    expect(screen.queryByText(/no research run yet/i)).not.toBeInTheDocument();

    resolveSecondRunsCall?.({ ok: true, status: 200, json: async () => ({ runs: [runFixture] }) } as Response);

    await waitFor(() => expect(screen.getByText(/run v1/i)).toBeInTheDocument());
    expect(screen.queryByText(/finalizing your research run/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no research run yet/i)).not.toBeInTheDocument();
  });
});
