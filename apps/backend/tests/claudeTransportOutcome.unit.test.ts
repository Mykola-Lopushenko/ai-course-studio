import { describe, expect, it } from "vitest";
import { takeOutcomeMinter, mapOutcomeToSettlement, resolvePendingResponse } from "../src/modules/claudeTransport/claudeTransportOutcome";
import { deriveTrustedExpectation, verifySlidePlanRequest, type VerifiedRequest } from "../src/modules/claudeTransport/requestVerification";
import { takeProviderSendTicketIssuer, normalizeFirstSettlement, genuineKnownCostEvidence, type TicketBinding } from "../src/modules/providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { AUTH, AUTH_FP, PRICING, USAGE, goodRequest, makeAuthorization } from "./helpers/claudeTransportFixtures";
import { authorizationFingerprintOf } from "../src/modules/providerSpend/providerSpend.serialize";

/**
 * R3-4C.4C D2 regression and private-minting tests. This file takes the minter itself (a take-once capability) and issues tickets through
 * the take-once issuer; it never imports the authorized transport (which owns the minter in production).
 */
const mint = takeOutcomeMinter();
const issue = takeProviderSendTicketIssuer();
const TIMING = { sendAuthorizedAt: "2026-11-25T10:00:00.000", inFlightUntil: "2026-11-25T10:02:40.000" };
const px = parseFrozenTokenPricing(JSON.parse(JSON.stringify(PRICING)))!;
const B = (id = "a1", fp = AUTH_FP): TicketBinding => ({ attemptId: id, jobId: "j1", authorizationFingerprint: fp });
const REQ: VerifiedRequest = (() => {
  const v = verifySlidePlanRequest(goodRequest(), deriveTrustedExpectation(AUTH, AUTH_FP)!);
  if (!v.ok) throw new Error("fixture request must verify");
  return v.request;
})();
const claim = (id = "a1", state: "CLAIMED" | "INVOKED" | "ABANDONED" = "INVOKED", fp = AUTH_FP) => {
  const c = issue(B(id, fp), TIMING).claim(B(id, fp))!;
  if (state === "INVOKED") c.markInvoked();
  if (state === "ABANDONED") c.abandon();
  return c;
};

describe("D2 regression: each trusted input is read exactly once and nothing inconsistent is registered", () => {
  it("a getter-based input is rejected BEFORE its getter runs (the confirmed inconsistent-outcome probe)", () => {
    const inv = claim("i1"), ab = claim("a1", "ABANDONED");
    let kindReads = 0, claimReads = 0;
    const input = { get request() { kindReads++; return REQ; }, get claim() { claimReads++; return claimReads === 1 ? inv : ab; } };
    expect(mint.ambiguous(input as any)).toBeNull();
    expect(kindReads + claimReads).toBe(0); // never executed
    // and nothing was registered for either claim
    expect(mint.ambiguous({ claim: inv, request: REQ })).not.toBeNull();
    expect(mint.notSent({ claim: ab })).not.toBeNull();
  });
  it("proxied, class-instance and extra-key inputs are rejected without running any trap", () => {
    let traps = 0;
    const c = claim("p1");
    const proxy = new Proxy({ claim: c, request: REQ }, { get() { traps++; return undefined; }, ownKeys() { traps++; return []; }, getOwnPropertyDescriptor() { traps++; return undefined; } });
    class K { claim = c; request = REQ; }
    expect(mint.ambiguous(proxy as any)).toBeNull();
    expect(mint.ambiguous(new K() as any)).toBeNull();
    expect(mint.ambiguous({ claim: c, request: REQ, extra: 1 } as any)).toBeNull();
    expect(traps).toBe(0);
  });
  it("the claim identity and outcome classification stored are the validated ones (single read of plain data)", () => {
    const c = claim("s1");
    const o = mint.ambiguous({ claim: c, request: REQ, errorCategory: "timeout" })!;
    const m = mapOutcomeToSettlement(o);
    expect(m.ok && m.command.outcome).toBe("UNKNOWN_COST");
    expect(m.ok && (m.command as any).claim).toBe(c); // the opaque capability is stored by reference, never cloned
  });
});

describe("private minting", () => {
  it("the minter is take-once and nothing else mints", async () => {
    expect(() => takeOutcomeMinter()).toThrow(/already been taken/);
    const mod = await import("../src/modules/claudeTransport/claudeTransportOutcome");
    expect((mod as any).sealTransportOutcome).toBeUndefined();
    // R3-4C.5B: pendingResponseUsage is the additive READ-ONLY usage seam (not settlement evidence, mints nothing).
    // R3-4C.5B.4 (additive, still no minting): the tentative resolution of the atomic publication path, its rollback-bound supersession (needs a genuine
    // rollback witness) and the commit finalization. None of them creates an outcome from nothing; each acts only on a genuine pending response.
    expect(Object.keys(mod).sort()).toEqual(["finalizeTentativeCommit", "mapOutcomeToSettlement", "pendingResponseUsage", "resolvePendingResponse", "resolvePendingResponseTentatively", "supersedeTentativeAfterRollback", "takeOutcomeMinter"]);
    expect(Object.isFrozen(mint)).toBe(true);
  });
  it("a genuine claim alone is not enough: a verified request bound to the SAME authorization is required", () => {
    const c = claim("m1");
    expect(mint.ambiguous({ claim: c } as any)).toBeNull();
    expect(mint.ambiguous({ claim: c, request: { ...REQ } as any })).toBeNull(); // copied request is not registered
    const other = makeAuthorization({ jobId: "other" });
    const otherReq = verifySlidePlanRequest(goodRequest(), deriveTrustedExpectation(other, authorizationFingerprintOf(other))!);
    expect(otherReq.ok).toBe(true);
    expect(mint.ambiguous({ claim: c, request: (otherReq as any).request })).toBeNull(); // bound to a different authorization fingerprint
    expect(mint.ambiguous({ claim: c, request: REQ })).not.toBeNull();
  });
  it("claim state decides the family: NOT_SENT needs ABANDONED; every invoked outcome needs INVOKED", () => {
    expect(mint.notSent({ claim: claim("n1", "ABANDONED") })).not.toBeNull();
    expect(mint.notSent({ claim: claim("n2", "INVOKED") })).toBeNull();
    expect(mint.notSent({ claim: claim("n3", "CLAIMED") })).toBeNull();
    for (const st of ["ABANDONED", "CLAIMED"] as const) {
      const c = claim("n4" + st, st);
      expect(mint.ambiguous({ claim: c, request: REQ })).toBeNull();
      expect(mint.failedWithUsage({ claim: c, request: REQ, usage: USAGE, errorCategory: "x" })).toBeNull();
      expect(mint.pendingResponse({ claim: c, request: REQ, usage: USAGE, rawText: "t", stopReason: "end_turn", model: "m" })).toBeNull();
    }
  });
  it("forged and proxied claims cannot be used", () => {
    const real = claim("f1");
    const forged = { attemptId: "f1", jobId: "j1", authorizationFingerprint: AUTH_FP, state: "INVOKED" };
    expect(mint.ambiguous({ claim: forged as any, request: REQ })).toBeNull();
    expect(mint.ambiguous({ claim: new Proxy(real, {}), request: REQ })).toBeNull();
  });
});

describe("mapping, verdicts and conflicts", () => {
  const run = (c = claim("x" + Math.random())) => ({ c });
  it("NOT_SENT -> PROVEN_NOT_SENT; ambiguous -> UNKNOWN_COST (cost null, not zero); failed with usage -> FAILED_KNOWN_COST", () => {
    const ab = claim("r1", "ABANDONED");
    const ns = mapOutcomeToSettlement(mint.notSent({ claim: ab, request: REQ })!);
    expect(ns.ok && ns.command.outcome).toBe("PROVEN_NOT_SENT");
    expect(ns.ok && normalizeFirstSettlement(B("r1"), px, ns.command).ok).toBe(true);
    const c2 = claim("r2");
    const am = mapOutcomeToSettlement(mint.ambiguous({ claim: c2, request: REQ, errorCategory: "timeout" })!);
    const n = am.ok && normalizeFirstSettlement(B("r2"), px, am.command);
    expect(am.ok && am.command.outcome).toBe("UNKNOWN_COST");
    expect(n && n.ok && n.value.actualCostMicroUsd).toBeNull();
    const c3 = claim("r3");
    const f = mapOutcomeToSettlement(mint.failedWithUsage({ claim: c3, request: REQ, usage: USAGE, errorCategory: "response-malformed" })!);
    expect(f.ok && f.command.outcome).toBe("FAILED_KNOWN_COST");
    expect(f.ok && normalizeFirstSettlement(B("r3"), px, f.command).ok).toBe(true);
    void run;
  });
  it("an SDK success is only PENDING; COMPLETED needs the platform's ACCEPTED verdict, REJECTED is FAILED_KNOWN_COST", () => {
    const c = claim("v1");
    const pending = mint.pendingResponse({ claim: c, request: REQ, usage: USAGE, rawText: "{}", stopReason: "end_turn", model: "claude-sonnet-5-5", providerRequestId: "req_1" })!;
    expect(pending.kind).toBe("PENDING_RESPONSE");
    expect(mapOutcomeToSettlement(pending)).toEqual({ ok: false, reason: "not-sealed" }); // no settlement authority before a verdict
    const acc = resolvePendingResponse(pending, "ACCEPTED")!;
    const m = mapOutcomeToSettlement(acc);
    expect(m.ok && m.command.outcome).toBe("COMPLETED_KNOWN_COST");
    expect(m.ok && normalizeFirstSettlement(B("v1"), px, m.command).ok).toBe(true);
    const c2 = claim("v2");
    const p2 = mint.pendingResponse({ claim: c2, request: REQ, usage: USAGE, rawText: "{}", stopReason: "end_turn", model: "m" })!;
    const rej = mapOutcomeToSettlement(resolvePendingResponse(p2, "REJECTED")!);
    expect(rej.ok && rej.command.outcome).toBe("FAILED_KNOWN_COST");
    expect(rej.ok && genuineKnownCostEvidence((rej.command as any).evidence, B("v2"))).toMatchObject({ settlement: "FAILED_KNOWN_COST", errorCategory: "response-rejected" });
    expect(m.ok && genuineKnownCostEvidence((m.command as any).evidence, B("v1"))).toMatchObject({ settlement: "COMPLETED_KNOWN_COST", errorCategory: null, providerRequestId: "req_1" });
  });
  it("first verdict fixes: identical repeat is the same outcome, a conflicting verdict is rejected; fabricated pendings and verdicts do nothing", () => {
    const c = claim("v3");
    const p = mint.pendingResponse({ claim: c, request: REQ, usage: USAGE, rawText: "{}", stopReason: "end_turn", model: "m" })!;
    const a = resolvePendingResponse(p, "ACCEPTED")!;
    expect(resolvePendingResponse(p, "ACCEPTED")).toBe(a);
    expect(resolvePendingResponse(p, "REJECTED")).toBeNull();
    expect(resolvePendingResponse(p, "MAYBE")).toBeNull();
    expect(resolvePendingResponse({ ...p }, "ACCEPTED")).toBeNull();
    expect(resolvePendingResponse(null, "ACCEPTED")).toBeNull();
    const m1 = mapOutcomeToSettlement(a), m2 = mapOutcomeToSettlement(a);
    expect(m1.ok && m2.ok && m1.command === m2.command).toBe(true);
  });
  it("an ACCEPTED verdict cannot override a transport-level failure: a failed or ambiguous outcome has no pending to resolve", () => {
    const c = claim("v4");
    const failed = mint.failedWithUsage({ claim: c, request: REQ, usage: USAGE, errorCategory: "response-stop-reason" })!;
    expect(resolvePendingResponse(failed, "ACCEPTED")).toBeNull();
    const c2 = claim("v5");
    const amb = mint.ambiguous({ claim: c2, request: REQ, errorCategory: "timeout" })!;
    expect(resolvePendingResponse(amb, "ACCEPTED")).toBeNull();
    // and a later pending response for the same claim is a conflict
    expect(mint.pendingResponse({ claim: c2, request: REQ, usage: USAGE, rawText: "{}", stopReason: "end_turn", model: "m" })).toBeNull();
  });
  it("one outcome per claim: identical creation is the same object, conflicting creation is rejected and never overwrites", () => {
    const c = claim("c1");
    const a = mint.ambiguous({ claim: c, request: REQ, errorCategory: "timeout" })!;
    expect(mint.ambiguous({ claim: c, request: REQ, errorCategory: "timeout" })).toBe(a);
    expect(mint.ambiguous({ claim: c, request: REQ, errorCategory: "network" })).toBeNull();
    expect(mint.failedWithUsage({ claim: c, request: REQ, usage: USAGE, errorCategory: "x" })).toBeNull();
    expect(mapOutcomeToSettlement(a).ok).toBe(true);
  });
  it("usage and metadata are immutable snapshots; commands are frozen; invalid usage is rejected by the existing settlement path, not zeroed", () => {
    const usage: any = { input_tokens: 10, output_tokens: 5 };
    const c = claim("i2");
    const o = mint.failedWithUsage({ claim: c, request: REQ, usage, errorCategory: "response-malformed" })!;
    usage.input_tokens = 999_999_999;
    const m = mapOutcomeToSettlement(o);
    const rec = m.ok ? genuineKnownCostEvidence((m.command as any).evidence, B("i2")) : null;
    expect((rec!.usage as any).input_tokens).toBe(10);
    expect(m.ok && Object.isFrozen(m.command)).toBe(true);
    expect(Object.isFrozen(rec!.usage)).toBe(true);
    expect(() => { (m as any).command.outcome = "COMPLETED_KNOWN_COST"; }).toThrow();
    const bad = mint.failedWithUsage({ claim: claim("i3"), request: REQ, usage: { input_tokens: -1 }, errorCategory: "x" })!;
    const mb = mapOutcomeToSettlement(bad);
    expect(mb.ok && normalizeFirstSettlement(B("i3"), px, mb.command).ok).toBe(false);
    expect(mint.failedWithUsage({ claim: claim("i4"), request: REQ, usage: { get input_tokens() { return 1; } }, errorCategory: "x" })).toBeNull(); // accessor in usage
  });
  it("fabricated, copied, spread and proxied outcomes yield no command", () => {
    const o = mint.ambiguous({ claim: claim("z1"), request: REQ })!;
    for (const f of [{ kind: "AMBIGUOUS" }, { ...o }, Object.create(o), new Proxy(o, {}), JSON.parse(JSON.stringify(o)), null, undefined, 1, "x"])
      expect(mapOutcomeToSettlement(f)).toEqual({ ok: false, reason: "not-sealed" });
  });
});
