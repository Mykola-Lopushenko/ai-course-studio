import { describe, expect, it, afterEach } from "vitest";
import {
  createAuthorizedClaudeTransportForTesting,
  type AuthorizedCallResult,
  type TransportRuntime,
} from "../src/modules/claudeTransport/authorizedClaudeTransport";
import { mapOutcomeToSettlement, resolvePendingResponse } from "../src/modules/claudeTransport/claudeTransportOutcome";
import { takeProviderSendTicketIssuer, normalizeFirstSettlement, type ProviderSendTicket } from "../src/modules/providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { AUTH, MODEL, PRICING, USAGE, bindingFor, goodRequest, utcText } from "./helpers/claudeTransportFixtures";

/**
 * R3-4D.5.C offline tests of the final pre-invocation ownership verification (Q9, Option 2). No network, no credentials, no timers:
 * the verifier is interruptible ONLY by the caller's abort signal; a never-resolving verifier with no abort stays pending and registers no timer.
 * UNIT evidence only; nothing here proves PostgreSQL behavior.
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
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const provenNotSent = (r: AuthorizedCallResult) => { const m = settle(r); return m.ok && m.command.outcome === "PROVEN_NOT_SENT" && normalizeFirstSettlement(bindingFor("a1"), px, m.command).ok; };
/** A minimal real-shaped signal that counts listener registrations. */
function countedSignal() {
  const s = { aborted: false, adds: 0, removes: 0, ls: new Set<() => void>(),
    addEventListener(_t: string, fn: () => void) { s.adds++; s.ls.add(fn); },
    removeEventListener(_t: string, fn: () => void) { s.removes++; s.ls.delete(fn); },
    abort() { s.aborted = true; for (const f of [...s.ls]) f(); } };
  return s;
}

describe("R3-4D.5.C final ownership verification (Q9)", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  afterEach(() => { unhandled.length = 0; });

  it("Q9-1. a verifier answering exactly true lets the call proceed: SDK invoked once, after the verification", async () => {
    const order: string[] = [];
    const { rt, t, instances } = make(() => { order.push("sdk"); return okResponse(); });
    const r = await run(t, ticketFor(rt), { verifyOwnership: async () => { order.push("verify"); return true; } });
    expect(r.status).toBe("RESPONSE_PENDING_VERDICT");
    expect(order).toEqual(["verify", "sdk"]);
    expect(instances[0]!.calls).toHaveLength(1);
  });
  it("Q9-2. a verifier answering false: NOT_SENT ownership-lost-before-invocation, no SDK call, PROVEN_NOT_SENT from a genuinely abandoned claim", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const ticket = ticketFor(rt);
    const r = await run(t, ticket, { verifyOwnership: async () => false });
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "ownership-lost-before-invocation" });
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
    expect(provenNotSent(r)).toBe(true);
    expect(ticket.state).toBe("ABANDONED"); // a GENUINE abandonment of the claim, not merely a NOT_SENT label
    expect(await run(t, ticket)).toEqual({ status: "REJECTED", reason: "claim-unavailable" }); // single-use: the abandoned ticket cannot be claimed again
  });
  it("Q9-3. a verifier that rejects: NOT_SENT ownership-verification-failed, no SDK call", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const r = await run(t, ticketFor(rt), { verifyOwnership: async () => { throw new Error("db down"); } });
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "ownership-verification-failed" });
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
    expect(provenNotSent(r)).toBe(true);
  });
  it("Q9-4. a verifier that throws synchronously is the same failure", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const r = await run(t, ticketFor(rt), { verifyOwnership: () => { throw new Error("sync"); } });
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "ownership-verification-failed" });
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
  });
  it.each([[1], ["true"], [undefined], [null], [{}]])("Q9-5. only a literal true is ownership: %j is not-owned and nothing is sent", async (value) => {
    const { rt, t, instances } = make(() => okResponse());
    const r = await run(t, ticketFor(rt), { verifyOwnership: async () => value });
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "ownership-lost-before-invocation" });
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
  });
  it("Q9-6. an abort DURING the verification wins immediately: cancelled-before-invocation, no SDK call, a late true changes nothing", async () => {
    const d = deferred<boolean>();
    const { rt, t, instances } = make(() => okResponse());
    const sig = countedSignal();
    const ticket = ticketFor(rt);
    const p = run(t, ticket, { signal: sig, verifyOwnership: () => d.promise });
    await flush();
    expect(ticket.state).toBe("CLAIMED"); // still pending: nothing sent, claim held
    sig.abort();
    const r = await p;
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "cancelled-before-invocation" });
    expect(ticket.state).toBe("ABANDONED"); // genuine abandonment
    expect(sig.ls.size).toBe(0); // listener removed
    d.resolve(true); // late resolution
    await flush(); await flush();
    expect(instances.every((i) => i.calls.length === 0)).toBe(true); // a late true never invokes the SDK
    expect(ticket.state).toBe("ABANDONED");
    expect(provenNotSent(r)).toBe(true);
    expect(unhandled).toEqual([]);
  });
  it("Q9-7. an already-aborted signal never even calls the verifier", async () => {
    let calls = 0;
    const { rt, t, instances } = make(() => okResponse());
    const sig = countedSignal(); sig.aborted = true;
    const ticket = ticketFor(rt);
    const r = await run(t, ticket, { signal: sig, verifyOwnership: async () => { calls++; return true; } });
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "cancelled-before-invocation" });
    expect(calls).toBe(0); // the verifier is never called
    expect(sig.adds).toBe(0); // no listener was ever registered, so none can leak
    expect(ticket.state).toBe("ABANDONED");
    expect(provenNotSent(r)).toBe(true);
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
  });
  it("Q9-8. a never-resolving verifier with NO abort stays pending: no timer is registered, nothing is sent, no result is produced", async () => {
    const { rt, t, instances } = make(() => okResponse());
    let settled = false;
    const p = run(t, ticketFor(rt), { verifyOwnership: () => new Promise<boolean>(() => undefined) }).then(() => { settled = true; });
    await flush(); await flush();
    expect(settled).toBe(false);
    expect(rt.pending()).toBe(0);
    rt.advance(10 * 60_000);
    await flush();
    expect(settled).toBe(false);
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
    void p;
  });
  it("Q9-9. the abort listener is registered once and removed on every completion path", async () => {
    for (const verify of [async () => true, async () => false, async () => { throw new Error("x"); }]) {
      const { rt, t } = make(() => okResponse());
      const sig = countedSignal();
      await run(t, ticketFor(rt), { signal: sig, verifyOwnership: verify });
      expect(sig.ls.size).toBe(0);
      expect(sig.adds).toBe(sig.removes + sig.ls.size);
    }
    const d = deferred<boolean>();
    const { rt, t } = make(() => okResponse());
    const sig = countedSignal();
    const p = run(t, ticketFor(rt), { signal: sig, verifyOwnership: () => d.promise });
    await flush(); sig.abort(); await p;
    expect(sig.ls.size).toBe(0);
  });
  it("Q9-10. a verifier that rejects AFTER the abort produces no unhandled rejection", async () => {
    const d = deferred<boolean>();
    const { rt, t } = make(() => okResponse());
    const sig = countedSignal();
    const p = run(t, ticketFor(rt), { signal: sig, verifyOwnership: () => d.promise });
    await flush(); sig.abort(); await p;
    d.reject(new Error("late failure"));
    await flush(); await flush();
    expect(unhandled).toEqual([]);
  });
  it("Q9-11. the budget and the clock check are computed AFTER the verification: time spent verifying can refuse the call", async () => {
    const a = make(() => okResponse());
    const r1 = await run(a.t, ticketFor(a.rt), { verifyOwnership: async () => { a.rt.mono += 100_000; return true; } });
    expect(r1).toMatchObject({ status: "NOT_SENT" });
    expect((r1 as { reason: string }).reason).toMatch(/^budget-refused/);
    expect(a.instances.every((i) => i.calls.length === 0)).toBe(true);
    const b = make(() => okResponse());
    const r2 = await run(b.t, ticketFor(b.rt), { verifyOwnership: async () => { b.rt.skew = 60_000; return true; } });
    expect(r2).toMatchObject({ status: "NOT_SENT" });
    expect((r2 as { reason: string }).reason).toMatch(/^clock-check-refused/);
    expect(b.instances.every((i) => i.calls.length === 0)).toBe(true);
  });
  it("Q9-13. an abort raised INSIDE the verifier (as the production verifier does before answering false) wins: cancelled-before-invocation, listener removed", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const sig = countedSignal();
    const ticket = ticketFor(rt);
    const r = await run(t, ticket, { signal: sig, verifyOwnership: async () => { sig.abort(); return true; } });
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "cancelled-before-invocation" });
    expect(sig.ls.size).toBe(0);
    expect(sig.adds).toBe(sig.removes);
    expect(ticket.state).toBe("ABANDONED");
    expect(provenNotSent(r)).toBe(true);
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
  });
  it("Q9-14. the signal is RECHECKED after the verification: an `aborted` flag that became true without a delivered event, with a verifier answering true, still abandons before invocation", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const sig = countedSignal();
    const ticket = ticketFor(rt);
    const r = await run(t, ticket, { signal: sig, verifyOwnership: async () => { sig.aborted = true; return true; } });
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "cancelled-before-invocation" });
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
    expect(ticket.state).toBe("ABANDONED");
    expect(provenNotSent(r)).toBe(true);
  });
  it("Q9-15. close succession: a verifier that resolves true and an abort delivered in the SAME turn - exactly one outcome is produced and the SDK is never invoked after the abort", async () => {
    const { rt, t, instances } = make(() => okResponse());
    const sig = countedSignal();
    const verify = () => { const p = Promise.resolve(true); void p.then(() => sig.abort()); return p; };
    const ticket = ticketFor(rt);
    const r = await run(t, ticket, { signal: sig, verifyOwnership: verify });
    expect(r).toMatchObject({ status: "NOT_SENT", reason: "cancelled-before-invocation" }); // the abort delivered first wins; the post-verification recheck would catch it regardless
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
    expect(sig.ls.size).toBe(0);
    expect(sig.adds).toBe(sig.removes);
    expect(ticket.state).toBe("ABANDONED");
    expect(provenNotSent(r)).toBe(true);
    await flush();
    expect(instances.every((i) => i.calls.length === 0)).toBe(true); // still nothing after the dust settles
  });
  it("Q9-16. timing invariant: nothing is sent while the verifier is pending and the transport holds a CLAIMED (not INVOKED) ticket; the SDK call happens only after the verifier settles", async () => {
    const d = deferred<boolean>();
    const { rt, t, instances } = make(() => okResponse());
    const ticket = ticketFor(rt);
    const p = run(t, ticket, { verifyOwnership: () => d.promise });
    await flush(); await flush();
    expect(ticket.state).toBe("CLAIMED");
    expect(instances.every((i) => i.calls.length === 0)).toBe(true);
    d.resolve(true);
    expect((await p).status).toBe("RESPONSE_PENDING_VERDICT");
    expect(instances[0]!.calls).toHaveLength(1);
    expect(ticket.state).toBe("INVOKED");
  });
  it("Q9-12. a missing or non-function verifier is REJECTED before identity or claim: the ticket is not consumed", async () => {
    for (const bad of [undefined, null, "yes", {}]) {
      const { rt, t, instances } = make(() => okResponse());
      const ticket = ticketFor(rt);
      expect(await run(t, ticket, { verifyOwnership: bad })).toEqual({ status: "REJECTED", reason: "ownership-verifier-missing" });
      expect(ticket.state).toBe("ISSUED");
      expect(instances).toHaveLength(0);
    }
  });
});
