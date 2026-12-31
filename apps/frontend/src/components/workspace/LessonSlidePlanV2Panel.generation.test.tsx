import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationJob, GenerationQuote } from "@ai-course-builder/shared";
import { LessonSlidePlanV2Panel } from "./LessonSlidePlanV2Panel";
import { ME_QUERY_KEY } from "@/lib/auth-context";
import type { SlidePlanDetail, SlidePlanSummary } from "@/lib/slide-plans";

/**
 * A4-M1. The normal Slide Plan v2 generation workflow, exercised through the REAL panel, hooks and shared generation components against a stubbed
 * API boundary (fetch). No provider, database or paid call exists here: every response is scripted. The intentional backend availability gate
 * (503 SLIDE_PLAN_UNAVAILABLE) is simulated as a response, never bypassed. The existing review/approve/render/preview behaviour is covered by
 * LessonSlidePlanV2Panel.test.tsx, which this file does not duplicate.
 */

const NOW = "2026-11-17T12:00:00.000Z";
const FUTURE = new Date(Date.now() + 30 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 60 * 1000).toISOString();
const HINT_KEY = "slide-plan-job-hint:user-1:course-1:lesson-1";

function plan(version: number, over: Partial<SlidePlanSummary> = {}): SlidePlanSummary {
  return {
    id: `plan-${version}`,
    version,
    scriptVersionId: "script-1",
    planVersion: "2.0",
    planFingerprint: "c".repeat(64),
    validationState: "NEEDS_HUMAN_REVIEW",
    reviewStatus: "PENDING_REVIEW",
    createdAt: NOW,
    generationJobId: null,
    sourceType: "AI_GENERATED",
    approvedAt: null,
    staleness: { isStale: false, persistedStale: false, staleAt: null, reasons: [] },
    ...over,
  };
}

function job(id: string, status: GenerationJob["status"], over: Partial<GenerationJob> = {}): GenerationJob {
  return {
    id,
    courseId: "course-1",
    userId: "u1",
    stage: "slide_plan",
    status,
    quoteId: `quote-for-${id}`,
    idempotencyKey: `idem-${id}`,
    attempt: 1,
    errorCode: null,
    errorMessage: null,
    actualCreditsUsed: null,
    startedAt: null,
    completedAt: null,
    createdAt: NOW,
    ...over,
  };
}

type Call = { method: string; url: string; body: unknown };
type Reply = { status?: number; body?: unknown };

interface World {
  scriptApproved: boolean;
  plans: SlidePlanSummary[]; // lesson-1's plans, newest first
  active: Record<string, GenerationJob | null>; // active-job answer per lesson
  jobs: Map<string, GenerationJob>;
  calls: Call[];
  /** `METHOD url` of every request whose response has been fully produced (a request is in `calls` when it STARTS; here when it has been ANSWERED). */
  answered: string[];
  balance: number;
  quoteCredits: number;
  quoteReply: ((n: number) => Reply | undefined) | null;
  jobReply: ((n: number) => Reply | undefined) | null;
  cancelReply: ((id: string) => Reply | undefined) | null;
  quotes: number;
  jobsCreated: number;
  activeJobFetchLessons: string[];
  /** Holds a lesson's active-job response until the promise resolves (simulates a slow response). */
  hold: Record<string, Promise<void>>;
}

function makeWorld(plans: SlidePlanSummary[] = []): World {
  return {
    scriptApproved: true,
    plans,
    active: {},
    jobs: new Map(),
    calls: [],
    answered: [],
    balance: 500,
    quoteCredits: 37,
    quoteReply: null,
    jobReply: null,
    cancelReply: null,
    quotes: 0,
    jobsCreated: 0,
    activeJobFetchLessons: [],
    hold: {},
  };
}

const res = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

function detailOf(p: SlidePlanSummary): SlidePlanDetail {
  return {
    plan: p,
    slides: [],
    diagnostics: { items: [], warnings: [] },
    contentIssues: [],
    reviewItems: [],
    decisions: [],
    renders: [],
    approvedPointer: { state: "NONE", planId: null },
  };
}

function quoteOf(w: World, n: number): GenerationQuote {
  return {
    id: `quote-${n}`,
    workspaceId: "ws-1",
    courseId: "course-1",
    stage: "slide_plan",
    estimatedCredits: w.quoteCredits,
    costDriversJson: {},
    expiresAt: FUTURE,
    createdAt: NOW,
  };
}

function stub(w: World) {
  const respond = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const call: Call = { method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    w.calls.push(call);

    // ---- generation API
    if (method === "POST" && url === "/api/generation/courses/course-1/quotes") {
      w.quotes += 1;
      const r = w.quoteReply?.(w.quotes);
      if (r) return res(r.status ?? 200, r.body ?? {});
      return res(201, { quote: quoteOf(w, w.quotes) });
    }
    if (method === "POST" && url === "/api/generation/courses/course-1/jobs") {
      w.jobsCreated += 1;
      const r = w.jobReply?.(w.jobsCreated);
      if (r) return res(r.status ?? 200, r.body ?? {});
      const body = call.body as { quoteId: string; idempotencyKey: string };
      const created = job(`job-${w.jobsCreated}`, "queued", { quoteId: body.quoteId, idempotencyKey: body.idempotencyKey });
      w.jobs.set(created.id, created);
      return res(201, { job: created });
    }
    const jm = url.match(/^\/api\/generation\/jobs\/([^/]+)(\/cancel)?$/);
    if (jm) {
      const [, id, cancel] = jm;
      if (cancel && method === "POST") {
        const r = w.cancelReply?.(id!);
        if (r) return res(r.status ?? 200, r.body ?? {});
        const j = w.jobs.get(id!)!;
        w.jobs.set(id!, { ...j, status: "cancelled" });
        return res(200, { job: w.jobs.get(id!) });
      }
      const j = w.jobs.get(id!);
      return j ? res(200, { job: j }) : res(404, { error: { message: "Job not found" } });
    }
    if (method === "GET" && url === "/api/billing/balance")
      return res(200, { balance: { workspaceId: "ws-1", availableCredits: w.balance, reservedCredits: 0 } });

    // ---- lesson API
    const sm = url.match(/\/lessons\/([^/]+)\/scripts$/);
    if (sm)
      return res(200, {
        versions: w.scriptApproved ? [{ id: "script-1", status: "approved" }] : [],
        approvedVersionId: w.scriptApproved ? "script-1" : null,
      });
    const am = url.match(/\/lessons\/([^/]+)\/slide-plans\/active-job$/);
    if (am) {
      w.activeJobFetchLessons.push(am[1]!);
      const answer = w.active[am[1]!] ?? null; // the answer as of the request
      const held = w.hold[am[1]!];
      if (held) await held;
      return res(200, { job: answer });
    }
    if (/\/slide-plans\/[^/]+\/render$/.test(url) && method === "GET") {
      const pid = url.match(/\/slide-plans\/([^/]+)\/render$/)![1]!;
      return res(200, {
        planId: pid,
        state: "NOT_RENDERABLE",
        blocked: { code: "NOT_APPROVED", message: "only an approved slide plan can be rendered" },
        current: null,
        renders: [],
      });
    }
    const lm = url.match(/\/lessons\/([^/]+)\/slide-plans(?:\/([^/]+))?$/);
    if (lm && method === "GET") {
      const [, lessonId, planId] = lm;
      const list = lessonId === "lesson-1" ? w.plans : [];
      if (!planId) return res(200, { versions: list, approvedPointer: { state: "NONE", planId: null } });
      const p = list.find((x) => x.id === planId);
      return p ? res(200, detailOf(p)) : res(404, { error: { message: "Slide plan version not found" } });
    }
    return res(500, { error: { message: "unexpected" } });
  };
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const answer = await respond(input, init);
    w.answered.push(`${(init?.method ?? "GET").toUpperCase()} ${String(input).replace(/^https?:\/\/[^/]+/, "")}`);
    return answer;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderPanel(lessonId = "lesson-1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(ME_QUERY_KEY, { id: "user-1", email: "a@example.test", name: "A" }); // the signed-in user scopes the recovery hint
  const ui = (id: string) => (
    <QueryClientProvider client={client}>
      <LessonSlidePlanV2Panel courseId="course-1" lessonId={id} />
    </QueryClientProvider>
  );
  const view = render(ui(lessonId));
  return { ...view, switchLesson: (id: string) => view.rerender(ui(id)) };
}

const posts = (w: World, suffix: string) => w.calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));
const GENERATE_NAME = /^(Generate|Regenerate) slide plan$/;
const generateBtn = () => screen.findByRole("button", { name: GENERATE_NAME });
/**
 * The entry is deliberately DISABLED while the panel checks the server for an already-running generation (an active-job lookup is in flight),
 * so a click made in that window does nothing. A user-like helper therefore waits for the button to be enabled before acting.
 */
const enabledGenerateBtn = async (name: string | RegExp = GENERATE_NAME) => {
  await screen.findByRole("button", { name });
  await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
  return screen.getByRole("button", { name });
};
/**
 * Lets everything already queued behind a response (promise continuations, query-cache notifications, effects, state updates) run INSIDE act, so a
 * negative assertion made afterwards sees the settled UI and nothing updates outside act. It is called only AFTER a positive completion signal
 * (a recorded response), never in place of one.
 */
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const answeredCount = (w: World, re: RegExp) => w.answered.filter((a) => re.test(a)).length;
const confirmBtn = () => screen.findByRole("button", { name: "Confirm and generate" });
const WAIT = { timeout: 5000 };

async function requestQuote() {
  fireEvent.click(await enabledGenerateBtn());
  return confirmBtn();
}
async function startJob() {
  fireEvent.click(await requestQuote());
  await screen.findByText("Queued");
}

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("generation entry and eligibility", () => {
  it("offers Generate for an eligible lesson, Regenerate once versions exist, and sends nothing until the user acts", async () => {
    const w = makeWorld();
    stub(w);
    renderPanel();
    expect(await enabledGenerateBtn()).toBeEnabled();
    expect(screen.getByRole("button", { name: "Generate slide plan" })).toBeInTheDocument();
    expect(w.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    cleanup();

    const w2 = makeWorld([plan(1)]);
    stub(w2);
    renderPanel();
    expect(await enabledGenerateBtn("Regenerate slide plan")).toBeEnabled();
    expect(w2.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  it("does not let an ineligible lesson (no approved script) start: explains why and sends no quote request", async () => {
    const w = makeWorld();
    w.scriptApproved = false;
    stub(w);
    renderPanel();
    expect(await screen.findByText(/Approve this lesson's script to generate a slide plan/)).toBeInTheDocument();
    expect(await generateBtn()).toBeDisabled();
    fireEvent.click(await generateBtn());
    expect(w.quotes).toBe(0);
  });
});

describe("quote and consent", () => {
  it("requests the quote for stage slide_plan and exactly this lesson, shows the server's credits, and starts no job until consent", async () => {
    const w = makeWorld();
    w.quoteCredits = 37;
    stub(w);
    renderPanel();
    await requestQuote();
    expect(posts(w, "/quotes")).toHaveLength(1);
    expect(posts(w, "/quotes")[0]!.body).toEqual({ stage: "slide_plan", stageInput: { lessonId: "lesson-1" } });
    const quote = screen.getByLabelText("Generation quote");
    expect(within(quote).getByText("37 credits")).toBeInTheDocument();
    expect(within(quote).getByText(/37 credits will be reserved/)).toBeInTheDocument();
    expect(posts(w, "/jobs")).toHaveLength(0);
  });

  it("declining consent starts no job and leaves a fresh quote required next time", async () => {
    const w = makeWorld();
    stub(w);
    renderPanel();
    await requestQuote();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await generateBtn();
    expect(screen.queryByLabelText("Generation quote")).not.toBeInTheDocument();
    expect(posts(w, "/jobs")).toHaveLength(0);
    fireEvent.click(await enabledGenerateBtn());
    await confirmBtn();
    expect(w.quotes).toBe(2);
  });

  it("warns, without blocking, when the balance is below the quote", async () => {
    const w = makeWorld();
    w.balance = 5;
    stub(w);
    renderPanel();
    await requestQuote();
    expect(await screen.findByText(/would exceed your available credit balance/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm and generate" })).toBeEnabled();
  });

  it("confirming starts exactly one job from that quote, even on a double click", async () => {
    const w = makeWorld();
    stub(w);
    renderPanel();
    const confirm = await requestQuote();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await screen.findByText("Queued");
    expect(posts(w, "/jobs")).toHaveLength(1);
    expect(posts(w, "/jobs")[0]!.body).toMatchObject({ quoteId: "quote-1" });
    expect(typeof (posts(w, "/jobs")[0]!.body as { idempotencyKey: string }).idempotencyKey).toBe("string");
    // The entry is replaced by the status, so a second generation cannot be started while one is active.
    expect(screen.queryByRole("button", { name: /^(Generate|Regenerate) slide plan$/ })).not.toBeInTheDocument();
  });

  it("handles an expired quote, a script that changed after the quote, and insufficient credits using the structured code/status", async () => {
    const w = makeWorld();
    stub(w);
    renderPanel();

    // expired: HTTP 400 on confirm (no code) -> the quote is discarded and a new one is required
    w.jobReply = () => ({ status: 400, body: { error: { message: "Quote has expired; request a new quote" } } });
    fireEvent.click(await requestQuote());
    expect(await screen.findByText(/This quote has expired/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Generation quote")).not.toBeInTheDocument();

    // script changed: 409 SCRIPT_CHANGED -> discarded
    w.jobReply = () => ({ status: 409, body: { error: { message: "x", code: "SCRIPT_CHANGED" } } });
    fireEvent.click(await requestQuote());
    expect(await screen.findByText(/approved script changed after this quote/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Generation quote")).not.toBeInTheDocument();

    // insufficient credits: 402 -> message, nothing started
    w.jobReply = () => ({ status: 402, body: { error: { message: "Insufficient credits" } } });
    fireEvent.click(await requestQuote());
    expect(await screen.findByText(/don't have enough available credits/)).toBeInTheDocument();
    expect(w.jobs.size).toBe(0);
  });

  it("does not offer Confirm on a quote that has already expired", async () => {
    const w = makeWorld();
    w.quoteReply = (n) => ({ status: 201, body: { quote: { ...quoteOf(w, n), expiresAt: PAST } } });
    stub(w);
    renderPanel();
    await requestQuote();
    expect(screen.getByText(/This quote has expired. Request a new quote/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm and generate" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and generate" }));
    expect(posts(w, "/jobs")).toHaveLength(0);
  });
});

describe("job status and cancellation", () => {
  it("shows Queued then Running from the polled job and offers a destructive Cancel that cancels once", async () => {
    const w = makeWorld([plan(1)]);
    stub(w);
    renderPanel();
    await startJob();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel.className).toContain("bg-danger");
    expect(screen.getByText(/Preparing slide plan generation/)).toBeInTheDocument();

    w.jobs.set("job-1", { ...w.jobs.get("job-1")!, status: "running" });
    await screen.findByText("Running", {}, WAIT);
    expect(screen.getByText(/Generating slide plan/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText(/This generation was cancelled/)).toBeInTheDocument();
    expect(w.calls.filter((c) => c.method === "POST" && c.url === "/api/generation/jobs/job-1/cancel")).toHaveLength(1);
    // a cancelled job never selects a plan or starts another one
    expect(w.jobsCreated).toBe(1);
    expect(await screen.findByText("Viewing version 1")).toBeInTheDocument();
    expect(await enabledGenerateBtn()).toBeEnabled();
  });

  it("reports a refused cancel (the job finished first) from the server's answer, never as a cancellation", async () => {
    const w = makeWorld([plan(1)]);
    stub(w);
    renderPanel();
    await startJob();
    // the job actually finishes and publishes while the cancel is refused
    w.cancelReply = (id) => {
      w.plans.unshift(plan(2, { generationJobId: id }));
      w.jobs.set(id, { ...w.jobs.get(id)!, status: "succeeded", actualCreditsUsed: 20 });
      return { status: 409, body: { error: { message: "This generation already finished" } } };
    };
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    // the published plan wins: it is selected, and nothing says "cancelled"
    expect(await screen.findByText("Viewing version 2", {}, WAIT)).toBeInTheDocument();
    expect(await screen.findByText("Generation complete")).toBeInTheDocument();
    expect(screen.queryByText(/This generation was cancelled/)).not.toBeInTheDocument();
  });

  it("says the outcome is uncertain when the cancel request itself fails, and does not claim cancellation", async () => {
    const w = makeWorld();
    stub(w);
    renderPanel();
    await startJob();
    w.cancelReply = () => ({ status: 500, body: { error: { message: "boom" } } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText(/couldn't confirm whether the cancellation went through/i)).toBeInTheDocument();
    expect(screen.queryByText(/This generation was cancelled/)).not.toBeInTheDocument();
  });
});

describe("result handoff, regeneration and failure", () => {
  it("selects EXACTLY the plan whose generationJobId is the job's, not the newest or highest version", async () => {
    const w = makeWorld([plan(3, { generationJobId: "someone-else" }), plan(2), plan(1)]);
    stub(w);
    renderPanel();
    await startJob();
    // the job's plan (v4) is listed BELOW a newer, unrelated v5, so picking by recency or by highest version would choose the wrong plan
    w.plans = [
      plan(5, { generationJobId: "unrelated-job" }),
      plan(4, { generationJobId: "job-1" }),
      plan(3, { generationJobId: "someone-else" }),
      plan(2),
      plan(1),
    ];
    w.jobs.set("job-1", { ...w.jobs.get("job-1")!, status: "succeeded", actualCreditsUsed: 12 });
    expect(await screen.findByText("Viewing version 4", {}, WAIT)).toBeInTheDocument();
    expect(screen.queryByText("Viewing version 5")).not.toBeInTheDocument();
    expect(screen.getByText(/Version 4 is ready for review below. It is not approved./)).toBeInTheDocument();
    // nothing was approved or rendered automatically
    expect(w.calls.filter((c) => c.method === "POST" && /\/(approve|render|decisions)$/.test(c.url))).toHaveLength(0);
  });

  it("when the plan is not listed yet it re-reads the list a bounded number of times, starts no new job, then offers Check again", async () => {
    const w = makeWorld([plan(1)]);
    stub(w);
    renderPanel();
    await startJob();
    w.jobs.set("job-1", { ...w.jobs.get("job-1")!, status: "succeeded" });
    expect(await screen.findByText(/its plan is not in the version list yet/, {}, WAIT)).toBeInTheDocument();
    expect(w.jobsCreated).toBe(1);
    // an unrelated newer plan is NOT adopted as the result
    expect(screen.queryByText("Viewing version 2")).not.toBeInTheDocument();
    w.plans = [plan(2, { generationJobId: "job-1" }), plan(1)];
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Viewing version 2", {}, WAIT)).toBeInTheDocument();
    expect(w.jobsCreated).toBe(1);
  });

  it("leaves the user's current selection alone after a failed job and shows the generic failure", async () => {
    const w = makeWorld([plan(2), plan(1)]);
    stub(w);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Select version 1" }));
    await startJob();
    w.jobs.set("job-1", { ...w.jobs.get("job-1")!, status: "failed", errorCode: "PROVIDER_FAILURE", errorMessage: "internal provider detail" });
    expect(await screen.findByText(/couldn't complete this generation/i, {}, WAIT)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/internal provider detail|PROVIDER_FAILURE/);
    expect(screen.getByText("Viewing version 1")).toBeInTheDocument();
    expect(await generateBtn()).toBeEnabled();
    expect(w.jobsCreated).toBe(1); // never retried automatically
  });

  it("regeneration asks for a NEW quote and consent and starts a NEW job; existing versions stay", async () => {
    const w = makeWorld([plan(1)]);
    stub(w);
    renderPanel();
    await startJob();
    w.plans = [plan(2, { generationJobId: "job-1" }), plan(1)];
    w.jobs.set("job-1", { ...w.jobs.get("job-1")!, status: "succeeded", actualCreditsUsed: 10 });
    await screen.findByText("Viewing version 2", {}, WAIT);

    fireEvent.click(await enabledGenerateBtn("Regenerate slide plan"));
    await confirmBtn();
    expect(w.quotes).toBe(2);
    expect(w.jobsCreated).toBe(1); // no job without the second consent
    fireEvent.click(screen.getByRole("button", { name: "Confirm and generate" }));
    await screen.findByText("Queued");
    expect(w.jobsCreated).toBe(2);
    const [first, second] = posts(w, "/jobs").map((c) => c.body as { quoteId: string; idempotencyKey: string });
    expect(second!.quoteId).not.toBe(first!.quoteId);
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
    expect(screen.getByRole("navigation", { name: "Slide plan versions" })).toBeInTheDocument();
  });
});

describe("availability gate and structured errors", () => {
  it("shows sanitized unavailable copy for 503 SLIDE_PLAN_UNAVAILABLE: one quote request, no job, no fallback, existing plans intact", async () => {
    const w = makeWorld([plan(1)]);
    w.quoteReply = () => ({
      status: 503,
      body: { error: { message: "PRODUCTION_EXECUTION_READY=false stack trace at secret.ts:1", code: "SLIDE_PLAN_UNAVAILABLE" } },
    });
    stub(w);
    renderPanel();
    fireEvent.click(await enabledGenerateBtn("Regenerate slide plan"));
    expect(await screen.findByText(/Slide plan generation is currently unavailable/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/PRODUCTION_EXECUTION_READY|stack trace|secret\.ts/);
    await new Promise((r) => setTimeout(r, 300));
    expect(w.quotes).toBe(1); // not repeated
    expect(w.jobsCreated).toBe(0);
    // no fallback to the development fixture (a POST to the lesson's slide-plans base)
    expect(w.calls.filter((c) => c.method === "POST" && /\/slide-plans$/.test(c.url))).toHaveLength(0);
    expect(screen.getByText("Viewing version 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Regenerate slide plan" })).toBeEnabled(); // recoverable
  });

  it("uses the structured code for script prerequisites, not the message text", async () => {
    const w = makeWorld();
    stub(w);
    renderPanel();
    for (const [code, text] of [
      ["NO_APPROVED_SCRIPT", /Approve this lesson's script first/],
      ["SCRIPT_STALE", /script is out of date/],
      ["SCRIPT_INVALID", /can't be turned into a slide plan/],
    ] as const) {
      w.quoteReply = () => ({ status: 400, body: { error: { message: "unrelated server wording", code } } });
      fireEvent.click(await enabledGenerateBtn());
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(screen.queryByText(/unrelated server wording/)).not.toBeInTheDocument();
    }
    expect(w.jobsCreated).toBe(0);
  });
});

describe("durable active-job recovery", () => {
  it("restores a running job after a reload from the server: status, polling and Cancel come back, and Generate is not offered", async () => {
    const w = makeWorld([plan(1)]);
    const running = job("job-7", "running");
    w.jobs.set("job-7", running);
    w.active["lesson-1"] = running;
    stub(w);
    const first = renderPanel();
    expect(await screen.findByText("Running")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" }).className).toContain("bg-danger");
    expect(screen.queryByRole("button", { name: /^(Generate|Regenerate) slide plan$/ })).not.toBeInTheDocument();
    expect(w.quotes).toBe(0);
    expect(w.jobsCreated).toBe(0);
    first.unmount();

    // a second "reload" recovers it again from the server alone
    renderPanel();
    expect(await screen.findByText("Running")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText(/This generation was cancelled/);
    expect(w.calls.filter((c) => c.url === "/api/generation/jobs/job-7/cancel")).toHaveLength(1);
  });

  it("recovers the conflicting job when a start is refused with ACTIVE_JOB_EXISTS, and never submits again", async () => {
    const w = makeWorld();
    stub(w);
    renderPanel();
    await generateBtn();
    // another tab/device starts a job after this page loaded
    const other = job("job-other", "running");
    w.jobs.set("job-other", other);
    w.jobReply = () => {
      w.active["lesson-1"] = other;
      return { status: 409, body: { error: { message: "A slide plan is already being generated", code: "ACTIVE_JOB_EXISTS" } } };
    };
    fireEvent.click(await requestQuote());
    expect(await screen.findByText("Running", {}, WAIT)).toBeInTheDocument();
    expect(w.jobsCreated).toBe(1);
    expect(screen.queryByLabelText("Generation quote")).not.toBeInTheDocument();
  });

  it("handles the conflicting job finishing before it can be recovered: refreshes, explains, starts nothing", async () => {
    const w = makeWorld([plan(1)]);
    stub(w);
    renderPanel();
    await generateBtn();
    w.jobReply = () => ({ status: 409, body: { error: { message: "x", code: "ACTIVE_JOB_EXISTS" } } }); // active lookup stays null
    fireEvent.click(await requestQuote());
    expect(await screen.findByText(/has just finished/)).toBeInTheDocument();
    expect(w.jobsCreated).toBe(1);
    expect(await enabledGenerateBtn("Regenerate slide plan")).toBeEnabled();
  });

  it("terminal-state race: a remembered job id that already succeeded is read back and its plan bound exactly", async () => {
    const w = makeWorld([plan(2, { generationJobId: "job-9" }), plan(1)]);
    w.jobs.set("job-9", job("job-9", "succeeded", { actualCreditsUsed: 8 }));
    window.localStorage.setItem(HINT_KEY, "job-9");
    stub(w);
    renderPanel();
    // default selection would also be v2 here, so make the binding observable through its notice
    expect(await screen.findByText(/Version 2 is ready for review below/, {}, WAIT)).toBeInTheDocument();
    expect(window.localStorage.getItem(HINT_KEY)).toBeNull();
    expect(w.jobsCreated).toBe(0);
  });

  it("recovers when the active job turns terminal while it is being recovered, and binds its plan exactly", async () => {
    const w = makeWorld([plan(2, { generationJobId: "job-7" }), plan(1)]);
    w.active["lesson-1"] = job("job-7", "running"); // the lookup still saw it running...
    w.jobs.set("job-7", job("job-7", "succeeded", { actualCreditsUsed: 9 })); // ...but it is already finished when read
    stub(w);
    renderPanel();
    expect(await screen.findByText(/Version 2 is ready for review below/, {}, WAIT)).toBeInTheDocument();
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(w.jobsCreated).toBe(0);
  });

  it("blocks a new generation while the server reports an active job in an unusual state, and shows no raw internals", async () => {
    const w = makeWorld();
    w.active["lesson-1"] = job("job-c", "cancel_requested");
    stub(w);
    renderPanel();
    expect(await screen.findByText(/still being finalized on the server \(cancel requested\)/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Generate|Regenerate) slide plan$/ })).not.toBeInTheDocument();
  });
});

describe("stale or incorrect recovery hints", () => {
  const cases: [string, GenerationJob | null, SlidePlanSummary[]][] = [
    ["another lesson's RUNNING job of the same course and stage", job("job-o", "running"), [plan(1)]],
    ["another lesson's SUCCEEDED job (no plan of this lesson carries its id)", job("job-o", "succeeded"), [plan(1)]],
    ["a failed job", job("job-o", "failed", { errorCode: "PROVIDER_FAILURE" }), [plan(1)]],
    ["a cancelled job", job("job-o", "cancelled"), [plan(1)]],
    ["a job of another stage", job("job-o", "succeeded", { stage: "script" }), [plan(1, { generationJobId: "job-o" })]],
    ["a job of another course", job("job-o", "succeeded", { courseId: "course-9" }), [plan(1, { generationJobId: "job-o" })]],
    ["a job the server cannot show (unknown or another account's)", null, [plan(1)]],
  ];
  it.each(cases)("drops %s: nothing is adopted, shown, cancellable or selected, and the hint is consumed", async (_label, hinted, plans) => {
    const w = makeWorld(plans);
    if (hinted) w.jobs.set("job-o", hinted);
    window.localStorage.setItem(HINT_KEY, "job-o");
    stub(w);
    renderPanel();
    await enabledGenerateBtn(); // the server's active-job answer (none) has been rendered, so the one-shot hint check has been triggered
    await waitFor(() => expect(window.localStorage.getItem(HINT_KEY)).toBeNull());
    // The hint is consumed BEFORE its async validation runs, so "consumed" proves nothing about the outcome. Wait for the validation itself to finish:
    // the hinted job was read back, and (only when it passes the job-level checks) the plan list was re-read to look for its plan.
    await waitFor(() => expect(w.answered).toContain("GET /api/generation/jobs/job-o"));
    if (hinted && hinted.status === "succeeded" && hinted.courseId === "course-1" && hinted.stage === "slide_plan") {
      await waitFor(() => expect(answeredCount(w, /^GET .*\/lessons\/lesson-1\/slide-plans$/)).toBeGreaterThanOrEqual(2)); // initial list + the validation's re-read
    }
    await settle();
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    expect(screen.queryByText("Generation complete")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(screen.queryByText(/ready for review below/)).not.toBeInTheDocument();
    expect(screen.queryByText(/its plan is not in the version list yet/)).not.toBeInTheDocument();
    expect(w.calls.filter((c) => c.method === "POST")).toHaveLength(0); // nothing cancelled, quoted or started
    expect(screen.getByRole("button", { name: /^(Generate|Regenerate) slide plan$/ })).toBeEnabled();
  });

  it("never reads another account's hint (the key is scoped to the signed-in user)", async () => {
    const w = makeWorld([plan(2, { generationJobId: "job-o" }), plan(1)]);
    w.jobs.set("job-o", job("job-o", "succeeded"));
    window.localStorage.setItem("slide-plan-job-hint:user-2:course-1:lesson-1", "job-o");
    stub(w);
    renderPanel();
    await enabledGenerateBtn(); // the active-job lookup has completed and rendered: the hint check has run, and found no hint for THIS user
    await settle();
    expect(w.calls.some((c) => c.url === "/api/generation/jobs/job-o")).toBe(false);
    expect(screen.queryByText(/ready for review below/)).not.toBeInTheDocument();
    expect(window.localStorage.getItem("slide-plan-job-hint:user-2:course-1:lesson-1")).toBe("job-o"); // untouched
  });

  it("never lets the hint override the server: with an active job on the server, the hint is not used at all", async () => {
    const w = makeWorld([plan(1)]);
    w.active["lesson-1"] = job("job-7", "running");
    w.jobs.set("job-7", job("job-7", "running"));
    w.jobs.set("job-o", job("job-o", "succeeded"));
    window.localStorage.setItem(HINT_KEY, "job-o");
    stub(w);
    renderPanel();
    expect(await screen.findByText("Running")).toBeInTheDocument();
    expect(w.calls.some((c) => c.url === "/api/generation/jobs/job-o")).toBe(false);
  });

  it("keeps working when browser storage throws on every access", async () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    const rm = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("denied");
    });
    try {
      const w = makeWorld();
      stub(w);
      renderPanel();
      await startJob();
      w.plans = [plan(1, { generationJobId: "job-1" })];
      w.jobs.set("job-1", { ...w.jobs.get("job-1")!, status: "succeeded" });
      expect(await screen.findByText(/Version 1 is ready for review below/, {}, WAIT)).toBeInTheDocument();
    } finally {
      get.mockRestore();
      set.mockRestore();
      rm.mockRestore();
    }
  });
});

describe("scoping", () => {
  it("does not carry a lesson's job, quote or selection into another lesson, and asks the server per lesson", async () => {
    const w = makeWorld([plan(1)]);
    const running = job("job-7", "running");
    w.jobs.set("job-7", running);
    w.active["lesson-1"] = running;
    stub(w);
    const view = renderPanel("lesson-1");
    expect(await screen.findByText("Running")).toBeInTheDocument();

    view.switchLesson("lesson-2");
    await screen.findByRole("button", { name: "Generate slide plan" }); // lesson-2 has no plans and no job
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Viewing version/)).not.toBeInTheDocument();
    expect(w.activeJobFetchLessons).toEqual(expect.arrayContaining(["lesson-1", "lesson-2"]));
    expect(w.jobsCreated).toBe(0);
  });

  it("ignores a slow answer from the previous lesson that arrives after navigating away", async () => {
    const w = makeWorld([plan(1)]);
    const running = job("job-7", "running");
    w.jobs.set("job-7", running);
    w.active["lesson-1"] = running;
    let release!: () => void;
    w.hold["lesson-1"] = new Promise<void>((r) => {
      release = r;
    });
    stub(w);
    const view = renderPanel("lesson-1");
    await waitFor(() => expect(w.activeJobFetchLessons).toContain("lesson-1"));
    view.switchLesson("lesson-2");
    await screen.findByRole("button", { name: "Generate slide plan" });
    const lesson1Answers = () => answeredCount(w, /lessons\/lesson-1\/slide-plans\/active-job$/);
    expect(lesson1Answers()).toBe(0); // still held
    release(); // lesson-1's "a job is running" answer lands now, under lesson-2
    await waitFor(() => expect(lesson1Answers()).toBe(1)); // it has really been delivered to the (now lesson-2) panel
    await settle();
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Generate slide plan" })).toBeEnabled();
    expect(w.calls.some((c) => c.url === "/api/generation/jobs/job-7")).toBe(false); // lesson-1's job was never followed or cancellable here
  });
});
