import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useStartGeneration } from "@/hooks/useGeneration";
import { HELD_JOB_POLL_MS, isHeldJobStatus, isTerminalJobStatus } from "@/hooks/financialSync";
import { generationJobStatusSchema } from "@ai-course-builder/shared";
import { GenerationJobStatus } from "./GenerationJobStatus";

// UX-3C.5A.4B.5.4-Fix2B (D46). PREPARED, NOT RUN.
const now = new Date().toISOString();

function Harness() {
  const generation = useStartGeneration("course-1", "script");
  return (
    <div>
      <button onClick={() => generation.start()}>Go</button>
      <GenerationJobStatus generation={generation} />
    </div>
  );
}

function stubFetch(statusFor: (poll: number) => string) {
  let polls = 0;
  const job = (status: string) => ({
    id: "job-1", courseId: "course-1", userId: "u1", stage: "script", status, quoteId: "quote-1", idempotencyKey: "k1", attempt: 1,
    errorCode: status === "operator_hold" ? "COMPLETION_SNAPSHOT_INVALID" : null, errorMessage: null, startedAt: now, completedAt: status === "operator_hold" ? null : now, createdAt: now,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const ok = (body: unknown, status = 200) => ({ ok: true, status, json: async () => body }) as Response;
      if (url.includes("/quotes") && method === "POST") return ok({ quote: { id: "quote-1", workspaceId: "w1", courseId: "course-1", stage: "script", estimatedCredits: 1, costDriversJson: {}, expiresAt: now, createdAt: now } }, 201);
      if (url.includes("/generation/courses/course-1/jobs") && method === "POST") return ok({ job: job("queued") }, 201);
      if (url.includes("/generation/jobs/job-1")) {
        polls += 1;
        return ok({ job: job(statusFor(polls)) });
      }
      return ok({});
    }),
  );
}

function renderHarness() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
}

describe("shared contract and status helpers for operator_hold", () => {
  it("the shared schema accepts operator_hold and still rejects unknown values", () => {
    expect(generationJobStatusSchema.parse("operator_hold")).toBe("operator_hold");
    expect(generationJobStatusSchema.safeParse("held").success).toBe(false);
  });
  it("a held job is neither settled nor terminal, and is recognised as held with a slow poll interval", () => {
    expect(isTerminalJobStatus("operator_hold")).toBe(false);
    expect(isHeldJobStatus("operator_hold")).toBe(true);
    expect(isHeldJobStatus("running")).toBe(false);
    expect(HELD_JOB_POLL_MS).toBeGreaterThanOrEqual(10_000);
  });
});

describe("GenerationJobStatus: held for review", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renders the held title and message with no spinner, no Cancel, no Retry, and no success or failure wording", async () => {
    stubFetch(() => "operator_hold");
    renderHarness();
    fireEvent.click(screen.getByRole("button", { name: /go/i }));
    await waitFor(() => expect(screen.getByText("Generation held for review")).toBeInTheDocument());
    expect(screen.getByText("We couldn't safely finalize this generation. Your credits remain reserved while the issue is reviewed. No additional credits have been charged.")).toBeInTheDocument();
    const panel = document.querySelector("[data-generation-held='true']")!;
    expect(panel).toHaveAttribute("role", "status");
    expect(panel.querySelector("[class*='animate-spin']")).toBeNull();
    expect(screen.queryByRole("button", { name: /cancel|retry|try again/i })).toBeNull();
    expect(screen.queryByText(/succeeded|complete|failed/i)).toBeNull();
  });

  it("refreshes after resolution without a page reload: the held panel is replaced by the settled failure state", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      stubFetch((poll) => (poll < 2 ? "operator_hold" : "failed_validation"));
      renderHarness();
      fireEvent.click(screen.getByRole("button", { name: /go/i }));
      await waitFor(() => expect(screen.getByText("Generation held for review")).toBeInTheDocument());
      await vi.advanceTimersByTimeAsync(HELD_JOB_POLL_MS + 1_000);
      await waitFor(() => expect(screen.queryByText("Generation held for review")).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });
});
