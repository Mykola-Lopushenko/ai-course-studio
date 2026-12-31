import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { takeRollbackWitnessMinter } from "../src/modules/providerSpend/providerSpend.evidence";
import { PublicationSettlementError, checkDurableView, createSlidePlanSendCoordinator, expireStaleAuthorizations, type SendSpendPort, type ClaimedJobOwnership } from "../src/modules/generation/slidePlanSendCoordinator";
import { pendingResponseUsage } from "../src/modules/claudeTransport/claudeTransportOutcome";
import { createAuthorizedClaudeTransportForTesting, type TransportRuntime } from "../src/modules/claudeTransport/authorizedClaudeTransport";
import { takeProviderSendTicketIssuer, normalizeFirstSettlement, type ProviderSendTicket } from "../src/modules/providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { AUTH, AUTH_FP, MODEL, PRICING, USAGE, goodRequest, makeAuthorization, utcText } from "./helpers/claudeTransportFixtures";

/**
 * R3-4C.5 coordinator tests. NO network, NO credentials, NO database, NO paid call. The transport, tickets, claims and sealed outcomes are the
 * REAL modules (fake SDK + fake monotonic runtime); the spend port is a faithful in-memory model of the durable contract: one attempt per job,
 * ownership {workerId, claimedAt}, terminal-state immutability, and settlements validated by the REAL normalizeFirstSettlement.
 */
const issue = takeProviderSendTicketIssuer();
const px = parseFrozenTokenPricing(JSON.parse(JSON.stringify(PRICING)))!;
const TIMINGS = { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 };
const WALL0 = Date.UTC(2026, 10, 25, 10, 0, 0, 0);
const A0 = new Date(WALL0 - 1000);

class FakeRuntime implements TransportRuntime {
  mono = 100_000;
  private next = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  monoNowMs() { return this.mono; }
  wallNowMs() { return WALL0 + (this.mono - 100_000); }
  setTimer(fn: () => void, ms: number) { const id = this.next++; this.timers.set(id, { at: this.mono + ms, fn }); return id; }
  clearTimer(id: unknown) { this.timers.delete(id as number); }
}
const okResponse = (over: Record<string, unknown> = {}) => ({ model: MODEL, content: [{ type: "text", text: "{\"ok\":true}" }], stop_reason: "end_turn", usage: USAGE, _request_id: "req_abc123", ...over });

type Handler = (body: any, options: any) => unknown;
function world(handler: Handler, o: { getApiKey?: () => string | undefined } = {}) {
  const rt = new FakeRuntime();
  const sdkCalls: unknown[] = [];
  class FakeSdk { messages = { create: (body: any, options: any) => { sdkCalls.push(body); return handler(body, options); } }; constructor(_: unknown) {} }
  const transport = createAuthorizedClaudeTransportForTesting({ timings: TIMINGS, getApiKey: o.getApiKey ?? (() => "test-key-not-real"), deps: { loadSdk: async () => ({ default: FakeSdk as any }) }, runtime: rt });
  return { rt, transport, sdkCalls };
}

/** In-memory model of the durable service contract. */
function makeSpend(rt: FakeRuntime, owners: Map<string, { workerId: string; claimedAt: Date }>) {
  const attempts = new Map<string, { jobId: string; state: string; reserved: boolean }>();
  const byJob = new Map<string, string>();
  const log = { acquire: 0, settle: 0 };
  let n = 0;
  const behaviour = { deny: null as null | { code: string; retryable: boolean }, settleThrows: 0, commitThenThrow: 0, settleReject: false };
  const port: SendSpendPort = {
    async acquireSend(input) {
      log.acquire++;
      if (behaviour.deny) return { status: "DENIED", code: behaviour.deny.code as any, retryable: behaviour.deny.retryable };
      const cur = owners.get(input.jobId);
      if (!cur || cur.workerId !== input.ownership.workerId || cur.claimedAt.getTime() !== input.ownership.claimedAt.getTime()) return { status: "DENIED", code: "OWNERSHIP_LOST", retryable: false };
      if (byJob.has(input.jobId)) return { status: "DENIED", code: "ATTEMPT_ALREADY_EXISTS", retryable: false };
      const attemptId = `att-${++n}`;
      attempts.set(attemptId, { jobId: input.jobId, state: "SEND_AUTHORIZED", reserved: true });
      byJob.set(input.jobId, attemptId);
      const ticket: ProviderSendTicket = issue({ attemptId, jobId: input.jobId, authorizationFingerprint: AUTH_FP }, { sendAuthorizedAt: utcText(rt.wallNowMs()), inFlightUntil: utcText(rt.wallNowMs() + 160_000) }, { wallMs: rt.wallNowMs(), monoMs: rt.mono });
      return { status: "ACQUIRED", attempt: { attemptId } as any, ticket };
    },
    async settleAttempt({ attemptId, settlement }) {
      log.settle++;
      if (behaviour.settleThrows > 0) { behaviour.settleThrows--; throw new Error("db down"); } // thrown BEFORE the transaction commits: nothing changed
      const a = attempts.get(attemptId)!;
      const throwAfterCommit = behaviour.commitThenThrow > 0 && a.state === "SEND_AUTHORIZED";
      if (behaviour.settleReject) return { status: "REJECTED", code: "EVIDENCE_INVALID" as any, field: "x" } as any;
      const nrm = normalizeFirstSettlement({ attemptId, jobId: a.jobId, authorizationFingerprint: AUTH_FP }, px, settlement);
      if (!nrm.ok) return { status: "REJECTED", code: nrm.code as any } as any;
      if (a.state !== "SEND_AUTHORIZED") return { status: "NOT_APPLIED", attemptId, currentState: a.state } as any;
      a.state = (nrm.value as any).to;
      a.reserved = a.state === "UNKNOWN_COST"; // exposure is released ONLY for PROVEN_NOT_SENT; known costs convert reservation to actuals
      if (a.state === "COMPLETED_KNOWN_COST" || a.state === "FAILED_KNOWN_COST") a.reserved = false;
      if (throwAfterCommit) { behaviour.commitThenThrow--; throw new Error("connection lost after commit"); } // committed, but the caller sees an error
      return { status: "APPLIED", attemptId, state: a.state as any, actualCostMicroUsd: null, overrunMicroUsd: null };
    },
  };
  const maintenance = { async expireInFlightAuthorizations() { const ids: string[] = []; for (const [id, a] of attempts) if (a.state === "SEND_AUTHORIZED") { a.state = "UNKNOWN_COST"; a.reserved = true; ids.push(id); } return { expiredAttemptIds: ids }; } };
  return { port, attempts, log, behaviour, maintenance };
}

function setup(handler: Handler = () => okResponse(), o: { getApiKey?: () => string | undefined } = {}) {
  const w = world(handler, o);
  const owners = new Map([["j1", { workerId: "worker-1", claimedAt: A0 }]]);
  const sp = makeSpend(w.rt, owners);
  const job: ClaimedJobOwnership = { jobId: "j1", lockedBy: "worker-1", claimedAt: A0 };
  const coordinator = () => createSlidePlanSendCoordinator({ spend: sp.port, transport: w.transport });
  return { ...w, ...sp, owners, job, coordinator };
}
const input = (job: ClaimedJobOwnership, over: Record<string, unknown> = {}) => ({ job, authorization: AUTH as any, request: goodRequest(), verifyOwnership: async () => true, ...over });
const only = <T extends { attempts: Map<string, { state: string; reserved: boolean }> }>(s: T) => [...s.attempts.values()][0]!;

describe("ownership, authorization and denial paths (nothing is sent)", () => {
  it("1. valid ownership + authorized execution: one send, a pending response, ACCEPTED settles COMPLETED_KNOWN_COST (11)", async () => {
    const s = setup();
    const r = await s.coordinator().send(input(s.job));
    expect(r.status).toBe("RESPONSE");
    if (r.status !== "RESPONSE") return;
    expect(s.sdkCalls.length).toBe(1);
    expect(r.response.rawText).toContain("ok");
    const rep = await r.resolve("ACCEPTED");
    expect(rep.ok && rep.status).toBe("APPLIED");
    expect(only(s).state).toBe("COMPLETED_KNOWN_COST");
    expect(only(s).reserved).toBe(false);
  });
  it("2/3. an availability or financial denial from the durable gate prevents invocation", async () => {
    for (const code of ["RESERVATION_INVALID", "AUTHORIZATION_MISMATCH"]) {
      const s = setup();
      s.behaviour.deny = { code, retryable: false };
      const r = await s.coordinator().send(input(s.job));
      expect(r).toEqual({ status: "NOT_AUTHORIZED", code, retryable: false });
      expect(s.sdkCalls.length).toBe(0);
      expect(s.attempts.size).toBe(0);
    }
  });
  it("4a. a request that fails verification: authorization ACQUIRED, SDK never invoked, NOT_SENT, settled PROVEN_NOT_SENT, exposure released", async () => {
    const s = setup();
    const r = await s.coordinator().send(input(s.job, { request: { ...goodRequest(), maxTokens: 1 } }));
    expect(s.log.acquire).toBe(1);
    expect(s.sdkCalls.length).toBe(0);
    expect(r.status).toBe("NOT_SENT");
    if (r.status !== "NOT_SENT") return;
    expect(r.reason.startsWith("request-verification-failed:")).toBe(true);
    expect(r.settlement).toEqual({ ok: true, status: "APPLIED", state: "PROVEN_NOT_SENT" });
    expect(s.log.settle).toBe(1);
    expect(only(s)).toEqual({ jobId: "j1", state: "PROVEN_NOT_SENT", reserved: false });
  });
  it("4b. a request of the wrong shape is NOT_SENT request-verification-failed:shape-invalid with the same financial effect", async () => {
    const s = setup();
    const r = await s.coordinator().send(input(s.job, { request: "not-an-object" }));
    expect(r.status).toBe("NOT_SENT");
    if (r.status !== "NOT_SENT") return;
    expect(r.reason).toBe("request-verification-failed:shape-invalid");
    expect(r.settlement).toEqual({ ok: true, status: "APPLIED", state: "PROVEN_NOT_SENT" });
    expect(s.sdkCalls.length).toBe(0);
    expect(only(s).reserved).toBe(false);
  });
  it("4c. an authorization that differs from the ticket is TRANSPORT_REJECTED: no claim, NO settlement attempted, exposure stays reserved until the expiry sweep makes it UNKNOWN_COST", async () => {
    const s = setup();
    const r = await s.coordinator().send(input(s.job, { authorization: makeAuthorization({ model: "other-model" }) }));
    expect(r).toEqual({ status: "TRANSPORT_REJECTED", attemptId: "att-1", reason: "authorization-mismatch" });
    expect(s.log.acquire).toBe(1);
    expect(s.log.settle).toBe(0);
    expect(s.sdkCalls.length).toBe(0);
    expect(only(s)).toEqual({ jobId: "j1", state: "SEND_AUTHORIZED", reserved: true });
    expect(await expireStaleAuthorizations(s.maintenance)).toBe(1);
    expect(only(s)).toEqual({ jobId: "j1", state: "UNKNOWN_COST", reserved: true });
  });
  it("5. duplicate execution: a second send on one coordinator, and a second coordinator for the same job, produce no second send", async () => {
    const s = setup();
    const c = s.coordinator();
    const first = await c.send(input(s.job));
    expect(first.status).toBe("RESPONSE");
    expect((await c.send(input(s.job))).status).toBe("ALREADY_USED");
    const other = await s.coordinator().send(input(s.job));
    expect(other).toEqual({ status: "NOT_AUTHORIZED", code: "ATTEMPT_ALREADY_EXISTS", retryable: false });
    expect(s.sdkCalls.length).toBe(1);
    expect(s.attempts.size).toBe(1);
  });
  it("6. concurrent workers on one job: exactly one acquires; exactly one provider call", async () => {
    const s = setup();
    const rs = await Promise.all([s.coordinator().send(input(s.job)), s.coordinator().send(input(s.job)), s.coordinator().send(input(s.job))]);
    expect(rs.filter((r) => r.status === "RESPONSE").length).toBe(1);
    expect(rs.filter((r) => r.status === "NOT_AUTHORIZED").length).toBe(2);
    expect(s.sdkCalls.length).toBe(1);
  });
  it("7. ownership loss BEFORE invocation: denied, nothing sent; missing ownership is refused locally", async () => {
    const s = setup();
    s.owners.set("j1", { workerId: "worker-2", claimedAt: new Date(WALL0) });
    expect(await s.coordinator().send(input(s.job))).toEqual({ status: "NOT_AUTHORIZED", code: "OWNERSHIP_LOST", retryable: false });
    expect(s.sdkCalls.length).toBe(0);
    const s2 = setup();
    expect(await s2.coordinator().send(input({ jobId: "j1", lockedBy: null, claimedAt: null }))).toEqual({ status: "NOT_AUTHORIZED", code: "OWNERSHIP_MISSING", retryable: false });
    expect(s2.log.acquire).toBe(0);
  });
  it("8. ownership loss AFTER invocation: provider cost is still settled (never lost, never released)", async () => {
    const s = setup();
    const r = await s.coordinator().send(input(s.job));
    s.owners.set("j1", { workerId: "worker-2", claimedAt: new Date(WALL0 + 5) }); // superseded while the response was pending
    if (r.status !== "RESPONSE") throw new Error("expected RESPONSE");
    const rep = await r.resolve("ACCEPTED");
    expect(rep.ok && rep.status).toBe("APPLIED");
    expect(only(s).state).toBe("COMPLETED_KNOWN_COST");
  });
});

describe("cancellation, failure and unknown cost", () => {
  it("9. cancellation BEFORE invocation: authorization acquired, SDK never invoked, NOT_SENT cancelled-before-invocation, PROVEN_NOT_SENT, exposure released", async () => {
    const s = setup();
    const ac = new AbortController(); ac.abort();
    const r = await s.coordinator().send(input(s.job, { signal: ac.signal }));
    expect(s.log.acquire).toBe(1);
    expect(s.sdkCalls.length).toBe(0);
    expect(r.status).toBe("NOT_SENT");
    if (r.status !== "NOT_SENT") return;
    expect(r.reason).toBe("cancelled-before-invocation");
    expect(r.settlement).toEqual({ ok: true, status: "APPLIED", state: "PROVEN_NOT_SENT" });
    expect(only(s)).toEqual({ jobId: "j1", state: "PROVEN_NOT_SENT", reserved: false });
  });
  it("10/13. cancellation AFTER invocation, and an SDK failure, are UNKNOWN_COST: exposure stays reserved, never PROVEN_NOT_SENT", async () => {
    const ac = new AbortController();
    const s = setup(() => new Promise(() => { /* never resolves */ }));
    const p = s.coordinator().send(input(s.job, { signal: ac.signal }));
    await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    const r = await p;
    expect(s.sdkCalls.length).toBe(1);
    expect(r.status).toBe("INVOKED_FAILED");
    if (r.status !== "INVOKED_FAILED") return;
    expect(r.terminal).toBe("cancelled");
    expect(r.settlement).toEqual({ ok: true, status: "APPLIED", state: "UNKNOWN_COST" });
    expect(only(s).state).toBe("UNKNOWN_COST");
    expect(only(s).reserved).toBe(true);

    const f = setup(() => { throw new Error("socket hang up"); });
    const fr = await f.coordinator().send(input(f.job));
    expect(fr.status).toBe("INVOKED_FAILED");
    if (fr.status !== "INVOKED_FAILED") return;
    expect(fr.terminal).toBe("failure");
    expect(fr.settlement).toEqual({ ok: true, status: "APPLIED", state: "UNKNOWN_COST" });
    expect(only(f).state).toBe("UNKNOWN_COST");
    expect(only(f).reserved).toBe(true);
  });
  it("12. a priceable response the platform rejects is FAILED_KNOWN_COST", async () => {
    const s = setup();
    const r = await s.coordinator().send(input(s.job));
    if (r.status !== "RESPONSE") throw new Error("expected RESPONSE");
    const rep = await r.resolve("REJECTED");
    expect(rep.ok && rep.status).toBe("APPLIED");
    expect(only(s).state).toBe("FAILED_KNOWN_COST");
  });
  it("14. missing credentials (a proven pre-invocation failure): authorization acquired, SDK never invoked, NOT_SENT missing-credentials, PROVEN_NOT_SENT, exposure released", async () => {
    const s = setup(() => okResponse(), { getApiKey: () => undefined });
    const r = await s.coordinator().send(input(s.job));
    expect(s.log.acquire).toBe(1);
    expect(s.sdkCalls.length).toBe(0);
    expect(r.status).toBe("NOT_SENT");
    if (r.status !== "NOT_SENT") return;
    expect(r.reason).toBe("missing-credentials");
    expect(r.settlement).toEqual({ ok: true, status: "APPLIED", state: "PROVEN_NOT_SENT" });
    expect(only(s)).toEqual({ jobId: "j1", state: "PROVEN_NOT_SENT", reserved: false });
  });
});

describe("persistence failure, idempotency and rejection", () => {
  it("15. a settlement database failure does not erase incurred cost: one re-attempt, then the attempt stays SEND_AUTHORIZED for the expiry sweep", async () => {
    const s = setup();
    s.behaviour.settleThrows = 1;
    const r = await s.coordinator().send(input(s.job));
    if (r.status !== "RESPONSE") throw new Error("expected RESPONSE");
    expect((await r.resolve("ACCEPTED")).ok).toBe(true);
    expect(s.log.settle).toBe(2);

    const t = setup();
    t.behaviour.settleThrows = 5;
    const r2 = await t.coordinator().send(input(t.job));
    if (r2.status !== "RESPONSE") throw new Error("expected RESPONSE");
    expect(await r2.resolve("ACCEPTED")).toEqual({ ok: false, reason: "settlement-error" });
    expect(t.log.settle).toBe(2); // bounded
    expect(only(t).state).toBe("SEND_AUTHORIZED"); // exposure still reserved; the sweep converts it to UNKNOWN_COST
    expect(only(t).reserved).toBe(true);
  });
  it("17. settlement is idempotent and a rejection is never retried or worked around", async () => {
    const s = setup();
    const r = await s.coordinator().send(input(s.job));
    if (r.status !== "RESPONSE") throw new Error("expected RESPONSE");
    const a = await r.resolve("ACCEPTED");
    const b = await r.resolve("ACCEPTED");
    expect(b).toEqual(a);
    expect(s.log.settle).toBe(1);
    expect((await r.resolve("REJECTED")).ok).toBe(false); // a conflicting later verdict cannot change the outcome
    expect(only(s).state).toBe("COMPLETED_KNOWN_COST");

    const t = setup();
    t.behaviour.settleReject = true;
    const r2 = await t.coordinator().send(input(t.job));
    if (r2.status !== "RESPONSE") throw new Error("expected RESPONSE");
    const rep = await r2.resolve("ACCEPTED");
    expect(rep.ok).toBe(false);
    expect(t.log.settle).toBe(1);
    expect(only(t).state).toBe("SEND_AUTHORIZED");
  });
  it("sweeper failures are contained and the count is reported", async () => {
    expect(await expireStaleAuthorizations({ expireInFlightAuthorizations: async () => ({ expiredAttemptIds: ["a", "b"] }) })).toBe(2);
    expect(await expireStaleAuthorizations({ expireInFlightAuthorizations: async () => { throw new Error("x"); } })).toBe(0);
  });
});

describe("settlement re-attempt (one, only after a THROWN error; never a second provider call)", () => {
  const response = async (s: ReturnType<typeof setup>) => { const r = await s.coordinator().send(input(s.job)); if (r.status !== "RESPONSE") throw new Error("expected RESPONSE"); return r; };
  it("R1. thrown BEFORE the transaction commits: the single re-attempt applies the settlement once", async () => {
    const s = setup(); s.behaviour.settleThrows = 1;
    const r = await response(s);
    expect(await r.resolve("ACCEPTED")).toEqual({ ok: true, status: "APPLIED", state: "COMPLETED_KNOWN_COST" });
    expect(s.log.settle).toBe(2);
    expect(s.sdkCalls.length).toBe(1);
    expect(only(s)).toEqual({ jobId: "j1", state: "COMPLETED_KNOWN_COST", reserved: false });
  });
  it("R2. committed but the caller sees a thrown error: the re-attempt is NOT_APPLIED (idempotent), the cost is counted once, the state is unchanged", async () => {
    const s = setup(); s.behaviour.commitThenThrow = 1;
    const r = await response(s);
    expect(await r.resolve("ACCEPTED")).toEqual({ ok: true, status: "NOT_APPLIED", state: "COMPLETED_KNOWN_COST" });
    expect(s.log.settle).toBe(2);
    expect(s.sdkCalls.length).toBe(1);
    expect(only(s)).toEqual({ jobId: "j1", state: "COMPLETED_KNOWN_COST", reserved: false });
  });
  /** Records every settlement command the coordinator passes to the service, so the SAME sealed evidence can be replayed directly. */
  const spy = (s: ReturnType<typeof setup>) => { const cmds: any[] = []; const orig = s.port.settleAttempt; s.port.settleAttempt = async (i) => { cmds.push(i.settlement); return orig(i); }; return cmds; };
  it("R3. replaying the SAME genuine evidence directly against the service is NOT_APPLIED and changes nothing", async () => {
    const s = setup(); const cmds = spy(s);
    const r = await response(s);
    expect((await r.resolve("ACCEPTED")).ok).toBe(true);
    const before = { ...only(s) };
    expect(await s.port.settleAttempt({ attemptId: "att-1", settlement: cmds[0] })).toMatchObject({ status: "NOT_APPLIED", currentState: "COMPLETED_KNOWN_COST" });
    expect(only(s)).toEqual(before);
    expect(s.sdkCalls.length).toBe(1);
  });
  it("R4. CONFLICTING genuine evidence for the same attempt (a different verdict) is NOT_APPLIED: a terminal state is never changed", async () => {
    const s = setup(); const cmds = spy(s);
    const r = await response(s);
    await r.resolve("ACCEPTED");
    const other = setup(); const otherCmds = spy(other);
    const r2 = await response(other);
    await r2.resolve("REJECTED"); // same binding ids (att-1, j1), so this is genuine-looking evidence for FAILED_KNOWN_COST
    expect(otherCmds[0].outcome).toBe("FAILED_KNOWN_COST");
    expect(cmds[0].outcome).toBe("COMPLETED_KNOWN_COST");
    expect(await s.port.settleAttempt({ attemptId: "att-1", settlement: otherCmds[0] })).toMatchObject({ status: "NOT_APPLIED", currentState: "COMPLETED_KNOWN_COST" });
    expect(only(s).state).toBe("COMPLETED_KNOWN_COST");
    expect(await r.resolve("REJECTED")).toEqual({ ok: false, reason: "unmappable-outcome" }); // and the coordinator itself refuses a second verdict
    expect(s.log.settle).toBe(2); // the first settlement plus the one direct replay; the coordinator made no further call
  });
  it("R5. an explicit REJECTED settlement result is reported, called exactly once, and leaves the attempt SEND_AUTHORIZED and reserved", async () => {
    const s = setup(); s.behaviour.settleReject = true;
    const r = await response(s);
    expect(await r.resolve("ACCEPTED")).toEqual({ ok: false, reason: "settlement-rejected", code: "EVIDENCE_INVALID" });
    expect(s.log.settle).toBe(1);
    expect(only(s)).toEqual({ jobId: "j1", state: "SEND_AUTHORIZED", reserved: true });
  });
  it("R6. persistent failure: bounded at two calls, then the expiry sweep records UNKNOWN_COST with exposure retained (never a release)", async () => {
    const s = setup(); s.behaviour.settleThrows = 9;
    const r = await response(s);
    expect(await r.resolve("ACCEPTED")).toEqual({ ok: false, reason: "settlement-error" });
    expect(s.log.settle).toBe(2);
    expect(s.sdkCalls.length).toBe(1);
    expect(only(s)).toEqual({ jobId: "j1", state: "SEND_AUTHORIZED", reserved: true });
    expect(await expireStaleAuthorizations(s.maintenance)).toBe(1);
    expect(only(s)).toEqual({ jobId: "j1", state: "UNKNOWN_COST", reserved: true });
    expect(s.sdkCalls.length).toBe(1);
  });
});

describe("read-only usage seam (Decision B): response processing only, never settlement evidence", () => {
  const response = async (s: ReturnType<typeof setup>) => { const r = await s.coordinator().send(input(s.job)); if (r.status !== "RESPONSE") throw new Error("expected RESPONSE"); return r; };
  it("U1. returns a detached, frozen snapshot of exactly the four validated counts", async () => {
    const s = setup();
    const r = await response(s);
    const u = r.usage()!;
    expect(u).toEqual({ inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 });
    expect(Object.isFrozen(u)).toBe(true);
    expect(Object.keys(u).sort()).toEqual(["cacheCreationInputTokens", "cacheReadInputTokens", "inputTokens", "outputTokens"]);
  });
  it("U2. an attempted mutation changes neither the snapshot, nor later reads, nor the sealed settlement", async () => {
    const s = setup();
    const r = await response(s);
    const u = r.usage() as any;
    try { u.inputTokens = 1; u.extra = "x"; delete u.outputTokens; } catch { /* strict mode throws; either way nothing changes */ }
    expect(r.usage()).toEqual({ inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 });
    expect(r.usage()).not.toBe(u);
    expect((await r.resolve("ACCEPTED")).ok).toBe(true);
    expect(only(s).state).toBe("COMPLETED_KNOWN_COST");
  });
  it("U3. forged, copied or unknown objects yield no usage", async () => {
    const s = setup();
    const r = await response(s);
    expect(pendingResponseUsage(null)).toBeNull();
    expect(pendingResponseUsage(undefined)).toBeNull();
    expect(pendingResponseUsage({})).toBeNull();
    expect(pendingResponseUsage({ kind: "PENDING_RESPONSE", rawText: "x", stopReason: "end_turn", model: MODEL, usage: { input_tokens: 1, output_tokens: 1 } })).toBeNull();
    expect(r.usage()).not.toBeNull();
  });
  it("U4. raw usage is never accepted as settlement evidence: a command with raw usage, or raw usage without sealed evidence, is rejected", async () => {
    const s = setup();
    const cmds: any[] = []; const orig = s.port.settleAttempt; s.port.settleAttempt = async (i) => { cmds.push(i.settlement); return orig(i); };
    const r = await response(s);
    await r.resolve("ACCEPTED");
    const bind = { attemptId: "att-1", jobId: "j1", authorizationFingerprint: AUTH_FP };
    expect(normalizeFirstSettlement(bind, px, cmds[0]).ok).toBe(true); // the genuine sealed command
    expect(normalizeFirstSettlement(bind, px, { ...cmds[0], usage: USAGE } as never).ok).toBe(false);
    expect(normalizeFirstSettlement(bind, px, { outcome: "COMPLETED_KNOWN_COST", claim: cmds[0].claim, usage: USAGE } as never).ok).toBe(false);
    expect(normalizeFirstSettlement(bind, px, { outcome: "COMPLETED_KNOWN_COST", claim: cmds[0].claim, usage: USAGE, evidence: {} } as never).ok).toBe(false);
  });
});

describe("in-transaction ACCEPTED settlement (R3-4C.5B.3): genuine evidence minted only inside the caller's transaction, fixed verdict, fail-closed", () => {
  const COST = "9000";
  const EXP = { usage: { inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, actualCostMicroUsd: COST };
  const response = async (s: ReturnType<typeof setup>) => { const r = await s.coordinator().send(input(s.job)); if (r.status !== "RESPONSE") throw new Error("expected RESPONSE"); return r; };
  /** The in-transaction port: the SAME model settlement, reporting the exact cost the caller expects (the model keeps no pricing). */
  const withTx = (s: ReturnType<typeof setup>, seen: unknown[] = [], mutate?: (r: any) => any) => {
    s.port.settleAttemptInTransaction = async (tx, i) => { seen.push(tx); const r: any = await s.port.settleAttempt(i); return mutate ? mutate(r) : r.status === "APPLIED" ? { ...r, actualCostMicroUsd: COST } : r; };
  };
  const failsWith = async (p: Promise<unknown>, code: string) => {
    const e = await p.then(() => null, (x) => x);
    expect(e).toBeInstanceOf(PublicationSettlementError);
    expect((e as PublicationSettlementError).code).toBe(code);
    expect((e as Error).message).toBe(`publication settlement failed: ${code}`); // fixed vocabulary only
  };
  it("X1. a genuine ACCEPTED settlement applies through the in-transaction port with the caller's opaque transaction value and returns only on APPLIED + COMPLETED_KNOWN_COST + the exact cost", async () => {
    const s = setup(); const seen: unknown[] = []; withTx(s, seen);
    const r = await response(s); const tx = { opaque: "tx" };
    expect(r.verdictState()).toBe("NONE");
    expect(await r.settleAcceptedInTransaction(tx, EXP)).toBeUndefined();
    expect(seen).toEqual([tx]);
    expect(seen[0]).toBe(tx);
    expect(r.verdictState()).toBe("ACCEPTED");
    expect(only(s)).toMatchObject({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(s.log).toEqual({ acquire: 1, settle: 1 });
  });
  it("X2. an unexpected cost is a failure; the verdict is FIXED (ACCEPTED evidence is consumed) so a later REJECTED resolution is refused and nothing is converted", async () => {
    const s = setup(); withTx(s, [], (r) => ({ ...r, actualCostMicroUsd: "1" }));
    const r = await response(s);
    await failsWith(r.settleAcceptedInTransaction({}, EXP), "unexpected-result");
    expect(r.verdictState()).toBe("ACCEPTED");
    expect(await r.resolve("REJECTED")).toEqual({ ok: false, reason: "unmappable-outcome" });
    expect(s.log.settle).toBe(1); // no second settlement was even attempted
  });
  it("X3. NOT_APPLIED is never success (even though the state may look right): it throws so the caller's transaction rolls back", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    only(s).state = "UNKNOWN_COST";
    await failsWith(r.settleAcceptedInTransaction({}, EXP), "not-applied");
    expect(only(s).state).toBe("UNKNOWN_COST");
  });
  it("X4. a REJECTED settlement result throws and is not retried", async () => {
    const s = setup(); s.behaviour.settleReject = true; withTx(s);
    const r = await response(s);
    await failsWith(r.settleAcceptedInTransaction({}, EXP), "rejected");
    expect(s.log.settle).toBe(1);
  });
  it("X5. no in-transaction port: it fails BEFORE minting anything, so the genuine REJECTED evidence is still available", async () => {
    const s = setup();
    const r = await response(s);
    await failsWith(r.settleAcceptedInTransaction({}, EXP), "port-missing");
    expect(r.verdictState()).toBe("NONE");
    expect((await r.resolve("REJECTED")).ok).toBe(true);
    expect(only(s)).toMatchObject({ state: "FAILED_KNOWN_COST", reserved: false });
  });
  it("X6. an invalid expectation (not digits, or no usage) fails BEFORE minting: the evidence is untouched", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await failsWith(r.settleAcceptedInTransaction({}, { usage: EXP.usage, actualCostMicroUsd: "-1" }), "expectation-invalid");
    await failsWith(r.settleAcceptedInTransaction({}, { usage: null as never, actualCostMicroUsd: COST }), "expectation-invalid");
    expect(r.verdictState()).toBe("NONE");
    expect(s.log.settle).toBe(0);
  });
  it("X7. a second in-transaction settlement is refused (the verdict is already fixed): no double accounting", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await r.settleAcceptedInTransaction({}, EXP);
    await failsWith(r.settleAcceptedInTransaction({}, EXP), "verdict-already-fixed");
    expect(s.log.settle).toBe(1);
  });
  it("X8. a thrown database error propagates (the caller's transaction rolls back) and the consumed evidence cannot be converted to REJECTED", async () => {
    const s = setup(); s.port.settleAttemptInTransaction = async () => { throw new Error("db down inside the transaction"); };
    const r = await response(s);
    await expect(r.settleAcceptedInTransaction({}, EXP)).rejects.toThrow("db down inside the transaction");
    expect(r.verdictState()).toBe("ACCEPTED");
    expect(await r.resolve("REJECTED")).toEqual({ ok: false, reason: "unmappable-outcome" });
    expect(only(s)).toMatchObject({ state: "SEND_AUTHORIZED", reserved: true });
  });
  it("X9. after a REJECTED resolution an in-transaction ACCEPTED settlement is refused", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await r.resolve("REJECTED");
    await failsWith(r.settleAcceptedInTransaction({}, EXP), "verdict-already-fixed");
    expect(r.verdictState()).toBe("REJECTED");
  });
});

describe("rollback-bound supersession through the coordinator (R3-4C.5B.4)", () => {
  const COST = "9000";
  const EXP = { usage: { inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, actualCostMicroUsd: COST };
  const EXEC = { executionId: "exec-0001-abcdef", workerId: "worker-1", claimedAtMs: 1_700_000_000_000 };
  const mint = takeRollbackWitnessMinter();
  const response = async (s: ReturnType<typeof setup>) => { const r = await s.coordinator().send(input(s.job)); if (r.status !== "RESPONSE") throw new Error("expected RESPONSE"); return r; };
  /** The in-transaction port models ROLLBACK of the first (tentative ACCEPTED) application: it throws BEFORE applying, as a rolled-back transaction leaves nothing. */
  const withTx = (s: ReturnType<typeof setup>, failFirst = true) => {
    let n = 0; const results: unknown[] = [];
    s.port.settleAttemptInTransaction = async (_tx, i) => { if (failFirst && n++ === 0) throw new Error("rolled back"); const r: any = await s.port.settleAttempt(i); const out = r.status === "APPLIED" ? { ...r, actualCostMicroUsd: COST } : r; results.push(out); return out; };
    return results;
  };
  /** The unit model's attempt omits the fingerprint from `identity`; the genuine claim is bound to AUTH_FP, which is what the witness must carry. */
  const ident = (r: { identity: { attemptId: string; jobId: string } }) => ({ attemptId: r.identity.attemptId, jobId: r.identity.jobId, authorizationFingerprint: AUTH_FP });
  const witness = (r: { identity: { attemptId: string; jobId: string } }, exec = EXEC) => mint({ ...ident(r), ...exec })!;
  const code = async (p: Promise<unknown>) => { const e = await p.then(() => null, (x) => x); return e instanceof PublicationSettlementError ? e.code : e; };

  it("Y1. tentative ACCEPTED, rolled back, then the matching witness supersedes ONCE and settles FAILED_KNOWN_COST with the exact cost", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await expect(r.settleAcceptedInTransaction({}, EXP, EXEC)).rejects.toThrow("rolled back");
    expect(r.verdictState()).toBe("ACCEPTED");
    expect(await r.supersedeAndSettleRejectedInTransaction({}, witness(r), EXP)).toBeUndefined();
    expect(r.verdictState()).toBe("REJECTED");
    expect(only(s)).toMatchObject({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(s.log).toEqual({ acquire: 1, settle: 1 });
  });
  it("Y2. a witness of another execution, epoch, attempt or job is refused (supersession-refused); nothing settles and the matching witness still works", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await r.settleAcceptedInTransaction({}, EXP, EXEC).catch(() => undefined);
    for (const w of [witness(r, { ...EXEC, executionId: "exec-9999-abcdef" }), witness(r, { ...EXEC, claimedAtMs: EXEC.claimedAtMs + 1 }), mint({ ...ident(r), attemptId: "other", ...EXEC })!, mint({ ...ident(r), jobId: "other", ...EXEC })!, mint({ ...ident(r), authorizationFingerprint: "c".repeat(64), ...EXEC })!])
      expect(await code(r.supersedeAndSettleRejectedInTransaction({}, w, EXP))).toBe("supersession-refused");
    expect(only(s)).toMatchObject({ state: "SEND_AUTHORIZED", reserved: true });
    await r.supersedeAndSettleRejectedInTransaction({}, witness(r), EXP);
    expect(only(s).state).toBe("FAILED_KNOWN_COST");
  });
  it("Y3. forged and repeated witnesses are refused; the verdict stays fixed", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await r.settleAcceptedInTransaction({}, EXP, EXEC).catch(() => undefined);
    expect(await code(r.supersedeAndSettleRejectedInTransaction({}, { kind: "ROLLBACK_WITNESS", ...ident(r), ...EXEC }, EXP))).toBe("supersession-refused");
    const w = witness(r);
    await r.supersedeAndSettleRejectedInTransaction({}, w, EXP);
    expect(await code(r.supersedeAndSettleRejectedInTransaction({}, w, EXP))).toBe("verdict-already-fixed");
    expect(s.log.settle).toBe(1);
  });
  it("Y4. ordinary (non-tentative) ACCEPTED evidence cannot be superseded", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await r.settleAcceptedInTransaction({}, EXP).catch(() => undefined); // no publication execution: ordinary evidence
    expect(await code(r.supersedeAndSettleRejectedInTransaction({}, witness(r), EXP))).toBe("supersession-refused");
    expect(only(s).state).toBe("SEND_AUTHORIZED");
  });
  it("Y5. after finalizeCommitted() supersession is refused and the COMPLETED settlement stands", async () => {
    const s = setup(); withTx(s, false);
    const r = await response(s);
    await r.settleAcceptedInTransaction({}, EXP, EXEC);
    expect(r.finalizeCommitted()).toBe(true);
    expect(await code(r.supersedeAndSettleRejectedInTransaction({}, witness(r), EXP))).toBe("supersession-refused");
    expect(only(s)).toMatchObject({ state: "COMPLETED_KNOWN_COST", reserved: false });
    expect(r.finalizeCommitted()).toBe(false); // already final
  });
  it("Y6. supersession needs a prior ACCEPTED verdict; the unresolved response settles REJECTED in the transaction, and afterwards ACCEPTED is refused", async () => {
    const s = setup(); withTx(s, false);
    const r = await response(s);
    expect(await code(r.supersedeAndSettleRejectedInTransaction({}, witness(r), EXP))).toBe("verdict-already-fixed");
    await r.settleRejectedInTransaction({}, EXP);
    expect(r.verdictState()).toBe("REJECTED");
    expect(only(s)).toMatchObject({ state: "FAILED_KNOWN_COST", reserved: false });
    expect(await code(r.settleAcceptedInTransaction({}, EXP, EXEC))).toBe("verdict-already-fixed");
    expect(await code(r.settleRejectedInTransaction({}, EXP))).toBe("verdict-already-fixed");
  });
  it("Y7. a superseding settlement that is NOT_APPLIED (e.g. the sweeper won) throws, and the consumed witness cannot be reused", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await r.settleAcceptedInTransaction({}, EXP, EXEC).catch(() => undefined);
    only(s).state = "UNKNOWN_COST";
    const w = witness(r);
    expect(await code(r.supersedeAndSettleRejectedInTransaction({}, w, EXP))).toBe("not-applied");
    expect(await code(r.supersedeAndSettleRejectedInTransaction({}, w, EXP))).toBe("verdict-already-fixed");
    expect(only(s).state).toBe("UNKNOWN_COST");
  });
  it("Y8. a superseding settlement with an unexpected cost throws (unexpected-result)", async () => {
    const s = setup(); withTx(s);
    const r = await response(s);
    await r.settleAcceptedInTransaction({}, EXP, EXEC).catch(() => undefined);
    expect(await code(r.supersedeAndSettleRejectedInTransaction({}, witness(r), { ...EXP, actualCostMicroUsd: "1" }))).toBe("unexpected-result");
  });
});

describe("checkDurableView: the pure commit/settlement witness check (identity, state, cost, tokens, category, reconciliation source)", () => {
  const id = { attemptId: "a1", jobId: "j1", authorizationFingerprint: "f".repeat(64) };
  const exp = { usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, actualCostMicroUsd: "123" };
  const view = (over: Record<string, unknown> = {}) => ({ ...id, state: "COMPLETED_KNOWN_COST", actualCostMicroUsd: "123", inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, errorCategory: null, httpStatus: null, reconciliationSource: null, ...over }) as any;
  it("W1. exactly matching ACCEPTED and REJECTED views pass", () => {
    expect(checkDurableView(view(), id, "ACCEPTED", exp)).toBeNull();
    expect(checkDurableView(view({ state: "FAILED_KNOWN_COST", errorCategory: "response-rejected" }), id, "REJECTED", exp)).toBeNull();
  });
  it("W2. every deviation is a distinct, fail-closed reason", () => {
    expect(checkDurableView(null, id, "ACCEPTED", exp)).toBe("attempt-not-found");
    expect(checkDurableView(view({ jobId: "other" }), id, "ACCEPTED", exp)).toBe("identity-mismatch");
    expect(checkDurableView(view({ attemptId: "other" }), id, "ACCEPTED", exp)).toBe("identity-mismatch");
    expect(checkDurableView(view({ authorizationFingerprint: "e".repeat(64) }), id, "ACCEPTED", exp)).toBe("identity-mismatch");
    expect(checkDurableView(view({ state: "UNKNOWN_COST" }), id, "ACCEPTED", exp)).toBe("unknown-cost-recorded");
    expect(checkDurableView(view({ state: "SEND_AUTHORIZED" }), id, "ACCEPTED", exp)).toBe("conflicting-settlement");
    expect(checkDurableView(view({ state: "FAILED_KNOWN_COST" }), id, "ACCEPTED", exp)).toBe("conflicting-settlement");
    expect(checkDurableView(view({ actualCostMicroUsd: "124" }), id, "ACCEPTED", exp)).toBe("attributes-mismatch");
    expect(checkDurableView(view({ outputTokens: 6 }), id, "ACCEPTED", exp)).toBe("attributes-mismatch");
    expect(checkDurableView(view({ errorCategory: "response-rejected" }), id, "ACCEPTED", exp)).toBe("attributes-mismatch");
    expect(checkDurableView(view({ reconciliationSource: "MANUAL_ADMIN" }), id, "ACCEPTED", exp)).toBe("attributes-mismatch");
    expect(checkDurableView(view({ state: "FAILED_KNOWN_COST", errorCategory: null }), id, "REJECTED", exp)).toBe("attributes-mismatch");
    expect(checkDurableView(view(), id, "ACCEPTED", { usage: exp.usage, actualCostMicroUsd: "x" })).toBe("expectation-invalid");
  });
});

describe("contracts: no bypass and production stays disabled", () => {
  const read = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");
  const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  it("18/20. the coordinator has no SDK, database, planner or env access; the offline execution path is untouched by it", () => {
    const c = code(read("src/modules/generation/slidePlanSendCoordinator.ts"));
    for (const bad of ["@anthropic-ai/sdk", "@prisma/client", "lib/prisma", "process.env", "planner", "new Anthropic", "fetch("]) expect(c.includes(bad)).toBe(false);
    const exec = read("src/modules/generation/slidePlanExecution.ts");
    expect(exec.includes("slidePlanSendCoordinator")).toBe(false);
    expect(exec).toContain('"offline_test"');
  });
  it("19. production activation remains disabled", () => {
    expect(read("src/modules/slidePlanAvailability/slidePlanAvailability.ts")).toMatch(/PRODUCTION_EXECUTION_READY = false as boolean/);
  });
});

describe("R3-4D.5.C final ownership verification input", () => {
  it("V1. a missing or non-function verifyOwnership is refused BEFORE any authorization is acquired", async () => {
    for (const bad of [undefined, null, "yes", {}]) {
      const s = setup();
      const r = await s.coordinator().send(input(s.job, { verifyOwnership: bad }));
      expect(r).toEqual({ status: "NOT_AUTHORIZED", code: "INVALID_INPUT", retryable: false });
      expect(s.attempts.size).toBe(0);
      expect(s.sdkCalls.length).toBe(0);
    }
  });
  it("V2. the verifier is forwarded to the transport and consulted exactly once before the SDK call", async () => {
    const s = setup();
    const order: string[] = [];
    const r = await s.coordinator().send(input(s.job, { verifyOwnership: async () => { order.push(`verify:sdk=${s.sdkCalls.length}`); return true; } }));
    expect(r.status).toBe("RESPONSE");
    expect(order).toEqual(["verify:sdk=0"]);
    expect(s.sdkCalls.length).toBe(1);
  });
  it("V3. a verifier answering false abandons the attempt: the SDK is never invoked and the attempt settles PROVEN_NOT_SENT", async () => {
    const s = setup();
    const r = await s.coordinator().send(input(s.job, { verifyOwnership: async () => false }));
    expect(r.status).toBe("NOT_SENT");
    expect(s.sdkCalls.length).toBe(0);
    expect(only(s).state).toBe("PROVEN_NOT_SENT");
  });
});
