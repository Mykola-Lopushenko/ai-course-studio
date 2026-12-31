/**
 * UX-3B.2-B: shared TEST harness (not a test file) for the financial-synchronization suites.
 *
 * `FakeServer` models only what the tests need of the backend's financial contract: starting a job moves credits from available to
 * reserved, a succeeded job charges part of the reservation and releases the rest, every other terminal status releases all of it. The
 * numbers shown by the harness come ONLY from `GET /api/billing/balance`, never from arithmetic in the frontend.
 *
 * `installApi` is a STRICT ALLOWLIST: a request to anything not listed is recorded in `server.unexpected` and answered with 404, and the
 * suites assert `server.unexpected` is empty after every test.
 */
import { Component, useEffect, type ReactElement, type ReactNode } from "react";
import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { vi } from "vitest";
import type { GenerationJob } from "@ai-course-builder/shared";
import { useCreditHistory, useWorkspaceBalance } from "@/hooks/useBilling";
import { endFinancialSession } from "@/hooks/financialSync";
import { generationJobKey, useStartGeneration } from "@/hooks/useGeneration";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export type StartBehavior =
  | "ok"
  | "replay"
  | "network"
  | "unreadable"
  | { status: number; code?: string; message?: string }
  /** A SUCCESSFUL (default 201) response carrying exactly this body (malformed-response tests). */
  | { body: unknown; status?: number };
export type CancelBehavior = "ok" | "conflict" | "network";
export type LogoutBehavior = "ok" | "error";
export type SettledOutcome = "succeeded" | "failed" | "failed_validation" | "cancelled";

export interface FakeServer {
  available: number;
  reserved: number;
  /** Credits one job reserves. */
  quoteCredits: number;
  /** Credits a succeeded job is actually charged (the rest of the reservation is released). */
  chargedCredits: number;
  jobs: Map<string, string>;
  seq: number;
  requests: string[];
  unexpected: string[];
  startBehavior: StartBehavior;
  /** With startBehavior "replay": the already-existing job the start request returns without reserving again. */
  replayJobId: string | null;
  cancelBehavior: CancelBehavior;
  /** When set, `POST .../jobs` waits for it before answering (the reservation is applied only when it is released). */
  startGate: Promise<void> | null;
  /** When set, `GET /api/generation/jobs/:id` waits for it. */
  jobGate: Promise<void> | null;
  /** When set, every `GET /api/generation/jobs/:id` fails this way. */
  jobFailure: { status: number } | "network" | null;
  /** When true, `GET /api/billing/balance` answers 500. */
  balanceFailure: boolean;
  /** The next N `GET /api/billing/balance` requests answer 500 (then it answers normally again). */
  balanceFailCount: number;
  /** When set, `GET /api/billing/balance` waits for it (before deciding how to answer). */
  balanceGate: Promise<void> | null;
  /** Number of ledger entries `GET /api/billing/ledger` reports (one per reservation / settlement the fake backend records). */
  ledgerCount: number;
  /** The next N `GET /api/billing/ledger` requests answer 500. */
  ledgerFailCount: number;
  /** When set, `GET /api/billing/ledger` waits for it. */
  ledgerGate: Promise<void> | null;
  /** When set, `POST .../cancel` waits for it before answering. */
  cancelGate: Promise<void> | null;
  /** `POST /api/identity/logout` (shell mode only). */
  logoutBehavior: LogoutBehavior;
  logoutGate: Promise<void> | null;
  count: (request: string) => number;
  settle: (jobId: string, outcome: SettledOutcome) => void;
}

export function createServer(overrides: Partial<Pick<FakeServer, "available" | "reserved">> = {}): FakeServer {
  const server: FakeServer = {
    available: 100,
    reserved: 0,
    quoteCredits: 40,
    chargedCredits: 30,
    jobs: new Map(),
    seq: 0,
    requests: [],
    unexpected: [],
    startBehavior: "ok",
    replayJobId: null,
    cancelBehavior: "ok",
    startGate: null,
    jobGate: null,
    jobFailure: null,
    balanceFailure: false,
    balanceFailCount: 0,
    balanceGate: null,
    ledgerCount: 0,
    ledgerFailCount: 0,
    ledgerGate: null,
    cancelGate: null,
    logoutBehavior: "ok",
    logoutGate: null,
    ...overrides,
    count: (request) => server.requests.filter((r) => r === request).length,
    settle: (jobId, outcome) => {
      if (!server.jobs.has(jobId)) throw new Error(`unknown job ${jobId}`);
      server.reserved -= server.quoteCredits;
      server.ledgerCount += 1;
      server.available += outcome === "succeeded" ? server.quoteCredits - server.chargedCredits : server.quoteCredits;
      server.jobs.set(jobId, outcome);
    },
  };
  return server;
}

const NOW = "2026-12-07T00:00:00.000Z";

export function wireJob(id: string, status: string, stage = "strategy"): GenerationJob {
  return {
    id,
    courseId: "course-1",
    userId: "user-1",
    stage,
    status,
    quoteId: "quote-1",
    idempotencyKey: `key-${id}`,
    attempt: 1,
    errorCode: null,
    errorMessage: null,
    actualCreditsUsed: null,
    startedAt: null,
    completedAt: null,
    createdAt: NOW,
  } as unknown as GenerationJob;
}

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

export const BALANCE_REQUEST = "GET /api/billing/balance";
export const START_REQUEST = "POST /api/generation/courses/course-1/jobs";
export const QUOTE_REQUEST = "POST /api/generation/courses/course-1/quotes";

const SHELL_USER = {
  id: "user-1",
  email: "ada@example.com",
  name: "Ada Lovelace",
  locale: "en",
  timezone: "UTC",
  emailVerified: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};

/** `shell: true` additionally allows the few benign reads the real AppShell makes on mount (identity, course list, catalog, health). */
export function installApi(server: FakeServer, options: { shell?: boolean } = {}): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const path = url.pathname;
      const request = `${method} ${path}`;
      server.requests.push(request);

      if (options.shell) {
        if (request === "GET /api/identity/me") return reply(200, { user: SHELL_USER });
        if (request === "GET /api/courses") return reply(200, { courses: [] });
        if (request === "GET /api/billing/catalog") return reply(200, { packages: [] });
        if (request === "GET /api/health") return reply(200, { status: "ok", database: "connected" });
        if (request === "POST /api/identity/logout") {
          if (server.logoutGate) await server.logoutGate;
          return server.logoutBehavior === "ok" ? reply(200, {}) : reply(500, { error: { message: "logout failed" } });
        }
      }

      if (request === BALANCE_REQUEST) {
        if (server.balanceGate) await server.balanceGate;
        if (server.balanceFailCount > 0) {
          server.balanceFailCount -= 1;
          return reply(500, { error: { message: "balance unavailable" } });
        }
        if (server.balanceFailure) return reply(500, { error: { message: "balance unavailable" } });
        return reply(200, { balance: { availableCredits: server.available, reservedCredits: server.reserved, updatedAt: NOW } });
      }
      if (request === "GET /api/billing/ledger") {
        if (server.ledgerGate) await server.ledgerGate;
        if (server.ledgerFailCount > 0) {
          server.ledgerFailCount -= 1;
          return reply(500, { error: { message: "ledger unavailable" } });
        }
        return reply(200, { entries: Array.from({ length: server.ledgerCount }, (_, i) => ({ id: `entry-${i}` })), nextCursor: null });
      }

      if (request === QUOTE_REQUEST) {
        return reply(201, {
          quote: {
            id: "quote-1",
            workspaceId: "w1",
            courseId: "course-1",
            stage: "strategy",
            estimatedCredits: server.quoteCredits,
            costDriversJson: {},
            expiresAt: "2099-01-01T00:00:00.000Z",
            createdAt: NOW,
          },
        });
      }

      if (request === START_REQUEST) {
        if (server.startGate) await server.startGate;
        const behavior = server.startBehavior;
        if (behavior === "network") throw new TypeError("Failed to fetch");
        if (behavior === "unreadable") {
          return { ok: true, status: 201, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } } as unknown as Response;
        }
        if (typeof behavior === "object" && "body" in behavior) return reply(behavior.status ?? 201, behavior.body);
        if (typeof behavior === "object") {
          return reply(behavior.status, { error: { message: behavior.message ?? "request refused", ...(behavior.code ? { code: behavior.code } : {}) } });
        }
        if (behavior === "replay" && server.replayJobId) {
          return reply(201, { job: wireJob(server.replayJobId, server.jobs.get(server.replayJobId) ?? "running") });
        }
        server.seq += 1;
        const id = `job-${server.seq}`;
        server.available -= server.quoteCredits;
        server.reserved += server.quoteCredits;
        server.ledgerCount += 1;
        server.jobs.set(id, "queued");
        return reply(201, { job: wireJob(id, "queued") });
      }

      const jobMatch = /^\/api\/generation\/jobs\/([^/]+)$/.exec(path);
      if (method === "GET" && jobMatch) {
        if (server.jobGate) await server.jobGate;
        if (server.jobFailure === "network") throw new TypeError("Failed to fetch");
        if (server.jobFailure) return reply(server.jobFailure.status, { error: { message: "job read failed" } });
        const status = server.jobs.get(jobMatch[1] ?? "");
        if (!status) return reply(404, { error: { message: "Job not found" } });
        return reply(200, { job: wireJob(jobMatch[1] ?? "", status) });
      }

      const cancelMatch = /^\/api\/generation\/jobs\/([^/]+)\/cancel$/.exec(path);
      if (method === "POST" && cancelMatch) {
        const id = cancelMatch[1] ?? "";
        if (server.cancelGate) await server.cancelGate;
        if (server.cancelBehavior === "network") throw new TypeError("Failed to fetch");
        if (server.cancelBehavior === "conflict") return reply(409, { error: { message: "Job already finished" } });
        server.settle(id, "cancelled");
        return reply(200, { job: wireJob(id, "cancelled") });
      }

      server.unexpected.push(request);
      return reply(404, { error: { message: "unexpected request" } });
    }),
  );
}

const createdClients: QueryClient[] = [];

/** A fresh client with retries off. Every client made here is disposed by `disposeClients()` (call it from `afterEach`). */
export function makeClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  createdClients.push(client);
  return client;
}

/** Ends the financial session of, and clears, every client `makeClient` created, so no state or gc timer outlives its test. */
export function disposeClients(): void {
  while (createdClients.length > 0) {
    const client = createdClients.pop();
    if (!client) continue;
    endFinancialSession(client);
    client.clear();
  }
}

export function Providers({ client, children }: { client: QueryClient; children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export function renderWithClient(ui: ReactElement, client: QueryClient = makeClient()) {
  const result = render(<Providers client={client}>{ui}</Providers>);
  return { client, ...result };
}

export interface HarnessProps {
  label?: string;
  stage?: string;
  onSucceeded?: (job: GenerationJob) => void;
  showBalance?: boolean;
  adoptId?: string;
  /** Mounts an ACTIVE credit-history consumer (an expanded history list). Default: inactive, so history must never be fetched. */
  showHistory?: boolean;
  /** Adopts this job from a mount effect (a child adopting during the initial mount). */
  adoptOnMount?: string;
}

/** One generation panel: the real `useStartGeneration`, plus the shared balance query the header would show. */
export function Harness({ label = "a", stage = "strategy", onSucceeded, showBalance = true, adoptId = "job-adopt", showHistory = false, adoptOnMount }: HarnessProps) {
  const generation = useStartGeneration("course-1", stage, onSucceeded ? { onSucceeded } : undefined);
  const balance = useWorkspaceBalance(showBalance);
  const history = useCreditHistory(showHistory);
  const { adoptJob } = generation;
  useEffect(() => {
    if (adoptOnMount) adoptJob(adoptOnMount);
    // adoptJob is stable per QueryClient; the adoption is a mount-time event by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div>
      <button onClick={() => void generation.start()}>{`start-${label}`}</button>
      <button onClick={() => void generation.requestQuote()}>{`quote-${label}`}</button>
      <button onClick={() => generation.adoptJob(adoptId)}>{`adopt-${label}`}</button>
      <button onClick={() => generation.cancel()}>{`cancel-${label}`}</button>
      <span data-testid={`job-${label}`}>{generation.job ? `${generation.job.id}:${generation.job.status}` : (generation.jobId ?? "none")}</span>
      <span data-testid={`error-${label}`}>{generation.error ?? ""}</span>
      <span data-testid={`history-${label}`}>{history.data ? String(history.data.pages.reduce((n, page) => n + page.entries.length, 0)) : "none"}</span>
      <span data-testid={`balance-${label}`}>
        {balance.data ? `${balance.data.balance.availableCredits}/${balance.data.balance.reservedCredits}` : "unknown"}
      </span>
    </div>
  );
}

/** A plain error boundary: lets a test let a result callback throw without taking the rest of the tree down. */
export class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <span data-testid="boundary-caught">caught</span> : this.props.children;
  }
}

/** A balance reader standing in for a page that shows the shared balance (Dashboard, Billing: both read `useWorkspaceBalance`). */
export function BalanceProbe({ label }: { label: string }) {
  const balance = useWorkspaceBalance(true);
  return <span data-testid={`probe-${label}`}>{balance.data ? `${balance.data.balance.availableCredits}/${balance.data.balance.reservedCredits}` : "unknown"}</span>;
}

/** Makes the next request(s) observable as "a poll": refetches one job's query exactly like an interval tick would. */
export async function pollJob(client: QueryClient, jobId: string): Promise<void> {
  await act(async () => {
    await client.refetchQueries({ queryKey: generationJobKey(jobId), exact: true });
  });
}
