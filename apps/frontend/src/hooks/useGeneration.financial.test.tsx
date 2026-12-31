/**
 * UX-3B.2-B: financial synchronization through the REAL `useStartGeneration` (all 11 workflows share it) against a strict-allowlist fake
 * API whose balance changes server-side. The visible numbers come only from `GET /api/billing/balance`; assertions check them and
 * bounded request counts, never only that something was invalidated.
 */
import { StrictMode } from "react";
import { MemoryRouter } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreditPill } from "@/components/layout/CreditPill";
import {
  MAX_RECONCILE_ATTEMPTS,
  endFinancialSession,
  getKnownJobs,
  getUnresolvedFinancialKeys,
  isKnownJob,
  resumeUnresolvedFinancials,
} from "@/hooks/financialSync";
import { workspaceBalanceKey } from "@/hooks/useBilling";
import {
  BALANCE_REQUEST,
  BalanceProbe,
  Boundary,
  Harness,
  Providers,
  QUOTE_REQUEST,
  START_REQUEST,
  createServer,
  deferred,
  disposeClients,
  installApi,
  makeClient,
  pollJob,
  renderWithClient,
  type FakeServer,
  type StartBehavior,
} from "@/hooks/financialTestHarness";

let server: FakeServer;

beforeEach(() => {
  server = createServer();
  installApi(server);
});
afterEach(() => {
  const unexpected = server.unexpected;
  cleanup();
  disposeClients();
  vi.unstubAllGlobals();
  expect(unexpected, "requests the test did not allow").toEqual([]);
});

/** One macrotask, so queued microtasks (the coalesced refresh pass) and their requests have been issued. Not a delay. */
const idle = () =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
const balance = () => screen.getByTestId("balance-a");

async function mount(ui = <Harness />) {
  const client = makeClient();
  renderWithClient(ui, client);
  await waitFor(() => expect(balance()).toHaveTextContent("100/0"));
  return client;
}
const clickStart = (label = "a") => fireEvent.click(screen.getByText(`start-${label}`));

describe("start: reservation visibility", () => {
  it("a successful start makes the reserved credits visible, with one refresh", async () => {
    await mount();
    expect(server.count(BALANCE_REQUEST)).toBe(1);
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(2);
    expect(server.count(START_REQUEST)).toBe(1);
  });

  it("a start followed by terminal succeeded shows the charge and the released remainder, with one refresh per event", async () => {
    const onSucceeded = vi.fn();
    const client = await mount(<Harness onSucceeded={onSucceeded} />);
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    server.settle("job-1", "succeeded");
    await pollJob(client, "job-1");
    await waitFor(() => expect(balance()).toHaveTextContent("70/0"));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(3);
    expect(onSucceeded).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "failed_validation", "cancelled"] as const)("terminal %s releases the reservation in the display and runs no result callback", async (outcome) => {
    const onSucceeded = vi.fn();
    const client = await mount(<Harness onSucceeded={onSucceeded} />);
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    server.settle("job-1", outcome);
    await pollJob(client, "job-1");
    await waitFor(() => expect(balance()).toHaveTextContent("100/0"));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(3);
    expect(onSucceeded).not.toHaveBeenCalled();
  });

  it("repeated terminal observations of the same job refresh the balance once", async () => {
    const onSucceeded = vi.fn();
    const client = await mount(<Harness onSucceeded={onSucceeded} />);
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    server.settle("job-1", "succeeded");
    await pollJob(client, "job-1");
    await pollJob(client, "job-1");
    await pollJob(client, "job-1");
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(3);
    expect(onSucceeded).toHaveBeenCalledTimes(1);
  });

  it("the financial refresh runs BEFORE the result callback (the job has already left the known-job registry when the callback runs)", async () => {
    const client = makeClient();
    const registeredInCallback: boolean[] = [];
    renderWithClient(<Harness onSucceeded={(job) => registeredInCallback.push(isKnownJob(client, job.id))} />, client);
    await waitFor(() => expect(balance()).toHaveTextContent("100/0"));
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    expect(isKnownJob(client, "job-1")).toBe(true);
    server.settle("job-1", "succeeded");
    await pollJob(client, "job-1");
    // `refetchQueries` resolves once the cache holds the terminal job, but TanStack delivers observer notifications on a `setTimeout(0)`
    // (notifyManager's default scheduler) and React then runs the passive effects, so the callback has not necessarily run yet. Wait for
    // exactly one observation, then let any further effect/notification settle and require it is still exactly one, registered-state false.
    await waitFor(() => expect(registeredInCallback).toEqual([false]));
    await idle();
    expect(registeredInCallback).toEqual([false]);
  });

  it("an idempotent replay (the same job returned again) does not refresh again", async () => {
    await mount();
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    server.startBehavior = "replay";
    server.replayJobId = "job-1";
    clickStart();
    await waitFor(() => expect(server.count(START_REQUEST)).toBe(2));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(2);
    expect(balance()).toHaveTextContent("60/40"); // nothing was reserved a second time
  });

  it("a registered job's registration is not repeated by the first active observation (start and observation share one 'reserved' event)", async () => {
    const client = await mount();
    clickStart();
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1:queued"));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(2);
    expect(getKnownJobs(client)).toEqual([{ id: "job-1", suspended: false }]);
  });
});

describe("cancel", () => {
  it("a confirmed cancellation refreshes once, and the later terminal observation does not repeat it", async () => {
    const client = await mount();
    clickStart();
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1:queued"));
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    fireEvent.click(screen.getByText("cancel-a"));
    await waitFor(() => expect(balance()).toHaveTextContent("100/0"));
    await pollJob(client, "job-1"); // polling now observes the same cancelled job
    await idle();
    expect(server.count("POST /api/generation/jobs/job-1/cancel")).toBe(1);
    expect(server.count(BALANCE_REQUEST)).toBe(3);
  });

  it("a refused cancellation (409) refreshes without consuming the job's terminal event", async () => {
    const client = await mount();
    clickStart();
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1:queued"));
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    server.cancelBehavior = "conflict";
    fireEvent.click(screen.getByText("cancel-a"));
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(3));
    expect(balance()).toHaveTextContent("60/40"); // nothing changed server-side
    server.settle("job-1", "succeeded"); // the job really finishes afterwards
    await pollJob(client, "job-1");
    await waitFor(() => expect(balance()).toHaveTextContent("70/0"));
    expect(server.count(BALANCE_REQUEST)).toBe(4);
  });

  it("an uncertain cancellation (network failure) refreshes once", async () => {
    await mount();
    clickStart();
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1:queued"));
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    server.cancelBehavior = "network";
    fireEvent.click(screen.getByText("cancel-a"));
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(3));
    await idle();
    expect(server.count("POST /api/generation/jobs/job-1/cancel")).toBe(1);
    expect(server.count(BALANCE_REQUEST)).toBe(3);
  });
});

describe("start failures", () => {
  it.each<[string, StartBehavior, number]>([
    ["HTTP 402 refreshes the balance once", { status: 402, message: "Insufficient credits" }, 2],
    ["HTTP 409 without a code (quote already used) refreshes once", { status: 409, message: "This quote has already been used to create a job" }, 2],
    ["HTTP 409 SCRIPT_CHANGED does not refresh", { status: 409, code: "SCRIPT_CHANGED", message: "script changed" }, 1],
    ["HTTP 409 ACTIVE_JOB_EXISTS does not refresh (adoption reconciles it)", { status: 409, code: "ACTIVE_JOB_EXISTS", message: "active job" }, 1],
    ["verified availability gate (503 SLIDE_PLAN_UNAVAILABLE) does not refresh", { status: 503, code: "SLIDE_PLAN_UNAVAILABLE", message: "unavailable" }, 1],
    ["an arbitrary 503 is ambiguous and refreshes once", { status: 503, message: "bad gateway" }, 2],
    ["HTTP 500 is ambiguous and refreshes once", { status: 500, message: "server error" }, 2],
    ["HTTP 400 (invalid or expired quote) does not refresh", { status: 400, code: "INVALID_QUOTE", message: "invalid quote" }, 1],
    ["HTTP 404 does not refresh", { status: 404, message: "Quote not found" }, 1],
    ["HTTP 401 does not refresh", { status: 401, message: "Unauthorized" }, 1],
    ["a network failure is ambiguous and refreshes once", "network", 2],
    ["a 2xx response with an unreadable body is ambiguous and refreshes once", "unreadable", 2],
  ])("%s", async (_label, behavior, expectedBalanceRequests) => {
    await mount();
    server.startBehavior = behavior;
    clickStart();
    await waitFor(() => expect(server.count(START_REQUEST)).toBe(1));
    await idle();
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(expectedBalanceRequests);
    expect(server.count(START_REQUEST)).toBe(1); // never retried automatically
    expect(screen.getByTestId("job-a")).toHaveTextContent("none");
  });

  it("HTTP 402 shows the authoritative balance and keeps the existing error message", async () => {
    await mount();
    server.available = 20; // the real balance had dropped below what the stale display showed
    server.startBehavior = { status: 402, message: "Insufficient credits" };
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("20/0"));
    expect(screen.getByTestId("error-a")).toHaveTextContent("Insufficient credits");
  });

  it("a quote request alone does not refresh the balance", async () => {
    await mount();
    fireEvent.click(screen.getByText("quote-a"));
    await waitFor(() => expect(server.count(QUOTE_REQUEST)).toBe(1));
    await idle();
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(1);
    expect(server.count(START_REQUEST)).toBe(0);
  });

  it("a failed balance refresh never turns a started job into a failed start", async () => {
    await mount();
    server.balanceFailure = true;
    clickStart();
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1"));
    // the one initial read plus the bounded reconciliation attempts (UX-3B.2-D), and nothing beyond them
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(1 + MAX_RECONCILE_ATTEMPTS));
    await idle();
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(1 + MAX_RECONCILE_ATTEMPTS);
    expect(screen.getByTestId("error-a").textContent).toBe(""); // no start error: the job was started
    expect(balance()).toHaveTextContent("100/0"); // the last real value is kept, nothing is invented
  });
});

describe("adoption", () => {
  it("adopting an ACTIVE job reconciles once on its first active observation, then settles it at its terminal state", async () => {
    server.available = 60;
    server.reserved = 40;
    server.jobs.set("job-adopt", "running");
    const client = makeClient();
    renderWithClient(<Harness />, client);
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    fireEvent.click(screen.getByText("adopt-a"));
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-adopt:running"));
    expect(isKnownJob(client, "job-adopt")).toBe(true);
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(2));
    server.settle("job-adopt", "succeeded");
    await pollJob(client, "job-adopt");
    await waitFor(() => expect(balance()).toHaveTextContent("70/0"));
    expect(server.count(BALANCE_REQUEST)).toBe(3);
    expect(isKnownJob(client, "job-adopt")).toBe(false);
  });

  it("adopting an already TERMINAL job takes only the terminal path, with the result callback once", async () => {
    server.available = 70;
    server.reserved = 0;
    server.jobs.set("job-adopt", "succeeded");
    const onSucceeded = vi.fn();
    renderWithClient(<Harness onSucceeded={onSucceeded} />);
    await waitFor(() => expect(balance()).toHaveTextContent("70/0"));
    fireEvent.click(screen.getByText("adopt-a"));
    await waitFor(() => expect(onSucceeded).toHaveBeenCalledTimes(1));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(2);
  });

  it("adopting a second job registers it next to the first one without duplicating either", async () => {
    const client = await mount();
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    server.jobs.set("job-adopt", "running");
    expect(getKnownJobs(client)).toHaveLength(1);
    fireEvent.click(screen.getByText("adopt-a"));
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-adopt:running"));
    expect(getKnownJobs(client).map((job) => job.id)).toEqual(["job-1", "job-adopt"]);
  });
});

describe("concurrency, registration and sessions", () => {
  it("two concurrent jobs settle independently", async () => {
    const client = makeClient();
    renderWithClient(
      <>
        <Harness label="a" stage="strategy" />
        <Harness label="b" stage="research" showBalance={false} />
      </>,
      client,
    );
    await waitFor(() => expect(balance()).toHaveTextContent("100/0"));
    clickStart("a");
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    clickStart("b");
    await waitFor(() => expect(balance()).toHaveTextContent("20/80"));
    expect(getKnownJobs(client).map((job) => job.id)).toEqual(["job-1", "job-2"]);

    server.settle("job-1", "succeeded");
    await pollJob(client, "job-1");
    await waitFor(() => expect(balance()).toHaveTextContent("30/40"));
    expect(getKnownJobs(client).map((job) => job.id)).toEqual(["job-2"]);

    server.settle("job-2", "failed");
    await pollJob(client, "job-2");
    await waitFor(() => expect(balance()).toHaveTextContent("70/0"));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(5);
    expect(getKnownJobs(client)).toEqual([]);
  });

  it("registers the job from the start response, before its first status poll has answered", async () => {
    const jobGate = deferred<void>();
    server.jobGate = jobGate.promise;
    const client = await mount();
    clickStart();
    await waitFor(() => expect(isKnownJob(client, "job-1")).toBe(true));
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    expect(screen.getByTestId("job-a")).toHaveTextContent("job-1"); // followed, but no status has arrived yet
    expect(screen.getByTestId("job-a")).not.toHaveTextContent("queued");
    jobGate.resolve();
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1:queued"));
  });

  it("a start response that arrives after the session ended neither registers the job nor refreshes balances", async () => {
    const startGate = deferred<void>();
    server.startGate = startGate.promise;
    server.jobGate = deferred<void>().promise; // the job is never observed here: only the START response is under test
    const client = await mount();
    clickStart();
    await waitFor(() => expect(server.count(START_REQUEST)).toBe(1)); // the request is in flight
    endFinancialSession(client); // logout / user change while it is pending
    startGate.resolve();
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1"));
    await idle();
    await idle();
    expect(getKnownJobs(client)).toEqual([]);
    expect(server.count(BALANCE_REQUEST)).toBe(1);
  });

  it("React StrictMode neither duplicates registrations nor repeats a financial event", async () => {
    const client = makeClient();
    render(
      <StrictMode>
        <Providers client={client}>
          <Harness />
        </Providers>
      </StrictMode>,
    );
    await waitFor(() => expect(balance()).toHaveTextContent("100/0"));
    const base = server.count(BALANCE_REQUEST);
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(base + 1);
    expect(getKnownJobs(client)).toHaveLength(1);
    server.settle("job-1", "succeeded");
    await pollJob(client, "job-1");
    await waitFor(() => expect(balance()).toHaveTextContent("70/0"));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(base + 2);
    expect(getKnownJobs(client)).toEqual([]);
  });
});

describe("start: malformed SUCCESSFUL responses (UX-3B.2-D)", () => {
  it.each<[string, StartBehavior]>([
    ["HTTP 200 with {}", { body: {}, status: 200 }],
    ["HTTP 200 with a body that is null", { body: null, status: 200 }],
    ["HTTP 201 with a null job", { body: { job: null } }],
    ["HTTP 201 with a job that has no id", { body: { job: {} } }],
    ["HTTP 201 with an empty job id", { body: { job: { id: "" } } }],
    ["HTTP 201 with a numeric job id", { body: { job: { id: 7 } } }],
  ])("%s is an ambiguous start: one POST, one bounded refresh, nothing registered, the generic error", async (_label, behavior) => {
    const client = await mount();
    server.startBehavior = behavior;
    clickStart();
    await waitFor(() => expect(server.count(START_REQUEST)).toBe(1));
    await idle();
    await idle();
    expect(server.count(START_REQUEST)).toBe(1); // never retried, no new idempotency key
    expect(server.count(BALANCE_REQUEST)).toBe(2); // the mount read plus ONE reconciliation
    expect(getKnownJobs(client)).toEqual([]);
    expect(screen.getByTestId("job-a")).toHaveTextContent("none");
    expect(screen.getByTestId("error-a")).toHaveTextContent("Could not start this step. Please try again.");
  });

  it("a valid start response is unchanged: registered, followed, one POST, one reservation refresh", async () => {
    const client = await mount();
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    await idle();
    expect(server.count(START_REQUEST)).toBe(1);
    expect(server.count(BALANCE_REQUEST)).toBe(2);
    expect(getKnownJobs(client).map((job) => job.id)).toEqual(["job-1"]);
  });
});

describe("stale session callbacks are fenced (UX-3B.2-D)", () => {
  const sessionOf = async (ui = <Harness />) => {
    const client = await mount(ui);
    clickStart();
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1"));
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    await idle();
    return client;
  };

  it("a cancel that SUCCEEDS after the session ended refreshes nothing", async () => {
    const gate = deferred<void>();
    const client = await sessionOf();
    const base = server.count(BALANCE_REQUEST);
    server.cancelGate = gate.promise;
    fireEvent.click(screen.getByText("cancel-a"));
    await waitFor(() => expect(server.count("POST /api/generation/jobs/job-1/cancel")).toBe(1));
    endFinancialSession(client);
    gate.resolve();
    await idle();
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(base);
    expect(getUnresolvedFinancialKeys(client)).toEqual([]);
  });

  it("a cancel that FAILS after the session ended refreshes nothing", async () => {
    const gate = deferred<void>();
    const client = await sessionOf();
    const base = server.count(BALANCE_REQUEST);
    server.cancelGate = gate.promise;
    server.cancelBehavior = "network";
    fireEvent.click(screen.getByText("cancel-a"));
    await waitFor(() => expect(server.count("POST /api/generation/jobs/job-1/cancel")).toBe(1));
    endFinancialSession(client);
    gate.resolve();
    await idle();
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(base);
  });

  it("a panel observation delivered after the session ended refreshes nothing, while the result callback still runs", async () => {
    const onSucceeded = vi.fn();
    const client = await sessionOf(<Harness onSucceeded={onSucceeded} />);
    const base = server.count(BALANCE_REQUEST);
    endFinancialSession(client);
    server.settle("job-1", "succeeded");
    await pollJob(client, "job-1");
    await waitFor(() => expect(onSucceeded).toHaveBeenCalledTimes(1));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(base);
    expect(getKnownJobs(client)).toEqual([]);
  });

  it("an adoption made by a continuation of an ended session registers and reconciles nothing", async () => {
    const client = await mount();
    endFinancialSession(client);
    server.jobs.set("job-adopt", "running");
    fireEvent.click(screen.getByText("adopt-a"));
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-adopt:running"));
    await idle();
    expect(isKnownJob(client, "job-adopt")).toBe(false);
    expect(server.count(BALANCE_REQUEST)).toBe(1);
  });
});

describe("failed financial refresh recovery through the real hook (UX-3B.2-D)", () => {
  it("a failed reservation refresh keeps the last real balance, makes only the bounded attempts and recovers on a trigger", async () => {
    const client = await mount();
    server.balanceFailCount = MAX_RECONCILE_ATTEMPTS;
    clickStart();
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(1 + MAX_RECONCILE_ATTEMPTS));
    await idle();
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(1 + MAX_RECONCILE_ATTEMPTS);
    expect(balance()).toHaveTextContent("100/0"); // the last real value; nothing is computed on the client
    expect(getUnresolvedFinancialKeys(client)).toEqual([JSON.stringify(workspaceBalanceKey)]);

    await act(async () => {
      resumeUnresolvedFinancials(client);
    });
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    await idle();
    expect(getUnresolvedFinancialKeys(client)).toEqual([]);
    expect(server.count(BALANCE_REQUEST)).toBe(2 + MAX_RECONCILE_ATTEMPTS);
  });

  it("a failed INITIAL balance request that is still in flight when the job starts is followed by an authoritative read", async () => {
    const gate = deferred<void>();
    server.balanceGate = gate.promise;
    server.balanceFailCount = 1;
    const client = makeClient();
    renderWithClient(<Harness />, client);
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(1)); // the initial request is in flight
    clickStart();
    await waitFor(() => expect(server.count(START_REQUEST)).toBe(1));
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(1); // the post-transition read waits for the pre-transition request
    gate.resolve();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    expect(server.count(BALANCE_REQUEST)).toBe(2);
    await idle();
    expect(getUnresolvedFinancialKeys(client)).toEqual([]);
  });

  it("an expanded (ACTIVE) credit history follows start and settlement, and a failed initial history request still gets its follow-up", async () => {
    const gate = deferred<void>();
    server.ledgerGate = gate.promise;
    server.ledgerFailCount = 1;
    const client = makeClient();
    renderWithClient(<Harness showHistory />, client);
    await waitFor(() => expect(server.count("GET /api/billing/ledger")).toBe(1)); // the initial history request is in flight
    await waitFor(() => expect(balance()).toHaveTextContent("100/0"));
    clickStart();
    await waitFor(() => expect(server.count(START_REQUEST)).toBe(1));
    await idle();
    gate.resolve();
    await waitFor(() => expect(screen.getByTestId("history-a")).toHaveTextContent("1")); // the reservation entry
    expect(server.count("GET /api/billing/ledger")).toBe(2);
    server.settle("job-1", "failed");
    await pollJob(client, "job-1");
    await waitFor(() => expect(screen.getByTestId("history-a")).toHaveTextContent("2")); // the release entry
  });

  it("a collapsed (INACTIVE) credit history is never fetched by start, settlement or recovery", async () => {
    const client = await mount();
    clickStart();
    await waitFor(() => expect(balance()).toHaveTextContent("60/40"));
    server.settle("job-1", "succeeded");
    await pollJob(client, "job-1");
    await waitFor(() => expect(balance()).toHaveTextContent("70/0"));
    resumeUnresolvedFinancials(client);
    await idle();
    expect(server.count("GET /api/billing/ledger")).toBe(0);
  });
});

describe("independence and consistency (UX-3B.2-D)", () => {
  it("financial synchronization is independent of a THROWING result callback", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const client = makeClient();
      renderWithClient(
        <>
          <Boundary>
            <Harness
              showBalance={false}
              onSucceeded={() => {
                throw new Error("callback exploded");
              }}
            />
          </Boundary>
          <BalanceProbe label="header" />
        </>,
        client,
      );
      await waitFor(() => expect(screen.getByTestId("probe-header")).toHaveTextContent("100/0"));
      clickStart();
      await waitFor(() => expect(screen.getByTestId("probe-header")).toHaveTextContent("60/40"));
      server.settle("job-1", "succeeded");
      await pollJob(client, "job-1");
      await waitFor(() => expect(screen.getByTestId("boundary-caught")).toBeInTheDocument()); // the callback really threw
      await waitFor(() => expect(screen.getByTestId("probe-header")).toHaveTextContent("70/0")); // and the balance is still authoritative
      await idle();
      expect(server.count(BALANCE_REQUEST)).toBe(3);
      expect(getKnownJobs(client)).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("the header pill and the pages that read the shared balance (Dashboard, Billing) show the same authoritative balance with one request per event", async () => {
    const client = makeClient();
    renderWithClient(
      <MemoryRouter>
        <CreditPill />
        <BalanceProbe label="dashboard" />
        <BalanceProbe label="billing" />
        <Harness showBalance={false} />
      </MemoryRouter>,
      client,
    );
    await screen.findByRole("link", { name: /Credits: 100 available/ });
    expect(server.count(BALANCE_REQUEST)).toBe(1); // three consumers, one cache entry, one request
    clickStart();
    await screen.findByRole("link", { name: /Credits: 60 available/ });
    expect(screen.getByTestId("probe-dashboard")).toHaveTextContent("60/40");
    expect(screen.getByTestId("probe-billing")).toHaveTextContent("60/40");
    server.settle("job-1", "succeeded");
    await pollJob(client, "job-1");
    await screen.findByRole("link", { name: /Credits: 70 available/ });
    expect(screen.getByTestId("probe-dashboard")).toHaveTextContent("70/0");
    expect(screen.getByTestId("probe-billing")).toHaveTextContent("70/0");
    await idle();
    expect(server.count(BALANCE_REQUEST)).toBe(3);
  });
});
