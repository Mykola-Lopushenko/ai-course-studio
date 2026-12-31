import { describe, expect, it } from "vitest";
import * as transportModule from "../src/modules/claudeTransport/authorizedClaudeTransport";
import {
  createAuthorizedClaudeTransportForTesting,
  computeCallBudget,
  CLOCK_TOLERANCE_MS,
  checkClockConsistency,
  type AuthorizedCallResult,
  type TransportRuntime,
} from "../src/modules/claudeTransport/authorizedClaudeTransport";
import { mapOutcomeToSettlement, resolvePendingResponse } from "../src/modules/claudeTransport/claudeTransportOutcome";
import { takeProviderSendTicketIssuer, normalizeFirstSettlement, genuineKnownCostEvidence, type ProviderSendTicket } from "../src/modules/providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { AUTH, MODEL, PRICING, USAGE, bindingFor, goodRequest, makeAuthorization, utcText } from "./helpers/claudeTransportFixtures";

/**
 * R3-4C.4C offline tests of the authorized transport. NO real network and NO real credentials: the SDK is either a fake class or the
 * real installed SDK driven through a RECORDING FAKE FETCH. Time is a fake monotonic runtime (timers fire only when the test advances it).
 */
const issue = takeProviderSendTicketIssuer();
const px = parseFrozenTokenPricing(JSON.parse(JSON.stringify(PRICING)))!;
const TIMINGS = { wholeCallDeadlineMs: 120_000, persistenceBudgetMs: 10_000, safetyMarginMs: 30_000 };
const WALL0 = Date.UTC(2026, 10, 25, 10, 0, 0, 0);

class FakeRuntime implements TransportRuntime {
  mono = 100_000;
  /** Wall clock = WALL0 + elapsed monotonic time + skew (a synchronized clock when skew is 0). `skew` models steps and suspensions. */
  skew = 0;
  /** When set, the wall clock returns this value (e.g. NaN) instead. */
  wallOverride: number | null = null;
  private next = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  cleared = 0;
  monoNowMs() { return this.mono; }
  wallNowMs() { return this.wallOverride !== null ? this.wallOverride : WALL0 + (this.mono - 100_000) + this.skew; }
  setTimer(fn: () => void, ms: number) { const id = this.next++; this.timers.set(id, { at: this.mono + ms, fn }); return id; }
  clearTimer(id: unknown) { if (this.timers.delete(id as number)) this.cleared++; }
  pending() { return this.timers.size; }
  advance(ms: number) {
    const target = this.mono + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.mono = due[1].at;
      this.timers.delete(due[0]);
      due[1].fn();
    }
    this.mono = target;
  }
}
function ticketFor(rt: FakeRuntime, o: { attemptId?: string; preAgeMs?: number; futureMs?: number } = {}): ProviderSendTicket {
  const authAt = WALL0 - (o.preAgeMs ?? 0) + (o.futureMs ?? 0);
  return issue(bindingFor(o.attemptId ?? "a1"), { sendAuthorizedAt: utcText(authAt), inFlightUntil: utcText(authAt + 160_000) }, { wallMs: rt.wallNowMs(), monoMs: rt.mono });
}
const deferred = <T = unknown>() => { let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const okResponse = (over: Record<string, unknown> = {}) => ({ model: MODEL, content: [{ type: "text", text: "{\"ok\":true}" }], stop_reason: "end_turn", usage: USAGE, _request_id: "req_abc123", ...over });

interface Call { body: any; options: any }
function fakeSdk(handler: (body: any, options: any) => unknown) {
  const instances: { opts: any; calls: Call[] }[] = [];
  class FakeSdk {
    opts: any; calls: Call[] = []; messages: any;
    constructor(opts: any) {
      this.opts = opts; instances.push(this);
      this.messages = { create: (body: any, options: any) => { this.calls.push({ body, options }); return handler(body, options); } };
    }
  }
  return { FakeSdk, instances };
}
function make(handler: (body: any, options: any) => unknown, o: { getApiKey?: () => string | undefined; loadSdk?: () => Promise<any> } = {}) {
  const rt = new FakeRuntime();
  const { FakeSdk, instances } = fakeSdk(handler);
  let loads = 0;
  const t = createAuthorizedClaudeTransportForTesting({
    timings: TIMINGS,
    getApiKey: o.getApiKey ?? (() => "test-key-not-real"),
    deps: { loadSdk: o.loadSdk ?? (async () => { loads++; return { default: FakeSdk as any }; }) },
    runtime: rt,
  });
  return { rt, t, instances, loads: () => loads };
}
const run = (t: { execute(i: any): Promise<AuthorizedCallResult> }, ticket: ProviderSendTicket, over: Record<string, unknown> = {}) =>
  t.execute({ ticket, authorization: AUTH, request: goodRequest(), verifyOwnership: async () => true, ...over });
const settle = (r: AuthorizedCallResult) => {
  const o = r.status === "INVOKED_FAILED" || r.status === "NOT_SENT" ? r.outcome : r.status === "RESPONSE_PENDING_VERDICT" ? resolvePendingResponse(r.pending, "ACCEPTED") : null;
  return mapOutcomeToSettlement(o);
};
/** The PRIVATE record behind a command's sealed evidence (read through the service-side reader, not through public fields). */
const recordOf = (m: ReturnType<typeof settle>, id = "a1") => (m.ok && "evidence" in m.command ? genuineKnownCostEvidence((m.command as any).evidence, bindingFor(id)) : null);
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("authorization, claim ordering and duplicates", () => {
  it("a valid authorization permits exactly one SDK invocation with explicit zero retries and a fixed endpoint", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const ticket = ticketFor(rt);
    const r = await run(t, ticket);
    expect(r.status).toBe("RESPONSE_PENDING_VERDICT");
    expect(ticket.state).toBe("INVOKED");
    expect(instances).toHaveLength(1);
    expect(instances[0]!.calls).toHaveLength(1);
    expect(instances[0]!.opts).toMatchObject({ maxRetries: 0, baseURL: "https://api.anthropic.com", authToken: null });
    expect(instances[0]!.calls[0]!.options.maxRetries).toBe(0);
    expect(instances[0]!.calls[0]!.options.timeout).toBe(119_000); // D - age(0) - tolerance(1000)
    const m = settle(r);
    expect(m.ok && m.command.outcome).toBe("COMPLETED_KNOWN_COST");
    expect(m.ok && normalizeFirstSettlement(bindingFor(), px, m.command).ok).toBe(true);
  });
  it("lazy initialisation: nothing is loaded until an authorised call has passed identity, claim and verification", async () => {
    const { rt, t, loads } = make(() => okResponse());
    expect(loads()).toBe(0);
    expect(t.sdkInitCount()).toBe(0);
    await run(t, { forged: true } as any);
    await run(t, ticketFor(rt, { attemptId: "z" }), { authorization: makeAuthorization({ model: "x" }) });
    await run(t, ticketFor(rt, { attemptId: "y" }), { request: { ...goodRequest(), maxTokens: 1 } });
    expect(loads()).toBe(0);
    await run(t, ticketFor(rt, { attemptId: "ok" }));
    await run(t, ticketFor(rt, { attemptId: "ok2" }));
    expect(loads()).toBe(1);
    expect(t.sdkInitCount()).toBe(1);
  });
  it("forged, copied and wrong-authorization callers are REJECTED, consume nothing and leave the legitimate owner able to proceed", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const ticket = ticketFor(rt);
    for (const bad of [null, undefined, {}, { ...ticket }, Object.create(Object.getPrototypeOf(ticket)), new Proxy(ticket, {})])
      expect(await run(t, bad as any)).toEqual({ status: "REJECTED", reason: "ticket-invalid" });
    expect(await run(t, ticket, { authorization: makeAuthorization({ jobId: "other" }) })).toEqual({ status: "REJECTED", reason: "authorization-mismatch" });
    expect(await run(t, ticket, { authorization: { ...AUTH, get model() { return MODEL; } } })).toEqual({ status: "REJECTED", reason: "authorization-mismatch" });
    expect(await t.execute(null as any)).toEqual({ status: "REJECTED", reason: "ticket-invalid" });
    expect(ticket.state).toBe("ISSUED"); // nothing was consumed
    expect(instances).toHaveLength(0);
    const r = await run(t, ticket);
    expect(r.status).toBe("RESPONSE_PENDING_VERDICT");
  });
  it("input members are read exactly once", async () => {
    const { rt, t } = make(() => okResponse());
    const reads: Record<string, number> = { ticket: 0, authorization: 0, request: 0, signal: 0, verifyOwnership: 0 };
    const ticket = ticketFor(rt);
    const input = {
      get ticket() { reads.ticket!++; return ticket; }, get authorization() { reads.authorization!++; return AUTH; },
      get request() { reads.request!++; return goodRequest(); }, get signal() { reads.signal!++; return undefined; },
      get verifyOwnership() { reads.verifyOwnership!++; return async () => true; },
    };
    await t.execute(input as any);
    expect(reads).toEqual({ ticket: 1, authorization: 1, request: 1, signal: 1, verifyOwnership: 1 });
  });
  it("concurrent use of one authorization: the second caller is rejected with no settlement authority, the SDK runs once, even with delayed initialisation", async () => {
    const gate = deferred<void>();
    const { rt, t, instances } = make(() => okResponse(), { loadSdk: async () => { await gate.promise; return { default: fakeSdkClass(instancesRef) as any }; } });
    // a dedicated FakeSdk class for the delayed loader
    const instancesRef: { opts: any; calls: Call[] }[] = [];
    function fakeSdkClass(sink: typeof instancesRef) { return class { opts: any; calls: Call[] = []; messages = { create: (b: any, o: any) => { this.calls.push({ body: b, options: o }); return okResponse(); } }; constructor(opts: any) { this.opts = opts; sink.push(this); } }; }
    const ticket = ticketFor(rt);
    const first = run(t, ticket);
    await flush();
    expect(ticket.state).toBe("CLAIMED"); // the legitimate owner already holds the claim during asynchronous preparation
    expect(await run(t, ticket)).toEqual({ status: "REJECTED", reason: "claim-unavailable" });
    expect(await run(t, ticket, { authorization: makeAuthorization({ jobId: "bad" }) })).toEqual({ status: "REJECTED", reason: "authorization-mismatch" });
    gate.resolve();
    expect((await first).status).toBe("RESPONSE_PENDING_VERDICT");
    expect(instancesRef).toHaveLength(1);
    expect(instancesRef[0]!.calls).toHaveLength(1);
    void instances;
  });
  it("a grant cannot be reused across clients or transports: a second transport with the same ticket never invokes", async () => {
    const a = make(() => okResponse()), b = make(() => okResponse());
    const ticket = ticketFor(a.rt);
    expect((await run(a.t, ticket)).status).toBe("RESPONSE_PENDING_VERDICT");
    expect(await run(b.t, ticket)).toEqual({ status: "REJECTED", reason: "claim-unavailable" });
    expect(b.instances).toHaveLength(0);
    expect(a.instances[0]!.calls).toHaveLength(1);
  });
  it("the module exposes no raw SDK client, grant or minter", () => {
    expect(Object.keys(transportModule).sort()).toEqual(["CLOCK_TOLERANCE_MS", "checkClockConsistency", "computeCallBudget", "createAuthorizedClaudeTransport", "createAuthorizedClaudeTransportForTesting"]);
    const t = transportModule.createAuthorizedClaudeTransport({ timings: TIMINGS, getApiKey: () => undefined });
    expect(Object.keys(t)).toEqual(["execute"]);
    expect(Object.isFrozen(t)).toBe(true);
    expect(() => transportModule.createAuthorizedClaudeTransport({ timings: { ...TIMINGS, wholeCallDeadlineMs: 0 }, getApiKey: () => "k" })).toThrow(RangeError);
  });
});

describe("pre-invocation failures by the legitimate owner produce genuine ABANDONED evidence", () => {
  const settleOk = (r: AuthorizedCallResult, id = "a1") => { const m = settle(r); return m.ok && m.command.outcome === "PROVEN_NOT_SENT" && normalizeFirstSettlement(bindingFor(id), px, m.command).ok; };
  it("missing credentials", async () => {
    const { rt, t, instances } = make(() => okResponse(), { getApiKey: () => undefined });
    const ticket = ticketFor(rt);
    const r = await run(t, ticket);
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "missing-credentials" });
    expect(ticket.state).toBe("ABANDONED");
    expect(instances).toHaveLength(0);
    expect(settleOk(r)).toBe(true);
  });
  it("SDK load failure and client construction failure", async () => {
    for (const [loadSdk, reason] of [[async () => { throw new Error("boom"); }, "sdk-load-failed"], [async () => ({ default: class { constructor() { throw new Error("x"); } } }), "client-init-failed"]] as const) {
      const { rt, t } = make(() => okResponse(), { loadSdk: loadSdk as any });
      const r = await run(t, ticketFor(rt));
      expect(r).toMatchObject({ status: "NOT_SENT", reason });
      expect(settleOk(r)).toBe(true);
    }
  });
  it("request snapshot rejection and every verification failure abandon the claim without calling the SDK", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const getter = goodRequest(); Object.defineProperty(getter, "user", { get: () => "x", enumerable: true });
    for (const [req, reason] of [
      [getter, "request-snapshot-rejected"],
      [{ ...goodRequest(), model: "claude-opus-5-5" }, "request-verification-failed:model-mismatch"],
      [{ ...goodRequest(), maxTokens: 20_000 }, "request-verification-failed:max-tokens-invalid"],
      [{ ...goodRequest(), system: "other" }, "request-verification-failed:system-prompt-pin-mismatch"],
      [{ ...goodRequest(), user: "other" }, "request-verification-failed:prompt-fingerprint-mismatch"],
      [{ ...goodRequest(), outputSchema: { type: "object" } }, "request-verification-failed:wire-schema-fingerprint-mismatch"],
    ] as const) {
      const ticket = ticketFor(rt);
      const r = await run(t, ticket, { request: req });
      expect(r).toMatchObject({ status: "NOT_SENT", reason });
      expect(ticket.state).toBe("ABANDONED");
      expect(settleOk(r)).toBe(true);
    }
    expect(instances).toHaveLength(0);
  });
  it("cancellation before invocation (already aborted, or during delayed initialisation)", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const pre = new AbortController(); pre.abort();
    const r1 = await run(t, ticketFor(rt), { signal: pre.signal });
    expect(r1).toMatchObject({ status: "NOT_SENT", reason: "cancelled-before-invocation" });
    expect(instances).toHaveLength(0);
    const gate = deferred<void>(); const ctl = new AbortController();
    const slow = make(() => okResponse(), { loadSdk: async () => { await gate.promise; return { default: class { messages = { create: () => okResponse() }; } as any }; } });
    const ticket = ticketFor(slow.rt);
    const p = run(slow.t, ticket, { signal: ctl.signal });
    await flush();
    ctl.abort(); gate.resolve();
    const r2 = await p;
    expect(r2).toMatchObject({ status: "NOT_SENT", reason: "cancelled-before-invocation" });
    expect(ticket.state).toBe("ABANDONED");
    expect(settleOk(r2)).toBe(true);
  });
});

describe("deadline arithmetic (pure) and enforcement", () => {
  const base = { sendAuthorizedAt: utcText(WALL0), inFlightUntil: utcText(WALL0 + 160_000), receivedWallMs: WALL0, receivedMonoMs: 5_000, nowMonoMs: 5_000, timings: TIMINGS };
  const at = (preAge: number, o: Partial<typeof base> = {}) => computeCallBudget({ ...base, sendAuthorizedAt: utcText(WALL0 - preAge), inFlightUntil: utcText(WALL0 - preAge + 160_000), ...o });
  it("budget = D - age - tolerance; the tolerance is subtracted, never added", () => {
    expect(CLOCK_TOLERANCE_MS).toBe(1_000);
    expect(at(0)).toEqual({ ok: true, budgetMs: 119_000, ageMs: 0 });
    expect(at(10_000, { nowMonoMs: 5_000 + 5_000 })).toEqual({ ok: true, budgetMs: 104_000, ageMs: 15_000 }); // 10 s before receipt + 5 s local
    const b = at(0, { nowMonoMs: 5_000 + 20_000 });
    expect(b.ok && b.budgetMs).toBe(99_000);
    for (const age of [0, 1, 500, 12_345, 29_000]) { const r = at(age); expect(r.ok && r.budgetMs).toBeLessThanOrEqual(120_000 - age); }
  });
  it("the minimum useful budget (D - M = 90,000) is an exact boundary", () => {
    expect(at(29_000)).toMatchObject({ ok: true, budgetMs: 90_000 });
    expect(at(29_001)).toEqual({ ok: false, reason: "insufficient-budget" });
    expect(at(60_000)).toEqual({ ok: false, reason: "insufficient-budget" });
    expect(at(28_000, { nowMonoMs: 5_000 + 1_000 })).toMatchObject({ ok: true, budgetMs: 90_000 });
    expect(at(28_000, { nowMonoMs: 5_000 + 1_001 })).toEqual({ ok: false, reason: "insufficient-budget" });
  });
  it("future, invalid and inconsistent timestamps are refused; a future instant within the tolerance counts as age zero", () => {
    expect(at(-1_000)).toMatchObject({ ok: true, budgetMs: 119_000 }); // 1000 ms in the future: age 0, never a LONGER budget
    expect(at(-1_001)).toEqual({ ok: false, reason: "authorization-in-future" });
    expect(at(-60_000)).toEqual({ ok: false, reason: "authorization-in-future" });
    expect(at(0, { sendAuthorizedAt: "garbage" })).toEqual({ ok: false, reason: "timestamps-invalid" });
    expect(at(0, { inFlightUntil: utcText(WALL0 + 150_000) })).toEqual({ ok: false, reason: "window-mismatch" });
    expect(at(0, { receivedWallMs: NaN })).toEqual({ ok: false, reason: "timestamps-invalid" });
  });
  it("elapsed time is monotonic: a backward monotonic reading is refused and wall-clock movement is irrelevant after receipt", () => {
    expect(at(0, { nowMonoMs: 4_999 })).toEqual({ ok: false, reason: "monotonic-invalid" });
    // there is no second wall reading: the same inputs give the same answer regardless of what Date.now() does afterwards
    expect(at(1_000)).toEqual(at(1_000));
  });
  it("invalid timings are refused", () => {
    for (const timings of [{ ...TIMINGS, wholeCallDeadlineMs: 30_000 }, { ...TIMINGS, safetyMarginMs: 0 }, { ...TIMINGS, persistenceBudgetMs: 1.5 }])
      expect(at(0, { timings })).toEqual({ ok: false, reason: "timings-invalid" });
  });
  it("enforced end to end: pre-receipt age, delayed initialisation and refusal leave PROVEN_NOT_SENT evidence", async () => {
    const ok = make(() => okResponse());
    const r1 = await run(ok.t, ticketFor(ok.rt, { preAgeMs: 29_000 }));
    expect(r1.status).toBe("RESPONSE_PENDING_VERDICT");
    expect(ok.instances[0]!.calls[0]!.options.timeout).toBe(90_000);
    const refuse = make(() => okResponse());
    const tk = ticketFor(refuse.rt, { preAgeMs: 29_001 });
    expect(await run(refuse.t, tk)).toMatchObject({ status: "NOT_SENT", reason: "budget-refused:insufficient-budget" });
    expect(tk.state).toBe("ABANDONED");
    const fut = make(() => okResponse());
    expect(await run(fut.t, ticketFor(fut.rt, { futureMs: 1_001 }))).toMatchObject({ status: "NOT_SENT", reason: "budget-refused:authorization-in-future" });
    expect(fut.instances.flatMap((i) => i.calls)).toHaveLength(0); // a client may exist (budget is checked after async init) but is never invoked
    // delayed asynchronous SDK initialisation consumes budget
    const rt2 = new FakeRuntime();
    const slow = createAuthorizedClaudeTransportForTesting({ timings: TIMINGS, getApiKey: () => "k", runtime: rt2, deps: { loadSdk: async () => { rt2.mono += 20_000; return { default: class { messages = { create: () => okResponse() }; } as any }; } } });
    const t2 = ticketFor(rt2, { preAgeMs: 10_000 });
    expect(await run(slow, t2)).toMatchObject({ status: "NOT_SENT", reason: "budget-refused:insufficient-budget" }); // 10 s + 20 s = 30 s > 29 s
    expect(t2.state).toBe("ABANDONED");
  });
});

describe("whole-call behaviour, cancellation and late completion", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  it("a never-settling SDK operation ends at the deadline as UNKNOWN_COST (never PROVEN_NOT_SENT) and the underlying request is aborted", async () => {
    process.on("unhandledRejection", onUnhandled);
    const d = deferred();
    const { rt, t, instances } = make(() => d.promise);
    const ticket = ticketFor(rt);
    const p = run(t, ticket);
    await flush();
    expect(rt.pending()).toBe(1);
    rt.advance(118_999);
    expect(ticket.state).toBe("INVOKED");
    rt.advance(1);
    const r = await p;
    expect(r).toMatchObject({ status: "INVOKED_FAILED", terminal: "timeout" });
    const m = settle(r);
    expect(m.ok && m.command.outcome).toBe("UNKNOWN_COST");
    expect(m.ok && (m.command as any).errorCategory).toBe("timeout");
    expect(m.ok && normalizeFirstSettlement(bindingFor(), px, { outcome: "PROVEN_NOT_SENT", claim: (m.command as any).claim }).ok).toBe(false);
    expect(instances[0]!.calls[0]!.options.signal.aborted).toBe(true);
    expect(rt.pending()).toBe(0);
    d.resolve(okResponse()); // late fulfilment: discarded
    await flush();
    expect(await p).toBe(r);
    expect(unhandled).toEqual([]);
    process.off("unhandledRejection", onUnhandled);
  });
  it("late rejection and late fulfilment after a terminal outcome are discarded without unhandled rejections or a second outcome", async () => {
    process.on("unhandledRejection", onUnhandled);
    const d = deferred();
    const { rt, t } = make(() => d.promise);
    const p = run(t, ticketFor(rt));
    await flush();
    rt.advance(119_000);
    const r = await p;
    expect(r.status).toBe("INVOKED_FAILED");
    d.reject(new Error("late failure with sk-ant-secretsecretsecret"));
    await flush();
    expect(JSON.stringify(r)).not.toMatch(/sk-ant|late failure/);
    expect(unhandled).toEqual([]);
    process.off("unhandledRejection", onUnhandled);
  });
  it("a response just before the deadline wins; the timer and listener are cleaned up", async () => {
    const d = deferred();
    const { rt, t } = make(() => d.promise);
    // R3-4D.5.D.2.2: since Q9 a successful call registers TWO abort listeners, strictly one after the other: (1) the final ownership verification's, removed as soon as the
    // verifier answers true (before the SDK is invoked), then (2) the whole-call terminal's, removed when the response wins. `peak` is measured from the real set.
    let added = 0, removed = 0, peak = 0;
    const listeners = new Set<unknown>();
    const signal = { aborted: false, addEventListener: (_: string, fn: unknown) => { added++; listeners.add(fn); peak = Math.max(peak, listeners.size); }, removeEventListener: (_: string, fn: unknown) => { removed++; listeners.delete(fn); } };
    const p = run(t, ticketFor(rt), { signal });
    await flush();
    rt.advance(118_999);
    d.resolve(okResponse());
    const r = await p;
    expect(r.status).toBe("RESPONSE_PENDING_VERDICT");
    expect(rt.pending()).toBe(0);
    expect(added).toBe(2); // ownership verification + whole-call terminal
    expect(removed).toBe(2);
    expect(peak).toBe(1); // sequential: the verification listener is gone before the whole-call listener exists
    expect(listeners.size).toBe(0);
  });
  it("cancellation after invocation is UNKNOWN_COST, aborts the SDK request and cleans up", async () => {
    const d = deferred();
    const { rt, t, instances } = make(() => d.promise);
    const ctl = new AbortController();
    const ticket = ticketFor(rt);
    const p = run(t, ticket, { signal: ctl.signal });
    await flush();
    ctl.abort();
    const r = await p;
    expect(r).toMatchObject({ status: "INVOKED_FAILED", terminal: "cancelled" });
    expect(ticket.state).toBe("INVOKED");
    expect(instances[0]!.calls[0]!.options.signal.aborted).toBe(true);
    const m = settle(r);
    expect(m.ok && (m.command as any).errorCategory).toBe("cancelled");
    expect(rt.pending()).toBe(0);
  });
  it("simultaneous timeout and cancellation is deterministic: cancellation wins when it is already visible at the deadline", async () => {
    const d = deferred();
    const { rt, t } = make(() => d.promise);
    const fake = { aborted: false, addEventListener() {}, removeEventListener() {} };
    const p = run(t, ticketFor(rt), { signal: fake });
    await flush();
    fake.aborted = true; // visible, but no abort event was delivered
    rt.advance(119_000);
    expect(await p).toMatchObject({ status: "INVOKED_FAILED", terminal: "cancelled" });
  });
  it("R3-4C.4C.1: a response or error processed AFTER the deadline (timer callback not yet run) is not accepted; it is a timeout, hence UNKNOWN_COST", async () => {
    for (const settleWith of ["response", "error"] as const) {
      const d = deferred();
      const { rt, t } = make(() => d.promise);
      const p = run(t, ticketFor(rt));
      await flush();
      rt.mono += 119_000; // the deadline has passed in monotonic time, but the timer callback has not been delivered
      if (settleWith === "response") d.resolve(okResponse()); else d.reject(new Error("late"));
      const r = await p;
      expect(r, settleWith).toMatchObject({ status: "INVOKED_FAILED", terminal: "timeout" });
      const m = settle(r);
      expect(m.ok && m.command.outcome).toBe("UNKNOWN_COST");
      expect(m.ok && "evidence" in m.command).toBe(false); // a late response never becomes known-cost evidence
    }
  });
  it("R3-4C.4C.1: cancellation that is already visible when a completion is processed wins over that completion", async () => {
    const d = deferred();
    const { rt, t } = make(() => d.promise);
    const fake = { aborted: false, addEventListener() {}, removeEventListener() {} };
    const p = run(t, ticketFor(rt), { signal: fake });
    await flush();
    fake.aborted = true; // visible, but no abort event was delivered
    d.resolve(okResponse());
    expect(await p).toMatchObject({ status: "INVOKED_FAILED", terminal: "cancelled" });
  });
  it("R3-4C.4C.1: the effective deadline never exceeds D - tolerance after the authorization instant, nor the authorization window", () => {
    const D = 120_000, tol = 1_000;
    for (const preAge of [-1_000, -500, 0, 1, 999, 10_000, 15_000, 29_000]) {
      for (const elapsed of [0, 1, 250, 5_000, 20_000]) {
        const at = WALL0 - preAge;
        const r = computeCallBudget({ sendAuthorizedAt: utcText(at), inFlightUntil: utcText(at + 160_000), receivedWallMs: WALL0, receivedMonoMs: 1_000, nowMonoMs: 1_000 + elapsed, timings: TIMINGS });
        if (!r.ok) continue; // refused is always safe
        const deadlineWall = WALL0 + elapsed + r.budgetMs; // absolute wall instant of the call deadline implied by the budget
        expect(deadlineWall, `${preAge}/${elapsed}`).toBeLessThanOrEqual(at + D - tol + Math.max(0, at - WALL0)); // never beyond D - tolerance (a future instant only shortens)
        expect(deadlineWall).toBeLessThanOrEqual(at + 160_000); // never beyond the whole authorization window (D + P + M)
        expect(r.budgetMs).toBeGreaterThanOrEqual(D - 30_000); // never below the minimum useful budget
      }
    }
  });
  it("a synchronous SDK throw after the grant is treated as ambiguous: INVOKED, UNKNOWN_COST, never PROVEN_NOT_SENT", async () => {
    const { rt, t } = make(() => { throw new Error("synchronous failure"); });
    const ticket = ticketFor(rt);
    const r = await run(t, ticket);
    expect(r).toMatchObject({ status: "INVOKED_FAILED", terminal: "failure" });
    expect(ticket.state).toBe("INVOKED");
    const m = settle(r);
    expect(m.ok && m.command.outcome).toBe("UNKNOWN_COST");
  });
  it("provider errors are classified from sanitised fields only and never leak request text or credentials", async () => {
    const err = Object.assign(new Error("echo " + goodRequest().user.slice(0, 60) + " Bearer abcdefghijklmnop sk-ant-aaaaaaaaaaaa"), { status: 429, name: "RateLimitError", error: { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, request_id: "req_0123456789ab" });
    const { rt, t } = make(() => Promise.reject(err));
    const r = await run(t, ticketFor(rt));
    expect(r).toMatchObject({ status: "INVOKED_FAILED", terminal: "failure" });
    const m = settle(r);
    expect(m.ok && m.command).toMatchObject({ outcome: "UNKNOWN_COST", errorCategory: "rate-limit", httpStatus: 429 });
    expect(JSON.stringify(m.ok && { ...m.command, claim: undefined })).not.toMatch(/Bearer|sk-ant|echo|test-key/);
  });
});

describe("financial classification of SDK-level completion", () => {
  const go = async (res: unknown) => { const { rt, t } = make(() => res); return run(t, ticketFor(rt)); };
  it("valid response -> pending the platform verdict (SDK completion is not platform acceptance)", async () => {
    const r = await go(okResponse());
    expect(r.status).toBe("RESPONSE_PENDING_VERDICT");
    if (r.status === "RESPONSE_PENDING_VERDICT") expect(r.pending).toMatchObject({ kind: "PENDING_RESPONSE", rawText: "{\"ok\":true}", stopReason: "end_turn", model: MODEL });
    expect(settle(await go(okResponse())).ok).toBe(true); // accepted verdict maps
    const rej = await go(okResponse());
    const m = rej.status === "RESPONSE_PENDING_VERDICT" ? mapOutcomeToSettlement(resolvePendingResponse(rej.pending, "REJECTED")) : null;
    expect(m && m.ok && m.command.outcome).toBe("FAILED_KNOWN_COST");
  });
  it("missing or invalid usage is UNKNOWN_COST, never zero", async () => {
    for (const res of [okResponse({ usage: undefined }), okResponse({ usage: null }), okResponse({ usage: {} }), okResponse({ usage: { input_tokens: -1, output_tokens: 1 } }), okResponse({ usage: { input_tokens: 1.5, output_tokens: 1 } }), null, "text", 5]) {
      const r = await go(res);
      expect(r).toMatchObject({ status: "INVOKED_FAILED", terminal: "unusable-response" });
      const m = settle(r);
      expect(m.ok && m.command.outcome).toBe("UNKNOWN_COST");
      expect(m.ok && (m.command as any).errorCategory).toBe("usage-invalid");
    }
  });
  it("priceable usage with unusable content is FAILED_KNOWN_COST with the reported usage", async () => {
    const cases: [unknown, string][] = [
      [okResponse({ stop_reason: "max_tokens" }), "response-stop-reason"],
      [okResponse({ model: "claude-opus-5-5" }), "response-model-mismatch"],
      [okResponse({ content: [] }), "response-malformed"],
      [okResponse({ content: [{ type: "tool_use", id: "x" }] }), "response-malformed"],
      [okResponse({ content: "text" }), "response-malformed"],
      [okResponse({ content: [{ type: "text", text: "" }] }), "response-malformed"],
    ];
    for (const [res, cat] of cases) {
      const r = await go(res);
      const m = settle(r);
      expect(m.ok && m.command.outcome, cat).toBe("FAILED_KNOWN_COST");
      expect(recordOf(m)).toMatchObject({ settlement: "FAILED_KNOWN_COST", errorCategory: cat });
      expect(recordOf(m)!.usage).toEqual(USAGE);
      expect(m.ok && "usage" in m.command).toBe(false); // the command carries evidence, never raw usage
      expect(m.ok && normalizeFirstSettlement(bindingFor(), px, m.command).ok).toBe(true);
    }
  });
  it("thinking blocks are ignored; the provider request id is preserved only when well-formed", async () => {
    const r = await go(okResponse({ content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "{}" }], _request_id: "req_ok-1" }));
    expect(r.status).toBe("RESPONSE_PENDING_VERDICT");
    const m = settle(r);
    expect(recordOf(m)!.providerRequestId).toBe("req_ok-1");
    const bad = settle(await go(okResponse({ _request_id: "has space & sk-ant-x" })));
    expect(recordOf(bad)!.providerRequestId).toBeNull();
  });
  it("BYPASS CLOSED (was the documented limit): raw usage with a genuine INVOKED claim is rejected; only transport-minted evidence settles known cost", async () => {
    const { rt, t } = make(() => okResponse());
    const r = await run(t, ticketFor(rt));
    if (r.status !== "RESPONSE_PENDING_VERDICT") throw new Error("expected a pending response");
    const m = settle(r);
    expect(m.ok).toBe(true);
    const claim = (m.ok && (m.command as any).claim)!;
    const evidence = (m.ok && (m.command as any).evidence)!;
    // the previously demonstrated bypass: a genuine INVOKED claim plus caller-fabricated usage
    for (const outcome of ["COMPLETED_KNOWN_COST", "FAILED_KNOWN_COST"] as const) {
      expect(normalizeFirstSettlement(bindingFor(), px, { outcome, claim, usage: { input_tokens: 1, output_tokens: 1 } } as any)).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "usage" });
      // fabricated usage cannot ride along with genuine evidence either: no override, no merge
      expect(normalizeFirstSettlement(bindingFor(), px, { outcome, claim, evidence, usage: { input_tokens: 1, output_tokens: 1 } } as any)).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "usage" });
    }
    // the genuine command settles, priced by the service from the evidence's private usage
    const ok = normalizeFirstSettlement(bindingFor(), px, m.ok ? m.command : (null as any));
    expect(ok.ok && ok.value.usage).toMatchObject({ inputTokens: 1000, outputTokens: 500 });
  });
});

describe("R3-4C.4C.3 final pre-invocation clock cross-check (refuse-only)", () => {
  const base = { receivedWallMs: 1_000_000, receivedMonoMs: 5_000 };
  const chk = (wallElapsed: number, monoElapsed: number, o: Partial<Parameters<typeof checkClockConsistency>[0]> = {}) =>
    checkClockConsistency({ ...base, nowWallMs: base.receivedWallMs + wallElapsed, nowMonoMs: base.receivedMonoMs + monoElapsed, ...o });
  it("pure: synchronized elapsed time is accepted; divergence exactly at the tolerance is accepted, one millisecond more is refused", () => {
    expect(chk(0, 0)).toEqual({ ok: true });
    expect(chk(5_000, 5_000)).toEqual({ ok: true });
    expect(chk(5_000, 4_999.6)).toEqual({ ok: true }); // sub-millisecond monotonic fraction
    expect(chk(6_000, 5_000)).toEqual({ ok: true }); // divergence == 1,000 (forward)
    expect(chk(4_000, 5_000)).toEqual({ ok: true }); // divergence == 1,000 (backward, wall elapsed still >= 0)
    expect(chk(6_001, 5_000)).toEqual({ ok: false, reason: "clock-divergence" });
    expect(chk(3_999, 5_000)).toEqual({ ok: false, reason: "clock-divergence" });
  });
  it("pure: backward and forward wall movement, a suspension, and negative elapsed values are refused", () => {
    expect(chk(-1, 0)).toEqual({ ok: false, reason: "wall-backward" });
    expect(chk(-3_600_000, 2_000)).toEqual({ ok: false, reason: "wall-backward" });
    expect(chk(3_600_000, 2_000)).toEqual({ ok: false, reason: "clock-divergence" }); // forward step
    expect(chk(60_000, 0)).toEqual({ ok: false, reason: "clock-divergence" }); // suspension: wall advanced, monotonic did not
    expect(chk(0, -1)).toEqual({ ok: false, reason: "monotonic-backward" });
  });
  it("pure: invalid or non-finite readings and invalid tolerance are refused", () => {
    for (const bad of [NaN, Infinity, -Infinity, undefined as any, null as any, "5" as any]) {
      expect(checkClockConsistency({ ...base, nowWallMs: bad, nowMonoMs: 5_000 }), String(bad)).toEqual({ ok: false, reason: "clock-invalid" });
      expect(checkClockConsistency({ ...base, nowWallMs: 1_000_000, nowMonoMs: bad }), String(bad)).toEqual({ ok: false, reason: "clock-invalid" });
      expect(checkClockConsistency({ receivedWallMs: bad, receivedMonoMs: 5_000, nowWallMs: 1, nowMonoMs: 5_000 })).toEqual({ ok: false, reason: "clock-invalid" });
      expect(checkClockConsistency({ receivedWallMs: 1, receivedMonoMs: bad, nowWallMs: 1, nowMonoMs: 5_000 })).toEqual({ ok: false, reason: "clock-invalid" });
    }
    expect(chk(0, 0, { toleranceMs: -1 })).toEqual({ ok: false, reason: "clock-invalid" });
    expect(chk(0, 0, { toleranceMs: 1.5 })).toEqual({ ok: false, reason: "clock-invalid" });
  });
  it("normal synchronized clocks: the call is invoked once with the UNCHANGED conservative deadline (119,000 ms at age 0)", async () => {
    const { rt, t, instances } = make(() => okResponse());
    expect((await run(t, ticketFor(rt))).status).toBe("RESPONSE_PENDING_VERDICT");
    expect(instances[0]!.calls).toHaveLength(1);
    expect(instances[0]!.calls[0]!.options.timeout).toBe(119_000);
    // a tolerated divergence of exactly 1,000 ms is accepted and does NOT change the budget
    const b = make(() => okResponse());
    const tk = ticketFor(b.rt);
    b.rt.skew = 1_000;
    expect((await run(b.t, tk)).status).toBe("RESPONSE_PENDING_VERDICT");
    expect(b.instances[0]!.calls[0]!.options.timeout).toBe(119_000);
  });
  const refusedCase = async (mutate: (rt: FakeRuntime) => void, reason: string) => {
    const { rt, t, instances } = make(() => okResponse());
    const ticket = ticketFor(rt);
    mutate(rt);
    const r = await run(t, ticket);
    expect(r).toMatchObject({ status: "NOT_SENT", reason: `clock-check-refused:${reason}` });
    expect(ticket.state).toBe("ABANDONED"); // genuine abandonment evidence
    expect(instances.flatMap((i) => i.calls)).toHaveLength(0); // no SDK invocation
    const m = settle(r);
    expect(m.ok && m.command.outcome).toBe("PROVEN_NOT_SENT"); // the appropriate outcome
    expect(m.ok && normalizeFirstSettlement(bindingFor(), px, m.command).ok).toBe(true);
  };
  it("backward wall-clock movement after receipt refuses the invocation (PROVEN_NOT_SENT, nothing sent)", async () => {
    await refusedCase((rt) => { rt.skew = -60_000; }, "wall-backward");
  });
  it("forward wall-clock movement after receipt refuses the invocation", async () => {
    await refusedCase((rt) => { rt.skew = 3_600_000; }, "clock-divergence");
  });
  it("a simulated suspension (wall advanced, monotonic did not) refuses the invocation", async () => {
    await refusedCase((rt) => { rt.skew = 45_000; }, "clock-divergence");
  });
  it("a divergence one millisecond over the tolerance refuses; invalid wall readings refuse", async () => {
    await refusedCase((rt) => { rt.skew = 1_001; }, "clock-divergence");
    await refusedCase((rt) => { rt.wallOverride = Number.NaN; }, "clock-invalid");
    await refusedCase((rt) => { rt.wallOverride = Number.POSITIVE_INFINITY; }, "clock-invalid");
  });
  it("a runtime whose wall clock throws is refused as invalid", async () => {
    await refusedCase((rt) => { rt.wallNowMs = () => { throw new Error("no clock"); }; }, "clock-invalid");
  });
  it("the real SDK path: a refused cross-check makes ZERO HTTP attempts", async () => {
    const recs: unknown[] = [];
    const rt = new FakeRuntime();
    const t = createAuthorizedClaudeTransportForTesting({ timings: TIMINGS, getApiKey: () => "k", runtime: rt, deps: { loadSdk: () => import("@anthropic-ai/sdk") as any, fetch: async (...a: unknown[]) => { recs.push(a); return new Response("{}"); } } });
    const ticket = ticketFor(rt);
    rt.skew = 90_000;
    expect(await run(t, ticket)).toMatchObject({ status: "NOT_SENT", reason: "clock-check-refused:clock-divergence" });
    expect(recs).toHaveLength(0);
  });
  it("valid clocks never extend the budget: the budget arithmetic is unchanged and the cross-check does not alter it", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const ticket = ticketFor(rt, { preAgeMs: 10_000 });
    rt.mono += 5_000; // 5 s of local delay, wall in step
    await run(t, ticket);
    expect(instances[0]!.calls[0]!.options.timeout).toBe(104_000); // 120,000 - (10,000 + 5,000) - 1,000: exactly the pre-existing arithmetic
  });
});

describe("real SDK 0.40.1 through a RECORDING FAKE FETCH (no network)", () => {
  interface Rec { url: string; init: any }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": "req_fetch_1" } });
  function realSdkTransport(respond: (n: number, init: any) => Response | Promise<Response>) {
    const recs: Rec[] = [];
    const rt = new FakeRuntime();
    /** Resolved the instant the REAL SDK has handed its (single) HTTP request to the recording fake fetch. */
    const requestSeen = deferred<void>();
    const fetch = async (url: unknown, init: any) => { recs.push({ url: String(url), init }); requestSeen.resolve(); return respond(recs.length, init); };
    const t = createAuthorizedClaudeTransportForTesting({ timings: TIMINGS, getApiKey: () => "test-key-not-real", runtime: rt, deps: { loadSdk: () => import("@anthropic-ai/sdk") as any, fetch } });
    return { recs, rt, t, requestSeen };
  }
  const GUARD_MS = 4_000; // REAL-time safety bound for a test barrier only; it never feeds the transport's (fake) clock or any deadline.
  /**
   * Waits for an event-driven barrier, but fails with a meaningful message when the transport completes first (e.g. the invocation was refused
   * and the call ended as NOT_SENT) or when the barrier is not reached within the bounded real-time guard. Never hangs.
   */
  async function reach(label: string, barrier: Promise<unknown>, transport: Promise<AuthorizedCallResult>): Promise<void> {
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        barrier,
        transport.then((r) => { throw new Error(`${label}: the transport completed BEFORE the barrier was reached: ${JSON.stringify({ status: r.status, reason: (r as any).reason, terminal: (r as any).terminal })}`); }),
        new Promise<never>((_, reject) => { guard = setTimeout(() => reject(new Error(`${label}: the barrier was not reached within ${GUARD_MS} real ms`)), GUARD_MS); }),
      ]);
    } finally { if (guard !== undefined) clearTimeout(guard); }
  }
  /** Deterministic cleanup: fire any remaining fake timer, then wait (bounded) for the transport promise to settle so nothing is left dangling. */
  async function drainTransport(rt: FakeRuntime, transport: Promise<AuthorizedCallResult>): Promise<void> {
    rt.advance(1_000_000);
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([transport.then(() => undefined, () => undefined), new Promise<void>((r) => { guard = setTimeout(r, GUARD_MS); })]);
    } finally { if (guard !== undefined) clearTimeout(guard); }
  }
  /** A fake-fetch promise that stays pending until the SDK aborts its request (a real network stack rejects on abort). */
  const pendingUntilAborted = (init: any) => new Promise<Response>((_, reject) => {
    const s: AbortSignal | undefined = init?.signal;
    const fail = () => reject(new Error("aborted"));
    if (!s) return;
    if (s.aborted) fail(); else s.addEventListener("abort", fail, { once: true });
  });
  it("serializes exactly the verified request as the structured-output body, on one HTTP attempt to the fixed endpoint", async () => {
    const { recs, rt, t } = realSdkTransport(() => json(200, { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [{ type: "text", text: "{}" }], stop_reason: "end_turn", stop_sequence: null, usage: USAGE }));
    const r = await run(t, ticketFor(rt));
    expect(r.status).toBe("RESPONSE_PENDING_VERDICT");
    expect(recs).toHaveLength(1);
    expect(recs[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    const sent = JSON.parse(recs[0]!.init.body);
    const req = goodRequest();
    expect(sent).toEqual({ model: req.model, max_tokens: 16_000, system: req.system, messages: [{ role: "user", content: req.user }], output_config: { format: { type: "json_schema", schema: req.outputSchema } } });
    expect(Object.keys(sent).sort()).toEqual(["max_tokens", "messages", "model", "output_config", "system"]);
    expect(JSON.stringify(sent)).not.toMatch(/tool|stream|temperature/);
  });
  it("HTTP 429, 500 and 529 each cause exactly ONE request (SDK retries are disabled) and settle as UNKNOWN_COST", async () => {
    for (const [status, cat] of [[429, "rate-limit"], [500, "server-error"], [529, "overloaded"]] as const) {
      const { recs, rt, t } = realSdkTransport(() => json(status, { type: "error", error: { type: "api_error", message: "nope" } }));
      const ticket = ticketFor(rt);
      const r = await run(t, ticket);
      expect(recs, String(status)).toHaveLength(1);
      expect(r).toMatchObject({ status: "INVOKED_FAILED", terminal: "failure" });
      expect(ticket.state).toBe("INVOKED");
      const m = settle(r);
      expect(m.ok && m.command).toMatchObject({ outcome: "UNKNOWN_COST", errorCategory: cat, httpStatus: status });
    }
  });
  it("delayed response headers and a body that never completes both end at the whole-call deadline", async () => {
    // Scenario 1: the HTTP request is recorded, the response HEADERS never arrive (until the SDK aborts).
    {
      const h = realSdkTransport((_n, init) => pendingUntilAborted(init));
      const ticket = ticketFor(h.rt);
      const p = run(h.t, ticket);
      try {
        await reach("delayed headers", h.requestSeen.promise, p); // SDK loaded, ownership verified, budget computed, invoked, request handed to fetch
        expect(h.recs).toHaveLength(1);
        expect(ticket.state).toBe("INVOKED");
        expect(h.rt.pending()).toBe(1); // the whole-call deadline timer (registered immediately before the invocation) is the only fake timer
        expect(h.rt.mono).toBe(100_000); // invoked BEFORE any fake time was advanced
        h.rt.advance(119_000);
        const r = await p;
        expect(r).toMatchObject({ status: "INVOKED_FAILED", terminal: "timeout" });
        const m = settle(r);
        expect(m.ok && m.command.outcome).toBe("UNKNOWN_COST");
        expect(h.recs).toHaveLength(1); // no second HTTP attempt / retry
        expect(h.recs[0]!.init.signal.aborted).toBe(true);
        expect(h.rt.pending()).toBe(0);
      } finally { await drainTransport(h.rt, p); }
    }
    // Scenario 2: the HTTP request is recorded, HEADERS arrive, the SDK starts consuming the body, and the body never ends.
    {
      const bodyReadStarted = deferred<void>();
      let bodyCtl: ReadableStreamDefaultController<Uint8Array> | undefined;
      const h = realSdkTransport((_n, init) => new Response(new ReadableStream<Uint8Array>({
        start(c) { bodyCtl = c; const s: AbortSignal | undefined = init?.signal; if (s) s.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* already closed */ } }, { once: true }); },
        pull() { bodyReadStarted.resolve(); }, // with highWaterMark 0 this runs only when a reader requests data: the SDK is consuming the body
      }, { highWaterMark: 0 }), { status: 200, headers: { "content-type": "application/json" } }));
      const ticket = ticketFor(h.rt);
      const p = run(h.t, ticket);
      try {
        await reach("stalled body (request)", h.requestSeen.promise, p);
        await reach("stalled body (body consumption)", bodyReadStarted.promise, p);
        expect(h.recs).toHaveLength(1);
        expect(ticket.state).toBe("INVOKED");
        expect(h.rt.pending()).toBe(1);
        expect(h.rt.mono).toBe(100_000);
        h.rt.advance(119_000);
        const r = await p;
        expect(r).toMatchObject({ status: "INVOKED_FAILED", terminal: "timeout" });
        const m = settle(r);
        expect(m.ok && m.command.outcome).toBe("UNKNOWN_COST");
        expect(h.recs).toHaveLength(1);
        expect(h.recs[0]!.init.signal.aborted).toBe(true);
        expect(h.rt.pending()).toBe(0);
      } finally {
        await drainTransport(h.rt, p);
        try { bodyCtl?.error(new Error("test cleanup")); } catch { /* already errored or closed */ }
      }
    }
  });
});
