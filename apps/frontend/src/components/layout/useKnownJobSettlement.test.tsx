/**
 * UX-3B.2-B: the AppShell known-job observer. A persistent header (`Shell`) stays mounted while a generation panel comes and goes, exactly
 * like AppShell around its routes. Fake timers drive the polling cadence; the fake API is a strict allowlist whose balance changes
 * server-side, and every assertion is on the visible header balance or on a bounded request count.
 */
import { StrictMode, useState, type ReactNode } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import { useWorkspaceBalance } from "@/hooks/useBilling";
import { workspaceBalanceKey } from "@/hooks/useBilling";
import {
  MAX_CONSECUTIVE_POLL_FAILURES,
  MAX_RECONCILE_ATTEMPTS,
  captureFinancialSession,
  endFinancialSession,
  getKnownJobs,
  getUnresolvedFinancialKeys,
  isCurrentFinancialSession,
  isKnownJob,
  isKnownJobSuspended,
  registerKnownJob,
} from "@/hooks/financialSync";
import {
  BALANCE_REQUEST,
  Harness,
  Providers,
  createServer,
  deferred,
  disposeClients,
  installApi,
  makeClient,
  type FakeServer,
} from "@/hooks/financialTestHarness";
import { renderShell } from "../../../tests/shellHelpers";
import { useKnownJobSettlement } from "./useKnownJobSettlement";

let server: FakeServer;

beforeEach(() => {
  server = createServer();
  installApi(server);
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  const unexpected = server.unexpected;
  cleanup();
  vi.useRealTimers();
  disposeClients();
  vi.unstubAllGlobals();
  expect(unexpected, "requests the test did not allow").toEqual([]);
});

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const header = () => screen.getByTestId("header");
const jobGets = (id = "job-1") => server.requests.filter((request) => request === `GET /api/generation/jobs/${id}`).length;

function Header() {
  const balance = useWorkspaceBalance(true);
  return <span data-testid="header">{balance.data ? `${balance.data.balance.availableCredits}/${balance.data.balance.reservedCredits}` : "unknown"}</span>;
}
function Nav() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate("/panel")}>go-panel</button>
      <button onClick={() => navigate("/elsewhere")}>go-elsewhere</button>
    </>
  );
}
/** Stands in for AppShell: persistent across routes, owns the observer and the header balance. */
function Shell({ userId }: { userId: string }) {
  useKnownJobSettlement(userId);
  return (
    <>
      <Header />
      <Nav />
    </>
  );
}
function Root({ panels, strict = false, client }: { panels: ReactNode; strict?: boolean; client: QueryClient }) {
  const [userId, setUserId] = useState("user-1");
  const [shellMounted, setShellMounted] = useState(true);
  const tree = (
    <Providers client={client}>
      <MemoryRouter initialEntries={["/panel"]}>
        {shellMounted && <Shell userId={userId} />}
        <button onClick={() => setUserId("user-2")}>switch-user</button>
        <button onClick={() => setShellMounted((mounted) => !mounted)}>toggle-shell</button>
        <Routes>
          <Route path="/panel" element={panels} />
          <Route path="*" element={<p>elsewhere</p>} />
        </Routes>
      </MemoryRouter>
    </Providers>
  );
  return strict ? <StrictMode>{tree}</StrictMode> : tree;
}

async function mountTree(panels: ReactNode = <Harness />, strict = false) {
  const client = makeClient();
  render(<Root panels={panels} strict={strict} client={client} />);
  await waitFor(() => expect(header()).not.toHaveTextContent("unknown"));
  return client;
}
async function startAndLeave(client: QueryClient, label = "a") {
  fireEvent.click(screen.getByText(`start-${label}`));
  await waitFor(() => expect(isKnownJob(client, "job-1")).toBe(true));
  await waitFor(() => expect(header()).toHaveTextContent(/60\/40|20\/80/));
}
async function leave() {
  fireEvent.click(screen.getByText("go-elsewhere"));
  await waitFor(() => expect(screen.getByText("elsewhere")).toBeInTheDocument());
}

describe("known-job continuity across navigation", () => {
  it("keeps following a started job after its panel unmounts and settles it when it ends, then stops polling it", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    expect(isKnownJob(client, "job-1")).toBe(true);
    server.settle("job-1", "failed");
    await advance(1600);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    expect(server.count(BALANCE_REQUEST)).toBe(3);
    expect(getKnownJobs(client)).toEqual([]);
    const pollsAtSettlement = jobGets();
    await advance(20_000);
    expect(jobGets()).toBe(pollsAtSettlement);
    expect(server.count(BALANCE_REQUEST)).toBe(3);
  });

  it("settles a job whose panel was left BEFORE the first status poll answered", async () => {
    const jobGate = deferred<void>();
    server.jobGate = jobGate.promise;
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    server.settle("job-1", "failed");
    jobGate.resolve();
    await advance(0);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    expect(getKnownJobs(client)).toEqual([]);
  });

  it("never runs a panel's result callback and shows the charge after a succeeded job", async () => {
    const onSucceeded = vi.fn();
    const client = await mountTree(<Harness onSucceeded={onSucceeded} />);
    await startAndLeave(client);
    await leave();
    server.settle("job-1", "succeeded");
    await advance(1600);
    await waitFor(() => expect(header()).toHaveTextContent("70/0"));
    expect(onSucceeded).not.toHaveBeenCalled();
  });

  it("while the panel is still mounted, shell and panel together poll at the panel's cadence, not double", async () => {
    const client = await mountTree();
    await startAndLeaveFree(client);
    await advance(1600);
    const before = jobGets();
    await advance(6000);
    const delta = jobGets() - before;
    expect(delta).toBeGreaterThanOrEqual(3);
    expect(delta).toBeLessThanOrEqual(5); // four panel ticks; two uncoordinated observers would make about eight
  });

  it("follows two concurrent jobs and settles each one", async () => {
    const client = await mountTree(
      <>
        <Harness label="a" stage="strategy" />
        <Harness label="b" stage="research" showBalance={false} />
      </>,
    );
    fireEvent.click(screen.getByText("start-a"));
    await waitFor(() => expect(header()).toHaveTextContent("60/40"));
    fireEvent.click(screen.getByText("start-b"));
    await waitFor(() => expect(header()).toHaveTextContent("20/80"));
    await leave();
    expect(getKnownJobs(client).map((job) => job.id)).toEqual(["job-1", "job-2"]);
    server.settle("job-1", "succeeded");
    server.settle("job-2", "cancelled");
    await advance(1600);
    await waitFor(() => expect(header()).toHaveTextContent("70/0"));
    expect(getKnownJobs(client)).toEqual([]);
    expect(server.count(BALANCE_REQUEST)).toBeLessThanOrEqual(5);
  });

  it("works under React StrictMode without repeating any financial event", async () => {
    const client = await mountTree(<Harness />, true);
    const base = server.count(BALANCE_REQUEST);
    await startAndLeaveFree(client);
    await leave();
    server.settle("job-1", "failed");
    await advance(1600);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    await advance(2000);
    expect(server.count(BALANCE_REQUEST)).toBe(base + 2);
    expect(getKnownJobs(client)).toEqual([]);
  });

  it("observes an externally registered job, once however many times it is registered", async () => {
    server.available = 60;
    server.reserved = 40;
    server.jobs.set("job-x", "running");
    const client = await mountTree(<span>no panel</span>);
    expect(header()).toHaveTextContent("60/40");
    act(() => {
      registerKnownJob(client, "job-x");
      registerKnownJob(client, "job-x");
    });
    expect(getKnownJobs(client)).toHaveLength(1);
    await advance(1600);
    expect(jobGets("job-x")).toBeLessThanOrEqual(3);
    server.settle("job-x", "failed");
    await advance(1600);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    expect(isKnownJob(client, "job-x")).toBe(false);
  });

  /** Starts the job and stays on the panel (the shell and the panel both observe it). */
  async function startAndLeaveFree(client: QueryClient) {
    fireEvent.click(screen.getByText("start-a"));
    await waitFor(() => expect(isKnownJob(client, "job-1")).toBe(true));
    await waitFor(() => expect(header()).toHaveTextContent("60/40"));
  }
});

describe("statuses that are not settled", () => {
  it.each(["cancel_requested", "paused_for_credits"])("keeps a %s job registered and observed at a slower cadence, without settling it", async (status) => {
    server.available = 60;
    server.reserved = 40;
    server.jobs.set("job-x", status);
    const client = await mountTree(<span>no panel</span>);
    act(() => {
      registerKnownJob(client, "job-x");
    });
    await advance(12_000);
    expect(isKnownJob(client, "job-x")).toBe(true);
    expect(server.count(BALANCE_REQUEST)).toBe(1); // nothing was settled, nothing refreshed
    expect(jobGets("job-x")).toBeLessThanOrEqual(5);
    server.settle("job-x", "failed");
    await advance(5100);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    expect(isKnownJob(client, "job-x")).toBe(false);
  });
});

describe("nonterminal polling fallback while a panel is mounted (UX-3B.2-D)", () => {
  it.each(["cancel_requested", "paused_for_credits"])(
    "a mounted panel does not poll a %s job, so the shell keeps polling it at its slower cadence and settles it afterwards",
    async (status) => {
      const client = await mountTree();
      fireEvent.click(screen.getByText("start-a"));
      await waitFor(() => expect(isKnownJob(client, "job-1")).toBe(true));
      await waitFor(() => expect(header()).toHaveTextContent("60/40"));
      server.jobs.set("job-1", status); // the server moves the job to an unsettled, non-polled status
      await advance(1600);
      await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent(`job-1:${status}`));
      expect(isKnownJob(client, "job-1")).toBe(true); // not terminal: still followed

      const before = jobGets();
      await advance(12_000);
      const delta = jobGets() - before;
      expect(delta).toBeGreaterThanOrEqual(2); // the shell polls although the panel (an observer) is mounted
      expect(delta).toBeLessThanOrEqual(3); // at the slow cadence (5 s), not the panel's 1.5 s
      expect(server.count(BALANCE_REQUEST)).toBe(2); // nothing settled yet, nothing refreshed

      server.settle("job-1", "failed");
      await advance(5100);
      await waitFor(() => expect(header()).toHaveTextContent("100/0"));
      expect(isKnownJob(client, "job-1")).toBe(false);
      const polls = jobGets();
      await advance(20_000);
      expect(jobGets()).toBe(polls); // settled: nobody polls it any more
      expect(server.count(BALANCE_REQUEST)).toBe(3); // one terminal event, however many observers saw it
    },
  );

  it("a RUNNING job is polled at the panel's cadence only: the shell does not add a second poller", async () => {
    const client = await mountTree();
    fireEvent.click(screen.getByText("start-a"));
    await waitFor(() => expect(isKnownJob(client, "job-1")).toBe(true));
    await waitFor(() => expect(header()).toHaveTextContent("60/40"));
    server.jobs.set("job-1", "running");
    await advance(1600);
    await waitFor(() => expect(screen.getByTestId("job-a")).toHaveTextContent("job-1:running"));
    const before = jobGets();
    await advance(6000);
    const delta = jobGets() - before;
    expect(delta).toBeGreaterThanOrEqual(3);
    expect(delta).toBeLessThanOrEqual(5);
  });

  it("a job the server permanently rejected is not followed again when a stale effect registers it", async () => {
    const client = await mountTree(<span>no panel</span>);
    server.jobFailure = { status: 403 };
    act(() => {
      registerKnownJob(client, "job-x");
    });
    await advance(1600);
    await waitFor(() => expect(getKnownJobs(client)).toEqual([]));
    const polls = jobGets("job-x");
    act(() => {
      expect(registerKnownJob(client, "job-x")).toBe(false);
    });
    await advance(30_000);
    expect(jobGets("job-x")).toBe(polls);
    expect(getKnownJobs(client)).toEqual([]);
  });
});

describe("observer handoff without any query-data change (UX-3B.2-D)", () => {
  it("when the panel unmounts the shell takes over although the job's server state, and therefore its cached data, never changes", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    const dataBefore = client.getQueryData(["generation-job", "job-1"]);
    await leave(); // the panel's observer is removed; no status change accompanies it
    const before = jobGets();
    await advance(6000);
    expect(jobGets() - before).toBeGreaterThanOrEqual(3); // polling resumed only because the shell re-evaluated its interval
    expect(client.getQueryData(["generation-job", "job-1"])).toEqual(dataBefore);
    server.settle("job-1", "failed");
    await advance(1600);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
  });
});

describe("polling failures", () => {
  it("rides out transient failures, keeps the job registered and settles it after recovery", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    server.jobFailure = "network";
    await advance(1600);
    await advance(5100);
    expect(isKnownJob(client, "job-1")).toBe(true);
    expect(isKnownJobSuspended(client, "job-1")).toBe(false);
    server.jobFailure = null;
    server.settle("job-1", "succeeded");
    await advance(5100);
    await waitFor(() => expect(header()).toHaveTextContent("70/0"));
    expect(getKnownJobs(client)).toEqual([]);
  });

  it("suspends after repeated transient failures (bounded requests, identity kept, never settled) and a reconnect resumes it", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    server.jobFailure = { status: 503 };
    await advance(1600);
    for (let i = 1; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) await advance(5100);
    expect(isKnownJobSuspended(client, "job-1")).toBe(true);
    expect(isKnownJob(client, "job-1")).toBe(true);
    const requestsAtSuspension = jobGets();
    await advance(60_000);
    expect(jobGets()).toBe(requestsAtSuspension); // no uncontrolled loop
    expect(server.count(BALANCE_REQUEST)).toBe(2); // not settled, no balance polling

    server.jobFailure = null;
    server.settle("job-1", "failed");
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await advance(0);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    expect(getKnownJobs(client)).toEqual([]);
  });

  it("a permanent authorization failure stops following the job without settling or refreshing anything", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    server.jobFailure = { status: 401 };
    await advance(1600);
    await waitFor(() => expect(getKnownJobs(client)).toEqual([]));
    const polls = jobGets();
    await advance(30_000);
    expect(jobGets()).toBe(polls);
    expect(server.count(BALANCE_REQUEST)).toBe(2);
  });

  it("a confirmed job-not-found stops following the job after one best-effort refresh", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    server.jobFailure = { status: 404 };
    await advance(1600);
    await waitFor(() => expect(getKnownJobs(client)).toEqual([]));
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(3));
    const polls = jobGets();
    await advance(30_000);
    expect(jobGets()).toBe(polls);
    expect(server.count(BALANCE_REQUEST)).toBe(3);
  });
});

describe("session boundaries", () => {
  it("ending the session (logout) while a job is being observed stops the observation and refreshes nothing", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    act(() => {
      endFinancialSession(client);
    });
    expect(getKnownJobs(client)).toEqual([]);
    const polls = jobGets();
    server.settle("job-1", "failed");
    await advance(20_000);
    expect(jobGets()).toBe(polls);
    expect(header()).toHaveTextContent("60/40"); // no refresh on behalf of the ended session
    expect(server.count(BALANCE_REQUEST)).toBe(2);
  });

  it("a job response that arrives after the session ended triggers nothing", async () => {
    const jobGate = deferred<void>();
    server.jobGate = jobGate.promise;
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    act(() => {
      endFinancialSession(client);
    });
    server.settle("job-1", "failed");
    jobGate.resolve();
    await advance(2000);
    expect(getKnownJobs(client)).toEqual([]);
    expect(header()).toHaveTextContent("60/40");
    expect(server.count(BALANCE_REQUEST)).toBe(2);
  });

  it("a new authenticated session (another user) does not inherit the previous session's observation", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    fireEvent.click(screen.getByText("switch-user"));
    await waitFor(() => expect(getKnownJobs(client)).toEqual([]));
    const polls = jobGets();
    server.settle("job-1", "failed");
    await advance(20_000);
    expect(jobGets()).toBe(polls);
    expect(header()).toHaveTextContent("60/40");
    expect(server.count(BALANCE_REQUEST)).toBe(2);
  });
});

describe("session lifetime across shell remounts, adoption and StrictMode (UX-3B.2-D)", () => {
  it("an AppShell unmount and remount within the same authenticated session keeps the known job and settles it afterwards", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    const token = captureFinancialSession(client);
    fireEvent.click(screen.getByText("toggle-shell")); // the shell unmounts
    await waitFor(() => expect(screen.queryByTestId("header")).toBeNull());
    expect(isKnownJob(client, "job-1")).toBe(true); // the session continues
    expect(isCurrentFinancialSession(client, token)).toBe(true);
    server.settle("job-1", "failed");
    fireEvent.click(screen.getByText("toggle-shell")); // the shell mounts again, same user
    await advance(1600);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    expect(getKnownJobs(client)).toEqual([]);
    expect(isCurrentFinancialSession(client, token)).toBe(true);
  });

  it("a child that adopts a job during its INITIAL mount registers it in the session, and the shell then follows it", async () => {
    server.available = 60;
    server.reserved = 40;
    server.jobs.set("job-adopt", "running");
    const client = await mountTree(<Harness adoptOnMount="job-adopt" />);
    await waitFor(() => expect(isKnownJob(client, "job-adopt")).toBe(true));
    await leave();
    expect(isKnownJob(client, "job-adopt")).toBe(true);
    server.settle("job-adopt", "failed");
    await advance(1600);
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    expect(getKnownJobs(client)).toEqual([]);
  });

  it("under React StrictMode the session is set up once, and unmounting everything does not end it", async () => {
    const client = await mountTree(<Harness />, true);
    const token = captureFinancialSession(client);
    expect(token).toBe(0); // StrictMode's second render and simulated remount never started a second session
    cleanup();
    expect(isCurrentFinancialSession(client, token)).toBe(true);
    expect(registerKnownJob(client, "job-z", token)).toBe(true);
  });
});

describe("failed financial reconciliation through the real shell observer (UX-3B.2-D)", () => {
  it("a failed terminal reconciliation outlives the job's registration, makes only the bounded requests and is recovered by a reconnect", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    server.balanceFailCount = MAX_RECONCILE_ATTEMPTS;
    server.settle("job-1", "failed");
    await advance(1600);
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(2 + MAX_RECONCILE_ATTEMPTS));
    expect(getKnownJobs(client)).toEqual([]); // the job left the registry ...
    expect(getUnresolvedFinancialKeys(client)).toEqual([JSON.stringify(workspaceBalanceKey)]); // ... the obligation did not
    expect(header()).toHaveTextContent("60/40"); // the last real value, nothing invented
    await advance(60_000);
    expect(server.count(BALANCE_REQUEST)).toBe(2 + MAX_RECONCILE_ATTEMPTS); // no balance polling, no retry loop

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(header()).toHaveTextContent("100/0"));
    await advance(0);
    expect(getUnresolvedFinancialKeys(client)).toEqual([]);
    expect(server.count(BALANCE_REQUEST)).toBe(3 + MAX_RECONCILE_ATTEMPTS);
  });

  it("repeated failure stays bounded: a trigger starts one more episode of at most MAX_RECONCILE_ATTEMPTS requests", async () => {
    const client = await mountTree();
    await startAndLeave(client);
    await leave();
    server.balanceFailure = true; // every balance read fails from now on
    server.settle("job-1", "failed");
    await advance(1600);
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(2 + MAX_RECONCILE_ATTEMPTS));
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(2 + 2 * MAX_RECONCILE_ATTEMPTS));
    await advance(60_000);
    expect(server.count(BALANCE_REQUEST)).toBe(2 + 2 * MAX_RECONCILE_ATTEMPTS);
    expect(getUnresolvedFinancialKeys(client)).toEqual([JSON.stringify(workspaceBalanceKey)]);
    expect(header()).toHaveTextContent("60/40");
  });
});

describe("the real AppShell", () => {
  it("keeps a started job observed across in-app navigation and shows the settled balance in the header", async () => {
    vi.unstubAllGlobals();
    installApi(server, { shell: true });
    const client = makeClient();
    renderShell("/app/panel", { client, extraRoutes: <Route path="/app/panel" element={<Harness />} /> });
    await screen.findByRole("link", { name: /Credits: 100 available/ });
    fireEvent.click(screen.getByText("start-a"));
    await screen.findByRole("link", { name: /Credits: 60 available/ });
    await waitFor(() => expect(isKnownJob(client, "job-1")).toBe(true));

    fireEvent.click(within(screen.getByRole("navigation", { name: "Workspace" })).getByRole("link", { name: "Courses" }));
    await screen.findByRole("heading", { name: "Courses page" });
    expect(screen.queryByText("start-a")).toBeNull();

    server.settle("job-1", "failed");
    await advance(1600);
    await screen.findByRole("link", { name: /Credits: 100 available/ });
    expect(getKnownJobs(client)).toEqual([]);
  });

  /** The real shell + AuthProvider + AppLayout with a generation panel route; returns the client. Sign-in/out goes through the fake API. */
  async function mountRealShell() {
    vi.unstubAllGlobals();
    installApi(server, { shell: true });
    const client = makeClient();
    renderShell("/app/panel", { client, extraRoutes: <Route path="/app/panel" element={<Harness />} /> });
    await screen.findByRole("link", { name: /Credits: 100 available/ });
    fireEvent.click(screen.getByText("start-a"));
    await screen.findByRole("link", { name: /Credits: 60 available/ });
    await waitFor(() => expect(isKnownJob(client, "job-1")).toBe(true));
    return client;
  }
  async function goToCourses() {
    fireEvent.click(within(screen.getByRole("navigation", { name: "Workspace" })).getByRole("link", { name: "Courses" }));
    await screen.findByRole("heading", { name: "Courses page" });
  }

  it("a FAILED logout leaves the session, the registry and the observation untouched, and the job is still settled afterwards", async () => {
    server.logoutBehavior = "error";
    const client = await mountRealShell();
    const token = captureFinancialSession(client);
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.queryAllByText("Couldn't sign out. Please try again.").length).toBeGreaterThan(0));
    expect(server.count("POST /api/identity/logout")).toBe(1);
    expect(isCurrentFinancialSession(client, token)).toBe(true);
    expect(isKnownJob(client, "job-1")).toBe(true);

    await goToCourses();
    server.settle("job-1", "failed");
    await advance(1600);
    await screen.findByRole("link", { name: /Credits: 100 available/ });
    expect(getKnownJobs(client)).toEqual([]);
  });

  it("a SUCCESSFUL logout while the terminal reconciliation is still pending ends the session: nothing stays registered or unresolved", async () => {
    const client = await mountRealShell();
    await goToCourses();
    const gate = deferred<void>();
    server.balanceGate = gate.promise; // the terminal reconciliation's balance read hangs
    server.settle("job-1", "failed");
    await advance(1600);
    await waitFor(() => expect(server.count(BALANCE_REQUEST)).toBe(3)); // initial, reservation, terminal (pending)
    const token = captureFinancialSession(client);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(isCurrentFinancialSession(client, token)).toBe(false));
    expect(getKnownJobs(client)).toEqual([]);
    expect(getUnresolvedFinancialKeys(client)).toEqual([]);

    server.balanceFailCount = 5; // the late answer of the ended session's read would FAIL: a live loop would retry
    gate.resolve();
    await advance(10_000);
    expect(getUnresolvedFinancialKeys(client)).toEqual([]);
    expect(getKnownJobs(client)).toEqual([]);
  });
});
