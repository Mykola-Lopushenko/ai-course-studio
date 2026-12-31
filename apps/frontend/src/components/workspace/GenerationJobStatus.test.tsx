import { act, render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useStartGeneration } from "@/hooks/useGeneration";
import { GenerationJobStatus } from "./GenerationJobStatus";

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const now = new Date().toISOString();

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

/**
 * Thin harness so the hook and the component it drives share one render
 * tree. `stage` defaults to "strategy" (what every pre-existing test here
 * already exercises); new stage-aware-copy tests below pass a different
 * stage to confirm GenerationJobStatus's heading changes accordingly.
 */
function Harness({ stage = "strategy" }: { stage?: string } = {}) {
  const generation = useStartGeneration("course-1", stage);
  return (
    <div>
      <button onClick={() => generation.start()}>Go</button>
      <GenerationJobStatus generation={generation} />
    </div>
  );
}

describe("GenerationJobStatus / useStartGeneration", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a queued/running state while polling, then a visible error on failure", async () => {
    let pollCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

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
          pollCount += 1;
          const status = pollCount < 2 ? "running" : "failed";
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
                errorCode: status === "failed" ? "provider_error" : null,
                errorMessage: status === "failed" ? "The mock provider failed to generate strategy options." : null,
                startedAt: now,
                completedAt: status === "failed" ? now : null,
                createdAt: now,
              },
            }),
          } as Response;
        }

        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    renderWithQueryClient(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    await waitFor(() => {
      expect(screen.getByText(/queued|running/i)).toBeInTheDocument();
    });

    // TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS",
    // item 6: useGeneration.ts's terminalError no longer surfaces the raw
    // job.errorMessage verbatim - every failed job now shows one of a
    // small set of generic, non-technical messages (see
    // userFacingGenerationError) regardless of what the server's
    // errorMessage string actually says. This asserts the new generic
    // copy appears, and that the raw technical string this mock server
    // returns (which a real provider failure's errorMessage could equally
    // be) is NOT what's shown to the user.
    await waitFor(
      () => {
        expect(screen.getByText(/couldn't complete this generation/i)).toBeInTheDocument();
      },
      { timeout: 4000 },
    );
    expect(screen.queryByText(/mock provider failed to generate strategy options/i)).not.toBeInTheDocument();
  });

  // Design decision 9/N/O: after a job succeeds, the component shows
  // reserved/estimated, actual charged, released (when > 0), and the
  // REFETCHED workspace balance - and the balance query only fires once
  // the job has actually succeeded (useWorkspaceBalance's `enabled` gate),
  // confirmed here by asserting it is not called before that point.
  it("shows a reserve/charge/release summary and a refreshed balance after a job succeeds", async () => {
    let balanceCallCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/billing/balance")) {
          balanceCallCount += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({ balance: { availableCredits: 40, reservedCredits: 0, updatedAt: now } }),
          } as Response;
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
                estimatedCredits: 100,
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
                id: "job-2",
                courseId: "course-1",
                userId: "u1",
                stage: "strategy",
                status: "queued",
                quoteId: "quote-1",
                idempotencyKey: "k2",
                attempt: 1,
                errorCode: null,
                errorMessage: null,
                actualCreditsUsed: null,
                startedAt: null,
                completedAt: null,
                createdAt: now,
              },
            }),
          } as Response;
        }

        if (url.includes("/generation/jobs/job-2")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: "job-2",
                courseId: "course-1",
                userId: "u1",
                stage: "strategy",
                status: "succeeded",
                quoteId: "quote-1",
                idempotencyKey: "k2",
                attempt: 1,
                errorCode: null,
                errorMessage: null,
                actualCreditsUsed: 80,
                startedAt: now,
                completedAt: now,
                createdAt: now,
              },
            }),
          } as Response;
        }

        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    renderWithQueryClient(<Harness />);

    expect(balanceCallCount).toBe(0); // not fetched before the job succeeds

    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    await waitFor(() => {
      expect(screen.getByText(/generation complete/i)).toBeInTheDocument();
    });

    expect(screen.getByText(/100 credits reserved/i)).toBeInTheDocument();
    expect(screen.getByText(/80 credits charged/i)).toBeInTheDocument();
    expect(screen.getByText(/20 credits released/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/balance: 40 credits/i)).toBeInTheDocument());

    // The balance was fetched only after success, i.e. refetched post-
    // reconciliation rather than shown from some pre-job snapshot.
    expect(balanceCallCount).toBeGreaterThan(0);
  });
});

/**
 * Task "Improve shared generation-in-progress UX across the app": the
 * starting/queued/running states previously rendered as a single line of
 * easy-to-miss muted text. These tests cover the redesigned prominent
 * surface - the Starting/Queued/Running state word (kept as literal text,
 * not just color/animation, per the task's accessibility requirement),
 * stage-aware headings, Cancel availability, and that the stronger styling
 * still cleanly steps aside for the error state.
 */
describe("GenerationJobStatus - prominent starting/queued/running surface", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubGeneration(options: { jobStatusSequence?: string[] } = {}) {
    const { jobStatusSequence = ["running"] } = options;
    let pollCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/quotes") && method === "POST") {
          return jsonResponse({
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
          });
        }
        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
          return jsonResponse({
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
              actualCreditsUsed: null,
              startedAt: null,
              completedAt: null,
              createdAt: now,
            },
          });
        }
        if (url.includes("/generation/jobs/job-1/cancel") && method === "POST") {
          return jsonResponse({
            job: {
              id: "job-1",
              courseId: "course-1",
              userId: "u1",
              stage: "strategy",
              status: "cancelled",
              quoteId: "quote-1",
              idempotencyKey: "k1",
              attempt: 1,
              errorCode: null,
              errorMessage: null,
              actualCreditsUsed: null,
              startedAt: now,
              completedAt: now,
              createdAt: now,
            },
          });
        }
        if (url.includes("/generation/jobs/job-1")) {
          const status = jobStatusSequence[Math.min(pollCount, jobStatusSequence.length - 1)];
          pollCount += 1;
          return jsonResponse({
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
              actualCreditsUsed: null,
              startedAt: now,
              completedAt: null,
              createdAt: now,
            },
          });
        }
        return jsonResponse({});
      }),
    );
  }

  it("shows the Starting state - with its own stage-aware heading - immediately on click, before any job exists", () => {
    stubGeneration();
    renderWithQueryClient(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    // setIsStarting(true) runs synchronously at the top of start(), before
    // the mocked fetch's promise resolves, so this is observable without
    // awaiting anything.
    expect(screen.getByText("Starting")).toBeInTheDocument();
    expect(screen.getByText(/starting strategy generation/i)).toBeInTheDocument();
    // No job exists yet, so there's nothing to cancel.
    expect(screen.queryByRole("button", { name: /cancel/i })).not.toBeInTheDocument();
  });

  it("shows the Queued state with its stage-aware heading, then Running once the job actually starts", async () => {
    stubGeneration({ jobStatusSequence: ["queued", "running"] });
    renderWithQueryClient(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    expect(await screen.findByText("Queued")).toBeInTheDocument();
    expect(screen.getByText(/preparing strategy generation/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /cancel/i })).toBeInTheDocument();

    // useGenerationJob's refetchInterval (1500ms real time) is longer than
    // RTL's default findBy* timeout (1000ms) - only the very first fetch,
    // right when the job id becomes available, is immediate.
    expect(await screen.findByText("Running", {}, { timeout: 2500 })).toBeInTheDocument();
    expect(screen.getByText(/generating strategy/i)).toBeInTheDocument();
  });

  it("uses the targeted-regeneration stage's own heading (e.g. a module, not generic 'outline')", async () => {
    stubGeneration({ jobStatusSequence: ["running"] });
    renderWithQueryClient(<Harness stage="outline_module" />);

    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    expect(await screen.findByText(/regenerating module/i)).toBeInTheDocument();
  });

  it("lets Cancel stop an active job", async () => {
    let cancelCalled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/quotes") && method === "POST") {
          return jsonResponse({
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
          });
        }
        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
          return jsonResponse({
            job: {
              id: "job-1",
              courseId: "course-1",
              userId: "u1",
              stage: "strategy",
              status: "running",
              quoteId: "quote-1",
              idempotencyKey: "k1",
              attempt: 1,
              errorCode: null,
              errorMessage: null,
              actualCreditsUsed: null,
              startedAt: now,
              completedAt: null,
              createdAt: now,
            },
          });
        }
        if (url.includes("/generation/jobs/job-1/cancel") && method === "POST") {
          cancelCalled = true;
          return jsonResponse({
            job: {
              id: "job-1",
              courseId: "course-1",
              userId: "u1",
              stage: "strategy",
              status: "cancelled",
              quoteId: "quote-1",
              idempotencyKey: "k1",
              attempt: 1,
              errorCode: null,
              errorMessage: null,
              actualCreditsUsed: null,
              startedAt: now,
              completedAt: now,
              createdAt: now,
            },
          });
        }
        if (url.includes("/generation/jobs/job-1")) {
          return jsonResponse({
            job: {
              id: "job-1",
              courseId: "course-1",
              userId: "u1",
              stage: "strategy",
              status: "running",
              quoteId: "quote-1",
              idempotencyKey: "k1",
              attempt: 1,
              errorCode: null,
              errorMessage: null,
              actualCreditsUsed: null,
              startedAt: now,
              completedAt: null,
              createdAt: now,
            },
          });
        }
        return jsonResponse({});
      }),
    );

    renderWithQueryClient(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    fireEvent.click(await screen.findByRole("button", { name: /cancel/i }));

    await waitFor(() => expect(cancelCalled).toBe(true));
  });

  // TASK "CORRECT SCRIPT OUTPUT BUDGET AFTER CONFIRMED TRUNCATION", item 5:
  // Cancel in the active (isStarting/isPolling) state must use the shared
  // Button component's destructive variant - "bg-danger text-danger-
  // foreground" per button.tsx's cva definition - so every consumer of this
  // shared GenerationJobStatus component gets the red/destructive look with
  // zero per-consumer styling.
  it("renders the active-state Cancel button with the destructive button variant", async () => {
    stubGeneration({ jobStatusSequence: ["running"] });
    renderWithQueryClient(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    const cancelButton = await screen.findByRole("button", { name: /cancel/i });
    expect(cancelButton.className).toContain("bg-danger");
    expect(cancelButton.className).toContain("text-danger-foreground");
    // Never the old neutral "outline" look for this button.
    expect(cancelButton.className).not.toContain("bg-transparent");
  });

  // R3-4D.5.C: cancel pending / 409 / network-failure behavior. The cancel
  // mutation always settles by refetching the job and the credit balance; it
  // never shows an optimistic CANCELLED and never double-submits.
  const runningJob = (status: string) => ({
    id: "job-1", courseId: "course-1", userId: "u1", stage: "strategy", status, quoteId: "quote-1",
    idempotencyKey: "k1", attempt: 1, errorCode: null, errorMessage: null, actualCreditsUsed: null,
    startedAt: now, completedAt: status === "cancelled" ? now : null, createdAt: now,
  });
  function stubCancelScenario(cancel: () => Promise<Response>) {
    // The fixture models the backend's DURABLE job state: it starts RUNNING, a successful (2xx) cancellation commits CANCELLED BEFORE its response is
    // returned, and every later GET returns the committed state. A 409 refusal (and a thrown network failure, modelled here WITHOUT a server-side
    // commit; a real network failure does not prove that nothing committed) leaves the durable state unchanged.
    // `served` lists the status returned by each GET in order; `commitIndex` is the number of GETs served before the commit (-1: never committed),
    // so `served.slice(commitIndex)` is exactly the GETs initiated after the cancellation committed.
    let durableStatus = "running";
    const calls = { cancel: 0, jobGets: 0, served: [] as string[], commitIndex: -1 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/quotes") && method === "POST") {
          return jsonResponse({ quote: { id: "quote-1", workspaceId: "w1", courseId: "course-1", stage: "strategy", estimatedCredits: 1, costDriversJson: {}, expiresAt: now, createdAt: now } });
        }
        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") return jsonResponse({ job: runningJob("running") });
        if (url.includes("/generation/jobs/job-1/cancel") && method === "POST") {
          calls.cancel += 1;
          const res = await cancel();
          if (res.ok && calls.commitIndex === -1) { durableStatus = "cancelled"; calls.commitIndex = calls.served.length; } // committed before the response is returned
          return res;
        }
        if (url.includes("/generation/jobs/job-1")) { calls.jobGets += 1; calls.served.push(durableStatus); return jsonResponse({ job: runningJob(durableStatus) }); }
        return jsonResponse({});
      }),
    );
    return calls;
  }
  function renderSpied() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(client, "invalidateQueries");
    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
    return spy;
  }
  // Structural: the helper reads only `mock.calls` (each call's argument tuple). Any spy's `Parameters<T>[]` is assignable to this, whatever T's concrete signature is.
  const keysOf = (spy: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }) => spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey));

  it("disables Cancel while the cancel request is pending and refetches job and balance when it settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls = stubCancelScenario(async () => { await gate; return jsonResponse({ job: runningJob("cancelled") }); });
    const spy = renderSpied();
    fireEvent.click(screen.getByRole("button", { name: /go/i }));
    const btn = await screen.findByRole("button", { name: /cancel/i });
    fireEvent.click(btn);
    await waitFor(() => expect(btn).toBeDisabled());
    fireEvent.click(btn);
    expect(calls.cancel).toBe(1);
    release();
    await waitFor(() => expect(keysOf(spy)).toEqual(expect.arrayContaining([JSON.stringify(["generation-job", "job-1"]), JSON.stringify(["workspace-credit-balance"])])));
  });

  it("on a 409 cancel refusal it re-enables Cancel, shows no optimistic cancelled state, and refetches job and balance", async () => {
    const calls = stubCancelScenario(async () => ({ ok: false, status: 409, json: async () => ({ error: { message: "Job already finished" } }) }) as Response);
    const spy = renderSpied();
    fireEvent.click(screen.getByRole("button", { name: /go/i }));
    const btn = await screen.findByRole("button", { name: /cancel/i });
    fireEvent.click(btn);
    await waitFor(() => expect(keysOf(spy)).toEqual(expect.arrayContaining([JSON.stringify(["generation-job", "job-1"]), JSON.stringify(["workspace-credit-balance"])])));
    await waitFor(() => expect(screen.getByRole("button", { name: /cancel/i })).not.toBeDisabled());
    expect(calls.cancel).toBe(1);
    expect(screen.queryByText(/cancelled/i)).toBeNull();
    // AC28: a definitive HTTP 409 is reported as a conflict, not as an uncertain outcome.
    const notice = await screen.findByRole("status");
    expect(notice.getAttribute("data-cancel-notice")).toBe("conflict");
    expect(notice.textContent).toMatch(/may already have finished/i);
  });

  it("on a network failure it re-enables Cancel and refetches job and balance", async () => {
    const calls = stubCancelScenario(async () => { throw new TypeError("network down"); });
    const spy = renderSpied();
    fireEvent.click(screen.getByRole("button", { name: /go/i }));
    const btn = await screen.findByRole("button", { name: /cancel/i });
    fireEvent.click(btn);
    await waitFor(() => expect(keysOf(spy)).toEqual(expect.arrayContaining([JSON.stringify(["generation-job", "job-1"]), JSON.stringify(["workspace-credit-balance"])])));
    await waitFor(() => expect(screen.getByRole("button", { name: /cancel/i })).not.toBeDisabled());
    expect(calls.cancel).toBe(1);
    // AC28: a network failure is an UNCERTAIN outcome: not shown as cancelled, not shown as proof the cancel did not commit.
    const notice = await screen.findByRole("status");
    expect(notice.getAttribute("data-cancel-notice")).toBe("uncertain");
    expect(notice.textContent).toMatch(/couldn't confirm/i);
    expect(screen.queryByText(/cancelled/i)).toBeNull();
    expect(screen.queryByText(/may already have finished/i)).toBeNull();
  });

  it("shows no cancel notice on a confirmed cancellation", async () => {
    const calls = stubCancelScenario(async () => jsonResponse({ job: runningJob("cancelled") }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const jobKeyText = JSON.stringify(["generation-job", "job-1"]);
    // A completed REFETCH is told apart from the mutation's own cache write: setQueryData dispatches a `manual` success action, a finished fetch does not.
    const fetchedStatuses: string[] = [];
    client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
      if (JSON.stringify(event.query.queryKey) !== jobKeyText) return;
      fetchedStatuses.push((event.query.state.data as { job: { status: string } }).job.status);
    });
    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: /go/i }));
    const cancelButton = await screen.findByRole("button", { name: /cancel/i });
    // 1. the initial active (RUNNING) job is visible, and it was fetched as RUNNING
    expect(screen.getByText("Running")).toBeTruthy();
    await waitFor(() => expect(fetchedStatuses).toContain("running"));
    expect(calls.commitIndex).toBe(-1);
    const fetchesBeforeCancel = fetchedStatuses.length;
    fireEvent.click(cancelButton);
    // 3/4. the successful response represents CANCELLED (the fixture committed it) and a GET initiated AFTER that commit is served the committed state
    await waitFor(() => expect(calls.commitIndex).toBeGreaterThanOrEqual(0));
    await waitFor(() => expect(calls.served.length).toBeGreaterThan(calls.commitIndex));
    // 5. that refetch COMPLETED (a non-manual success, after the cancel, carrying CANCELLED), and the real cache and the rendered UI reflect it
    await waitFor(() => expect(fetchedStatuses.slice(fetchesBeforeCancel)).toContain("cancelled"));
    await waitFor(() => expect(client.getQueryState(["generation-job", "job-1"])?.fetchStatus).toBe("idle"));
    expect((client.getQueryData(["generation-job", "job-1"]) as { job: { status: string } }).job.status).toBe("cancelled");
    expect(client.getQueryState(["generation-job", "job-1"])?.isInvalidated).toBe(false); // the invalidation was satisfied by the completed refetch
    // 6. the Cancel button disappears (the original assertion, unchanged in strength)
    await waitFor(() => expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull());
    // 2. exactly one cancellation request
    expect(calls.cancel).toBe(1);
    // 8. the corrected fixture never returned RUNNING after the commit, and nothing RUNNING was fetched into the cache after the cancel
    const afterCommit = calls.served.slice(calls.commitIndex);
    expect(afterCommit.length).toBeGreaterThanOrEqual(1);
    expect(afterCommit.every((status) => status === "cancelled")).toBe(true);
    expect(fetchedStatuses.slice(fetchesBeforeCancel).every((status) => status === "cancelled")).toBe(true);
    expect(screen.queryByText("Running")).toBeNull();
    // 7. no cancel notice
    expect(document.querySelector("[data-cancel-notice]")).toBeNull();
  });

  // R3-4D.5.C.1 (AC27): the REAL shared hook with a consumer that, like LessonScriptPanel, calls cancel() and then reset() synchronously.
  // The consumer re-renders with jobId === undefined while the request is still in flight; the settlement must still target job A.
  function ResetConsumer() {
    const generation = useStartGeneration("course-1", "strategy");
    return (
      <div>
        <button onClick={() => generation.start()}>Go</button>
        <button onClick={() => { generation.cancel(); generation.reset(); }}>CancelThenReset</button>
        <button onClick={() => generation.cancel()}>CancelOnly</button>
        <span data-testid="job">{generation.job?.id ?? "none"}</span>
        {/* R3-4D.5.C.3 (AC29): the REAL component renders the active job (and its own cancel notice) from the real shared hook; only the network is mocked. */}
        <GenerationJobStatus generation={generation} />
      </div>
    );
  }
  function stubTwoJobs(cancel: () => Promise<Response>) {
    let created = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const jobOf = (id: string, status: string) => ({ ...runningJob(status), id });
        if (url.includes("/quotes") && method === "POST") {
          return jsonResponse({ quote: { id: "quote-1", workspaceId: "w1", courseId: "course-1", stage: "strategy", estimatedCredits: 1, costDriversJson: {}, expiresAt: now, createdAt: now } });
        }
        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") { created += 1; return jsonResponse({ job: jobOf(`job-${created}`, "running") }); }
        if (url.includes("/generation/jobs/job-1/cancel") && method === "POST") return cancel();
        const m = /\/generation\/jobs\/(job-\d)/.exec(url);
        if (m) return jsonResponse({ job: jobOf(m[1], "running") });
        return jsonResponse({});
      }),
    );
  }
  function renderConsumer() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidated = vi.spyOn(client, "invalidateQueries");
    const setData = vi.spyOn(client, "setQueryData");
    render(<QueryClientProvider client={client}><ResetConsumer /></QueryClientProvider>);
    return { client, invalidated, setData };
  }

  it("cancel() then immediate reset() while pending: success still updates and invalidates job A and the balance, never job B", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    stubTwoJobs(async () => { await gate; return jsonResponse({ job: { ...runningJob("cancelled"), id: "job-1" } }); });
    const { client, invalidated, setData } = renderConsumer();
    fireEvent.click(screen.getByRole("button", { name: /^go$/i }));
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe("job-1"));
    fireEvent.click(screen.getByRole("button", { name: /cancelthenreset/i }));
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe("none"));
    // A later job B starts while A's cancel request is still pending.
    fireEvent.click(screen.getByRole("button", { name: /^go$/i }));
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe("job-2"));
    release();
    await waitFor(() => expect(keysOf(invalidated)).toEqual(expect.arrayContaining([JSON.stringify(["generation-job", "job-1"]), JSON.stringify(["workspace-credit-balance"])])));
    expect(setData.mock.calls.map((c) => JSON.stringify(c[0]))).toContain(JSON.stringify(["generation-job", "job-1"]));
    expect(setData.mock.calls.map((c) => JSON.stringify(c[0]))).not.toContain(JSON.stringify(["generation-job", "job-2"]));
    expect((client.getQueryData(["generation-job", "job-2"]) as { job: { status: string } } | undefined)?.job.status).not.toBe("cancelled");
    // No cancel notice leaks onto job B: the real component is showing B's ACTIVE surface (so a notice COULD render there), and it renders none.
    expect(screen.getByTestId("job").textContent).toBe("job-2");
    expect(screen.getAllByText(/running/i).length).toBeGreaterThan(0);
    expect(document.querySelector("[data-cancel-notice]")).toBeNull();
    expect(screen.queryByText(/cancelled/i)).toBeNull();
  });

  it("cancel() then immediate reset() while pending: a network failure still invalidates job A and the balance, never job B", async () => {
    let fail!: () => void;
    const gate = new Promise<void>((_, rej) => (fail = () => rej(new TypeError("network down"))));
    stubTwoJobs(async () => { await gate; return jsonResponse({}); });
    const { invalidated } = renderConsumer();
    fireEvent.click(screen.getByRole("button", { name: /^go$/i }));
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe("job-1"));
    fireEvent.click(screen.getByRole("button", { name: /cancelthenreset/i }));
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe("none"));
    fireEvent.click(screen.getByRole("button", { name: /^go$/i }));
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe("job-2"));
    fail();
    await waitFor(() => expect(keysOf(invalidated)).toEqual(expect.arrayContaining([JSON.stringify(["generation-job", "job-1"]), JSON.stringify(["workspace-credit-balance"])])));
    // Job A's UNCERTAIN failure must not surface a notice on job B's active surface.
    expect(screen.getByTestId("job").textContent).toBe("job-2");
    expect(screen.getAllByText(/running/i).length).toBeGreaterThan(0);
    expect(document.querySelector("[data-cancel-notice]")).toBeNull();
    expect(screen.queryByText(/couldn't confirm/i)).toBeNull();
    expect(screen.getByRole("button", { name: /^cancel$/i })).not.toBeDisabled(); // B is not shown as cancelling
  });

  // Positive control: the SAME real component, hook and network stubs DO render a notice for the job it belongs to, so the absence above is meaningful.
  it("positive control: without reset(), a failed cancel of the active job renders its notice on that job's surface", async () => {
    stubTwoJobs(async () => { throw new TypeError("network down"); });
    renderConsumer();
    fireEvent.click(screen.getByRole("button", { name: /^go$/i }));
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe("job-1"));
    fireEvent.click(screen.getByRole("button", { name: /cancelonly/i }));
    const notice = await screen.findByRole("status");
    expect(notice.getAttribute("data-cancel-notice")).toBe("uncertain");
    expect(screen.getByTestId("job").textContent).toBe("job-1");
  });
});

/**
 * TASK "FIX SCRIPT GENERATION LENGTH CONTEXT + TRUNCATION DIAGNOSTICS",
 * items 6 and K: a failed job's raw errorMessage/errorCode (whatever a
 * real provider's internals produced - mentioning Claude, Anthropic,
 * JSON, Zod, max_tokens, or any other implementation detail) must never
 * reach this component's rendered output. Only useGeneration.ts's small,
 * fixed set of generic user-facing strings should ever appear.
 */
describe("GenerationJobStatus - user-facing error copy hides technical detail", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFailedJob(options: { errorCode: string | null; errorMessage: string }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/quotes") && method === "POST") {
          return jsonResponse({
            quote: {
              id: "quote-1",
              workspaceId: "w1",
              courseId: "course-1",
              stage: "script",
              estimatedCredits: 1,
              costDriversJson: {},
              expiresAt: now,
              createdAt: now,
            },
          });
        }
        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
          return jsonResponse({
            job: {
              id: "job-err",
              courseId: "course-1",
              userId: "u1",
              stage: "script",
              status: "queued",
              quoteId: "quote-1",
              idempotencyKey: "k1",
              attempt: 1,
              errorCode: null,
              errorMessage: null,
              actualCreditsUsed: null,
              startedAt: null,
              completedAt: null,
              createdAt: now,
            },
          });
        }
        if (url.includes("/generation/jobs/job-err")) {
          return jsonResponse({
            job: {
              id: "job-err",
              courseId: "course-1",
              userId: "u1",
              stage: "script",
              status: "failed_validation",
              quoteId: "quote-1",
              idempotencyKey: "k1",
              attempt: 1,
              errorCode: options.errorCode,
              errorMessage: options.errorMessage,
              actualCreditsUsed: null,
              startedAt: now,
              completedAt: now,
              createdAt: now,
            },
          });
        }
        return jsonResponse({});
      }),
    );
  }

  // TASK "CORRECT SCRIPT OUTPUT BUDGET AFTER CONFIRMED TRUNCATION": "shorten"/
  // "shorter"/"scope" are added here because the first real truncation this
  // diagnostics feature caught was for a perfectly normal, fully-supported
  // 10-minute lesson - the output BUDGET was wrong, not the lesson. Telling
  // a user in that situation to shorten their scope would be actively
  // misleading, so that language must never reach this user-facing surface
  // for ANY failure code, truncation included.
  const FORBIDDEN_TERMS = ["claude", "anthropic", "json", "zod", "max_tokens", "shorten", "shorter", "scope"];

  it("shows the generic failure message, never the raw technical errorMessage, for an ordinary validation failure", async () => {
    stubFailedJob({
      errorCode: "VALIDATION_FAILED",
      errorMessage: 'Claude provider returned non-JSON output for stage "script".',
    });
    renderWithQueryClient(<Harness stage="script" />);
    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    await waitFor(() => {
      expect(screen.getByText(/couldn't complete this generation/i)).toBeInTheDocument();
    });

    const rendered = document.body.textContent?.toLowerCase() ?? "";
    for (const term of FORBIDDEN_TERMS) {
      expect(rendered).not.toContain(term);
    }
  });

  // TASK "CORRECT SCRIPT OUTPUT BUDGET AFTER CONFIRMED TRUNCATION", item 4:
  // the first real OUTPUT_TRUNCATED failure this diagnostics work actually
  // caught was for a normal, fully-supported 10-minute lesson - the output
  // budget was too tight, not the lesson too long. The previous copy here
  // ("Try a shorter scope...") would have told that user to shrink a lesson
  // that was never the problem, so OUTPUT_TRUNCATED no longer gets separate,
  // scope/length-specific advice: it now shows the exact same generic,
  // non-actionable copy as every other failure code (see useGeneration.ts's
  // userFacingGenerationError).
  it("shows the same generic, non-actionable message for a truncation failure - never advice to shorten the lesson", async () => {
    stubFailedJob({
      errorCode: "OUTPUT_TRUNCATED",
      errorMessage:
        'Claude provider output for stage "script" was truncated (stop_reason="max_tokens") before it could be parsed as structured output.',
    });
    renderWithQueryClient(<Harness stage="script" />);
    fireEvent.click(screen.getByRole("button", { name: /go/i }));

    await waitFor(() => {
      expect(screen.getByText(/couldn't complete this generation/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/shorter scope/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/shorter lesson/i)).not.toBeInTheDocument();

    const rendered = document.body.textContent?.toLowerCase() ?? "";
    for (const term of FORBIDDEN_TERMS) {
      expect(rendered).not.toContain(term);
    }
  });

});

/**
 * A4-M1 final hardening: the cancel guard in useStartGeneration is PER JOB. It is exercised through the REAL shared hook with deferred (held)
 * cancel responses, so "pending", "settled", "refused" and "network failure" are each reached deterministically. A request is only ever
 * counted from the stub's record of requests that actually REACHED fetch; every negative ("no duplicate POST") is evaluated only after a positive
 * signal (the first request started / a settlement was observed) and after one macrotask turn flushed INSIDE act, by which time anything a duplicate
 * would have queued has already run.
 */
describe("useStartGeneration - per-job cancel guard (A4-M1 hardening)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }
  const guardJob = (id: string, status: string) => ({
    id, courseId: "course-1", userId: "u1", stage: "strategy", status, quoteId: "quote-1", idempotencyKey: "k1", attempt: 1,
    errorCode: null, errorMessage: null, actualCreditsUsed: null, startedAt: now, completedAt: status === "cancelled" ? now : null, createdAt: now,
  });
  const cancelled = (id: string) => jsonResponse({ job: guardJob(id, "cancelled") });
  const refused409 = () => ({ ok: false, status: 409, json: async () => ({ error: { message: "Job already finished" } }) }) as Response;
  const networkDown = (): Promise<Response> => Promise.reject(new TypeError("network down"));

  type Reply = () => Promise<Response>;
  /** `cancels` lists the job id of every cancel POST that reached fetch, in order. `replies[id]` is consumed one reply per POST for that job; once empty, a POST succeeds at once. */
  function stubGuardWorld() {
    const cancels: string[] = [];
    const replies: Record<string, Reply[]> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const cm = /\/generation\/jobs\/([^/?]+)\/cancel$/.exec(url);
        if (cm && method === "POST") {
          const id = cm[1]!;
          cancels.push(id);
          const next = replies[id]?.shift();
          return next ? next() : cancelled(id);
        }
        const jm = /\/generation\/jobs\/([^/?]+)$/.exec(url);
        if (jm) return jsonResponse({ job: guardJob(jm[1]!, "running") });
        return jsonResponse({});
      }),
    );
    return { cancels, replies };
  }

  function GuardConsumer() {
    const g = useStartGeneration("course-1", "strategy");
    return (
      <div>
        <button onClick={() => g.adoptJob("job-a")}>AdoptA</button>
        <button onClick={() => g.adoptJob("job-b")}>AdoptB</button>
        <button onClick={() => g.cancel()}>Cancel</button>
        <button onClick={() => { g.cancel(); g.cancel(); }}>CancelTwice</button>
        <button onClick={() => { g.cancel(); g.reset(); }}>CancelThenReset</button>
        <span data-testid="job">{g.jobId ?? "none"}</span>
        <span data-testid="cancelling">{String(g.isCancelling)}</span>
        <span data-testid="notice">{g.cancelNotice?.kind ?? "none"}</span>
      </div>
    );
  }
  function renderGuard() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidated = vi.spyOn(client, "invalidateQueries");
    render(<QueryClientProvider client={client}><GuardConsumer /></QueryClientProvider>);
    return { invalidated };
  }

  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const adopt = async (which: "A" | "B") => {
    click(`Adopt${which}`);
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe(`job-${which.toLowerCase()}`));
  };
  /** One macrotask turn INSIDE act: promise continuations, query-cache notifications and effects queued behind a response have all run afterwards. */
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  // The cancel mutation's onSettled is the only thing in this harness that invalidates a job's query, so the count of those calls is a positive
  // "that job's cancel request has settled" signal.
  const invalidationsOf = (spy: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }, id: string) =>
    spy.mock.calls.filter((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey) === JSON.stringify(["generation-job", id])).length;
  const settled = async (spy: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }, id: string, times: number) => {
    await waitFor(() => expect(invalidationsOf(spy, id)).toBe(times));
    await settle(); // the guard is released in the promise chain that runs AFTER onSettled
  };

  it("A: two synchronous cancel calls for job A send exactly one POST", async () => {
    const w = stubGuardWorld();
    const gate = deferred();
    w.replies["job-a"] = [async () => { await gate.promise; return cancelled("job-a"); }];
    const { invalidated } = renderGuard();
    await adopt("A");
    click("CancelTwice"); // two cancel() calls inside ONE event handler: nothing can re-render between them
    await waitFor(() => expect(w.cancels).toEqual(["job-a"])); // the first request has started and is held
    await settle();
    expect(w.cancels).toEqual(["job-a"]);
    gate.resolve();
    await settled(invalidated, "job-a", 1);
  });

  it("B: a refused (409) cancellation releases the guard, and an explicit retry sends exactly one more POST", async () => {
    const w = stubGuardWorld();
    w.replies["job-a"] = [async () => refused409(), async () => cancelled("job-a")];
    const { invalidated } = renderGuard();
    await adopt("A");
    click("Cancel");
    await waitFor(() => expect(w.cancels).toEqual(["job-a"]));
    await settled(invalidated, "job-a", 1);
    expect(screen.getByTestId("notice").textContent).toBe("conflict"); // the refusal is reported, never as a cancellation
    click("Cancel"); // explicit retry
    await waitFor(() => expect(w.cancels).toEqual(["job-a", "job-a"]));
    await settled(invalidated, "job-a", 2);
    expect(w.cancels).toEqual(["job-a", "job-a"]);
  });

  it("C: a network failure releases the guard, and an explicit retry sends exactly one more POST", async () => {
    const w = stubGuardWorld();
    w.replies["job-a"] = [networkDown, async () => cancelled("job-a")];
    const { invalidated } = renderGuard();
    await adopt("A");
    click("Cancel");
    await waitFor(() => expect(w.cancels).toEqual(["job-a"]));
    await settled(invalidated, "job-a", 1);
    expect(screen.getByTestId("notice").textContent).toBe("uncertain"); // the outcome is unknown, never claimed as cancelled
    click("Cancel"); // explicit retry
    await waitFor(() => expect(w.cancels).toEqual(["job-a", "job-a"]));
    await settled(invalidated, "job-a", 2);
    expect(w.cancels).toEqual(["job-a", "job-a"]);
  });

  /** Job A's cancel is held, then job B is adopted and its cancel is held too: both requests are in flight. */
  async function bothPending() {
    const w = stubGuardWorld();
    const gateA = deferred();
    const gateB = deferred();
    w.replies["job-a"] = [async () => { await gateA.promise; return cancelled("job-a"); }];
    w.replies["job-b"] = [async () => { await gateB.promise; return cancelled("job-b"); }];
    const { invalidated } = renderGuard();
    await adopt("A");
    click("Cancel");
    await waitFor(() => expect(w.cancels).toEqual(["job-a"]));
    await adopt("B");
    click("CancelTwice");
    await waitFor(() => expect(w.cancels).toEqual(["job-a", "job-b"]));
    await settle();
    return { w, gateA, gateB, invalidated };
  }

  it("D: cancelling job B while job A's cancel is pending is sent independently, and each job stays protected", async () => {
    const { w, gateA, gateB, invalidated } = await bothPending();
    expect(w.cancels).toEqual(["job-a", "job-b"]); // B was sent although A is pending; B's own double call sent ONE request
    click("Cancel"); // B again
    await settle();
    expect(w.cancels).toEqual(["job-a", "job-b"]);
    gateA.resolve();
    gateB.resolve();
    await settled(invalidated, "job-a", 1);
    await settled(invalidated, "job-b", 1);
  });

  it("E: while A and B are both pending, re-adopting A and cancelling again sends no duplicate POST for A", async () => {
    const { w, gateA, gateB, invalidated } = await bothPending();
    await adopt("A");
    click("CancelTwice");
    await settle();
    expect(w.cancels).toEqual(["job-a", "job-b"]); // a single-slot guard (now holding B) would have let a second A through here
    gateA.resolve();
    gateB.resolve();
    await settled(invalidated, "job-a", 1);
    await settled(invalidated, "job-b", 1);
  });

  it("F: settling job A while B is pending releases only A: B stays protected and A becomes retryable", async () => {
    const { w, gateA, gateB, invalidated } = await bothPending();
    gateA.resolve();
    await settled(invalidated, "job-a", 1);
    await adopt("B");
    click("CancelTwice");
    await settle();
    expect(w.cancels).toEqual(["job-a", "job-b"]); // A's settlement did not release B's guard
    await adopt("A");
    click("Cancel");
    await waitFor(() => expect(w.cancels).toEqual(["job-a", "job-b", "job-a"])); // A itself is released, so a new request is allowed
    await settled(invalidated, "job-a", 2);
    gateB.resolve();
    await settled(invalidated, "job-b", 1);
    expect(w.cancels).toEqual(["job-a", "job-b", "job-a"]);
  });

  it("G: cancel() then reset() does not corrupt job B's state or its cancel protection when A's request later fails", async () => {
    const w = stubGuardWorld();
    const gateA = deferred();
    const gateB = deferred();
    w.replies["job-a"] = [async () => { await gateA.promise; return networkDown(); }];
    w.replies["job-b"] = [async () => { await gateB.promise; return cancelled("job-b"); }];
    const { invalidated } = renderGuard();
    await adopt("A");
    click("CancelThenReset");
    await waitFor(() => expect(w.cancels).toEqual(["job-a"]));
    await waitFor(() => expect(screen.getByTestId("job").textContent).toBe("none")); // the consumer reset while A is pending
    await adopt("B");
    click("Cancel");
    await waitFor(() => expect(w.cancels).toEqual(["job-a", "job-b"]));
    gateA.resolve(); // A's request now FAILS (network) while B is pending
    await settled(invalidated, "job-a", 1);
    expect(screen.getByTestId("job").textContent).toBe("job-b");
    expect(screen.getByTestId("notice").textContent).toBe("none"); // A's uncertain failure is not shown on B
    expect(screen.getByTestId("cancelling").textContent).toBe("true"); // B is still shown as cancelling
    click("Cancel"); // B again: still protected
    await settle();
    expect(w.cancels).toEqual(["job-a", "job-b"]);
    gateB.resolve();
    await settled(invalidated, "job-b", 1);
    await waitFor(() => expect(screen.getByTestId("cancelling").textContent).toBe("false"));
  });
});
